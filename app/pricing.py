"""Model pricing.

Rates are kept in one normalized shape, USD per million tokens, so the bundled
snapshot, the live LiteLLM feed and a user's override file all read the same way:

    {"input": 4, "output": 20, "cache_write_5m": 5, "cache_write_1h": 8, "cache_read": 0.2,
     "tiers": [{"above": 100000, "input": ..., ...}], "fast": 2, "geo_us": 1.1, "web_search": 0.01}

Billing rules applied (from platform.claude.com/docs/en/about-claude/pricing):
  * A request whose prompt (input + cache writes + cache reads) is above a tier
    threshold pays that tier's rates for every token category, output included.
  * Fast mode and US-only inference are multipliers on all token categories.
  * Web search is a flat per-search fee; web fetch is free beyond its tokens.
"""
from __future__ import annotations

import hashlib
import json
import re
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any

DATA_DIR = Path(__file__).parent / "data"
LITELLM_URL = "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json"
TOKEN_FIELDS = ("input", "output", "cache_write_5m", "cache_write_1h", "cache_read")
RESOLVER_VERSION = 2
_PER_MTOK = 1_000_000


@dataclass(frozen=True)
class Rates:
    input: float
    output: float
    cache_write_5m: float
    cache_write_1h: float
    cache_read: float


@dataclass(frozen=True)
class ModelPrice:
    model: str
    base: Rates
    tiers: tuple[tuple[int, Rates], ...] = ()
    fast: float | None = None
    geo_us: float = 1.0
    web_search: float = 0.01
    context: int | None = None

    def rates_for(self, prompt_tokens: int) -> Rates:
        rates = self.base
        for above, tier in self.tiers:
            if prompt_tokens > above:
                rates = tier
        return rates

    def to_dict(self) -> dict[str, Any]:
        d: dict[str, Any] = {f: getattr(self.base, f) for f in TOKEN_FIELDS}
        d["tiers"] = [{"above": above, **{f: getattr(r, f) for f in TOKEN_FIELDS}} for above, r in self.tiers]
        d.update(fast=self.fast, geo_us=self.geo_us, web_search=self.web_search, context=self.context)
        return d


@dataclass
class Usage:
    input: int = 0
    output: int = 0
    cache_write_5m: int = 0
    cache_write_1h: int = 0
    cache_read: int = 0
    web_search: int = 0

    @property
    def prompt(self) -> int:
        return self.input + self.cache_write_5m + self.cache_write_1h + self.cache_read


@dataclass
class Cost:
    input: float = 0.0
    output: float = 0.0
    cache_write_5m: float = 0.0
    cache_write_1h: float = 0.0
    cache_read: float = 0.0
    web_search: float = 0.0
    nocache: float = 0.0  # what the same request would cost with every prompt token billed as plain input

    @property
    def total(self) -> float:
        return self.input + self.output + self.cache_write_5m + self.cache_write_1h + self.cache_read + self.web_search


def compute_cost(price: ModelPrice, usage: Usage, speed: str | None = None, geo: str | None = None,
                 tiered: bool = True) -> Cost:
    rates = price.rates_for(usage.prompt) if tiered else price.base
    mult = 1.0
    if speed == "fast" and price.fast:
        mult *= price.fast
    if geo == "us":
        mult *= price.geo_us
    k = mult / _PER_MTOK
    web = usage.web_search * price.web_search
    return Cost(
        input=usage.input * rates.input * k,
        output=usage.output * rates.output * k,
        cache_write_5m=usage.cache_write_5m * rates.cache_write_5m * k,
        cache_write_1h=usage.cache_write_1h * rates.cache_write_1h * k,
        cache_read=usage.cache_read * rates.cache_read * k,
        web_search=web,
        nocache=(usage.prompt * rates.input + usage.output * rates.output) * k + web,
    )


# --------------------------------------------------------------------------- parsing

def _rates(d: dict[str, Any], fallback: Rates | None = None) -> Rates:
    inp = float(d["input"])
    return Rates(
        input=inp,
        output=float(d["output"]),
        cache_write_5m=float(d.get("cache_write_5m") if d.get("cache_write_5m") is not None
                             else (fallback.cache_write_5m if fallback else inp * 1.25)),
        cache_write_1h=float(d.get("cache_write_1h") if d.get("cache_write_1h") is not None
                             else (fallback.cache_write_1h if fallback else inp * 2)),
        cache_read=float(d.get("cache_read") if d.get("cache_read") is not None
                         else (fallback.cache_read if fallback else inp * 0.1)),
    )


def parse_model(model: str, d: dict[str, Any]) -> ModelPrice:
    base = _rates(d)
    tiers = []
    for t in sorted(d.get("tiers") or [], key=lambda t: t["above"]):
        # A tier that omits a category scales the base rate by the tier's input ratio.
        ratio = float(t["input"]) / base.input if base.input else 1.0
        scaled = Rates(*(getattr(base, f) * ratio for f in TOKEN_FIELDS))
        tiers.append((int(t["above"]), _rates({**{f: getattr(scaled, f) for f in TOKEN_FIELDS},
                                                 **{k: v for k, v in t.items() if v is not None}})))
    return ModelPrice(
        model=model,
        base=base,
        tiers=tuple(tiers),
        fast=float(d["fast"]) if d.get("fast") else None,
        geo_us=float(d.get("geo_us") or 1.0),
        web_search=float(d["web_search"]) if d.get("web_search") is not None else 0.01,
        context=int(d["context"]) if d.get("context") else None,
    )


_LITELLM_TIER = re.compile(r"^input_cost_per_token_above_(\d+)k_tokens$")


def normalize_litellm(data: dict[str, Any]) -> dict[str, dict[str, Any]]:
    """Turn LiteLLM's model_prices_and_context_window.json into normalized Anthropic entries."""
    out: dict[str, dict[str, Any]] = {}
    for key, v in data.items():
        if not isinstance(v, dict) or v.get("litellm_provider") != "anthropic" or not key.startswith("claude"):
            continue
        if v.get("input_cost_per_token") is None or v.get("output_cost_per_token") is None:
            continue

        def mtok(field: str) -> float | None:
            x = v.get(field)
            return round(float(x) * _PER_MTOK, 6) if x is not None else None

        entry: dict[str, Any] = {
            "input": mtok("input_cost_per_token"),
            "output": mtok("output_cost_per_token"),
            "cache_write_5m": mtok("cache_creation_input_token_cost"),
            "cache_write_1h": mtok("cache_creation_input_token_cost_above_1hr"),
            "cache_read": mtok("cache_read_input_token_cost"),
            "context": v.get("max_input_tokens"),
        }
        tiers = []
        for field in v:
            m = _LITELLM_TIER.match(field)
            if not m:
                continue
            n = m.group(1)
            tiers.append({
                "above": int(n) * 1000,
                "input": mtok(field),
                "output": mtok(f"output_cost_per_token_above_{n}k_tokens"),
                "cache_write_5m": mtok(f"cache_creation_input_token_cost_above_{n}k_tokens"),
                "cache_write_1h": mtok(f"cache_creation_input_token_cost_above_1hr_above_{n}k_tokens"),
                "cache_read": mtok(f"cache_read_input_token_cost_above_{n}k_tokens"),
            })
        if tiers:
            entry["tiers"] = sorted(tiers, key=lambda t: t["above"])
        extra = v.get("provider_specific_entry") or {}
        if extra.get("fast"):
            entry["fast"] = float(extra["fast"])
        if extra.get("us"):
            entry["geo_us"] = float(extra["us"])
        search = v.get("search_context_cost_per_query") or {}
        if search.get("search_context_size_medium") is not None:
            entry["web_search"] = float(search["search_context_size_medium"])
        out[key] = {k: x for k, x in entry.items() if x is not None}
    return out


def fetch_litellm(url: str = LITELLM_URL, timeout: float = 30) -> dict[str, dict[str, Any]]:
    req = urllib.request.Request(url, headers={"User-Agent": "claude-meter"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:  # noqa: S310 (fixed https URL)
        data = json.load(resp)
    models = normalize_litellm(data)
    if len(models) < 3:
        raise ValueError(f"pricing feed returned only {len(models)} Claude models")
    return models


# --------------------------------------------------------------------------- resolution

_DATE_SUFFIX = re.compile(r"-\d{8}$")


def _candidates(raw: str) -> list[str]:
    m = raw.strip().lower().split("[", 1)[0]                     # claude-sonnet-4-5[1m]
    m = re.sub(r"^(?:[a-z]{2,6}\.)?anthropic[./]", "", m)        # us.anthropic.claude-…, anthropic/claude-…
    m = re.sub(r"-v\d+(?::\d+)?$", "", m)                         # Bedrock -v1:0
    m = m.replace("@", "-")                                       # Vertex claude-opus-4-5@20251101
    out = [m]
    undated = _DATE_SUFFIX.sub("", m)
    if undated != m:
        out.append(undated)
    return out


class PriceBook:
    def __init__(self, entries: dict[str, dict[str, Any]], source: str = "", fetched_at: str | None = None):
        self.entries = entries
        self.models = {k: parse_model(k, v) for k, v in entries.items()}
        self.source = source
        self.fetched_at = fetched_at
        self._cache: dict[str, ModelPrice | None] = {}
        self._borrowed: set[str] = set()
        # Includes the resolver version so a logic change re-prices stored rows just like a price change.
        payload = json.dumps({"resolver": RESOLVER_VERSION, "entries": entries}, sort_keys=True)
        self.hash = hashlib.sha256(payload.encode()).hexdigest()[:16]

    def resolve(self, raw: str | None) -> ModelPrice | None:
        if not raw:
            return None
        if raw in self._cache:
            return self._cache[raw]
        found = None
        # Undated id first: feeds list both claude-haiku-4-5 and claude-haiku-4-5-20251001, and one model
        # should land on one key.
        cands = list(reversed(_candidates(raw)))
        for c in cands:
            if c in self.models:
                found = self.models[c]
                break
        if found is None:
            # Longest known id that prefixes the model, on a "-" boundary (claude-opus-5-5-20261101 → claude-opus-5-5).
            best = ""
            for c in cands:
                for key in self.models:
                    if len(key) > len(best) and (c == key or c.startswith(key + "-")):
                        best = key
            found = self.models.get(best) if best else None
            if found:
                self._borrowed.add(raw)
        self._cache[raw] = found
        return found

    def estimated(self, raw: str | None) -> bool:
        """True when a model has no price of its own and borrows an older family member's (prefix match)."""
        return self.resolve(raw) is not None and raw in self._borrowed

    def canonical(self, raw: str | None) -> str | None:
        """The pricing key a raw model id resolves to, else the cleaned id itself."""
        if not raw:
            return None
        p = self.resolve(raw)
        return p.model if p else _candidates(raw)[-1]


def merge_entries(*layers: dict[str, dict[str, Any]]) -> dict[str, dict[str, Any]]:
    """Later layers win field by field, so a feed that lacks e.g. a fast-mode multiplier keeps the fallback's."""
    out: dict[str, dict[str, Any]] = {}
    for layer in layers:
        for model, entry in (layer or {}).items():
            out[model] = {**out.get(model, {}), **{k: v for k, v in entry.items() if v is not None}}
    return out


def load_json(path: Path) -> dict[str, Any]:
    with open(path) as f:
        return json.load(f)


def bundled_entries() -> tuple[dict[str, dict[str, Any]], dict[str, Any]]:
    fallbacks = load_json(DATA_DIR / "pricing_fallbacks.json")["models"]
    snap = load_json(DATA_DIR / "pricing_snapshot.json")
    return merge_entries(fallbacks, snap["models"]), {"source": snap.get("source"), "fetched_at": snap.get("fetched_at")}
