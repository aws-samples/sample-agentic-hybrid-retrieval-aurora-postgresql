#!/usr/bin/env python3
"""Reset, solve, and inspect the three independent DAT410 lab seams."""

from __future__ import annotations

import argparse
import ast
import difflib
import json
import os
import re
import shlex
import subprocess
import sys
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal, NamedTuple

REPO = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO))

from scripts.progress import Progress
from scripts.terminal_text import (
    RUN_BY,
    STATE_COLORS,
    cause_in_words,
    fill_words,
    next_on_failure,
    next_step,
    paint,
    separate_next,
    tidy,
    verdict,
)
from service.agent_setup import AGENT_NOT_BUILT
from service.catalog_runtime import search_schema
from service.lab_files import (
    LAB1_SQL,
    LAB2_SQL,
    LAB3_AGENT,
    _git,
    committed_text,
    shipped_files,
    shipped_text,
    solution_path,
)
from service.participant_commands import (
    ADVANCE_TO_LAB_2,
    ADVANCE_TO_LAB_3,
    APPLY_SQL,
    ASK_SETUP_IN_MOSAIC,
    DEPLOY_AGENT,
    DIFF,
    DIFF_ANSWER,
    STATUS,
    USUAL_SECONDS,
    apply_solution_command,
    finish_command,
    finish_steps,
    grade_exercise_command,
    grade_setup_run_command,
    lab3_steps,
    load_context_command,
    open_psql_command,
    proof_steps_text,
    repeat_request_command,
    reset_command,
    skip_to_command,
    start_command,
    start_record_recovery,
    validate_applied_command,
)
from service.retrieval_fingerprint import lab_sql_tokens
from service.search_sql import FUSED_DEFINITION_SQL, FUSED_FUNCTION

#: Slack for one reciprocal rank contribution read back out of PostgreSQL by
#: calling `mosaic_search.reciprocal_rank_contribution` directly. Not a
#: retrieval tunable: it is the float comparison tolerance for a value the SQL
#: function already computed, and it is tighter than the tolerance
#: `service.lab_checks.CONTRIBUTION_TOLERANCE` applies to a contribution that
#: has been through JSON on the way out of a search response.
FUNCTION_CONTRIBUTION_TOLERANCE = 1e-12

# Code Editor's terminal holds 124 characters a line; prose stays well inside it.
LINE_CHARS = 100

#: What a participant finds in each marked block when a lab starts. Lab 1's TODO
#: names the symptom so that finding the lost search stays the participant's work;
#: the others repeat the lab guide's contract for the edit, not its answer.
LAB1_STARTER = """-- TODO(Lab 1): one search's candidates never reach `channels`. Find which,
-- then add its branch here with the same five columns as the others."""
LAB2_STARTER = """-- TODO(Lab 2): Replace the 1.0 after the plus sign with the product's position.
-- Keep the 1.0 above the division sign on line 22 unchanged.
SELECT
    1.0::double precision
    / (
        rrf_k::double precision
        + 1.0::double precision
    )"""
LAB3_STARTER = f"""    # TODO(Lab 3): return a Strands Agent built from the supplied model, tools,
    # instructions (as system_prompt) and hooks, with callback_handler=None.
    raise NotImplementedError("Build your Retrieval agent here, then deploy with {DEPLOY_AGENT}.")"""


class Block(NamedTuple):
    """One marked block: its markers, the reference answer and the starter."""

    start: str
    end: str
    fixed: str
    broken: str


class LabSeam(NamedTuple):
    """The file a lab edits and the marked blocks inside it."""

    exercise: str
    blocks: tuple[Block, ...]


def _block_text(source: str, start: str, end: str, *, path: Path) -> str:
    if source.count(start) != 1 or source.count(end) != 1:
        raise ValueError(
            f"Lab solution rule: {path} must hold one {start!r} and one {end!r}; "
            "fix: restore the marked block in the solution file."
        )
    body = source.split(start, 1)[1].split(end, 1)[0]
    # Spaces after the marker belong to its line, not to the block.
    rest_of_marker_line, newline, after = body.partition("\n")
    if newline and not rest_of_marker_line.strip():
        body = after
    return body.strip("\n").rstrip()


def _reference_source(exercise: Path, blocks: tuple[tuple[str, str, str], ...]) -> str:
    """The lab's solution file, or Git's copy when its markers were edited away.

    Every script builds `LABS` at import, so a solution file whose markers a
    participant broke would stop even `reset`, the command that repairs it.
    """
    reference = solution_path(exercise)
    source = shipped_text(reference, REPO)
    try:
        for start, end, _broken in blocks:
            _block_text(source, start, end, path=REPO / reference)
        return source
    except ValueError:
        pass
    try:
        source = committed_text(reference, REPO)
        for start, end, _broken in blocks:
            _block_text(source, start, end, path=REPO / reference)
    except (FileNotFoundError, ValueError) as error:
        raise SystemExit(
            f"Lab file rule: {reference} no longer has its marked lines and Git holds no "
            "clean copy; fix: ask your facilitator to restore it from the workshop source."
        ) from error
    return source


def _seam(exercise: Path, *blocks: tuple[str, str, str]) -> LabSeam:
    """Read each block's reference answer from the lab's solution file."""
    solution = REPO / solution_path(exercise)
    source = _reference_source(exercise, blocks)
    return LabSeam(
        exercise.as_posix(),
        tuple(
            Block(start, end, _block_text(source, start, end, path=solution), broken)
            for start, end, broken in blocks
        ),
    )


LABS: dict[int, LabSeam] = {
    1: _seam(
        LAB1_SQL,
        (
            "-- LAB1_EDIT_START",
            "-- LAB1_EDIT_END",
            LAB1_STARTER,
        ),
    ),
    2: _seam(
        LAB2_SQL,
        ("-- LAB2_EDIT_START", "-- LAB2_EDIT_END", LAB2_STARTER),
    ),
    3: _seam(LAB3_AGENT, ("# LAB3_EDIT_START", "# LAB3_EDIT_END", LAB3_STARTER)),
}


def _replace_block(
    source: str,
    start_marker: str,
    end_marker: str,
    replacement: str,
) -> str:
    if source.count(start_marker) != 1 or source.count(end_marker) != 1:
        raise ValueError(
            f"lab marker drift: expected one {start_marker!r} and {end_marker!r}"
        )
    start_marker_offset = source.index(start_marker)
    start_line_end = source.index("\n", start_marker_offset)
    end_marker_offset = source.index(end_marker, start_line_end)
    end_line_start = source.rfind("\n", 0, end_marker_offset) + 1
    return (
        source[: start_line_end + 1]
        + replacement.rstrip()
        + "\n"
        + source[end_line_start:]
    )


def _marker_line(source: str, marker: str) -> tuple[int, int]:
    """Where the whole line holding marker starts and ends in source."""
    at = source.index(marker)
    end = source.find("\n", at)
    return source.rfind("\n", 0, at) + 1, len(source) if end == -1 else end


def _restore_marker_lines(source: str, reference: str, markers: list[str]) -> str:
    """Put each marker's whole line back as the reference file holds it.

    A paste that ends inside a marker's line leaves code on it, such as `)` before
    `# LAB3_EDIT_END`. Replacing only the block between the markers would keep that
    code, and the reset meant to repair the file would leave it broken.
    """
    for marker in markers:
        first, last = _marker_line(reference, marker)
        start, end = _marker_line(source, marker)
        source = source[:start] + reference[first:last] + source[end:]
    return source


def _block_span(
    source: str, start: str, end: str, *, path: Path
) -> tuple[int, list[str]]:
    """A marked block's lines and the file line number of its first line."""
    lines = _block_text(source, start, end, path=path).splitlines()
    marker_line = source.split(start, 1)[0].count("\n") + 1
    # Count from the line after the marker, so trailing spaces on the marker line
    # cannot hide its newline from the blank-line count.
    after_marker = source.split(start, 1)[1].partition("\n")[2]
    inside = after_marker.split(end, 1)[0]
    leading = len(inside) - len(inside.lstrip("\n"))
    return marker_line + 1 + leading, lines


def _plain_differences(
    expected: list[str],
    yours: list[str],
    numbers: list[int],
    *,
    outside: bool = False,
    fallback_line: int = 0,
) -> list[tuple[str, str, list[str], list[str]]]:
    """Each place the participant's lines differ: where, the label, the expected lines, theirs.

    numbers holds the line number in the participant's file of each line in yours.
    fallback_line is where a gap is reported when yours has no lines at all, such
    as a marked block emptied of everything: the block's marker line.
    """
    prefix = "Outside the markers, " if outside else ""
    label = "Original file" if outside else "Reference answer"
    groups = []
    matcher = difflib.SequenceMatcher(a=expected, b=yours, autojunk=False)
    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        if tag == "equal":
            continue
        if tag == "delete":
            # The gap sits just before the participant's next line, even when a
            # marked block lies between it and the previous unchanged line.
            after = (
                numbers[j1] - 1
                if j1 < len(numbers)
                else (numbers[-1] if numbers else fallback_line)
            )
            where = f"{prefix}missing from your file, after line {after}"
        else:
            first, last = numbers[j1], numbers[j2 - 1]
            span = f"line {first}" if first == last else f"lines {first}-{last}"
            where = f"{prefix}at {span} of your file"
        groups.append(
            (where[0].upper() + where[1:], label, expected[i1:i2], yours[j1:j2])
        )
    return groups


def _outside_markers(source: str, blocks: list[Block]) -> tuple[list[str], list[int]]:
    """The file's lines outside every marked block, markers included, with their numbers."""
    lines = source.splitlines()
    inside: set[int] = set()
    for start, end, _fixed, _broken in blocks:
        first = next(index for index, line in enumerate(lines) if start in line)
        last = next(index for index, line in enumerate(lines) if end in line)
        # The marker lines stay outside, so code left on one shows as a difference;
        # trailing spaces there are invisible in an editor and do not.
        lines[first], lines[last] = lines[first].rstrip(), lines[last].rstrip()
        inside.update(range(first + 1, last))
    kept = [index for index in range(len(lines)) if index not in inside]
    return [lines[index] for index in kept], [index + 1 for index in kept]


CHECK_NAMES_WHAT_IS_MISSING = (
    "check completion; it names any question you still need to ask:"
)

# Commands sit on their own lines under a short label, so a long line never wraps
# mid-word in a terminal and each command copies whole.
COMMAND_INDENT = "      "


def _diff_footer(
    lab: int, *, block_differs: bool, outside_differs: bool, answer: bool
) -> list[str]:
    footer = []
    if outside_differs:
        # A reset would restore the block and keep the changed line, discarding the
        # participant's work and leaving the cause, so it is not offered here.
        footer += [
            (
                "Lines outside the markers are not yours to change: put each back as "
                "the original file shows above, save, then "
                + ("deploy:" if lab == 3 else "apply (your marked block stays):")
            ),
            f"{COMMAND_INDENT}{DEPLOY_AGENT if lab == 3 else APPLY_SQL}",
        ]
    if block_differs and lab == 3:
        deploy, steps = lab3_steps(deploy=True)
        footer += [
            (
                "An instruction of your own after the supplied ones, if you add one, "
                "also shows as a difference."
            ),
            f"Next, {deploy}",
            *steps,
        ]
    elif block_differs:
        check = ADVANCE_TO_LAB_2 if lab == 1 else grade_exercise_command(lab)
        footer += [
            "A different line is not always wrong: other SQL can work too.",
            f"Apply:    {APPLY_SQL}",
            f"Prove:    {repeat_request_command(lab)}",
            f"Then:     {check}",
        ]
    if block_differs and not answer:
        footer += [
            "To see the reference answer for these lines:",
            f"{COMMAND_INDENT}{DIFF_ANSWER}",
        ]
    if block_differs:
        footer += [
            "To use the reference answer instead (it replaces your block):",
            f"{COMMAND_INDENT}{apply_solution_command(lab)}",
        ]
    return footer


def _comment_prefix(exercise: str) -> str:
    return "#" if exercise.endswith(".py") else "--"


def _same_block_code(path: Path, expected: list[str], yours: list[str]) -> bool:
    def parse_block(lines: list[str]) -> list[str] | str:
        if path.suffix == ".sql":
            # Only standalone -- comments get their own report. Keep other
            # comment delimiters: an unclosed block comment can hide later SQL.
            sql = "\n".join(
                line for line in lines if not line.lstrip().startswith("--")
            )
            return _sql_tokens(sql, keep_comments=True)

        # Keep the block in its function body: dedenting an invalid return to
        # column zero would make it look identical to a correctly nested return.
        return ast.dump(ast.parse("def create_agent():\n    pass\n" + "\n".join(lines)))

    try:
        return parse_block(expected) == parse_block(yours)
    except SyntaxError:
        # A half-typed call still needs the regular line hint.
        return False


Difference = tuple[str, str, list[str], list[str]]


def _diff_groups(
    lab: int, repo: Path
) -> tuple[list[Difference], list[Difference], list[Difference]]:
    """The places a lab file differs: inside the blocks (code, then comment-only) and outside.

    A group inside a block is comment-only when removing blank lines and whole-line
    comments from both versions leaves the same code, as when a coach keeps the starter's
    TODO lines beside a correct repair.
    """
    relative_path, blocks = LABS[lab]
    path = repo / relative_path
    missing = missing_file_problem(lab, repo)
    if missing:
        raise ValueError(missing.line)
    expected_path = REPO / solution_path(Path(relative_path))
    yours_source = path.read_text(encoding="utf-8")
    expected_source = shipped_text(solution_path(Path(relative_path)), REPO)
    prefix = _comment_prefix(relative_path)
    inside = []
    for start, end, _fixed, _broken in blocks:
        markers = _markers_problem(yours_source, start, end)
        if markers:
            raise ValueError(f"Lab diff rule: in {relative_path}, {markers}.")
        _expected_first, expected = _block_span(
            expected_source, start, end, path=expected_path
        )
        yours_first, yours = _block_span(yours_source, start, end, path=path)
        numbers = list(range(yours_first, yours_first + len(yours)))
        if _same_block_code(path, expected, yours):
            expected = [line for line in expected if line.lstrip().startswith(prefix)]
            comments_by_line = {
                number: line
                for number, line in zip(numbers, yours)
                if line.lstrip().startswith(prefix)
            }
            numbers, yours = list(comments_by_line), list(comments_by_line.values())
        marker_line = yours_source.split(start, 1)[0].count("\n") + 1
        inside.extend(
            _plain_differences(expected, yours, numbers, fallback_line=marker_line)
        )
    code = [
        g
        for g in inside
        if any(
            line.strip() and not line.lstrip().startswith(prefix)
            for line in g[2] + g[3]
        )
    ]
    comments = [g for g in inside if g not in code]
    expected_outside, _numbers = _outside_markers(expected_source, blocks)
    yours_outside, numbers = _outside_markers(yours_source, blocks)
    outside = _plain_differences(expected_outside, yours_outside, numbers, outside=True)
    # Comments and spacing outside the blocks are allowed, so they are not a difference.
    outside = [
        g
        for g in outside
        if lab_sql_tokens("\n".join(g[2])) != lab_sql_tokens("\n".join(g[3]))
        or relative_path.endswith(".py")
    ]
    return code, comments, outside


def comment_only_difference(lab: int, *, repo: Path = REPO) -> bool:
    """Whether the only differences from the reference answer are comment lines in a block."""
    code, comments, outside = _diff_groups(lab, repo)
    return bool(comments) and not code and not outside


def lab_diff(
    lab: int, *, repo: Path = REPO, color: bool = False, answer: bool = False
) -> tuple[str, bool]:
    """Show where a lab's file differs from the reference answer, in plain words.

    The marked blocks are compared with the reference answer, and the lines outside
    them with the original file, so an edit that drifted outside the markers shows
    too. Each difference names the line in the participant's file and prints their
    lines. Only with answer does it print the reference answer's lines as well, so
    the default report is a hint rather than the solution. Differences that are only
    comment lines inside a block are reported as such, apart from differing code.

    Args:
        lab: The lab number.
        repo: The checkout whose exercise file is read.
        color: Colour the two versions for a terminal.
        answer: Also print the reference answer's lines inside the marked blocks.

    Returns:
        The report, and whether the file differs from the reference.
    """
    relative_path = LABS[lab][0]
    code, comments, outside = _diff_groups(lab, repo)
    if not code and not comments and not outside:
        matches = (
            f"Lab {lab}: {relative_path} matches the reference answer, inside and "
            "outside the markers."
        )
        return matches, False
    if comments and not code and not outside:
        headline = (
            f"Lab {lab}: the code in your marked block in {relative_path} matches the "
            "reference answer; only comment lines differ."
        )
    else:
        headline = (
            f"Lab {lab}: where your {relative_path} differs from the reference answer."
        )
    report = [
        headline,
        "Only those lines are shown; nothing was changed."
        if answer
        else "Only those lines are shown, without the answer; nothing was changed.",
    ]
    for where, label, expected_lines, theirs in [
        *code,
        *((f"{w} (comment lines only)", *rest) for w, *rest in comments),
        *outside,
    ]:
        hidden = label == "Reference answer" and not answer
        versions = [] if hidden else [(label, expected_lines, "32")]
        versions.append(("Your file", theirs, "33"))
        shown = [
            line for _name, lines, _code in versions for line in lines if line.strip()
        ]
        indent = min((len(line) - len(line.lstrip()) for line in shown), default=0)
        report += ["", f"{where}:"]
        for name, lines, code_ in versions:
            report.append(f"  {name}:" if lines else f"  {name}: (nothing here)")
            report += [paint(f"      {line[indent:]}", code_, color) for line in lines]
    footer = _diff_footer(
        lab, block_differs=bool(code), outside_differs=bool(outside), answer=answer
    )
    if comments and not code and not outside:
        footer = [
            "Comments do not change what runs, so nothing needs to change.",
            *(
                [
                    "To see the reference answer for these lines:",
                    f"{COMMAND_INDENT}{DIFF_ANSWER}",
                ]
                if not answer
                else []
            ),
        ]
    return "\n".join([*report, "", *footer]), True


def _put_back_lab_folder(exercise: Path, repo: Path) -> None:
    """Restore the files a deleted lab folder shipped, other than its exercise.

    The exercise gets its starting code from the caller, never the answer Git holds.
    """
    for relative in shipped_files(exercise.parent, REPO):
        target = repo / relative
        if relative == exercise or target.exists():
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(shipped_text(relative, REPO), encoding="utf-8")


def _repair_reference_markers(exercise: Path, blocks: tuple[Block, ...]) -> None:
    """Put Git's copy over a solution file whose markers a participant edited away.

    Only a file that no longer reads as the reference is replaced; a solution file
    with its markers intact is left as it is.
    """
    reference = solution_path(exercise)
    if not (REPO / reference).exists():
        return
    source = (REPO / reference).read_text(encoding="utf-8")
    if not all(_markers_intact(source, block.start, block.end) for block in blocks):
        (REPO / reference).write_text(committed_text(reference, REPO), encoding="utf-8")


def set_lab_state(
    lab: int,
    *,
    solved: bool,
    repo: Path = REPO,
    whole_file: bool = False,
) -> Path:
    """Write one lab file's marked blocks as the reference answer or the starting code.

    Args:
        lab: The lab whose exercise file changes.
        solved: The reference answer when true, the starting code when false.
        repo: The checkout that holds the exercise file.
        whole_file: Rebuild the file from the reference copy, so an edit outside the
            blocks goes too. A reset asks for it; the other callers keep those lines.
    """
    relative_path, blocks = LABS[lab]
    path = repo / relative_path
    _repair_reference_markers(Path(relative_path), blocks)
    if not path.exists():
        _put_back_lab_folder(Path(relative_path), repo)
    source = path.read_text(encoding="utf-8") if path.exists() else ""
    source = _lab_source_as(lab, source, solved=solved, whole_file=whole_file)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(source, encoding="utf-8")
    return path


def _lab_source_as(lab: int, source: str, *, solved: bool, whole_file: bool) -> str:
    """A lab file's text once its blocks hold the reference answer or the starting code.

    A reset, a deleted file, or a deleted or repeated marker that hides where the block is
    starts from the reference file, which the shipped file matches. Otherwise the lines
    outside the blocks stay, and each marker line is put back as the reference holds it.
    """
    relative_path, blocks = LABS[lab]
    reference = shipped_text(solution_path(Path(relative_path)), REPO)
    if whole_file or not all(
        _markers_intact(source, start, end) for start, end, _, _ in blocks
    ):
        source = reference
    for start, end, fixed, broken in blocks:
        source = _replace_block(source, start, end, fixed if solved else broken)
    return _restore_marker_lines(
        source,
        reference,
        [marker for start, end, _, _ in blocks for marker in (start, end)],
    )


def _sql_tokens(source: str, *, keep_comments: bool = False) -> list[str]:
    pattern = (
        r"--[^\n]*|/\*.*?\*/|'(?:''|[^'])*'|\"(?:\"\"|[^\"])*\"|"
        r"\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|[A-Za-z_]\w*|::|<>|!=|<=|>=|\S"
    )
    return [
        token if token.startswith(("'", '"')) else token.lower()
        for token in re.findall(pattern, source, re.DOTALL)
        if keep_comments or not token.startswith(("--", "/*"))
    ]


_LAB2_TYPE = r"(?:double precision|float8|float|numeric|decimal)"
_LAB2_CAST = rf" :: {_LAB2_TYPE}"
_LAB2_CAST_CALL = re.compile(
    r"cast \( (?P<group>\( )?(?P<operand>\S+(?: \+ \S+)?|\S+ / \( \S+ \+ \S+ \))"
    r"(?(group) \))"
    rf" as (?P<type>{_LAB2_TYPE}) \)"
)
_LAB2_FORMULA = re.compile(
    rf"select (?P<open>\( )?(?P<numerator>1(?:\.0+)?(?:e0)?)(?P<numerator_cast>{_LAB2_CAST})?"
    rf" / (?P<group>\( )?\( (?P<left>rrf_k|source_rank)(?P<left_cast>{_LAB2_CAST})?"
    rf" \+ (?P<right>rrf_k|source_rank)(?P<right_cast>{_LAB2_CAST})? \)"
    rf"(?P<sum_cast>{_LAB2_CAST})?(?(group) \))"
    rf"(?(open) \))(?P<tail_cast>{_LAB2_CAST})?(?: as [a-z_]\w*)?(?: ;)?"
)


def _lab2_with_casts_as_operators(tokens: list[str]) -> str:
    """Join tokens, writing each CAST(x AS type) call as the equivalent x::type."""

    def operator_form(call: re.Match[str]) -> str:
        operand = call["operand"]
        if " " in operand:
            operand = f"( {operand} )"
        return f"{operand} :: {call['type']}"

    return _LAB2_CAST_CALL.sub(operator_form, " ".join(tokens))


def lab2_contract_problem(source: str) -> str | None:
    """Say how the marked formula differs from floating reciprocal rank, or None.

    The bounded formula permits either addition order, lossless numeric casts,
    parentheses around the whole division and a column alias. Integer division
    must remain a failure even if the enclosing SQL function, or a cast of the
    whole quotient, converts its truncated result to double precision.

    Args:
        source: The lab file.

    Returns:
        The first difference, as a clause a participant can act on, or None.
    """
    start, end, _, _ = LABS[2][1][0]
    markers = _markers_problem(source, start, end)
    if markers:
        return markers
    tokens = _sql_tokens(source.split(start, 1)[1].split(end, 1)[0])
    match = _LAB2_FORMULA.fullmatch(_lab2_with_casts_as_operators(tokens))
    if match is None or {match["left"], match["right"]} != {"rrf_k", "source_rank"}:
        if "source_rank" not in tokens:
            return (
                "the marked block never reads source_rank, so every position earns "
                "the same credit"
            )
        return (
            "the marked block is not in the form the check recognizes: one position's "
            "reciprocal rank contribution, 1 / (rrf_k + source_rank), in decimal arithmetic"
        )
    # Without enclosing parentheses a trailing cast binds to the parenthesized
    # sum, so it makes the division itself decimal.
    decimal = (
        "." in match["numerator"]
        or "e" in match["numerator"]
        or any(
            match[name]
            for name in ("numerator_cast", "left_cast", "right_cast", "sum_cast")
        )
        or (match["tail_cast"] and not match["open"])
    )
    if decimal:
        return None
    return (
        "the marked block divides whole numbers, so every contribution rounds down "
        "to 0; write the 1 as 1.0 or cast one operand to double precision"
    )


def _lab2_matches_contract(source: str) -> bool:
    return lab2_contract_problem(source) is None


def _projection(tokens: list[str]) -> list[tuple[list[str], str | None]]:
    expressions: list[list[str]] = [[]]
    depth = 0
    for token in tokens:
        depth += (token == "(") - (token == ")")
        if depth < 0:
            return []
        if token == "," and depth == 0:
            expressions.append([])
        else:
            expressions[-1].append(token)
    if depth or any(not expression for expression in expressions):
        return []
    result = []
    for expression in expressions:
        if len(expression) >= 3 and expression[-2] == "as":
            if not re.fullmatch(r"[a-z_]\w*", expression[-1]):
                return []
            result.append((expression[:-2], expression[-1]))
        else:
            result.append((expression, None))
    return result


def _fuzzy_cte(tokens: list[str], schema: str) -> str | None:
    """Name of the CTE that forwards the four production parameters to search_fuzzy.

    The CTE is shipped code, not the participant's edit, so it is found by its call
    rather than by markers; it must still expose the three result columns.
    """
    call = [
        *_sql_tokens(f"{schema}.search_fuzzy(q, f, fuzzy_limit, fuzzy_threshold)"),
        ")",
    ]
    starts = [i for i in range(len(tokens)) if tokens[i : i + len(call)] == call]
    if len(starts) != 1 or starts[0] < 1 or tokens[starts[0] - 1] != "from":
        return None
    boundary = starts[0] - 1
    heads = [
        i for i in range(2, boundary) if tokens[i : i + 3] == ["as", "(", "select"]
    ]
    if not heads or tokens[heads[-1] - 2] != ",":
        return None
    head = heads[-1]
    name = tokens[head - 1]
    if not re.fullmatch(r"[a-z_]\w*", name):
        return None
    columns = tokens[head + 3 : boundary]
    if columns != ["*"]:
        projected = _projection(columns)
        required = {"product_id", "fuzzy_rank", "fuzzy_score"}
        if len(projected) != len(required) or {
            tuple(expression) for expression, _ in projected
        } != {(column,) for column in required}:
            return None
        if any(alias not in {None, expression[0]} for expression, alias in projected):
            return None
    return name


#: What each column of the fuzzy matching branch carries, as a mismatch names it.
_LAB1_COLUMN_ROLES = (
    "product_id",
    "the search name 'fuzzy', which the rest of the SQL uses for fuzzy matching",
    "the fuzzy matching position, fuzzy_rank",
    "the fuzzy matching score, fuzzy_score",
    (
        "the RRF contribution of that position, computed the way the other "
        "branches compute theirs"
    ),
)


def _sql_text(tokens: list[str]) -> str:
    text = re.sub(r" ?(\.|::) ?", r"\1", " ".join(tokens))
    text = re.sub(r"(\w) \(", r"\1(", text).replace("( ", "(")
    return re.sub(r" ([),])", r"\1", text)


def _markers_intact(source: str, start: str, end: str) -> bool:
    return (
        source.count(start) == 1
        and source.count(end) == 1
        and source.index(start) < source.index(end)
    )


def _glued_marker(source: str, start: str, end: str) -> str | None:
    """Say which marker shares its line with code, and the keystroke that separates them.

    A paste that ends without a line break, or a selection that took the marker's line
    break, joins code to a marker: `FROM fuzzy-- LAB1_EDIT_END` is valid SQL that reads as
    a change outside the block, and `-- LAB1_EDIT_START UNION ALL` hides `UNION ALL` in a
    comment that the checks would otherwise read as code. Lab 3's end marker is a Python
    comment that may follow code, as in `)    # LAB3_EDIT_END`, which has always passed, so
    only its start marker is checked.
    """
    markers = (start,) if end.lstrip().startswith("#") else (start, end)
    for marker in markers:
        first, last = _marker_line(source, marker)
        line = source[first:last]
        before, _, after = line.partition(marker)
        if before.strip() or after.strip():
            shown = " ".join(line.split())
            shown = shown if len(shown) <= 80 else shown[:77] + "..."
            cursor = "after" if after.strip() else "before"
            return (
                f"code shares a line with '{marker}' (`{shown}`): put the cursor just "
                f"{cursor} '{marker}' and press Enter, so the marker has a line of its "
                "own; your code stays as it is"
            )
    return None


def _markers_problem(source: str, start: str, end: str) -> str | None:
    """Say which marker line is missing, repeated, out of order or shared with code.

    It names the exact lines and the comment above the block rather than pointing
    at git diff: the checkout commits the repaired file, so git diff would print
    the reference answer.
    """
    if _markers_intact(source, start, end):
        return _glued_marker(source, start, end)
    lab = next(lab for lab, seam in LABS.items() if seam.blocks[0].start == start)
    faults = []
    for marker in (start, end):
        count = source.count(marker)
        if count == 0:
            faults.append(f"the line '{marker}' is missing")
        elif count > 1:
            faults.append(f"the line '{marker}' appears {count} times")
    if not faults:
        faults.append(f"the line '{end}' comes before '{start}'")
    above = shipped_text(solution_path(Path(LABS[lab].exercise)), REPO).split(start, 1)[
        0
    ]
    anchor = above.rstrip().splitlines()[-1].strip()
    return (
        f"{' and '.join(faults)}: your edit goes between the lines '{start}' and "
        f"'{end}', each once and in that order, with the first directly under "
        f"'{anchor}'; put the marker lines back, or run {reset_command(lab)} to put back "
        f"the starting code (it discards your Lab {lab} edits)"
    )


def _branch_source(tokens: list[str]) -> tuple[list[str], str, set[str]] | None:
    """Split `... FROM name [[AS] alias]` into the columns, the name and its qualifiers."""
    if "from" not in tokens:
        return None
    at = len(tokens) - 1 - tokens[::-1].index("from")
    tail = tokens[at + 1 :]
    if tail[1:2] == ["as"]:
        tail = [tail[0], *tail[2:]]
    if not 1 <= len(tail) <= 2 or not all(
        re.fullmatch(r"[a-z_]\w*", name) for name in tail
    ):
        return None
    return tokens[:at], tail[0], set(tail)


def _lab1_column_problem(columns: list[str], qualifiers: set[str]) -> str | None:
    projected = _projection(columns)
    if not projected:
        return "the branch's column list is empty or has unbalanced parentheses"
    outputs = []
    for expression, _alias in projected:
        output: list[str] = []
        for token in expression:
            if token == "." and output and output[-1] in qualifiers:
                output.pop()
            else:
                output.append(token)
        outputs.append(output)
    if len(outputs) != len(_LAB1_COLUMN_ROLES):
        return (
            f"the branch returns {len(outputs)} columns; every branch returns five: "
            "product ID, search name, position, score and RRF contribution"
        )
    if outputs[1] == ["'fuzzy'", "::", "text"]:
        outputs[1] = ["'fuzzy'"]
    expected = [
        ["product_id"],
        ["'fuzzy'"],
        ["fuzzy_rank"],
        ["fuzzy_score"],
        _sql_tokens(
            f"{search_schema()}.reciprocal_rank_contribution(fuzzy_rank, rrf_k)"
        ),
    ]
    for number, (found, wanted, role) in enumerate(
        zip(outputs, expected, _LAB1_COLUMN_ROLES, strict=True), start=1
    ):
        if found != wanted:
            return f"column {number} is {_sql_text(found)}; it must be {role}"
    return None


def lab1_contract_problem(source: str, *, schema: str = "mosaic_search") -> str | None:
    """Say how the fuzzy matching branch breaks its data flow, or None when it holds.

    The shipped CTE must forward the four production parameters and expose the
    three result columns; the participant's UNION ALL branch must read it and
    preserve rank, score, channel and unweighted contribution. Column and table
    aliases, qualified columns and either search schema name do not change that
    contract. Production retrieval validation separately proves the behavior.

    Args:
        source: The lab file, or the function definition Aurora runs.
        schema: The schema the shipped CTE calls `search_fuzzy` in.

    Returns:
        The first difference, as a clause a participant can act on, or None.
    """
    ((start, end, _, _),) = LABS[1][1]
    markers = _markers_problem(source, start, end)
    if markers:
        return markers
    name = _fuzzy_cte(_sql_tokens(source), schema)
    if name is None:
        return (
            "the fuzzy matching step above the marked block has changed; undo edits "
            f"outside the marked block ({DIFF} shows them)"
        )
    channel = _sql_tokens(source.split(start, 1)[1].split(end, 1)[0])
    if not channel:
        return (
            "the marked block holds only comments, "
            "so the fuzzy matching branch is not added yet"
        )
    if channel[:3] != ["union", "all", "select"]:
        return "the branch must start with UNION ALL SELECT, like the other branches"
    parts = _branch_source(channel[3:])
    if parts is None:
        return (
            "the branch must end with FROM and the results it reads, optionally "
            "with an alias, like the other branches"
        )
    columns, read, qualifiers = parts
    if read != name:
        return (
            f"the branch reads FROM {read}; it must read the search results that no "
            "other branch reads yet"
        )
    return _lab1_column_problem(columns, qualifiers)


def _lab1_matches_contract(source: str, *, schema: str = "mosaic_search") -> bool:
    return lab1_contract_problem(source, schema=schema) is None


#: What each answer of `scripts/agent_assembly_probe.py` means, as a clause a
#: participant can act on.
_LAB3_PROBE_PROBLEMS = {
    "not_built": AGENT_NOT_BUILT,
    "not_returned": "create_agent must build one Agent and return it",
    "model": "Agent needs model=model, the supplied model",
    "tools": "Agent needs tools=tools, the supplied tools",
    "instructions": (
        "system_prompt must keep the supplied instructions, which hold the tool order "
        "and evidence rules; pass system_prompt=instructions, and put any rule of your "
        'own after them, as instructions + "\\n..."'
    ),
    "hooks": "Agent needs hooks=hooks, the supplied execution hooks",
    "callback_handler": "set callback_handler=None so Mosaic handles the agent's output",
}


#: How long the Lab 3 probe may run. Idle it takes about 0.1 s; an event host running
#: other work has needed more than 2 s to start the interpreter, which read as an
#: unrepaired agent. Only a create_agent that never returns waits this long.
LAB3_PROBE_SECONDS = 10

#: Probe answers by the function's source: the answer depends only on that text, so
#: one status read that asks several times starts one process. Timeouts and failed
#: starts are never stored, so the next read tries again.
_LAB3_PROBE_ANSWERS: dict[str, str | None] = {}


def lab3_contract_problem(source: str) -> str | None:
    """Say which part of the Lab 3 contract `create_agent` misses, or None.

    The participant assembles the supplied model, tools, instructions and hooks.
    Local variable names and a rule added before or after the instructions do
    not change the contract. A separate process bounds bad edits without
    importing module startup code into the lab-status request.

    Args:
        source: The lab file.

    Returns:
        The first difference, as a clause a participant can act on, or None.
    """
    start, end, _, _ = LABS[3][1][0]
    markers = _markers_problem(source, start, end)
    if markers:
        return markers
    try:
        functions = [
            node
            for node in ast.parse(source).body
            if isinstance(node, ast.FunctionDef) and node.name == "create_agent"
        ]
    except SyntaxError as error:
        return f"line {error.lineno} is not valid Python: {error.msg}"
    if len(functions) != 1 or functions[0].decorator_list:
        return "agent.py must define create_agent once, without a decorator"
    from scripts.agent_assembly_probe import constructor_stub

    probe = constructor_stub() + ast.unparse(functions[0])
    if probe in _LAB3_PROBE_ANSWERS:
        return _LAB3_PROBE_ANSWERS[probe]
    try:
        result = subprocess.run(
            [
                sys.executable,
                "-I",
                str(Path(__file__).with_name("agent_assembly_probe.py")),
            ],
            input=probe,
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=LAB3_PROBE_SECONDS,
            check=False,
        )
    except subprocess.TimeoutExpired:
        return f"create_agent did not return within {LAB3_PROBE_SECONDS} seconds"
    except OSError as error:
        return f"the agent check could not start ({error}); run the same command again"
    answer = result.stdout.strip()
    if result.returncode == 0 and answer == "agent assembly ready":
        problem = None
    else:
        key = answer.removeprefix("problem: ")
        problem = (
            f"create_agent {key}"
            if key.startswith("raised ")
            else _LAB3_PROBE_PROBLEMS.get(key, "create_agent could not be checked")
        )
    _LAB3_PROBE_ANSWERS[probe] = problem
    return problem


def _lab3_matches_contract(source: str) -> bool:
    return lab3_contract_problem(source) is None


def lab3_problem(*, repo: Path = REPO) -> str | None:
    """Say why the saved `agent.py` cannot run as the Retrieval agent, or None."""
    if missing_file_problem(3, repo):
        return f"{LABS[3][0]} was deleted; run {reset_command(3)} to put back its starting code"
    return lab3_contract_problem((repo / LABS[3][0]).read_text(encoding="utf-8"))


def lab_source_is_repaired(lab: int, *, repo: Path = REPO) -> bool:
    """Whether the lab's saved source holds the repair; reads the file and writes nothing."""
    relative_path, _ = LABS[lab]
    if missing_file_problem(lab, repo):
        return False
    source = (repo / relative_path).read_text(encoding="utf-8")
    if lab == 1:
        return _lab1_matches_contract(source)
    if lab == 2:
        return _lab2_matches_contract(source)
    if lab == 3:
        return _lab3_matches_contract(source)
    raise ValueError(f"unknown lab: {lab}")


def fault_untouched(lab: int, *, repo: Path = REPO) -> bool:
    """Whether the lab's marked block still holds the exercise's fault, unedited."""
    if missing_file_problem(lab, repo):
        return False
    source = (repo / LABS[lab][0]).read_text(encoding="utf-8")
    try:
        faulted = source
        for start, end, _, broken in LABS[lab][1]:
            faulted = _replace_block(faulted, start, end, broken)
    except ValueError:
        return False
    return faulted == source


@dataclass(frozen=True)
class LabDatabaseState:
    """What Aurora currently holds for one lab, and how to read that.

    `state` is `applied` when the function installed on the cluster carries the
    repair, `stale` when the source was edited but never re-applied, and
    `not_applicable` for Lab 3, whose seam lives in the API process rather than
    in SQL.
    """

    state: Literal["applied", "stale", "not_applicable"]
    detail: str


_LAB3_DETAIL = (
    f"Lab 3 builds {LAB3_AGENT}. Deploy with {DEPLOY_AGENT} to publish the "
    "Retrieval agent and SQL tools; deployed source must match before a run is accepted."
)


def _marked_tokens(source: str, lab: int) -> list[str] | None:
    """A lab's marked SQL as tokens.

    PostgreSQL keeps a SQL function's body as written, comments included, and
    apply sends the file as written, so the block Aurora runs can be compared
    with the saved one directly.
    """
    ((start, end, _, _),) = LABS[lab][1]
    if not _markers_intact(source, start, end):
        return None
    return _sql_tokens(source.split(start, 1)[1].split(end, 1)[0])


_BODY = re.compile(r"\$(\w*)\$(.*)\$\1\$", re.DOTALL)


def _body_tokens(source: str) -> list[str] | None:
    """The tokens of a SQL function's dollar-quoted body, in the file or as installed.

    Aurora keeps the body as written, so the whole body, not only the marked block,
    can be compared: an edit elsewhere in it, such as a LIMIT, is not the installed SQL.
    """
    found = _BODY.search(source)
    # Case counts: a string literal, quoted or dollar-quoted, keeps its capitals.
    return lab_sql_tokens(found.group(2)) if found else None


Parameter = tuple[str, str, str | None]

_CAST = re.compile(r"::[A-Za-z_]+")


def _normal_default(tokens: list[str]) -> str:
    """A parameter default as a value, so PostgreSQL's deparse equals the file's text.

    Aurora prints `0.20` on a `real` parameter as `'0.2'::real` and keeps
    `'{}'::jsonb`. Casts and the quotes around a number are dropped and numbers compare
    as numbers; anything else compares as written, lower-cased unless it is a string.
    """
    text = _CAST.sub("", "".join(tokens))
    inner = text[1:-1] if len(text) > 1 and text[0] == text[-1] == "'" else text
    try:
        number = float(inner)
        return str(int(number)) if number == int(number) else repr(number)
    except ValueError:
        return text if text.startswith("'") else text.lower()


def parameter_list(definition: str) -> list[Parameter] | None:
    """A function's parameters as (name, base type, default), from its CREATE text.

    Reads the file's header and the `pg_get_functiondef` header alike, comments
    skipped. A type keeps its base words only, because Aurora drops `(1024)` from
    `vector(1024)`. Returns None when no parameter list can be read.
    """
    tokens = lab_sql_tokens(definition)
    try:
        # The file also DROPs older signatures first; only the CREATE is the function.
        index = next(
            i + 1
            for i in range(1, len(tokens))
            if tokens[i].lower() == "function"
            and tokens[i - 1].lower() in {"create", "replace"}
        )
        index = tokens.index("(", index)
    except (StopIteration, ValueError):
        return None
    items: list[list[str]] = [[]]
    depth = 0
    for token in tokens[index:]:
        if token == "(":
            depth += 1
            if depth == 1:
                continue
        elif token == ")":
            depth -= 1
            if depth == 0:
                break
        elif token == "," and depth == 1:
            items.append([])
            continue
        items[-1].append(token)
    else:
        return None
    parameters = []
    for item in items:
        if not item:
            continue
        marks = [i for i, token in enumerate(item) if token.lower() == "default"]
        head, default = (
            (item[: marks[0]], item[marks[0] + 1 :]) if marks else (item, None)
        )
        kind: list[str] = []
        nested = 0
        for token in head[1:]:
            nested += (token == "(") - (token == ")")
            if nested == 0 and token not in "()" and not token.isdigit():
                kind.append(token.lower())
        parameters.append(
            (
                head[0].lower(),
                " ".join(kind),
                _normal_default(default) if default is not None else None,
            )
        )
    return parameters


def signature_problem(installed: str, saved: str) -> str | None:
    """Say how an installed function's parameters differ from the saved file's, or None.

    The guide's `psql` queries pass three arguments and use these defaults, which the
    served search and the proof pass explicitly, so only this compare sees them.
    """
    now, file = parameter_list(installed), parameter_list(saved)
    if now is None or file is None:
        return "its parameter list cannot be read"
    if now == file:
        return None
    for have, want in zip(now, file, strict=False):
        if have != want:
            return (
                f"Aurora's `{have[0]}` is `{have[1]}` default {have[2]}, the saved file "
                f"has `{want[1]}` default {want[2]}"
            )
    return f"Aurora has {len(now)} parameters, the saved file has {len(file)}"


def _lab_1_database_state(connection: Any, repo: Path) -> LabDatabaseState:
    schema = search_schema()
    function = f"{schema}.{FUSED_FUNCTION}"
    definition = connection.execute(FUSED_DEFINITION_SQL, (function,)).fetchone()[
        "definition"
    ]
    path = LABS[1][0]
    if definition is None:
        return LabDatabaseState(
            state="stale",
            detail=(
                f"Aurora has no {function}, the function {path} defines. Saving changes "
                "only the file; applying it updates Aurora."
            ),
        )
    saved = (repo / path).read_text(encoding="utf-8")
    if _marked_tokens(definition, 1) != _marked_tokens(saved, 1):
        return LabDatabaseState(
            state="stale",
            detail=(
                "Aurora runs a different LAB1_EDIT block from the one saved in "
                f"{path}. Saving changes only the file; applying it updates Aurora."
            ),
        )
    if _body_tokens(definition) != _body_tokens(saved):
        return LabDatabaseState(
            state="stale",
            detail=(
                "Aurora runs a different function body from the one saved in "
                f"{path}; a change outside the marked block counts. Saving changes "
                "only the file; applying it updates Aurora."
            ),
        )
    if difference := signature_problem(definition, saved):
        return LabDatabaseState(
            state="stale",
            detail=(
                f"Aurora runs different parameters from the ones saved in {path}: "
                f"{difference}. Saving changes only the file; applying it updates "
                "Aurora."
            ),
        )
    problem = lab1_contract_problem(definition, schema=schema)
    return LabDatabaseState(
        state="applied" if problem is None else "stale",
        detail=(
            f"Aurora runs the LAB1_EDIT block saved in {path}."
            if problem is None
            else f"Aurora runs the LAB1_EDIT block saved in {path}, but {problem}."
        ),
    )


#: The function Lab 2's block defines, by its argument types.
RRF_CONTRIBUTION_FUNCTION = "reciprocal_rank_contribution(bigint,integer)"


def _lab_2_database_state(connection: Any, repo: Path) -> LabDatabaseState:
    """Lab 2 is applied when Aurora runs the saved block and ranks 1 and 2 decay.

    Two different correct expressions can give the same values at ranks 1 and 2, so
    the sampled values alone cannot tell that the saved one is not installed. The
    block is compared as Lab 1's is, and the sampled ranks still check the result.
    """
    from scripts.checks.retrieval_profile import load_profile

    rrf_k = load_profile().rrf_k
    schema = search_schema()
    path = LABS[2][0]
    function = f"{schema}.{RRF_CONTRIBUTION_FUNCTION}"
    definition = connection.execute(FUSED_DEFINITION_SQL, (function,)).fetchone()[
        "definition"
    ]
    if definition is None:
        return LabDatabaseState(
            state="stale",
            detail=(
                f"Aurora has no {schema}.reciprocal_rank_contribution, the function "
                f"{path} defines. Saving changes only the file; applying it updates "
                "Aurora."
            ),
        )
    saved = (repo / path).read_text(encoding="utf-8")
    if _marked_tokens(definition, 2) != _marked_tokens(saved, 2):
        return LabDatabaseState(
            state="stale",
            detail=(
                "Aurora runs a different LAB2_EDIT block from the one saved in "
                f"{path}. Saving changes only the file; applying it updates Aurora."
            ),
        )
    if _body_tokens(definition) != _body_tokens(saved):
        return LabDatabaseState(
            state="stale",
            detail=(
                "Aurora runs a different function body from the one saved in "
                f"{path}; a change outside the marked block counts. Saving changes only the file; applying it updates Aurora."
            ),
        )
    if difference := signature_problem(definition, saved):
        return LabDatabaseState(
            state="stale",
            detail=(
                f"Aurora runs different parameters from the ones saved in {path}: "
                f"{difference}. Saving changes only the file; applying it updates "
                "Aurora."
            ),
        )
    row = connection.execute(
        f"""
        SELECT
            {schema}.reciprocal_rank_contribution(1, %s)
                AS first_contribution,
            {schema}.reciprocal_rank_contribution(2, %s)
                AS second_contribution
        """,
        (rrf_k, rrf_k),
    ).fetchone()
    first = row["first_contribution"]
    second = row["second_contribution"]
    if first is None or second is None:
        return LabDatabaseState(
            state="stale",
            detail=(
                f"In Aurora, {schema}.reciprocal_rank_contribution returns NULL for "
                f"position 1 or 2; repaired, position 1 earns {1.0 / (rrf_k + 1):.6f}. "
                "Saving changes only the file; applying it updates Aurora."
            ),
        )
    applied = abs(first - (1.0 / (rrf_k + 1))) <= FUNCTION_CONTRIBUTION_TOLERANCE and (
        first > second
    )
    return LabDatabaseState(
        state="applied" if applied else "stale",
        detail=(
            f"{schema}.reciprocal_rank_contribution decays with rank"
            if applied
            else (
                f"In Aurora, position 1 earns {first:.6f} and position 2 earns "
                f"{second:.6f} at k={rrf_k}; repaired, position 1 earns "
                f"{1.0 / (rrf_k + 1):.6f}, more than position 2. Saving changes only "
                "the file; applying it updates Aurora."
            )
        ),
    )


def read_applied_sql_state(
    lab: int, connection: Any, *, repo: Path = REPO
) -> LabDatabaseState:
    """Report whether Aurora holds the repair this lab's source declares.

    Takes an open connection rather than a DSN so the service reuses its pool
    and the CLI opens exactly one short-lived session. Rows are read by column
    name, because the pooled connections use `dict_row` and a positional read
    would work in one caller and raise in the other.

    Args:
        lab: The lab number, 1 to 3.
        connection: An open connection to the workshop cluster, with a
            dictionary row factory.
        repo: The checkout whose saved Lab 1 block Aurora is compared with.

    Returns:
        The applied/stale/not-applicable verdict and a readable reason.
    """
    if lab not in {1, 2}:
        return LabDatabaseState(state="not_applicable", detail=_LAB3_DETAIL)
    if lab == 1:
        return _lab_1_database_state(connection, repo)
    return _lab_2_database_state(connection, repo)


@dataclass(frozen=True)
class LabProblem:
    """Why a SQL lab is not ready yet, in the participant's words, and the fix."""

    finding: str
    next_step: str

    @property
    def line(self) -> str:
        """The finding and the fix on one line, for a command that has no list to lay out."""
        return f"{self.finding} Next: {self.next_step}"


def source_problem(lab: int, *, repo: Path = REPO) -> LabProblem | None:
    """Say why a SQL lab's saved block is not repaired, or None when it is."""
    path = LABS[lab][0]
    if missing := missing_file_problem(lab, repo):
        return missing
    source = (repo / path).read_text(encoding="utf-8")
    reason = (
        lab1_contract_problem(source) if lab == 1 else lab2_contract_problem(source)
    )
    if reason is None:
        return outside_block_problem(lab, repo=repo)
    return LabProblem(
        f"Lab {lab} is not repaired: in {path}, {reason}.",
        f"fix the marked block in Code Editor, save it, then run {APPLY_SQL}",
    )


def _executable_outside_changes(lab: int, repo: Path) -> list[Difference]:
    """The places outside the marked blocks where an executable token changed.

    Comments and spacing may change; a changed parameter default, LIMIT or return
    column may not. A missing file or marker returns nothing: the checks that run
    before this one report those.
    """
    relative_path, _blocks = LABS[lab]
    try:
        yours = (repo / relative_path).read_text(encoding="utf-8")
        expected = shipped_text(solution_path(Path(relative_path)), REPO)
        return _outside_changes_between(lab, yours, expected)
    except (OSError, ValueError, StopIteration):
        return []


def _outside_changes_between(
    lab: int, yours: str, expected: str, *, numbered_as: str | None = None
) -> list[Difference]:
    """The executable differences outside the marked blocks of two versions of a lab file.

    Args:
        lab: The lab whose marked blocks bound the comparison.
        yours: The version judged.
        expected: The version it should match outside the blocks.
        numbered_as: The file the participant sees, when yours was derived from it by
            rewriting only the blocks and marker lines. Lines are then numbered as they
            appear there, not in yours, whose block can be longer or shorter.
    """
    blocks = LABS[lab][1]
    expected_lines, _ = _outside_markers(expected, blocks)
    yours_lines, numbers = _outside_markers(yours, blocks)
    if numbered_as is not None:
        _shown, shown_numbers = _outside_markers(numbered_as, blocks)
        if len(shown_numbers) == len(numbers):
            numbers = shown_numbers
    if lab_sql_tokens("\n".join(yours_lines)) == lab_sql_tokens(
        "\n".join(expected_lines)
    ):
        return []
    groups = _plain_differences(
        expected_lines, yours_lines, numbers, outside=True, fallback_line=0
    )
    return [
        g
        for g in groups
        if lab_sql_tokens("\n".join(g[2])) != lab_sql_tokens("\n".join(g[3]))
    ]


def _marker_problem_in(lab: int, repo: Path) -> LabProblem | None:
    """A lab file whose marker lines are missing, repeated or out of order, as a problem.

    Without the markers the block cannot be told from the rest of the function, so a
    paste that crossed one (and took code below it along) is no longer "no change".
    """
    path = LABS[lab][0]
    try:
        source = (repo / path).read_text(encoding="utf-8")
    except OSError:
        return None
    for start, end, _fixed, _broken in LABS[lab][1]:
        if reason := _markers_problem(source, start, end):
            return LabProblem(
                f"Lab {lab}: in {path}, {reason}.",
                f"fix the marker lines as the message says, save, then run {APPLY_SQL}",
            )
    return None


def _shown(lines: list[str]) -> str:
    text = " / ".join(line.strip() for line in lines if line.strip())
    return f"`{text}`" if text else "nothing"


def outside_block_problem(lab: int, *, repo: Path = REPO) -> LabProblem | None:
    """Say that a lab file's SQL changed outside its marked block, or None when it did not.

    Only the block is the exercise. A change elsewhere in the function, such as a
    parameter default or the final LIMIT, can pass the checks that call every argument
    and still change the guide's `psql` queries, which pass only three. The finding names
    each line and the original text, which lies outside the block and is not the answer.
    """
    markers = _marker_problem_in(lab, repo)
    if markers is not None:
        return markers
    changes = _executable_outside_changes(lab, repo)
    return _outside_change_problem(lab, changes) if changes else None


def _outside_change_problem(lab: int, changes: list[Difference]) -> LabProblem:
    """The finding and fix for executable changes outside a lab file's marked block."""
    path = LABS[lab][0]
    places = [
        f"{where[0].lower()}{where[1:]}: the original has {_shown(original)}, yours has "
        f"{_shown(yours)}"
        for where, _label, original, yours in changes[:3]
    ]
    more = f"; and {len(changes) - 3} more places" if len(changes) > 3 else ""
    return LabProblem(
        f"Lab {lab}: {path} changed outside the marked block, which is not part of "
        f"the exercise. {'; '.join(places)}{more}.",
        "restore those lines exactly as the original has them (your marked block stays "
        f"as it is), save, then run {APPLY_SQL}",
    )


def missing_file_problem(lab: int, repo: Path = REPO) -> LabProblem | None:
    """Say that a lab's exercise file was deleted and how to get its starting code back."""
    exercise = LABS[lab].exercise
    if (repo / exercise).exists():
        return None
    return LabProblem(
        f"Lab {lab}: FILE MISSING ({exercise}).",
        f"run {reset_command(lab)} to put back its starting code; your edits to that file "
        "are gone either way.",
    )


def applied_problem(lab: int, applied: LabDatabaseState) -> LabProblem | None:
    """Say why Aurora does not run a SQL lab's saved repair, or None when it does."""
    if applied.state != "stale":
        return None
    return LabProblem(
        f"Lab {lab}'s saved repair is not in Aurora. {applied.detail}", APPLY_SQL
    )


def explain_problems(header: str, problems: list[LabProblem], then: str) -> str:
    """Lay out what blocks a command and how to continue, one problem per item."""
    lines = [header]
    for problem in problems:
        lines += [f"- {problem.finding}", f"  Fix: {problem.next_step}"]
    return "\n".join([*lines, "", f"Next: after the fixes above, run\n{then}"])


def status_line(lab: int, *, repo: Path = REPO) -> str:
    """One lab's state as the participant has it, not as the checkout ships it.

    The shipped seams for Labs 2 and 3 are repaired, so before a start they
    would read SOLVED for work nobody has done.
    """
    from scripts.lab_entry import FAULT_AT_ENTRY, StartRecordError, load_record

    if missing := missing_file_problem(lab, repo):
        return missing.line
    try:
        record = load_record(lab, repo)
    except StartRecordError as error:
        # One lab's damaged record must not hide the other labs' states.
        return (
            f"Lab {lab}: {START_RECORD_UNREADABLE} - .local/lab-{lab}/start.json "
            f"({error.problem})"
        )
    if record is None and lab in FAULT_AT_ENTRY:
        return f"Lab {lab}: NOT STARTED"
    if record is not None and not record.get("completed_at"):
        return (
            f"Lab {lab}: START INTERRUPTED. Next: run {start_command(lab)} "
            "again; it finishes the missing step and keeps your edits."
        )
    if lab == 3:
        return _lab_3_status(repo)
    return _sql_lab_status(lab, repo)


LAB_SQL_NOT_CHECKED = "REPAIRED, AURORA NOT CHECKED"
LAB_SQL_NOT_APPLIED = "REPAIRED, NOT APPLIED"
LAB_SQL_NOT_PROVED = "APPLIED, NOT YET PROVED"


def _sql_lab_status(lab: int, repo: Path) -> str:
    """A SQL lab is solved once its repair is saved, runs in Aurora and passed its proof.

    The saved file alone is not enough: saving changes only the file, and a coach reads
    `status` first in every session, so a repair Aurora does not run yet, or one whose
    live proof has not passed, must not read SOLVED (walk 17, 18 November 2026).
    `advance` and `prove_lab.py` save that proof; a reset of the lab deletes it. The proof
    counts only while its receipt names this lab attempt and this saved SQL, so a restart
    or a later edit sends the participant back to prove it again.
    """
    from scripts.lab_entry import read_completion

    if not lab_source_is_repaired(lab, repo=repo):
        return f"Lab {lab}: BROKEN"
    applied = applied_sql_state_for_status(lab, repo)
    if isinstance(applied, str):
        return f"Lab {lab}: {LAB_SQL_NOT_CHECKED} ({applied})"
    if applied.state != "applied":
        return f"Lab {lab}: {LAB_SQL_NOT_APPLIED}"
    if not read_completion(lab, repo).proved:
        return f"Lab {lab}: {LAB_SQL_NOT_PROVED}"
    return f"Lab {lab}: SOLVED"


def applied_sql_state_for_status(lab: int, repo: Path) -> LabDatabaseState | str:
    """Aurora's state for a repaired SQL lab, or why it could not be read.

    One short-lived session per lab. `status` must still print every lab when Aurora
    does not answer, so a failure is returned as words, never raised.
    """
    database_url = os.getenv("DATABASE_URL")
    if not database_url:
        return "DATABASE_URL is empty in this terminal"
    import psycopg
    from psycopg.rows import dict_row

    try:
        with psycopg.connect(
            database_url, connect_timeout=20, row_factory=dict_row
        ) as connection:
            return read_applied_sql_state(lab, connection, repo=repo)
    except psycopg.Error as error:
        reason = cause_in_words(error)
        return f"Aurora did not answer{': ' + reason if reason else ''}"


def _lab_3_passed_since(deployed_at: datetime, repo: Path) -> bool:
    """Whether the deployed agent passed with the SQL the participant has saved."""
    from service.lab_validation_receipt import participant_sql_digest

    receipt = repo / ".local" / "lab-3" / "exercise-receipt.json"
    try:
        saved = json.loads(receipt.read_text(encoding="utf-8"))
        graded_at = datetime.fromisoformat(saved["graded_at"])
    except (OSError, ValueError, KeyError, TypeError):
        return False
    if graded_at.tzinfo is None:
        graded_at = graded_at.replace(tzinfo=UTC)
    return (
        saved.get("verdict") == "PASS"
        and graded_at > deployed_at
        and saved.get("search_sql_sha256") == participant_sql_digest(repo)
    )


LAB_3_SOLVED = "Lab 3: SOLVED"
START_RECORD_UNREADABLE = "START RECORD UNREADABLE"


def lab_3_solved(repo: Path = REPO) -> bool:
    """Whether `status` reads Lab 3 SOLVED: the newest deploy since its start passed."""
    return status_line(3, repo=repo) == LAB_3_SOLVED


UNEXPECTED_FILE = "UNEXPECTED FILE"
SHIPPED_FILE_MISSING = "SHIPPED FILE DELETED"
SHIPPED_FILES_CHANGED = "SHIPPED FILES CHANGED"


def _shipped_files_line(repo: Path) -> str:
    """Lab 3's state when a file the deploy check hashes is gone or added, naming it.

    The file comes from the check's own manifest: a listed file that is no longer there,
    or a SQL file under db/sql that Git does not track. Git's status would also name
    harmless files, such as a note saved beside the SQL.
    """
    from service.lab_validation_receipt import _code_files
    from service.retrieval_fingerprint import _category_files

    listed = [
        *(path for group in _category_files(repo).values() for path in group),
        *_code_files(repo),
    ]
    shipped, _ = _git(repo, "ls-files", "-z", "--", "db/sql")
    tracked = {
        name for name in (shipped or b"").decode("utf-8", "replace").split("\0") if name
    }
    absent = [path for path in listed if not path.is_file()]
    absent += [repo / name for name in sorted(tracked) if not (repo / name).is_file()]
    if absent:
        return (
            f"Lab 3: {SHIPPED_FILE_MISSING} ({absent[0].relative_to(repo).as_posix()})"
        )
    if tracked:
        added = sorted(
            path.relative_to(repo).as_posix()
            for path in (repo / "db" / "sql").rglob("*.sql")
            if path.relative_to(repo).as_posix() not in tracked
        )
        if added:
            return f"Lab 3: {UNEXPECTED_FILE} ({added[0]})"
    return f"Lab 3: {SHIPPED_FILES_CHANGED}"


def _lab_3_status(repo: Path) -> str:
    """An agent edit needs a deploy. A SQL edit needs fresh proof of the deployed agent."""
    from service.agent_deploys import lab_3_started_at, load_deploys
    from service.lab_validation_receipt import application_digest
    from service.retrieval_fingerprint import RetrievalFingerprintError

    if not lab_source_is_repaired(3, repo=repo):
        return "Lab 3: BROKEN"
    try:
        started = lab_3_started_at(repo)
        deploys = [d for d in load_deploys(repo) if started and d.deployed_at > started]
    except ValueError as error:
        return f"Lab 3: {error}"
    if not deploys:
        return f"Lab 3: REPAIRED, NOT DEPLOYED. Next: deploy with {DEPLOY_AGENT}."
    latest = deploys[-1]
    try:
        code_matches = latest.application_sha256 == application_digest(repo)
        if code_matches and _lab_3_passed_since(latest.deployed_at, repo):
            return LAB_3_SOLVED
    except (RetrievalFingerprintError, OSError):
        return _shipped_files_line(repo)
    if not code_matches:
        return (
            "Lab 3: REPAIRED, NOT DEPLOYED - your code changed after your deploy at "
            f"{latest.deployed_at.astimezone(UTC):%H:%M} UTC. Next: deploy with "
            f"{DEPLOY_AGENT}."
        )
    return (
        f"Lab 3: DEPLOYED, NOT YET PROVED. Next: check completion with "
        f"{grade_setup_run_command()}; it names any question you still need to ask."
    )


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description=(
            "advance --lab 1 validates Lab 1 and prepares Lab 2, and advance "
            "--lab 2 validates Lab 2 and prepares Lab 3; "
            "start enters a lab once and keeps your edits on a rerun; reset "
            "discards one lab's edits and restores its starting code; apply-solution "
            "overwrites one lab with the reference repair; finish completes a lab "
            "with its reference answer, checks and hand-off; skip-to starts a later "
            "lab after finishing the earlier ones that are not complete. To see where your lab "
            f"files differ from the reference, run {DIFF}."
        )
    )
    parser.add_argument(
        "action",
        choices=(
            "start",
            "advance",
            "reset",
            "apply-solution",
            "finish",
            "skip-to",
            "validate",
            "status",
        ),
    )
    parser.add_argument(
        "--source-only",
        action="store_true",
        help=(
            "reset only the lab's marked source, for provisioning: no apply, "
            "no saved request, no start record"
        ),
    )
    parser.add_argument("--lab", type=int, choices=LABS)
    parser.add_argument("--database-url", default=os.getenv("DATABASE_URL"))
    parser.add_argument(
        "--api-url", default=os.getenv("LAB_API_URL", "http://127.0.0.1:8000")
    )
    return parser


def solution_summary(lab: int, path: Path, *, run_by: str | None = None) -> str:
    """Say what `apply-solution` overwrote and, run by hand, which commands come next."""
    overwrote = f"Lab {lab}: SOLUTION ({path})\n" + fill_words(
        f"This overwrote the marked LAB{lab}_ block in {path} with the reference "
        "answer, so your own edits to that block are gone.",
        LINE_CHARS,
    )
    if run_by:
        return overwrote
    if lab == 3:
        steps, commands = lab3_steps(deploy=True)
        follow_up = f"Next: {steps}\n" + "\n".join(commands)
    else:
        follow_up = f"Next: apply it with {APPLY_SQL}, then prove it with {proof_steps_text(lab)}."
    return f"{overwrote}\n\n{follow_up}"


def lab_ready_step(lab: int) -> None:
    """Print the guide's first step for the prepared lab."""
    if lab == 1:
        next_step(
            f"open {LAB1_SQL} in Code Editor and check which searches channels reads."
        )
        return
    if lab == 3:
        next_step(f"open {LAB3_AGENT} in Code Editor and find create_agent.")
        return
    next_step(
        f"open psql with Alex's saved request for Lab {lab}. From the terminal, run:",
        open_psql_command(lab),
        "or, if psql is already open, load it there:",
        load_context_command(lab),
    )


def handoff_stands(lab: int) -> bool:
    """True while this lab's hand-off holds, so a restart since then does not count.

    The next lab has started, and this lab's receipt still matches its current attempt
    and saved SQL.
    """
    return _handoff_holds(lab) is None


def later_lab_begun(lab: int) -> bool:
    """True once the next lab has a start record, finished, cut short or unreadable."""
    from scripts.lab_entry import StartRecordError, load_record

    try:
        return load_record(lab + 1, REPO) is not None
    except StartRecordError:
        return True


def workshop_next() -> None:
    """Print the next guide step for the participant's current lab state.

    A check rerun on a lab that has handed off uses it, so the cheat sheet's
    checks never send a participant back into a lab they already left.
    """
    _status_next([status_line(lab, repo=REPO) for lab in LABS])


def _entered(lab: int) -> bool:
    """True once a lab's start finished; the previous lab's handoff starts it."""
    from scripts.lab_entry import load_record

    record = load_record(lab, REPO)
    return bool(record and record.get("completed_at"))


def _handoff_holds(lab: int) -> str | None:
    """None while a lab's hand-off still stands, else why it must be finished again.

    A later lab's start record shows only that a hand-off happened once. The lab is
    still complete only while its receipt matches its current attempt and saved SQL, so
    a restart or a different repair after the hand-off is not complete.
    """
    if not _entered(lab + 1):
        return "has not handed off yet"
    from scripts.lab_entry import read_completion

    reading = read_completion(lab, REPO)
    if reading.state in {"valid", "legacy_verified"}:
        return None
    return f"is not complete any more ({reading.detail})"


def _earlier_labs_to_finish(lab: int) -> dict[int, str]:
    """The labs before this one that are not complete, each with why.

    A lab whose receipt is valid keeps the participant's repair: it is never finished again.
    """
    reasons = {number: _handoff_holds(number) for number in range(1, lab)}
    return {number: reason for number, reason in reasons.items() if reason is not None}


def _announce_earlier_labs(earlier: dict[int, str]) -> None:
    """Say which earlier labs this run finishes, once no rule can stop it before it starts."""
    for number, reason in earlier.items():
        print(
            f"Lab {number} {reason}, so this finishes it first with the "
            "reference answer.",
            flush=True,
        )


def _finish_chain_steps(labs: list[int]) -> list[str]:
    """The steps that finish these labs in order, each lab's reference SQL before any proof.

    Lab 1's hand-off refuses while a started Lab 2 still collapses ranks, and Lab 2's
    fault is installed in Aurora once Lab 2 has started. When Lab 2 is finished too,
    its reference answer is installed right after Lab 1's, so the first apply runs both
    repairs and Lab 1's proof sees a working ranking.
    """
    steps = [step for number in labs for step in finish_steps(number)]
    if labs[:2] == [1, 2] and _entered(2):
        solve_2 = apply_solution_command(2)
        steps.remove(solve_2)
        steps.insert(steps.index(apply_solution_command(1)) + 1, solve_2)
    return steps


def _lab_2_blocks_skipping_lab_1(lab: int, earlier: list[int]) -> None:
    """Stop `skip-to --lab 2` when finishing Lab 1 would fail on Lab 2's unrepaired ranking.

    Lab 1's hand-off needs Lab 2's repair, and `skip-to` keeps the edits in the lab it
    stops at, so it cannot install the reference answer there.
    """
    if (
        lab != 2
        or earlier != [1]
        or not _entered(2)
        or source_problem(2, repo=REPO) is None
    ):
        return
    raise SystemExit(
        separate_next(
            "Skip rule: Lab 1 must be finished first, but Lab 2 is started and not repaired, "
            "and Lab 1's hand-off refuses while Lab 2's ranking fault can hide it. "
            "skip-to keeps your edits in Lab 2, so it stops here. "
            f"Next: repair Lab 2 in the guide, then run {skip_to_command(2)} again; or "
            f"run {finish_command(2)} to finish both labs with the reference answer, "
            "which replaces your Lab 2 edits.",
            stream=sys.stderr,
        )
    )


def _outside_edits_stop(labs: list[int], *, label: str, resume: str) -> None:
    """Stop before any step when a SQL lab the chain answers changed outside its block.

    The file is judged as the reference answer will leave it: that step rewrites the
    block and the marker lines (so a glued marker passes) and rebuilds a file whose
    markers are broken. An edit it keeps would make the chain's first apply refuse the
    file part-way through. Only a reset puts the whole starting file back, and it
    discards that lab's edits, so the participant runs it, not the chain.
    """
    for number in labs:
        if number not in (1, 2):
            continue
        try:
            current = (REPO / LABS[number][0]).read_text(encoding="utf-8")
            reference = shipped_text(solution_path(Path(LABS[number][0])), REPO)
            answered = _lab_source_as(number, current, solved=True, whole_file=False)
            changes = _outside_changes_between(
                number, answered, reference, numbered_as=current
            )
        except (OSError, ValueError, StopIteration):
            continue
        if not changes:
            continue
        problem = _outside_change_problem(number, changes)
        raise SystemExit(
            separate_next(
                f"{problem.finding}\n{label} rule: the reference answer replaces only "
                f"Lab {number}'s marked block, so the rest of the file must be as it "
                f"shipped. Next: run {reset_command(number)} to put back Lab {number}'s "
                f"starting file (your Lab {number} edits go), then run {resume} again.",
                stream=sys.stderr,
            )
        )


def _run_steps(steps: list[str], *, label: str, resume: str) -> int:
    """Run participant commands in order, each with its usual time; stop at the first failure."""
    progress = Progress(label, name="step", commands=True)
    progress.plan([USUAL_SECONDS[step] for step in steps])
    for step in steps:
        # Each command prints its own output, so a step prints lines instead of a redrawn bar.
        progress.begin(step, typical=USUAL_SECONDS[step], done="done", animate=False)
        command = [sys.executable, *shlex.split(step.removeprefix("uv run python "))]
        result = subprocess.run(
            command, cwd=REPO, check=False, env={**os.environ, RUN_BY: label}
        )
        if result.returncode != 0:
            progress.fail()
            print(f"\n{label} stopped at: {step}")
            next_step(
                "fix what it names above, then run the same command again; the steps "
                "before it are safe to repeat:",
                resume,
            )
            return result.returncode
    progress.finish()
    return 0


def finish_lab(lab: int) -> int:
    """Finish a lab with its reference answer, its checks and its hand-off.

    Any earlier lab that is not complete is finished first, so a participant can
    finish from wherever they are. An earlier lab whose receipt is still valid for its
    attempt and saved SQL keeps the participant's repair.
    """
    earlier = _earlier_labs_to_finish(lab)
    labs = [*earlier, lab]
    _outside_edits_stop(labs, label="Finish", resume=finish_command(lab))
    _announce_earlier_labs(earlier)
    steps = _finish_chain_steps(labs)
    code = _run_steps(steps, label=f"Finish Lab {lab}", resume=finish_command(lab))
    if code:
        return code
    if lab == 3:
        print("\nLab 3: the reference Retrieval agent is deployed.")
        next_step(
            ASK_SETUP_IN_MOSAIC,
            "Follow the guide to check the sources and ask the 100W question in a new conversation.",
            "Then check both answers:",
            grade_setup_run_command(),
        )
    else:
        print(f"\nLab {lab}: finished with the reference answer.")
        if lab == 1 and _handoff_holds(2) is None:
            # Lab 1 was finished again behind a Lab 2 that is complete: status names the lab after.
            workshop_next()
        else:
            lab_ready_step(lab + 1)
    return 0


def skip_to_lab(lab: int) -> int:
    """Start at a later lab, finishing the earlier ones with their reference answers.

    The last hand-off starts the chosen lab; when nothing earlier needs finishing,
    its own start runs, which keeps any edits already made there. An earlier lab is
    finished when it never handed off or its receipt no longer matches its attempt and
    saved SQL; a valid one keeps the participant's repair. Lab 1 cannot be finished
    under a started, unrepaired Lab 2 without replacing Lab 2's edits, so that stops.
    """
    reasons = _earlier_labs_to_finish(lab)
    earlier = list(reasons)
    _lab_2_blocks_skipping_lab_1(lab, earlier)
    _outside_edits_stop(earlier, label="Skip", resume=skip_to_command(lab))
    _announce_earlier_labs(reasons)
    steps = _finish_chain_steps(earlier) if earlier else []
    code = _run_steps(
        steps or [start_command(lab)],
        label=f"Skip to Lab {lab}",
        resume=skip_to_command(lab),
    )
    if code:
        return code
    print(f"\nLab {lab}: ready. Continue with Lab {lab} in the guide.")
    lab_ready_step(lab)
    return 0


def _named_path(line: str) -> str:
    """The path in the parentheses of a status line."""
    return line.partition("(")[2].partition(")")[0]


def _lab_1_waits_for_lab_2(repo: Path) -> bool:
    """Whether Lab 2's fault stops Lab 1's hand-off from proving it right now."""
    import psycopg

    from scripts.lab_entry import lab_1_waits_for_lab_2

    try:
        return lab_1_waits_for_lab_2(os.getenv("DATABASE_URL"), repo)
    except psycopg.Error:
        return False


def _lab_1_handoff_restores_proof(repo: Path) -> bool:
    """Whether Lab 1's saved handoff, not a new request, can prove it right now."""
    import psycopg

    from scripts.lab_entry import lab_1_handoff_restores_proof

    try:
        return lab_1_handoff_restores_proof(os.getenv("DATABASE_URL"), repo)
    except psycopg.Error:
        return False


def _status_next(lines: list[str], repo: Path = REPO) -> None:
    """Print the step after a status report: the first lab that is not solved yet."""
    for lab, line in zip(LABS, lines, strict=True):
        if "SOLVED" in line:
            continue
        if "FILE MISSING" in line:
            next_step("put back its starting code:", reset_command(lab))
        elif START_RECORD_UNREADABLE in line:
            steps, commands = start_record_recovery(lab)
            next_step(steps, *commands)
        elif "START INTERRUPTED" in line or (lab == 1 and "NOT STARTED" in line):
            next_step("finish the start; your edits are kept:", start_command(lab))
        elif "NOT STARTED" in line:
            handoff = ADVANCE_TO_LAB_2 if lab == 2 else ADVANCE_TO_LAB_3
            next_step(f"Lab {lab - 1}'s hand-off prepares Lab {lab}:", handoff)
        elif lab == 3 and UNEXPECTED_FILE in line:
            path = _named_path(line)
            next_step(
                "remove the file you added, then check again:", f"rm {path}", STATUS
            )
        elif lab == 3 and SHIPPED_FILE_MISSING in line:
            path = _named_path(line)
            next_step(
                "put the file back from Git, then check again:",
                f"git restore {path}",
                STATUS,
            )
        elif lab == 3 and SHIPPED_FILES_CHANGED in line:
            next_step(
                "see which file you added or deleted, remove or restore it, then check "
                "again:",
                "git status --short",
                STATUS,
            )
        elif lab == 3 and "NOT DEPLOYED" in line:
            next_step("deploy your Retrieval agent:", DEPLOY_AGENT)
        elif lab == 3 and "Deploy record rule" in line:
            next_step(
                "deploy your Retrieval agent, which writes the record again:",
                DEPLOY_AGENT,
            )
        elif lab == 3 and "NOT YET PROVED" in line:
            # The check reads the saved runs and names any still missing; status
            # cannot tell which, and asking a saved one again costs a minute.
            next_step(CHECK_NAMES_WHAT_IS_MISSING, grade_setup_run_command())
        elif lab == 3:
            next_step(
                "open labs/lab3_reason/agent.py in Code Editor and complete create_agent, "
                "then deploy it:",
                DEPLOY_AGENT,
            )
        elif LAB_SQL_NOT_CHECKED in line:
            next_step(
                "open a new terminal from the Terminal menu, which loads the workshop "
                "settings, then check again:",
                STATUS,
            )
        elif (
            lab in (1, 2)
            and (LAB_SQL_NOT_PROVED in line or LAB_SQL_NOT_APPLIED in line)
            and outside_block_problem(lab, repo=repo)
        ):
            problem = outside_block_problem(lab, repo=repo)
            next_step(
                f"{problem.finding} Restore them, save the file, then apply it:",
                APPLY_SQL,
            )
        elif LAB_SQL_NOT_APPLIED in line:
            next_step(
                "your saved repair is not in Aurora yet. Apply it (in psql, type \\! "
                "before the command):",
                APPLY_SQL,
            )
        elif LAB_SQL_NOT_PROVED in line and lab == 1 and _lab_1_waits_for_lab_2(repo):
            next_step(
                "Lab 2's ranking fault can hide a correct Lab 1 repair, so Lab 1 cannot "
                "be proved until Lab 2 is repaired and applied. Continue in the Lab 2 "
                "guide; once Lab 2 is repaired and applied, hand off Lab 1, which proves "
                "it:",
                ADVANCE_TO_LAB_2,
            )
        elif (
            LAB_SQL_NOT_PROVED in line
            and lab == 1
            and _lab_1_handoff_restores_proof(repo)
        ):
            next_step(
                "Lab 1's saved hand-off still matches your repair, but its completion "
                "record is missing or damaged. Hand off Lab 1 again, which restores the "
                "record from that saved evidence without a new search:",
                ADVANCE_TO_LAB_2,
            )
        elif LAB_SQL_NOT_PROVED in line and lab == 1:
            next_step(
                "Aurora runs your repair. Leave psql with \\q if it is open, repeat "
                "Alex's request, then hand off Lab 1, which proves it:",
                repeat_request_command(lab),
                ADVANCE_TO_LAB_2,
            )
        elif LAB_SQL_NOT_PROVED in line:
            next_step(
                "Aurora runs your repair. Leave psql with \\q if it is open, repeat "
                "Alex's request and grade it; once the grade passes, hand off Lab 2, "
                "which proves it:",
                repeat_request_command(lab),
                grade_exercise_command(lab),
                ADVANCE_TO_LAB_3,
            )
        elif not _entered(lab):
            # Lab 1's fault ships installed, so it reads BROKEN before its start has run.
            next_step(
                f"save Alex's request for Lab {lab}, which the lab starts from:",
                start_command(lab),
            )
        else:
            lab_ready_step(lab)
        return
    next_step("the guide's Wrap-up. All three labs are solved.")


def _entered_step(action: str, lab: int) -> None:
    """Print the step after a start, hand-off or reset: the first step of the lab now ready.

    A lab restarted and handed off again can stand before one that is already solved, so
    the hand-off then names the step `status` names, not that lab's first one.
    """
    if action == "advance" and "SOLVED" in status_line(lab + 1, repo=REPO):
        workshop_next()
        return
    lab_ready_step(lab + 1 if action == "advance" else lab)


@tidy
def main() -> int:
    args = _parser().parse_args()
    if args.action != "status" and args.lab is None:
        valid = ", ".join(str(lab) for lab in sorted(LABS))
        raise SystemExit(
            separate_next(
                f"Lab rule: {args.action} needs --lab, with one of {valid}. "
                f"Next: run uv run python scripts/lab_state.py {args.action} --lab N, "
                f"for example uv run python scripts/lab_state.py {args.action} --lab 1.",
                stream=sys.stderr,
            )
        )
    rerun = f"uv run python scripts/lab_state.py {args.action} --lab {args.lab}"
    with next_on_failure(None if args.action == "status" else rerun):
        return _run_action(args)


def _run_action(args: argparse.Namespace) -> int:
    """Run one parsed action and print its output; the caller names its failures' next step."""
    if args.action == "status":
        lines = [status_line(lab) for lab in LABS]
        for line in lines:
            # The step after the report prints once, last; a line keeps only its state.
            state, _, _ = line.partition(". Next: ")
            print(verdict(state, words=STATE_COLORS))
        _status_next(lines)
        return 0
    if args.action in {"finish", "skip-to"}:
        from scripts.lab_entry import StartRecordError

        try:
            return (finish_lab if args.action == "finish" else skip_to_lab)(args.lab)
        except StartRecordError as error:
            raise SystemExit(str(error)) from error
    if args.action == "reset" and args.source_only:
        # Provisioning installs Lab 1's fault before the API exists, then
        # applies it itself. Only the named lab's file changes.
        assert_workshop_database(args.database_url)
        path = set_lab_state(args.lab, solved=False, whole_file=True)
        print(f"Lab {args.lab}: RESET ({path.relative_to(REPO)})")
        return 0
    if args.action in {"start", "advance", "reset"}:
        import psycopg

        from scripts.lab_entry import LabEntryError, advance, restart, start
        from scripts.prove_lab import LabValidationError

        action = {"start": start, "advance": advance, "reset": restart}[args.action]
        try:
            action(args.lab, api_url=args.api_url, dsn=args.database_url)
        except (LabEntryError, LabValidationError) as error:
            raise SystemExit(str(error)) from error
        except ValueError as error:
            # A dataset mismatch is refused before Aurora's functions change.
            raise SystemExit(
                f"{error}\nNothing was applied: Aurora still runs its previous functions."
            ) from error
        except psycopg.Error as error:
            raise database_fault_exit(error, f"{args.action} Lab {args.lab}") from error
        _entered_step(args.action, args.lab)
        return 0
    if args.action == "apply-solution":
        path = set_lab_state(args.lab, solved=True)
        print(
            solution_summary(
                args.lab, path.relative_to(REPO), run_by=os.environ.get(RUN_BY)
            )
        )
        return 0
    return _validate_command(args.lab, args.database_url)


def _validate_command(lab: int, database_url: str | None, *, repo: Path = REPO) -> int:
    """Check one lab's saved source and, for a SQL lab, the block Aurora runs."""
    if missing := missing_file_problem(lab, repo):
        raise SystemExit(separate_next(missing.line, stream=sys.stderr))
    if lab == 3:
        if not lab_source_is_repaired(3):
            from service.agent_setup import AGENT_STARTER_MESSAGE

            raise SystemExit(AGENT_STARTER_MESSAGE)
        print(
            "Lab 3: source assembled. This checks the file's shape, not your Retrieval agent."
        )
        from service.agent_deploys import deploy_due, lab_3_started_at

        # Only a deploy since Lab 3 started that carries this code lets the runs count;
        # an unreadable start record is status's to report, here it means deploy first.
        try:
            deployed = lab_3_started_at() is not None and not deploy_due()
        except ValueError:
            deployed = False
        if deployed:
            next_step(CHECK_NAMES_WHAT_IS_MISSING, grade_setup_run_command())
        else:
            steps, commands = lab3_steps(deploy=True)
            next_step(steps, *commands)
        return 0
    problem = source_problem(lab)
    if problem is None and not database_url:
        problem = LabProblem(
            "DATABASE_URL is empty in this terminal, so the check cannot read Aurora.",
            "open a new terminal from the Terminal menu; it loads the workshop settings",
        )
    if problem is None:
        problem = _applied_problem_in(lab, database_url)
    if problem is not None:
        raise SystemExit(
            explain_problems(
                f"Lab {lab}: FAIL", [problem], validate_applied_command(lab)
            )
        )
    print(verdict(f"Lab {lab}: PASS. {LABS[lab][0]} is repaired and Aurora runs it."))
    if later_lab_begun(lab):
        workshop_next()
        return 0
    check = ADVANCE_TO_LAB_2 if lab == 1 else grade_exercise_command(lab)
    next_step(
        "leave psql with \\q if it is open, repeat Alex's request, then check it:",
        repeat_request_command(lab),
        check,
    )
    return 0


def _applied_problem_in(lab: int, database_url: str) -> LabProblem | None:
    """Open one short-lived session and say whether Aurora runs the saved repair."""
    import psycopg
    from psycopg.rows import dict_row

    try:
        with psycopg.connect(
            database_url, connect_timeout=20, row_factory=dict_row
        ) as connection:
            return applied_problem(lab, read_applied_sql_state(lab, connection))
    except psycopg.Error as error:
        raise database_fault_exit(error, f"check Lab {lab} in Aurora") from error


#: SQLSTATE classes that describe the connection, the server's resources or its
#: operator, never the participant's SQL: 08 connection, 53 resources, 57 operator.
_ENVIRONMENT_SQLSTATE_CLASSES = frozenset({"08", "53", "57"})
_INSUFFICIENT_PRIVILEGE = "42501"

FACILITATOR_ADVICE = (
    "This is an environment problem, not a mistake in your SQL, so do not edit the "
    "LAB blocks. Fix: copy this message and the command you ran, and give them to "
    "your facilitator."
)


def is_environment_fault(error) -> bool:
    """True when Aurora, the network or the database role failed, not the SQL.

    A missing SQLSTATE means the failure happened before the server answered.
    """
    sqlstate = error.sqlstate or error.diag.sqlstate
    return (
        sqlstate is None
        or sqlstate[:2] in _ENVIRONMENT_SQLSTATE_CLASSES
        or sqlstate == _INSUFFICIENT_PRIVILEGE
    )


def database_fault_exit(error, doing: str) -> SystemExit:
    """A clean exit for a database failure, without a traceback or the DSN.

    Only a fault of the connection, the server or the role is the environment's;
    any other rejection names Aurora's own reason, because edits outside a marked
    block, applied, are the one participant-made cause.
    """
    sqlstate = error.sqlstate or error.diag.sqlstate or "none"
    reason = (error.diag.message_primary or "").strip()
    if is_environment_fault(error):
        shown = reason or cause_in_words(error) or "Aurora could not be reached"
        return SystemExit(
            f"Could not {doing}: {shown} (SQLSTATE {sqlstate}).\n{FACILITATOR_ADVICE}"
        )
    reason = reason or cause_in_words(error)
    return SystemExit(
        f"Could not {doing}: Aurora rejected it with SQLSTATE {sqlstate}: {reason}\n"
        "Next: if you changed lines outside the marked LAB blocks, undo those changes "
        f"({DIFF} shows them), run {APPLY_SQL}, then run the same command again. "
        "Otherwise copy this message and the command you ran to your facilitator."
    )


def assert_workshop_database(database_url: str | None) -> None:
    """Exit unless `database_url` is the named workshop database with the Mosaic catalog.

    Reads only (one identity query); guards the destructive exercise reset.
    """
    import psycopg
    from psycopg.rows import dict_row

    expected = os.getenv("MOSAIC_WORKSHOP_DATABASE", "mosaic_catalog")
    if not database_url:
        raise SystemExit(
            "Workshop database rule: DATABASE_URL is missing; fix: open a new terminal "
            "from the Terminal menu; it loads the workshop settings."
        )
    try:
        with psycopg.connect(
            database_url, connect_timeout=15, row_factory=dict_row
        ) as connection:
            identity = connection.execute(
                "SELECT current_database() AS name, aurora_version() AS aurora, "
                f"to_regclass('{search_schema()}.product_listing_view')::text AS catalog"
            ).fetchone()
    except psycopg.Error as error:
        raise database_fault_exit(error, "check the workshop database") from error
    if (
        identity["name"] != expected
        or not identity["catalog"]
        or not identity["aurora"]
    ):
        raise SystemExit(
            f"Workshop database rule: found database {identity['name']!r}; expected "
            f"Aurora workshop database {expected!r} with the Mosaic catalog. "
            "Fix: select the workshop DATABASE_URL; for a custom workshop name, "
            "set MOSAIC_WORKSHOP_DATABASE to its provisioned DBName."
        )


if __name__ == "__main__":
    raise SystemExit(main())
