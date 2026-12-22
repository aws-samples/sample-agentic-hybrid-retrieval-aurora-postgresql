import hashlib
import json
import subprocess
from pathlib import Path
from shutil import copy2, rmtree

import pytest

from scripts.lab_state import (
    LABS,
    REPO,
    lab_diff,
    lab_source_is_repaired,
    set_lab_state,
)
from service.lab_files import solution_path
from service.participant_commands import (
    DEPLOY_AGENT,
    DIFF_ANSWER,
    apply_solution_command,
)

PARTICIPANT_CHANNEL = """    UNION ALL
    SELECT product_id, 'fuzzy'::text AS channel, fuzzy_rank AS source_rank,
           fuzzy_score AS raw_score,
           mosaic_search.reciprocal_rank_contribution(fuzzy_rank, rrf_k)
               AS contribution
    FROM fuzzy"""


@pytest.fixture
def lab_repo(tmp_path: Path) -> Path:
    for relative_path in {definition[0] for definition in LABS.values()}:
        destination = tmp_path / relative_path
        destination.parent.mkdir(parents=True, exist_ok=True)
        copy2(REPO / relative_path, destination)
    return tmp_path


def _lab_bytes(repo: Path) -> dict[str, bytes]:
    return {
        relative_path: (repo / relative_path).read_bytes()
        for relative_path in {definition[0] for definition in LABS.values()}
    }


def participant_lab1(repo: Path) -> str:
    from scripts.lab_state import _replace_block

    path = repo / LABS[1][0]
    source = path.read_text()
    for (start, end, _, _), replacement in zip(
        LABS[1][1], (PARTICIPANT_CHANNEL,), strict=True
    ):
        source = _replace_block(source, start, end, replacement)
    path.write_text(source)
    return source


def test_lab1_accepts_the_participant_repair_that_passed_live_retrieval(lab_repo):
    participant_lab1(lab_repo)
    assert lab_source_is_repaired(1, repo=lab_repo)


def test_applied_lab1_accepts_the_participant_repair(lab_repo, monkeypatch):
    from unittest.mock import MagicMock

    from scripts.lab_state import read_applied_sql_state

    monkeypatch.setenv("MOSAIC_CATALOG_DATASET", "reviews-2023-v2")
    connection = MagicMock()
    source = participant_lab1(lab_repo)
    definition = source.split(
        "CREATE OR REPLACE FUNCTION mosaic_search.search_hybrid_rrf(", 1
    )[1].split("CREATE OR REPLACE FUNCTION", 1)[0]
    connection.execute.return_value.fetchone.return_value = {
        "definition": "CREATE OR REPLACE FUNCTION mosaic_search.search_hybrid_rrf("
        + definition
    }
    assert read_applied_sql_state(1, connection, repo=lab_repo).state == "applied"


def test_applied_lab1_does_not_accept_disconnected_name_mentions():
    from unittest.mock import MagicMock

    from scripts.lab_state import read_applied_sql_state

    connection = MagicMock()
    connection.execute.return_value.fetchone.return_value = {
        "definition": "-- search_fuzzy is missing\nSELECT product_id FROM fuzzy"
    }
    assert read_applied_sql_state(1, connection).state == "stale"


@pytest.mark.parametrize(
    ("old", "new"),
    [
        ("q, f, fuzzy_limit", "q, '{}'::jsonb, fuzzy_limit"),
        ("fuzzy_limit, fuzzy_threshold\n", "fuzzy_limit, 0.0\n"),
        ("UNION ALL", "UNION"),
        ("'fuzzy'::text", "'semantic'::text"),
        ("fuzzy_rank AS source_rank", "1 AS source_rank"),
        ("fuzzy_score AS raw_score", "fuzzy_rank AS raw_score"),
        ("(fuzzy_rank, rrf_k)", "(1, rrf_k)"),
        ("FROM fuzzy", "FROM semantic"),
    ],
)
def test_lab1_contract_rejects_changed_data_flow_and_restores(lab_repo, old, new):
    participant_lab1(lab_repo)
    path = lab_repo / LABS[1][0]
    original = path.read_bytes()
    assert old in original.decode()
    path.write_text(original.decode().replace(old, new))
    assert not lab_source_is_repaired(1, repo=lab_repo)
    path.write_bytes(original)
    assert path.read_bytes() == original
    assert lab_source_is_repaired(1, repo=lab_repo)


def test_lab1_contract_ignores_local_names_comments_and_projection_order(lab_repo):
    source = participant_lab1(lab_repo)
    source = source.replace("fuzzy AS (", "recovered /* still named */ AS (")
    source = source.replace("FROM fuzzy", "FROM recovered")
    source = source.replace("AS raw_score", "AS ignored_union_alias -- output name\n")
    (lab_repo / LABS[1][0]).write_text(source)
    assert lab_source_is_repaired(1, repo=lab_repo)


@pytest.mark.parametrize("lab", [1, 2, 3])
def test_source_gate_ignores_layout_but_preserves_the_repair(lab_repo, lab):
    from scripts.lab_state import _replace_block

    set_lab_state(lab, solved=True, repo=lab_repo)
    path = lab_repo / LABS[lab][0]
    original = path.read_bytes()
    source = original.decode()
    for start, end, fixed, _ in LABS[lab][1]:
        formatted = (
            fixed.replace("tools=tools,", "tools = tools,")
            if lab == 3
            else " ".join(fixed.split())
        )
        source = _replace_block(source, start, end, formatted)
    assert source.encode() != original
    path.write_text(source)
    assert lab_source_is_repaired(lab, repo=lab_repo)
    set_lab_state(lab, solved=False, repo=lab_repo)
    assert not lab_source_is_repaired(lab, repo=lab_repo)
    path.write_bytes(original)
    assert path.read_bytes() == original
    assert lab_source_is_repaired(lab, repo=lab_repo)


def test_source_gate_preserves_string_contents(lab_repo):
    set_lab_state(1, solved=True, repo=lab_repo)
    path = lab_repo / LABS[1][0]
    path.write_text(path.read_text().replace("'fuzzy'", "'tri gram'"))
    assert not lab_source_is_repaired(1, repo=lab_repo)


@pytest.mark.parametrize("later_lab", [2, 3])
def test_a_later_reset_keeps_the_participants_valid_lab1_repair(
    lab_repo: Path, later_lab: int
) -> None:
    participant_lab1(lab_repo)

    set_lab_state(later_lab, solved=False, repo=lab_repo)

    source = (lab_repo / LABS[1][0]).read_text()
    assert PARTICIPANT_CHANNEL in source
    assert lab_source_is_repaired(1, repo=lab_repo)
    assert not lab_source_is_repaired(later_lab, repo=lab_repo)


@pytest.mark.parametrize(
    "formula",
    [
        "SELECT 1.0 / (rrf_k + source_rank)",
        "select 1::float8 / (source_rank + rrf_k);",
        "SELECT 1 / (rrf_k::double precision + /* keep ranks */ source_rank)",
    ],
)
def test_lab3_reset_preserves_participant_lab2_formula(lab_repo, formula):
    from scripts.lab_state import _replace_block

    path = lab_repo / LABS[2][0]
    start, end, _, _ = LABS[2][1][0]
    path.write_text(_replace_block(path.read_text(), start, end, formula))
    original = path.read_bytes()
    assert lab_source_is_repaired(2, repo=lab_repo)

    changed = set_lab_state(3, solved=False, repo=lab_repo)

    assert changed == lab_repo / LABS[3][0]
    assert not lab_source_is_repaired(3, repo=lab_repo)
    assert path.read_bytes() == original
    assert lab_source_is_repaired(2, repo=lab_repo)


@pytest.mark.parametrize(
    "formula",
    [
        "SELECT 1.0 / (rrf_k + 1)",
        "SELECT 1.0 / (source_rank + source_rank)",
        "SELECT 1 / (rrf_k + source_rank)",
        "SELECT 1.0 / (rrf_k + source_rank) + 1",
        "SELECT 1.0 / (rrf_k + source_rank); SELECT 1",
    ],
)
def test_lab2_contract_rejects_wrong_formula_and_restores(lab_repo, formula):
    from scripts.lab_state import _replace_block

    path = lab_repo / LABS[2][0]
    original = path.read_bytes()
    assert lab_source_is_repaired(2, repo=lab_repo)
    start, end, _, _ = LABS[2][1][0]
    path.write_text(_replace_block(path.read_text(), start, end, formula))
    assert not lab_source_is_repaired(2, repo=lab_repo)
    path.write_bytes(original)
    assert path.read_bytes() == original
    assert lab_source_is_repaired(2, repo=lab_repo)


@pytest.mark.parametrize("lab", sorted(LABS))
def test_reset_and_solution_are_idempotent(lab_repo: Path, lab: int) -> None:
    set_lab_state(lab, solved=False, repo=lab_repo)
    first_reset = _lab_bytes(lab_repo)
    set_lab_state(lab, solved=False, repo=lab_repo)

    assert _lab_bytes(lab_repo) == first_reset
    assert not lab_source_is_repaired(lab, repo=lab_repo)
    assert all(
        lab_source_is_repaired(candidate, repo=lab_repo)
        for candidate in LABS
        if candidate != lab
    )

    set_lab_state(lab, solved=True, repo=lab_repo)
    first_solution = _lab_bytes(lab_repo)
    set_lab_state(lab, solved=True, repo=lab_repo)

    assert _lab_bytes(lab_repo) == first_solution
    assert all(lab_source_is_repaired(candidate, repo=lab_repo) for candidate in LABS)


@pytest.mark.parametrize(
    "identity",
    [
        {
            "name": "unrelated",
            "aurora": "18.3.0",
            "catalog": "mosaic_search.product_listing_view",
        },
        {"name": "mosaic_catalog", "aurora": "18.3.0", "catalog": None},
        {
            "name": "mosaic_catalog",
            "aurora": None,
            "catalog": "mosaic_search.product_listing_view",
        },
    ],
)
def test_reset_guard_rejects_wrong_environment(monkeypatch, identity):
    from unittest.mock import MagicMock

    from scripts.lab_state import assert_workshop_database

    connection = MagicMock()
    connection.__enter__.return_value = connection
    connection.execute.return_value.fetchone.return_value = identity
    monkeypatch.setattr("psycopg.connect", lambda *a, **kw: connection)
    monkeypatch.delenv("MOSAIC_WORKSHOP_DATABASE", raising=False)
    with pytest.raises(SystemExit, match="Workshop database rule"):
        assert_workshop_database("test-only")


def test_reset_guard_accepts_named_aurora_and_rejects_missing_dsn(monkeypatch):
    from unittest.mock import MagicMock

    from scripts.lab_state import assert_workshop_database

    connection = MagicMock()
    connection.__enter__.return_value = connection
    connection.execute.return_value.fetchone.return_value = {
        "name": "named_workshop",
        "aurora": "18.3.0",
        "catalog": "mosaic_search.product_listing_view",
    }
    monkeypatch.setattr("psycopg.connect", lambda *a, **kw: connection)
    monkeypatch.setenv("MOSAIC_WORKSHOP_DATABASE", "named_workshop")
    assert_workshop_database("test-only")
    with pytest.raises(
        SystemExit, match="DATABASE_URL is missing; fix: open a new terminal"
    ):
        assert_workshop_database(None)


def test_reset_checks_identity_before_editing_files(monkeypatch):
    from scripts import lab_state

    monkeypatch.setattr(
        "sys.argv", ["lab_state.py", "reset", "--lab", "1", "--source-only"]
    )

    def refuse(_):
        raise SystemExit("wrong database")

    monkeypatch.setattr(lab_state, "assert_workshop_database", refuse)
    monkeypatch.setattr(
        lab_state,
        "set_lab_state",
        lambda *_, **__: pytest.fail("edited before identity check"),
    )
    with pytest.raises(SystemExit, match="wrong database"):
        lab_state.main()


@pytest.mark.parametrize("lab", [1, 2])
def test_applied_state_reads_the_catalog_served_by_the_api(monkeypatch, lab):
    from unittest.mock import MagicMock

    from scripts.checks.retrieval_profile import load_profile
    from scripts.lab_state import read_applied_sql_state

    monkeypatch.setenv("MOSAIC_CATALOG_DATASET", "reviews-2023-v2")
    k = load_profile().rrf_k
    connection = MagicMock()
    connection.execute.return_value.fetchone.return_value = {
        "definition": (REPO / LABS[lab][0]).read_text(),
        "first_contribution": 1 / (k + 1),
        "second_contribution": 1 / (k + 2),
    }
    assert read_applied_sql_state(lab, connection).state == "applied"
    sql, *params = connection.execute.call_args.args
    named = " ".join([sql, *(str(value) for value in (params[0] if params else ()))])
    assert "mosaic_search." in named
    assert "mosaic_live_search" not in named


PARTICIPANT_LAB3 = """    prompt = instructions + "\\nKeep the answer concise."
    result = Agent(model=model, tools=tools, system_prompt=prompt, hooks=hooks, callback_handler=None)
    return result"""


def test_lab3_accepts_extra_instructions_and_local_variable_names(lab_repo):
    from scripts.lab_state import _replace_block

    path = lab_repo / LABS[3][0]
    start, end, _, _ = LABS[3][1][0]
    path.write_text(_replace_block(path.read_text(), start, end, PARTICIPANT_LAB3))
    assert lab_source_is_repaired(3, repo=lab_repo)


def test_lab3_probe_binds_the_same_arguments_as_the_installed_strands_sdk():
    from inspect import Parameter, signature

    from strands import Agent

    from scripts.agent_assembly_probe import constructor_stub

    namespace = {}
    exec("from __future__ import annotations\n" + constructor_stub(), namespace)  # noqa: S102

    def call_shape(function):
        return [
            (p.name, p.kind, p.default is Parameter.empty)
            for p in signature(function).parameters.values()
        ]

    assert call_shape(namespace["Agent"]) == call_shape(Agent)


@pytest.mark.parametrize(
    "body",
    [
        "    return Agent(model, tools=tools, system_prompt=instructions, hooks=hooks, callback_handler=None)",
        "    return Agent(model, None, tools, instructions, None, None, hooks=hooks)",
    ],
)
def test_lab3_accepts_agent_arguments_passed_by_position(lab_repo, body):
    from scripts.lab_state import _replace_block

    path = lab_repo / LABS[3][0]
    start, end, _, _ = LABS[3][1][0]
    path.write_text(_replace_block(path.read_text(), start, end, body))
    assert lab_source_is_repaired(3, repo=lab_repo)


@pytest.mark.parametrize(
    "body",
    [
        "    pass",
        "    raise NotImplementedError()",
        "    return {}",
        "    return Agent(model=model, tools=[], system_prompt=instructions, hooks=hooks)",
        "    return Agent(model=None, tools=tools, system_prompt=instructions, hooks=hooks)",
        "    return Agent(model=model, tools=tools, system_prompt='Invent products', hooks=hooks)",
        "    return Agent(model=model, tools=tools, system_prompt=instructions, hooks=[])",
        "    raise SystemExit(0)",
    ],
)
def test_lab3_rejects_missing_agent_parts_and_accepts_byte_identical_restore(
    lab_repo, body
):
    from scripts.lab_state import _replace_block

    path = lab_repo / LABS[3][0]
    original = path.read_bytes()
    start, end, _, _ = LABS[3][1][0]
    path.write_text(_replace_block(original.decode(), start, end, body))
    assert not lab_source_is_repaired(3, repo=lab_repo)
    path.write_bytes(original)
    assert path.read_bytes() == original
    assert lab_source_is_repaired(3, repo=lab_repo)


@pytest.mark.parametrize(
    ("body", "named"),
    [
        (
            "    return Agent(model=model, tools=tools, system_prompt='Recommend', hooks=hooks)",
            "system_prompt must keep the supplied instructions",
        ),
        (
            "    return Agent(model=model, tools=tools, system_prompt=instructions)",
            "hooks=hooks",
        ),
        (
            "    return Agent(model=model, system_prompt=instructions, hooks=hooks)",
            "tools=tools",
        ),
        (
            "    return Agent(tools=tools, system_prompt=instructions, hooks=hooks)",
            "model=model",
        ),
        (
            "    Agent(model=model, tools=tools, system_prompt=instructions, hooks=hooks)",
            "build one Agent and return it",
        ),
        (
            "    return Agent(model=model, tools=tools, system_prompt=instruction, hooks=hooks)",
            "create_agent raised NameError: name 'instruction' is not defined",
        ),
        (
            "    return Agent(model=model, tools=tools, system_prompt=instructions, hooks=hooks, callback_hander=None)",
            "unexpected keyword argument 'callback_hander'",
        ),
        (
            "    return Agent(model=model, tools=tools, system_prompt=instructions, hooks=hooks)",
            "callback_handler=None",
        ),
        (
            "    return Agent(model=model, tools=tools, system_prompt=instructions, hooks=hooks, callback_handler=print)",
            "callback_handler=None",
        ),
        ("    raise NotImplementedError()", "still raises NotImplementedError"),
    ],
)
def test_lab3_names_the_part_of_the_contract_an_edit_misses(lab_repo, body, named):
    from scripts.lab_state import _replace_block, lab3_problem

    path = lab_repo / LABS[3][0]
    start, end, _, _ = LABS[3][1][0]
    path.write_text(_replace_block(path.read_text(), start, end, body))
    assert named in lab3_problem(repo=lab_repo)


@pytest.mark.parametrize(
    "prompt", ['instructions + "\\nBe brief."', '"Be brief.\\n" + instructions']
)
def test_lab3_accepts_a_rule_before_or_after_the_instructions(lab_repo, prompt):
    from scripts.lab_state import _replace_block, lab3_problem

    path = lab_repo / LABS[3][0]
    start, end, _, _ = LABS[3][1][0]
    body = (
        f"    return Agent(model=model, tools=tools, system_prompt={prompt}, "
        "hooks=hooks, callback_handler=None)"
    )
    path.write_text(_replace_block(path.read_text(), start, end, body))
    assert lab3_problem(repo=lab_repo) is None


def _reference_agent(lab_repo):
    from scripts.lab_state import _replace_block

    path = lab_repo / LABS[3][0]
    start, end, _, _ = LABS[3][1][0]
    body = (
        "    return Agent(model=model, tools=tools, system_prompt=instructions, "
        "hooks=hooks, callback_handler=None)"
    )
    path.write_text(_replace_block(path.read_text(), start, end, body))


@pytest.fixture
def fresh_probe(monkeypatch):
    """Each probe test starts its own process instead of reusing an earlier answer."""
    from scripts import lab_state

    monkeypatch.setattr(lab_state, "_LAB3_PROBE_ANSWERS", {})
    return lab_state


def test_lab3_probe_allows_a_busy_host_ten_seconds(lab_repo, monkeypatch, fresh_probe):
    """A slow interpreter start on a loaded event host must not read as unrepaired."""
    lab_state = fresh_probe
    _reference_agent(lab_repo)
    seen = []
    real_run = subprocess.run

    def timed_run(*args, **kwargs):
        seen.append(kwargs["timeout"])
        return real_run(*args, **kwargs)

    monkeypatch.setattr(lab_state.subprocess, "run", timed_run)
    assert lab_state.lab3_problem(repo=lab_repo) is None
    assert seen == [lab_state.LAB3_PROBE_SECONDS]
    assert lab_state.LAB3_PROBE_SECONDS >= 10


def test_lab3_probe_timeout_names_the_limit(lab_repo, monkeypatch, fresh_probe):
    lab_state = fresh_probe
    _reference_agent(lab_repo)

    def slow(*args, **kwargs):
        raise subprocess.TimeoutExpired(args[0], kwargs["timeout"])

    monkeypatch.setattr(lab_state.subprocess, "run", slow)
    problem = lab_state.lab3_problem(repo=lab_repo)
    assert problem == (
        f"create_agent did not return within {lab_state.LAB3_PROBE_SECONDS} seconds"
    )


def test_lab3_probe_that_cannot_start_says_so(lab_repo, monkeypatch, fresh_probe):
    """A failed process start is not a property of the participant's code, and is retried."""
    lab_state = fresh_probe
    _reference_agent(lab_repo)

    def no_process(*_args, **_kwargs):
        raise OSError(24, "Too many open files")

    monkeypatch.setattr(lab_state.subprocess, "run", no_process)
    problem = lab_state.lab3_problem(repo=lab_repo)
    assert problem.startswith("the agent check could not start")
    assert "Too many open files" in problem
    assert "did not return" not in problem
    monkeypatch.undo()
    monkeypatch.setattr(lab_state, "_LAB3_PROBE_ANSWERS", {})
    assert lab_state.lab3_problem(repo=lab_repo) is None


def test_lab3_probe_reuses_an_answer_for_the_same_code(
    lab_repo, monkeypatch, fresh_probe
):
    lab_state = fresh_probe
    _reference_agent(lab_repo)
    starts = []
    real_run = subprocess.run

    def counted(*args, **kwargs):
        starts.append(1)
        return real_run(*args, **kwargs)

    monkeypatch.setattr(lab_state.subprocess, "run", counted)
    assert lab_state.lab3_problem(repo=lab_repo) is None
    assert lab_state.lab3_problem(repo=lab_repo) is None
    assert len(starts) == 1


def test_lab3_names_a_missing_marker_line(lab_repo):
    from scripts.lab_state import lab3_problem

    path = lab_repo / LABS[3][0]
    start, _, _, _ = LABS[3][1][0]
    path.write_text(path.read_text().replace(start, ""))
    assert f"the line '{start}' is missing" in lab3_problem(repo=lab_repo)


def test_lab3_probe_does_not_import_module_startup_code(lab_repo):
    path = lab_repo / LABS[3][0]
    path.write_text(path.read_text() + '\nraise RuntimeError("unrelated startup")\n')
    assert lab_source_is_repaired(3, repo=lab_repo)


def test_lab3_probe_bounds_a_nonterminating_edit(lab_repo):
    from scripts.lab_state import _replace_block

    path = lab_repo / LABS[3][0]
    start, end, _, _ = LABS[3][1][0]
    path.write_text(
        _replace_block(path.read_text(), start, end, "    while True:\n        pass")
    )
    assert not lab_source_is_repaired(3, repo=lab_repo)


def test_status_reports_the_participants_lab_not_the_shipped_seam(
    lab_repo, monkeypatch
) -> None:
    """Labs 2 and 3 ship repaired; before a start that is nobody's work."""
    import json

    from scripts import lab_state
    from scripts.lab_state import LabDatabaseState, status_line
    from service.participant_commands import start_command

    monkeypatch.setattr(
        lab_state,
        "applied_sql_state_for_status",
        lambda lab, repo: LabDatabaseState(state="applied", detail="runs"),
    )
    assert status_line(1, repo=lab_repo) == "Lab 1: APPLIED, NOT YET PROVED"
    assert status_line(2, repo=lab_repo) == "Lab 2: NOT STARTED"
    record = lab_repo / ".local" / "lab-2" / "start.json"
    record.parent.mkdir(parents=True)
    record.write_text(json.dumps({"version": 1, "lab": 2, "steps": {}}))
    assert status_line(2, repo=lab_repo) == (
        f"Lab 2: START INTERRUPTED. Next: run {start_command(2)} again; it "
        "finishes the missing step and keeps your edits."
    )
    set_lab_state(2, solved=False, repo=lab_repo)
    record.write_text(
        json.dumps(
            {
                "version": 1,
                "lab": 2,
                "steps": {},
                "completed_at": "2026-11-15T10:00:00+00:00",
            }
        )
    )
    assert status_line(2, repo=lab_repo) == "Lab 2: BROKEN"


@pytest.mark.parametrize("action", ["start", "reset"])
def test_a_failed_lab_check_during_entry_is_a_clean_exit_not_a_traceback(
    monkeypatch, action
):
    from scripts import lab_entry, lab_state
    from scripts.prove_lab import LabValidationError

    def fail(*_args, **_kwargs):
        raise LabValidationError(
            "/api/search is unavailable; fix: tell your facilitator"
        )

    monkeypatch.setattr("sys.argv", ["lab_state.py", action, "--lab", "1"])
    monkeypatch.setattr(lab_entry, "start", fail)
    monkeypatch.setattr(lab_entry, "restart", fail)

    with pytest.raises(SystemExit) as exit_info:
        lab_state.main()

    assert str(exit_info.value) == (
        "/api/search is unavailable; fix: tell your facilitator\n\n"
        "Next: fix what the message above names, then run this again:\n"
        f"uv run python scripts/lab_state.py {action} --lab 1"
    )


def test_lab3_source_check_names_the_next_commands_instead_of_passing(
    monkeypatch, capsys
):
    from scripts import lab_state
    from service.participant_commands import DEPLOY_AGENT, grade_setup_run_command

    monkeypatch.setattr(
        "sys.argv", ["lab_state.py", "validate", "--lab", "3", "--database-url", ""]
    )
    monkeypatch.setattr(lab_state, "lab_source_is_repaired", lambda *_a, **_k: True)
    monkeypatch.setattr("service.agent_deploys.lab_3_started_at", lambda *_a: None)

    assert lab_state.main() == 0

    output = capsys.readouterr().out
    assert "PASS" not in output
    assert "assembled" in output
    assert DEPLOY_AGENT in output
    assert grade_setup_run_command() in output


def test_an_unreachable_aurora_exits_with_facilitator_advice_not_a_traceback(
    monkeypatch,
):
    import psycopg

    from scripts.lab_state import assert_workshop_database

    def refuse(*_args, **_kwargs):
        raise psycopg.OperationalError("connection to server failed")

    monkeypatch.setattr("psycopg.connect", refuse)
    with pytest.raises(SystemExit) as exit_info:
        assert_workshop_database("postgresql://redacted")

    message = str(exit_info.value)
    assert "facilitator" in message
    assert "OperationalError" not in message and "the connection failed" in message
    assert "redacted" not in message
    assert "LAB1_EDIT" not in message


def test_start_reports_a_database_failure_after_the_guard_the_same_way(monkeypatch):
    import psycopg

    from scripts import lab_entry, lab_state

    def refuse(*_args, **_kwargs):
        raise psycopg.OperationalError("server closed the connection")

    monkeypatch.setattr("sys.argv", ["lab_state.py", "start", "--lab", "2"])
    monkeypatch.setattr(lab_entry, "start", refuse)
    with pytest.raises(SystemExit) as exit_info:
        lab_state.main()

    assert "facilitator" in str(exit_info.value)


@pytest.mark.parametrize(
    "lab,expected",
    [(1, "apply_search_functions"), (2, "apply_search_functions"), (3, "deploy")],
)
def test_solution_says_what_it_overwrote_and_the_next_commands(
    monkeypatch, capsys, tmp_path, lab, expected
):
    from scripts import lab_state
    from service.participant_commands import (
        DEPLOY_AGENT,
        grade_setup_run_command,
        proof_steps_text,
    )

    monkeypatch.setattr(
        "sys.argv", ["lab_state.py", "apply-solution", "--lab", str(lab)]
    )
    monkeypatch.delenv(lab_state.RUN_BY, raising=False)
    monkeypatch.setattr(
        lab_state, "set_lab_state", lambda *_a, **_k: lab_state.REPO / "x.sql"
    )

    assert lab_state.main() == 0

    output = capsys.readouterr().out
    assert f"LAB{lab}_" in output and "overwrote" in output
    assert "git diff" not in output
    assert expected in output
    if lab == 3:
        assert DEPLOY_AGENT in output and grade_setup_run_command() in output
    else:
        assert proof_steps_text(lab) in output


@pytest.mark.parametrize("lab", sorted(LABS))
def test_solution_run_by_finish_leaves_the_next_commands_to_it(
    monkeypatch, capsys, lab
):
    """`finish` applies and proves the answer itself, so its `solution` step names no
    command to run next; the step lines that follow show them running."""
    from scripts import lab_state

    monkeypatch.setattr(
        "sys.argv", ["lab_state.py", "apply-solution", "--lab", str(lab)]
    )
    monkeypatch.setenv(lab_state.RUN_BY, f"Finish Lab {lab}")
    monkeypatch.setattr(
        lab_state, "set_lab_state", lambda *_a, **_k: lab_state.REPO / "x.sql"
    )

    assert lab_state.main() == 0

    output = capsys.readouterr().out
    assert f"LAB{lab}_" in output and "overwrote" in output
    assert "Next:" not in output


@pytest.mark.parametrize("action", ["start", "reset", "apply-solution", "validate"])
def test_a_missing_lab_names_the_valid_values(monkeypatch, action):
    from scripts import lab_state

    monkeypatch.setattr("sys.argv", ["lab_state.py", action])
    with pytest.raises(SystemExit) as raised:
        lab_state.main()
    message = str(raised.value)
    assert action in message and "1, 2, 3" in message
    assert f"lab_state.py {action} --lab" in message


@pytest.mark.parametrize("lab", sorted(LABS))
def test_diff_reports_a_match_for_the_shipped_repair(lab_repo: Path, lab: int) -> None:
    report, differs = lab_diff(lab, repo=lab_repo)

    assert not differs
    assert report == (
        f"Lab {lab}: {LABS[lab][0]} matches the reference answer, inside and "
        "outside the markers."
    )


ONE_LINE_AGENT = (
    "    return Agent(model=model, tools=tools, system_prompt=instructions, "
    "hooks=hooks, callback_handler=None)"
)


def test_diff_matches_the_one_line_agent_and_requires_no_edit(lab_repo: Path) -> None:
    from scripts.diff import differing_lab, report

    path = lab_repo / LABS[3].exercise
    path.write_text(path.read_text().replace(LABS[3].blocks[0].fixed, ONE_LINE_AGENT))

    assert "matches the reference answer" in report(path.name, repo=lab_repo)
    assert differing_lab(path.name, repo=lab_repo) is None


@pytest.mark.parametrize(
    "agent",
    [
        ONE_LINE_AGENT.replace("tools=tools", "tools=[]"),
        ONE_LINE_AGENT.removesuffix(")"),
        ONE_LINE_AGENT.lstrip(),
    ],
    ids=["different-tools", "unfinished-call", "outside-function"],
)
def test_diff_reports_a_changed_or_invalid_agent_without_the_answer(
    lab_repo: Path, agent: str
) -> None:
    path = lab_repo / LABS[3].exercise
    path.write_text(path.read_text().replace(LABS[3].blocks[0].fixed, agent))

    hint, differs = lab_diff(3, repo=lab_repo)
    assert differs and "where your" in hint
    assert "  Reference answer:" not in hint
    assert "  Reference answer:" in lab_diff(3, repo=lab_repo, answer=True)[0]


@pytest.mark.parametrize("lab", [1, 2])
def test_diff_matches_reflowed_sql_in_the_marked_block(
    lab_repo: Path, lab: int
) -> None:
    path = lab_repo / LABS[lab].exercise
    fixed = LABS[lab].blocks[0].fixed
    reflowed = " ".join(fixed.split()).replace("+ source_rank", "+source_rank")
    path.write_text(path.read_text().replace(fixed, reflowed))

    report, differs = lab_diff(lab, repo=lab_repo)
    assert not differs and "matches the reference answer" in report


@pytest.mark.parametrize(
    ("lab", "original", "changed"),
    [
        (1, "'fuzzy'", "'fuzzy '"),
        (2, "::", ": :"),
        (2, "source_rank", "1.0"),
        (2, "+ source_rank", "/* /* */ + source_rank"),
    ],
)
def test_diff_still_reports_changed_sql_tokens_inside_reflowed_blocks(
    lab_repo: Path, lab: int, original: str, changed: str
) -> None:
    path = lab_repo / LABS[lab].exercise
    fixed = LABS[lab].blocks[0].fixed
    different = " ".join(fixed.split()).replace(original, changed)
    path.write_text(path.read_text().replace(fixed, different))

    report, differs = lab_diff(lab, repo=lab_repo)
    assert differs and "where your" in report
    assert "  Reference answer:" not in report


def test_diff_names_only_the_kept_comment_beside_reflowed_sql(lab_repo: Path) -> None:
    path = lab_repo / LABS[2].exercise
    fixed = LABS[2].blocks[0].fixed
    comment = "-- Keep the numerator unchanged."
    path.write_text(
        path.read_text().replace(fixed, comment + "\n" + " ".join(fixed.split()))
    )

    report, differs = lab_diff(2, repo=lab_repo)
    assert differs and "only comment lines differ" in report
    assert comment in report and "source_rank" not in report


@pytest.mark.parametrize("lab", sorted(LABS))
def test_diff_hides_the_answer_unless_asked(lab_repo: Path, lab: int) -> None:
    set_lab_state(lab, solved=False, repo=lab_repo)
    _relative_path, blocks = LABS[lab]

    report, differs = lab_diff(lab, repo=lab_repo)

    assert differs
    lines = report.splitlines()
    assert (
        lines[1]
        == "Only those lines are shown, without the answer; nothing was changed."
    )
    assert "  Your file:" in lines and "  Reference answer:" not in lines
    answer_lines = {
        line.strip()
        for block in blocks
        for line in block.fixed.splitlines()
        if line.strip() and not line.lstrip().startswith(("--", "#"))
    }
    assert not answer_lines & {line.strip() for line in lines}, (
        "the hint printed the answer"
    )
    assert f"      {DIFF_ANSWER}" in lines
    assert lines[-1].endswith(apply_solution_command(lab))


@pytest.mark.parametrize("lab", sorted(LABS))
def test_diff_shows_the_reference_against_the_participants_block(
    lab_repo: Path, lab: int
) -> None:
    set_lab_state(lab, solved=False, repo=lab_repo)

    report, differs = lab_diff(lab, repo=lab_repo, answer=True)

    assert differs
    lines = report.splitlines()
    assert lines[:2] == [
        f"Lab {lab}: where your {LABS[lab][0]} differs from the reference answer.",
        "Only those lines are shown; nothing was changed.",
    ]
    # The tool's own text stays short; indented lines are code or a command, kept whole.
    prose = [line for line in lines if not line.startswith(" ")]
    assert max(len(line) for line in prose) <= 110, "a line would wrap in the terminal"
    assert not any(line.startswith("Outside the markers") for line in lines)
    assert "  Reference answer:" in lines and "  Your file:" in lines
    assert any("TODO(Lab" in line for line in lines)
    assert not any(line.startswith(("---", "+++", "@@")) for line in lines)
    assert DIFF_ANSWER not in report
    assert lines[-1].endswith(apply_solution_command(lab))
    assert "\033[" not in report


def test_diff_names_one_changed_line_in_plain_words(lab_repo: Path) -> None:
    set_lab_state(1, solved=True, repo=lab_repo)
    path = lab_repo / LABS[1][0]
    source = path.read_text()
    assert source.count("    FROM fuzzy\n") == 1
    path.write_text(source.replace("    FROM fuzzy\n", "    FROM semantic\n"))
    line = source.split("    FROM fuzzy\n", 1)[0].count("\n") + 1

    hint, differs = lab_diff(1, repo=lab_repo)
    report, _ = lab_diff(1, repo=lab_repo, answer=True)

    assert differs
    assert f"At line {line} of your file:\n  Your file:\n      FROM semantic\n" in hint
    assert "FROM fuzzy" not in hint
    assert (
        f"At line {line} of your file:\n"
        "  Reference answer:\n      FROM fuzzy\n"
        "  Your file:\n      FROM semantic\n"
    ) in report


def test_diff_shows_a_line_deleted_outside_the_markers(lab_repo: Path) -> None:
    set_lab_state(1, solved=True, repo=lab_repo)
    path = lab_repo / LABS[1][0]
    source = path.read_text()
    stray = "-- LAB1_EDIT_END\n    UNION ALL\n"
    assert source.count(stray) == 1
    path.write_text(source.replace(stray, "-- LAB1_EDIT_END\n"))
    end_line = source.split("-- LAB1_EDIT_END", 1)[0].count("\n") + 1

    report, differs = lab_diff(1, repo=lab_repo)

    assert differs
    assert (
        f"Outside the markers, missing from your file, after line {end_line}:\n"
        "  Original file:\n      UNION ALL\n"
        "  Your file: (nothing here)\n"
    ) in report
    assert "reset --lab" not in report
    assert "apply_search_functions.py" in report
    assert "To use the reference answer instead" not in report


def test_diff_points_at_the_participants_own_lines(lab_repo: Path) -> None:
    set_lab_state(2, solved=False, repo=lab_repo)
    report, _ = lab_diff(2, repo=lab_repo)
    lines = report.splitlines()
    header = next(
        index for index, line in enumerate(lines) if line.startswith("At line")
    )
    first = int(lines[header].split()[2].split("-")[0])
    yours_label = lines.index("  Your file:", header)
    shown = lines[yours_label + 1].strip()
    yours_file = (lab_repo / LABS[2][0]).read_text().splitlines()

    assert yours_file[first - 1].strip() == shown


def test_diff_colours_only_when_asked(lab_repo: Path) -> None:
    set_lab_state(1, solved=False, repo=lab_repo)

    hint, _ = lab_diff(1, repo=lab_repo, color=True)
    coloured, _ = lab_diff(1, repo=lab_repo, color=True, answer=True)

    assert "\033[33m" in hint and "\033[32m" not in hint
    assert "\033[32m" in coloured and "\033[33m" in coloured


def test_diff_names_the_participants_file_when_a_marker_is_gone(lab_repo: Path) -> None:
    path = lab_repo / LABS[2][0]
    end = LABS[2][1][0].end
    path.write_text(path.read_text().replace(end, ""))

    with pytest.raises(
        ValueError,
        match=r"Lab diff rule: in labs/lab2_rank/rrf_contribution.sql, "
        r"the line '-- LAB2_EDIT_END' is missing.*reset --lab 2",
    ):
        lab_diff(2, repo=lab_repo)


def _without_line(source: str, marker: str) -> str:
    return "".join(
        line for line in source.splitlines(keepends=True) if line.strip() != marker
    )


@pytest.mark.parametrize("lab", [1, 2])
def test_a_deleted_marker_is_named_with_its_place_and_a_way_out(lab: int) -> None:
    from scripts.lab_state import source_problem

    start = LABS[lab].blocks[0].start
    with_marker = (REPO / LABS[lab].exercise).read_text(encoding="utf-8")
    above = with_marker.split(start, 1)[0].rstrip().splitlines()[-1].strip()

    def problem_without(source: str) -> str:
        import tempfile

        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / LABS[lab].exercise
            path.parent.mkdir(parents=True)
            path.write_text(source, encoding="utf-8")
            problem = source_problem(lab, repo=Path(folder))
        assert problem is not None
        return problem.finding

    finding = problem_without(_without_line(with_marker, start))

    assert f"the line '{start}' is missing" in finding
    assert f"directly under '{above}'" in finding
    assert f"reset --lab {lab}" in finding
    assert "git diff" not in finding


@pytest.mark.parametrize(
    ("change", "expected"),
    [
        (
            lambda s, start, end: s.replace(start, f"{start}\n{start}"),
            "appears 2 times",
        ),
        (
            lambda s, start, end: (
                s.replace(start, "@@").replace(end, start).replace("@@", end)
            ),
            "comes before",
        ),
    ],
)
def test_a_repeated_or_swapped_marker_says_which(change, expected: str) -> None:
    from scripts.lab_state import lab1_contract_problem

    start, end = LABS[1].blocks[0].start, LABS[1].blocks[0].end
    source = (REPO / LABS[1].exercise).read_text(encoding="utf-8")

    problem = lab1_contract_problem(change(source, start, end))

    assert problem is not None and expected in problem


@pytest.mark.parametrize("lab", [1, 2, 3])
def test_reset_recovers_a_file_whose_marker_was_deleted(
    lab_repo: Path, lab: int
) -> None:
    path = lab_repo / LABS[lab].exercise
    start = LABS[lab].blocks[0].start
    path.write_text(
        _without_line(path.read_text(encoding="utf-8"), start), encoding="utf-8"
    )

    set_lab_state(lab, solved=False, repo=lab_repo)

    restored = path.read_text(encoding="utf-8")
    assert restored.count(start) == 1
    assert LABS[lab].blocks[0].broken.strip() in restored
    assert not lab_source_is_repaired(lab, repo=lab_repo)


@pytest.mark.parametrize("lab", [1, 2, 3])
def test_reset_recreates_a_deleted_lab_file(lab_repo: Path, lab: int) -> None:
    """A participant who deletes the lab file gets its starting code back, not the answer."""
    path = lab_repo / LABS[lab].exercise
    path.unlink()

    set_lab_state(lab, solved=False, repo=lab_repo)

    restored = path.read_text(encoding="utf-8")
    assert restored.count(LABS[lab].blocks[0].start) == 1
    assert LABS[lab].blocks[0].broken.strip() in restored
    assert not lab_source_is_repaired(lab, repo=lab_repo)


@pytest.mark.parametrize("lab", [1, 2, 3])
def test_reset_puts_back_a_deleted_lab_folder_from_git(
    monkeypatch: pytest.MonkeyPatch, shipped_labs: Path, lab: int
) -> None:
    """With the whole folder gone, its reference copy too, only Git can supply the files."""
    from scripts import lab_state

    checkout = shipped_labs
    monkeypatch.setattr(lab_state, "REPO", checkout)
    exercise = Path(LABS[lab].exercise)
    folder = exercise.parent
    reference = solution_path(exercise)
    shipped_reference = (checkout / reference).read_bytes()
    readme = (checkout / folder / "README.md").read_bytes()
    rmtree(checkout / folder)

    set_lab_state(lab, solved=False, repo=checkout)

    restored = (checkout / exercise).read_text(encoding="utf-8")
    assert LABS[lab].blocks[0].broken.strip() in restored
    assert not lab_source_is_repaired(lab, repo=checkout)
    assert (checkout / reference).read_bytes() == shipped_reference
    assert (checkout / folder / "README.md").read_bytes() == readme


@pytest.mark.parametrize("lab", [1, 3])
def test_status_names_a_deleted_lab_file_and_the_way_back(
    lab_repo: Path, lab: int
) -> None:
    from scripts.lab_entry import RECORD_VERSION, record_path
    from scripts.lab_state import status_line

    record = record_path(lab, lab_repo)
    record.parent.mkdir(parents=True, exist_ok=True)
    record.write_text(
        json.dumps(
            {
                "version": RECORD_VERSION,
                "lab": lab,
                "steps": {},
                "completed_at": "2026-10-29T10:00:00+00:00",
            }
        )
    )
    (lab_repo / LABS[lab].exercise).unlink()

    line = status_line(lab, repo=lab_repo)

    assert line.startswith(f"Lab {lab}: FILE MISSING ({LABS[lab].exercise})")
    assert f"uv run python scripts/lab_state.py reset --lab {lab}" in line


def test_diff_tool_shows_only_the_lab_files_that_differ(lab_repo: Path) -> None:
    from scripts import diff

    set_lab_state(1, solved=False, repo=lab_repo)

    text = diff.report(repo=lab_repo)
    answer = diff.report(repo=lab_repo, answer=True)

    assert text.startswith(f"Lab 1: where your {LABS[1][0]} differs")
    assert "Lab 2:" not in text and "Lab 3:" not in text
    assert "Reference answer:" not in text and "Reference answer:" in answer


def test_diff_tool_takes_a_lab_file_by_path_or_name(lab_repo: Path) -> None:
    from scripts import diff

    by_name = diff.report("hybrid_search.sql", repo=lab_repo)
    by_path = diff.report(LABS[1][0], repo=lab_repo)

    assert by_name == by_path
    assert by_name.startswith(f"Lab 1: {LABS[1][0]} matches the reference answer")


def test_diff_tool_says_when_every_file_matches(lab_repo: Path) -> None:
    from scripts import diff

    assert diff.report(repo=lab_repo) == (
        "Every lab file matches the reference answer, inside and outside the markers."
    )


def test_diff_tool_names_the_lab_files_for_an_unknown_file(lab_repo: Path) -> None:
    from scripts import diff

    with pytest.raises(
        ValueError, match=r"Diff rule: README.md is not a lab file.*hybrid_search"
    ):
        diff.report("README.md", repo=lab_repo)


def _missing_message(lab: int) -> str:
    from service.participant_commands import reset_command

    return (
        f"Lab {lab}: FILE MISSING ({LABS[lab].exercise}). Next: run {reset_command(lab)} to "
        "put back its starting code; your edits to that file are gone either way."
    )


@pytest.mark.parametrize("lab", [1, 2, 3])
def test_diff_with_the_exercise_deleted_names_the_way_back(
    lab_repo: Path, lab: int
) -> None:
    from scripts import diff

    (lab_repo / LABS[lab].exercise).unlink()

    with pytest.raises(ValueError) as refused:
        lab_diff(lab, repo=lab_repo)
    with pytest.raises(ValueError) as listed:
        diff.report(repo=lab_repo)

    assert str(refused.value) == _missing_message(lab)
    assert _missing_message(lab) in str(listed.value)


def test_the_diff_command_exits_cleanly_on_a_deleted_file(
    lab_repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from scripts import diff

    (lab_repo / LABS[1].exercise).unlink()
    report = diff.report
    monkeypatch.setattr(diff, "report", lambda *a, **k: report(*a, repo=lab_repo, **k))
    monkeypatch.setattr("sys.argv", ["diff.py"])

    with pytest.raises(SystemExit) as refused:
        diff.main()

    assert str(refused.value) == _missing_message(1)


@pytest.mark.parametrize("lab", [1, 2, 3])
def test_a_deleted_exercise_is_not_solved_and_has_no_source_problem_traceback(
    lab_repo: Path, lab: int
) -> None:
    from scripts.lab_state import lab3_problem, source_problem

    (lab_repo / LABS[lab].exercise).unlink()

    assert lab_source_is_repaired(lab, repo=lab_repo) is False
    if lab == 3:
        assert "deleted" in lab3_problem(repo=lab_repo)
    else:
        problem = source_problem(lab, repo=lab_repo)
        assert problem is not None and problem.line == _missing_message(lab)


@pytest.mark.parametrize("lab", [1, 2, 3])
def test_validate_with_the_exercise_deleted_exits_with_the_way_back(
    lab_repo: Path, lab: int
) -> None:
    from scripts import lab_state

    (lab_repo / LABS[lab].exercise).unlink()

    with pytest.raises(SystemExit) as refused:
        lab_state._validate_command(lab, "", repo=lab_repo)

    assert str(refused.value) == _missing_message(lab).replace(
        ". Next: ", ".\n\nNext: "
    )


def _interrupted_record(lab: int, repo: Path) -> None:
    from scripts.lab_entry import RECORD_VERSION, record_path

    record = record_path(lab, repo)
    record.parent.mkdir(parents=True, exist_ok=True)
    record.write_text(json.dumps({"version": RECORD_VERSION, "lab": lab, "steps": {}}))


@pytest.mark.parametrize("interrupted", [False, True])
@pytest.mark.parametrize("lab", [2, 3])
def test_status_reports_a_deleted_file_before_any_start_state(
    lab_repo: Path, lab: int, interrupted: bool
) -> None:
    from scripts.lab_state import status_line

    if interrupted:
        _interrupted_record(lab, lab_repo)
    (lab_repo / LABS[lab].exercise).unlink()

    assert status_line(lab, repo=lab_repo) == _missing_message(lab)


def test_an_emptied_block_is_reported_after_its_marker_line_not_line_zero() -> None:
    from scripts.lab_state import _plain_differences

    [(where, _label, expected, yours)] = _plain_differences(
        ["a", "b"], [], [], fallback_line=7
    )

    assert where == "Missing from your file, after line 7"
    assert (expected, yours) == (["a", "b"], [])


def test_diff_of_a_block_emptied_of_everything_names_its_marker_line(
    lab_repo: Path,
) -> None:
    path = lab_repo / LABS[2].exercise
    start, end = LABS[2].blocks[0].start, LABS[2].blocks[0].end
    source = path.read_text(encoding="utf-8")
    emptied = (
        source[: source.index(start) + len(start)] + "\n" + source[source.index(end) :]
    )
    path.write_text(emptied, encoding="utf-8")
    marker_line = emptied.split(start, 1)[0].count("\n") + 1

    report, differs = lab_diff(2, repo=lab_repo)

    assert differs
    assert f"missing from your file, after line {marker_line}:" in report.lower()
    assert "after line 0" not in report


def test_trailing_spaces_on_a_marker_line_do_not_shift_the_reported_lines(
    lab_repo: Path,
) -> None:
    from scripts.lab_state import _block_span

    path = lab_repo / LABS[2].exercise
    start, end = LABS[2].blocks[0].start, LABS[2].blocks[0].end
    source = path.read_text(encoding="utf-8")
    clean_first, clean_lines = _block_span(source, start, end, path=path)
    padded = source.replace(start + "\n", start + "   \t\n", 1)

    first, lines = _block_span(padded, start, end, path=path)

    assert (first, lines) == (clean_first, clean_lines)
    path.write_text(padded, encoding="utf-8")
    assert lab_diff(2, repo=lab_repo)[1] is False


def test_a_padded_marker_keeps_the_participants_line_numbers_exact(
    lab_repo: Path,
) -> None:
    path = lab_repo / LABS[2].exercise
    start = LABS[2].blocks[0].start
    set_lab_state(2, solved=False, repo=lab_repo)
    padded = path.read_text().replace(start + "\n", start + "  \n", 1)
    path.write_text(padded)

    report, differs = lab_diff(2, repo=lab_repo)

    first_block_line = padded.splitlines().index(start + "  ") + 2
    assert differs
    assert (
        f"at line {first_block_line}" in report
        or f"lines {first_block_line}-" in report
    )


@pytest.mark.parametrize("action", ["start", "advance", "reset"])
def test_a_dataset_mismatch_during_entry_is_a_clean_exit_that_says_nothing_was_applied(
    monkeypatch: pytest.MonkeyPatch, action: str, capsys
) -> None:
    from scripts import lab_entry, lab_state

    def refuse(*_args, **_kwargs):
        raise ValueError(
            "Lab catalog rule: found dataset 'other'; fix: select the workshop"
        )

    monkeypatch.setattr("sys.argv", ["lab_state.py", action, "--lab", "1"])
    for name in ("start", "advance", "restart"):
        monkeypatch.setattr(lab_entry, name, refuse)

    with pytest.raises(SystemExit) as exit_info:
        lab_state.main()

    assert str(exit_info.value) == (
        "Lab catalog rule: found dataset 'other'; fix: select the workshop\n"
        "Nothing was applied: Aurora still runs its previous functions.\n\n"
        "Next: fix what the message above names, then run this again:\n"
        f"uv run python scripts/lab_state.py {action} --lab 1"
    )


def test_validate_points_lab_1_at_its_proof_not_back_at_itself(
    monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    from scripts import lab_state
    from service.participant_commands import ADVANCE_TO_LAB_2, repeat_request_command

    monkeypatch.setattr(lab_state, "source_problem", lambda _lab, **_k: None)
    monkeypatch.setattr(lab_state, "_applied_problem_in", lambda *_: None)
    monkeypatch.setattr(lab_state, "later_lab_begun", lambda _lab: False)

    assert lab_state._validate_command(1, "postgresql://aurora") == 0

    out = capsys.readouterr().out
    assert out.endswith(
        "\nNext: leave psql with \\q if it is open, repeat Alex's request, then check it:\n"
        f"{repeat_request_command(1)}\n{ADVANCE_TO_LAB_2}\n"
    )
    assert "prove_lab.py" not in out


@pytest.mark.parametrize("lab", [1, 2])
def test_a_recheck_after_the_hand_off_points_where_status_does(
    monkeypatch: pytest.MonkeyPatch, capsys, lab: int
) -> None:
    """Rechecking a handed-off lab from the cheat sheet must not send the participant back.

    A 17 November walk ran validate and prove_lab after Lab 3 passed; each printed the
    in-lab step (advance --lab 1, open psql for Lab 2, complete create_agent).
    """
    from scripts import lab_state, prove_lab

    monkeypatch.setattr(lab_state, "source_problem", lambda _lab, **_k: None)
    monkeypatch.setattr(lab_state, "_applied_problem_in", lambda *_: None)
    monkeypatch.setattr(lab_state, "later_lab_begun", lambda _lab: True)
    monkeypatch.setattr(prove_lab, "later_lab_begun", lambda _lab: True)
    monkeypatch.setattr(
        lab_state, "status_line", lambda number, **_k: f"Lab {number}: SOLVED"
    )
    wrap_up = "\nNext: the guide's Wrap-up. All three labs are solved.\n"

    assert lab_state._validate_command(lab, "postgresql://aurora") == 0
    validated = capsys.readouterr().out
    prove_lab._proved_next(lab)
    proved = capsys.readouterr().out

    assert validated.endswith(wrap_up)
    assert proved == wrap_up
    for stale in (
        "advance --lab",
        "open psql",
        "create_agent",
        "repeat Alex's request",
    ):
        assert stale not in validated + proved


def _break_solution_markers(checkout: Path, lab: int) -> Path:
    reference = checkout / solution_path(Path(LABS[lab].exercise))
    start = LABS[lab].blocks[0].start
    reference.write_text(
        _without_line(reference.read_text(encoding="utf-8"), start), encoding="utf-8"
    )
    return reference


@pytest.mark.parametrize("lab", [1, 2, 3])
def test_a_solution_file_with_broken_markers_does_not_stop_the_scripts(
    monkeypatch: pytest.MonkeyPatch, shipped_labs: Path, lab: int
) -> None:
    """Every script builds LABS at import; a broken solution must not end `reset` there."""
    from scripts import lab_state

    monkeypatch.setattr(lab_state, "REPO", shipped_labs)
    _break_solution_markers(shipped_labs, lab)
    exercise = Path(LABS[lab].exercise)
    blocks = tuple((b.start, b.end, b.broken) for b in LABS[lab].blocks)

    assert lab_state._seam(exercise, *blocks) == LABS[lab]


@pytest.mark.parametrize("lab", [1, 2, 3])
def test_reset_restores_a_solution_file_whose_markers_were_broken(
    monkeypatch: pytest.MonkeyPatch, shipped_labs: Path, lab: int
) -> None:
    from scripts import lab_state

    monkeypatch.setattr(lab_state, "REPO", shipped_labs)
    reference = _break_solution_markers(shipped_labs, lab)
    shipped = subprocess.run(
        [
            "git",
            "-C",
            str(shipped_labs),
            "show",
            f"HEAD:{reference.relative_to(shipped_labs)}",
        ],
        check=True,
        capture_output=True,
        text=True,
    ).stdout

    set_lab_state(lab, solved=False, repo=shipped_labs)

    assert reference.read_text(encoding="utf-8") == shipped
    assert LABS[lab].blocks[0].broken.strip() in (
        shipped_labs / LABS[lab].exercise
    ).read_text(encoding="utf-8")


def test_a_solution_file_neither_disk_nor_git_can_supply_is_a_plain_exit(
    monkeypatch: pytest.MonkeyPatch, shipped_labs: Path
) -> None:
    from scripts import lab_state

    monkeypatch.setattr(lab_state, "REPO", shipped_labs)
    _break_solution_markers(shipped_labs, 2)
    rmtree(shipped_labs / ".git")
    blocks = tuple((b.start, b.end, b.broken) for b in LABS[2].blocks)

    with pytest.raises(
        SystemExit, match="Lab file rule: .*solution/rrf_contribution.sql"
    ):
        lab_state._seam(Path(LABS[2].exercise), *blocks)


def _lab_3_started(repo: Path, at: str = "2026-10-29T10:00:00+00:00") -> None:
    from scripts.lab_entry import RECORD_VERSION, record_path

    record = record_path(3, repo)
    record.parent.mkdir(parents=True, exist_ok=True)
    record.write_text(
        json.dumps(
            {"version": RECORD_VERSION, "lab": 3, "steps": {}, "completed_at": at}
        )
    )


@pytest.fixture
def deployed_code(monkeypatch, lab_repo: Path) -> None:
    """A test workspace's deployed-code digest is its agent.py's, which an edit changes.

    The real digest also covers `service/` and the scripts, which the workspace lacks.
    """

    def digest(root: Path) -> str:
        return hashlib.sha256((root / LABS[3][0]).read_bytes()).hexdigest()

    from service.search_sql import SEARCH_SQL_FILES

    for relative in SEARCH_SQL_FILES:
        if (lab_repo / relative).exists():
            continue
        (lab_repo / relative).parent.mkdir(parents=True, exist_ok=True)
        copy2(REPO / relative, lab_repo / relative)
    monkeypatch.setattr("service.lab_validation_receipt.application_digest", digest)


def _lab_3_deployed(repo: Path, at: str) -> None:
    """Record a deploy of the workspace's code as it is now."""
    from service import lab_validation_receipt

    deploys = repo / ".local" / "agentcore" / "deploys.json"
    deploys.parent.mkdir(parents=True, exist_ok=True)
    deploys.write_text(
        json.dumps(
            [
                {
                    "deployed_at": at,
                    "runtime_version": "2",
                    "application_sha256": lab_validation_receipt.application_digest(
                        repo
                    ),
                }
            ]
        )
    )


def _lab_3_graded(repo: Path, verdict: str, at: str) -> None:
    receipt = repo / ".local" / "lab-3" / "exercise-receipt.json"
    receipt.parent.mkdir(parents=True, exist_ok=True)
    from service.lab_validation_receipt import participant_sql_digest

    receipt.write_text(
        json.dumps(
            {
                "verdict": verdict,
                "graded_at": at,
                "search_sql_sha256": participant_sql_digest(repo),
            }
        )
    )


def test_lab_3_is_solved_only_after_the_deployed_agent_passed_completion(
    lab_repo: Path, deployed_code
) -> None:
    from scripts.lab_state import status_line
    from service.participant_commands import grade_setup_run_command

    _lab_3_started(lab_repo)
    assert status_line(3, repo=lab_repo).startswith("Lab 3: REPAIRED, NOT DEPLOYED")

    _lab_3_deployed(lab_repo, "2026-10-29T11:00:00+00:00")
    assert status_line(3, repo=lab_repo) == (
        "Lab 3: DEPLOYED, NOT YET PROVED. Next: check completion with "
        f"{grade_setup_run_command()}; it names any question you still need to ask."
    )

    _lab_3_graded(lab_repo, "FAIL", "2026-10-29T11:30:00+00:00")
    assert "NOT YET PROVED" in status_line(3, repo=lab_repo)
    _lab_3_graded(lab_repo, "PASS", "2026-10-29T10:30:00+00:00")
    assert "NOT YET PROVED" in status_line(3, repo=lab_repo)
    _lab_3_graded(lab_repo, "PASS", "2026-10-29T11:30:00+00:00")
    assert status_line(3, repo=lab_repo) == "Lab 3: SOLVED"


def test_lab_3_reads_complete_only_while_status_reads_solved(
    lab_repo: Path, deployed_code
) -> None:
    """The `Next:` lines after an answer or a recheck follow the same rule as `status`."""
    from scripts.lab_state import lab_3_solved

    assert not lab_3_solved(lab_repo)
    _lab_3_started(lab_repo)
    _lab_3_deployed(lab_repo, "2026-10-29T11:00:00+00:00")
    assert not lab_3_solved(lab_repo)
    _lab_3_graded(lab_repo, "PASS", "2026-10-29T11:30:00+00:00")
    assert lab_3_solved(lab_repo)
    _lab_3_deployed(lab_repo, "2026-10-29T12:00:00+00:00")
    assert not lab_3_solved(lab_repo)


def test_lab_3_with_unrepaired_source_is_broken(lab_repo: Path, deployed_code) -> None:
    from scripts.lab_state import status_line

    _lab_3_started(lab_repo)
    set_lab_state(3, solved=False, repo=lab_repo)
    _lab_3_deployed(lab_repo, "2026-10-29T11:00:00+00:00")

    assert status_line(3, repo=lab_repo) == "Lab 3: BROKEN"


@pytest.mark.parametrize("lab", [1, 2, 3])
@pytest.mark.parametrize(
    "record",
    ["{", '{"version": 1, "lab": 9, "steps": {}}', '{"version": 7, "steps": {}}'],
    ids=["cut off", "another lab", "another version"],
)
def test_a_damaged_start_record_names_the_reset_that_keeps_the_edits(
    lab_repo: Path, capsys, lab, record
) -> None:
    """The other labs still report, and the fix copies the lab file around the reset."""
    from scripts.lab_state import _status_next, status_line
    from service.participant_commands import reset_command

    for other in {1, 2, 3} - {lab}:
        (lab_repo / f".local/lab-{other}").mkdir(parents=True, exist_ok=True)
    path = lab_repo / f".local/lab-{lab}/start.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(record.replace('"version": 7', f'"version": 7, "lab": {lab}'))

    lines = [status_line(each, repo=lab_repo) for each in (1, 2, 3)]

    assert lines[lab - 1].startswith(
        f"Lab {lab}: START RECORD UNREADABLE - .local/lab-{lab}/start.json ("
    )
    assert all(
        "START RECORD" not in line for i, line in enumerate(lines) if i != lab - 1
    )
    _status_next(
        ["Lab 1: SOLVED", "Lab 2: SOLVED", "Lab 3: SOLVED"][: lab - 1]
        + lines[lab - 1 :]
    )
    out = capsys.readouterr().out
    exercise = LABS[lab][0]
    kept = f"~/my-{Path(exercise).name}"
    runs = DEPLOY_AGENT if lab == 3 else "scripts/apply_search_functions.py"
    saved, reset, restored, ran = (
        out.index(f"cp {exercise} {kept}"),
        out.index(reset_command(lab)),
        out.index(f"cp {kept} {exercise}"),
        out.index(runs),
    )
    assert saved < reset < restored < ran


def test_an_edit_after_a_passing_grade_reads_not_deployed_until_it_is(
    lab_repo: Path, deployed_code
) -> None:
    """Runtime runs the passing code, not the edit, so asking the agent refuses until a deploy."""
    from scripts.lab_state import LAB_3_SOLVED, status_line
    from service.agent_deploys import deploy_due

    _lab_3_started(lab_repo)
    _lab_3_deployed(lab_repo, "2026-10-29T11:00:00+00:00")
    _lab_3_graded(lab_repo, "PASS", "2026-10-29T11:30:00+00:00")
    assert status_line(3, repo=lab_repo) == LAB_3_SOLVED
    agent = lab_repo / LABS[3][0]
    passing = agent.read_bytes()
    agent.write_text(
        agent.read_text().replace(
            "system_prompt=instructions,",
            'system_prompt=instructions + "\\nSearch monitors before chairs.",',
        )
    )
    assert lab_source_is_repaired(3, repo=lab_repo), "the edit is a valid one"

    assert status_line(3, repo=lab_repo) == (
        "Lab 3: REPAIRED, NOT DEPLOYED - your code changed after your deploy at 11:00 "
        f"UTC. Next: deploy with {DEPLOY_AGENT}."
    )
    assert deploy_due(lab_repo), "the question gate agrees"
    agent.write_bytes(passing)
    assert status_line(3, repo=lab_repo) == LAB_3_SOLVED


@pytest.mark.parametrize("lab", [1, 2])
def test_a_changed_sql_lab_needs_a_new_lab_3_grade(lab_repo, deployed_code, lab):
    from scripts.lab_state import LAB_3_SOLVED, status_line

    _lab_3_started(lab_repo)
    _lab_3_deployed(lab_repo, "2026-10-29T11:00:00+00:00")
    _lab_3_graded(lab_repo, "PASS", "2026-10-29T11:30:00+00:00")
    assert status_line(3, repo=lab_repo) == LAB_3_SOLVED
    set_lab_state(lab, solved=False, repo=lab_repo)
    assert "DEPLOYED, NOT YET PROVED" in status_line(3, repo=lab_repo)


def test_a_lab_3_grade_without_a_sql_digest_asks_to_recheck_the_saved_runs(
    lab_repo, deployed_code
):
    from scripts.lab_state import status_line

    _lab_3_started(lab_repo)
    _lab_3_deployed(lab_repo, "2026-10-29T11:00:00+00:00")
    receipt = lab_repo / ".local/lab-3/exercise-receipt.json"
    receipt.write_text(
        json.dumps({"verdict": "PASS", "graded_at": "2026-10-29T11:30:00+00:00"})
    )
    line = status_line(3, repo=lab_repo)
    assert "DEPLOYED, NOT YET PROVED" in line
    assert "grade_setup_run.py" in line


def test_a_lab_file_is_untouched_only_while_it_holds_the_exercise_fault(
    lab_repo: Path,
) -> None:
    from scripts.lab_state import fault_untouched

    assert not fault_untouched(1, repo=lab_repo)
    set_lab_state(1, solved=False, repo=lab_repo)
    assert fault_untouched(1, repo=lab_repo)
    participant_lab1(lab_repo)
    assert not fault_untouched(1, repo=lab_repo)


def test_a_database_fault_exit_names_the_cause_not_the_exception_class():
    import psycopg

    from scripts.lab_state import database_fault_exit

    exit_ = database_fault_exit(
        psycopg.errors.ConnectionTimeout("connection timeout expired"),
        "check the workshop database",
    )

    message = str(exit_)
    assert "OperationalError" not in message
    assert "Could not check the workshop database: timed out (SQLSTATE none)" in message


def _lab_3_deployed_unchecked(repo: Path) -> None:
    deploys = repo / ".local" / "agentcore" / "deploys.json"
    deploys.parent.mkdir(parents=True, exist_ok=True)
    deploys.write_text(
        json.dumps(
            [
                {
                    "deployed_at": "2026-10-29T11:00:00+00:00",
                    "runtime_version": "2",
                    "application_sha256": "0" * 64,
                }
            ]
        )
    )


def _git(repo: Path, *args: str) -> None:
    import subprocess

    subprocess.run(["git", "-C", str(repo), *args], check=True, capture_output=True)


@pytest.fixture
def complete_tree(tmp_path: Path) -> Path:
    """Every file the deploy check hashes, copied from this checkout and committed.

    The tree is whole, so the check passes until a test changes one file: a status
    line that names the wrong cause then fails the test.
    """
    from service.lab_validation_receipt import _code_files
    from service.retrieval_fingerprint import _category_files

    files = [
        path
        for group in (*_category_files(REPO).values(), tuple(_code_files(REPO)))
        for path in group
    ]
    for source in files:
        destination = tmp_path / source.relative_to(REPO)
        destination.parent.mkdir(parents=True, exist_ok=True)
        copy2(source, destination)
    _lab_3_started(tmp_path)
    _git(tmp_path, "init", "-q")
    _git(tmp_path, "add", "-f", ".")
    _git(
        tmp_path,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        "commit",
        "-q",
        "-m",
        "tree",
    )
    from service.lab_validation_receipt import application_digest

    deploys = tmp_path / ".local" / "agentcore" / "deploys.json"
    deploys.parent.mkdir(parents=True, exist_ok=True)
    deploys.write_text(
        json.dumps(
            [
                {
                    "deployed_at": "2026-10-29T11:00:00+00:00",
                    "runtime_version": "2",
                    "application_sha256": application_digest(tmp_path),
                }
            ]
        )
    )
    return tmp_path


def test_a_complete_tree_reads_as_deployed_not_as_a_shipped_file_problem(
    complete_tree: Path,
) -> None:
    from scripts.lab_state import status_line

    assert status_line(3, repo=complete_tree).startswith("Lab 3: DEPLOYED, NOT YET")


@pytest.mark.parametrize(
    ("change", "state"),
    [
        (("add", "db/sql/99_extra.sql"), "UNEXPECTED FILE (db/sql/99_extra.sql)"),
        (("add", "db/sql/my notes.sql"), "UNEXPECTED FILE (db/sql/my notes.sql)"),
        (
            ("delete", "db/sql/00_extensions.sql"),
            "SHIPPED FILE DELETED (db/sql/00_extensions.sql)",
        ),
        (("delete", "uv.lock"), "SHIPPED FILE DELETED (uv.lock)"),
        (
            ("delete", "scripts/package_agentcore.py"),
            "SHIPPED FILE DELETED (scripts/package_agentcore.py)",
        ),
        (
            ("delete", "labs/lab1_retrieve/hybrid_search.sql"),
            "SHIPPED FILE DELETED (labs/lab1_retrieve/hybrid_search.sql)",
        ),
    ],
    ids=["added", "added with a space", "sql deleted", "lock", "script", "lab file"],
)
@pytest.mark.parametrize("harmless_note", [False, True], ids=["alone", "with a note"])
@pytest.mark.parametrize("git", [True, False], ids=["git", "no git"])
def test_status_names_the_file_that_stops_the_deploy_check(
    complete_tree: Path, capsys, change, state, harmless_note, git
) -> None:
    from scripts.lab_state import _status_next, status_line

    kind, name = change
    if kind == "delete":
        (complete_tree / name).unlink()
    else:
        (complete_tree / name).write_text("-- mine\n")
    if harmless_note:
        (complete_tree / "db/sql/notes.txt").write_text("a harmless note\n")
    if not git:
        if kind == "add":
            pytest.skip("an added file is named from Git's list of shipped files")
        from shutil import rmtree

        rmtree(complete_tree / ".git")

    line = status_line(3, repo=complete_tree)

    # Without Git nothing says which SQL file db/sql shipped, so a deleted one is unnamed.
    if not git and name == "db/sql/00_extensions.sql":
        assert line == "Lab 3: SHIPPED FILES CHANGED"
        return
    assert line == f"Lab 3: {state}"
    _status_next(["Lab 1: SOLVED", "Lab 2: SOLVED", line])
    out = capsys.readouterr().out
    assert out.count("Next:") == 1
    assert ("rm " if kind == "add" else "git restore ") in out
    assert "notes.txt" not in line


def test_status_without_git_still_says_a_shipped_file_is_off_in_words(
    lab_repo: Path,
) -> None:
    from scripts.lab_state import status_line

    _lab_3_started(lab_repo)
    _lab_3_deployed_unchecked(lab_repo)

    line = status_line(3, repo=lab_repo)

    assert line.startswith("Lab 3: SHIPPED FILE DELETED (db/config/retrieval.yaml)")
    assert "RetrievalFingerprintError" not in line


def test_a_deploy_record_that_cannot_be_read_names_the_deploy_that_rewrites_it(capsys):
    from scripts.lab_state import _status_next

    _status_next(
        [
            "Lab 1: SOLVED",
            "Lab 2: SOLVED",
            (
                "Lab 3: Deploy record rule: .local/agentcore/deploys.json cannot be "
                "read (it is cut off or is not JSON); fix: deploy with X."
            ),
        ]
    )

    out = capsys.readouterr().out
    assert "deploy your Retrieval agent, which writes the record again:" in out
    assert out.rstrip().endswith(DEPLOY_AGENT) and out.count("Next:") == 1


def _code_on_the_end_marker_line(source: str, end: str) -> str:
    """A paste that ended inside the end marker's line: the block's last line joins it."""
    before, marker, after = source.partition(end)
    last_newline = before.rstrip(" ").rfind("\n")
    joined = before[:last_newline] + "    " + marker + after
    assert joined.count(end) == 1 and joined != source
    return joined


@pytest.mark.parametrize("lab", [1, 2, 3])
def test_reset_puts_back_an_end_marker_line_a_paste_left_code_on(
    lab_repo: Path, lab: int
) -> None:
    set_lab_state(lab, solved=True, repo=lab_repo)
    path = lab_repo / LABS[lab].exercise
    end = LABS[lab].blocks[0].end
    path.write_text(_code_on_the_end_marker_line(path.read_text(), end))

    set_lab_state(lab, solved=False, repo=lab_repo)

    restored = path.read_text()
    reference = (REPO / solution_path(Path(LABS[lab].exercise))).read_text()
    marker_line = next(line for line in reference.splitlines() if end in line)
    assert next(line for line in restored.splitlines() if end in line) == marker_line
    assert LABS[lab].blocks[0].broken.strip() in restored
    if lab == 3:
        compile(restored, str(path), "exec")


def test_diff_names_code_left_on_lab_3s_end_marker_line(lab_repo: Path) -> None:
    set_lab_state(3, solved=True, repo=lab_repo)
    path = lab_repo / LABS[3].exercise
    path.write_text(
        path.read_text().replace(
            "        callback_handler=None,\n    )\n    # LAB3_EDIT_END",
            "        callback_handler=None,\n    )    # LAB3_EDIT_END",
        )
    )

    report, differs = lab_diff(3, repo=lab_repo)

    assert differs
    assert "Outside the markers" in report
    assert ")    # LAB3_EDIT_END" in report
    assert "reset --lab" not in report
    assert "deploy_agentcore.py deploy" in report


def test_code_before_lab_3s_end_marker_is_valid_python_and_still_passes(
    lab_repo: Path,
) -> None:
    set_lab_state(3, solved=True, repo=lab_repo)
    path = lab_repo / LABS[3].exercise
    path.write_text(
        path.read_text().replace(
            "        callback_handler=None,\n    )\n    # LAB3_EDIT_END",
            "        callback_handler=None,\n    )    # LAB3_EDIT_END",
        )
    )
    assert lab_source_is_repaired(3, repo=lab_repo)


def test_code_after_lab_3s_start_marker_is_hidden_in_a_comment_and_named(
    lab_repo: Path,
) -> None:
    set_lab_state(3, solved=True, repo=lab_repo)
    path = lab_repo / LABS[3].exercise
    source = path.read_text()
    start = LABS[3][1][0][0]
    first_line = source.split(start, 1)[1].split("\n", 2)[1]
    path.write_text(
        source.replace(f"{start}\n{first_line}", f"{start} {first_line.strip()}", 1)
    )

    with pytest.raises(ValueError) as refused:
        lab_diff(3, repo=lab_repo)
    assert f"code shares a line with '{start.strip()}'" in str(refused.value)


@pytest.mark.parametrize(
    ("lab", "glued", "cursor"),
    [
        (1, ("FROM fuzzy\n-- LAB1_EDIT_END", "FROM fuzzy-- LAB1_EDIT_END"), "before"),
        (
            1,
            ("-- LAB1_EDIT_START\n    UNION ALL", "-- LAB1_EDIT_START    UNION ALL"),
            "after",
        ),
        (2, (")\n-- LAB2_EDIT_END", ")-- LAB2_EDIT_END"), "before"),
    ],
)
def test_sql_pasted_onto_a_marker_line_is_named_with_the_keystroke_that_fixes_it(
    lab_repo: Path, lab: int, glued: tuple[str, str], cursor: str
) -> None:
    set_lab_state(lab, solved=True, repo=lab_repo)
    path = lab_repo / LABS[lab].exercise
    source = path.read_text()
    assert source.count(glued[0]) == 1, glued[0]
    path.write_text(source.replace(*glued))

    with pytest.raises(ValueError) as refused:
        lab_diff(lab, repo=lab_repo)

    message = str(refused.value)
    assert "code shares a line with" in message
    assert f"put the cursor just {cursor}" in message
    assert "matches the reference answer" not in message
    assert "restore those lines exactly" not in message


def _start_record(repo: Path, lab: int) -> None:
    from scripts.lab_entry import record_path

    path = record_path(lab, repo)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps(
            {
                "version": 1,
                "lab": lab,
                "steps": {},
                "completed_at": "2026-11-18T10:00+00:00",
            }
        )
    )


def _passed_proof(repo: Path, lab: int) -> None:
    from scripts.prove_lab import record_completion

    record_completion(lab, [f"Lab {lab} proof passed"], ["search-event"], repo)


@pytest.mark.parametrize("lab", [1, 2])
def test_a_sql_lab_reads_solved_only_once_its_repair_runs_in_aurora_and_is_proved(
    lab_repo, monkeypatch, capsys, lab
) -> None:
    """A repaired file is not a solved lab: Aurora must run it and its proof must pass.

    Walk 17 (18 November 2026): the coach repaired Lab 1 without applying it, and status
    read "Lab 1: SOLVED" while Aurora still ran the broken search. Each state names its
    own next step.
    """
    from scripts import lab_state
    from scripts.lab_state import LabDatabaseState, _status_next, status_line
    from service.participant_commands import (
        ADVANCE_TO_LAB_2,
        ADVANCE_TO_LAB_3,
        APPLY_SQL,
        grade_exercise_command,
        repeat_request_command,
    )

    if lab == 2:
        _start_record(lab_repo, 2)
    state = {"value": LabDatabaseState(state="stale", detail="old SQL")}
    calls = []

    def fake(number, repo):
        calls.append(number)
        return state["value"]

    monkeypatch.setattr(lab_state, "applied_sql_state_for_status", fake)
    solved = ["Lab 1: SOLVED"] if lab == 2 else []

    assert status_line(lab, repo=lab_repo) == f"Lab {lab}: REPAIRED, NOT APPLIED"
    _status_next([*solved, status_line(lab, repo=lab_repo)])
    assert APPLY_SQL in capsys.readouterr().out

    state["value"] = LabDatabaseState(state="applied", detail="runs")
    assert status_line(lab, repo=lab_repo) == f"Lab {lab}: APPLIED, NOT YET PROVED"
    _status_next([*solved, status_line(lab, repo=lab_repo)])
    out = capsys.readouterr().out
    steps = (
        [repeat_request_command(1), ADVANCE_TO_LAB_2]
        if lab == 1
        else [repeat_request_command(2), grade_exercise_command(2), ADVANCE_TO_LAB_3]
    )
    assert [out.index(step) for step in steps] == sorted(
        out.index(step) for step in steps
    ), "each proof step is named, in the guide's order"

    _start_record(lab_repo, lab + 1)
    assert status_line(lab, repo=lab_repo) == f"Lab {lab}: APPLIED, NOT YET PROVED", (
        "starting the next lab directly is not this lab's proof"
    )
    _passed_proof(lab_repo, lab)
    assert status_line(lab, repo=lab_repo) == f"Lab {lab}: SOLVED"

    set_lab_state(lab, solved=False, repo=lab_repo)
    calls.clear()
    assert status_line(lab, repo=lab_repo) == f"Lab {lab}: BROKEN"
    assert calls == [], "a broken file needs no Aurora read"


def test_status_says_aurora_was_not_checked_instead_of_guessing(
    lab_repo, monkeypatch, capsys
) -> None:
    """With no DATABASE_URL or no answer from Aurora, a repaired lab is neither solved nor not."""
    import psycopg

    from scripts import lab_state
    from scripts.lab_state import (
        _status_next,
        applied_sql_state_for_status,
        status_line,
    )
    from service.participant_commands import STATUS

    monkeypatch.delenv("DATABASE_URL", raising=False)
    assert applied_sql_state_for_status(1, lab_repo) == (
        "DATABASE_URL is empty in this terminal"
    )
    line = status_line(1, repo=lab_repo)
    assert line == (
        "Lab 1: REPAIRED, AURORA NOT CHECKED (DATABASE_URL is empty in this terminal)"
    )
    _status_next([line])
    assert STATUS in capsys.readouterr().out

    def refuse(*_args, **_kwargs):
        raise psycopg.OperationalError("connection refused")

    monkeypatch.setenv("DATABASE_URL", "postgresql://user@db.invalid/mosaic")
    monkeypatch.setattr(psycopg, "connect", refuse)
    reason = applied_sql_state_for_status(1, lab_repo)
    assert reason.startswith("Aurora did not answer")
    assert "db.invalid" not in reason, "the reason never names the DSN"
    assert lab_state.LAB_SQL_NOT_CHECKED in status_line(1, repo=lab_repo)


def test_a_contribution_that_returns_null_reads_as_stale_not_a_crash(monkeypatch):
    from unittest.mock import MagicMock

    from scripts.lab_state import read_applied_sql_state

    monkeypatch.setenv("MOSAIC_CATALOG_DATASET", "reviews-2023-v2")
    connection = MagicMock()
    connection.execute.return_value.fetchone.return_value = {
        "definition": (REPO / LABS[2][0]).read_text(),
        "first_contribution": None,
        "second_contribution": None,
    }

    state = read_applied_sql_state(2, connection)

    assert state.state == "stale"
    assert "NULL" in state.detail
