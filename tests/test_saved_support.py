"""`GET /api/agent-turns/{id}/saved-support` returns only the answer check's saved quotes."""

import hashlib
from contextlib import contextmanager
from uuid import UUID

from fastapi.testclient import TestClient

from service.main import app

RUN_ID = UUID("794c29f6-b200-4ae4-8fc7-856c3fd9c5a5")
ANSWER = (
    "Its listing states 90W charging over one cable [1], below the 100W this laptop needs. "
    "A reviewer reports passing battery charging to their laptop [2]. It has a 40-degree tilt [3]."
)
QUOTE_1 = "90W charging over one cable"


def receipt(answer=ANSWER, passages=None):
    return {
        "answer_sha256": hashlib.sha256(answer.encode()).hexdigest(),
        "passages": passages
        if passages is not None
        else [
            {
                "id": 1,
                "verdict": "supported",
                "support": [{"number": 1, "quote": QUOTE_1}],
                "reason": "the listing says so",
            },
            {
                "id": 2,
                "verdict": "unsupported",
                "support": [{"number": 2, "quote": "passing battery charging"}],
                "reason": "a cable review states no wattage",
            },
        ],
        "model_id": "must-not-leak",
    }


class Connection:
    def __init__(self, row):
        self.row = row
        self.executed = []

    def execute(self, sql, params):
        self.executed.append((sql, params))
        return self

    def fetchone(self):
        return self.row


def serve(monkeypatch, row):
    connection = Connection(row)

    @contextmanager
    def connect():
        yield connection

    monkeypatch.setattr("service.main.connect", connect)
    return connection


def turn(answer=ANSWER, review="default"):
    return {
        "assistant_message": answer,
        "claim_review": receipt(answer) if review == "default" else review,
        "user_message": "must not leak",
        "extracted_intent": {"secret": "must not leak"},
    }


def get(monkeypatch, row, run_id=RUN_ID):
    connection = serve(monkeypatch, row)
    response = TestClient(app).get(f"/api/agent-turns/{run_id}/saved-support")
    return response, connection


def test_it_returns_each_supported_citations_saved_quotes(monkeypatch):
    response, connection = get(monkeypatch, turn())

    assert response.status_code == 200
    assert response.json() == {
        "agent_run_id": str(RUN_ID),
        "citations": [{"number": 1, "quotes": [QUOTE_1]}],
    }
    assert connection.executed[0][1] == (RUN_ID,)


def test_it_returns_nothing_beyond_the_run_id_and_the_quotes(monkeypatch):
    response, _ = get(monkeypatch, turn())

    body = response.text
    assert set(response.json()) == {"agent_run_id", "citations"}
    assert all(
        set(item) == {"number", "quotes"} for item in response.json()["citations"]
    )
    for leaked in ("must-not-leak", "answer_sha256", "model_id", "reason", ANSWER[:20]):
        assert leaked not in body


def test_a_review_bound_to_another_answer_gives_no_quotes(monkeypatch):
    row = {**turn(), "claim_review": receipt(answer="A different answer [1].")}

    response, _ = get(monkeypatch, row)

    assert response.status_code == 200
    assert response.json()["citations"] == []


def test_a_run_saved_without_a_review_gives_no_quotes(monkeypatch):
    for review in (None, {}):
        response, _ = get(monkeypatch, turn(review=review))
        assert response.json()["citations"] == []


def test_malformed_saved_passages_cannot_supply_a_quote_or_break_the_read(monkeypatch):
    valid = receipt()["passages"][0]
    for change in (
        {"id": []},
        {"id": True},
        {"support": 7},
        {"support": ["broken"]},
        {"support": [{"number": 1, "quote": None}]},
        {"support": [{"number": True, "quote": QUOTE_1}]},
    ):
        review = receipt(passages=[{**valid, **change}])
        response, _ = get(monkeypatch, turn(review=review))
        assert response.status_code == 200
        assert response.json()["citations"] == []


def test_a_run_without_an_answer_gives_no_quotes(monkeypatch):
    response, _ = get(monkeypatch, {**turn(), "assistant_message": None})

    assert response.status_code == 200
    assert response.json()["citations"] == []


def test_an_unknown_run_is_a_404_with_no_detail_about_runs(monkeypatch):
    response, _ = get(monkeypatch, None)

    assert response.status_code == 404
    assert response.json() == {"detail": "Agent turn not found"}


def test_a_run_id_that_is_not_a_uuid_is_rejected_before_any_read(monkeypatch):
    connection = serve(monkeypatch, turn())

    response = TestClient(app).get("/api/agent-turns/not-a-run/saved-support")

    assert response.status_code == 422
    assert connection.executed == []
