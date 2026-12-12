"""The two saved searches of one lab attempt that the Retrieve view compares.

Read-only. It names the failing search the lab's start saved and the participant's
latest repeat of it, checks in Aurora that both asked the lab's request with the same
catalog, settings and models, and says in plain words why a side is missing. It never
runs a search to fill a side: the browser reads each search by its ID through the event
route, which is the same record the terminal's commands read.
"""

from __future__ import annotations

import json
from datetime import datetime
from pathlib import Path
from typing import Any
from uuid import UUID

from scripts.investigate_lab import RUN_FIELDS
from scripts.lab_entry import StartRecordError, load_record
from scripts.lab_state import REPO as LAB_SOURCE_ROOT
from service import lab_checks
from service.db import connect
from service.models import LabSavedSearch, LabSearchPair
from service.participant_commands import STATUS, repeat_request_command, start_command

#: The labs whose start saves a failing search and whose repeat saves another.
PAIRED_LABS = (1, 2)
_MISSIONS = {1: "retrieve", 2: "rank"}

# Only identity columns: the event route already serves the full record, vector included.
_SEARCHES_SQL = """
    SELECT event.search_event_id, event.occurred_at, event.query_text, event.filters,
           event.dataset_manifest_sha256, event.retrieval_profile,
           event.embedding_model_id, event.rerank_model_id, event.retrieval_strategy,
           event.diagnostics ->> 'search_sql_sha256' AS search_sql_sha256,
           EXISTS (
               SELECT 1 FROM mosaic.search_result_event AS receipt
               WHERE receipt.search_event_id = event.search_event_id
           ) AS has_results
    FROM mosaic.search_event AS event
    WHERE event.search_event_id = ANY(%s::uuid[])
"""


def _event_id(value: Any) -> str | None:
    try:
        return str(UUID(str(value))) if value else None
    except ValueError:
        return None


def _saved_after_id(lab_id: int, root: Path) -> str | None:
    """The search the latest repeat saved, or None when none is saved or it cannot be read."""
    path = root / ".local" / f"lab-{lab_id}" / "after-state.json"
    try:
        saved = json.loads(path.read_text(encoding="utf-8"))
        return _event_id(saved["event"]["run"]["search_event_id"])
    except (OSError, ValueError, KeyError, TypeError):
        return None


def _rows(connection: Any, event_ids: list[str]) -> dict[str, dict[str, Any]]:
    if not event_ids:
        return {}
    rows = connection.execute(_SEARCHES_SQL, (event_ids,)).fetchall()
    return {str(row["search_event_id"]): row for row in rows if row["has_results"]}


def _asks_mission(row: dict[str, Any] | None, mission: dict[str, Any]) -> bool:
    return bool(row) and (
        row["query_text"] == mission["query"] and row["filters"] == mission["filters"]
    )


def _saved(row: dict[str, Any]) -> LabSavedSearch:
    return LabSavedSearch(
        search_event_id=row["search_event_id"],
        occurred_at=row["occurred_at"],
        search_sql_sha256=row["search_sql_sha256"],
    )


def _differences(before: dict[str, Any], after: dict[str, Any]) -> list[str]:
    return [
        label for key, label in RUN_FIELDS.items() if before.get(key) != after.get(key)
    ]


def _pair(
    lab_id: int,
    started_at: datetime,
    before: dict[str, Any] | None,
    after: dict[str, Any] | None,
    had_before: bool,
) -> LabSearchPair:
    """Decide what each side shows once both rows are read."""
    repeat = repeat_request_command(lab_id)
    # The start saves the Before before it records its time, so this also keeps a
    # repeat from preceding the Before.
    if after and after["occurred_at"] <= started_at:
        stale = "Your last repeat of the request ran before this lab's latest start"
        return _one_side(
            lab_id, before, None, f"{stale}. Repeat it to compare.", repeat
        )
    if before and after and (changed := _differences(before, after)):
        detail = (
            f"Your last repeat used a different {' and '.join(changed)} from the saved "
            "failing request, so the two cannot be compared."
        )
        return _one_side(lab_id, before, None, detail, repeat)
    if before and after:
        return LabSearchPair(
            lab_id=lab_id,
            before=_saved(before),
            after=_saved(after),
            comparable=True,
            detail=(
                "The failing request this lab's start saved, and your latest repeat of "
                "it: the same request, catalog, settings and models."
            ),
        )
    if not had_before:
        detail = (
            f"Lab {lab_id} started with its repair already working, so no failing "
            "request was saved."
        )
    elif not before:
        detail = "The saved failing request's record is not in Aurora, so there is no Before."
    else:
        detail = (
            "Only the failing request is saved. Repeat it after your repair to compare."
        )
    return _one_side(lab_id, before, after, detail, None if after else repeat)


def _one_side(
    lab_id: int,
    before: dict[str, Any] | None,
    after: dict[str, Any] | None,
    detail: str,
    next_step: str | None,
) -> LabSearchPair:
    return LabSearchPair(
        lab_id=lab_id,
        before=_saved(before) if before else None,
        after=_saved(after) if after else None,
        detail=detail,
        next_step=next_step,
    )


def search_pair(
    lab_id: int, connection: Any, repo: Path | None = None
) -> LabSearchPair:
    """The Before and After of `lab_id`'s current attempt, read over `connection`.

    Raises:
        psycopg.OperationalError: Aurora cannot be reached; the route answers 503.
    """
    root = repo or LAB_SOURCE_ROOT
    try:
        record = load_record(lab_id, root)
    except StartRecordError as error:
        return LabSearchPair(lab_id=lab_id, detail=str(error), next_step=STATUS)
    if not record or not record.get("completed_at"):
        return LabSearchPair(
            lab_id=lab_id,
            detail=f"Lab {lab_id} has not started, so no failing request is saved.",
            next_step=start_command(lab_id),
        )
    before_id = _event_id(
        (record["steps"].get("evidence") or {}).get("search_event_id")
    )
    after_id = _saved_after_id(lab_id, root)
    rows = _rows(connection, [i for i in (before_id, after_id) if i])
    mission = lab_checks.load_mission(_MISSIONS[lab_id])
    before = (
        rows.get(before_id) if _asks_mission(rows.get(before_id), mission) else None
    )
    after = rows.get(after_id)
    # With a Before, a repeat that asked something else is named by what changed.
    if after and not before and not _asks_mission(after, mission):
        after = None
    started_at = datetime.fromisoformat(record["completed_at"])
    return _pair(lab_id, started_at, before, after, had_before=before_id is not None)


def lab_search_pair(lab_id: int) -> LabSearchPair:
    """The Before and After of `lab_id`'s current attempt, over one pooled connection."""
    with connect() as connection:
        return search_pair(lab_id, connection)
