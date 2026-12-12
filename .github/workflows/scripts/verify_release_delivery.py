"""Bind release evidence to the source SHA and delivered Studio bootstrap."""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import subprocess
from pathlib import Path
from typing import Any


class ReleaseContractError(ValueError):
    """A release input disagrees with the source being certified."""


def _required_file(path: Path, label: str) -> Path:
    if not path.is_file():
        raise ReleaseContractError(
            f"{label} is missing at {path}; fix: set MOSAIC_WORKSHOP_REPO to "
            "a complete Workshop Studio checkout"
        )
    return path


def _parameter_default(text: str, parameter: str, label: str) -> str:
    match = re.search(
        rf"templateParameter:\s*{re.escape(parameter)}\s*\n"
        rf"\s*defaultValue:\s*[\"']([^\"']+)[\"']",
        text,
    )
    if not match:
        raise ReleaseContractError(
            f"{label} has no quoted default for {parameter}; "
            "fix: repin the Workshop Studio release metadata"
        )
    return match.group(1)


def _cfn_default(text: str, parameter: str, label: str) -> str:
    match = re.search(
        rf"^\s{{2}}{re.escape(parameter)}:\s*\n"
        rf"(?:^\s{{4,}}.*\n)*?^\s{{4}}Default:\s*([^\s]+)\s*$",
        text,
        re.MULTILINE,
    )
    if not match:
        raise ReleaseContractError(
            f"{label} has no default for {parameter}; "
            "fix: repin the Workshop Studio CloudFormation chain"
        )
    return match.group(1).strip("'\"")


def _git_head(repository: Path, label: str) -> str:
    result = subprocess.run(
        ["git", "-C", str(repository), "rev-parse", "HEAD"],
        check=False,
        capture_output=True,
        text=True,
    )
    if result.returncode != 0:
        raise ReleaseContractError(
            f"{label} at {repository} is not a Git checkout; "
            "fix: point the release lane at the version-controlled checkout"
        )
    return result.stdout.strip()


def _git_dirty(repository: Path, label: str) -> bool:
    result = subprocess.run(
        [
            "git",
            "-C",
            str(repository),
            "status",
            "--porcelain",
            "--untracked-files=all",
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    if result.returncode != 0:
        raise ReleaseContractError(
            f"{label} at {repository} has no readable Git status; "
            "fix: repair or replace the release checkout"
        )
    return bool(result.stdout.strip())


#: Files a release folder must hold besides its description: the bootstrap and
#: the nested template that downloads and checks it.
RELEASE_BOOTSTRAP = "mosaic-bootstrap.sh"
RELEASE_EDITOR_TEMPLATE = "hybrid-retrieval-code-editor.yml"
#: The only bootstrap key the Code Editor stack may download and grant.
RELEASED_BOOTSTRAP_KEY = (
    "${AssetsBucketPrefix}releases/${InfrastructureRevision}/mosaic-bootstrap.sh"
)
#: Parameters the main template must hand to the Code Editor stack unchanged.
FORWARDED_PARAMETERS = (
    "SourceRevision",
    "InfrastructureRevision",
    "BootstrapScriptSha256",
)


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _infrastructure_revision(contentspec: str, main_template: str) -> str:
    """Both pins name one 16-hex release; a build loads its folder by that name."""
    configured = _parameter_default(
        contentspec, "InfrastructureRevision", "contentspec.yaml"
    )
    main = _cfn_default(
        main_template, "InfrastructureRevision", "hybrid-retrieval-main.yml"
    )
    if configured != main:
        raise ReleaseContractError(
            f"contentspec.InfrastructureRevision is {configured} but "
            f"main.InfrastructureRevision is {main}; fix: run scripts/repin.py, "
            "which writes both pins together"
        )
    if not re.fullmatch(r"[0-9a-f]{16}", main):
        raise ReleaseContractError(
            f"InfrastructureRevision is {main!r}, not a 16-character lowercase "
            "hex release name; fix: run scripts/repin.py"
        )
    return main


def _stray_root_assets(assets: Path) -> None:
    strays = sorted(
        path.name
        for path in assets.iterdir()
        if path.is_file() and path.suffix in {".yml", ".yaml", ".sh", ".json"}
    )
    if strays:
        raise ReleaseContractError(
            f"assets/{', assets/'.join(strays)} sits outside a release folder; "
            "builds load only assets/releases/<InfrastructureRevision>/, and a "
            "sync would publish the stray copy again; fix: remove it and "
            "certify the pinned release folder"
        )


def _release_hashes(folder: Path, revision: str, source_sha: str) -> dict[str, str]:
    """The pinned folder still holds exactly the bytes its RELEASE.json lists."""
    relative = f"assets/releases/{revision}"
    if not folder.is_dir():
        raise ReleaseContractError(
            f"{relative}/ is missing, but both pins name it; fix: run "
            "scripts/repin.py in the Workshop Studio checkout"
        )
    description = json.loads(
        _required_file(folder / "RELEASE.json", f"{relative}/RELEASE.json").read_text(
            encoding="utf-8"
        )
    )
    if description.get("infrastructure_revision") != revision:
        raise ReleaseContractError(
            f"{relative}/RELEASE.json names infrastructure_revision "
            f"{description.get('infrastructure_revision')!r}; a release folder "
            "is named for its own revision"
        )
    if description.get("source_revision") != source_sha:
        raise ReleaseContractError(
            f"{relative}/RELEASE.json names source_revision "
            f"{description.get('source_revision')!r}, expected {source_sha}; "
            "fix: repin Workshop Studio to the certified source"
        )
    hashes = description.get("sha256")
    if not isinstance(hashes, dict) or not {
        RELEASE_BOOTSTRAP,
        RELEASE_EDITOR_TEMPLATE,
    } <= set(hashes):
        raise ReleaseContractError(
            f"{relative}/RELEASE.json must list {RELEASE_BOOTSTRAP} and "
            f"{RELEASE_EDITOR_TEMPLATE}; fix: run scripts/repin.py"
        )
    present = {path.name for path in folder.iterdir() if path.is_file()}
    if present != {*hashes, "RELEASE.json"}:
        raise ReleaseContractError(
            f"{relative} holds {sorted(present)}, but its RELEASE.json lists "
            f"{sorted(hashes)}; fix: restore the folder from Git"
        )
    for name, digest in hashes.items():
        if _sha256(folder / name) != digest:
            raise ReleaseContractError(
                f"{relative}/{name} changed after release; fix: restore it from "
                "Git, because published release folders are immutable"
            )
    return dict(hashes)


def _nested_stack_contract(main_template: str, editor_template: str) -> None:
    """The main template loads the pinned editor template and forwards the pins."""
    url = "releases/${InfrastructureRevision}/" + RELEASE_EDITOR_TEMPLATE
    if url not in main_template:
        raise ReleaseContractError(
            f"main template TemplateURL does not load {url}; fix: restore the "
            "versioned Code Editor stack URL"
        )
    for parameter in FORWARDED_PARAMETERS:
        if not re.search(
            rf"^\s+{parameter}:\s*!Ref\s+{parameter}\s*$", main_template, re.MULTILINE
        ):
            raise ReleaseContractError(
                f"main template does not forward {parameter} to the Code Editor "
                "stack; fix: restore the nested-stack parameter mapping"
            )
    missing = [
        fragment
        for fragment in (
            "export SOURCE_REVISION='${SourceRevision}'",
            "'${BootstrapScriptSha256}'",
            "| sha256sum -c -",
        )
        if fragment not in editor_template
    ]
    if missing:
        raise ReleaseContractError(
            f"Code Editor delivery omits {missing}; fix: restore SHA forwarding "
            "and verification before certifying the release"
        )
    if (
        editor_template.count(RELEASED_BOOTSTRAP_KEY) != 2
        or "${AssetsBucketPrefix}mosaic-bootstrap.sh" in editor_template
    ):
        raise ReleaseContractError(
            "the Code Editor stack must download and grant exactly "
            f"{RELEASED_BOOTSTRAP_KEY}, never the unversioned root bootstrap; "
            "fix: restore the versioned bootstrap key"
        )


def verify_delivery(
    source_repo: Path,
    workshop_repo: Path,
    expected_source_sha: str,
    *,
    source_head: str | None = None,
    workshop_head: str | None = None,
    workshop_dirty: bool | None = None,
) -> dict[str, Any]:
    """Verify immutable source, Studio pins, the pinned release and its consumers.

    Falsifiers: a template or bootstrap at the assets root, a pinned file missing
    or changed, two different InfrastructureRevision pins, a release built from
    another source, a released bootstrap that differs from the source, a nested
    parameter that is not forwarded, or an uncommitted Studio checkout.
    """
    if not re.fullmatch(r"[0-9a-f]{40}", expected_source_sha):
        raise ReleaseContractError(
            f"release source SHA is {expected_source_sha!r}; "
            "fix: pass the full 40-character GitHub commit SHA"
        )

    actual_source_sha = source_head or _git_head(source_repo, "source repository")
    if actual_source_sha != expected_source_sha:
        raise ReleaseContractError(
            f"checked-out source is {actual_source_sha}, but release evidence "
            f"claims {expected_source_sha}; fix: check out the tagged SHA"
        )

    source_bootstrap = _required_file(
        source_repo / "deploy" / "mosaic-bootstrap.sh",
        "source bootstrap",
    )
    contentspec = _required_file(
        workshop_repo / "contentspec.yaml",
        "Workshop Studio contentspec",
    ).read_text(encoding="utf-8")
    main_template = _required_file(
        workshop_repo / "static" / "hybrid-retrieval-main.yml",
        "Workshop Studio main template",
    ).read_text(encoding="utf-8")

    assets = workshop_repo / "assets"
    _stray_root_assets(assets)
    revision = _infrastructure_revision(contentspec, main_template)
    release = assets / "releases" / revision
    release_hashes = _release_hashes(release, revision, expected_source_sha)

    source_bytes = source_bootstrap.read_bytes()
    if (release / RELEASE_BOOTSTRAP).read_bytes() != source_bytes:
        raise ReleaseContractError(
            f"assets/releases/{revision}/{RELEASE_BOOTSTRAP} differs from "
            "deploy/mosaic-bootstrap.sh; fix: run make sync-bootstrap and "
            "scripts/repin.py, which writes a new release folder"
        )
    bootstrap_sha = hashlib.sha256(source_bytes).hexdigest()
    editor_template = (release / RELEASE_EDITOR_TEMPLATE).read_text(encoding="utf-8")

    consumers = {
        "contentspec.SourceRevision": _parameter_default(
            contentspec, "SourceRevision", "contentspec.yaml"
        ),
        "main.SourceRevision": _cfn_default(
            main_template, "SourceRevision", "hybrid-retrieval-main.yml"
        ),
        "contentspec.BootstrapScriptSha256": _parameter_default(
            contentspec, "BootstrapScriptSha256", "contentspec.yaml"
        ),
        "main.BootstrapScriptSha256": _cfn_default(
            main_template,
            "BootstrapScriptSha256",
            "hybrid-retrieval-main.yml",
        ),
        "InfrastructureRevision": revision,
    }
    for name in ("contentspec.SourceRevision", "main.SourceRevision"):
        if consumers[name] != expected_source_sha:
            raise ReleaseContractError(
                f"{name} is {consumers[name]}, expected {expected_source_sha}; "
                "fix: repin Workshop Studio to the tagged source SHA"
            )
    for name in (
        "contentspec.BootstrapScriptSha256",
        "main.BootstrapScriptSha256",
    ):
        if consumers[name] != bootstrap_sha:
            raise ReleaseContractError(
                f"{name} is {consumers[name]}, expected {bootstrap_sha}; "
                "fix: repin after synchronizing the bootstrap asset"
            )

    _nested_stack_contract(main_template, editor_template)

    actual_workshop_head = workshop_head or _git_head(
        workshop_repo,
        "Workshop Studio repository",
    )
    is_workshop_dirty = (
        workshop_dirty
        if workshop_dirty is not None
        else _git_dirty(workshop_repo, "Workshop Studio repository")
    )
    if is_workshop_dirty:
        raise ReleaseContractError(
            "Workshop Studio checkout has uncommitted files; fix: commit and "
            "publish the repin before certifying its delivered asset"
        )
    return {
        "source_sha": expected_source_sha,
        "workshop_studio_sha": actual_workshop_head,
        "infrastructure_revision": revision,
        "bootstrap_sha256": bootstrap_sha,
        "release_sha256": release_hashes,
        "source_bootstrap": str(source_bootstrap),
        "delivered_bootstrap": str(release / RELEASE_BOOTSTRAP),
        "pin_consumers": consumers,
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--source-repo", type=Path, required=True)
    parser.add_argument("--workshop-repo", type=Path, required=True)
    parser.add_argument("--source-sha", required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    try:
        evidence = verify_delivery(
            args.source_repo.resolve(),
            args.workshop_repo.resolve(),
            args.source_sha,
        )
    except (ReleaseContractError, subprocess.CalledProcessError) as error:
        raise SystemExit(f"FAIL: {error}") from error
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(
        json.dumps(evidence, indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
    )
    print(
        "release-delivery: source, Studio pin, bootstrap asset, and SHA "
        f"consumers agree at {args.source_sha}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
