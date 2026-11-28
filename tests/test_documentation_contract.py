"""Keep release documentation aligned with executable source contracts."""

from __future__ import annotations

import ast
import json
import re
import subprocess
from itertools import accumulate, pairwise
from pathlib import Path

from fastapi.routing import APIRoute

from service.main import app

ROOT = Path(__file__).resolve().parents[1]


def test_api_contract_documents_every_application_route():
    contract = (ROOT / "docs" / "api-contract.md").read_text(encoding="utf-8")
    documented = set(re.findall(r"`(GET|POST|PUT|DELETE) (/api/[^`]+)`", contract))
    actual = {
        (method, route.path)
        for route in app.routes
        if isinstance(route, APIRoute) and route.path.startswith("/api/")
        for method in route.methods
        if method in {"GET", "POST", "PUT", "DELETE"}
    }

    assert actual <= documented, (
        f"docs/api-contract.md omits shipped routes: {sorted(actual - documented)}"
    )


def test_development_guide_derives_the_aurora_integration_test_count():
    module = ast.parse(
        (ROOT / "tests" / "test_sql_integration.py").read_text(encoding="utf-8")
    )
    test_count = sum(
        isinstance(node, ast.FunctionDef) and node.name.startswith("test_")
        for node in module.body
    )
    guide = (ROOT / "docs" / "development.md").read_text(encoding="utf-8")

    assert f"includes {test_count} integration tests against Aurora" in guide


def test_readiness_places_the_python_gate_under_aurora():
    readiness = (ROOT / "READINESS.md").read_text(encoding="utf-8")
    repository_gates, aurora_and_after = readiness.split("## Aurora-backed gates", 1)
    aurora_gates = aurora_and_after.split("## Clean-account acceptance test", 1)[0]

    assert "make test" not in repository_gates
    assert "make test" in aurora_gates


def test_api_contract_pins_the_scorecard_pending_prefix():
    from service.scorecard import PENDING_TEXT

    contract = (ROOT / "docs" / "api-contract.md").read_text(encoding="utf-8")
    assert f"`{PENDING_TEXT}`" in contract
    assert "source_revision` equals" not in contract


def test_instructor_guide_60_minute_table_matches_the_mission_contract():
    """`data/evals/mosaic_labs_missions.json` owns lab timing (AGENTS.md); a
    hand-maintained clock table is a second copy the moment it drifts."""
    missions = json.loads(
        (ROOT / "data" / "evals" / "mosaic_labs_missions.json").read_text(
            encoding="utf-8"
        )
    )
    session = missions["session"]
    duration_by_stage = {
        mission["stage"]: mission["duration_minutes"]
        for mission in missions["missions"]
    }

    guide = (ROOT / "docs" / "instructor-guide.md").read_text(encoding="utf-8")
    table = guide.split("## 60-minute path", 1)[1].split("\n## ", 1)[0]
    rows = re.findall(
        r"\|\s*(\d{2}):(\d{2})-(\d{2}):(\d{2})\s*\|\s*([^|]+?)\s*\|", table
    )
    assert rows, "expected a parseable clock table under '## 60-minute path'"

    minutes_by_row = {}
    for start_h, start_m, end_h, end_m, label in rows:
        start = int(start_h) * 60 + int(start_m)
        end = int(end_h) * 60 + int(end_m)
        minutes_by_row[label.strip()] = end - start

    assert minutes_by_row["Retrieve"] == duration_by_stage["retrieve"]
    assert minutes_by_row["Rank"] == duration_by_stage["rank"]
    assert minutes_by_row["Reason"] == duration_by_stage["reason"]
    assert (
        minutes_by_row["Presentation, then Getting started"]
        == session["orientation_minutes"]
    )
    # A session with no wrap-up minutes has no wrap-up row; a row that remains must agree.
    assert (
        minutes_by_row.get("Wrap-up and Q&A", 0)
        == session["contingency_minutes"] + session["scorecard_minutes"]
    )
    assert sum(minutes_by_row.values()) == session["total_minutes"]

    durations = [session["orientation_minutes"], *duration_by_stage.values()]
    expected_slots = list(pairwise(accumulate(durations, initial=0)))
    for page in ("workshop.md", "docs/retrieval-curriculum.md"):
        text = (ROOT / page).read_text(encoding="utf-8")
        slots = re.findall(r"^\| (\d+)[–-](\d+)(?: min)? \|", text, re.MULTILINE)
        assert [(int(start), int(end)) for start, end in slots] == expected_slots, (
            f"{page}: align the session timetable with the mission contract {expected_slots}"
        )


AGENT_RULES = ROOT / "AGENTS.md"
REPO_PATH = re.compile(
    r"(?<![\w./-])(?:data|db|deploy|docs|labs|scripts|service|skills|tests|ui)/"
    r"(?:[\w./-]*[\w/])?"
)
MARKDOWN_LINK = re.compile(r"\]\((?!https?:|mailto:)([^)\s#]+)")


def missing_repo_paths(text: str, root: Path = ROOT) -> list[str]:
    """Repository paths and relative links named in `text` that do not exist."""
    named = set(REPO_PATH.findall(text)) | set(MARKDOWN_LINK.findall(text))
    return sorted(path for path in named if not (root / path).exists())


def test_claude_md_only_imports_the_shared_agent_rules():
    """Claude Code reads the rules every other agent reads, so no rule can live
    only in `CLAUDE.md`. Falsifier: any line besides the import."""
    assert (ROOT / "CLAUDE.md").read_text(encoding="utf-8") == "@AGENTS.md\n", (
        "CLAUDE.md rule: it must contain only '@AGENTS.md'; move shared rules into "
        "AGENTS.md and one maintainer's notes into the Git-ignored CLAUDE.local.md"
    )


def test_git_ignores_the_local_agent_notes():
    """`CLAUDE.local.md` holds one maintainer's notes, which must never reach a
    participant checkout or this public history. Falsifier: `AGENTS.md`, which Git
    tracks, is reported as not ignored."""

    def check_ignore(name: str) -> int:
        command = ["git", "check-ignore", "--no-index", "-q", name]
        return subprocess.run(command, cwd=ROOT, check=False).returncode

    assert check_ignore("CLAUDE.local.md") == 0, (
        "Local agent notes rule: Git does not ignore CLAUDE.local.md; "
        "add /CLAUDE.local.md to .gitignore"
    )
    assert check_ignore("AGENTS.md") == 1


def test_every_repository_path_in_the_agent_rules_exists():
    """A renamed script or page would leave the coach pointing at nothing."""
    missing = missing_repo_paths(AGENT_RULES.read_text(encoding="utf-8"))
    assert missing == [], (
        f"AGENTS.md path rule: {missing} do not exist; "
        "fix each path or remove the reference"
    )


def test_missing_repo_paths_reports_paths_that_do_not_exist():
    """Falsifier for the path rule: a script and a linked page that do not exist."""
    text = (
        "Run `uv run python scripts/no_such_script.py`, then read "
        "[the notes](docs/no_such_page.md) and [Start](START_HERE.md)."
    )
    assert missing_repo_paths(text) == [
        "docs/no_such_page.md",
        "scripts/no_such_script.py",
    ]
