"""The Retrieve view's Before and After: the two searches of one lab attempt, never a rerun."""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any
from uuid import uuid4

import psycopg
import pytest

from service import lab_checks
from service.lab_searches import search_pair
from service.participant_commands import STATUS, repeat_request_command, start_command

MISSION = lab_checks.load_mission("retrieve")
STARTED = datetime(2026, 12, 12, 10, 5, tzinfo=UTC)
BEFORE_ID = str(uuid4())
AFTER_ID = str(uuid4())


def _row(event_id: str, at: datetime, **changes: Any) -> dict[str, Any]:
    row = {
        "search_event_id": event_id,
        "occurred_at": at,
        "query_text": MISSION["query"],
        "filters": MISSION["filters"],
        "dataset_manifest_sha256": "catalog-1",
        "retrieval_profile": {"fusion_k": 60},
        "embedding_model_id": "embed-1",
        "rerank_model_id": "rerank-1",
        "retrieval_strategy": "hybrid",
        "search_sql_sha256": "sql-before" if event_id == BEFORE_ID else "sql-after",
        "has_results": True,
    }
    row.update(changes)
    return row


class _Searches:
    """Answers the one read the pair issues: the saved searches' identity rows."""

    def __init__(
        self, rows: list[dict[str, Any]], error: Exception | None = None
    ) -> None:
        self.rows = {str(row["search_event_id"]): row for row in rows}
        self.error = error
        self.statements: list[str] = []
        self._result: list[dict[str, Any]] = []

    def execute(self, sql: str, params: tuple = ()) -> _Searches:
        self.statements.append(sql)
        if self.error:
            raise self.error
        assert "mosaic.search_event" in sql
        assert "query_embedding" not in sql
        self._result = [self.rows[i] for i in params[0] if i in self.rows]
        return self

    def fetchall(self) -> list[dict[str, Any]]:
        return self._result


def _started(
    repo: Path, *, before_id: str | None = BEFORE_ID, at: datetime = STARTED
) -> None:
    evidence: dict[str, Any] = {"state": "done"}
    if before_id:
        evidence["search_event_id"] = before_id
    else:
        evidence["note"] = "repair already applied; no failing run saved"
    record = {
        "version": 1,
        "lab": 1,
        "steps": {"evidence": evidence},
        "completed_at": at.isoformat(),
    }
    path = repo / ".local/lab-1/start.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(record))


def _repeated(repo: Path, event_id: str = AFTER_ID) -> None:
    path = repo / ".local/lab-1/after-state.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"event": {"run": {"search_event_id": event_id}}}))


def test_names_both_searches_of_this_attempt_when_they_ran_the_same_request(tmp_path):
    _started(tmp_path)
    _repeated(tmp_path)
    rows = [
        _row(BEFORE_ID, STARTED - timedelta(seconds=5)),
        _row(AFTER_ID, STARTED + timedelta(minutes=3)),
    ]

    pair = search_pair(1, _Searches(rows), tmp_path)

    assert pair.comparable is True
    assert str(pair.before.search_event_id) == BEFORE_ID
    assert str(pair.after.search_event_id) == AFTER_ID
    # A repair legitimately changes the SQL between the two; each side names its own.
    assert (pair.before.search_sql_sha256, pair.after.search_sql_sha256) == (
        "sql-before",
        "sql-after",
    )
    assert pair.next_step is None


def test_says_how_to_get_the_after_when_only_the_failing_request_is_saved(tmp_path):
    _started(tmp_path)
    connection = _Searches([_row(BEFORE_ID, STARTED)])

    pair = search_pair(1, connection, tmp_path)

    assert pair.comparable is False
    assert str(pair.before.search_event_id) == BEFORE_ID
    assert pair.after is None
    assert pair.next_step == repeat_request_command(1)
    assert "Repeat" in pair.detail


@pytest.mark.parametrize(
    ("after_at", "why"),
    [
        (STARTED - timedelta(minutes=30), "before this lab's latest start"),
        (STARTED - timedelta(seconds=2), "before this lab's latest start"),
        (STARTED, "before this lab's latest start"),
    ],
)
@pytest.mark.parametrize("saved_before", [True, False])
def test_drops_a_repeat_from_an_earlier_attempt(tmp_path, after_at, why, saved_before):
    _started(tmp_path, before_id=BEFORE_ID if saved_before else None)
    _repeated(tmp_path)
    rows = [_row(BEFORE_ID, STARTED - timedelta(seconds=5)), _row(AFTER_ID, after_at)]

    pair = search_pair(1, _Searches(rows), tmp_path)

    assert pair.after is None
    assert pair.comparable is False
    assert why in pair.detail
    assert pair.next_step == repeat_request_command(1)


@pytest.mark.parametrize(
    ("field", "value", "label"),
    [
        ("query_text", "a different question", "request text"),
        ("filters", {"category_key": "chairs"}, "filters"),
        ("dataset_manifest_sha256", "catalog-2", "catalog"),
        ("embedding_model_id", "embed-2", "embedding model"),
        ("rerank_model_id", "rerank-2", "reranking model"),
        ("retrieval_profile", {"fusion_k": 10}, "retrieval settings"),
    ],
)
def test_refuses_to_pair_a_repeat_that_asked_something_else(
    tmp_path, field, value, label
):
    _started(tmp_path)
    _repeated(tmp_path)
    rows = [
        _row(BEFORE_ID, STARTED),
        _row(AFTER_ID, STARTED + timedelta(minutes=1), **{field: value}),
    ]

    pair = search_pair(1, _Searches(rows), tmp_path)

    assert pair.after is None
    assert pair.comparable is False
    assert label in pair.detail
    assert str(pair.before.search_event_id) == BEFORE_ID


def test_shows_the_search_as_it_is_now_when_the_start_found_the_repair_working(
    tmp_path,
):
    _started(tmp_path, before_id=None)
    _repeated(tmp_path)
    rows = [_row(AFTER_ID, STARTED + timedelta(minutes=1))]

    pair = search_pair(1, _Searches(rows), tmp_path)

    assert pair.before is None
    assert str(pair.after.search_event_id) == AFTER_ID
    assert pair.comparable is False
    assert "no failing request was saved" in pair.detail


@pytest.mark.parametrize("missing", ["row", "results"])
def test_calls_a_failing_request_unavailable_when_aurora_lacks_its_record(
    tmp_path, missing
):
    _started(tmp_path)
    _repeated(tmp_path)
    after = _row(AFTER_ID, STARTED + timedelta(minutes=1))
    rows = (
        [after]
        if missing == "row"
        else [_row(BEFORE_ID, STARTED, has_results=False), after]
    )

    pair = search_pair(1, _Searches(rows), tmp_path)

    assert pair.before is None
    assert pair.comparable is False
    assert "not in Aurora" in pair.detail
    # The repeat stays visible: it is this attempt's and asked the lab's request.
    assert str(pair.after.search_event_id) == AFTER_ID


def test_never_pairs_a_search_that_was_not_the_labs_request(tmp_path):
    _started(tmp_path)
    _repeated(tmp_path)
    rows = [
        _row(BEFORE_ID, STARTED, query_text="something else"),
        _row(AFTER_ID, STARTED + timedelta(minutes=1), query_text="something else"),
    ]

    pair = search_pair(1, _Searches(rows), tmp_path)

    assert pair.before is None and pair.after is None


def test_names_the_start_command_before_the_lab_starts(tmp_path):
    connection = _Searches([])

    pair = search_pair(1, connection, tmp_path)

    assert (pair.before, pair.after, pair.comparable) == (None, None, False)
    assert pair.next_step == start_command(1)
    assert connection.statements == []


def test_names_the_status_command_when_the_start_record_is_cut_off(tmp_path):
    path = tmp_path / ".local/lab-1/start.json"
    path.parent.mkdir(parents=True)
    path.write_text("{")

    pair = search_pair(1, _Searches([]), tmp_path)

    assert pair.before is None and pair.after is None
    assert pair.next_step == STATUS
    assert ".local/lab-1/start.json" in pair.detail


@pytest.mark.parametrize(
    "content", ["{", "[]", '{"event": {"run": {"search_event_id": "x"}}}']
)
def test_treats_an_unreadable_repeat_as_missing(tmp_path, content):
    _started(tmp_path)
    path = tmp_path / ".local/lab-1/after-state.json"
    path.write_text(content)

    pair = search_pair(1, _Searches([_row(BEFORE_ID, STARTED)]), tmp_path)

    assert pair.after is None
    assert str(pair.before.search_event_id) == BEFORE_ID
    assert pair.next_step == repeat_request_command(1)


def test_lets_an_unreachable_cluster_fail_the_route(tmp_path):
    _started(tmp_path)
    connection = _Searches([], error=psycopg.OperationalError("no route"))

    with pytest.raises(psycopg.OperationalError):
        search_pair(1, connection, tmp_path)


def test_the_route_returns_identities_only(tmp_path):
    from service.models import LabSavedSearch, LabSearchPair

    assert set(LabSavedSearch.model_fields) == {
        "search_event_id",
        "occurred_at",
        "search_sql_sha256",
    }
    assert set(LabSearchPair.model_fields) == {
        "lab_id",
        "before",
        "after",
        "comparable",
        "detail",
        "next_step",
    }


@pytest.mark.parametrize("lab_id", [1, 2])
def test_the_route_answers_for_each_sql_lab(monkeypatch, lab_id):
    from fastapi.testclient import TestClient

    from service import main
    from service.models import LabSearchPair

    asked = []
    monkeypatch.setattr(
        main,
        "lab_search_pair",
        lambda lab: (
            asked.append(lab) or LabSearchPair(lab_id=lab, detail="Not started.")
        ),
    )

    response = TestClient(main.app).get(f"/api/labs/{lab_id}/searches")

    assert response.status_code == 200
    assert response.json()["lab_id"] == lab_id
    assert asked == [lab_id]


@pytest.mark.parametrize("lab_id", ["0", "3", "one"])
def test_the_route_refuses_a_lab_without_saved_searches(lab_id):
    from fastapi.testclient import TestClient

    from service import main

    assert TestClient(main.app).get(f"/api/labs/{lab_id}/searches").status_code == 422


def test_the_route_answers_503_when_aurora_is_unreachable(monkeypatch):
    from fastapi.testclient import TestClient

    from service import main

    def unreachable(lab):
        raise psycopg.OperationalError("no route")

    monkeypatch.setattr(main, "lab_search_pair", unreachable)

    response = TestClient(main.app).get("/api/labs/1/searches")

    assert response.status_code == 503
    assert "no route" not in response.text
