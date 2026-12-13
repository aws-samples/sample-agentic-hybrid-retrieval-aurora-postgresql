"""`GET /api/labs/saved-answers` reads this browser's newest saved answers and writes nothing."""

import hashlib
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from uuid import NAMESPACE_URL, uuid5

from fastapi.testclient import TestClient

from service.lab_checks import load_mission
from service.main import app
from service.session_memory import COOKIE

HEADPHONES, MONITOR, CHAIR = load_mission("reason")["target_product_ids"]
TOKEN = "a" * 64
OTHER_TOKEN = "b" * 64
SHOPPER = hashlib.sha256(TOKEN.encode()).hexdigest()
OTHER_SHOPPER = hashlib.sha256(OTHER_TOKEN.encode()).hexdigest()
NAMES = (
    "r1",
    "mine",
    "theirs",
    "setup",
    "follow-up",
    "setup-again",
    "later-follow-up",
    "older-chair",
    "elsewhere",
    "declined",
)
NOW = datetime(2026, 12, 12, 10, 0, tzinfo=UTC)


def run_id(name):
    return str(uuid5(NAMESPACE_URL, name))


def citation(number, product_id, evidence_type="product_spec"):
    return {
        "number": number,
        "evidence_id": 900 + number,
        "evidence_type": evidence_type,
        "product_id": product_id,
        "source_uri": f"catalog://{product_id}",
        "revision": "r1",
        "title": f"Record {number}",
        "quote": "listing text",
        "rating": None,
    }


def product(product_id):
    return {
        "product_id": product_id,
        "sku": f"sku-{product_id}",
        "title": f"Product {product_id}",
        "short_description": "",
        "domain": "electronics",
        "category_key": "k",
        "category_path": "k",
        "brand": "Brand",
        "model": "M",
        "price_cents": None,
        "list_price_cents": None,
        "review_count": 0,
        "availability": None,
        "inventory_count": None,
        "attributes": {},
        "tags": [],
    }


def turn(
    run, minutes, cited, shopper=SHOPPER, question="a question", answer="An answer [1]."
):
    return {
        "shopper_id": shopper,
        "agent_turn_id": run_id(run),
        "user_message": question,
        "assistant_message": answer,
        "created_at": NOW + timedelta(minutes=minutes),
        "selected_products": [product(item) for item in cited],
        "citations": [citation(index + 1, item) for index, item in enumerate(cited)],
    }


class Connection:
    """Serves a shopper's rows by the first query parameter and records every statement."""

    def __init__(self, rows):
        self.rows = rows
        self.executed = []

    def execute(self, sql, params=()):
        self.executed.append((sql, params))
        self.params = params
        return self

    def fetchall(self):
        newest_first = sorted(
            self.rows, key=lambda row: row["created_at"], reverse=True
        )
        return [row for row in newest_first if row["shopper_id"] == self.params[0]]


def get(monkeypatch, rows, cookie=TOKEN):
    connection = Connection(rows)

    @contextmanager
    def connect(**_):
        yield connection

    monkeypatch.setattr("service.main.connect", connect)
    client = TestClient(app)
    if cookie:
        client.cookies.set(COOKIE, cookie)
    return client.get("/api/labs/saved-answers"), connection


def runs_by_product(body):
    names = {run_id(name): name for name in NAMES}
    return {
        item["product_id"]: names.get(item["agent_run_id"]) for item in body["products"]
    }


def run_names(body):
    names = {run_id(name): name for name in NAMES}
    return [names[run["agent_run_id"]] for run in body["runs"]]


def test_without_a_cookie_it_is_empty_reads_nothing_and_issues_no_cookie(monkeypatch):
    response, connection = get(monkeypatch, [turn("r1", 0, [CHAIR])], cookie=None)

    assert response.status_code == 200
    assert response.json()["runs"] == []
    assert runs_by_product(response.json()) == {
        HEADPHONES: None,
        MONITOR: None,
        CHAIR: None,
    }
    assert connection.executed == []
    assert "set-cookie" not in response.headers
    assert response.headers["cache-control"] == "no-store"


def test_a_cookie_that_is_not_a_capability_is_treated_as_none(monkeypatch):
    response, connection = get(
        monkeypatch, [turn("r1", 0, [CHAIR])], cookie="not-a-token"
    )

    assert response.json()["runs"] == []
    assert connection.executed == []
    assert "set-cookie" not in response.headers


def test_it_only_selects_and_never_issues_a_cookie_or_profile(monkeypatch):
    response, connection = get(monkeypatch, [turn("r1", 0, [CHAIR])])

    assert response.status_code == 200
    assert "set-cookie" not in response.headers
    assert connection.executed
    for sql, _ in connection.executed:
        assert sql.lstrip().upper().startswith(("SELECT", "WITH"))
        for verb in ("INSERT", "UPDATE", "DELETE", "shopper_profile"):
            assert verb.lower() not in sql.lower()


def test_it_reads_only_the_resolved_shoppers_turns(monkeypatch):
    rows = [turn("mine", 0, [CHAIR]), turn("theirs", 5, [CHAIR], shopper=OTHER_SHOPPER)]

    response, connection = get(monkeypatch, rows)

    assert connection.executed[0][1][0] == SHOPPER
    assert runs_by_product(response.json())[CHAIR] == "mine"
    assert run_names(response.json()) == ["mine"]


def test_it_picks_the_newest_turn_per_product(monkeypatch):
    rows = [
        turn("setup", 0, [HEADPHONES, MONITOR, CHAIR]),
        turn("follow-up", 10, [MONITOR], question="100W?"),
        turn("setup-again", 20, [HEADPHONES, MONITOR, CHAIR]),
        turn("later-follow-up", 30, [MONITOR]),
        turn("older-chair", -5, [CHAIR]),
    ]

    body = get(monkeypatch, rows)[0].json()

    assert runs_by_product(body) == {
        HEADPHONES: "setup-again",
        MONITOR: "later-follow-up",
        CHAIR: "setup-again",
    }
    assert run_names(body) == [
        "later-follow-up",
        "setup-again",
    ]


def test_a_follow_up_is_newer_than_the_setup_run_for_the_monitor_only(monkeypatch):
    rows = [
        turn("setup", 0, [HEADPHONES, MONITOR, CHAIR]),
        turn("follow-up", 10, [MONITOR]),
    ]

    body = get(monkeypatch, rows)[0].json()

    assert runs_by_product(body) == {
        HEADPHONES: "setup",
        MONITOR: "follow-up",
        CHAIR: "setup",
    }


def test_a_turn_whose_citations_do_not_name_the_product_is_ignored(monkeypatch):
    other = 111
    rows = [turn("elsewhere", 10, [other]), turn("setup", 0, [CHAIR])]

    body = get(monkeypatch, rows)[0].json()

    assert runs_by_product(body) == {HEADPHONES: None, MONITOR: None, CHAIR: "setup"}
    assert run_names(body) == ["setup"]


def test_a_product_with_no_saved_turn_is_null_not_missing(monkeypatch):
    body = get(monkeypatch, [turn("setup", 0, [CHAIR])])[0].json()

    assert [item["product_id"] for item in body["products"]] == [
        HEADPHONES,
        MONITOR,
        CHAIR,
    ]
    assert runs_by_product(body)[HEADPHONES] is None


def test_a_run_returns_what_the_page_needs_and_only_the_cited_products(monkeypatch):
    row = turn("setup", 0, [CHAIR, 111], question="Alex asks", answer="Chair [1].")
    row["citations"] = [citation(1, CHAIR)]

    run = get(monkeypatch, [row])[0].json()["runs"][0]

    assert set(run) == {
        "agent_run_id",
        "question",
        "answer",
        "created_at",
        "citations",
        "products",
    }
    assert run["question"] == "Alex asks"
    assert run["answer"] == "Chair [1]."
    assert [item["product_id"] for item in run["products"]] == [CHAIR]
    assert [item["number"] for item in run["citations"]] == [1]


def test_a_turn_without_an_answer_is_ignored(monkeypatch):
    row = turn("declined", 10, [CHAIR])
    row["assistant_message"] = None

    body = get(monkeypatch, [row])[0].json()

    assert body["runs"] == []
