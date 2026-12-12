from __future__ import annotations

import hashlib
import json
import tempfile
import unittest
from pathlib import Path

from verify_release_delivery import ReleaseContractError, verify_delivery

SOURCE_SHA = "a" * 40
REVISION = "0123456789abcdef"
BOOTSTRAP = b"#!/bin/bash\nset -euo pipefail\n"
BOOTSTRAP_KEY = (
    "${AssetsBucketPrefix}releases/${InfrastructureRevision}/mosaic-bootstrap.sh"
)
EDITOR_TEMPLATE = (
    "Resources:\n"
    "  Policy:\n"
    f"    Resource: !Sub 'arn:aws:s3:::bucket/{BOOTSTRAP_KEY}'\n"
    "  Instance:\n"
    "    UserData: !Sub |\n"
    f"      aws s3 cp 's3://bucket/{BOOTSTRAP_KEY}' /tmp/bootstrap.sh\n"
    "      export SOURCE_REVISION='${SourceRevision}'\n"
    "      printf '%s' '${BootstrapScriptSha256}' | sha256sum -c -\n"
)
OTHER_TEMPLATES = {
    "hybrid-retrieval-vpc.yml": "Resources: {}\n",
    "hybrid-retrieval-database.yml": "Resources: {}\n",
}


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


class ReleaseDeliveryTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self.source = self.root / "source"
        self.workshop = self.root / "workshop"
        self.release = self.workshop / "assets" / "releases" / REVISION
        (self.source / "deploy").mkdir(parents=True)
        self.release.mkdir(parents=True)
        (self.workshop / "static").mkdir(parents=True)
        (self.source / "deploy" / "mosaic-bootstrap.sh").write_bytes(BOOTSTRAP)
        files = {
            "mosaic-bootstrap.sh": BOOTSTRAP,
            "hybrid-retrieval-code-editor.yml": EDITOR_TEMPLATE.encode(),
            **{name: text.encode() for name, text in OTHER_TEMPLATES.items()},
        }
        for name, data in files.items():
            (self.release / name).write_bytes(data)
        self.write_release_json({name: _sha256(data) for name, data in files.items()})
        digest = _sha256(BOOTSTRAP)
        (self.workshop / "contentspec.yaml").write_text(
            "parameters:\n"
            "  - templateParameter: SourceRevision\n"
            f'    defaultValue: "{SOURCE_SHA}"\n'
            "  - templateParameter: InfrastructureRevision\n"
            f'    defaultValue: "{REVISION}"\n'
            "  - templateParameter: BootstrapScriptSha256\n"
            f'    defaultValue: "{digest}"\n',
            encoding="utf-8",
        )
        (self.workshop / "static" / "hybrid-retrieval-main.yml").write_text(
            "Parameters:\n"
            "  SourceRevision:\n"
            "    Type: String\n"
            f"    Default: {SOURCE_SHA}\n"
            "  InfrastructureRevision:\n"
            "    Type: String\n"
            f"    Default: {REVISION}\n"
            "  BootstrapScriptSha256:\n"
            "    Type: String\n"
            f"    Default: {digest}\n"
            "Resources:\n"
            "  CodeEditorStack:\n"
            "    Type: AWS::CloudFormation::Stack\n"
            "    Properties:\n"
            "      TemplateURL: !Sub\n"
            "        - 'https://${Bucket}.s3.amazonaws.com/${Prefix}releases/"
            "${InfrastructureRevision}/hybrid-retrieval-code-editor.yml'\n"
            "      Parameters:\n"
            "        SourceRevision: !Ref SourceRevision\n"
            "        InfrastructureRevision: !Ref InfrastructureRevision\n"
            "        BootstrapScriptSha256: !Ref BootstrapScriptSha256\n",
            encoding="utf-8",
        )

    def tearDown(self) -> None:
        self.temporary.cleanup()

    def write_release_json(
        self, sha256: dict[str, str], *, source: str = SOURCE_SHA
    ) -> None:
        (self.release / "RELEASE.json").write_text(
            json.dumps(
                {
                    "infrastructure_revision": REVISION,
                    "source_revision": source,
                    "sha256": sha256,
                }
            ),
            encoding="utf-8",
        )

    def release_json(self) -> dict:
        return json.loads((self.release / "RELEASE.json").read_text(encoding="utf-8"))

    def replace(self, relative: str, old: str, new: str) -> None:
        path = self.workshop / relative
        text = path.read_text(encoding="utf-8")
        self.assertIn(old, text)
        path.write_text(text.replace(old, new), encoding="utf-8")

    def verify(self, *, workshop_dirty: bool = False):
        return verify_delivery(
            self.source,
            self.workshop,
            SOURCE_SHA,
            source_head=SOURCE_SHA,
            workshop_head="e" * 40,
            workshop_dirty=workshop_dirty,
        )

    def test_valid_release_folder_emits_sha_bound_evidence(self) -> None:
        evidence = self.verify()
        self.assertEqual(evidence["source_sha"], SOURCE_SHA)
        self.assertEqual(evidence["infrastructure_revision"], REVISION)
        self.assertEqual(evidence["bootstrap_sha256"], _sha256(BOOTSTRAP))
        self.assertEqual(evidence["release_sha256"], self.release_json()["sha256"])

    def test_missing_workshop_checkout_fails_closed(self) -> None:
        with self.assertRaisesRegex(ReleaseContractError, "MOSAIC_WORKSHOP_REPO"):
            verify_delivery(
                self.source,
                self.root / "missing-workshop",
                SOURCE_SHA,
                source_head=SOURCE_SHA,
            )

    def test_stale_root_copy_fails(self) -> None:
        (self.workshop / "assets" / "mosaic-bootstrap.sh").write_bytes(BOOTSTRAP)
        with self.assertRaisesRegex(ReleaseContractError, "outside a release folder"):
            self.verify()

    def test_missing_pinned_file_fails(self) -> None:
        (self.release / "hybrid-retrieval-code-editor.yml").unlink()
        with self.assertRaisesRegex(ReleaseContractError, "RELEASE.json lists"):
            self.verify()

    def test_missing_release_folder_fails(self) -> None:
        self.replace("contentspec.yaml", REVISION, "fedcba9876543210")
        self.replace("static/hybrid-retrieval-main.yml", REVISION, "fedcba9876543210")
        with self.assertRaisesRegex(ReleaseContractError, "releases/fedcba9876543210"):
            self.verify()

    def test_changed_release_bytes_fail(self) -> None:
        (self.release / "hybrid-retrieval-vpc.yml").write_text("changed\n")
        with self.assertRaisesRegex(ReleaseContractError, "changed after release"):
            self.verify()

    def test_released_bootstrap_must_equal_source(self) -> None:
        changed = b"#!/bin/bash\necho other\n"
        (self.release / "mosaic-bootstrap.sh").write_bytes(changed)
        hashes = self.release_json()["sha256"]
        self.write_release_json({**hashes, "mosaic-bootstrap.sh": _sha256(changed)})
        with self.assertRaisesRegex(ReleaseContractError, "differs from deploy/"):
            self.verify()

    def test_mismatched_infrastructure_pins_fail(self) -> None:
        self.replace("contentspec.yaml", REVISION, "fedcba9876543210")
        with self.assertRaisesRegex(ReleaseContractError, "InfrastructureRevision"):
            self.verify()

    def test_malformed_infrastructure_revision_fails(self) -> None:
        self.replace("contentspec.yaml", REVISION, "latest")
        self.replace("static/hybrid-retrieval-main.yml", REVISION, "latest")
        with self.assertRaisesRegex(ReleaseContractError, "16-character"):
            self.verify()

    def test_release_for_another_source_fails(self) -> None:
        self.write_release_json(self.release_json()["sha256"], source="b" * 40)
        with self.assertRaisesRegex(ReleaseContractError, "source_revision"):
            self.verify()

    def test_stale_bootstrap_hash_fails(self) -> None:
        self.replace("contentspec.yaml", _sha256(BOOTSTRAP), "b" * 64)
        with self.assertRaisesRegex(
            ReleaseContractError, "contentspec.BootstrapScriptSha256"
        ):
            self.verify()

    def test_stale_source_pin_fails(self) -> None:
        self.replace("static/hybrid-retrieval-main.yml", SOURCE_SHA, "c" * 40)
        with self.assertRaisesRegex(ReleaseContractError, "main.SourceRevision"):
            self.verify()

    def test_each_nested_parameter_must_be_forwarded(self) -> None:
        for parameter in (
            "SourceRevision",
            "InfrastructureRevision",
            "BootstrapScriptSha256",
        ):
            with self.subTest(parameter=parameter):
                self.setUp()
                self.replace(
                    "static/hybrid-retrieval-main.yml",
                    f"        {parameter}: !Ref {parameter}\n",
                    "",
                )
                with self.assertRaisesRegex(ReleaseContractError, parameter):
                    self.verify()

    def test_editor_stack_must_load_the_pinned_release(self) -> None:
        self.replace(
            "static/hybrid-retrieval-main.yml",
            "releases/${InfrastructureRevision}/hybrid-retrieval-code-editor.yml",
            "hybrid-retrieval-code-editor.yml",
        )
        with self.assertRaisesRegex(ReleaseContractError, "TemplateURL"):
            self.verify()

    def test_editor_template_must_download_the_released_bootstrap(self) -> None:
        text = EDITOR_TEMPLATE.replace(
            BOOTSTRAP_KEY, "${AssetsBucketPrefix}mosaic-bootstrap.sh"
        )
        (self.release / "hybrid-retrieval-code-editor.yml").write_text(text)
        hashes = self.release_json()["sha256"]
        self.write_release_json(
            {**hashes, "hybrid-retrieval-code-editor.yml": _sha256(text.encode())}
        )
        with self.assertRaisesRegex(ReleaseContractError, "unversioned root"):
            self.verify()

    def test_claimed_sha_must_match_the_checkout(self) -> None:
        with self.assertRaisesRegex(ReleaseContractError, "checked-out source"):
            verify_delivery(
                self.source,
                self.workshop,
                SOURCE_SHA,
                source_head="d" * 40,
            )

    def test_dirty_workshop_checkout_fails(self) -> None:
        with self.assertRaisesRegex(ReleaseContractError, "uncommitted files"):
            self.verify(workshop_dirty=True)


if __name__ == "__main__":
    unittest.main()
