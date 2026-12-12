"""`POST /api/retrieval/events/{id}/products`: one read of a search's own candidates.

The Playground's race and Shop's board show each search's leaders, which can rank
below the returned page. They read one product detail page per leader, and a detail
read can also register evidence. This route reads summaries only, in one batch, and
only for products the search recorded in its candidate pool.
"""

from __future__ import annotations

from contextlib import contextmanager
from uuid import UUID

import pytest
from fastapi.testclient import TestClient

from service import main
from service.main import app
from service.models import ProductSummary

EVENT = UUID("11111111-2222-4333-8444-555555555555")
RECORDED = {101, 202, 303}


class _Rows:
    def __init__(self, rows):
        self.rows = rows

    def fetchall(self):
        return self.rows


class _Connection:
    def __init__(self):
        self.statements: list[tuple[str, tuple]] = []

    def execute(self, sql, params=()):
        self.statements.append((sql, params))
        event, wanted = params
        assert event == EVENT
        return _Rows([{"product_id": pid} for pid in wanted if pid in RECORDED])


def _summary(product_id: int) -> ProductSummary:
    return ProductSummary(
        product_id=product_id,
        sku=f"SKU-{product_id}",
        title=f"Product {product_id}",
        short_description="",
        domain="consumer_electronics",
        category_key="monitor",
        category_path="electronics/monitors",
        brand="Brand",
        model="Model",
        price_cents=None,
        list_price_cents=None,
        review_count=0,
        availability=None,
        inventory_count=None,
        attributes={},
        tags=[],
    )


@pytest.fixture
def connection(monkeypatch) -> _Connection:
    fake = _Connection()

    @contextmanager
    def connect():
        yield fake

    monkeypatch.setattr(main, "connect", connect)
    return fake


def test_returns_recorded_candidates_in_the_order_asked_once_each(
    monkeypatch, connection
):
    asked: list[list[int]] = []

    def summaries(ids):
        asked.append(list(ids))
        return [_summary(pid) for pid in reversed(ids)]

    monkeypatch.setattr(main, "get_product_summaries", summaries)

    response = TestClient(app).post(
        f"/api/retrieval/events/{EVENT}/products", json={"product_ids": [303, 101, 303]}
    )

    assert response.status_code == 200
    body = response.json()
    assert body["search_event_id"] == str(EVENT)
    assert [item["product_id"] for item in body["products"]] == [303, 101]
    assert asked == [[303, 101]]
    assert len(connection.statements) == 1
    assert "mosaic.search_result_event" in connection.statements[0][0]


def test_refuses_a_product_the_search_did_not_record_without_naming_it(
    monkeypatch, connection
):
    def unreachable(_ids):
        raise AssertionError("hydrated a product outside the search's candidates")

    monkeypatch.setattr(main, "get_product_summaries", unreachable)

    response = TestClient(app).post(
        f"/api/retrieval/events/{EVENT}/products", json={"product_ids": [101, 999]}
    )

    assert response.status_code == 404
    assert "999" not in response.json()["detail"]


def test_needs_at_least_one_product(connection):
    response = TestClient(app).post(
        f"/api/retrieval/events/{EVENT}/products", json={"product_ids": []}
    )

    assert response.status_code == 422


def test_reports_a_previous_catalog_as_a_conflict(monkeypatch, connection):
    from service.live_catalog import ProductNotInCatalogError

    def gone(_ids):
        raise ProductNotInCatalogError("Products [101] are not in this catalog.")

    monkeypatch.setattr(main, "get_product_summaries", gone)

    response = TestClient(app).post(
        f"/api/retrieval/events/{EVENT}/products", json={"product_ids": [101]}
    )

    assert response.status_code == 409
    assert "new search" in response.json()["detail"]
