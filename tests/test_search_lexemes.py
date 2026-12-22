"""A lexeme is already stemmed, and a model number is one token, not its parts.

Measured on the reviews-2023-v2 catalog, 22 December 2026: stemming 'nois' a second time
gave 'noi', which matched 12 products where 'nois' matches 46,119, and 'mx-c720', which no
product contains, read as matched because 'c720' alone is on 165 of them.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
CHANNELS = (ROOT / "db/sql/08_search_channels.sql").read_text(encoding="utf-8")
COVERAGE = (ROOT / "db/sql/11_query_coverage.sql").read_text(encoding="utf-8")


def test_the_fallback_never_stems_a_lexeme_again():
    assert not re.search(
        r"to_tsquery\(\s*'english',\s*(string_agg\()?quote_literal", CHANNELS
    )
    assert CHANNELS.count("::tsquery") == 2


@pytest.mark.parametrize("module", ["service/live_catalog.py", "service/catalog.py"])
def test_suggestions_never_stem_a_lexeme_again(module):
    source = (ROOT / module).read_text(encoding="utf-8")
    terms = source.index("quote_literal(term)")
    assert "to_tsquery" not in source[terms - 120 : terms]
    assert "::tsquery" in source[terms : terms + 120]


def test_coverage_reads_the_whole_token_by_position_not_by_sort_order():
    assert "arr[1]" not in COVERAGE
    assert "ORDER BY word.positions[1]" in COVERAGE


@pytest.mark.aurora
def test_a_word_whose_lexeme_would_stem_again_finds_its_products():
    from service.catalog_runtime import search_schema
    from service.db import connect

    with connect() as connection:
        rows = connection.execute(
            f"""SELECT d.search_document @@ 'nois'::tsquery AS says_noise
            FROM {search_schema()}.search_fts(%s, %s::jsonb, 20) hit
            JOIN {search_schema()}.product_listing_view d USING (product_id)""",
            ("noise zzzmosaicabsent", json.dumps({"category_key": "headphones"})),
        ).fetchall()
    assert len(rows) == 20
    assert all(row["says_noise"] for row in rows)


@pytest.mark.aurora
@pytest.mark.parametrize(
    ("token", "verdict"),
    [
        ("mx-c720", "unmatched_anchor"),
        ("VG2756-4K", "matched"),
        ("usb-c", "matched"),
        ("4k-capable", "matched"),
        ("noise-canceling", "matched"),
    ],
)
def test_a_model_number_is_covered_only_as_a_whole(token, verdict):
    from service.catalog_runtime import search_schema
    from service.db import connect

    with connect() as connection:
        rows = connection.execute(
            f"SELECT verdict FROM {search_schema()}.query_term_coverage(%s)", (token,)
        ).fetchall()
    assert next(r["verdict"] for r in rows if r["verdict"] != "ignored") == verdict
