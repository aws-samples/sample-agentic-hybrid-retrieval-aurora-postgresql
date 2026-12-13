"""After a restart that follows a hand-off, each `Next:` line follows the lab being redone.

A restart leaves the later lab's start record behind. Lab 1's apply and Lab 2's grade must
still point at the lab the participant restarted, not at the lab that record names. The
start records and receipts are written as the commands write them, on a copy of the lab
files; only Aurora is left out.
"""

from __future__ import annotations

import pytest

from scripts import apply_search_functions, lab_exercise
from service.participant_commands import grade_exercise_command, repeat_request_command
from tests.test_finish_restarted_lab import (  # noqa: F401
    _handed_off,
    _restart,
    _start,
    repo,
)


def assert_ends_with_next(output: str, *snippets: str) -> str:
    """The step printed alone: its last paragraph is a `Next:` naming every snippet."""
    last = output.strip().split("\n\n")[-1]
    assert last.startswith("Next: "), f"last paragraph is not a Next: {last!r}"
    for snippet in snippets:
        assert snippet in last, f"{snippet!r} not in {last!r}"
    return last


@pytest.fixture
def applied(repo, monkeypatch):  # noqa: F811
    monkeypatch.setattr(apply_search_functions, "ROOT", repo)
    return repo


def test_apply_after_lab_1_restarts_under_lab_2_repeats_lab_1s_search(applied, capsys):
    _handed_off(applied, 1)
    _restart(applied, 1)

    apply_search_functions._applied_next()

    last = assert_ends_with_next(capsys.readouterr().out, repeat_request_command(1))
    assert grade_exercise_command(2) not in last


def test_apply_after_the_lab_1_hand_off_repeats_lab_2s_search(applied, capsys):
    _handed_off(applied, 1)

    apply_search_functions._applied_next()

    assert_ends_with_next(
        capsys.readouterr().out, repeat_request_command(2), grade_exercise_command(2)
    )


def test_apply_with_lab_2_started_directly_repeats_lab_2s_search(applied, capsys):
    _start(applied, 2)

    apply_search_functions._applied_next()

    assert_ends_with_next(capsys.readouterr().out, repeat_request_command(2))


def test_a_lab_2_grade_after_lab_2_restarts_under_lab_3_sends_it_to_shop(repo, capsys):  # noqa: F811
    _handed_off(repo, 1)
    _handed_off(repo, 2)
    _restart(repo, 2)

    lab_exercise._grade_next(2, True)

    last = assert_ends_with_next(capsys.readouterr().out, "Shop")
    assert "already handed off" not in last
    assert grade_exercise_command(3) not in last


def test_a_lab_2_grade_after_its_hand_off_still_rechecks_lab_3(repo, capsys):  # noqa: F811
    _handed_off(repo, 1)
    _handed_off(repo, 2)

    lab_exercise._grade_next(2, True)

    assert_ends_with_next(capsys.readouterr().out, grade_exercise_command(3))
