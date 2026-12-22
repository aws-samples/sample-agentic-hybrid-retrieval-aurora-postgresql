"""The Code Editor bootstrap has to agree with the application it boots.

`deploy/mosaic-bootstrap.sh` encodes ports, routes, module paths and Make targets
that this repository owns. Nothing used to connect the two, so renaming a route or
moving a port broke the box silently and a participant found out as a CloudFormation
wait-condition timeout. That is the most expensive place to learn it.

Every expectation below is read from the authoritative source rather than restated
here. A test that carried its own copy of the port could not catch a port change:
it would simply agree with itself. See docs in `deploy/README.md`.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

from service.main import app

ROOT = Path(__file__).resolve().parents[1]
BOOTSTRAP = ROOT / "deploy" / "mosaic-bootstrap.sh"
MAKEFILE = ROOT / "Makefile"
MISSIONS = ROOT / "data" / "evals" / "mosaic_labs_missions.json"
VITE_CONFIG = ROOT / "ui" / "vite.config.ts"


@pytest.fixture(scope="module")
def script() -> str:
    return BOOTSTRAP.read_text(encoding="utf-8")


def _make_default(name: str) -> str:
    """The value the Makefile assigns, which is what the workshop is built on."""
    # This Makefile uses all three assignment forms: `:=`, `?=` and `=`.
    match = re.search(
        rf"^{re.escape(name)}\s*[:?]?=\s*(\S+)",
        MAKEFILE.read_text(encoding="utf-8"),
        re.MULTILINE,
    )
    assert match, f"{name} is no longer assigned in the Makefile"
    return match.group(1)


def _lab1_mission() -> dict:
    contract = json.loads(MISSIONS.read_text(encoding="utf-8"))
    return next(
        mission for mission in contract["missions"] if mission["id"] == "typo-recovery"
    )


def _lab1_acceptance_payload(script: str) -> dict:
    output = "' >/tmp/lab1-broken-proof.json"
    end = script.find(output)
    assert end != -1, (
        "bootstrap no longer writes the Lab 1 acceptance response to "
        "/tmp/lab1-broken-proof.json"
    )
    prefix = "--data '"
    start = script.rfind(prefix, 0, end)
    assert start != -1, "bootstrap Lab 1 acceptance request has no JSON --data payload"
    return json.loads(script[start + len(prefix) : end])


def _lab1_acceptance_assertion(script: str) -> str:
    proof_path = "/tmp/lab1-broken-proof.json"
    response_position = script.find(f"' >{proof_path}")
    assert response_position != -1
    start = script.find("jq -e '", response_position)
    assert start != -1, "bootstrap has no jq acceptance assertion for Lab 1"
    start += len("jq -e '")
    end = script.find(f"' {proof_path}", start)
    assert end != -1, "bootstrap Lab 1 jq assertion no longer reads its response"
    return script[start:end]


def test_the_source_of_truth_is_here(script: str) -> None:
    assert BOOTSTRAP.exists()
    # A bootstrap that does not start the two units is not this bootstrap.
    assert "mosaic-api" in script
    assert "mosaic-ui" in script


def test_bootstrap_prepares_lab2_cache_on_its_own_catalog(script: str) -> None:
    command = "uv run python scripts/cache_lab2_arms.py --for-workshop"
    assert command in script
    assert script.index("real_catalog_cache.py restore") < script.index(command)
    assert script.index(command) < script.index("MOSAIC_BOOTSTRAP_COMPLETE")


def test_runtimes_are_released_before_the_catalog_restore(script: str) -> None:
    """Both runtimes and Gateway build during the restore, not after it.

    They wait for the image-ready wait condition and take 11 to 12 minutes; on the
    20 October workshop they started after the restore and ended the deployment.
    """
    stage = script.index("scripts/deploy_agentcore.py stage-bootstrap")
    signal = script.index('"UniqueId":"image-ready","Data":"ready"')
    restore = script.index("real_catalog_cache.py restore")
    assert script.index("uv sync --frozen") < stage < signal < restore
    assert script.index("CREATE ROLE %I LOGIN") < stage
    # The table grants need the tables the restore creates.
    assert restore < script.index("GRANT USAGE ON SCHEMA mosaic, mosaic_search")


def test_optional_hnsw_work_starts_only_after_success_is_signalled(script: str) -> None:
    """The Scale & HNSW preparation never holds up or fails an accepted workshop."""
    unit = script.index("cat >/etc/systemd/system/mosaic-hnsw-prepare.service")
    unit_end = script.index("\nEOF\n", unit)
    for step in (
        "make db-seed-exact-neighbors",
        "scripts/bench/build_quantized_indexes.py",
        "make check-exact-neighbors",
    ):
        assert script.count(step) == 1, f"{step} must run only in the background unit"
        assert unit < script.index(step) < unit_end
    start = script.index("systemctl start --no-block mosaic-hnsw-prepare.service ||")
    assert script.index('"Status":"SUCCESS"') < start
    assert start < script.index("printf 'MOSAIC_BOOTSTRAP_COMPLETE")


@pytest.mark.aurora
@pytest.mark.parametrize("omit_profile_grant", [True, False])
def test_runtime_role_can_attach_a_browser_conversation(
    script, monkeypatch, omit_profile_grant
):
    """Exercise the bootstrap's actual grants; roll back the role and all records."""
    from contextlib import contextmanager
    from uuid import uuid4

    import psycopg
    from psycopg.rows import dict_row

    from service import session_memory
    from service.config import get_settings
    from service.models import AgentRequest

    grants = re.findall(r"^GRANT[\s\S]*?;", script, re.MULTILINE)
    grants = [grant for grant in grants if ':"app_user"' in grant]
    assert len(grants) >= 6, "runtime grants missing; restore the bootstrap role setup"
    if omit_profile_grant:
        grants = [
            grant.replace("    mosaic.shopper_profile,\n", "") for grant in grants
        ]
    with (
        psycopg.connect(
            get_settings().database_url, row_factory=dict_row
        ) as connection,
        connection.transaction(force_rollback=True),
    ):
        if not connection.execute(
            "SELECT 1 FROM pg_roles WHERE rolname = 'mosaic_runtime'"
        ).fetchone():
            connection.execute("CREATE ROLE mosaic_runtime NOLOGIN")
        connection.execute("REVOKE ALL ON mosaic.shopper_profile FROM mosaic_runtime")
        for grant in grants:
            connection.execute(grant.replace(':"app_user"', '"mosaic_runtime"'))
        connection.execute("SET LOCAL ROLE mosaic_runtime")
        assert (
            connection.execute("SELECT current_user AS name").fetchone()["name"]
            == "mosaic_runtime"
        )

        @contextmanager
        def connect():
            yield connection

        monkeypatch.setattr(session_memory, "connect", connect)
        actor, session_id = uuid4().hex + uuid4().hex, uuid4()
        if omit_profile_grant:
            with pytest.raises(psycopg.errors.InsufficientPrivilege):
                session_memory._get_or_create_profile(connection, actor)
            return
        session_memory._get_or_create_profile(connection, actor)
        connection.execute(
            "INSERT INTO mosaic.agent_session (agent_session_id) VALUES (%s)",
            (session_id,),
        )
        request = AgentRequest(question="Clearer calls")
        request._memory_context = {
            "shopper_id": actor,
            "events": [],
            "status": "off",
        }
        session_memory.attach_run(request, {"agent_session_id": session_id})
        assert (
            connection.execute(
                "SELECT active_session_id FROM mosaic.shopper_profile WHERE shopper_id = %s",
                (actor,),
            ).fetchone()["active_session_id"]
            == session_id
        )


def test_lab1_acceptance_request_matches_the_mission(script: str) -> None:
    """Changing the mission cannot leave a stale fresh-stack acceptance request."""
    mission = _lab1_mission()
    expected = {
        "query": mission["query"],
        "filters": mission["filters"],
        "limit": mission["top_k"],
        "include_diagnostics": True,
        "rerank": True,
    }
    actual = _lab1_acceptance_payload(script)
    assert actual == expected, (
        "bootstrap rule: the Lab 1 acceptance request must equal the "
        "typo-recovery mission; "
        f"offending value={actual!r}; expected={expected!r}; "
        "fix: derive deploy/mosaic-bootstrap.sh's request from "
        "data/evals/mosaic_labs_missions.json"
    )


def test_lab1_acceptance_assertion_targets_the_mission_product(script: str) -> None:
    """Changing the target cannot leave a stale product-ID assertion."""
    mission = _lab1_mission()
    assertion = _lab1_acceptance_assertion(script)
    asserted_targets = {
        int(product_id)
        for product_id in re.findall(r"\.product_id\s*!=\s*(\d+)", assertion)
    }
    expected_targets = set(mission["target_product_ids"])
    assert asserted_targets == expected_targets, (
        "bootstrap rule: the Lab 1 broken-state assertion must exclude exactly "
        "the mission target IDs; "
        f"offending value={sorted(asserted_targets)}; "
        f"expected={sorted(expected_targets)}; "
        "fix: update the jq assertion beside /tmp/lab1-broken-proof.json"
    )
    assert ".diagnostics.candidate_counts.fuzzy_in_pool == 0" in assertion


def test_api_unit_serves_the_makefile_api_port(script: str) -> None:
    port = _make_default("API_PORT")
    assert f"--port {port}" in script, (
        f"the API unit does not serve API_PORT={port}; a participant would get a "
        "box whose API is on a port nothing else expects"
    )
    assert f"http://127.0.0.1:{port}" in script


def test_ui_unit_serves_the_makefile_ui_port(script: str) -> None:
    port = _make_default("UI_PORT")
    assert f"listen 127.0.0.1:{port};" in script


def assert_workshop_ui_has_no_live_reload(script: str) -> None:
    unit = script.split("cat >/etc/systemd/system/mosaic-ui.service <<EOF\n", 1)[1]
    unit = unit.split("\nEOF", 1)[0]
    assert "ExecStart=/usr/sbin/nginx -c /etc/nginx/mosaic-ui.conf" in unit, (
        "Workshop UI rule: serve built assets; a development WebSocket can "
        "reload and erase an answer when CloudFront closes the connection"
    )
    assert "ExecStartPre=/usr/bin/test -s $REPO/ui/dist/index.html" in unit
    config = script.split("cat >/etc/nginx/mosaic-ui.conf <<EOF\n", 1)[1]
    config = config.split("\nEOF", 1)[0]
    assert "root $REPO/ui/dist;" in config
    assert r"try_files \$uri \$uri/ /index.html;" in config


def test_workshop_ui_cannot_reload_after_a_development_socket_disconnect(
    script: str,
) -> None:
    assert_workshop_ui_has_no_live_reload(script)
    changed = script.replace(
        "ExecStart=/usr/sbin/nginx -c /etc/nginx/mosaic-ui.conf -g 'daemon off;'",
        "ExecStart=/usr/bin/npm run dev -- --host 127.0.0.1 --port 5173",
    )
    assert changed != script
    with pytest.raises(AssertionError, match="development WebSocket"):
        assert_workshop_ui_has_no_live_reload(changed)


def test_api_unit_runs_the_asgi_app_this_repository_exposes(script: str) -> None:
    # The import path uvicorn is given has to be the one that actually imports.
    assert "service.main:app" in script
    assert app is not None


def test_health_probes_are_routes_the_app_registers(script: str) -> None:
    probed = set(re.findall(r"127\.0\.0\.1:\d+(/api/[a-z/_-]+)", script))
    assert probed, "the bootstrap no longer probes the API before signalling success"

    registered = {getattr(route, "path", None) for route in app.routes}
    missing = sorted(path for path in probed if path not in registered)
    assert missing == [], (
        f"the bootstrap waits on {missing}, which the app does not serve, so the "
        "wait condition can only ever time out"
    )


def assert_vite_proxy_environment(config: str, script: str) -> set[str]:
    targets = re.findall(r"target:\s*([A-Z_][A-Z0-9_]*)", config)
    assert targets, (
        "Vite proxy target rule: no target found; inspect the proxy configuration"
    )
    names = set()
    for target in targets:
        declaration = re.search(rf"const\s+{re.escape(target)}\s*=([^;]+);", config)
        assert declaration, (
            f"Vite proxy target rule: {target} has no declaration; expose its environment setting"
        )
        names.update(re.findall(r"process\.env\.([A-Z_][A-Z0-9_]*)", declaration[1]))
    assert names, "vite.config.ts no longer reads a proxy target from the environment"
    for name in names:
        assert f"{name}=" in script, (
            f"vite reads {name} but the development command never sets it, so the UI would "
            "proxy to its built-in default instead of the API on this box"
        )
    return names


def test_vite_proxy_variable_is_the_one_vite_reads() -> None:
    config = VITE_CONFIG.read_text(encoding="utf-8")
    script = MAKEFILE.read_text(encoding="utf-8")
    assert assert_vite_proxy_environment(config, script) == {"CATALOG_API_PROXY"}


def test_proxy_check_rejects_an_unset_target_but_ignores_unrelated_preview_settings() -> (
    None
):
    config = VITE_CONFIG.read_text(encoding="utf-8")
    script = MAKEFILE.read_text(encoding="utf-8")
    saved = config.encode()
    changed = config.replace(
        "process.env.CATALOG_API_PROXY", "process.env.UNSET_API_PROXY"
    )
    with pytest.raises(
        AssertionError, match="UNSET_API_PROXY.*development command never sets"
    ):
        assert_vite_proxy_environment(changed, script)
    assert assert_vite_proxy_environment(saved.decode(), script) == {
        "CATALOG_API_PROXY"
    }
    assert config.encode() == saved
    assert assert_vite_proxy_environment(
        config + "\nconst preview = process.env.UNRELATED_PREVIEW_FILE;", script
    ) == {"CATALOG_API_PROXY"}


def test_database_bootstrap_target_exists(script: str) -> None:
    makefile = MAKEFILE.read_text(encoding="utf-8")
    for target in re.findall(r"^\s*make ([a-z][a-z0-9-]*)", script, re.MULTILINE):
        assert re.search(rf"^{re.escape(target)}:", makefile, re.MULTILINE), (
            f"the bootstrap runs `make {target}`, which this Makefile no longer has"
        )


def test_embedding_model_matches_the_application_default(script: str) -> None:
    from service.config import get_settings

    configured = get_settings().embedding_model_id
    assert f"BEDROCK_EMBED_MODEL_ID={configured}" in script, (
        f"the bootstrap pins an embedding model other than {configured}; the box "
        "would embed with one model and serve a corpus built by another"
    )


def test_python_and_venv_match_what_the_makefile_requires(script: str) -> None:
    makefile = MAKEFILE.read_text(encoding="utf-8")
    version = _make_default("PYTHON_VERSION")

    # Every interpreter the script names, not merely one of them. Asserting that
    # `python3.13` appears somewhere passes while half the invocations have moved
    # to another minor, which is exactly how this drifts in practice.
    named = set(re.findall(r"python3\.\d+", script))
    assert named == {f"python{version}"}, (
        f"the Makefile requires Python {version}, and the bootstrap names "
        f"{sorted(named)}; a box built on two minors resolves a different lockfile"
    )
    assert f"expected = ({version.replace('.', ', ')})" in makefile

    venv = _make_default("VENV")
    assert f"/{venv}/bin/" in script, (
        f"the API unit does not run out of {venv}, which is where `make setup` builds"
    )


def test_uv_is_pinned_rather_than_floating(script: str) -> None:
    # Not compared to a repository value: nothing here declares a uv version. The
    # checkable property is that a workshop does not install a moving target.
    assert re.search(r"uv==\d+\.\d+\.\d+", script), (
        "the bootstrap installs uv without a pin, so two participants can get "
        "different resolvers on the same commit"
    )


def _bootstrap_packages(script: str) -> list[str]:
    """Return the AL2023 packages installed before the application bootstrap."""
    package_install = re.search(
        r"^network_retry dnf install -y (?P<packages>.*?\bunzip)$",
        script,
        re.MULTILINE | re.DOTALL,
    )
    assert package_install, "the bootstrap package installation could not be found"
    return package_install.group("packages").replace("\\\n", " ").split()


#: An exact RPM: name-[epoch:]version-release, as `dnf install` accepts it.
NEVRA = re.compile(
    r"^(?P<name>[A-Za-z0-9._+-]+?)-(?:(?P<epoch>\d+):)?(?P<version>\d[\w.+]*)"
    r"-(?P<release>[\w.]+)$"
)


def _assignment(script: str, name: str) -> str:
    match = re.search(rf"^{name}='([^']*)'$", script, re.MULTILINE)
    assert match, f"the bootstrap does not assign {name}"
    return match.group(1)


def _resolved_packages(script: str) -> list[str]:
    """The install line's packages, with each "$NAME" replaced by its assignment."""
    return [
        _assignment(script, token[2:-1]) if token.startswith('"$') else token
        for token in _bootstrap_packages(script)
    ]


def _package_name(package: str) -> str:
    match = NEVRA.match(package)
    return match["name"] if match else package


def test_bootstrap_installs_one_node_family_and_asserts_it(script: str) -> None:
    """AL2023 arbitrates Node through `alternatives`, so asking for two loses.

    The bare `npm` package is Node 18's and pulls nodejs-18 in as a dependency. A
    box that asked for `nodejs20 npm` ran Node 18: npm reported EBADENGINE for
    @anthropic-ai/claude-code, which declares `node >=22`, and the tool ran outside
    its supported engine. Requesting exactly one family, at one exact build, removes
    the arbitration, and asserting the active version turns a wrong link or a moved
    repository into an immediate failure.
    """
    packages = _resolved_packages(script)
    node = {_package_name(p): p for p in packages if p.startswith("nodejs")}
    assert set(node) == {"nodejs22", "nodejs22-npm"}, (
        f"the bootstrap requests Node packages {sorted(node)}; ask for one "
        "family only, and for 22 because the pinned Claude Code needs node >=22"
    )
    assert all(NEVRA.match(p) for p in node.values()), (
        f"Node packages {sorted(node.values())} are not exact builds; pin "
        "name-epoch:version-release from the pinned AMI's repository"
    )
    assert "npm" not in packages, (
        "the unversioned npm package is Node 18's and installs nodejs-18 as a "
        "dependency, which then wins the alternatives link"
    )
    assert (
        _assignment(script, "NODE_VERSION")
        == "v" + NEVRA.match(node["nodejs22"])["version"]
    )
    assert '[ "$(node --version)" = "$NODE_VERSION" ]' in script, (
        "the bootstrap does not assert the exact Node it installed"
    )


def test_bootstrap_pins_and_checks_the_system_python_exactly(script: str) -> None:
    """The system python3.13 runs the bootstrap's helpers and installs uv; an
    unpinned RPM would take whatever the AMI's repository offers."""
    pythons = [
        p for p in _resolved_packages(script) if _package_name(p) == "python3.13"
    ]
    assert len(pythons) == 1 and NEVRA.match(pythons[0]), (
        f"the bootstrap installs python3.13 as {pythons}; pin one exact build"
    )
    version = NEVRA.match(pythons[0])["version"]
    assert _assignment(script, "PYTHON_VERSION") == f"Python {version}"
    assert '[ "$(python3.13 --version)" = "$PYTHON_VERSION" ]' in script


def test_bootstrap_checks_the_app_python_against_python_version(script: str) -> None:
    """The application runs the interpreter .python-version names, which uv fetches;
    the host must fail rather than run the labs on another one."""
    body = re.search(
        r"^sync_python_environment\(\) \{\n(?P<body>.*?)^\}",
        script,
        re.MULTILINE | re.DOTALL,
    )
    assert body, "the bootstrap has no sync_python_environment phase"
    assert '.venv/bin/python" --version' in body["body"]
    assert ".python-version" in body["body"]


def test_nevra_has_a_falsifier() -> None:
    assert NEVRA.match("nodejs22-1:22.23.4-1.amzn2023.0.1")["version"] == "22.23.4"
    assert NEVRA.match("python3.13-3.13.16-1.amzn2023.0.1")["name"] == "python3.13"
    assert _package_name("nodejs22-npm-1:10.9.9-1.22.23.4.1.amzn2023.0.1") == (
        "nodejs22-npm"
    )
    assert NEVRA.match("nodejs22") is None
    assert NEVRA.match("python3.13-pip") is None


def test_al2023_bootstrap_does_not_request_full_curl(script: str) -> None:
    """Amazon Linux 2023 already provides curl-minimal, which conflicts with curl."""
    packages = _bootstrap_packages(script)
    assert "curl" not in packages, (
        "AL2023 ships curl-minimal; do not request the conflicting full curl RPM"
    )


def test_al2023_bootstrap_uses_the_native_postgresql_client(script: str) -> None:
    """RHEL PGDG RPMs require a libldap ABI that AL2023 does not ship."""
    assert "postgresql18" in _bootstrap_packages(script), (
        "install AL2023's postgresql18 package, which matches the Aurora PostgreSQL 18 "
        "server, instead of a RHEL PGDG client RPM"
    )
    assert "PGDG_BASE" not in script, (
        "do not mix RHEL PGDG RPMs into AL2023; they need unavailable libldap.so.2"
    )
    assert "sslnegotiation=direct" not in script, (
        "keep psql on the standard TLS negotiation with sslmode=verify-full; direct "
        "negotiation is a laptop network workaround, not the event host's path"
    )
    assert "psql --version | grep -Eq '^psql \\(PostgreSQL\\) 18\\.'" in script, (
        "verify the AL2023 PostgreSQL 18 client was installed before using psql"
    )


def test_bootstrap_blocks_commits_without_breaking_diff(script: str) -> None:
    """The checkout must refuse commits while still reading as a working tree.

    A committed lab edit empties the diff a participant is asked to inspect, and
    it leaves a checkout whose history no longer matches the pinned revision.
    Reading stays intact because the bootstrap asserts the Lab 1 seam with
    `git diff --name-only` and the API records `source_worktree_dirty`.
    """
    assert "core.hooksPath /opt/mosaic-workshop/git-hooks" in script, (
        "point core.hooksPath at a hook directory outside the checkout"
    )
    assert "/opt/mosaic-workshop/git-hooks/pre-commit" in script, (
        "install a pre-commit hook that refuses commits"
    )
    assert "Commits are disabled in this workshop checkout." in script, (
        "the refusal must explain itself to a participant"
    )
    assert ".githooks" not in script, (
        "a hook directory inside the checkout shows up as untracked in git status"
    )
    assert 'git -C "$REPO" diff --name-only' in script, (
        "the Lab 1 seam assertion still depends on reading the diff"
    )


def test_bare_psql_reaches_aurora_from_any_shell(script: str) -> None:
    """`psql` with no arguments and "$DATABASE_URL" must both work in a new shell.

    Twenty-seven lab commands use "$DATABASE_URL". The guide sourced .env once on
    the introduction page, so a second terminal ran them as psql "" and fell back
    to a Unix socket that does not exist on this host.
    """
    assert "[ -r '$REPO/.env' ] && . '$REPO/.env'" in script, (
        "every interactive shell must load the generated .env"
    )
    for variable in ("PGHOST", "PGPORT", "PGUSER", "PGDATABASE", "PGSSLMODE"):
        assert f"export {variable}=" in script, (
            f"libpq needs {variable} for a bare psql invocation"
        )
    assert "/.pgpass" in script, (
        "the password belongs in ~/.pgpass, not the environment"
    )
    assert 'chmod 600 "/home/$CODE_EDITOR_USER/.pgpass"' in script, (
        "libpq refuses a ~/.pgpass that is not 0600"
    )
    assert "psql -X -Atc 'SELECT 1'" in script, (
        "prove the participant connection during bootstrap, not at the lab"
    )


def test_code_editor_hides_git_and_is_legible(script: str) -> None:
    """No source-control decorations, and readable at the back of a room."""
    assert '"git.enabled": false' in script, (
        "the injected Lab 1 seam showed as a modified badge a participant may revert"
    )
    assert '"workbench.colorTheme": "Default Dark Modern"' in script
    assert '"editor.fontSize": 16' in script
    assert '"terminal.integrated.fontSize": 18' in script
    assert '"window.zoomLevel"' in script, "whole-UI scale, not just the editor font"
    assert '"terminal.foreground": "#FFFFFF"' in script, (
        "participant commands need full contrast against the dark terminal"
    )
    assert all(
        fragment in script
        for fragment in (
            "export PS1=",
            "\\033[01;32m",
            "\\033[01;34m",
            "\\u:",
            "\\w",
        )
    ), "the participant shell must distinguish identity from the working path"


def test_claude_code_skips_its_first_run_prompt(script: str) -> None:
    """Onboarding is version-gated, so the flag alone is not enough."""
    assert '"hasCompletedOnboarding"' in script, "the flag itself"
    assert '"lastOnboardingVersion"' in script, (
        "onboarding re-runs when the recorded version predates the installed CLI"
    )
    assert "$CLAUDE_CODE_VERSION" in script, (
        "the install and the onboarding version must come from one pin"
    )


def test_bootstrap_never_executes_a_file_it_does_not_create(script: str) -> None:
    """Every interpreter target must exist on the box by the time it runs.

    A previous revision called python3.13 on a helper under /opt that nothing ever
    copied there, and the contract test asserted only that the *filename* appeared
    in the script, so it passed while the path was unreachable. Assert the path is
    real instead of asserting a string is present.
    """
    invocations = re.findall(
        r"(?:python3\.13|python3|bash|sh)\s+((?:/|\$)[^\s\\'\"]+)", script
    )
    unreachable = []
    for target in set(invocations):
        if target.startswith("$REPO"):
            continue  # the checkout, verified against SOURCE_REVISION earlier
        created = (
            f'cat >"{target}"' in script
            or f"cat >{target}" in script
            or f"install -d {target}" in script
            or f'-o "$CODE_EDITOR_USER" -g "$CODE_EDITOR_USER" {target}' in script
        )
        if not created:
            unreachable.append(target)
    assert not unreachable, (
        f"bootstrap executes paths it never creates: {sorted(unreachable)}; "
        "inline the code or install the file before calling it"
    )


def test_code_editor_opens_a_terminal_and_skips_the_trust_prompt(script: str) -> None:
    """First open should land in a terminal with no dialogs in the way.

    A folderOpen task only fires from the .vscode of the folder Code Editor
    actually includes: `$REPO` under 04 - Explore Mosaic source, not its parent. And
    without task.allowAutomaticTasks the editor prompts instead of running it, so
    both halves have to be present for the terminal to appear by itself.
    """
    assert '"runOn": { "runOn"' not in script, "runOptions is the wrapping key"
    assert '"runOn": "folderOpen"' in script, "the task must run on folder open"
    assert '"$REPO/.vscode"' in script, (
        "write the task into the opened folder, not the parent"
    )
    assert '"task.allowAutomaticTasks": "on"' in script, (
        "without this Code Editor prompts rather than running the task"
    )
    for key in (
        '"security.workspace.trust.enabled": false',
        '"security.workspace.trust.startupPrompt": "never"',
    ):
        assert key in script, f"missing workspace-trust suppression: {key}"
    assert ".code-editor-server/data/User" in script, (
        "user settings belong in the server's own user-data directory"
    )


@pytest.mark.parametrize("success_at, expected_code", [(3, 0), (9, 7)])
def test_bootstrap_network_retry_runs_and_propagates_failure(
    script, tmp_path, success_at, expected_code
):
    """Execute the real helper with an intermittent command, without sleeping."""
    import subprocess

    helper = re.search(
        r"^network_retry\(\) \{[\s\S]*?^\}", script, re.MULTILINE
    ).group()
    program = (
        helper
        + f"""
count=0
sleep() {{ :; }}
flaky() {{ count=$((count+1)); (( count >= {success_at} )) && return 0; return 7; }}
network_retry flaky
status=$?
echo "attempts=$count"
exit "$status"
"""
    )
    result = subprocess.run(
        ["bash", "-c", program], text=True, capture_output=True, check=False
    )
    assert result.returncode == expected_code
    assert f"attempts={min(success_at, 5)}" in result.stdout


@pytest.mark.parametrize("scenario", ["existing", "missing", "denied", "unnamed"])
def test_editor_url_lookup_never_waits_for_dependent_cloudfront(
    script, tmp_path, scenario
):
    """One lookup, never a wait: a distribution not yet created only hides the link."""
    import os
    import subprocess

    start = script.index("CODE_EDITOR_DOMAIN=''\n")
    lookup_end = 'the storefront hides its editor link"\nfi\n'
    end = script.index(lookup_end, start) + len(lookup_end)
    calls = tmp_path / "aws-calls"
    sleeps = tmp_path / "sleeps"
    program = r"""
set -euo pipefail
aws() {
  printf '%s\n' "$*" >>"$AWS_CALLS"
  case "$SCENARIO" in
    existing) printf '%s\n' 'editor.example.test' ;;
    missing) printf '%s\n' 'None' ;;
    denied) return 1 ;;
    *) return 2 ;;
  esac
}
sleep() { printf '%s\n' "$*" >>"$SLEEPS"; }
""" + script[start:end]
    result = subprocess.run(
        ["bash", "-c", program],
        env={
            **os.environ,
            "REPO": str(tmp_path),
            "HOME_FOLDER": "/workshop",
            "WORKSHOP_NAME": "" if scenario == "unnamed" else "test-workshop",
            "AWS_CALLS": str(calls),
            "SLEEPS": str(sleeps),
            "SCENARIO": scenario,
        },
        text=True,
        capture_output=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    assert not sleeps.exists(), (
        "Editor discovery rule: bootstrap slept for dependent CloudFront; "
        "use one optional lookup because the distribution needs bootstrap success"
    )
    invocations = calls.read_text().splitlines() if calls.exists() else []
    assert len(invocations) == (0 if scenario == "unnamed" else 1)
    assert all(
        call.startswith("cloudfront list-distributions ") for call in invocations
    )
    environment = tmp_path / ".env"
    if scenario == "existing":
        assert environment.read_text() == (
            "MOSAIC_CODE_EDITOR_URL='https://editor.example.test/"
            "?workspace=/workshop/sample-agentic-hybrid-retrieval-aurora-postgresql/Mosaic.code-workspace'\n"
        )
    else:
        assert not environment.exists()
        assert "storefront hides its editor link" in result.stdout


def _assert_editor_install_owns_parent_directories(script):
    """GNU install assigns -o/-g only to named paths, leaving parents root-owned."""
    import subprocess

    constants = re.search(
        r"^CODE_EDITOR_VERSION=.*?^CODE_EDITOR_ARCHIVE=[^\n]*",
        script,
        re.MULTILINE | re.DOTALL,
    )
    install = re.search(
        r'^install -d -o "\$CODE_EDITOR_USER".*?/\.local/bin"$',
        script,
        re.MULTILINE | re.DOTALL,
    )
    assert constants and install, (
        "restore the Code Editor directory setup before its download"
    )
    result = subprocess.run(
        [
            "bash",
            "-c",
            "set -eu\nCODE_EDITOR_USER=participant\n"
            'install() { printf "%s\\n" "$@"; }\n'
            + constants.group()
            + "\n"
            + install.group(),
        ],
        text=True,
        capture_output=True,
        check=True,
    )
    arguments = result.stdout.splitlines()
    assert arguments[:5] == ["-d", "-o", "participant", "-g", "participant"]
    paths = {Path(value) for value in arguments[5:]}
    home = Path("/home/participant")
    assert home / ".local/bin" in paths, "the actual editor install must execute"
    missing = {
        parent
        for path in paths
        for parent in path.parents
        if parent.is_relative_to(home) and parent != home and parent not in paths
    }
    assert not missing, (
        "bootstrap ownership rule: install -d leaves unnamed parents root-owned; "
        f"offending paths={sorted(map(str, missing))}; "
        "fix: name each parent in install -d -o/-g so participant uv sync can "
        "create ~/.local/share/uv/python"
    )


def test_editor_install_owns_parent_directories(script):
    _assert_editor_install_owns_parent_directories(script)


@pytest.mark.parametrize("parent", [".local", ".local/lib"])
def test_editor_ownership_check_rejects_unnamed_parents(script, parent):
    operand = f'"/home/$CODE_EDITOR_USER/{parent}" '
    assert operand in script
    broken = script.replace(operand, "", 1)
    with pytest.raises(AssertionError, match="bootstrap ownership rule"):
        _assert_editor_install_owns_parent_directories(broken)


def test_editor_ownership_check_allows_a_different_editor_version(script):
    changed = re.sub(
        r"^CODE_EDITOR_VERSION=.*$",
        "CODE_EDITOR_VERSION='v9.9.9'",
        script,
        count=1,
        flags=re.MULTILINE,
    )
    assert changed != script
    _assert_editor_install_owns_parent_directories(changed)


def test_bootstrap_verifies_database_hostname_and_ca(script):
    assert (
        script.count(
            "?sslmode=verify-full&sslrootcert=/etc/pki/mosaic/rds-ca-bundle.pem"
        )
        == 2
    )
    assert "export PGSSLMODE=verify-full" in script
    assert "export PGSSLROOTCERT=/etc/pki/mosaic/rds-ca-bundle.pem" in script
    assert (
        "https://truststore.pki.rds.amazonaws.com/$AWS_REGION/$AWS_REGION-bundle.pem"
        in script
    )
    assert script.index("chmod 644 /etc/pki/mosaic/rds-ca-bundle.pem") < script.index(
        "DATABASE_URL=$(python3.13"
    )


def test_bootstrap_redacts_before_truncating_and_handles_encoded_passwords(
    script, tmp_path
):
    import os
    import subprocess
    from urllib.parse import quote

    secret = "test-only!password/with:symbols"
    log = tmp_path / "bootstrap.log"
    log.write_text("x" * 4100 + secret + " " + quote(secret, safe=""))
    helper = re.search(
        r"^failure_reason\(\) \{[\s\S]*?^\}", script, re.MULTILINE
    ).group()
    helper = helper.replace("/var/log/mosaic-bootstrap.log", str(log))
    result = subprocess.run(
        ["bash", "-c", helper + "\nfailure_reason"],
        env={**os.environ, "DB_PASSWORD": secret},
        capture_output=True,
        text=True,
        check=True,
    )
    assert secret not in result.stdout and quote(secret, safe="") not in result.stdout
    assert "[REDACTED]" in result.stdout
    assert len(result.stdout) <= 900


def test_bootstrap_prepares_the_participant_image_builder(script: str) -> None:
    assert "docker" in _bootstrap_packages(script)
    assert "systemctl enable --now docker" in script
    assert 'usermod -aG wheel,docker "$CODE_EDITOR_USER"' in script
    assert "MOSAIC_RUNTIME_IMAGE_REPOSITORY" in script
    assert "MOSAIC_RUNTIME_CODE_BUCKET" not in script


@pytest.mark.parametrize("curl_status", [0, 22])
def test_failure_marker_requires_an_acknowledged_signal(script, tmp_path, curl_status):
    import subprocess

    marker = tmp_path / "failure-signalled"
    handler = re.search(
        r"^signal_failure\(\) \{[\s\S]*?^\}", script, re.MULTILINE
    ).group()
    handler = handler.replace("/run/mosaic-bootstrap-failure-signalled", str(marker))
    result = subprocess.run(
        [
            "bash",
            "-c",
            f"""
set -Eeuo pipefail
BOOTSTRAP_WAIT_HANDLE=https://example.invalid
failure_reason() {{ printf 'Memory acceptance failed'; }}
curl() {{ return {curl_status}; }}
{handler}
signal_failure 17
""",
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 17
    assert marker.exists() is (curl_status == 0)


def test_participant_owns_the_lab_record_directory(script: str) -> None:
    """Root-run deployment steps create .local; the participant must own it.

    Every lab start writes .local/lab-N as the participant. Chowning only
    .local/agentcore left .local itself root-owned, and the first lab stopped
    with a PermissionError on a fresh account.
    """
    last_root_step = script.rindex("scripts/deploy_agentcore.py connect-bootstrap")
    chown = script.find(
        'chown -R "$CODE_EDITOR_USER:$CODE_EDITOR_USER" "$REPO/.local"\n'
    )
    check = script.find('sudo -u "$CODE_EDITOR_USER" -H test -w "$REPO/.local"')
    assert last_root_step < chown < check
    assert "deploy_agentcore.py" not in script[check:].split("\nchown", 1)[0]


def test_bootstrap_requires_both_wait_handles(script: str) -> None:
    """The launcher-started host releases two gates; a missing handle stops it at once."""
    block = re.search(
        r"^required_environment=\((.*?)^\)", script, re.MULTILINE | re.DOTALL
    )
    assert block, "the bootstrap's required_environment list could not be found"
    assert {"BOOTSTRAP_WAIT_HANDLE", "IMAGE_READY_WAIT_HANDLE"} <= set(
        block.group(1).split()
    )


def test_failure_releases_the_image_ready_gate_too(script, tmp_path):
    """A failure before the image is published must not hold the stack for two hours.

    The image-ready condition hears the failure first, and an unreachable image-ready
    handle must not cost the bootstrap condition its redacted cause.
    """
    import subprocess

    calls = tmp_path / "calls"
    marker = tmp_path / "failure-signalled"
    handler = re.search(
        r"^signal_failure\(\) \{[\s\S]*?^\}", script, re.MULTILINE
    ).group()
    handler = handler.replace("/run/mosaic-bootstrap-failure-signalled", str(marker))
    result = subprocess.run(
        [
            "bash",
            "-c",
            f"""
set -Eeuo pipefail
BOOTSTRAP_WAIT_HANDLE=https://bootstrap.invalid
IMAGE_READY_WAIT_HANDLE=https://image-ready.invalid
failure_reason() {{ printf 'Memory acceptance failed'; }}
curl() {{
  local url="${{*: -1}}"
  printf '%s\\n' "$url" >> '{calls}'
  [[ "$url" == *image-ready* ]] && return 22
  return 0
}}
{handler}
signal_failure 17
""",
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 17, result.stderr
    assert calls.read_text().split() == [
        "https://bootstrap.invalid",
        "https://image-ready.invalid",
    ]
    assert marker.exists()


def test_the_bootstrap_takes_its_region_from_the_stack(script: str) -> None:
    """Workshop Studio can deploy an event to us-east-1 or us-west-2; nothing may assume one.

    The stack passes AWS_REGION; a literal Region would point Claude Code, or anything
    else, at a Region the event does not run in, which fails when that Region is down.
    """
    literals = sorted(
        set(re.findall(r"\b[a-z]{2}-(?:east|west|north|south|central)-\d\b", script))
    )
    assert not literals, (
        f"the bootstrap names {literals}; use $AWS_REGION from the stack"
    )
    profile = script.split("cat >/etc/profile.d/mosaic-claude.sh", 1)[1].split(
        "\nEOF", 1
    )[0]
    assert "export AWS_REGION=$AWS_REGION" in profile
    assert "export AWS_DEFAULT_REGION=$AWS_REGION" in profile
    assert "<<'EOF'" not in profile.splitlines()[0], (
        "a quoted heredoc writes $AWS_REGION literally"
    )


def test_claude_code_is_pinned_to_an_exact_version(script: str) -> None:
    """@latest changed every new event's coach overnight on 21 October.

    A pin changes only when someone moves it and repeats the fresh-event checks.
    """
    installs = re.findall(r'npm install -g "@anthropic-ai/claude-code@([^"]+)"', script)
    assert len(installs) == 1, f"expected one Claude Code install, found {installs}"
    assert re.fullmatch(r"\d+\.\d+\.\d+", installs[0]), (
        f"Claude Code is installed as @{installs[0]}; pin an exact version such as 2.1.352"
    )


def test_claude_code_is_new_enough_for_auto_mode(script: str) -> None:
    """From 16 February 2027 auto mode's checks need Claude Code 2.1.345 or later."""
    pin = re.search(r'"@anthropic-ai/claude-code@(\d+)\.(\d+)\.(\d+)"', script)
    assert pin, "no exact Claude Code pin found"
    assert tuple(map(int, pin.groups())) >= (2, 1, 345), (
        f"Claude Code {'.'.join(pin.groups())} is below 2.1.345; "
        "auto mode's checks can turn into prompts or denials"
    )


def _heredoc(script: str, opener: str) -> str:
    return script.split(opener, 1)[1].split("\n", 1)[1].split("\nEOF", 1)[0]


def test_the_coach_starts_in_auto_mode_by_an_explicit_setting(script: str) -> None:
    """The mode is set, never left to Claude Code's default, and nothing removes it."""
    settings = json.loads(
        _heredoc(script, "cat >/etc/claude-code/managed-settings.json")
    )
    assert settings == {"permissions": {"defaultMode": "auto"}}


def test_the_coach_is_told_to_stop_after_the_edit_it_was_asked_for(script: str) -> None:
    """Auto mode asks for no approval, so one request must not run the rest of a lab."""
    guidance = " ".join(_heredoc(script, '.claude/CLAUDE.md" <<').split())
    assert "make that edit, show it and stop" in guidance
    assert "only when they ask for it" in guidance


def test_enter_never_accepts_an_editor_suggestion(script: str) -> None:
    """Typing `FROM fuzzy` and Enter saved `FROM fuzzy_limit` on the 14 December walk."""
    settings = json.loads(
        _heredoc(script, 'cat >"$CODE_EDITOR_SETTINGS/settings.json"')
    )
    assert settings["editor.acceptSuggestionOnEnter"] == "off"

    workspace = json.loads((ROOT / "Mosaic.code-workspace").read_text())["settings"]
    assert "editor.acceptSuggestionOnEnter" not in workspace


def test_claude_code_installs_no_editor_extension(script: str) -> None:
    """The coach's first run installed Open VSX's newest extension, unpinned.

    On 11 November it was 2.1.322 beside the pinned CLI 2.1.312, with two activity-bar
    icons, a PORTS badge and a welcome screen that interrupted a minute later.
    """
    profile = script.split("cat >/etc/profile.d/mosaic-claude.sh", 1)[1].split(
        "\nEOF", 1
    )[0]
    assert "export CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL=1" in profile.splitlines()
    assert "--install-extension" not in script


def _executable_lines(script: str) -> list[str]:
    """The script's own commands: no comment lines, no heredoc bodies.

    A heredoc body is data written to another file (a git hook, a unit file), so an
    `exit 1` inside it is not this script's exit.
    """
    lines: list[str] = []
    terminator: str | None = None
    for line in script.splitlines():
        if terminator is not None:
            if line.strip() == terminator:
                terminator = None
            continue
        opener = re.search(r"<<-?\s*(['\"]?)([A-Za-z_]+)\1", line)
        if opener and not line.lstrip().startswith("#"):
            terminator = opener.group(2)
        if not line.lstrip().startswith("#"):
            lines.append(line)
    return lines


def test_heredoc_filter_drops_bodies_and_comments() -> None:
    sample = "a\n# exit 1\ncat >f <<'EOF'\nexit 1\nEOF\nb\n"
    assert _executable_lines(sample) == ["a", "cat >f <<'EOF'", "b"]


def test_every_exit_one_after_the_trap_reports_its_cause(script: str) -> None:
    """A bare `exit 1` skips the ERR trap, so the redacted log tail never leaves the host.

    The one sanctioned bare exit follows a failed SUCCESS signal: the wait condition
    already refused signals, so the UserData wrapper's FAILURE path owns that case.
    """
    lines = _executable_lines(script)
    trap = next(i for i, line in enumerate(lines) if "trap 'signal_failure" in line)
    sanctioned = 0
    offenders = []
    for number, line in enumerate(lines[trap:], start=trap):
        if not re.search(r"\bexit 1\b", line):
            continue
        if "SUCCESS signal failed" in "\n".join(lines[number - 3 : number]):
            sanctioned += 1
        else:
            offenders.append(line.strip())
    assert not offenders, (
        f"exit 1 bypasses the ERR trap; use signal_failure 1: {offenders}"
    )
    assert sanctioned == 1


def test_bootstrap_log_is_appended_not_truncated(script: str) -> None:
    """The UserData loader already tees its own output into this file."""
    first_exec = next(
        line for line in _executable_lines(script) if line.startswith("exec >")
    )
    assert "tee -a /var/log/mosaic-bootstrap.log" in first_exec, first_exec


def test_failure_cause_is_signalled_before_image_ready(script: str) -> None:
    """Rollback can begin after the first signal; the cause must already be sent."""
    body = re.search(r"^signal_failure\(\) \{[\s\S]*?^\}", script, re.MULTILINE).group()
    assert body.index('"$BOOTSTRAP_WAIT_HANDLE"') < body.index(
        '"$IMAGE_READY_WAIT_HANDLE"'
    )


def test_stage_bootstrap_retries_network_failures(script: str) -> None:
    """Image build and push are network-bound; image_digest makes a rerun resumable."""
    lines = _executable_lines(script)
    index = next(
        i
        for i, line in enumerate(lines)
        if "deploy_agentcore.py stage-bootstrap" in line
    )
    call = " ".join(lines[index - 1 : index + 1])
    assert "network_retry" in call, call


def test_ci_runs_the_interpreter_and_node_the_event_host_installs():
    """A range lets CI test a runtime no event runs."""
    root = Path(__file__).resolve().parents[1]
    bootstrap = (root / "deploy/mosaic-bootstrap.sh").read_text()
    node = re.search(r"^NODE_VERSION='v([\d.]+)'$", bootstrap, re.MULTILINE).group(1)
    python = (root / ".python-version").read_text().strip()
    workflows = "\n".join(
        path.read_text() for path in (root / ".github/workflows").glob("*.yml")
    )
    assert set(re.findall(r"node-version: '([^']+)'", workflows)) == {node}
    assert set(re.findall(r"python-version: '([^']+)'", workflows)) == {python}
