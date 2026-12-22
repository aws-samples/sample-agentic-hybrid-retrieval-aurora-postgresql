"""A cited figure must be the record's figure: not its tail, and not refused for a comma."""

from types import SimpleNamespace

import pytest

from service.models import EvidenceRecord
from service.synthesis import _claim_supported, _measurable_claims


def _supported(answer: str, source: str) -> list[bool]:
    record = EvidenceRecord(
        evidence_id=1,
        product_id=1,
        evidence_type="specification",
        source_name="listing",
        source_uri="https://example.com/1",
        revision="r1",
        title="Acme Q1",
        text=source,
    )
    claims = _measurable_claims(answer)
    assert claims, f"no measurable claim in {answer!r}"
    return [_claim_supported(claim, answer, [], [record]) for claim in claims]


@pytest.mark.parametrize(
    ("answer", "source"),
    [
        ("It reaches 20,000 Hz.", "Frequency response up to 20,000 Hz."),
        ("The battery holds 1,200 mAh.", "Battery capacity 1,200 mAh."),
        ("It charges in 1.5 hours.", "Full charge takes 1.5 hours."),
        ("It charges in 5 hours.", "Full charge takes 5 hours."),
    ],
)
def test_a_figure_copied_from_the_record_is_supported(answer, source):
    assert all(_supported(answer, source))


@pytest.mark.parametrize(
    ("answer", "source"),
    [
        ("It charges in 5 hours.", "Full charge takes 1.5 hours."),
        ("The battery holds 200 mAh.", "Battery capacity 1,200 mAh."),
        ("The screen is 8 inches.", "A 23.8 inches monitor."),
    ],
)
def test_the_tail_of_a_longer_figure_is_not_support(answer, source):
    assert not any(_supported(answer, source))


@pytest.mark.parametrize("phrase", ["not in stock", "not out of stock", "in stock"])
def test_unknown_stock_supports_no_stock_claim(phrase):
    answer = f"The Acme Q1 is {phrase}."
    claim = next(c for c in _measurable_claims(answer) if "stock" in c.value)
    unknown = SimpleNamespace(product_id=1, availability=None)
    assert not _claim_supported(claim, answer, [unknown], [])
