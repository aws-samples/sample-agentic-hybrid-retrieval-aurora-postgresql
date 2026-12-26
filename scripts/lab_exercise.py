#!/usr/bin/env python3
"""Grade the SQL exercises and the deployed participant agent, and record the attempt.

Each grade (a row in `mosaic.lab_decision` and a receipt) compares the participant's
work with an answer this script computes independently, in read-only transactions. It
never repairs a lab, never changes catalog data, and never shows the reference answer.

- Lab 1: a recall query for the filtered semantic search, graded with the planner's
  own plan and again with the HNSW index forced.
- Lab 2: the applied reciprocal rank contribution, graded against 1 / (k + rank)
  at the configured ``k`` and at four other values. ``compare --lab 2`` prints what
  three retrieval changes would do on the judged shopper queries.
- Lab 3: the deployed Strands agent and its saved, source-backed recommendation.

Every graded attempt is also recorded in ``mosaic.lab_decision`` (created here if
missing), so the workshop finale can read each participant's decisions back from
Aurora. That insert is the only write, and it records work, not catalog data.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import re
import sys
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

REPO = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO))

import psycopg
from botocore.exceptions import BotoCoreError, ClientError
from psycopg.rows import dict_row

from scripts import lab2_tuning, lab_state
from scripts.lab_entry import StartRecordError
from scripts.terminal_text import (
    BOLD,
    CONTRIBUTION_COLORS,
    REOPEN_TERMINAL,
    aurora_cause,
    fill_words,
    lay_out_next,
    next_step,
    separate_next,
    tidy,
    tint,
    verdict,
    wrap_words,
)
from service.catalog_runtime import LIVE_INDEXES
from service.db import DatabaseNotConfigured
from service.lab_files import LAB2_SQL
from service.model_runtime import ModelRuntimeError, model_error_code
from service.participant_commands import (
    ADVANCE_TO_LAB_3,
    APPLY_SQL,
    COMPARE_SETTINGS,
    DEPLOY_AGENT,
    HNSW_FILES,
    grade_exercise_command,
    grade_setup_run_command,
    lab3_steps,
    repeat_request_command,
    start_record_recovery,
)

SCORE_TOLERANCE = 1e-9
LAB2_K_TRIALS = (1, 10, 30, 120)
DEFAULT_WORK = {
    1: Path(".local/lab-1/recall.sql"),
    2: LAB2_SQL,
    3: Path("labs/lab3_reason/agent.py"),
}


def default_work(lab: int) -> Path:
    """The file a lab's exercise grades, found from the checkout, not the shell's folder."""
    return REPO / DEFAULT_WORK[lab]


def _shown(path: Path) -> str:
    """A path as the participant knows it: relative to the checkout when inside it."""
    resolved = path.resolve()
    return (
        str(resolved.relative_to(REPO)) if resolved.is_relative_to(REPO) else str(path)
    )


LAB1_COLUMNS = ("approximate_rows", "exact_rows", "recall")
LAB2_RANKS_CHECKED = 150
DECISION_TABLE_SQL = """
CREATE TABLE IF NOT EXISTS mosaic.lab_decision (
    decision_id bigserial PRIMARY KEY,
    lab smallint NOT NULL,
    exercise text NOT NULL,
    run_id uuid,
    work_sha256 text NOT NULL,
    verdict text NOT NULL CHECK (verdict IN ('PASS', 'FAIL')),
    decision jsonb NOT NULL DEFAULT '{}'::jsonb,
    measurement jsonb NOT NULL,
    graded_at timestamptz NOT NULL DEFAULT now()
)"""


#: The exact CTE's body in the recall starter the optional-labs page writes; while it is
#: there, grading would only report an empty set.
RECALL_PLACEHOLDER = "SELECT NULL::bigint AS product_id WHERE false"


class ExerciseError(RuntimeError):
    """The participant's work cannot be graded as written."""


def load_context(lab: int) -> dict[str, str]:
    """Read the values ``lab_request.py send`` saved for this lab's psql session."""
    path = REPO / f".local/lab-{lab}/context.json"
    if not path.exists() and lab == 3:
        raise ExerciseError(
            f"no graded run of Alex's setup request yet; run `{grade_setup_run_command()}`, "
            "which finds your saved setup answer and names any question you still need to ask"
        )
    if not path.exists():
        raise ExerciseError(
            f"no saved context at {path.relative_to(REPO)}; run "
            f"`{repeat_request_command(lab)}` first"
        )
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except ValueError as error:
        rewrite = grade_setup_run_command() if lab == 3 else repeat_request_command(lab)
        raise ExerciseError(
            f"the saved context at {path.relative_to(REPO)} is cut off; run "
            f"`{rewrite}`, which saves it again"
        ) from error


def _quoted(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


def interpolate(sql: str, values: dict[str, str]) -> str:
    """Expand psql variables the way psql does, outside literals and comments.

    ``:'name'`` becomes a quoted literal and ``:name`` the raw value. ``::``
    casts, quoted strings, quoted identifiers, and comments are left alone. The result must be exactly one statement.
    """
    token = re.compile(
        r"(?P<skip>'(?:[^']|'')*'|\"(?:[^\"]|\"\")*\"|--[^\n]*"
        r"|/\*(?s:.*?)\*/|::)"
        r"|:'(?P<quoted>[a-z_][a-z0-9_]*)'"
        r"|:(?P<raw>[a-z_][a-z0-9_]*)"
        r"|(?P<semicolon>;)"
        r"|(?P<meta>\\\w+)"
    )
    pieces: list[str] = []
    position = 0
    for match in token.finditer(sql):
        pieces.append(sql[position : match.start()])
        position = match.end()
        name = match.group("quoted") or match.group("raw")
        if match.group("skip") is not None:
            pieces.append(match.group("skip"))
        elif match.group("semicolon") is not None:
            if sql[position:].strip() and not _only_comments(sql[position:]):
                raise ExerciseError(
                    "the file holds more than one statement; keep one SELECT "
                    "(CTEs are fine) and run any SET commands in psql, not here"
                )
        elif match.group("meta") is not None:
            raise ExerciseError(
                f"psql command {match.group('meta')!r} found; the file must be "
                "plain SQL, because the grader runs it without psql"
            )
        elif name not in values:
            raise ExerciseError(
                f"unknown variable :{name}; available: " + ", ".join(sorted(values))
            )
        else:
            value = values[name]
            pieces.append(_quoted(value) if match.group("quoted") else value)
    pieces.append(sql[position:])
    statement = "".join(pieces).strip()
    if not re.match(
        r"(?is)^\s*(?:(?:--[^\n]*\n|/\*.*?\*/)\s*)*(select|with)\b", statement
    ):
        raise ExerciseError("the statement must be a single SELECT or WITH query")
    return statement


def _only_comments(text: str) -> bool:
    return not re.sub(r"--[^\n]*|/\*.*?\*/", "", text, flags=re.DOTALL).strip()


def _connect() -> Any:
    import psycopg
    from psycopg.rows import dict_row

    url = os.getenv("DATABASE_URL")
    if not url:
        raise ExerciseError("DATABASE_URL is missing; load the workshop environment")
    return psycopg.connect(url, connect_timeout=20, row_factory=dict_row)


def _configure(cur: Any, values: dict[str, str], *, force_hnsw: bool) -> None:
    """Apply the saved request's HNSW settings, optionally forcing the index."""
    from service.catalog_runtime import search_schema

    cur.execute(
        f"SELECT {search_schema()}.configure_hnsw(%s::int, %s::text, %s::int, %s::real)",
        (
            int(values["lab_ef_search"]),
            values["lab_iterative_scan"],
            int(values["lab_max_scan_tuples"]),
            float(values["lab_scan_mem_multiplier"]),
        ),
    )
    cur.execute("SET LOCAL statement_timeout = '120s'")
    if force_hnsw:
        cur.execute("SET LOCAL enable_sort = off")


def _participant_rows(cur: Any, statement: str, columns: tuple[str, ...]) -> list[dict]:
    try:
        cur.execute(statement)
    except Exception as error:
        raise ExerciseError(f"PostgreSQL rejected the query: {error}") from error
    rows = cur.fetchall()
    found = tuple(cur.description[i].name for i in range(len(cur.description)))
    missing = [column for column in columns if column not in found]
    if missing:
        raise ExerciseError(
            f"result is missing column(s) {missing}; the query must return "
            f"{list(columns)} (found {list(found)})"
        )
    return rows


def _indexable_filter_sql(filters: dict[str, Any]) -> tuple[str, list[Any]]:
    """Restate the filter's domain and category as index-servable predicates.

    `matches_filters` takes the whole row, so no index can serve it and a scan
    guarded by it alone reads all 500,000 products (26 s on the workshop
    cluster, twice per grade). These predicates narrow the scan to the eligible
    category; `matches_filters` still decides eligibility.
    """
    clauses: list[str] = []
    params: list[Any] = []
    if "domain" in filters:
        clauses.append("d.domain = %s::mosaic.product_domain")
        params.append(filters["domain"])
    if "category_key" in filters:
        clauses.append("d.category_key = %s")
        params.append(filters["category_key"])
    return "".join(f" AND {clause}" for clause in clauses), params


def _lab1_exact(cur: Any, values: dict[str, str]) -> set[int]:
    """The true nearest eligible products, by a sort no index can serve."""
    from service.catalog_runtime import search_schema

    schema = search_schema()
    narrowing, params = _indexable_filter_sql(json.loads(values["lab_filters"]))
    cur.execute(
        f"SELECT d.product_id FROM {schema}.product_listing_view d "
        f"WHERE d.embedding IS NOT NULL{narrowing} "
        f"AND {schema}.matches_filters(d, %s::jsonb) "
        "ORDER BY (d.embedding <=> %s::vector) + 0, d.product_id LIMIT %s",
        (
            *params,
            values["lab_filters"],
            values["lab_vector"],
            int(values["lab_semantic_limit"]),
        ),
    )
    return {row["product_id"] for row in cur.fetchall()}


def _lab1_truth(cur: Any, values: dict[str, str], exact: set[int]) -> dict[str, Any]:
    """The installed approximate search, scored against the exact neighbours."""
    from service.catalog_runtime import search_schema

    schema = search_schema()
    args = (
        values["lab_vector"],
        values["lab_filters"],
        int(values["lab_semantic_limit"]),
    )
    cur.execute(
        f"SELECT product_id FROM {schema}.search_semantic(%s::vector, %s::jsonb, %s)",
        args,
    )
    approximate = {row["product_id"] for row in cur.fetchall()}
    cur.execute(
        "EXPLAIN (ANALYZE, COSTS OFF) SELECT * FROM "
        f"{schema}.search_semantic(%s::vector, %s::jsonb, %s)",
        args,
    )
    plan = [row["QUERY PLAN"] for row in cur.fetchall()]
    return {
        "approximate_rows": len(approximate),
        "exact_rows": len(exact),
        "recall": len(approximate & exact) / len(exact) if exact else 0.0,
        "access_path": next(
            (line.strip() for line in plan if "Scan using" in line), "?"
        ),
        "execution": next(
            (line.strip() for line in plan if "Execution Time" in line), ""
        ),
    }


def _lab1_verdict(condition: str, mine: dict, truth: dict) -> str | None:
    if mine["recall"] is None:
        return (
            f"{condition}: recall is NULL, so your exact CTE returned no rows; "
            "it must return the true nearest :lab_semantic_limit eligible products"
        )
    same_counts = (
        mine["approximate_rows"] == truth["approximate_rows"]
        and mine["exact_rows"] == truth["exact_rows"]
    )
    if same_counts and abs(float(mine["recall"]) - truth["recall"]) <= SCORE_TOLERANCE:
        return None
    if float(mine["recall"]) == 1.0 and truth["recall"] < 1.0:
        return (
            f"{condition}: your query reports recall 1.0, but the true recall is "
            f"{truth['recall']:.3f}, so your 'exact' set is the approximate one. "
            "PostgreSQL can serve `ORDER BY embedding <=> ... LIMIT` from the same "
            "HNSW index, with default settings or with enable_sort off. Compute "
            "ground truth in a way no index can serve."
        )
    if same_counts:
        return (
            f"{condition}: your recall is {float(mine['recall']):.6f}; the true recall "
            f"is {truth['recall']:.6f}. Run EXPLAIN on your ground-truth CTE: if it "
            f"scans {LIVE_INDEXES['semantic']}, it is approximate, not exact. A filter "
            "hidden inside a function call can also change the plan the planner picks."
        )
    return (
        f"{condition}: you returned approximate_rows={mine['approximate_rows']}, "
        f"exact_rows={mine['exact_rows']}, recall={float(mine['recall']):.6f}; the "
        f"independent answer is {truth['approximate_rows']}, {truth['exact_rows']}, "
        f"{truth['recall']:.6f}"
    )


def grade_lab1(statement: str, values: dict[str, str]) -> dict[str, Any]:
    """Grade the recall query with the planner's plan and with HNSW forced."""
    report: dict[str, Any] = {"conditions": {}, "failures": []}
    with _connect() as connection:
        with connection.cursor() as cur:
            cur.execute("SET TRANSACTION READ ONLY")
            cur.execute("SET LOCAL statement_timeout = '120s'")
            exact = _lab1_exact(cur, values)
        connection.rollback()
        for condition, force in (("planner's plan", False), ("forced HNSW", True)):
            with connection.cursor() as cur:
                cur.execute("SET TRANSACTION READ ONLY")
                _configure(cur, values, force_hnsw=force)
                rows = _participant_rows(cur, statement, LAB1_COLUMNS)
                if len(rows) != 1:
                    raise ExerciseError(f"expected one result row; found {len(rows)}")
                truth = _lab1_truth(cur, values, exact)
            connection.rollback()
            failure = _lab1_verdict(condition, rows[0], truth)
            if failure:
                report["failures"].append(failure)
            report["conditions"][condition] = {
                "yours": {key: rows[0][key] for key in LAB1_COLUMNS},
                "independent": truth,
            }
    return report


def _fuse(arms: dict[str, dict[int, int]], k: int) -> list[tuple[int, float]]:
    scores: dict[int, float] = {}
    for ranks in arms.values():
        for product_id, rank in ranks.items():
            scores[product_id] = scores.get(product_id, 0.0) + 1.0 / (k + rank)
    return sorted(scores.items(), key=lambda item: (-item[1], item[0]))


def _lab2_arms(cur: Any, values: dict[str, str]) -> dict[str, dict[int, int]]:
    from service.catalog_runtime import search_schema

    schema = search_schema()
    query, filters = values["lab_query"], values["lab_filters"]
    statements = {
        "fts": (
            f"SELECT product_id, fts_rank AS r FROM {schema}.search_fts(%s, %s::jsonb, %s)",
            (query, filters, int(values["lab_fts_limit"])),
        ),
        "fuzzy": (
            (
                f"SELECT product_id, fuzzy_rank AS r FROM {schema}.search_fuzzy("
                "%s, %s::jsonb, %s, %s::real)"
            ),
            (
                query,
                filters,
                int(values["lab_fuzzy_limit"]),
                float(values["lab_fuzzy_threshold"]),
            ),
        ),
        "semantic": (
            (
                f"SELECT product_id, semantic_rank AS r FROM {schema}.search_semantic("
                "%s::vector, %s::jsonb, %s)"
            ),
            (values["lab_vector"], filters, int(values["lab_semantic_limit"])),
        ),
    }
    arms = {}
    for name, (sql, args) in statements.items():
        cur.execute(sql, args)
        arms[name] = {row["product_id"]: row["r"] for row in cur.fetchall()}
    return arms


def _lab2_contribution_mismatch(
    cur: Any, schema: str, k: int, ranks: int
) -> str | None:
    """The applied function must give each position 1 / (k + rank), not a shared value."""
    cur.execute(
        f"SELECT r, {schema}.reciprocal_rank_contribution(r, %s) AS c "
        "FROM generate_series(1, %s) AS r ORDER BY r",
        (k, ranks),
    )
    for row in cur.fetchall():
        expected = 1.0 / (k + row["r"])
        actual = float(row["c"]) if row["c"] is not None else float("nan")
        if not math.isfinite(actual) or abs(actual - expected) > SCORE_TOLERANCE:
            return (
                f"k={k}: position {row['r']} earns {actual:.12f}; expected "
                f"1 / ({k} + {row['r']}) = {expected:.12f}. Each source position needs "
                "its own contribution; apply your edit with "
                f"`{APPLY_SQL}`."
            )
    return None


def _saved_run(cur: Any, values: dict[str, str]) -> dict[int, float]:
    search_id = values["lab_search_id"]
    cur.execute(
        "SELECT normalized_query, filters FROM mosaic.search_event "
        "WHERE search_event_id = %s::uuid",
        (search_id,),
    )
    event = cur.fetchone()
    if (
        event is None
        or event["normalized_query"] != values["lab_query"]
        or event["filters"] != json.loads(values["lab_filters"])
    ):
        raise ExerciseError(
            f"saved run {search_id} is not this lab's request; rerun "
            f"`{repeat_request_command(2)}`"
        )
    cur.execute(
        "SELECT product_id, (SELECT sum((c.value->>'rrf_contribution')::float8) "
        "FROM jsonb_each(provenance->'channels') c) AS score "
        "FROM mosaic.search_result_event WHERE search_event_id = %s::uuid",
        (search_id,),
    )
    return {row["product_id"]: row["score"] for row in cur.fetchall()}


def _lab_2_file_problem() -> lab_state.LabProblem | None:
    """Why the saved Lab 2 file cannot be applied as it is, or None when it can."""
    return lab_state.source_problem(2, repo=REPO)


def _lab_2_applied_problem(connection: Any) -> lab_state.LabProblem | None:
    """Why Aurora does not run the saved Lab 2 file, body and parameters, or None.

    The grade reads what Aurora ran, so a passing grade of the current file needs that
    file to be the installed one.
    """
    return lab_state.applied_problem(
        2, lab_state.read_applied_sql_state(2, connection, repo=REPO)
    )


def _lab_2_not_running(problem: lab_state.LabProblem, *, fix_first: bool) -> str:
    """A failure that says the saved file is not what the grade measured, and the way on.

    A file that fails its own checks is fixed before anything applies it: applying it
    would replace whatever Aurora runs, a correct formula included.
    """
    measured = (
        f"{problem.finding} The grade measured the SQL Aurora runs, not this file, so "
        "it cannot pass for it."
    )
    if fix_first:
        return (
            f"{measured} Do not apply this file as it is: {problem.next_step}; then "
            "repeat the request so the saved run comes from it, and check again"
        )
    return (
        f"{measured} Apply your saved file, repeat the request so the saved run comes "
        "from it, then check again"
    )


def _lab_1_problem(connection: Any) -> lab_state.LabProblem | None:
    """Why Lab 1's repair is not running in Aurora, or None when it is."""
    return lab_state.source_problem(1, repo=REPO) or lab_state.applied_problem(
        1, lab_state.read_applied_sql_state(1, connection, repo=REPO)
    )


def _lab_1_blocks_the_grade(problem: lab_state.LabProblem, rerun: str) -> str:
    """A failure that names Lab 1, the lab whose repair the saved Lab 2 run depends on."""
    step = problem.next_step
    step = f"run {step}" if step.startswith("uv run ") else step
    return (
        f"{problem.finding} Lab 2's saved run goes through Lab 1's search, so it "
        "cannot match correct fusion until Lab 1 is repaired and applied again. "
        f"Re-sending alone does not fix it: {step}, then {rerun}"
    )


def grade_lab2(values: dict[str, str]) -> dict[str, Any]:
    """Grade the applied contribution at the configured k and four other values."""
    from service.catalog_runtime import search_schema

    schema = search_schema()
    configured = int(values["lab_rrf_k"])
    target = int(values["lab_target"])
    cutoff = int(values["lab_fused_limit"])
    report: dict[str, Any] = {"k_trials": [], "failures": []}
    with _connect() as connection, connection.cursor() as cur:
        cur.execute("SET TRANSACTION READ ONLY")
        _configure(cur, values, force_hnsw=False)
        arms = _lab2_arms(cur, values)
        for k in sorted({configured, *LAB2_K_TRIALS}):
            failure = _lab2_contribution_mismatch(cur, schema, k, LAB2_RANKS_CHECKED)
            if failure:
                report["failures"].append(failure)
            truth = _fuse(arms, k)
            position = next(
                (i for i, (pid, _) in enumerate(truth, 1) if pid == target), None
            )
            report["k_trials"].append(
                {
                    "k": k,
                    "contribution_correct": failure is None,
                    "target_position": position,
                    "within_cutoff": position is not None and position <= cutoff,
                }
            )
        saved = _saved_run(cur, values)
        file_problem = _lab_2_file_problem()
        not_running = file_problem or _lab_2_applied_problem(connection)
        connection.rollback()
    truth = dict(_fuse(arms, configured))
    report["arms"] = {name: len(ranks) for name, ranks in arms.items()}
    report["saved_run"] = {
        "rows": len(saved),
        "rows_disagreeing_with_correct_fusion": sum(
            1
            for pid, score in saved.items()
            if pid not in truth
            or score is None
            or not math.isfinite(score)
            or abs(score - truth[pid]) > SCORE_TOLERANCE
        ),
        "distinct_saved_scores": len(
            {
                round(score, 12)
                for score in saved.values()
                if score is not None and math.isfinite(score)
            }
        ),
        "target_saved": target in saved,
    }
    rerun = f"rerun `{repeat_request_command(2)}`, then check again"
    own_failures = list(report["failures"])
    if not saved:
        report["failures"].append(f"no saved rows prove the fusion repair; {rerun}")
    else:
        mismatches = report["saved_run"]["rows_disagreeing_with_correct_fusion"]
        if mismatches:
            report["failures"].append(
                f"{mismatches} saved rows disagree with correct fusion; {rerun}"
            )
        if target not in saved:
            report["failures"].append(
                f"target {target} is absent from the saved results; {rerun}"
            )
    if len(report["failures"]) > len(own_failures):
        with _connect() as connection:
            lab_1 = _lab_1_problem(connection)
        if lab_1 is not None:
            # The saved run went through Lab 1's search, so re-sending cannot fix it.
            report["failures"] = [*own_failures, _lab_1_blocks_the_grade(lab_1, rerun)]
            if not own_failures:
                report["blocked_by_lab"] = 1
    if not_running is not None:
        fix_first = file_problem is not None
        report["failures"].append(_lab_2_not_running(not_running, fix_first=fix_first))
        if not own_failures:
            report["blocked_by_lab"] = 2
            report["lab_2_fix_first"] = fix_first
    report["cutoff"] = cutoff
    return report


def grade_lab3(path: Path, run_id: str | None = None) -> dict[str, Any]:
    """Check the participant's deployed agent and the answer they just produced.

    Args:
        path: The agent file the participant saved.
        run_id: The setup run to grade; without it, the run the lab's saved context names.
            `grade_setup_run.py` passes its pick, so a second grade writing the context
            meanwhile cannot change which run this one checks.
    """
    from uuid import UUID

    from service.agentcore_transport import runtime_arn
    from service.lab_followup import FOLLOW_UP_CHECKS
    from service.lab_proof import completion_proof
    from service.lab_validation_receipt import participant_sql_digest

    if path.resolve() != default_work(3).resolve():
        raise ExerciseError(
            "Lab 3 runs labs/lab3_reason/agent.py; save your Retrieval agent there, "
            f"then deploy with {DEPLOY_AGENT}."
        )
    problem = lab_state.lab3_problem()
    if problem is not None:
        from service.agent_setup import agent_setup_message

        raise ExerciseError(agent_setup_message(problem))
    if not runtime_arn():
        raise ExerciseError(
            "AgentCore Runtime is not connected. Ask your facilitator to check this "
            "workshop's deployment."
        )
    run_id = run_id or load_context(3)["lab_agent_id"]
    try:
        workspace_sql = participant_sql_digest(REPO)
    except OSError as error:
        for lab in (1, 2):
            if missing := lab_state.missing_file_problem(lab, REPO):
                raise ExerciseError(missing.line) from error
        name = Path(error.filename).name if error.filename else "the saved search SQL"
        raise ExerciseError(
            f"Code Editor could not read {name}. Ask a facilitator to restore the file, then grade again."
        ) from error
    proof = completion_proof(3, agent_run_id=UUID(run_id), workspace_sql=workspace_sql)
    failures = [check.detail for check in proof.checks if not check.passed]
    asked = next(
        (c for c in proof.checks if c.name == "canonical mission request answered"),
        None,
    )
    if asked is not None and not asked.passed:
        # Another question's run fails most checks; only the question is worth reading.
        failures = [asked.detail]
    if proof.status != "pass" and not failures:
        failures.append(
            "Your current code does not match the completed labs. Apply Labs 1 and 2, "
            f"then deploy with {DEPLOY_AGENT}."
        )
    from service.agent_deploys import deploy_due

    failed = {check.name for check in proof.checks if not check.passed}
    deploy = deploy_due()
    # Only a run whose own checks failed is asked again: a 100W run saved before the last
    # deploy fails only its checks, and a refused setup answer only the setup's. A deploy,
    # or a failure no check names, needs both, and each run costs about a minute.
    needs = {
        "deploy": deploy,
        "setup": deploy or not failed or bool(failed - FOLLOW_UP_CHECKS),
        "follow_up": deploy or not failed or bool(failed & FOLLOW_UP_CHECKS),
    }
    return {
        "agent_run_id": run_id,
        "search_sql_sha256": workspace_sql if not failures else None,
        "failures": failures,
        "needs": needs,
    }


def record_decision(lab: int, report: dict[str, Any], values: dict[str, str]) -> None:
    """Save the graded attempt in Aurora so the finale can read it back.

    A Lab 3 report names the run it graded; the saved context can name a later one.
    """
    run_id = (
        report.get("agent_run_id")
        or values.get("lab_search_id")
        or values.get("lab_agent_id")
    )
    with _connect() as connection:
        connection.execute(DECISION_TABLE_SQL)
        connection.execute(
            "INSERT INTO mosaic.lab_decision "
            "(lab, exercise, run_id, work_sha256, verdict, decision, measurement) "
            "VALUES (%s, %s, %s, %s, %s, %s::jsonb, %s::jsonb)",
            (
                lab,
                report["exercise"],
                run_id,
                report["work_sha256"],
                report["verdict"],
                json.dumps(report.get("decision", {})),
                json.dumps(
                    {k: v for k, v in report.items() if k not in {"decision"}},
                    default=str,
                ),
            ),
        )


def _print_lab1(report: dict) -> None:
    """Two lines per plan: the measurement, then the scan that produced it.

    The plan node keeps its name and drops its timings, so each line fits Code
    Editor's terminal without the terminal breaking a word.
    """
    for condition, result in report["conditions"].items():
        truth = result["independent"]
        print(
            f"{condition:15} the checker's own measurement: recall {truth['recall']:.3f} "
            f"({truth['approximate_rows']} returned, {truth['exact_rows']} exact)"
        )
        scan = truth["access_path"].strip().removeprefix("->").strip().split(" (")[0]
        print(f"    {scan}; {truth['execution']}")


def _print_lab2(report: dict) -> None:
    print(f"search sizes: {report['arms']}; reranking cutoff: {report['cutoff']}")
    for trial in report["k_trials"]:
        where = trial["target_position"]
        status = (
            "reaches reranking" if trial["within_cutoff"] else "cut before reranking"
        )
        result = "correct" if trial["contribution_correct"] else "WRONG"
        print(
            verdict(
                f"k={trial['k']:<4} contribution {result}; target combined position "
                f"{where} ({status})",
                words=CONTRIBUTION_COLORS,
            )
        )
    saved = report["saved_run"]
    print(
        f"\nsaved run: {saved['rows']} rows, {saved['distinct_saved_scores']} distinct "
        f"scores, {saved['rows_disagreeing_with_correct_fusion']} disagree with "
        f"correct fusion; target present: {saved['target_saved']}"
    )


def _position(rank: int | None) -> str:
    return f"#{rank}" if rank is not None else "not found"


def print_comparison(table: dict) -> None:
    """Print the measured effect of each derived change, for the participant to judge."""
    base = table["baseline"]
    served = f"Served profile: {base['exact_in_cutoff']} exact matches reach reranking"
    print(
        f"{tint(served, BOLD)} across the judged queries; "
        f"{base['billed_search_units_per_query']} estimated rerank unit per query."
    )
    print(
        f"\n{'Change':<18}{'Exact found':>12}{'Better':>8}{'Worse':>7}"
        f"{'Sign test p':>13}{'Rerank units':>14}"
    )
    for row in table["rows"]:
        p_value = "<0.0001" if row["sign_test_p"] == 0 else row["sign_test_p"]
        print(
            f"{row['label']:<18}{row['exact_gain']:>+12}{row['queries_better']:>8}"
            f"{row['queries_worse']:>7}{p_value:>13}"
            f"{row['billed_search_units_per_query']:>14}"
        )
        for moved in row["chair_controls_moved"]:
            print(
                f"  chair request {moved['id']}: right answer moves from "
                f"{_position(moved['from'])} to {_position(moved['to'])}"
            )
    # Wrapped at word boundaries: a 124-column terminal otherwise breaks the sentence
    # mid-word, which the guide's capture of this output then shows.
    print("\n" + fill_words(table["scope"], 100))
    print("\nChoose a setting to test next and one measurement needed before shipping.")


def failure_lines(failure: str) -> str:
    """A failure wrapped at word boundaries, with each command on a line of its own.

    A command line stays whole however long it is, so it can be copied as printed.
    """
    lines = []
    for number, line in enumerate(failure.splitlines()):
        if line.startswith("uv run "):
            lines.append(line)
            continue
        lines.extend(
            wrap_words(
                line,
                100,
                initial_indent="FAIL: " if number == 0 else "",
                subsequent_indent="  ",
            )
        )
    return "\n".join(lines)


def _print_lab3(report: dict) -> None:
    if not report["failures"]:
        print(
            "Your Retrieval agent is live and using your hybrid search to answer with sources."
        )


def _grade_next(
    lab: int,
    passed: bool,
    needs: dict[str, bool] | None = None,
    blocked_by: int | None = None,
    fix_first: bool = False,
) -> None:
    """Print the step after a grade: the guide's next one when it passed, else the retry.

    For Lab 3, `needs` says which of the deploy, the setup run and the 100W answer the
    failed grade needs again; without it, both runs are named. For Lab 2, `fix_first`
    says the saved file fails its own checks, so it is fixed before it is applied.
    """
    if lab == 1:
        if passed:
            next_step(
                "continue the Scale & HNSW exercise by creating the two smaller-index files:",
                HNSW_FILES,
            )
        else:
            next_step(
                "change your query in .local/lab-1/ as the failure above says, save it, "
                "then grade again:",
                grade_exercise_command(1),
            )
    elif lab == 2:
        try:
            handed_off = passed and lab_state.handoff_stands(2)
        except StartRecordError as error:
            print(fill_words(error.finding, 100))
            sentence, commands = start_record_recovery(error.lab)
            next_step(sentence, *commands)
            return
        if handed_off:
            next_step(
                "Lab 2 has already handed off. Recheck Lab 3 as well:",
                grade_exercise_command(3),
            )
        elif passed:
            next_step("open Shop and select Lab 2: Alex’s monitor request.")
        elif blocked_by == 2 and fix_first:
            next_step(
                "fix labs/lab2_rank/rrf_contribution.sql as the failure above says and "
                "save it. Only then apply it, repeat the request and grade again:",
                APPLY_SQL,
                repeat_request_command(2),
                grade_exercise_command(2),
            )
        elif blocked_by == 2:
            next_step(
                "apply your saved Lab 2 file, repeat the request so the saved run comes "
                "from it, then grade again:",
                APPLY_SQL,
                repeat_request_command(2),
                grade_exercise_command(2),
            )
        elif blocked_by == 1:
            next_step(
                "repair Lab 1 again in labs/lab1_retrieve/hybrid_search.sql, apply it, then "
                "repeat Lab 2's request and grade it again:",
                APPLY_SQL,
                repeat_request_command(2),
                grade_exercise_command(2),
            )
        else:
            next_step(
                "fix the marked block in labs/lab2_rank/rrf_contribution.sql if a k= line says "
                "WRONG, apply it, then repeat the request and grade it again:",
                APPLY_SQL,
                repeat_request_command(2),
                grade_exercise_command(2),
            )
    elif passed:
        next_step(
            "start a new conversation in Ask Mosaic and try a shopping question of your own."
        )
    else:
        steps, commands = lab3_steps(**(needs or {}))
        next_step(f"fix what FAIL names above, then {steps}", *commands)


def grade(lab: int, work: Path, run_id: str | None = None) -> dict[str, Any]:
    """Grade one lab's written work, or for Lab 3 its setup run, and return the report."""
    if not work.exists():
        raise ExerciseError(
            f"{_shown(work)} does not exist; save your work there first"
        )
    if lab == 3:
        return grade_lab3(work, run_id)
    values = load_context(lab)
    if lab == 2:
        return grade_lab2(values)
    text = work.read_text(encoding="utf-8")
    if RECALL_PLACEHOLDER in text:
        raise ExerciseError(
            f"{_shown(work)} still has the starting placeholder in its exact CTE "
            f"({RECALL_PLACEHOLDER}). Replace it with your query of the nearest "
            ":lab_semantic_limit eligible products, save the file and check again"
        )
    return grade_lab1(interpolate(text, values), values)


def compare(lab: int) -> dict[str, Any]:
    """Measure the derived retrieval changes for Lab 2's decision."""
    if lab != 2:
        raise ExerciseError("compare is Lab 2's decision step; use --lab 2")
    values = load_context(2)
    baseline = {
        key: int(values[f"lab_{key}"])
        for key in (
            "rrf_k",
            "fused_limit",
            "fts_limit",
            "fuzzy_limit",
            "semantic_limit",
        )
    }
    try:
        with _connect() as connection:
            connection.row_factory = dict_row
            table = lab2_tuning.comparison_table(connection, baseline)
            connection.rollback()
    except lab2_tuning.TuningError as error:
        raise ExerciseError(str(error)) from error
    return table


def argument_parser() -> argparse.ArgumentParser:
    """The command line every caller goes through, so a renamed action fails in tests."""
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("action", choices=("grade", "compare"))
    parser.add_argument("--lab", type=int, choices=(1, 2, 3), required=True)
    parser.add_argument("--work", type=Path)
    return parser


def aurora_unavailable(lab: int, error: Exception, retry: str) -> int:
    """Report a grade Aurora could not complete, and the same grade to run again."""
    print(verdict(f"Lab {lab} exercise: CANNOT GRADE - {aurora_cause(error)}."))
    next_step(REOPEN_TERMINAL, retry)
    return 2


def bedrock_unavailable(lab: int, error: Exception, retry: str) -> int:
    """Report a grade an Amazon Bedrock call cut off, and the same grade to run again.

    The first grade of a setup run captures the search's query plan, which embeds the
    query through Bedrock; a timeout or throttle there says nothing about the run.
    """
    code = model_error_code(error)
    cause = f" ({code})" if code else ""
    print(
        verdict(
            f"Lab {lab} exercise: CANNOT GRADE - Amazon Bedrock did not answer during "
            f"the check{cause}. Nothing is wrong with your run."
        )
    )
    next_step("run the same check again:", retry)
    return 2


def wait_for_saved_answer(question: str, run_id: str) -> int:
    """Report an outstanding required turn without sending a second request."""
    label = "100W" if question == "follow_up" else "setup"
    print(
        verdict(
            f"Lab 3 exercise: CANNOT GRADE - the {label} run {run_id} is still "
            "within its time limit and has no saved answer yet."
        )
    )
    next_step("wait a minute and check the saved run again:", grade_setup_run_command())
    return 2


@tidy
def main(
    argv: list[str] | None = None,
    *,
    pending_answers: dict[str, str] | None = None,
    run_id: str | None = None,
) -> int:
    """Grade or compare one lab from the command line.

    Args:
        argv: The command's arguments; the process's own when omitted.
        pending_answers: Lab 3 runs still within their time limit, by question.
        run_id: The Lab 3 setup run `grade_setup_run.py` picked or was given.
    """
    from dotenv import load_dotenv

    load_dotenv(REPO / ".env")
    args = argument_parser().parse_args(argv)
    if args.action == "compare":
        try:
            print_comparison(compare(args.lab))
        except ExerciseError as error:
            print(f"Lab {args.lab} comparison: CANNOT MEASURE - {error}")
            next_step("fix what it names, then measure again:", COMPARE_SETTINGS)
            return 2
        except (DatabaseNotConfigured, psycopg.Error) as error:
            print(f"Lab {args.lab} comparison: CANNOT MEASURE - {aurora_cause(error)}.")
            next_step(REOPEN_TERMINAL, COMPARE_SETTINGS)
            return 2
        next_step("hand off to Lab 3:", ADVANCE_TO_LAB_3)
        return 0
    work = args.work or default_work(args.lab)
    shipped_file_gone = not work.exists() and args.lab in (2, 3) and not args.work
    if shipped_file_gone and (
        missing := lab_state.missing_file_problem(args.lab, REPO)
    ):
        print(separate_next(missing.line, stream=sys.stdout))
        return 2
    # A grade Aurora cut off is run again on the same run, not on a newer pick.
    retry = (
        grade_setup_run_command(run_id) if run_id else grade_exercise_command(args.lab)
    )
    try:
        report = grade(args.lab, work, run_id)
    except ExerciseError as error:
        laid_out = lay_out_next(
            f"Lab {args.lab} exercise: CANNOT GRADE - {error}", stream=sys.stdout
        )
        print(verdict(laid_out))
        if "Next: " not in str(error):
            next_step(
                "fix what it names, then grade again:",
                grade_setup_run_command(run_id)
                if args.lab == 3
                else grade_exercise_command(args.lab),
            )
        return 2
    except (DatabaseNotConfigured, psycopg.Error) as error:
        return aurora_unavailable(args.lab, error, retry)
    except (ModelRuntimeError, ClientError, BotoCoreError) as error:
        return bedrock_unavailable(args.lab, error, retry)
    # The setup picker can see a retry still running. A passing saved pair is
    # immediately usable; only a retry that could fix this grade warrants waiting.
    if args.lab == 3 and pending_answers and report["failures"]:
        needs = report["needs"]
        if not needs["deploy"]:
            for question, pending_id in pending_answers.items():
                if needs[question]:
                    return wait_for_saved_answer(question, pending_id)
    report.update(
        lab=args.lab,
        work=_shown(work),
        work_sha256=hashlib.sha256(work.read_bytes()).hexdigest(),
        graded_at=datetime.now(UTC).isoformat(),
        verdict="FAIL" if report["failures"] else "PASS",
    )
    report["exercise"] = {1: "recall_instrument", 2: "fusion", 3: "managed_agent"}[
        args.lab
    ]
    context = REPO / f".local/lab-{args.lab}/context.json"
    try:
        # Recorded before anything prints, so a cut-off write shows no verdict at all.
        if context.exists():
            record_decision(args.lab, report, load_context(args.lab))
    except ExerciseError as error:
        print(
            verdict(
                lay_out_next(
                    f"Lab {args.lab} exercise: CANNOT GRADE - {error}",
                    stream=sys.stdout,
                )
            )
        )
        return 2
    except (DatabaseNotConfigured, psycopg.Error) as error:
        return aurora_unavailable(args.lab, error, retry)
    {1: _print_lab1, 2: _print_lab2, 3: _print_lab3}[args.lab](report)
    receipt = REPO / f".local/lab-{args.lab}/exercise-receipt.json"
    receipt.parent.mkdir(parents=True, exist_ok=True)
    receipt.write_text(json.dumps(report, indent=2, default=str) + "\n")
    for failure in report["failures"]:
        print(verdict(failure_lines(failure)))
    print(
        verdict(
            f"\nLab {args.lab} exercise: {report['verdict']} ({receipt.relative_to(REPO)})"
        )
    )
    _grade_next(
        args.lab,
        not report["failures"],
        report.get("needs"),
        report.get("blocked_by_lab"),
        report.get("lab_2_fix_first", False),
    )
    return 1 if report["failures"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
