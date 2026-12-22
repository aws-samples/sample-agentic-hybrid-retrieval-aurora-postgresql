"""A saved answer may reorder synthesis inputs without changing its product scope."""

from contextlib import contextmanager
from unittest.mock import MagicMock
from uuid import uuid4

import pytest
from test_synthesis_claims import product

from service import agent_tools
from service.models import AgentConversationContext


@pytest.fixture
def saved_answer(monkeypatch):
    session_id, run_id, search_id = uuid4(), uuid4(), uuid4()
    products = {
        i: product(product_id=i, title=f"Headphone {i}", model=f"HP-{i}")
        for i in (1, 2, 3)
    }
    identities = [
        {key: getattr(products[i], key) for key in ("product_id", "title", "model")}
        for i in (2, 1, 3)
    ]
    row = {
        "agent_session_id": session_id,
        "user_message": "Headphones for clear calls",
        "assistant_message": "Headphone 2 is my first pick [2].",
        "input_payload": {"product_ids": [1, 2, 3]},
        "extracted_intent": {
            "selected_products": [
                products[i].model_dump(mode="json") for i in (2, 1, 3)
            ],
            "search_event_ids": [str(search_id)],
        },
    }
    connection = MagicMock()
    connection.execute.return_value.fetchone.return_value = row
    connection.execute.return_value.fetchall.side_effect = [
        [{"search_event_id": search_id}],
        # Listing 4 is a second listing the answer step can receive and leave out.
        [{"product_id": i} for i in (1, 2, 3, 4)],
    ]

    @contextmanager
    def connect():
        yield connection

    hydrate = MagicMock(side_effect=lambda ids: [products[i] for i in ids])
    monkeypatch.setattr(agent_tools, "connect", connect)
    monkeypatch.setattr(agent_tools, "get_product_summaries", hydrate)
    monkeypatch.setattr(
        agent_tools,
        "signals_from_receipt",
        lambda receipt: {"product_id": receipt["product_id"]},
    )
    context = AgentConversationContext(
        previous_agent_run_id=run_id,
        previous_question=row["user_message"],
        recommendations=identities,
    )
    return context, row, hydrate


@pytest.mark.parametrize("selection_order", [[1, 2, 3], [3, 1, 2], [2, 1, 3]])
def test_followup_preserves_answer_order_independent_of_synthesis_order(
    saved_answer, selection_order
):
    context, row, hydrate = saved_answer
    row["input_payload"]["product_ids"] = selection_order
    session_id, products, events, previous = agent_tools._load_conversation_context(
        context
    )
    assert session_id == row["agent_session_id"]
    assert [item.product_id for item in products] == [2, 1, 3]
    assert len(events) == 1
    assert previous == {"text": row["assistant_message"], "first_product_id": 2}
    hydrate.assert_called_once_with([2, 1, 3])


def test_followup_accepts_an_answer_that_left_out_a_repeated_listing(saved_answer):
    """The answer step keeps one listing per product; its recorded input keeps them all."""
    context, row, hydrate = saved_answer
    row["input_payload"]["product_ids"] = [1, 2, 3, 4]

    _, products, _, _ = agent_tools._load_conversation_context(context)

    assert [item.product_id for item in products] == [2, 1, 3]
    hydrate.assert_called_once_with([2, 1, 3])


@pytest.mark.parametrize(
    "change",
    [
        "missing",
        "extra",
        "duplicate",
        "reordered",
        "renamed",
        "left_out_listing",
        "unsaved_answer_subset",
        "scope_changed",
    ],
)
def test_followup_rejects_changed_answer_or_scope_before_hydrating(
    saved_answer, change
):
    context, row, hydrate = saved_answer
    if change == "missing":
        context.recommendations.pop()
    elif change == "extra":
        context.recommendations.append(
            context.recommendations[0].model_copy(update={"product_id": 99})
        )
    elif change == "duplicate":
        context.recommendations.append(context.recommendations[0])
    elif change == "reordered":
        context.recommendations.reverse()
    elif change == "renamed":
        context.recommendations[0].title = "A different product"
    elif change == "left_out_listing":
        row["input_payload"]["product_ids"] = [1, 2, 3, 4]
        context.recommendations[-1] = context.recommendations[-1].model_copy(
            update={"product_id": 4}
        )
    elif change == "unsaved_answer_subset":
        row["input_payload"]["product_ids"] = [1, 2, 3, 4]
        del row["extracted_intent"]["selected_products"]
    else:
        row["input_payload"]["product_ids"] = [1, 2, 99]
    with pytest.raises(agent_tools.ConversationContextError):
        agent_tools._load_conversation_context(context)
    hydrate.assert_not_called()


def test_followup_keeps_long_source_titles_and_an_unspecified_model(saved_answer):
    context, row, hydrate = saved_answer
    identities = [item.model_dump() for item in context.recommendations]
    identities[0].update(title="Original listing title " * 20, model="")
    row["extracted_intent"]["selected_products"][0].update(identities[0])
    context = AgentConversationContext.model_validate(
        {**context.model_dump(), "recommendations": identities}
    )
    hydrate.side_effect = None
    hydrate.return_value = [product(**identity) for identity in identities]

    _, products, _, _ = agent_tools._load_conversation_context(context)

    assert products[0].title == identities[0]["title"]
    assert products[0].model == ""


def test_legacy_scope_does_not_supply_a_previous_first_pick(saved_answer):
    context, row, _ = saved_answer
    del row["extracted_intent"]["selected_products"]
    row["input_payload"]["product_ids"] = [2, 1, 3]

    _, products, _, previous = agent_tools._load_conversation_context(context)

    assert [p.product_id for p in products] == [2, 1, 3]
    assert previous["first_product_id"] is None


def test_followup_reports_a_catalog_change_without_reusing_an_old_product(saved_answer):
    context, _, hydrate = saved_answer
    hydrate.side_effect = KeyError("Product identity is outside the selected catalog")

    with pytest.raises(agent_tools.ConversationContextError, match="another catalog"):
        agent_tools._load_conversation_context(context)


def test_a_followup_to_an_answer_with_more_picks_than_a_followup_carries(saved_answer):
    """An answer may hold six products; a follow-up names its first four."""
    context, row, hydrate = saved_answer
    products = {
        i: product(product_id=i, title=f"Headphone {i}", model=f"HP-{i}")
        for i in range(1, 6)
    }
    hydrate.side_effect = lambda ids: [products[i] for i in ids]
    row["input_payload"]["product_ids"] = list(products)
    row["extracted_intent"]["selected_products"] = [
        item.model_dump(mode="json") for item in products.values()
    ]
    context = AgentConversationContext(
        previous_agent_run_id=context.previous_agent_run_id,
        previous_question=context.previous_question,
        recommendations=[
            {key: getattr(products[i], key) for key in ("product_id", "title", "model")}
            for i in range(1, 5)
        ],
    )

    _, loaded, _, _ = agent_tools._load_conversation_context(context)
    assert [item.product_id for item in loaded] == [1, 2, 3, 4]

    short = context.model_copy(update={"recommendations": context.recommendations[:3]})
    with pytest.raises(agent_tools.ConversationContextError, match="identities"):
        agent_tools._load_conversation_context(short)


def test_the_fallback_shortlist_keeps_a_product_from_every_search():
    """Alex's setup searches headphones, a monitor and a chair; the chair must survive."""
    state = {
        "searches": [
            {"product_ids": [1, 2]},
            {"product_ids": [3, 4]},
            {"product_ids": [5, 6]},
        ],
        "trace": [],
        "products": dict.fromkeys(range(1, 7)),
        "result_limit": 6,
    }
    assert agent_tools._fallback_product_ids(state) == [1, 2, 3, 5]
    state["searches"].pop()
    assert agent_tools._fallback_product_ids(state) == [1, 2, 3, 4]


def test_a_narrowed_selection_is_accepted_after_an_earlier_refused_draft(monkeypatch):
    from service.answerability import PartlySupportedSelection
    from service.synthesis import SynthesisOutputError

    outcomes = [
        SynthesisOutputError("an unsupported figure"),
        PartlySupportedSelection([1], [2]),
    ]
    attempted = []

    def synthesize(_question, products, _evidence, **_kwargs):
        attempted.append([item.product_id for item in products])
        if outcomes:
            raise outcomes.pop(0)
        return "Answer [1].", [], {}

    monkeypatch.setattr(agent_tools, "synthesize_answer", synthesize)
    products = {
        i: product(product_id=i, title=f"Headphone {i}", model=f"HP-{i}")
        for i in (1, 2)
    }
    state = {
        "answer_of_record": None,
        "trace": [{"tool": "compare_products", "arguments": {"product_ids": [1, 2]}}],
        "products": products,
        "searches": [],
        "evidence": {8: None, 9: None},
        "evidence_by_product": {1: [9], 2: [8]},
        "question": "Which one has clear calls?",
        "context_product_ids": [],
    }
    with agent_tools.bind_run(state):
        call = agent_tools.synthesize_cited_answer._tool_func
        for ids in ([1, 2], [1, 2], [1]):
            call("Which one has clear calls?", ids)

    assert attempted[-1] == [1]
    assert state["answer_of_record"] is not None
