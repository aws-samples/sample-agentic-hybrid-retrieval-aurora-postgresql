"""Model-facing Strands tools over the canonical catalog API contracts."""

from __future__ import annotations

import json
import logging
from collections.abc import Mapping
from contextlib import contextmanager
from contextvars import ContextVar
from threading import Lock
from time import perf_counter
from typing import Any, Literal
from uuid import UUID, uuid4

from strands import tool

from service import gateway_tools
from service.agent_setup import AgentSetupError
from service.answerability import (
    PartlySupportedSelection,
    SynthesisDeclined,
)
from service.catalog import fetch_and_register_product_evidence, get_product_summaries
from service.catalog_runtime import active_dataset, search_schema
from service.claim_review import PreviousAnswer
from service.config import get_settings
from service.coverage import decline_note, decline_reason, near_listing
from service.db import connect
from service.model_runtime import model_runtime_error
from service.models import (
    AgentContextProduct,
    AgentConversationContext,
    EvidenceRecord,
    ProductEvidenceResponse,
    ProductSummary,
    QueryCoverage,
    SearchFilters,
    SearchRequest,
    SearchResponse,
)
from service.retrieval import get_retrieval_service, signals_from_receipt
from service.retrieval_fingerprint import explain
from service.synthesis import (
    ANSWER_CHECK_ERRORS,
    LEAD_STAR_GAP,
    ReportedLimits,
    SynthesisOutputError,
    SynthesisTruncated,
    lead_with_better_rated,
    recommendations_in_answer_order,
    reference_name,
    with_limit_notes,
    without_repeated_listings,
)
from service.synthesis import synthesize_cited_answer as synthesize_answer
from service.telemetry import search_with_telemetry

logger = logging.getLogger(__name__)
SEARCH_SLOTS = ("primary", "second", "third")
PRODUCTS_PER_SEARCH = 2
EVIDENCE_RECORDS_PER_PRODUCT = 2
_SEARCH_SLOT_LOCK = Lock()


def _min_length(field_name: str) -> int:
    """Read a `SearchRequest` field's `min_length` constraint without copying it.

    Args:
        field_name: A field name on `service.models.SearchRequest`.

    Returns:
        The field's `annotated_types.MinLen` constraint value.
    """
    for constraint in SearchRequest.model_fields[field_name].metadata:
        candidate = getattr(constraint, "min_length", None)
        if candidate is not None:
            return candidate
    raise ValueError(f"SearchRequest.{field_name} declares no min_length constraint")


#: Agent-surface bounds mirrored in `db/config/agent_tool_contracts.json`. Kept
#: as module constants rather than repeated literals, so the JSON schema and
#: the runtime check are two readings of one value instead of two copies that
#: can drift, per `docs/house-standards.md` rule 5.
COMPARE_PRODUCT_COUNT = (2, 5)
SYNTHESIS_PRODUCT_COUNT = (1, 6)
SEARCH_QUERY_MIN_LENGTH = _min_length("query")

_RUN: ContextVar[dict[str, Any] | None] = ContextVar(
    "catalog_agent_tool_run",
    default=None,
)
_TRACE_ORIGIN: ContextVar[Literal["model", "controller_fallback"]] = ContextVar(
    "catalog_agent_trace_origin",
    default="model",
)


class ConversationContextError(RuntimeError):
    """A follow-up failed server-side prior-answer authorization."""


class CoverageContractError(RuntimeError):
    """A coverage verdict reached the decline gate in a shape it cannot decide.

    Raised rather than absorbed. Every shape `service.coverage.decide_coverage`
    produces has a documented verdict here, so an undecidable one means the
    reduction changed and the gate is now guessing.
    """


def _uuid_list(values: Any, field: str) -> list[UUID]:
    """Parse server-persisted UUID lists and fail closed on malformed state."""
    if values is None:
        return []
    if not isinstance(values, list):
        raise ConversationContextError(
            f"Prior agent turn has an invalid {field} record"
        )
    try:
        return list(dict.fromkeys(UUID(str(value)) for value in values))
    except (TypeError, ValueError) as error:
        raise ConversationContextError(
            f"Prior agent turn has an invalid {field} record"
        ) from error


#: A follow-up names the previous answer's first products; the answer may hold more.
CONTEXT_PRODUCT_LIMIT = next(
    rule.max_length
    for rule in AgentConversationContext.model_fields["recommendations"].metadata
    if hasattr(rule, "max_length")
)


def _load_conversation_context(
    context: AgentConversationContext,
) -> tuple[UUID, list[ProductSummary], list[UUID], PreviousAnswer]:
    """Authorize a follow-up against the previous answer of record."""
    with connect() as connection:
        row = connection.execute(
            """
            SELECT turn.agent_session_id, turn.user_message, turn.assistant_message,
                   turn.extracted_intent, synthesis.input_payload
            FROM mosaic.agent_turn AS turn
            JOIN LATERAL (
                SELECT input_payload
                FROM mosaic.agent_tool_event
                WHERE agent_turn_id = turn.agent_turn_id
                  AND tool_name = 'synthesize_cited_answer'
                  AND outcome = 'success'
                ORDER BY occurred_at DESC
                LIMIT 1
            ) AS synthesis ON true
            WHERE turn.agent_turn_id = %s
              AND turn.assistant_message IS NOT NULL
            """,
            (context.previous_agent_run_id,),
        ).fetchone()
        if row is None:
            raise ConversationContextError(
                "The previous Ask Mosaic answer is unavailable or was not grounded"
            )

        if context.previous_question != row["user_message"]:
            raise ConversationContextError(
                "The previous Ask Mosaic question does not match its run"
            )

        input_payload = row["input_payload"] or {}
        if not isinstance(input_payload, dict):
            raise ConversationContextError(
                "The previous Ask Mosaic answer has an invalid product scope"
            )
        persisted_ids = input_payload.get("product_ids")
        if not isinstance(persisted_ids, list) or not persisted_ids:
            raise ConversationContextError(
                "The previous Ask Mosaic answer has no product scope"
            )
        try:
            selected_ids = [int(value) for value in persisted_ids]
        except (TypeError, ValueError) as error:
            raise ConversationContextError(
                "The previous Ask Mosaic answer has an invalid product scope"
            ) from error
        supplied_products = [
            recommendation.model_dump() for recommendation in context.recommendations
        ]
        supplied_ids = [item["product_id"] for item in supplied_products]
        # Synthesis records the agent's input in its order. The answer keeps one
        # listing per product and may lead with a different pick, so it can hold
        # fewer products in another order. A follow-up may name only products the
        # step received; the saved identities below pin which, and their order.
        if len(set(supplied_ids)) != len(supplied_ids) or not set(supplied_ids) <= set(
            selected_ids
        ):
            raise ConversationContextError(
                "The follow-up products do not match the previous answer of record"
            )

        intent = row["extracted_intent"] or {}
        if not isinstance(intent, dict):
            raise ConversationContextError(
                "The previous Ask Mosaic answer has invalid persisted context"
            )
        persisted_products = intent.get("selected_products")
        if persisted_products is not None:
            try:
                # Receipts retain full products; clients carry only their identities.
                persisted_identities = [
                    {key: product[key] for key in AgentContextProduct.model_fields}
                    for product in persisted_products
                ]
            except (KeyError, TypeError) as error:
                raise ConversationContextError(
                    "The previous Ask Mosaic answer has invalid persisted product identities"
                ) from error
            if supplied_products != persisted_identities[:CONTEXT_PRODUCT_LIMIT]:
                raise ConversationContextError(
                    "The follow-up product identities do not match the previous answer"
                )
            selected_ids = supplied_ids
        elif len(supplied_ids) != len(selected_ids):
            # A turn saved without its answer's products has only the step's input.
            raise ConversationContextError(
                "The follow-up products do not match the previous answer of record"
            )

        context_event_ids = _uuid_list(
            [
                *(intent.get("search_event_ids") or []),
                *(intent.get("context_search_event_ids") or []),
            ],
            "search event",
        )
        if not context_event_ids:
            raise ConversationContextError(
                "The previous Ask Mosaic answer has no authorized ranking scope"
            )
        authorized_rows = connection.execute(
            """
            SELECT event.search_event_id
            FROM mosaic.search_event AS event
            JOIN mosaic.agent_turn AS source_turn
              ON source_turn.agent_turn_id = event.agent_turn_id
            WHERE source_turn.agent_session_id = %s
              AND event.search_event_id = ANY(%s::uuid[])
            """,
            (row["agent_session_id"], context_event_ids),
        ).fetchall()
        authorized_ids = {item["search_event_id"] for item in authorized_rows}
        if authorized_ids != set(context_event_ids):
            raise ConversationContextError(
                "The previous Ask Mosaic ranking scope is no longer valid"
            )
        receipt_rows = connection.execute(
            """
            SELECT receipt.product_id, receipt.result_rank,
                   receipt.fts_rank, receipt.fuzzy_rank,
                   receipt.semantic_rank, receipt.fused_rank,
                   receipt.rerank_rank, receipt.scores,
                   receipt.provenance
            FROM unnest(%s::uuid[]) WITH ORDINALITY
                 AS authorized(search_event_id, position)
            JOIN mosaic.search_result_event AS receipt
              USING (search_event_id)
            WHERE receipt.product_id = ANY(%s::bigint[])
            ORDER BY authorized.position, receipt.result_rank
            """,
            (context_event_ids, selected_ids),
        ).fetchall()
        receipts_by_product: dict[int, dict[str, Any]] = {}
        for receipt in receipt_rows:
            receipts_by_product.setdefault(
                receipt["product_id"],
                dict(receipt),
            )
        missing_receipts = [
            product_id
            for product_id in selected_ids
            if product_id not in receipts_by_product
        ]
        if missing_receipts:
            raise ConversationContextError(
                "The previous Ask Mosaic product scope has no ranking receipt"
            )

    try:
        products = get_product_summaries(selected_ids)
    except KeyError as error:
        raise ConversationContextError(
            "The previous answer uses another catalog. Start a new conversation."
        ) from error
    try:
        products = [
            product.model_copy(
                update={
                    "signals": signals_from_receipt(
                        receipts_by_product[product.product_id]
                    )
                }
            )
            for product in products
        ]
    except (KeyError, TypeError, ValueError) as error:
        raise ConversationContextError(
            "The previous Ask Mosaic ranking receipt is invalid"
        ) from error
    if persisted_products is None:
        current_products = [
            {
                "product_id": product.product_id,
                "title": product.title,
                "model": product.model,
            }
            for product in products
        ]
        if supplied_products != current_products:
            raise ConversationContextError(
                "The follow-up product identities do not match the catalog"
            )
    previous_answer = PreviousAnswer(
        text=row["assistant_message"],
        first_product_id=selected_ids[0] if persisted_products else None,
    )
    return row["agent_session_id"], products, context_event_ids, previous_answer


def start_run(
    question: str,
    base_filters: SearchFilters,
    result_limit: int,
    context: AgentConversationContext | None = None,
    *,
    session_id: UUID | None = None,
) -> dict[str, Any]:
    # A question is one turn of one session. The schema models the session so a
    # follow-up can be tied to what came before it; a single-turn ask still
    # creates both rows rather than a special flat case.
    if context is None:
        agent_session_id = session_id or uuid4()
        context_products: list[ProductSummary] = []
        context_search_event_ids: list[UUID] = []
        previous_answer: PreviousAnswer | None = None
    else:
        (
            agent_session_id,
            context_products,
            context_search_event_ids,
            previous_answer,
        ) = _load_conversation_context(context)
    agent_turn_id = uuid4()
    state: dict[str, Any] = {
        "agent_session_id": agent_session_id,
        "agent_turn_id": agent_turn_id,
        # Public API compatibility: one request is one persisted agent turn.
        "agent_run_id": agent_turn_id,
        "question": question,
        "previous_question": context.previous_question if context is not None else None,
        "previous_answer": previous_answer,
        "base_filters": base_filters,
        "result_limit": result_limit,
        "execution_path": (
            "focused_follow_up" if context is not None else "full_retrieval"
        ),
        "trace": [],
        "search_event_ids": [],
        "context_search_event_ids": context_search_event_ids,
        "context_product_ids": [product.product_id for product in context_products],
        "products": {product.product_id: product for product in context_products},
        "evidence": {},
        "evidence_by_product": {},
        "searches": [],
        # One coverage verdict per issued search, in issue order. The run-level
        # refusal is a property of the whole turn, not of any single search, so
        # the verdicts are kept rather than reduced as they arrive.
        "search_coverage": [],
        "answer_of_record": None,
    }
    with connect() as connection:
        if context is None and session_id is None:
            connection.execute(
                """
                INSERT INTO mosaic.agent_session (agent_session_id, metadata)
                VALUES (%s, %s::jsonb)
                """,
                (
                    agent_session_id,
                    json.dumps(
                        {
                            # Existing telemetry readers used model_id before model
                            # routing split into two explicit phases.
                            "model_id": get_settings().agent_model_id,
                            "agent_model_id": get_settings().agent_model_id,
                            "synthesis_model_id": get_settings().synthesis_model_id,
                        }
                    ),
                ),
            )
            turn_number = 1
        else:
            locked = connection.execute(
                """
                SELECT agent_session_id
                FROM mosaic.agent_session
                WHERE agent_session_id = %s
                FOR UPDATE
                """,
                (agent_session_id,),
            ).fetchone()
            if locked is None:
                raise ConversationContextError(
                    "The previous Ask Mosaic session is unavailable"
                )
            turn_number = connection.execute(
                """
                SELECT COALESCE(max(turn_number), 0) + 1 AS turn_number
                FROM mosaic.agent_turn
                WHERE agent_session_id = %s
                """,
                (agent_session_id,),
            ).fetchone()["turn_number"]
        connection.execute(
            """
            INSERT INTO mosaic.agent_turn (
                agent_turn_id, agent_session_id, turn_number, user_message
            )
            VALUES (%s, %s, %s, %s)
            """,
            (agent_turn_id, agent_session_id, turn_number, question),
        )
        connection.commit()
    _RUN.set(state)
    return state


def _state() -> dict[str, Any]:
    state = _RUN.get()
    if state is None:
        raise RuntimeError("No Strands agent run is active")
    return state


@contextmanager
def bind_run(state: dict[str, Any]):
    """Bind worker-created state to this task and its tool workers, then restore it."""
    token = _RUN.set(state)
    try:
        yield
    finally:
        _RUN.reset(token)


def _retrieval_attempted(state: Mapping[str, Any]) -> bool:
    """Whether this turn issued a retrieval, whatever came back.

    Read from the trace rather than from a flag, because every path through
    `search_products` that reaches Aurora records a step -- the ranked result,
    the empty window, and the raised error alike -- while a flag would have to
    be set correctly at each of them and a hand-built run state could omit it.
    """
    return any(step["tool"] == "search_products" for step in state["trace"])


def _retrieved_product_ids(state: Mapping[str, Any]) -> set[int]:
    """Products returned this turn; empty searches authorize no identities."""
    return {
        product_id
        for search in state["searches"]
        for product_id in search.get("product_ids", [])
    }


#: The tools that read the catalog, and so run through AgentCore Gateway when
#: the agent is deployed. `explain_retrieval` replays a search through the
#: Gateway tool of the same name; `compare_products` reads only this run.
CATALOG_TOOLS = frozenset(
    {"search_products", "get_product_evidence", "explain_retrieval"}
)


def _stopping_error(
    name: str, arguments: dict[str, Any], started: float, error: Exception
) -> Exception | None:
    """Record a tool failure that must end the run, and return what to raise.

    The failed call stays visible in the trace; ``_StopOnRunErrors`` in
    service.agent then stops the Strands loop on it instead of letting the
    model retry.
    """
    stopping = (
        error if isinstance(error, AgentSetupError) else model_runtime_error(error)
    )
    if stopping is None:
        return None
    detail = (
        str(stopping)
        if isinstance(stopping, AgentSetupError)
        else f"{name} stopped: {type(stopping).__name__}."
    )
    _append_trace_step(name, arguments, started, detail=detail, outcome="error")
    return stopping


def _append_trace_step(
    name: str,
    arguments: dict[str, Any],
    started: float,
    *,
    search_event_id: UUID | None = None,
    result_count: int | None = None,
    detail: str,
    outcome: str = "success",
    origin: Literal["model", "controller_fallback"] | None = None,
    search_sql_sha256: str | None = None,
    refused: bool = False,
) -> None:
    """Append one step to the run's trace and notify the progress callback.

    Writes only to the in-memory run state; `persist_completed_run` saves the trace.
    """
    state = _state()
    route = None
    if name in CATALOG_TOOLS:
        route = "gateway" if gateway_tools.gateway_url() else "in_process"
    state["trace"].append(
        {
            "sequence": len(state["trace"]) + 1,
            "tool": name,
            "detail": detail,
            "search_event_id": search_event_id,
            "result_count": result_count,
            "arguments": arguments,
            "outcome": outcome,
            "refused": refused,
            "origin": origin or _TRACE_ORIGIN.get(),
            "latency_ms": round((perf_counter() - started) * 1_000, 2),
            "route": route,
            "search_sql_sha256": search_sql_sha256,
        }
    )

    if callback := state.get("_progress_callback"):
        callback()


def _failure(message: str, recovery: str) -> dict[str, Any]:
    return {"ok": False, "error": message, "recovery": recovery}


def _product_for_model(product: ProductSummary) -> dict[str, Any]:
    signals = product.signals
    return {
        "product_id": product.product_id,
        "title": product.title,
        "brand": product.brand,
        "model": product.model,
        "price_cents": product.price_cents,
        "price_display": f"${product.price_cents / 100:,.2f}"
        if product.price_cents is not None
        else "Current price not reported",
        "historical_price_cents": product.historical_price_cents,
        "offer_note": "Historical source listing; current price and stock are unreported."
        if product.source_dataset
        else None,
        "source_features": product.source_features,
        "rating": product.rating,
        "availability": product.availability,
        "description": product.short_description,
        "attributes": product.attributes,
        "specs": {
            key: {"value": spec.value, "quote": spec.quote, "source": spec.source}
            for key, spec in product.specs.items()
        },
        "source_uri": product.sources[0].source_uri,
        "source_revision": product.sources[0].revision,
        "ranking": (
            {
                "final_rank": signals.final_rank,
                "pre_rerank_rank": signals.pre_rerank_rank,
                "rerank_score": signals.rerank_score,
                "rrf_score": signals.rrf_score,
                "fts_rank": signals.fts.rank,
                "fuzzy_rank": signals.fuzzy.rank,
                "semantic_rank": signals.semantic.rank,
            }
            if signals
            else None
        ),
    }


def _evidence_for_model(item: Any) -> dict[str, Any]:
    """Return the source fields the orchestrator needs without duplicate state."""
    return {
        "evidence_id": item.evidence_id,
        "product_id": item.product_id,
        "evidence_type": item.evidence_type,
        "source_name": item.source_name,
        "source_uri": item.source_uri,
        "revision": item.revision,
        "title": item.title,
        "text": item.text,
        "rating": item.rating,
        "is_verified": item.is_verified,
        "source_context": item.metadata,
    }


def _comparison_for_model(product: ProductSummary) -> dict[str, Any]:
    """Return only fields that change a side-by-side product decision."""
    context = _product_for_model(product)
    return {
        key: context[key]
        for key in (
            "product_id",
            "title",
            "price_cents",
            "price_display",
            "rating",
            "availability",
            "attributes",
            "specs",
            "ranking",
        )
    }


def _merge_search_filters(
    base: SearchFilters,
    supplied: SearchFilters,
) -> SearchFilters:
    """Intersect model-proposed filters with request-level constraints."""

    def exact(field: str) -> Any:
        base_value = getattr(base, field)
        return base_value if base_value is not None else getattr(supplied, field)

    def lower_bound(field: str) -> int | float | None:
        values = [
            value
            for value in (getattr(base, field), getattr(supplied, field))
            if value is not None
        ]
        return max(values) if values else None

    def upper_bound(field: str) -> int | None:
        values = [
            value
            for value in (getattr(base, field), getattr(supplied, field))
            if value is not None
        ]
        return min(values) if values else None

    return SearchFilters(
        domain=exact("domain"),
        category_key=exact("category_key"),
        brand=exact("brand"),
        brands=base.brands or supplied.brands,
        availability=exact("availability"),
        in_stock_only=base.in_stock_only or supplied.in_stock_only,
        min_price_cents=lower_bound("min_price_cents"),
        max_price_cents=upper_bound("max_price_cents"),
        min_rating=lower_bound("min_rating"),
        attributes={**supplied.attributes, **base.attributes},
        include_refurbished=base.include_refurbished,
        include_sponsored=base.include_sponsored,
    )


def _money(cents: int) -> str:
    return f"${cents / 100:,.2f}"


def _budget(filters: SearchFilters) -> str | None:
    low, high = filters.min_price_cents, filters.max_price_cents
    if low is not None and high is not None:
        return f"a price between {_money(low)} and {_money(high)}"
    if high is not None:
        return f"a price of at most {_money(high)}"
    if low is not None:
        return f"a price of at least {_money(low)}"
    return None


def _split_limits(
    filters: SearchFilters,
) -> tuple[SearchFilters, list[str], list[str]]:
    """Separate what the original-listing catalog can check from what it cannot.

    The catalog records no current offer. A budget is matched against the price
    each source listing recorded instead; stock is not recorded at all, so
    applying it would return nothing and read as "no product matches". The
    search runs without it and the requirement is reported.

    Returns:
        The searchable filters, the budget matched against source prices, and
        the requirements that were not applied.
    """
    if not active_dataset():
        return filters, [], []
    budget = _budget(filters)
    source_priced = [budget] if budget else []
    if not (filters.in_stock_only or filters.availability is not None):
        return filters, source_priced, []
    searchable = filters.model_copy(
        update={"in_stock_only": False, "availability": None}
    )
    return searchable, source_priced, ["current stock or availability"]


def _note_limits(
    state: dict[str, Any], source_priced: list[str], unchecked: list[str]
) -> list[str]:
    """Record each reported limit once and return the tool warnings."""
    for key, items in (
        ("source_price_limits", source_priced),
        ("unverifiable_requirements", unchecked),
    ):
        known = state.setdefault(key, [])
        known.extend(item for item in items if item not in known)
    return [
        f"Applied to source prices: {item}. This catalog records the price each "
        "listing had when it was collected, not a current offer; listings without "
        "one are excluded."
        for item in source_priced
    ] + [
        f"Not applied: {item}. This catalog records no stock; the answer must say "
        "this needs checking in the original listing."
        for item in unchecked
    ]


def _reported_limits(state: dict[str, Any]) -> ReportedLimits:
    return ReportedLimits(
        source_priced=tuple(state.get("source_price_limits", [])),
        unchecked=tuple(state.get("unverifiable_requirements", [])),
    )


@tool
def search_products(
    query: str,
    domain: str | None = None,
    category_key: str | None = None,
    brand: str | None = None,
    availability: str | None = None,
    in_stock_only: bool = False,
    min_price_cents: int | None = None,
    max_price_cents: int | None = None,
    min_rating: float | None = None,
    attributes: dict[str, Any] | None = None,
    limit: int = 2,
) -> dict[str, Any]:
    """Search products with PostgreSQL hybrid retrieval and managed reranking.

    Use one focused search per product intent, up to three per turn. PostgreSQL
    applies hard filters inside full-text search, pg_trgm fuzzy matching, and
    pgvector semantic search, fuses search positions with reciprocal rank
    fusion, and persists candidate signals before the reranker orders the
    bounded candidate pool.

    Args:
        query: Targeted product intent or exact model/SKU text.
        domain: Optional consumer_electronics, running_fitness, or home_office.
        category_key: Optional exact category key from the active catalog guidance.
        brand: Optional exact brand name.
        availability: Optional in_stock, low_stock, out_of_stock, preorder, or
            discontinued constraint.
        in_stock_only: Restrict to in_stock and low_stock when true.
        min_price_cents: Optional minimum price in integer cents, so $200 is 20000.
        max_price_cents: Optional maximum price in integer cents, so $200 is 20000.
        min_rating: Optional minimum rating from 0 to 5.
        attributes: Optional exact JSON attribute constraints, using only field
            names and values established by the active catalog. Do not invent
            normalized attribute keys from the wording of a request.
        limit: Number of products to return, from 1 to 2. The per-search
            response cap keeps the agent's comparison and evidence work
            inspectable within one workshop turn.

    Returns:
        A search event ID and compact source-attributed products.
    """
    started = perf_counter()
    arguments = {
        "query": query,
        "domain": domain,
        "category_key": category_key,
        "brand": brand,
        "availability": availability,
        "in_stock_only": in_stock_only,
        "min_price_cents": min_price_cents,
        "max_price_cents": max_price_cents,
        "min_rating": min_rating,
        "attributes": attributes,
        "limit": limit,
    }
    state = _state()
    state["execution_path"] = "full_retrieval"
    if not query.strip():
        return _failure(
            "query was empty",
            "retry with a targeted shopping intent or exact product identifier.",
        )
    search_budget = len(SEARCH_SLOTS)
    # Parallel tools reserve before the network call, without serializing I/O.
    with _SEARCH_SLOT_LOCK:
        attempted = state.get(
            "_search_attempts",
            sum(step["tool"] == "search_products" for step in state["trace"]),
        )
        if attempted < search_budget:
            state["_search_attempts"] = attempted + 1
    if attempted >= search_budget:
        return _failure(
            (
                f"search_products allows {search_budget} searches per agent "
                f"turn; found {attempted}"
            ),
            (
                "use the products already retrieved and call "
                "synthesize_cited_answer, or state the evidence gap."
            ),
        )
    try:
        tool_filters = SearchFilters(
            domain=domain,
            category_key=category_key,
            brand=brand,
            availability=availability,
            in_stock_only=in_stock_only,
            min_price_cents=min_price_cents,
            max_price_cents=max_price_cents,
            min_rating=min_rating,
            attributes=attributes or {},
        )
        filters, source_priced, unchecked = _split_limits(
            _merge_search_filters(state["base_filters"], tool_filters)
        )
        warnings = _note_limits(state, source_priced, unchecked)
        if source_priced:
            arguments["source_price_limits"] = source_priced
        if unchecked:
            arguments["unverified_limits"] = unchecked
        arguments["applied_filters"] = filters.as_sql_json()
        requested_limit = max(
            1,
            min(int(limit), state["result_limit"], PRODUCTS_PER_SEARCH),
        )
        # A new retrieval path starts here, and inherited eligibility ends here
        # with it -- before the call, not after a successful one.
        #
        # This block used to sit below the empty-window guard, so a follow-up
        # that tightened the budget and returned nothing eligible kept the prior
        # answer's products in `state["products"]`. `_fallback_product_ids` then
        # selected one and the finalizer recommended it, at the price the
        # participant had just ruled out. The prior answer stays conversational
        # context either way; only its claim on eligibility ends.
        if not state["searches"] and state.get("context_product_ids"):
            state["products"].clear()
            state["evidence"].clear()
            state["evidence_by_product"].clear()
        response = _search_with_telemetry(
            SearchRequest(
                query=query,
                filters=filters,
                # Retrieval audits the whole fused pool independently of this
                # served window. Enlarging it must not enlarge the model's grant.
                limit=min(
                    get_settings().rerank_candidate_limit,
                    SearchRequest.model_json_schema()["properties"]["limit"]["maximum"],
                ),
                authorized_limit=requested_limit,
                include_diagnostics=True,
                rerank=True,
            )
        )
    except Exception as error:
        stopping = _stopping_error("search_products", arguments, started, error)
        if stopping is error:
            raise
        if stopping is not None:
            raise stopping from error
        logger.warning("search_products failed: error_type=%s", type(error).__name__)
        _append_trace_step(
            "search_products",
            arguments,
            started,
            detail=f"Search failed with {type(error).__name__}.",
            outcome="error",
        )
        return _failure(
            f"retrieval failed with {type(error).__name__}",
            "retry with a narrower query or fewer filters.",
        )

    ranked_results = response.results[:requested_limit]
    search_sql_sha256 = (
        response.diagnostics.search_sql_sha256 if response.diagnostics else None
    )
    # Recorded before the empty-window guard, because the search did run and did
    # produce a verdict. `coverage_refusal` declines only when *every* search
    # came back unanchored, so a grounded search dropped here would be invisible
    # to it and a later unanchored search would decline the whole run.
    state.setdefault("search_coverage", []).append(response.coverage)
    if response.coverage is not None and not response.coverage.is_anchored:
        # What fuzzy matching found for a request the catalog cannot anchor. The
        # decline may name one of these listings; it never recommends it.
        state.setdefault("fuzzy_found", {}).update(
            {
                product.product_id: product
                for product in response.results
                if product.signals and product.signals.fuzzy.rank is not None
            }
        )
    # Empty results still consumed a search and have a receipt. Losing them
    # caused repeated requests and turned a normal no-match answer into a 503.
    state["search_event_ids"].append(response.search_event_id)
    state["searches"].append(
        {
            "query": query,
            "filters": filters,
            "purpose": f"Retrieve products for: {query}",
            "product_ids": [product.product_id for product in ranked_results],
        }
    )
    if not ranked_results:
        _append_trace_step(
            "search_products",
            arguments,
            started,
            search_event_id=response.search_event_id,
            result_count=0,
            detail="Retrieval completed, but no eligible product was returned.",
            search_sql_sha256=search_sql_sha256,
        )
        return {
            **_failure(
                "no eligible products were available in the ranked window",
                "preserve the shopper's filters. Try one focused follow-up search "
                "only if a search slot remains; otherwise stop and report no matches.",
            ),
            "code": "no_matching_products",
            "search_event_id": str(response.search_event_id),
            "coverage": response.coverage.model_dump(exclude={"note"})
            if response.coverage is not None
            else None,
        }
    for product in ranked_results:
        state["products"].setdefault(product.product_id, product)
    _append_trace_step(
        "search_products",
        arguments,
        started,
        search_event_id=response.search_event_id,
        result_count=len(ranked_results),
        detail=(
            f"Retrieved {len(ranked_results)} ranked products from the bounded "
            f"rerank window; evidence remains a separate query-grounded step."
        ),
        search_sql_sha256=search_sql_sha256,
    )
    return {
        "ok": True,
        "search_event_id": str(response.search_event_id),
        # `results`, not `products`: one canonical payload field name across
        # agent, MCP, and skill. The value is still the compact
        # `_product_for_model` projection the model reads.
        "results": [_product_for_model(product) for product in ranked_results],
        "diagnostics": (
            {
                "strategy": response.diagnostics.strategy,
                "rerank_status": response.diagnostics.rerank_status,
                "candidate_counts": response.diagnostics.candidate_counts,
                "warnings": [*response.diagnostics.warnings, *warnings],
            }
            if response.diagnostics
            else {"warnings": warnings}
            if warnings
            else None
        ),
        # Declared on this tool's payload_schema, so the model reads the same
        # verdict the audit record claims the tool returns. The per-term rows
        # stay out: the model needs the decision, not the vocabulary probe.
        # `note` stays out too. It is Shop's wording, and it ends "The results
        # below answer the rest of the request." -- a promise the agent cannot
        # keep, since an unanchored turn returns no results at all.
        # `confidence` and `unmatched_terms` carry the whole decision.
        "coverage": (
            {
                "confidence": response.coverage.confidence,
                "unmatched_terms": response.coverage.unmatched_terms,
            }
            if response.coverage
            else None
        ),
    }


def register_evidence(
    state: dict[str, Any], product_id: int, evidence: list[EvidenceRecord]
) -> None:
    """Authorize retrieved records for cited synthesis, scoped to one product.

    Synthesis may cite a record only when it is in `state["evidence"]` and
    listed under the product it describes in `state["evidence_by_product"]`.
    A repeated call for the same product must not duplicate an ID, and a call
    for another product must not change this product's list.
    """
    for item in evidence:
        if item.product_id != product_id:
            raise ValueError(
                f"Evidence {item.evidence_id} belongs to product {item.product_id}, "
                f"not product {product_id}; refusing to authorize it for citation"
            )
    for item in evidence:
        state["evidence"][item.evidence_id] = item
        product_evidence = state["evidence_by_product"].setdefault(product_id, [])
        if item.evidence_id not in product_evidence:
            product_evidence.append(item.evidence_id)


@tool
def get_product_evidence(product_id: int, evidence_query: str) -> dict[str, Any]:
    """Retrieve fresh question-ranked evidence for one authorized product.

    Args:
        product_id: A product ID returned by search_products or authorized by
            the previous grounded answer.
        evidence_query: The shopper question or focused subquestion that the
            evidence must support.

    Returns:
        Compact retrieved-product context and bounded source-addressable
        specification and review evidence.
    """
    started = perf_counter()
    state = _state()
    if product_id not in state["products"]:
        return _failure(
            "product_id is outside this agent turn's authorized product scope",
            "use a product from the current retrieval or previous grounded answer.",
        )
    if not evidence_query.strip():
        return _failure(
            "evidence_query was empty",
            "pass the shopper question or a focused subquestion to rank evidence.",
        )
    arguments = {"product_id": product_id, "evidence_query": evidence_query}
    try:
        if gateway_tools.gateway_url():
            scope = _gateway_scope(state, product_id)
            result = gateway_tools.call_tool(
                "get_product_evidence",
                {
                    "product_id": product_id,
                    "request": {
                        "retrieval_scope_id": str(scope),
                        "evidence_query": evidence_query,
                        "limit": EVIDENCE_RECORDS_PER_PRODUCT,
                    },
                },
            )
            evidence = ProductEvidenceResponse.model_validate(result).evidence
        else:
            query_embedding = get_retrieval_service().embed_query(evidence_query)
            evidence = fetch_and_register_product_evidence(
                product_id,
                evidence_query,
                query_embedding,
                limit=EVIDENCE_RECORDS_PER_PRODUCT,
            )
    except Exception as error:
        stopping = _stopping_error("get_product_evidence", arguments, started, error)
        if stopping is error:
            raise
        if stopping is not None:
            raise stopping from error
        logger.warning(
            "get_product_evidence failed: error_type=%s", type(error).__name__
        )
        _append_trace_step(
            "get_product_evidence",
            arguments,
            started,
            result_count=0,
            detail=f"Evidence retrieval failed with {type(error).__name__}.",
            outcome="error",
        )
        return _failure(
            f"evidence retrieval failed with {type(error).__name__}",
            "retry with a focused evidence question or another retrieved product.",
        )
    if not evidence:
        _append_trace_step(
            "get_product_evidence",
            arguments,
            started,
            result_count=0,
            detail="No evidence records were available for the retrieved product.",
            outcome="error",
        )
        return _failure(
            "no evidence records were available for this product",
            "choose another retrieved product or state the evidence gap.",
        )
    register_evidence(state, product_id, evidence)
    _append_trace_step(
        "get_product_evidence",
        arguments,
        started,
        result_count=len(evidence),
        detail=(
            f"Retrieved {len(evidence)} source-addressable evidence record(s) "
            "ranked against the supplied evidence query."
        ),
    )
    return {
        "ok": True,
        "product_id": product_id,
        "evidence": [_evidence_for_model(item) for item in evidence],
    }


@tool
def compare_products(product_ids: list[int]) -> dict[str, Any]:
    """Compare products in this turn's authorized product scope.

    Args:
        product_ids: Two to five product IDs from the current retrieval or
            previous grounded answer.

    Returns:
        A side-by-side comparison of constraints, attributes, source revisions,
        and ranking signals.
    """
    started = perf_counter()
    state = _state()
    unique_ids = list(dict.fromkeys(product_ids))
    if not COMPARE_PRODUCT_COUNT[0] <= len(unique_ids) <= COMPARE_PRODUCT_COUNT[1]:
        return _failure(
            "comparison requires two to five distinct products",
            "pass product IDs returned by search_products.",
        )
    unknown = [item for item in unique_ids if item not in state["products"]]
    if unknown:
        return _failure(
            f"products are outside this turn's authorized scope: {unknown}",
            "compare products from the current retrieval or previous grounded answer.",
        )
    products = [state["products"][item] for item in unique_ids]
    _append_trace_step(
        "compare_products",
        {"product_ids": unique_ids},
        started,
        result_count=len(products),
        detail=f"Compared {len(products)} retrieved product sources.",
    )
    return {
        "ok": True,
        "products": [_comparison_for_model(product) for product in products],
    }


@tool
def explain_retrieval(search_event_id: str) -> dict[str, Any]:
    """Replay candidate-level ranking signals for one search event.

    Args:
        search_event_id: A UUID returned by search_products.

    Returns:
        Persisted search ranks, raw scores, RRF contributions, reranker scores,
        final order, and stage timings.
    """
    started = perf_counter()
    state = _state()
    if any(
        step["tool"] == "explain_retrieval"
        and step.get("outcome", "success") == "success"
        for step in state["trace"]
    ):
        return _failure(
            "ranking was already explained in this run",
            "continue to grounded synthesis with the existing ranking receipt.",
        )
    try:
        parsed = UUID(search_event_id)
    except ValueError:
        return _failure(
            "search_event_id is not a UUID",
            "use the search_event_id returned by search_products.",
        )
    # Scoped to the current retrieval or a server-validated prior answer.
    # Replaying an arbitrary event would let one session read another
    # session's telemetry.
    authorized_event_ids = (
        state["search_event_ids"]
        if state["searches"]
        else [
            *state["search_event_ids"],
            *state.get("context_search_event_ids", []),
        ]
    )
    if parsed not in authorized_event_ids:
        return _failure(
            "search_event_id is outside this turn's authorized ranking scope",
            "use an event from the current retrieval or previous grounded answer.",
        )
    if gateway_tools.gateway_url():
        replay = gateway_tools.call_tool(
            "explain_retrieval", {"search_event_id": str(parsed)}
        )
        event = {
            key: replay["run"][key]
            for key in (
                "query_text",
                "normalized_query",
                "filters",
                "retrieval_profile",
                "candidate_counts",
                "total_latency_ms",
                "diagnostics",
            )
        }
        candidates = replay["candidates"][:12]
    else:
        event, candidates = _read_ranking_event(parsed)
    _append_trace_step(
        "explain_retrieval",
        {"search_event_id": search_event_id},
        started,
        result_count=len(candidates),
        detail=f"Replayed {len(candidates)} persisted candidate receipts.",
    )
    return {
        "ok": True,
        "run": dict(event) if event else None,
        "candidates": [dict(row) for row in candidates],
    }


def _read_ranking_event(parsed: UUID):
    with connect() as connection:
        event = connection.execute(
            """
            SELECT query_text, normalized_query, filters, retrieval_profile,
                   candidate_counts, total_latency_ms, diagnostics
            FROM mosaic.search_event
            WHERE search_event_id = %s
            """,
            (parsed,),
        ).fetchone()
        candidates = connection.execute(
            """
            SELECT product_id, result_rank, fts_rank, fuzzy_rank,
                   semantic_rank, fused_rank, rerank_rank, scores, provenance
            FROM mosaic.search_result_event
            WHERE search_event_id = %s
            ORDER BY result_rank
            LIMIT 12
            """,
            (parsed,),
        ).fetchall()
    return event, candidates


def coverage_refusal(state: dict[str, Any]) -> tuple[str, str] | None:
    """The answer and reason a run owes when it may not recommend.

    This coverage gate declines when at least one search ran and every search
    came back `unanchored`. Passing it still requires the separate answerability
    and evidence checks. Three cases continue to those checks:

    - no search at all, which is a closed-world follow-up over an already
      authorized shortlist and has no coverage verdict of its own;
    - any search that came back `grounded`, because one anchored search is a
      product the catalog does carry;
    - `unavailable`, or no verdict at all, which is the documented fail-safe.
      An unseeded vocabulary makes every term look absent, and refusing on it
      would turn one skipped seed step into a total outage that presents as a
      working guardrail.

    This reads the verdicts recorded so far, so it is a snapshot rather than a
    final judgement. The chosen consequence: once `set_declined_answer_of_record` has
    written the declining answer of record, a later grounded search does not
    revoke it. The answer of record is written once per turn, the prompt bounds
    `synthesize_cited_answer` to one call, and a turn that synthesized and then
    kept searching has already produced its answer. Reopening the verdict would
    mean the answer a caller received could stop being the answer of record,
    which is a worse contract than a stale decline.

    Args:
        state: The active run state.

    Returns:
        The declining answer of record and the reason behind it, or `None` when
        the run may recommend.

    Raises:
        CoverageContractError: When a verdict claims `unanchored` but names no
            unmatched term. `coverage.decide_coverage` cannot produce that pair, so it
            means the reduction changed underneath this gate. Returning `None`
            instead would let an unanchored run recommend, and declining would
            write an answer of record that names no term.
    """
    verdicts: list[QueryCoverage | None] = state.get("search_coverage") or []
    if not verdicts:
        return None
    if any(item is None or item.confidence != "unanchored" for item in verdicts):
        return None
    unmatched = list(
        dict.fromkeys(term for item in verdicts for term in item.unmatched_terms)
    )
    if not unmatched:
        raise CoverageContractError(
            explain(
                "an 'unanchored' coverage verdict with no unmatched_terms",
                "service.coverage.decide_coverage returns 'unanchored' only with a "
                "non-empty unmatched list; restore that invariant or teach "
                "coverage_refusal what the new pair means",
            )
        )
    found = (state.get("fuzzy_found") or {}).values()
    near = {
        term: listing
        for term in unmatched
        if (listing := near_listing(term, found)) is not None
    }
    return decline_note(unmatched, near), decline_reason(unmatched)


def set_declined_answer_of_record(state: dict[str, Any]) -> bool:
    """Set the declining answer of record on `state`, if this run declines.

    The answer of record still exists; it just recommends nothing. Leaving it
    unset would raise out of `ProductDiscoveryAgent._response` as a 503, which
    is the fail-closed pipeline signal Lab 3 teaches and a different fact from
    a request the catalog cannot anchor.

    Args:
        state: The active run state.

    Returns:
        Whether the declining answer was written.
    """
    refusal = coverage_refusal(state)
    if refusal is None:
        return False
    answer, reason = refusal
    state["answer_of_record"] = {
        "answer": answer,
        "citations": [],
        "recommendations": [],
        "usage": {},
        "outcome": "declined",
        "decline_reason": reason,
    }
    return True


def _excluded_inherited_products(
    state: dict[str, Any], product_ids: list[int]
) -> list[int]:
    """Recheck inherited identities with Aurora's current filter predicate."""
    inherited = [
        item for item in product_ids if item in state.get("context_product_ids", [])
    ]
    if not inherited:
        return []
    with connect() as connection:
        rows = connection.execute(
            f"""SELECT d.product_id FROM {search_schema()}.product_listing_view d
               WHERE d.product_id = ANY(%s::bigint[])
                 AND {search_schema()}.matches_filters(d, %s::jsonb)""",
            (
                inherited,
                json.dumps(_split_limits(state["base_filters"])[0].as_sql_json()),
            ),
        ).fetchall()
    eligible = {row["product_id"] for row in rows}
    excluded = [item for item in inherited if item not in eligible]
    for item in excluded:
        state["products"].pop(item, None)
    return excluded


def set_unsupported_answer_of_record(
    state: dict[str, Any], decline: SynthesisDeclined | None = None
) -> None:
    """Set a refusal as the answer of record, with no recommendation cards.

    Writes `state["answer_of_record"]`; `persist_completed_run` saves it later.
    """
    reason = decline.review.reason if decline else "no_supported_catalog_answer"
    unmet = decline.review.unmet_requirements if decline else []
    note = {
        "unsupported_requirements": (
            "The available product sources do not establish the requirements or "
            "compatibility in this request. No product is recommended."
        ),
        "insufficient_evidence": (
            "The available sources do not provide enough detail to answer this "
            "request. Try asking about a specific product feature."
        ),
        "unrelated_request": (
            "Mosaic can help with catalog products, their specifications and "
            "reviews. This request needs information outside those sources."
        ),
    }.get(reason, "I could not answer this request from the available catalog sources.")
    if unmet and reason in {"unsupported_requirements", "insufficient_evidence"}:
        gaps = "; ".join(" ".join(item.split()) for item in unmet)
        note = (
            f"The retrieved sources do not establish {gaps}. No product is recommended."
        )
    state["answer_of_record"] = {
        "answer": with_limit_notes(note, _reported_limits(state)),
        "citations": [],
        "recommendations": [],
        "usage": {
            **decline.usage,
            "answerability": decline.review.model_dump(),
        }
        if decline
        else {},
        "outcome": "declined",
        "decline_reason": reason,
    }


def set_no_results_answer_of_record(state: dict[str, Any]) -> bool:
    """Set the no-matching-products answer of record after completed empty searches.

    Writes `state["answer_of_record"]` and returns True; returns False, writing
    nothing, when a search failed or found products, so a dependency failure stays
    visible.
    """
    searches = state["searches"]
    attempts = [step for step in state["trace"] if step["tool"] == "search_products"]
    if (
        not searches
        or state["products"]
        or len(attempts) != len(searches)
        or any(step.get("outcome") != "success" for step in attempts)
        or any(search["product_ids"] for search in searches)
    ):
        return False
    state["answer_of_record"] = {
        "answer": with_limit_notes(
            "I could not find products matching this request with the current "
            "search filters. Try changing a filter or describing what you need "
            "differently.",
            _reported_limits(state),
        ),
        "citations": [],
        "recommendations": [],
        "usage": {},
        "outcome": "declined",
        "decline_reason": "no_matching_products",
    }
    return True


def _synthesis_question(state: dict[str, Any]) -> str:
    """Keep the current request authoritative even if a tool rewrites it."""
    question = state["question"]
    previous = state.get("previous_question")
    memory = state.get("_memory_prompt_context")
    if previous or memory:
        context = {"current_request": question}
        if previous:
            context["previous_request_for_reference_resolution_only"] = previous
        if memory:
            context["memory_context_for_preferences_only"] = memory
        return json.dumps(context)
    return question


@tool
def synthesize_cited_answer(
    question: str,
    product_ids: list[int],
) -> dict[str, Any]:
    """Create the answer of record from authorized products and fresh evidence.

    Call this last. It invokes the configured citation model with only the
    selected product revisions, rejects citations outside that set, applies
    deterministic claim checks, and persists the answer and citation links.

    Args:
        question: The user's product question.
        product_ids: One to six product IDs from the current retrieval or
            previous grounded answer.

    Returns:
        The citation-bounded answer of record.
    """
    started = perf_counter()
    state = _state()
    unique_ids = list(dict.fromkeys(product_ids))
    if state["answer_of_record"] is not None:
        record = state["answer_of_record"]
        return {
            "ok": True,
            "answer": record["answer"],
            "citations": [citation.model_dump() for citation in record["citations"]],
        }
    retry_ids = state.get("synthesis_retry_product_ids")
    if retry_ids and set(unique_ids) != set(retry_ids):
        return _failure(
            "A draft failed citation checks; changing products cannot repair that draft.",
            f"Retry synthesis with the same product IDs {retry_ids} and correct the cited claims.",
        )
    if set_declined_answer_of_record(state):
        # Checked before the product bounds, because which products the model
        # chose cannot matter: every search this turn named something the
        # catalog does not carry, so no selection of them is grounded.
        record = state["answer_of_record"]
        _append_trace_step(
            "synthesize_cited_answer",
            {"question": question, "product_ids": unique_ids},
            started,
            result_count=0,
            detail=(
                "Recommendation refused; every search this turn came back "
                f"unanchored ({record['decline_reason']})."
            ),
            outcome="denied",
        )
        return {"ok": True, "answer": record["answer"], "citations": []}
    if not SYNTHESIS_PRODUCT_COUNT[0] <= len(unique_ids) <= SYNTHESIS_PRODUCT_COUNT[1]:
        return _failure(
            "synthesis requires one to six distinct products",
            "select the strongest products returned by search_products.",
        )
    unknown = [item for item in unique_ids if item not in state["products"]]
    if unknown:
        return _failure(
            f"products are outside this turn's authorized scope: {unknown}",
            "synthesize from the current retrieval or previous grounded answer.",
        )
    excluded = _excluded_inherited_products(state, unique_ids)
    if excluded:
        _append_trace_step(
            "synthesize_cited_answer",
            {"question": question, "product_ids": unique_ids},
            started,
            result_count=0,
            detail=f"Inherited products fail current filters: {excluded}.",
            outcome="denied",
        )
        return _failure(
            f"previously recommended products fail the current filters: {excluded}",
            "call search_products with the current filters and choose eligible products.",
        )
    products = [state["products"][item] for item in unique_ids]
    explanations = [
        step
        for step in state["trace"]
        if step["tool"] == "explain_retrieval"
        and step.get("outcome", "success") == "success"
    ]
    if state["searches"] and len(explanations) != 1:
        _append_trace_step(
            "synthesize_cited_answer",
            {"question": question, "product_ids": unique_ids},
            started,
            result_count=0,
            detail=(
                "Grounded synthesis blocked; exactly one ranking explanation "
                f"is required, found {len(explanations)}."
            ),
            outcome="denied",
        )
        return _failure(
            "newly retrieved products do not have exactly one ranking explanation",
            "call explain_retrieval once with the strongest search_event_id "
            "before synthesis.",
        )
    if len(unique_ids) > 1 and not _comparison_covers(state, unique_ids):
        _append_trace_step(
            "synthesize_cited_answer",
            {"question": question, "product_ids": unique_ids},
            started,
            result_count=0,
            detail="Grounded synthesis blocked; products were not compared.",
            outcome="denied",
        )
        return _failure(
            "selected products were not compared in this run",
            "call compare_products with every selected product before synthesis.",
        )
    missing_evidence = [
        product_id
        for product_id in unique_ids
        if not state["evidence_by_product"].get(product_id)
    ]
    if missing_evidence:
        _append_trace_step(
            "synthesize_cited_answer",
            {"question": question, "product_ids": unique_ids},
            started,
            result_count=0,
            detail=f"Grounded synthesis blocked; missing evidence for {missing_evidence}.",
            outcome="denied",
        )
        return _failure(
            f"products lack retrieved evidence: {missing_evidence}",
            "call get_product_evidence for every product before synthesis.",
        )
    products, left_out = without_repeated_listings(products)
    agent_lead = products[0]
    products, promoted = lead_with_better_rated(state["question"], products)
    evidence = _evidence_for_products(
        state, [product.product_id for product in products]
    )
    try:
        answer, citations, usage = synthesize_answer(
            _synthesis_question(state),
            products,
            evidence,
            limits=_reported_limits(state),
            current_request=state["question"],
            earlier_refusals=state.get("synthesis_refusals", ()),
            previous_answer=state.get("previous_answer"),
        )
    except SynthesisDeclined as decline:
        set_unsupported_answer_of_record(state, decline)
        _append_trace_step(
            "synthesize_cited_answer",
            {"question": state["question"], "product_ids": unique_ids},
            started,
            result_count=0,
            outcome="denied",
            detail=f"Answerability review declined: {decline.review.reason}.",
        )
        return {
            "ok": True,
            "answer": state["answer_of_record"]["answer"],
            "citations": [],
        }
    except PartlySupportedSelection as partial:
        # An earlier refused draft pinned its products; this verdict asks for fewer.
        state.pop("synthesis_retry_product_ids", None)
        _append_trace_step(
            "synthesize_cited_answer",
            {"question": question, "product_ids": unique_ids},
            started,
            result_count=0,
            detail=f"Answerability review refused products {partial.unsupported}: {partial}",
            outcome="denied",
        )
        return _failure(
            str(partial),
            f"Call synthesize_cited_answer again with only product IDs {partial.supported}; "
            f"do not recommend products {partial.unsupported}.",
        )
    except Exception as error:
        stopping = _stopping_error(
            "synthesize_cited_answer",
            {"question": question, "product_ids": unique_ids},
            started,
            error,
        )
        if stopping is error:
            raise
        if stopping is not None:
            raise stopping from error
        logger.warning(
            "synthesize_cited_answer failed: error_type=%s", type(error).__name__
        )
        # The application's own check errors name the rule and the offending IDs
        # or sentence, so the trace says which check failed, not just its type.
        named = isinstance(error, ANSWER_CHECK_ERRORS)
        _append_trace_step(
            "synthesize_cited_answer",
            {"question": question, "product_ids": unique_ids},
            started,
            detail=(
                f"Synthesis failed with {type(error).__name__}: {error}"
                if named
                else f"Synthesis failed with {type(error).__name__}."
            ),
            outcome="error",
            refused=named,
        )
        if isinstance(error, (SynthesisOutputError, SynthesisTruncated)):
            state["synthesis_retry_product_ids"] = unique_ids
            # The next draft, by the model or the controller fallback, is told why.
            state.setdefault("synthesis_refusals", []).append(str(error))
            return _failure(
                f"The draft failed evidence checks: {error}",
                f"Keep the same product IDs {unique_ids}; retry synthesis to repair the cited claims, not the selection.",
            )
        return _failure(
            f"synthesis failed with {type(error).__name__}",
            "retry with the same product IDs after checking the evidence and model service.",
        )

    state["answer_of_record"] = {
        "answer": answer,
        "citations": citations,
        "recommendations": recommendations_in_answer_order(answer, products, citations),
        "usage": usage,
    }
    detail = f"Validated and persisted {len(citations)} source citation(s)."
    detail += _left_out_note(left_out) + _lead_note(agent_lead, promoted, products)
    _append_trace_step(
        "synthesize_cited_answer",
        {"question": question, "product_ids": unique_ids},
        started,
        result_count=len(citations),
        detail=detail,
    )
    return {
        "ok": True,
        "answer": answer,
        "citations": [citation.model_dump() for citation in citations],
    }


def _fallback_product_ids(state: dict[str, Any]) -> list[int]:
    """Choose a bounded shortlist from explicit comparison or search order."""
    for step in reversed(state["trace"]):
        compared = list((step.get("arguments") or {}).get("product_ids", []))
        if (
            step["tool"] == "compare_products"
            and step.get("outcome", "success") == "success"
            and 2 <= len(compared) <= 4
            and all(product_id in state["products"] for product_id in compared)
        ):
            return compared

    limit = max(1, min(state["result_limit"], 4))
    leading = [search.get("product_ids", [])[:2] for search in state["searches"]]
    # Every search's first product is kept before any search's second, so a setup's third
    # need survives the limit; the shortlist still reads in search order.
    by_rank = dict.fromkeys(
        ids[rank] for rank in range(2) for ids in leading if len(ids) > rank
    )
    kept = set(list(by_rank)[:limit])
    selected = [
        product_id
        for product_id in dict.fromkeys(i for ids in leading for i in ids)
        if product_id in kept
    ]
    if not selected:
        # Only products no *successful* search produced remain here: on a
        # follow-up whose every search failed, these are the previous turn's.
        # Recommending one is how an out-of-budget product survived a tightened
        # request, so the recovery path declines to reach for them and the
        # finalizer below fails closed instead.
        selected.extend(
            product_id
            for product_id in state["products"]
            if not _retrieval_attempted(state)
        )
    return selected[:limit]


class StepIncomplete(RuntimeError):
    """A step an answer with sources needs did not complete, so no draft exists."""


class ProductsExcluded(RuntimeError):
    """Products from the earlier answer fail this request's current filters."""


def run_controller_fallback(question: str) -> None:
    """Complete missing grounded steps and label them as controller-owned.

    Writes: the steps it runs append to the run's trace, and the final step may set the
    answer of record.
    """
    token = _TRACE_ORIGIN.set("controller_fallback")
    try:
        _fill_missing_steps_then_finalize(question)
    finally:
        _TRACE_ORIGIN.reset(token)


def _fill_missing_steps_then_finalize(question: str) -> None:
    """Complete missing compare/evidence steps over retrieved products only."""
    state = _state()
    product_ids = _fallback_product_ids(state)
    if not product_ids:
        raise StepIncomplete("No retrieved products are available for synthesis")

    if len(product_ids) > 1 and not _comparison_covers(state, product_ids):
        result = compare_products(product_ids)
        if not result.get("ok"):
            raise StepIncomplete(result["error"])
    for product_id in product_ids:
        if state["evidence_by_product"].get(product_id):
            continue
        result = get_product_evidence(product_id, question)
        if not result.get("ok"):
            raise StepIncomplete(result["error"])
    if any(
        not state["evidence_by_product"].get(product_id) for product_id in product_ids
    ):
        raise StepIncomplete(
            "No retrieved evidence is available for every selected product"
        )
    if state["searches"] and not any(
        step["tool"] == "explain_retrieval"
        and step.get("outcome", "success") == "success"
        for step in state["trace"]
    ):
        search_event_ids = state.get("search_event_ids") or []
        if not search_event_ids:
            raise StepIncomplete(
                "No retrieval event is available for ranking explanation"
            )
        result = explain_retrieval(str(search_event_ids[0]))
        if not result.get("ok"):
            raise StepIncomplete(result["error"])
    finalize_retrieved_answer(question, product_ids=product_ids)


def finalize_retrieved_answer(
    question: str,
    *,
    product_ids: list[int] | None = None,
) -> None:
    """Create the citation-bounded answer after model orchestration stops."""
    started = perf_counter()
    state = _state()
    if state["answer_of_record"] is not None:
        return
    selected_ids = (
        product_ids
        or state.get("synthesis_retry_product_ids")
        or [
            product_id
            for product_id in state["evidence_by_product"]
            if product_id in state["products"]
        ][: min(state["result_limit"], 4)]
    )
    # Controller recovery must obey the same current-turn scope as the model.
    #
    # The rule: once this turn has attempted a retrieval, only what a successful
    # search returned may be recommended. A turn that never searched is a
    # genuine follow-up about the products already in hand, and those stay
    # citable; a turn that searched and came back empty has no eligible product,
    # which is an answer the participant can act on rather than a stale one
    # dressed as fresh.
    if _retrieval_attempted(state):
        retrieved = _retrieved_product_ids(state)
        selected_ids = [
            product_id for product_id in selected_ids if product_id in retrieved
        ]
    excluded = _excluded_inherited_products(state, selected_ids)
    if excluded:
        raise ProductsExcluded(
            f"Previously recommended products fail the current filters: {excluded}; "
            "call search_products with the current filters and choose eligible products."
        )
    products = [state["products"][product_id] for product_id in selected_ids]
    if not products:
        raise StepIncomplete("No retrieved products are available for synthesis")
    selected_ids = [product.product_id for product in products]
    if len(selected_ids) > 1 and not _comparison_covers(state, selected_ids):
        raise StepIncomplete(
            "Retrieved products were not compared before grounded synthesis"
        )
    evidence = _evidence_for_products(state, selected_ids)
    if not evidence:
        raise StepIncomplete(
            "No retrieved evidence is available for grounded synthesis"
        )

    products, left_out = without_repeated_listings(products)
    agent_lead = products[0]
    products, promoted = lead_with_better_rated(state["question"], products)
    try:
        products, (answer, citations, usage) = _synthesize_supported(
            state, products, started
        )
    except SynthesisDeclined as decline:
        set_unsupported_answer_of_record(state, decline)
        _append_trace_step(
            "synthesize_cited_answer",
            {"question": state["question"], "product_ids": selected_ids},
            started,
            result_count=0,
            outcome="denied",
            detail=f"Answerability review declined: {decline.review.reason}.",
            origin="controller_fallback",
        )
        return
    selected_ids = [product.product_id for product in products]
    state["answer_of_record"] = {
        "answer": answer,
        "citations": citations,
        "recommendations": recommendations_in_answer_order(answer, products, citations),
        "usage": usage,
    }
    _append_trace_step(
        "synthesize_cited_answer",
        {
            "question": question,
            "product_ids": selected_ids,
        },
        started,
        result_count=len(citations),
        detail=(
            "Citation-bounded synthesis after model orchestration completed without "
            "calling its required final tool."
            + _left_out_note(left_out)
            + _lead_note(agent_lead, promoted, products)
        ),
        origin="controller_fallback",
    )


def _left_out_note(left_out: list[ProductSummary]) -> str:
    """The step's account of listings left out as repeats of a recommended product."""
    return "".join(
        f" Left out {reference_name(product)}: another listing of the {product.brand}"
        f" {product.model}, ranked lower by its search."
        for product in left_out
    )


def _lead_note(
    agent_lead: ProductSummary,
    promoted: ProductSummary | None,
    products: list[ProductSummary],
) -> str:
    """The step's account of a lead the rating rule changed, or nothing."""
    if promoted is None or not products or products[0] is not promoted:
        return ""
    return (
        f" {reference_name(promoted)} ({promoted.rating:.1f} stars) leads instead of"
        f" {reference_name(agent_lead)} ({agent_lead.rating:.1f} stars), the agent's"
        f" first pick, rated at least {LEAD_STAR_GAP:g} star lower than a pick of"
        " the same kind."
    )


def _synthesize_supported(
    state: dict[str, Any], products: list[ProductSummary], started: float
) -> tuple[list[ProductSummary], tuple[str, list[Any], dict[str, Any]]]:
    """Synthesize, narrowing once to the products the answerability review supports.

    The narrowed products are reviewed again in full; a second partial verdict
    raises, so a product the review refused is never recommended.
    """

    def synthesize(selection: list[ProductSummary]):
        return synthesize_answer(
            _synthesis_question(state),
            selection,
            _evidence_for_products(state, [p.product_id for p in selection]),
            limits=_reported_limits(state),
            current_request=state["question"],
            earlier_refusals=state.get("synthesis_refusals", ()),
            previous_answer=state.get("previous_answer"),
        )

    try:
        return products, synthesize(products)
    except PartlySupportedSelection as partial:
        _append_trace_step(
            "synthesize_cited_answer",
            {
                "question": state["question"],
                "product_ids": [p.product_id for p in products],
            },
            started,
            result_count=0,
            detail=f"Answerability review refused products {partial.unsupported}: {partial}",
            outcome="denied",
            origin="controller_fallback",
        )
        kept = [p for p in products if p.product_id in partial.supported]
    return kept, synthesize(kept)


def _evidence_for_products(
    state: dict[str, Any],
    product_ids: list[int],
) -> list[Any]:
    """Return evidence in product order with stable evidence-ID ordering."""
    return [
        state["evidence"][evidence_id]
        for product_id in product_ids
        for evidence_id in sorted(state["evidence_by_product"].get(product_id, []))
    ]


def _comparison_covers(state: dict[str, Any], product_ids: list[int]) -> bool:
    """True when one successful comparison contains every selected product."""
    selected = set(product_ids)
    return any(
        step["tool"] == "compare_products"
        and step.get("outcome", "success") == "success"
        and selected <= set((step.get("arguments") or {}).get("product_ids", []))
        for step in state["trace"]
    )


def _search_with_telemetry(request: SearchRequest):
    """Use the injected retrieval-service seam, then append telemetry."""
    if gateway_tools.gateway_url():
        return SearchResponse.model_validate(
            gateway_tools.call_tool(
                "search_products",
                {"request": request.model_dump(mode="json", exclude_none=True)},
            )
        )
    return search_with_telemetry(
        request,
        search=get_retrieval_service().search,
    )


def _gateway_scope(state: dict[str, Any], product_id: int) -> UUID:
    """Resolve a persisted grant already owned by this turn before remote evidence."""
    from service.retrieval_scope import (
        ScopeViolation,
        assert_products_in_retrieval_scope,
    )

    scopes = (
        state["search_event_ids"]
        if state["searches"]
        else state.get("context_search_event_ids", [])
    )
    for scope in scopes:
        try:
            assert_products_in_retrieval_scope(scope, [product_id])
            return scope
        except ScopeViolation:
            continue
    raise RuntimeError(
        "Gateway evidence rule: no owned retrieval grants this product; run a new search."
    )


TOOL_FUNCTIONS = (
    search_products,
    get_product_evidence,
    compare_products,
    explain_retrieval,
    synthesize_cited_answer,
)


def _persisted_intent(
    state: dict[str, Any],
    record: dict[str, Any] | None,
    plan: list[dict[str, Any]],
    usage: dict[str, Any],
) -> dict[str, Any]:
    """Build the server-owned scope needed to authorize a later follow-up."""
    from service.lab_validation_receipt import application_digest

    return {
        "plan": plan,
        "memory": state.get("memory", {}),
        "search_event_ids": [str(value) for value in state["search_event_ids"]],
        "context_search_event_ids": [
            str(value) for value in state.get("context_search_event_ids", [])
        ],
        "context_product_ids": state.get("context_product_ids", []),
        "execution_path": state.get("execution_path", "full_retrieval"),
        # Read by the Lab 3 completion proof and the telemetry contract. A run
        # with no answer of record has no outcome to report, which is a third
        # state and not a quiet "grounded".
        "outcome": record.get("outcome", "grounded") if record else None,
        "decline_reason": record.get("decline_reason") if record else None,
        "selected_products": (
            [product.model_dump(mode="json") for product in record["recommendations"]]
            if record
            else []
        ),
        "retrieved_evidence": [
            item.model_dump(mode="json") for item in state.get("evidence", {}).values()
        ],
        "usage": usage,
        "telemetry": state.get("telemetry", {}),
        # Read by the Lab 3 completion proof: a run counts only for the code
        # that made it, which a later edit and deploy replaces.
        "application_sha256": application_digest(),
    }


def persist_completed_run(
    state: dict[str, Any],
    *,
    usage: dict[str, Any],
    error_type: str | None = None,
) -> None:
    from datetime import UTC, datetime

    record = state["answer_of_record"]
    plan = [
        {
            "query": item["query"],
            "filters": item["filters"].model_dump(),
            "purpose": item["purpose"],
        }
        for item in state["searches"]
    ]
    persisted_usage = {"strands": usage}
    if record:
        persisted_usage["synthesis"] = record["usage"]
    if error_type:
        persisted_usage["error_type"] = error_type
    status = "completed" if record is not None else "failed"
    duration_ms = round(
        (perf_counter() - state.get("_started_monotonic", perf_counter())) * 1_000
    )
    state["telemetry"] = {
        "status": status,
        "completed_at": datetime.now(UTC).isoformat(),
        "duration_ms": duration_ms,
        "trace_id": state.get("trace_id"),
        "span_id": state.get("span_id"),
    }
    with connect() as connection:
        if state["search_event_ids"]:
            connection.execute(
                """
                UPDATE mosaic.search_event
                SET agent_turn_id = %s
                WHERE search_event_id = ANY (%s::uuid[])
                """,
                (state["agent_turn_id"], state["search_event_ids"]),
            )
        # The turn carries the assistant's answer and the plan that produced it.
        connection.execute(
            """
            UPDATE mosaic.agent_turn
            SET assistant_message = %s,
                extracted_intent = %s::jsonb
            WHERE agent_turn_id = %s
            """,
            (
                record["answer"] if record else None,
                json.dumps(
                    _persisted_intent(
                        state,
                        record,
                        plan,
                        persisted_usage,
                    ),
                    default=str,
                ),
                state["agent_turn_id"],
            ),
        )
        # Every tool call is audited against its registered contract. Citations
        # ride along on the synthesis event rather than a separate table: they
        # are that tool's output, and duplicating them would allow the audit and
        # the answer to disagree.
        with connection.cursor() as cursor:
            cursor.executemany(
                """
                INSERT INTO mosaic.agent_tool_event (
                    agent_turn_id, search_event_id, tool_name, tool_version,
                    outcome, execution_origin, input_payload, output_payload,
                    duration_ms
                )
                VALUES (
                    %(agent_turn_id)s, %(search_event_id)s, %(tool_name)s, '1.0',
                    %(outcome)s, %(execution_origin)s, %(input_payload)s::jsonb,
                    %(output_payload)s::jsonb, %(duration_ms)s
                )
                """,
                [
                    {
                        "agent_turn_id": state["agent_turn_id"],
                        "search_event_id": step.get("search_event_id"),
                        "tool_name": step["tool"],
                        "outcome": step.get("outcome", "success"),
                        "execution_origin": step.get("origin", "model"),
                        "input_payload": json.dumps(
                            step.get("arguments") or {}, default=str
                        ),
                        "output_payload": json.dumps(
                            {
                                "sequence": sequence,
                                "detail": step["detail"],
                                "result_count": step.get("result_count"),
                                "route": step.get("route"),
                                "search_sql_sha256": step.get("search_sql_sha256"),
                                "refused": step.get("refused", False),
                                "citations": (
                                    [
                                        citation.model_dump()
                                        for citation in record["citations"]
                                    ]
                                    if record
                                    and step["tool"] == "synthesize_cited_answer"
                                    and step.get("outcome", "success") == "success"
                                    else None
                                ),
                            },
                            default=str,
                        ),
                        "duration_ms": round(step.get("latency_ms") or 0),
                    }
                    for sequence, step in enumerate(state["trace"], start=1)
                ],
            )
        connection.commit()
