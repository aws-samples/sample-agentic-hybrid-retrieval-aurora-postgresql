"""Lab state and completion proof: the three proofs house rule 7 requires.

1. Red at birth -- `set_lab_state(solved=False)` on a copy of the two seam files
   makes the proof report `source_state == "broken"`.
2. Independence -- editing an unrelated service file in that same copy leaves
   `source_state` alone.
3. Witness -- the literal check counts each lab ships, so a proof that silently
   stopped evaluating a lab cannot read green.

Aurora is not reachable from a plain test run, so the database reads are driven
by a fake connection that answers the real queries. The retrieval path is the
production `service.telemetry.search_with_telemetry` seam, substituted with a
canned `SearchResponse` rather than reimplemented.
"""

from __future__ import annotations

import hashlib
import json
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from shutil import copy2
from uuid import UUID, uuid4

import psycopg
import pytest

from scripts.lab_state import (
    LABS,
    REPO,
    lab_source_is_repaired,
    set_lab_state,
)
from service import lab_proof
from service.agent_deploys import record_deploy
from service.models import (
    ProductSummary,
    RankSignal,
    ResultSignals,
    RetrievalDiagnostics,
    RetrievalProfile,
    SearchResponse,
)
from service.participant_commands import (
    APPLY_SQL,
    DEPLOY_AGENT,
    VERIFY_AGENT,
    advance_command,
    start_command,
)
from service.scorecard import retrieval_scorecard
from service.search_sql import APPLIED_SQL_LABEL

INDEPENDENT_FILE = "service/catalog.py"
AGENT_RUN_ID = UUID("5e0c2b9a-1f2d-4c3b-8a7e-0d1c2b3a4f56")
SESSION_ID = UUID("11111111-2222-3333-4444-555555555555")

SOLVED_LAB_1_DEFINITION = (REPO / LABS[1][0]).read_text()
BROKEN_LAB_1_DEFINITION = """
    CREATE FUNCTION mosaic_search.search_hybrid_rrf(...) AS $$
    SELECT product_id FROM fts
    $$
"""


def _entered(
    repo: Path,
    lab: int,
    *,
    completed: bool = True,
    at: str = "2026-09-28T10:00:00+00:00",
) -> None:
    record = {"version": 1, "lab": lab, "steps": {"fault": {"state": "done"}}}
    if completed:
        record["completed_at"] = at
    path = repo / ".local" / f"lab-{lab}" / "start.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(record))


@pytest.fixture
def lab_repo(tmp_path: Path) -> Path:
    """A copy of both lab seam files plus one file no lab owns."""
    relative_paths = {definition[0] for definition in LABS.values()}
    for relative_path in relative_paths | {INDEPENDENT_FILE}:
        destination = tmp_path / relative_path
        destination.parent.mkdir(parents=True, exist_ok=True)
        copy2(REPO / relative_path, destination)
    return tmp_path


def _save_completion(repo: Path, lab: int) -> Path:
    """A completion receipt as a passing hand-off writes it, for the repo's current lab file."""
    from scripts.lab_entry import completion_binding, completion_path

    path = completion_path(lab, repo)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps(
            {
                "lab": lab,
                "passed_at": "2026-09-28T09:30:00+00:00",
                "checks": ["target found"],
                "search_event_ids": ["event-1"],
                **completion_binding(lab, repo),
            }
        )
    )
    return path


@pytest.fixture(autouse=True)
def entered_checkout(tmp_path_factory, monkeypatch) -> Path:
    """The running checkout, as a participant has it after starting Labs 2 and 3.

    Tests that grade entry itself pass their own `repo`.
    """
    root = tmp_path_factory.mktemp("entered")
    for relative_path in {definition[0] for definition in LABS.values()}:
        destination = root / relative_path
        destination.parent.mkdir(parents=True, exist_ok=True)
        copy2(REPO / relative_path, destination)
    for lab in (2, 3):
        _entered(root, lab, at="2000-01-01T00:00:00+00:00")
    monkeypatch.setattr(lab_proof, "LAB_SOURCE_ROOT", root)
    return root


class _FakeCursor:
    def __init__(self, rows: list[dict]) -> None:
        self._rows = rows

    def fetchone(self):
        return self._rows[0] if self._rows else None

    def fetchall(self):
        return self._rows


class _FakeConnection:
    """Answers the real Aurora queries `lab_proof` issues, by SQL shape."""

    def __init__(
        self,
        *,
        lab_1_definition: str | None = SOLVED_LAB_1_DEFINITION,
        lab_1_error: Exception | None = None,
        rrf_correct: bool = True,
        lab_2_definition: str | None = None,
        turn: dict | None = None,
        searches: list[dict] | None = None,
        tools: list[dict] | None = None,
        applied_sql_note: str | None = None,
        search_digests: dict[str, str | None] | None = None,
        search_digest_error: Exception | None = None,
    ) -> None:
        self.lab_1_definition = lab_1_definition
        self.applied_sql_note = applied_sql_note
        self.search_digests = search_digests or {}
        self.search_digest_error = search_digest_error
        self.lab_1_error = lab_1_error
        self.rrf_correct = rrf_correct
        self.lab_2_definition = (
            lab_2_definition
            if lab_2_definition is not None
            else (REPO / LABS[2][0]).read_text()
        )
        self.turn = turn
        self.searches = searches or []
        self.tools = tools or []
        self.statements: list[str] = []
        self.transactions = 0
        self.candidates = []
        self.followup = None

    @contextmanager
    def transaction(self):
        """Stand in for psycopg's transaction/savepoint context manager."""
        self.transactions += 1
        yield self

    def execute(self, sql: str, params=None) -> _FakeCursor:
        self.statements.append(sql)
        if "obj_description" in sql:
            return _FakeCursor([{"note": self.applied_sql_note}])
        if "search_sql_sha256" in sql:
            if self.search_digest_error is not None:
                raise self.search_digest_error
            return _FakeCursor(
                [
                    {"digest": self.search_digests[event_id]}
                    for event_id in params[0]
                    if event_id in self.search_digests
                ]
            )
        if "created_at > %s" in sql:
            return _FakeCursor([self.followup.turn] if self.followup else [])
        if (
            self.followup
            and params
            and params[0] == self.followup.turn["agent_turn_id"]
        ):
            return self.followup.execute(sql, params)
        if (
            self.followup
            and "mosaic.search_result_event" in sql
            and params
            and params[0] == [s["search_event_id"] for s in self.followup.searches]
        ):
            return self.followup.execute(sql, params)
        if "pg_get_functiondef" in sql and "reciprocal_rank_contribution" in str(
            params
        ):
            return _FakeCursor([{"definition": self.lab_2_definition}])
        if "pg_get_functiondef" in sql:
            if self.lab_1_error is not None:
                raise self.lab_1_error
            return _FakeCursor([{"definition": self.lab_1_definition}])
        if "reciprocal_rank_contribution" in sql:
            rrf_k = RetrievalProfile().rrf_k
            first = 1.0 / (rrf_k + 1)
            # The broken lab ties every source position at 1 / (k + 1).
            second = 1.0 / (rrf_k + 2) if self.rrf_correct else first
            return _FakeCursor(
                [{"first_contribution": first, "second_contribution": second}]
            )
        if "mosaic.search_result_event" in sql:
            return _FakeCursor(self.candidates)
        if "mosaic.agent_turn" in sql and "agent_tool_event" not in sql:
            return _FakeCursor([self.turn] if self.turn else [])
        if "mosaic.search_event" in sql:
            return _FakeCursor(self.searches)
        if "mosaic.agent_tool_event" in sql:
            return _FakeCursor(self.tools)
        raise AssertionError(f"unexpected statement: {sql}")


@contextmanager
def _connection(connection: _FakeConnection):
    yield connection


def _use(monkeypatch, connection: _FakeConnection) -> None:
    monkeypatch.setattr(lab_proof, "connect", lambda: _connection(connection))


def _signals(*, rank: int | None, contribution: float | None) -> ResultSignals:
    arm = RankSignal(rank=rank, rrf_contribution=contribution)
    empty = RankSignal()
    return ResultSignals(
        fts=empty,
        fuzzy=arm,
        semantic=empty,
        rrf_score=contribution or 0.0,
        pre_rerank_rank=1,
        pre_rerank_score=contribution or 0.0,
        rerank_score=0.91,
        rerank_rank=1,
        final_rank=1,
    )


def _product(product_id: int, signals: ResultSignals, **overrides) -> ProductSummary:
    fields = {
        "product_id": product_id,
        "sku": f"SKU-{product_id}",
        "title": "Sonorra WHC720",
        "short_description": "Over-ear headphones.",
        "domain": "consumer_electronics",
        "category_key": "headphones",
        "category_path": "electronics/audio/headphones",
        "brand": "Sonorra",
        "model": "WHC720",
        "price_cents": 15900,
        "list_price_cents": 19900,
        "review_count": 412,
        "availability": "in_stock",
        "inventory_count": 24,
        "attributes": {},
        "tags": [],
        "signals": signals,
    }
    return ProductSummary(**(fields | overrides))


def _response(results: list[ProductSummary], *, fuzzy_in_pool: int) -> SearchResponse:
    return SearchResponse(
        search_event_id=uuid4(),
        query="B0C2WWFCQB",
        normalized_query="B0C2WWFCQB",
        applied_filters={},
        results=results,
        diagnostics=RetrievalDiagnostics(
            strategy="hybrid_rrf",
            embedding_model_id="cohere.embed-v4:0",
            embedding_dimensions=1024,
            rerank_model_id="cohere.rerank-v3-5:0",
            rerank_status="applied",
            retrieval_profile=RetrievalProfile(),
            candidate_counts={
                "fuzzy_in_pool": fuzzy_in_pool,
                "fused_pool": RetrievalProfile().fused_limit,
            },
            stage_timings_ms={},
            total_latency_ms=120,
        ),
    )


def _fused_pool(response: SearchResponse) -> list[dict]:
    """The full saved pool behind a primary search: its results at their combined
    positions, with distinct fillers in every other position."""
    placed = {row.signals.pre_rerank_rank: row.product_id for row in response.results}
    return [
        {"product_id": placed.get(position, 900_000 + position), "fused_rank": position}
        for position in range(
            1, response.diagnostics.candidate_counts["fused_pool"] + 1
        )
    ]


def _with_controls(monkeypatch, primary):
    controls = {
        (m["query"], tuple(sorted(m["filters"].items()))): m
        for n in (1, 2)
        for m in lab_proof.lab_checks.supporting_checks_for_lab(n)
    }
    receipts = {}

    def search(request):
        mission = next(
            (
                m
                for m in controls.values()
                if request.query == m["query"]
                and all(
                    request.filters.model_dump().get(k) == v
                    for k, v in m["filters"].items()
                )
            ),
            None,
        )
        if mission is None:
            response = primary(request)
            receipts.setdefault(response.search_event_id, _fused_pool(response))
            return response
        arm = RankSignal(rank=1, rrf_contribution=1 / (RetrievalProfile().rrf_k + 1))
        rows = [
            _product(
                pid,
                ResultSignals(
                    fts=arm,
                    fuzzy=arm,
                    semantic=arm,
                    pre_rerank_rank=i + 1,
                    final_rank=i + 1,
                    rerank_score=0.9,
                    rrf_score=arm.rrf_contribution * 3,
                    pre_rerank_score=arm.rrf_contribution * 3,
                ),
                **{
                    key: value
                    for key, value in mission["filters"].items()
                    if key in {"domain", "attributes", "brand", "category_key"}
                },
            )
            for i, pid in enumerate(mission["target_product_ids"])
        ]
        response = _response(rows, fuzzy_in_pool=len(rows))
        response.diagnostics.candidate_counts.update(
            fts_in_pool=len(rows), semantic_in_pool=len(rows)
        )
        receipts[response.search_event_id] = [
            {"product_id": row.product_id, "eligible": True} for row in rows
        ]
        return response

    monkeypatch.setattr(lab_proof, "search_with_telemetry", search)
    monkeypatch.setattr(
        lab_proof,
        "load_candidate_receipts",
        lambda connection, event_id: receipts[event_id],
    )


def _lab_1_search(monkeypatch, *, solved: bool = True) -> None:
    rrf_k = RetrievalProfile().rrf_k
    results = (
        [_product(1492978, _signals(rank=1, contribution=1.0 / (rrf_k + 1)))]
        if solved
        else []
    )
    _with_controls(
        monkeypatch,
        lambda request: _response(results, fuzzy_in_pool=7 if solved else 0),
    )


def _lab_2_search(monkeypatch) -> None:
    """The ViewSonic VG2756-4K (1551237): meaning rank 10, combined position 21,
    final position 5 -- absent from the broken 50-candidate pool by product id
    tie-break, found only after the RRF formula is restored. Product 1408222
    (the Dell, from a different mission generation) never appears here.
    """
    rrf_k = RetrievalProfile().rrf_k
    contribution = 1.0 / (rrf_k + 10)
    semantic = RankSignal(rank=10, rrf_contribution=contribution)
    empty = RankSignal()
    signals = ResultSignals(
        fts=empty,
        fuzzy=empty,
        semantic=semantic,
        rrf_score=contribution,
        pre_rerank_rank=21,
        pre_rerank_score=contribution,
        rerank_score=0.93,
        rerank_rank=1,
        final_rank=5,
    )
    product = _product(
        1551237,
        signals,
        domain="consumer_electronics",
        category_key="monitor",
        attributes={},
    )
    _with_controls(monkeypatch, lambda request: _response([product], fuzzy_in_pool=9))


def _persisted_turn() -> dict:
    return {
        "agent_turn_id": AGENT_RUN_ID,
        "agent_session_id": SESSION_ID,
        "user_message": "Compare a monitor and a chair",
        "assistant_message": "Both clear the budget.",
        "extracted_intent": {
            "selected_products": [
                {"product_id": 1540761},
                {"product_id": 1551237},
            ]
        },
        "created_at": datetime.now(UTC),
        "metadata": {},
    }


EVIDENCE_REVISION = "2026-08-11"
#: `evidence_id -> (product_id, quote)` for the persisted Lab 3 citations. The
#: quote is carried because the citation check compares it against the evidence
#: row's own text, not only the product id.
CITED_EVIDENCE: dict[int, tuple[int, str]] = {
    9001: (
        1540761,
        "Adjustable lumbar support. Arms move with the user.",
    ),
    9101: (1492978, "Active noise cancelation reduces surrounding ambient sound."),
    9102: (1492978, "The microphone works well."),
    9002: (
        1551237,
        "The 27-inch 4K display has 3840 x 2160 resolution and USB-C video with up to 90W charging.",
    ),
}


def _citation(number: int, evidence_id: int) -> dict:
    """One persisted citation, in the shape `AgentCitation.model_dump` writes."""
    product_id, quote = CITED_EVIDENCE[evidence_id]
    return {
        "number": number,
        "evidence_id": evidence_id,
        "evidence_type": "customer_review" if evidence_id == 9102 else "product_spec",
        "product_id": product_id,
        "source_uri": f"mosaic://evidence/{evidence_id}",
        "revision": EVIDENCE_REVISION,
        "title": "Specification",
        "quote": quote,
    }


def _evidence_row(evidence_id: int, *, product_id: int | None = None) -> dict:
    """One resolved evidence record, in the shape `EvidenceRecord` serves."""
    declared, quote = CITED_EVIDENCE[evidence_id]
    return {
        "evidence_id": evidence_id,
        "product_id": declared if product_id is None else product_id,
        "evidence_type": "customer_review" if evidence_id == 9102 else "product_spec",
        "source_uri": f"mosaic://evidence/{evidence_id}",
        "revision": EVIDENCE_REVISION,
        "title": "Specification",
        "source_name": "Catalog",
        "text": quote,
    }


def _persisted_tools() -> list[dict]:
    return [
        {
            "search_event_id": None,
            "tool_name": "get_product_evidence",
            "outcome": "success",
            "input_payload": {"product_id": product_id},
            "output_payload": {"result_count": 2},
            "duration_ms": 40,
            "error_detail": None,
            "occurred_at": datetime.now(UTC),
        }
        for product_id in (1540761, 1551237)
    ] + [
        {
            "search_event_id": None,
            "tool_name": "synthesize_cited_answer",
            "outcome": "success",
            "input_payload": {},
            "output_payload": {
                "result_count": 2,
                "citations": [
                    _citation(number, evidence_id)
                    for number, evidence_id in enumerate((9001, 9002), 1)
                ],
            },
            "duration_ms": 900,
            "error_detail": None,
            "occurred_at": datetime.now(UTC),
        }
    ]


def _persisted_searches() -> list[dict]:
    return [
        {
            "search_event_id": uuid4(),
            "occurred_at": datetime.now(UTC),
            "filters": {
                "domain": "home_office",
                "max_price_cents": 80000,
                "in_stock_only": True,
            },
            "retrieval_profile": {},
            "source_revision": "abc",
            "dataset_manifest_sha256": "def",
            "embedding_model_id": "cohere.embed-v4:0",
            "rerank_model_id": "cohere.rerank-v3-5:0",
            "candidate_counts": {},
            "total_latency_ms": 300,
            "diagnostics": {},
        }
    ]


def _grounded_connection() -> _FakeConnection:
    connection = _FakeConnection(
        turn=_persisted_turn(),
        searches=_persisted_searches(),
        tools=_persisted_tools(),
    )
    mission = lab_proof.lab_checks.mission_for_lab(3)
    connection.turn["user_message"] = mission["query"]
    connection.turn["extracted_intent"]["selected_products"].append(
        {"product_id": 1492978}
    )
    connection.tools[-1]["output_payload"]["citations"].append(_citation(3, 9101))
    connection.tools.insert(
        0, dict(connection.tools[0], input_payload={"product_id": 1492978})
    )
    for product in connection.turn["extracted_intent"]["selected_products"]:
        product.update(
            domain="home_office",
            price_cents=16999,
            availability="in_stock",
            attributes={},
        )
    connection.searches.extend(
        dict(connection.searches[0], search_event_id=uuid4()) for _ in range(2)
    )
    trace = []
    for index, (search, product_id) in enumerate(
        zip(connection.searches, (1540761, 1551237, 1492978), strict=True)
    ):
        search.update(
            query_text=("ergonomic chair", "4K monitor", "Logitech headphones")[index],
            plan_json=[{"Plan": {"Node Type": "Append"}}],
        )
        connection.candidates.append(
            {"search_event_id": search["search_event_id"], "product_id": product_id}
        )
        trace.append(
            dict(
                connection.tools[0],
                tool_name="search_products",
                search_event_id=search["search_event_id"],
                input_payload={
                    "query": search["query_text"],
                    "applied_filters": search["filters"],
                },
            )
        )
    trace.append(
        dict(
            connection.tools[0],
            tool_name="compare_products",
            input_payload={"product_ids": [1540761, 1551237, 1492978]},
        )
    )
    trace.extend(connection.tools[:-1])
    trace.append(
        dict(
            connection.tools[0],
            tool_name="explain_retrieval",
            input_payload={
                "search_event_id": str(connection.searches[0]["search_event_id"])
            },
        )
    )
    trace.append(connection.tools[-1])
    for tool in trace:
        tool["execution_origin"] = "model"
    connection.tools = trace
    from test_lab_followup import valid_followup

    followup, _ = valid_followup()
    followup.turn["extracted_intent"]["retrieved_evidence"] = [_evidence_row(9002)]
    connection.followup = _FakeConnection(
        turn=followup.turn, searches=_persisted_searches(), tools=followup.tools
    )
    connection.followup.candidates = followup.candidates
    connection.turn["extracted_intent"]["application_sha256"] = "current-code"
    connection.turn["extracted_intent"]["usage"] = {
        "synthesis": {
            "claim_review": {
                "answer_sha256": hashlib.sha256(
                    connection.turn["assistant_message"].encode()
                ).hexdigest(),
                "passages": [
                    {
                        "id": 1,
                        "verdict": "supported",
                        "support": [{"number": 1, "quote": CITED_EVIDENCE[9001][1]}],
                        "reason": "Fixture receipt.",
                    }
                ],
            }
        }
    }
    return connection


def _resolve_evidence(monkeypatch, *, product_ids: dict[int, int] | None = None):
    """Resolve each citation to the full evidence row `service.catalog` serves.

    `product_ids` re-points one evidence id at another product, which is how a
    citation that resolves to the wrong row is simulated.
    """
    overrides = product_ids or {}

    def resolve(evidence_id: int):
        return _evidence_row(evidence_id, product_id=overrides.get(evidence_id))

    monkeypatch.setattr(lab_proof, "resolve_evidence", resolve)


# ---------------------------------------------------------------------------
# Proof 1: red at birth
# ---------------------------------------------------------------------------


def test_a_reset_lab_reports_broken_source_state(monkeypatch, lab_repo: Path) -> None:
    set_lab_state(1, solved=False, repo=lab_repo)
    _use(monkeypatch, _FakeConnection())
    _lab_1_search(monkeypatch, solved=False)

    assert lab_source_is_repaired(1, repo=lab_repo) is False
    proof = lab_proof.completion_proof(1, repo=lab_repo)

    assert proof.source_state == "broken"
    assert proof.status == "fail"


def test_a_stale_aurora_function_is_reported_as_stale(monkeypatch) -> None:
    _use(monkeypatch, _FakeConnection(lab_1_definition=BROKEN_LAB_1_DEFINITION))
    _lab_1_search(monkeypatch)

    proof = lab_proof.completion_proof(1)

    assert proof.database_state == "stale"
    assert proof.status == "fail"


def test_a_collapsed_fusion_formula_is_reported_as_stale(monkeypatch) -> None:
    """Lab 2's applied-state read must see the tie the broken formula creates."""
    _use(monkeypatch, _FakeConnection(rrf_correct=False))
    _lab_2_search(monkeypatch)

    proof = lab_proof.completion_proof(2)

    assert proof.database_state == "stale"
    assert proof.status == "fail"


def test_lab_1_under_lab_2s_fault_explains_the_failure_and_keeps_it_a_failure(
    monkeypatch, lab_repo: Path
) -> None:
    """A fresh Lab 1 check under the collapsed formula fails for Lab 2's reason.

    The saved completion is shown beside it, never counted as this check.
    """
    set_lab_state(2, solved=False, repo=lab_repo)
    _save_completion(lab_repo, 1)
    _use(monkeypatch, _FakeConnection(rrf_correct=False))
    _lab_1_search(monkeypatch, solved=False)

    proof = lab_proof.completion_proof(1, repo=lab_repo)

    assert proof.status == "fail"
    assert proof.interference == lab_proof.LAB1_UNDER_RANKING_FAULT
    assert proof.saved_completion_at == datetime(2026, 9, 28, 9, 30, tzinfo=UTC)


def test_lab_1_failing_with_ranking_repaired_carries_no_interference_note(
    monkeypatch, lab_repo: Path
) -> None:
    _use(monkeypatch, _FakeConnection())
    _lab_1_search(monkeypatch, solved=False)

    proof = lab_proof.completion_proof(1, repo=lab_repo)

    assert proof.status == "fail"
    assert proof.interference is None
    assert proof.saved_completion_at is None


def test_an_unrepaired_lab_1_under_lab_2s_fault_gets_no_note(
    monkeypatch, lab_repo: Path
) -> None:
    """The note says Lab 1's repair is intact; without one it would mislead."""
    set_lab_state(1, solved=False, repo=lab_repo)
    set_lab_state(2, solved=False, repo=lab_repo)
    _use(
        monkeypatch,
        _FakeConnection(lab_1_definition=BROKEN_LAB_1_DEFINITION, rrf_correct=False),
    )
    _lab_1_search(monkeypatch, solved=False)

    proof = lab_proof.completion_proof(1, repo=lab_repo)

    assert proof.status == "fail"
    assert proof.interference is None


def test_lab_1_passing_under_lab_2s_fault_is_a_plain_pass(
    monkeypatch, lab_repo: Path
) -> None:
    set_lab_state(2, solved=False, repo=lab_repo)
    _use(monkeypatch, _FakeConnection(rrf_correct=False))
    _lab_1_search(monkeypatch)

    proof = lab_proof.completion_proof(1, repo=lab_repo)

    assert proof.status == "pass"
    assert proof.interference is None


@pytest.mark.parametrize("lab", [2, 3])
def test_an_unentered_lab_cannot_pass_on_the_reference_it_ships(
    monkeypatch, lab_repo: Path, lab: int
) -> None:
    """Red at birth: the shipped seams are repaired, so only entry stops a pass."""
    _use(monkeypatch, _grounded_connection() if lab == 3 else _FakeConnection())
    _resolve_evidence(monkeypatch)
    _lab_2_search(monkeypatch)

    proof = lab_proof.completion_proof(
        lab, agent_run_id=AGENT_RUN_ID if lab == 3 else None, repo=lab_repo
    )

    started = next(check for check in proof.checks if check.name == "lab_started")
    assert not started.passed
    assert start_command(lab) not in started.detail
    assert advance_command(1) in started.detail
    assert proof.entry_state == "not_started"
    assert proof.status == "fail"


def test_a_lab_3_run_made_before_the_start_is_not_credited(
    monkeypatch, lab_repo: Path
) -> None:
    """The reference agent answers before Lab 3 starts; its run proves nothing."""
    _entered(lab_repo, 3, at="2999-01-01T00:00:00+00:00")
    _use(monkeypatch, _grounded_connection())
    _resolve_evidence(monkeypatch)

    proof = lab_proof.completion_proof(3, agent_run_id=AGENT_RUN_ID, repo=lab_repo)

    started = next(check for check in proof.checks if check.name == "lab_started")
    assert not started.passed
    # A reset or finish restarts Lab 3, so the participant's own earlier run lands
    # here too: the detail must not claim the reference agent made it.
    assert "before Lab 3 last started, at 00:00:00 UTC" in started.detail
    assert "a reset or finish starts the lab again" in started.detail
    assert proof.status == "fail"


def test_a_reset_lab_3_reports_broken_source_state(monkeypatch, lab_repo: Path) -> None:
    """Red at birth for Lab 3, whose seam Aurora cannot see.

    The persisted turn grades green on its own receipts. It was produced before
    `service/agent_tools.py` was re-broken, and the verdict has to say so.
    """
    set_lab_state(3, solved=False, repo=lab_repo)
    _entered(lab_repo, 3, at="2000-01-01T00:00:00+00:00")
    _use(monkeypatch, _grounded_connection())
    _resolve_evidence(monkeypatch)

    assert lab_source_is_repaired(3, repo=lab_repo) is False
    proof = lab_proof.completion_proof(3, agent_run_id=AGENT_RUN_ID, repo=lab_repo)

    assert all(check.passed for check in proof.checks), [
        check.name for check in proof.checks if not check.passed
    ]
    assert proof.source_state == "broken"
    assert proof.status == "fail"


# ---------------------------------------------------------------------------
# Proof 2: independence
# ---------------------------------------------------------------------------


def test_editing_an_unowned_file_leaves_source_state_alone(
    monkeypatch, lab_repo: Path
) -> None:
    _use(monkeypatch, _FakeConnection())
    _lab_1_search(monkeypatch)
    before = lab_proof.completion_proof(1, repo=lab_repo).source_state

    unowned = lab_repo / INDEPENDENT_FILE
    unowned.write_text(
        unowned.read_text(encoding="utf-8") + "\n# irrelevant edit\n",
        encoding="utf-8",
    )
    after = lab_proof.completion_proof(1, repo=lab_repo).source_state

    assert before == "solved"
    assert after == before


# ---------------------------------------------------------------------------
# Proof 3: witness literals
# ---------------------------------------------------------------------------


def test_lab_1_proof_runs_primary_and_controls(monkeypatch) -> None:
    _use(monkeypatch, _FakeConnection())
    _lab_1_search(monkeypatch)

    proof = lab_proof.completion_proof(1)

    assert len(proof.checks) == 10, [check.name for check in proof.checks]
    assert proof.status == "pass"
    assert len(proof.evidence.search_event_ids) == 3
    assert proof.database_state == "applied"


def test_lab_2_proof_runs_primary_twice_and_controls(monkeypatch) -> None:
    _use(monkeypatch, _FakeConnection())
    _lab_2_search(monkeypatch)

    proof = lab_proof.completion_proof(2)

    assert len(proof.checks) == 16, [check.name for check in proof.checks]
    assert proof.checks[-1].name == "lab_started"
    assert proof.status == "pass"
    assert len(proof.evidence.search_event_ids) == 4, (
        "Lab 2 proves pre-rerank repeatability, which needs two persisted runs"
    )


def test_lab_3_proof_checks_setup_and_changed_requirement(monkeypatch) -> None:
    _use(monkeypatch, _grounded_connection())
    _resolve_evidence(monkeypatch)

    proof = lab_proof.completion_proof(3, agent_run_id=AGENT_RUN_ID)

    assert len(proof.checks) == 19, [check.name for check in proof.checks]
    assert proof.checks[-1].name == "lab_started"
    assert proof.status == "pass"
    assert proof.database_state == "not_applicable"
    assert proof.evidence.agent_run_id == AGENT_RUN_ID
    assert proof.evidence.evidence_ids == [9001, 9002, 9101]


def test_lab_3_cannot_complete_without_the_changed_requirement(monkeypatch):
    connection = _grounded_connection()
    connection.followup = None
    _use(monkeypatch, connection)
    _resolve_evidence(monkeypatch)

    proof = lab_proof.completion_proof(3, agent_run_id=AGENT_RUN_ID)

    assert proof.status == "fail"
    check = next(c for c in proof.checks if c.name == "changed requirement checked")
    assert not check.passed and "100W" in check.detail


# ---------------------------------------------------------------------------
# Behaviour
# ---------------------------------------------------------------------------


def test_lab_3_without_a_run_id_fails_naming_stage_03(monkeypatch) -> None:
    _use(monkeypatch, _FakeConnection())

    proof = lab_proof.completion_proof(3)

    run_checks = [check for check in proof.checks if check.name != "lab_started"]
    assert proof.status == "fail"
    assert len(run_checks) == 16
    assert all("Retrieval agent" in check.detail for check in run_checks)
    # Mosaic runs the deployed agent, not the file in Code Editor. A participant
    # who edited the agent and asked again without deploying graded the old
    # copy, so the fix has to name the deploy before it names the new ask.
    assert all(DEPLOY_AGENT in check.detail for check in run_checks)
    assert proof.evidence.agent_run_id is None


def test_lab_3_with_an_unknown_run_id_fails_naming_stage_03(monkeypatch) -> None:
    _use(monkeypatch, _FakeConnection())

    proof = lab_proof.completion_proof(3, agent_run_id=uuid4())

    assert proof.status == "fail"
    assert all(
        "Retrieval agent" in check.detail
        for check in proof.checks
        if check.name != "lab_started"
    )


def test_lab_3_spends_no_agent_turn(monkeypatch) -> None:
    """Witness: the proof reads receipts; it must not call the model."""
    _use(monkeypatch, _grounded_connection())
    _resolve_evidence(monkeypatch)

    def forbidden(*_args, **_kwargs):
        raise AssertionError("the completion proof must not run the agent")

    monkeypatch.setattr(lab_proof, "search_with_telemetry", forbidden)

    proof = lab_proof.completion_proof(3, agent_run_id=AGENT_RUN_ID)

    assert len(proof.evidence.search_event_ids) == 3, (
        "the persisted turn's own receipts, not a receipt this proof created"
    )


def test_an_unknown_lab_is_refused(monkeypatch) -> None:
    _use(monkeypatch, _FakeConnection())

    with pytest.raises(lab_proof.UnknownLab, match="fix:"):
        lab_proof.completion_proof(4)


def test_lab_state_reports_every_lab(monkeypatch, lab_repo: Path) -> None:
    _use(monkeypatch, _FakeConnection())
    _entered(lab_repo, 2)
    _entered(lab_repo, 3)

    state = lab_proof.lab_states(repo=lab_repo)

    assert [record.lab_id for record in state.labs] == [1, 2, 3]
    assert [record.entry_state for record in state.labs] == [None, "started", "started"]
    assert state.labs[1].started_at == datetime.fromisoformat(
        json.loads((lab_repo / ".local/lab-2/start.json").read_text())["completed_at"]
    )
    assert state.labs[0].started_at is None
    assert state.labs[2].database_state == "not_applicable"
    assert all(record.detail for record in state.labs)
    # `not_applicable` says no Aurora object carries the repair. It must also
    # say what does carry it: the API process, which imports the edited file
    # once when it starts.
    assert DEPLOY_AGENT in state.labs[2].detail
    assert "ask Alex's question" in state.labs[2].detail


def test_lab_state_names_the_search_sql_aurora_runs(monkeypatch) -> None:
    """A search records the SQL it ran; the state names the SQL Aurora runs now.

    The browser compares the two before it calls a saved search a verified
    repair, so a search made before the participant applied different SQL reads
    as a record of earlier SQL rather than as proof of the current repair.
    """
    digest = "a" * 64
    _use(monkeypatch, _FakeConnection(applied_sql_note=f"{APPLIED_SQL_LABEL}{digest}"))

    assert lab_proof.lab_states().applied_search_sql_sha256 == digest


@pytest.mark.parametrize("note", [None, "", "Installed by bootstrap"])
def test_lab_state_reports_no_search_sql_without_an_applied_record(
    monkeypatch, note: str | None
) -> None:
    _use(monkeypatch, _FakeConnection(applied_sql_note=note))

    assert lab_proof.lab_states().applied_search_sql_sha256 is None


@pytest.mark.parametrize("damaged", [1, 2, 3])
def test_one_unreadable_start_record_leaves_the_other_labs_readable(
    monkeypatch, lab_repo: Path, damaged: int
) -> None:
    """A cut-off start record is that lab's verdict, never the whole response's.

    Shop and Playground verify Lab 1's repair from this read, so a damaged Lab 2
    or Lab 3 record must not take Lab 1's state down with it, and the damaged lab
    says which record to fix instead of reading as not started.
    """
    _use(monkeypatch, _FakeConnection())
    for lab in (2, 3):
        _entered(lab_repo, lab)
    record = lab_repo / ".local" / f"lab-{damaged}" / "start.json"
    record.parent.mkdir(parents=True, exist_ok=True)
    record.write_text('{"version": 1, "lab": ')

    labs = {item.lab_id: item for item in lab_proof.lab_states(repo=lab_repo).labs}

    assert labs[damaged].entry_state == "unreadable"
    assert labs[damaged].started_at is None
    assert f".local/lab-{damaged}/start.json" in labs[damaged].detail
    for other in {1, 2, 3} - {damaged}:
        assert labs[other].entry_state == (None if other == 1 else "started")


def test_an_unentered_lab_says_how_to_start_not_that_it_is_solved(
    monkeypatch, lab_repo: Path
) -> None:
    """The shipped source is repaired, so an unentered lab's seam reads solved.

    Showing that as the participant's state would claim work nobody did.
    """
    _use(monkeypatch, _FakeConnection())
    _entered(lab_repo, 3, completed=False)

    labs = lab_proof.lab_states(repo=lab_repo).labs

    assert labs[1].source_state == "solved"
    assert labs[1].entry_state == "not_started"
    assert labs[1].next_step == advance_command(1)
    assert advance_command(1) in labs[1].detail
    assert "has not started" in labs[1].detail
    assert labs[2].entry_state == "incomplete"
    assert labs[2].next_step == start_command(3)
    assert "keeps your edits" in labs[2].detail


def test_a_saved_completion_is_reported_beside_the_state(
    monkeypatch, lab_repo: Path
) -> None:
    _use(monkeypatch, _FakeConnection())
    _save_completion(lab_repo, 1)

    labs = lab_proof.lab_states(repo=lab_repo).labs

    assert labs[0].completed_at == datetime(2026, 9, 28, 9, 30, tzinfo=UTC)
    assert labs[1].completed_at is None


def test_a_completed_lab_names_the_sql_its_proof_searched(
    monkeypatch, lab_repo: Path
) -> None:
    """A later lab's start applies new SQL; the proof's SQL still identifies the repair.

    Lab 2's start applies both SQL files, so the SQL Aurora runs changes at Lab 1's
    hand-off. Shop and the Playground then compare a Lab 1 search with the SQL Lab 1's
    proof searched on, not only with the SQL Aurora runs now.
    """
    digest = "a" * 64
    _use(monkeypatch, _FakeConnection(search_digests={"event-1": digest}))
    _save_completion(lab_repo, 1)

    labs = lab_proof.lab_states(repo=lab_repo).labs

    assert labs[0].proved_search_sql_sha256 == [digest]
    assert labs[1].proved_search_sql_sha256 == []


@pytest.mark.parametrize(
    ("digests", "error"),
    [
        ({"event-1": None}, None),
        ({}, None),
        ({"event-1": "a" * 64}, psycopg.errors.UndefinedTable("search_event")),
    ],
    ids=["searched-before-digests", "searches-gone", "read-fails"],
)
def test_a_proof_without_a_readable_search_sql_names_none(
    monkeypatch, lab_repo: Path, digests: dict, error: Exception | None
) -> None:
    _use(
        monkeypatch, _FakeConnection(search_digests=digests, search_digest_error=error)
    )
    _save_completion(lab_repo, 1)

    labs = lab_proof.lab_states(repo=lab_repo).labs

    assert labs[0].proved_search_sql_sha256 == []
    assert labs[0].completed_at is not None
    assert labs[1].source_state == "solved"


@pytest.mark.parametrize("damage", ["empty", "truncated", "other_sql"])
def test_a_completion_that_does_not_match_the_lab_is_not_reported(
    monkeypatch, lab_repo: Path, damage: str
) -> None:
    """The API reads the same receipt as `status`: a damaged or outdated one reports no time."""
    _use(monkeypatch, _FakeConnection(search_digests={"event-1": "a" * 64}))
    path = _save_completion(lab_repo, 1)
    if damage == "empty":
        path.write_text("")
    elif damage == "truncated":
        path.write_text(path.read_text()[:40])
    else:
        lab_file = lab_repo / LABS[1][0]
        lab_file.write_text(
            lab_file.read_text().replace(
                "'fuzzy', fuzzy_rank,", "'fuzzy', fuzzy_rank + 0,", 1
            )
        )

    labs = lab_proof.lab_states(repo=lab_repo).labs
    assert labs[0].completed_at is None
    assert labs[0].proved_search_sql_sha256 == []


def test_a_missing_lab_1_function_reads_stale_and_names_the_apply(monkeypatch) -> None:
    """`to_regprocedure` reads a missing function as NULL: a verdict, never a 500.

    On 14 November 2026 a NULL definition reached the marker check and raised
    AttributeError, and `GET /api/labs/state` answered 500 after an apply.
    """
    connection = _FakeConnection(lab_1_definition=None)
    _use(monkeypatch, connection)

    state = lab_proof.lab_states()

    assert state.labs[0].database_state == "stale"
    assert "Aurora has no" in state.labs[0].detail
    assert "search_hybrid_rrf" in state.labs[0].detail
    assert "applying it updates Aurora" in state.labs[0].detail
    assert state.labs[1].database_state == "applied"


def test_a_database_error_on_one_lab_leaves_the_next_lab_readable(
    monkeypatch,
) -> None:
    """Each lab's Aurora read is contained, so lab 1 cannot poison lab 2.

    A database error on one lab's read (here `UndefinedFunction`) would, without
    containment, both 500 the route and abort the transaction lab 2 reads in.
    """
    connection = _FakeConnection(
        lab_1_error=psycopg.errors.UndefinedFunction("function does not exist")
    )
    _use(monkeypatch, connection)

    state = lab_proof.lab_states()

    assert state.labs[0].database_state == "stale"
    assert "UndefinedFunction" in state.labs[0].detail
    assert APPLY_SQL in state.labs[0].detail
    assert state.labs[1].database_state == "applied"
    assert state.labs[2].database_state == "not_applicable"
    assert connection.transactions == len(lab_proof.LAB_IDS), (
        "every lab's database read runs inside its own transaction"
    )


def test_an_unreachable_database_never_reads_as_a_stale_function(monkeypatch) -> None:
    """A dead connection is an outage, not a lab verdict, so it propagates."""
    connection = _FakeConnection(
        lab_1_error=psycopg.OperationalError("connection is closed")
    )
    _use(monkeypatch, connection)

    with pytest.raises(psycopg.OperationalError):
        lab_proof.lab_states()


def test_the_proof_carries_live_identity_and_the_release_baseline(
    monkeypatch,
) -> None:
    _use(monkeypatch, _FakeConnection())
    _lab_1_search(monkeypatch)

    proof = lab_proof.completion_proof(1)

    assert len(proof.identity.retrieval_fingerprint) == 64
    assert len(proof.identity.retrieval_settings_sha256) == 64
    assert proof.identity.embedding_model_id
    assert proof.identity.dataset_manifest_sha256
    assert proof.release_baseline.measured_at < proof.finished_at
    # One read of the committed artifact, not two: the baseline reference and
    # the scorecard's own provenance name the same measurement, and a second
    # read of the same file is a way for them to disagree.
    assert (
        proof.release_baseline.retrieval_fingerprint
        == retrieval_scorecard().provenance.retrieval_fingerprint
    )
    assert proof.duration_ms >= 0


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------


def test_routes_serve_state_and_no_browser_proof(monkeypatch) -> None:
    """Labs are proved in the terminal; the retired browser Prove route stays gone."""
    from fastapi.testclient import TestClient

    from service.main import app

    _use(monkeypatch, _FakeConnection())

    with TestClient(app) as client:
        state = client.get("/api/labs/state")
        proof = client.post("/api/labs/1/proof", json={"agent_run_id": None})

    assert state.status_code == 200
    assert [lab["lab_id"] for lab in state.json()["labs"]] == [1, 2, 3]
    assert proof.status_code == 404


def test_an_unreachable_database_is_a_503_on_the_lab_state_route(monkeypatch) -> None:
    """The outage is reported as one, without naming a host or a DSN."""
    from fastapi.testclient import TestClient

    from service.main import app

    def unreachable():
        raise psycopg.OperationalError(
            "connection to server at 'mosaic.cluster-abc.rds.amazonaws.com' failed"
        )

    monkeypatch.setattr(lab_proof, "connect", unreachable)

    with TestClient(app) as client:
        state = client.get("/api/labs/state")

    assert state.status_code == 503
    assert "rds.amazonaws.com" not in state.text
    assert "fix:" in state.json()["detail"]


@pytest.mark.parametrize(
    "violation",
    [
        "question",
        "comparison",
        "explanation",
        "independent searches",
        "execution origin",
    ],
)
def test_saved_proof_rejects_missing_mission_work(monkeypatch, violation):
    connection = _grounded_connection()
    _use(monkeypatch, connection)
    _resolve_evidence(monkeypatch)
    assert lab_proof.completion_proof(3, agent_run_id=AGENT_RUN_ID).status == "pass"
    if violation == "question":
        connection.turn["user_message"] = "Find one mesh chair under $800."
    elif violation == "independent searches":
        connection.searches[1]["query_text"] = connection.searches[0]["query_text"]
    elif violation == "execution origin":
        connection.tools[0].pop("execution_origin")
    else:
        tool = "compare_products" if violation == "comparison" else "explain_retrieval"
        connection.tools = [
            item for item in connection.tools if item["tool_name"] != tool
        ]
    proof = lab_proof.completion_proof(3, agent_run_id=AGENT_RUN_ID)
    assert proof.status == "fail", f"mission violation {violation} received PASS"


@pytest.mark.parametrize(
    ("lab_id", "expected"), [(1, {"G-001", "G-012"}), (2, {"G-007", "G-009"})]
)
def test_browser_proof_executes_every_required_control(monkeypatch, lab_id, expected):
    _use(monkeypatch, _FakeConnection())
    (_lab_1_search if lab_id == 1 else _lab_2_search)(monkeypatch)
    executed = []
    original = lab_proof.lab_checks.retrieval_control_checks

    def witnessed(mission, response, candidates):
        executed.append(mission["canonical_query_id"])
        assert candidates, "control pool must really have been loaded"
        return original(mission, response, candidates)

    monkeypatch.setattr(lab_proof.lab_checks, "retrieval_control_checks", witnessed)
    proof = lab_proof.completion_proof(lab_id)
    assert proof.status == "pass"
    assert set(executed) == expected


CURRENT_SQL = "c" * 64
EARLIER_SQL = "a" * 64
CURRENT_APPLICATION = "b" * 64
EARLIER_APPLICATION = "e" * 64
_UNRECORDED = object()
# The entered checkout starts Lab 3 at midnight on 1 January 2000.
DEPLOYED_AFTER_START = datetime(2000, 1, 1, 0, 5, tzinfo=UTC)


def _managed_run(
    monkeypatch,
    *,
    searched_with: str,
    made_by: object = CURRENT_APPLICATION,
    deployed: datetime | None = DEPLOYED_AFTER_START,
) -> _FakeConnection:
    """A grounded saved run, its searches recorded with `searched_with`.

    Runtime serves the workspace's code and Aurora runs the workspace's SQL,
    so only what the run itself recorded, the SQL its searches used, the
    application that made it and whether the participant deployed that
    application since Lab 3 started (`deployed`, or None for no deploy) can make
    the deployment check differ.
    """
    connection = _grounded_connection()
    for search in connection.searches:
        search["diagnostics"] = {"search_sql_sha256": searched_with}
    for search in connection.followup.searches:
        search["diagnostics"] = {"search_sql_sha256": searched_with}
    if made_by is not _UNRECORDED:
        connection.turn["extracted_intent"]["application_sha256"] = made_by
        connection.followup.turn["extracted_intent"]["application_sha256"] = made_by
    else:
        connection.turn["extracted_intent"].pop("application_sha256", None)
        connection.followup.turn["extracted_intent"].pop("application_sha256", None)
    _use(monkeypatch, connection)
    _resolve_evidence(monkeypatch)
    if deployed is not None:
        record_deploy(
            "2",
            CURRENT_APPLICATION if made_by is _UNRECORDED else str(made_by),
            root=lab_proof.LAB_SOURCE_ROOT,
            now=deployed,
        )
    monkeypatch.setattr(
        "service.agentcore_transport.runtime_arn", lambda: "arn:runtime"
    )
    monkeypatch.setattr(
        "service.agentcore_transport.deployed_status",
        lambda: {"application_sha256": CURRENT_APPLICATION},
    )
    monkeypatch.setattr(
        "service.lab_validation_receipt.application_digest",
        lambda: CURRENT_APPLICATION,
    )
    monkeypatch.setattr(
        "service.lab_validation_receipt.participant_sql_digest",
        lambda _root: CURRENT_SQL,
    )
    monkeypatch.setattr(
        "service.search_sql.applied_sql_digest", lambda _connection: CURRENT_SQL
    )
    monkeypatch.setattr("service.gateway_tools.call_tool", lambda _name, _arguments: {})
    return connection


def _deployment_check(proof):
    return next(
        check for check in proof.checks if check.name == "managed_agent_deployed"
    )


@pytest.mark.parametrize(
    ("stale", "bad_followup", "ask_setup", "ask_followup"),
    [
        ("setup", False, True, False),
        ("followup", False, False, True),
        ("setup", True, True, True),
    ],
)
def test_grade_repeats_only_stale_or_unsupported_answers(
    monkeypatch, stale, bad_followup, ask_setup, ask_followup
):
    from scripts import lab_exercise
    from service.participant_commands import ASK_100W_IN_MOSAIC, ASK_SETUP_IN_MOSAIC

    connection = _managed_run(monkeypatch, searched_with=CURRENT_SQL)
    old = connection.turn if stale == "setup" else connection.followup.turn
    old["extracted_intent"]["application_sha256"] = EARLIER_APPLICATION
    if bad_followup:
        connection.followup.turn["extracted_intent"]["retrieved_evidence"] = []
    monkeypatch.setattr(lab_exercise.lab_state, "lab3_problem", lambda: None)
    monkeypatch.setattr(
        lab_exercise, "load_context", lambda _lab: {"lab_agent_id": str(AGENT_RUN_ID)}
    )
    monkeypatch.setattr("service.agent_deploys.deploy_due", lambda: False)

    report = lab_exercise.grade_lab3(lab_exercise.default_work(3))
    assert report["failures"]
    assert report["needs"] == {
        "deploy": False,
        "setup": ask_setup,
        "follow_up": ask_followup,
    }
    reasons = "\n".join(report["failures"])
    assert "ask_agent.py" not in reasons
    assert (ASK_SETUP_IN_MOSAIC in reasons) is ask_setup
    assert (ASK_100W_IN_MOSAIC in reasons) is ask_followup


def test_a_run_saved_before_the_last_apply_is_not_credited(monkeypatch) -> None:
    """Run A searched with SQL A; SQL B is applied and deployed; A is submitted."""
    _managed_run(monkeypatch, searched_with=EARLIER_SQL)

    proof = lab_proof.completion_proof(3, agent_run_id=AGENT_RUN_ID)

    check = _deployment_check(proof)
    assert proof.status == "fail"
    assert not check.passed
    assert EARLIER_SQL[:12] in check.detail and CURRENT_SQL[:12] in check.detail
    assert "choose Complete my setup" in check.detail


def test_a_run_without_a_deploy_since_lab_3_started_is_not_credited(
    monkeypatch,
) -> None:
    """The provisioned reference agent has the reference answer's digest.

    Runtime, workspace and run all agree on the code, as they do when a participant
    pastes the reference answer and skips the deploy; only the deploy record shows
    that the provisioned agent, not the participant's deploy, made the run.
    """
    _managed_run(monkeypatch, searched_with=CURRENT_SQL, deployed=None)

    proof = lab_proof.completion_proof(3, agent_run_id=AGENT_RUN_ID)

    check = _deployment_check(proof)
    assert proof.status == "fail"
    assert not check.passed
    assert "not deployed since Lab 3 started at 00:00 UTC" in check.detail
    assert DEPLOY_AGENT in check.detail


def test_a_run_made_before_the_participants_first_deploy_is_not_credited(
    monkeypatch,
) -> None:
    later = datetime.now(UTC).replace(microsecond=0)
    later = later.replace(year=later.year + 1)
    _managed_run(monkeypatch, searched_with=CURRENT_SQL, deployed=later)

    proof = lab_proof.completion_proof(3, agent_run_id=AGENT_RUN_ID)

    check = _deployment_check(proof)
    assert not check.passed
    assert "did not come from a deploy of yours since Lab 3 started" in check.detail
    assert f"your first was at {later:%H:%M} UTC" in check.detail


def test_a_run_made_with_the_current_sql_is_credited(monkeypatch) -> None:
    """Positive control: the same run, searched with the SQL the lab files hold."""
    _managed_run(monkeypatch, searched_with=CURRENT_SQL)

    proof = lab_proof.completion_proof(3, agent_run_id=AGENT_RUN_ID)

    assert _deployment_check(proof).passed
    assert proof.status == "pass"
    stale_snapshot = lab_proof.completion_proof(
        3, agent_run_id=AGENT_RUN_ID, workspace_sql=EARLIER_SQL
    )
    assert stale_snapshot.status == "fail"
    assert not _deployment_check(stale_snapshot).passed


@pytest.mark.parametrize(
    "made_by", [EARLIER_APPLICATION, _UNRECORDED], ids=["earlier-code", "unrecorded"]
)
def test_a_run_made_by_code_no_longer_deployed_is_not_credited(
    monkeypatch, made_by
) -> None:
    """Run A came from code A; code B is deployed and matches the workspace; A is
    submitted. Its SQL is current, so only the run's application identity can
    tell, and a run that recorded none cannot prove which code made it."""
    _managed_run(monkeypatch, searched_with=CURRENT_SQL, made_by=made_by)

    proof = lab_proof.completion_proof(3, agent_run_id=AGENT_RUN_ID)

    check = _deployment_check(proof)
    assert proof.status == "fail"
    assert not check.passed
    assert "choose Complete my setup" in check.detail


def test_an_edit_after_the_deploy_is_named_without_asking_the_agent(
    monkeypatch,
) -> None:
    """Code Editor's code changed after the deploy: Runtime would refuse to answer.

    The check names the edit as `status` does, from the deploy record, instead of
    asking the deployed agent and reporting the refusal's exception class.
    """
    _managed_run(monkeypatch, searched_with=CURRENT_SQL)
    monkeypatch.setattr(
        "service.lab_validation_receipt.application_digest",
        lambda *_root: EARLIER_APPLICATION,
    )

    def asked() -> dict:
        raise AssertionError("the deployed agent must not be asked")

    monkeypatch.setattr("service.agentcore_transport.deployed_status", asked)

    check = _deployment_check(lab_proof.completion_proof(3, agent_run_id=AGENT_RUN_ID))

    assert not check.passed
    assert "changed after your deploy at 00:05 UTC" in check.detail
    assert DEPLOY_AGENT in check.detail and "choose Complete my setup" in check.detail
    assert "Error" not in check.detail


def test_a_deployment_check_the_agent_refuses_names_no_exception_class(
    monkeypatch,
) -> None:
    from service.agent_setup import AgentSetupError

    _managed_run(monkeypatch, searched_with=CURRENT_SQL)

    def refused() -> dict:
        raise AgentSetupError(
            "Mosaic could not run the deployed Retrieval agent (EndpointConnectionError). "
            "Next: retry your question; ConnectionClosedError 10.0.0.7"
        )

    monkeypatch.setattr("service.agentcore_transport.deployed_status", refused)

    check = _deployment_check(lab_proof.completion_proof(3, agent_run_id=AGENT_RUN_ID))

    assert not check.passed
    assert "Error" not in check.detail and "10.0.0.7" not in check.detail
    assert VERIFY_AGENT in check.detail
    assert "if it reports changed code" not in check.detail
    assert "choose Complete my setup" in check.detail


@pytest.mark.parametrize(
    "refusal",
    [
        "AgentSetupError: AgentCore Runtime runs earlier code; deploy with DEPLOY.",
        (
            "Deploy record rule: .local/agentcore/deploys.json cannot be read (it is cut "
            "off or is not JSON); fix: deploy with DEPLOY."
        ),
    ],
)
def test_a_refusal_that_names_its_own_fix_reaches_the_participant_whole(
    monkeypatch, refusal
) -> None:
    from service.agent_setup import RuntimeRunsEarlierCode

    _managed_run(monkeypatch, searched_with=CURRENT_SQL)
    refusal = refusal.removeprefix("AgentSetupError: ").replace("DEPLOY", DEPLOY_AGENT)
    error = (
        RuntimeRunsEarlierCode(refusal)
        if refusal.startswith("AgentCore")
        else ValueError(refusal)
    )

    def refused() -> dict:
        raise error

    monkeypatch.setattr("service.agentcore_transport.deployed_status", refused)

    check = _deployment_check(lab_proof.completion_proof(3, agent_run_id=AGENT_RUN_ID))

    assert not check.passed and check.detail == refusal


def test_an_unstarted_lab_3_names_the_lab_the_earlier_hand_off_prepares(
    monkeypatch, lab_repo: Path
) -> None:
    _use(monkeypatch, _FakeConnection())

    labs = lab_proof.lab_states(repo=lab_repo).labs

    assert labs[2].next_step == advance_command(1)
    assert "prepares Lab 2, which comes before this lab" in labs[2].detail
    assert "prepares this lab" in labs[1].detail
