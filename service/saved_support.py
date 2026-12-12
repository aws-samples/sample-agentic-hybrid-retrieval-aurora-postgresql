"""The quotes the answer check saved as support for one run's citations."""

from __future__ import annotations

from typing import Any
from uuid import UUID

from scripts.cited_lines import saved_support_quotes
from service.claim_review import CITATION
from service.models import SavedSupportCitation, SavedSupportResponse


def load_saved_support(
    connection: Any, agent_turn_id: UUID
) -> SavedSupportResponse | None:
    """Read one run's saved supporting quotes, with nothing else the run holds.

    The rules are the terminal's (`scripts.cited_lines.saved_support_quotes`): a quote
    counts only when the review is bound to this exact answer and judged the passage
    supported. Nothing is asked of a model.

    Args:
        connection: An open connection with a dictionary row factory.
        agent_turn_id: The run, which is the response's `agent_run_id`.

    Returns:
        The quotes per citation number that has any, or `None` when the run is unknown.
    """
    row = connection.execute(
        """
        SELECT turn.assistant_message,
               turn.extracted_intent #> ARRAY['usage', 'synthesis', 'claim_review']
                 AS claim_review
        FROM mosaic.agent_turn AS turn
        WHERE turn.agent_turn_id = %s
        """,
        (agent_turn_id,),
    ).fetchone()
    if row is None:
        return None
    answer = row["assistant_message"] or ""
    cited = sorted({int(number) for number in CITATION.findall(answer)})
    found = [
        SavedSupportCitation(number=number, quotes=quotes)
        for number in cited
        if (quotes := saved_support_quotes(row["claim_review"], answer, number))
    ]
    return SavedSupportResponse(agent_run_id=agent_turn_id, citations=found)
