"""The newest saved Ask Mosaic answer of one browser for each of Lab 3's products."""

from __future__ import annotations

from collections.abc import Sequence
from datetime import datetime
from typing import Any
from uuid import UUID

from pydantic import BaseModel, ValidationError

from service.models import AgentCitation, ProductSummary


class SavedAnswerRun(BaseModel):
    """One saved Ask Mosaic answer of this browser, with the records it cited."""

    agent_run_id: UUID
    question: str
    answer: str
    created_at: datetime
    citations: list[AgentCitation]
    #: Only the products the answer cited, as the run saved them.
    products: list[ProductSummary]


class SavedAnswerChoice(BaseModel):
    """The newest saved run that cites one lab product, or None when there is none."""

    product_id: int
    agent_run_id: UUID | None


class SavedAnswersResponse(BaseModel):
    """What Lab 3's sources page shows: this browser's own saved answers, nothing generated."""

    products: list[SavedAnswerChoice]
    runs: list[SavedAnswerRun]


#: How many of the shopper's newest sessions are read. Each Ask Mosaic request without a
#: continuing conversation opens its own session, so this bounds how far back it looks.
SESSION_LIMIT = 50
TURN_LIMIT = 60

#: Walks `agent_session_shopper_idx` (shopper, newest first) and `agent_tool_event_turn_idx`
#: (turn), so the read is bounded by the limits and not by the size of the audit tables. The
#: `CASE` keeps a citations value that is not an array from failing the whole read.
_NEWEST_TURNS = """
WITH own AS (
    SELECT agent_session_id FROM mosaic.agent_session
    WHERE user_context->>'shopper_id' = %s
    ORDER BY started_at DESC LIMIT %s
)
SELECT t.agent_turn_id, t.user_message, t.assistant_message, t.created_at,
       t.extracted_intent->'selected_products' AS selected_products, e.citations
FROM own
JOIN mosaic.agent_turn t USING (agent_session_id)
JOIN LATERAL (
    SELECT output_payload->'citations' AS citations FROM mosaic.agent_tool_event ev
    WHERE ev.agent_turn_id = t.agent_turn_id
      AND ev.tool_name = 'synthesize_cited_answer' AND ev.outcome = 'success'
    ORDER BY ev.occurred_at DESC LIMIT 1
) e ON true
WHERE t.assistant_message IS NOT NULL
  AND EXISTS (
      SELECT 1 FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof(e.citations) = 'array' THEN e.citations ELSE '[]'::jsonb END
      ) c WHERE (c->>'product_id')::bigint = ANY(%s)
  )
ORDER BY t.created_at DESC LIMIT %s
"""


def _valid(model: Any, items: Any) -> list[Any]:
    """The items that parse as `model`; a record saved by an older build is left out."""
    if not isinstance(items, list):
        return []
    parsed = []
    for item in items:
        try:
            parsed.append(model.model_validate(item))
        except ValidationError:
            continue
    return parsed


def _run(row: dict[str, Any]) -> SavedAnswerRun | None:
    if not row["assistant_message"]:
        return None
    citations = _valid(AgentCitation, row["citations"])
    cited = {item.product_id for item in citations}
    if not cited:
        return None
    products = [
        item
        for item in _valid(ProductSummary, row["selected_products"])
        if item.product_id in cited
    ]
    return SavedAnswerRun(
        agent_run_id=row["agent_turn_id"],
        question=row["user_message"],
        answer=row["assistant_message"],
        created_at=row["created_at"],
        citations=citations,
        products=products,
    )


def empty_saved_answers(product_ids: Sequence[int]) -> SavedAnswersResponse:
    """The honest answer for a browser with no saved runs: every product has none."""
    return SavedAnswersResponse(
        products=[
            SavedAnswerChoice(product_id=item, agent_run_id=None)
            for item in product_ids
        ],
        runs=[],
    )


def load_saved_answers(
    connection: Any, shopper_id: str, product_ids: Sequence[int]
) -> SavedAnswersResponse:
    """Pick, for each product, the newest of this shopper's saved answers that cites it.

    Read-only: one `SELECT` scoped to `shopper_id` as recorded in the session's
    `user_context`. A turn counts for a product only when the answer's saved citations name
    that product. Nothing is asked of a model, and nothing is created or changed.

    Args:
        connection: An open connection with a dictionary row factory.
        shopper_id: The resolved actor ID of this browser, never one a caller supplied.
        product_ids: The products to look for, in display order.

    Returns:
        Each product's newest run (or None), and the distinct runs those choices name,
        newest first.
    """
    rows = connection.execute(
        _NEWEST_TURNS, (shopper_id, SESSION_LIMIT, list(product_ids), TURN_LIMIT)
    ).fetchall()
    chosen: dict[int, SavedAnswerRun] = {}
    for row in rows:
        run = _run(row)
        if run is None:
            continue
        for product_id in {item.product_id for item in run.citations}:
            if product_id in product_ids and product_id not in chosen:
                chosen[product_id] = run
    runs = sorted(
        {run.agent_run_id: run for run in chosen.values()}.values(),
        key=lambda run: run.created_at,
        reverse=True,
    )
    return SavedAnswersResponse(
        products=[
            SavedAnswerChoice(
                product_id=item,
                agent_run_id=chosen[item].agent_run_id if item in chosen else None,
            )
            for item in product_ids
        ],
        runs=runs,
    )
