#!/usr/bin/env python3
"""Install the search SQL, with the participant's Lab 1 and Lab 2 files, in Aurora."""

from __future__ import annotations

import os
import re
import sys
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from scripts.lab_state import (
    FACILITATOR_ADVICE,
    assert_workshop_database,
    fault_untouched,
    is_environment_fault,
    missing_file_problem,
    outside_block_problem,
)
from scripts.terminal_text import GREEN, next_on_failure, next_step, tidy, tint
from service.catalog_runtime import active_dataset, search_schema
from service.lab_files import LAB1_SQL, LAB2_SQL
from service.lab_validation_receipt import participant_sql_digest
from service.participant_commands import (
    APPLY_SQL,
    DIFF,
    grade_exercise_command,
    repeat_request_command,
)
from service.search_sql import (
    APPLIED_SQL_LABEL,
    FUSED_FUNCTION,
    SEARCH_SQL_FILES,
    search_sql,
    without_psql_lines,
)

#: A Lab 1 branch carries both a whole-number position and a real raw score; passing
#: the score as the position reaches Aurora as an undefined function, not a type error.
CONTRIBUTION_CALL = re.compile(r"reciprocal_rank_contribution\(\s*([a-z ]+?)\s*,")
POSITION_TYPES = frozenset({"bigint", "integer", "smallint"})


def explain_rejected_names(message: str) -> list[str]:
    """Translate the names in Aurora's error back to the participant's files.

    Args:
        message: Aurora's primary error message.

    Returns:
        Zero or more lines naming the rule broken and the nearest fix.
    """
    notes = []
    call = CONTRIBUTION_CALL.search(message)
    if call and call.group(1) not in POSITION_TYPES:
        notes.append(
            "Rule: reciprocal_rank_contribution takes a search's position (bigint), "
            f"got {call.group(1)}. Pass the position column, such as fuzzy_rank, "
            "not the raw score, such as fuzzy_score."
        )
    return notes


def rendered_sql(source: str) -> str:
    """The statement apply sends to Aurora: the files as written, without psql lines."""
    return without_psql_lines(source)


def locate_error(
    statement: str, position: int, root: Path = ROOT
) -> tuple[Path, int, str] | None:
    """Find the file line Aurora's error position falls on, in the files apply read.

    Aurora counts characters into the statement apply sent. Apply drops psql
    lines but keeps every other line, so the line is found by its text, and a
    repeated line by its order.

    Returns:
        The file, its 1-based line number and the line, or None when unmatched.
    """
    if not 1 <= position <= len(statement):
        return None
    lines = statement.splitlines()
    index = statement[: position - 1].count("\n")
    if index >= len(lines) or not lines[index].strip():
        return None
    wanted = lines[index].strip()
    occurrence = sum(1 for line in lines[:index] if line.strip() == wanted)
    for path in SEARCH_SQL_FILES:
        text = (root / path).read_text(encoding="utf-8").splitlines()
        for number, line in enumerate(text, start=1):
            if line.strip() == wanted:
                if occurrence == 0:
                    return path, number, line.strip()
                occurrence -= 1
    return None


def apply(connection, source: str, source_sha256: str | None = None) -> None:
    """Preserve the marked lab state while targeting the verified active dataset.

    Args:
        connection: An open connection whose transaction the caller commits.
        source: The participant SQL file's text.
        source_sha256: The file's digest, recorded on the fused function so a
            later check can tell whether Aurora runs the workspace's SQL.
    """
    dataset = active_dataset()
    if dataset:
        row = connection.execute(
            f"SELECT dataset_id FROM {search_schema()}.receipt WHERE singleton"
        ).fetchone()
        if row is None or row[0] != dataset:
            raise ValueError(
                f"Lab catalog rule: prepared dataset {row!r} differs from {dataset!r}; "
                "fix: select the prepared dataset used by the API before applying SQL."
            )
    statement = rendered_sql(source)
    connection.execute("SET LOCAL statement_timeout='60s'")
    connection.execute(statement, prepare=False)
    if source_sha256 is not None:
        from psycopg import sql

        connection.execute(
            sql.SQL("COMMENT ON FUNCTION {} IS {}").format(
                sql.SQL(f"{search_schema()}.{FUSED_FUNCTION}"),
                sql.Literal(APPLIED_SQL_LABEL + source_sha256),
            )
        )


def describe_apply_failure(
    error, *, rolled_back: bool, statement: str | None = None, root: Path = ROOT
) -> str:
    """Say what Aurora rejected, where, and what state it was left in.

    Args:
        error: The `psycopg.Error` raised while applying or configuring.
        rolled_back: True when the apply transaction rolled back, so Aurora
            still runs its previous functions.
        statement: The statement apply sent, so Aurora's error position can be
            named as a line of the participant's own file.
        root: The checkout whose files the statement was built from.

    Returns:
        A multi-line message for the participant's terminal, with no traceback.
    """
    diagnostics = error.diag
    sqlstate = error.sqlstate or diagnostics.sqlstate or "none"
    message = (diagnostics.message_primary or str(error)).strip()
    operation = "Apply failed" if rolled_back else "Search settings error"
    lines = [f"{operation}: SQLSTATE {sqlstate}: {message}"]
    lines.extend(explain_rejected_names(message))
    where = (
        locate_error(statement, int(diagnostics.statement_position), root)
        if statement and diagnostics.statement_position
        else None
    )
    if where:
        lines.append(f"Where: {where[0]} line {where[1]}: {where[2]}")
    if diagnostics.message_hint:
        lines.append(f"Hint from Aurora: {diagnostics.message_hint}")
    if rolled_back:
        lines.append(
            "Nothing was applied: the transaction rolled back, so Aurora still runs "
            "its previous functions."
        )
        if is_environment_fault(error):
            lines.append(FACILITATOR_ADVICE)
        else:
            lines.append(_apply_fix(where))
    return "\n".join(lines)


def _apply_fix(where: tuple[Path, int, str] | None) -> str:
    # Commands go on their own lines so a terminal never wraps them mid-word.
    indent = "      "
    if where and where[0] in (LAB1_SQL, LAB2_SQL):
        return "\n".join(
            [
                f"Fix: correct that line in {where[0]} and save it. Then run:",
                f"{indent}{APPLY_SQL}",
                "To see which lines of your file differ from the reference answer:",
                f"{indent}{DIFF}",
            ]
        )
    if where:
        return "\n".join(
            [
                (
                    f"Fix: {where[0]} is outside the marked blocks. If you changed it, "
                    "undo the change (git diff shows it) and run:"
                ),
                f"{indent}{APPLY_SQL}",
                "Otherwise give this message to your facilitator.",
            ]
        )
    return "\n".join(
        [
            (
                f"Fix: check the marked LAB1_EDIT and LAB2_EDIT blocks in {LAB1_SQL} "
                f"and {LAB2_SQL}. Then run:"
            ),
            f"{indent}{APPLY_SQL}",
        ]
    )


def print_untouched_exercise_notes() -> None:
    """Say so when an applied lab file still holds the exercise's fault."""
    for lab, path in ((1, LAB1_SQL), (2, LAB2_SQL)):
        if fault_untouched(lab, repo=ROOT):
            print(
                f"Note: {path} is unchanged since Lab {lab} started, so the exercise "
                "is still there. Edit the highlighted lines, then apply again."
            )


def _fix_as_next(message: str) -> str:
    """Make the `Fix:` paragraph of a failure message its `Next:` paragraph."""
    return message.replace("\nFix: ", "\n\nNext: ", 1)


def _lab_2_is_current() -> bool:
    """Whether the participant works in Lab 2: it started, and Lab 1 did not start again after.

    A restart of Lab 1 leaves Lab 2's start record behind, so the later start decides.
    """
    from scripts.lab_entry import load_record

    lab_2 = (load_record(2, ROOT) or {}).get("completed_at")
    if not lab_2:
        return False
    lab_1 = (load_record(1, ROOT) or {}).get("completed_at")
    return not lab_1 or datetime.fromisoformat(lab_1) <= datetime.fromisoformat(lab_2)


def _applied_next() -> None:
    """Repeat the saved request and, for Lab 2, grade the applied formula."""
    if _lab_2_is_current():
        next_step(
            "at the shell prompt ($), repeat Alex's monitor search:",
            repeat_request_command(2),
            "If it succeeds, check your formula:",
            grade_exercise_command(2),
        )
    else:
        next_step(
            "at the shell prompt ($), repeat Alex's saved headphone search:",
            repeat_request_command(1),
        )


@tidy
def main() -> None:
    from scripts.lab_entry import StartRecordError

    with next_on_failure(APPLY_SQL):
        _apply_and_configure()
    try:
        _applied_next()
    except StartRecordError as error:
        raise SystemExit(f"The SQL was applied.\n\n{error}") from error


def _apply_and_configure() -> None:
    import psycopg

    for lab in (1, 2):
        if missing := missing_file_problem(lab, ROOT):
            raise SystemExit(missing.line)
    for lab in (1, 2):
        # Before the first write: SQL outside the marked block is not the exercise.
        if changed := outside_block_problem(lab, repo=ROOT):
            raise SystemExit(
                f"{changed.finding}\n"
                "Nothing was applied: Aurora still runs its previous functions.\n"
                f"Next: {changed.next_step}"
            )
    dsn = os.getenv("DATABASE_URL")
    source = search_sql(ROOT)
    try:
        assert_workshop_database(dsn)
        with psycopg.connect(dsn, connect_timeout=15) as connection:
            apply(connection, source, participant_sql_digest(ROOT))
    except ValueError as error:
        raise SystemExit(
            f"{error}\nNothing was applied: Aurora still runs its previous functions."
        ) from error
    except psycopg.Error as error:
        raise SystemExit(
            _fix_as_next(
                describe_apply_failure(
                    error, rolled_back=True, statement=rendered_sql(source)
                )
            )
        ) from error
    print(
        tint(
            f"Applied participant SQL to {search_schema()}; source lab state preserved.",
            GREEN,
        )
    )
    print_untouched_exercise_notes()
    print()
    if problem := search_settings_problem(dsn, configure_defaults=True):
        raise SystemExit(problem)


def search_settings_problem(dsn: str, *, configure_defaults: bool) -> str | None:
    """Check the settings once Aurora has committed the SQL, optionally installing them."""
    import psycopg

    from scripts.checks.retrieval_profile import ProfileError
    from scripts.configure_retrieval_database import (
        DatabaseConfigurationError,
        configure,
        verify,
    )

    try:
        if configure_defaults:
            configure(dsn)
        else:
            verify(dsn, announce=False)
    except psycopg.Error as error:
        detail = describe_apply_failure(error, rolled_back=False)
    except (DatabaseConfigurationError, ProfileError, OSError, ValueError) as error:
        detail = str(error)
    else:
        return None
    action = "configuring" if configure_defaults else "checking"
    return (
        f"The SQL was applied, but {action} the search gates failed.\n{detail}\n\n"
        f"Next: show this message to a facilitator. Once the issue is resolved, run\n{APPLY_SQL}"
    )


if __name__ == "__main__":
    raise SystemExit(main())
