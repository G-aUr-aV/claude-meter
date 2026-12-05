import pytest

from app.pricing import PriceBook, Usage, bundled_entries, compute_cost, merge_entries, normalize_litellm


@pytest.fixture(scope="module")
def book() -> PriceBook:
    entries, _ = bundled_entries()
    return PriceBook(entries)


def test_matches_claude_code_tracker_to_the_digit(book):
    # A real session: Claude Code's own tracker recorded $0.3910276 for exactly this usage (1h cache writes).
    price = book.resolve("claude-opus-5-5")
    c = compute_cost(price, Usage(input=2, output=711, cache_read=43558, cache_write_1h=46011))
    assert c.total == pytest.approx(0.3910276, abs=1e-9)


def test_cache_write_ttls_have_their_own_rates(book):
    price = book.resolve("claude-opus-5-5")
    five = compute_cost(price, Usage(cache_write_5m=1_000_000)).total
    hour = compute_cost(price, Usage(cache_write_1h=1_000_000)).total
    assert (five, hour) == (pytest.approx(5.0), pytest.approx(8.0))


def test_cache_read_multiplier_differs_by_model(book):
    reads = Usage(cache_read=1_000_000)
    assert compute_cost(book.resolve("claude-fable-5-1"), reads).total == pytest.approx(0.25)   # 0.025x
    assert compute_cost(book.resolve("claude-opus-5-5"), reads).total == pytest.approx(0.20)    # 0.05x
    assert compute_cost(book.resolve("claude-sonnet-5-5"), reads).total == pytest.approx(0.10)  # 0.05x
    assert compute_cost(book.resolve("claude-opus-5"), reads).total == pytest.approx(0.50)      # 0.1x


def test_prompt_tier_reprices_every_category_including_output(book):
    price = book.resolve("claude-haiku-5-5")
    at = compute_cost(price, Usage(input=50_000, cache_read=50_000, output=1_000_000))
    over = compute_cost(price, Usage(input=50_001, cache_read=50_000, output=1_000_000))
    assert at.output == pytest.approx(0.5)      # 100,000-token prompt is not over the threshold
    assert over.output == pytest.approx(2.5)    # 100,001 is: output pays the higher rate too
    assert over.cache_read == pytest.approx(50_000 * 0.05 / 1e6)


def test_fast_mode_and_us_geo_multiply_tokens_not_search(book):
    price = book.resolve("claude-opus-5-5")
    u = Usage(input=1_000_000, output=1_000_000, web_search=3)
    base = compute_cost(price, u)
    fast_us = compute_cost(price, u, speed="fast", geo="us")
    assert base.total == pytest.approx(4 + 20 + 0.03)
    assert fast_us.input + fast_us.output == pytest.approx((4 + 20) * 2 * 1.1)
    assert fast_us.web_search == pytest.approx(0.03)


def test_nocache_cost_bills_prompt_as_plain_input(book):
    price = book.resolve("claude-opus-5-5")
    c = compute_cost(price, Usage(input=10, cache_read=1_000_000, cache_write_5m=1_000, output=100))
    assert c.nocache == pytest.approx(((10 + 1_000_000 + 1_000) * 4 + 100 * 20) / 1e6)


@pytest.mark.parametrize("raw,expected", [
    ("claude-opus-5-5", "claude-opus-5-5"),
    ("claude-haiku-4-5-20251001", "claude-haiku-4-5"),
    ("claude-sonnet-4-5[1m]", "claude-sonnet-4-5"),
    ("us.anthropic.claude-opus-4-5-20251101-v1:0", "claude-opus-4-5"),
    ("claude-opus-4-5@20251101", "claude-opus-4-5"),
    ("anthropic/claude-sonnet-5", "claude-sonnet-5"),
    ("claude-opus-5-5-20270101", "claude-opus-5-5"),
    ("claude-3-5-sonnet-20241022", "claude-3-5-sonnet"),
    ("claude-sonnet-4-20250514", "claude-sonnet-4"),
])
def test_model_resolution(book, raw, expected):
    assert book.resolve(raw).model == expected


def test_unknown_model_is_unpriced(book):
    assert book.resolve("gpt-9") is None
    assert book.canonical("gpt-9") == "gpt-9"


def test_fable_5_2_has_its_own_price_offline(book):
    # Before it was listed, claude-fable-5-2 borrowed claude-fable-5's $10/$50 by prefix.
    price = book.resolve("claude-fable-5-2")
    assert (price.model, price.base.input, price.base.output) == ("claude-fable-5-2", 8, 40)
    assert not book.estimated("claude-fable-5-2")


def test_prefix_match_is_flagged_as_estimated(book):
    assert book.resolve("claude-opus-5-5-preview").model == "claude-opus-5-5"
    assert book.estimated("claude-opus-5-5-preview")
    assert not book.estimated("claude-opus-5-5-20270101")  # a dated id is the same model
    assert not book.estimated("gpt-9")


def test_normalize_litellm_reads_tiers_and_multipliers():
    raw = {
        "claude-x-1": {
            "litellm_provider": "anthropic", "input_cost_per_token": 1e-7, "output_cost_per_token": 5e-7,
            "cache_creation_input_token_cost": 1.25e-7, "cache_creation_input_token_cost_above_1hr": 2e-7,
            "cache_read_input_token_cost": 1e-8, "input_cost_per_token_above_100k_tokens": 5e-7,
            "output_cost_per_token_above_100k_tokens": 2.5e-6,
            "provider_specific_entry": {"us": 1.1, "fast": 2},
            "search_context_cost_per_query": {"search_context_size_medium": 0.01},
        },
        "gpt-4": {"litellm_provider": "openai", "input_cost_per_token": 1e-6, "output_cost_per_token": 1e-6},
    }
    out = normalize_litellm(raw)
    assert list(out) == ["claude-x-1"]
    e = out["claude-x-1"]
    assert (e["input"], e["output"], e["cache_write_1h"], e["fast"], e["geo_us"]) == (0.1, 0.5, 0.2, 2.0, 1.1)
    assert e["tiers"][0]["above"] == 100_000 and e["tiers"][0]["output"] == 2.5


def test_merge_keeps_fields_the_newer_layer_lacks():
    merged = merge_entries({"m": {"input": 5, "output": 25, "fast": 6}}, {"m": {"input": 4, "output": 20}})
    assert merged["m"] == {"input": 4, "output": 20, "fast": 6}


def test_hash_changes_with_prices():
    a = PriceBook({"m": {"input": 1, "output": 2}})
    b = PriceBook({"m": {"input": 1, "output": 3}})
    assert a.hash != b.hash
