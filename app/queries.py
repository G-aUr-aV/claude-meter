"""Read-side aggregations for the dashboard.

Time bucketing happens in the viewer's timezone: SQL groups rows into 15-minute UTC slots (every real
UTC offset is a multiple of 15 minutes, including India's +5:30), and Python folds those slots into
local hours/days/weeks/months with zoneinfo, so DST and half-hour offsets bucket correctly.
"""
from __future__ import annotations

import re
import sqlite3
import statistics
import time
from collections import defaultdict
from dataclasses import dataclass, replace
from datetime import datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo

QUARTER = 900_000
HOUR = 3_600_000
COST_COLS = ("cost_input", "cost_output", "cost_cache_write", "cost_cache_read", "cost_tools")
TYPE_LABELS = {"input": "Input", "output": "Output", "cache_write": "Cache write", "cache_read": "Cache read",
               "tools": "Web search"}


def now_ms() -> int:
    return int(time.time() * 1000)


def model_label(model: str | None) -> str:
    if not model:
        return "Unknown"
    m = re.match(r"claude-(\d+)-(\d+)-([a-z]+)", model)  # claude-3-5-sonnet
    if m:
        return f"{m.group(3).title()} {m.group(1)}.{m.group(2)}"
    m = re.match(r"claude-(\d+)-([a-z]+)", model)  # claude-3-opus
    if m:
        return f"{m.group(2).title()} {m.group(1)}"
    m = re.match(r"claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-|$)", model)  # claude-opus-5-5, claude-opus-4
    if m:
        return f"{m.group(1).title()} {m.group(2)}" + (f".{m.group(3)}" if m.group(3) else "")
    return model


@dataclass(frozen=True)
class Filters:
    start: int | None = None
    end: int | None = None
    project: str | None = None
    model: str | None = None
    unlogged: bool = True
    tz: ZoneInfo = ZoneInfo("UTC")

    def where(self, alias: str = "", ts: bool = True) -> tuple[str, list[Any]]:
        a = f"{alias}." if alias else ""
        clauses, args = ["1=1"], []
        if ts and self.start is not None:
            clauses.append(f"{a}ts >= ?")
            args.append(self.start)
        if ts and self.end is not None:
            clauses.append(f"{a}ts < ?")
            args.append(self.end)
        if self.project:
            clauses.append(f"{a}project = ?")
            args.append(self.project)
        if self.model:
            clauses.append(f"{a}price_model = ?")
            args.append(self.model)
        if not self.unlogged:
            clauses.append(f"{a}kind = 'logged'")
        return " AND ".join(clauses), args

    def bounds(self, conn: sqlite3.Connection) -> tuple[int, int]:
        end = self.end if self.end is not None else now_ms()
        start = self.start
        if start is None:
            row = conn.execute("SELECT MIN(ts) FROM messages").fetchone()
            start = row[0] if row and row[0] is not None else end - 30 * 24 * HOUR
        return start, max(end, start + 1)


# --------------------------------------------------------------------------- time helpers

def floor_local(ms: int, tz: ZoneInfo, unit: str) -> int:
    if unit == "hour":
        return ms - ms % HOUR if _whole_hour_offset(ms, tz) else _floor_dt(ms, tz, unit)
    return _floor_dt(ms, tz, unit)


def _whole_hour_offset(ms: int, tz: ZoneInfo) -> bool:
    off = datetime.fromtimestamp(ms / 1000, tz).utcoffset()
    return off is not None and off.total_seconds() % 3600 == 0


def _floor_dt(ms: int, tz: ZoneInfo, unit: str) -> int:
    dt = datetime.fromtimestamp(ms / 1000, tz)
    if unit == "hour":
        dt = dt.replace(minute=0, second=0, microsecond=0)
    elif unit == "day":
        dt = dt.replace(hour=0, minute=0, second=0, microsecond=0)
    elif unit == "week":
        dt = (dt - timedelta(days=dt.weekday())).replace(hour=0, minute=0, second=0, microsecond=0)
    elif unit == "month":
        dt = dt.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    return int(dt.timestamp() * 1000)


def next_bucket(ms: int, tz: ZoneInfo, unit: str) -> int:
    if unit == "hour":
        return floor_local(ms + HOUR, tz, unit)
    dt = datetime.fromtimestamp(ms / 1000, tz)
    if unit == "day":
        dt = dt + timedelta(days=1)
    elif unit == "week":
        dt = dt + timedelta(days=7)
    else:
        dt = (dt.replace(day=1) + timedelta(days=32)).replace(day=1)
    return _floor_dt(int(dt.timestamp() * 1000), tz, unit)


def bucket_list(start: int, end: int, tz: ZoneInfo, unit: str, cap: int = 2000) -> list[int]:
    out, b = [], floor_local(start, tz, unit)
    while b < end and len(out) < cap:
        out.append(b)
        b = next_bucket(b, tz, unit)
    return out


def auto_unit(start: int, end: int) -> str:
    span = end - start
    if span <= 2 * 24 * HOUR:
        return "hour"
    if span <= 120 * 24 * HOUR:
        return "day"
    if span <= 2 * 365 * 24 * HOUR:
        return "week"
    return "month"


def _quarters(conn: sqlite3.Connection, f: Filters, split_expr: str, cols: str) -> list[sqlite3.Row]:
    where, args = f.where()
    return conn.execute(
        f"SELECT ts / {QUARTER} AS q, {split_expr} AS s, {cols} FROM messages WHERE {where} GROUP BY q, s",
        args).fetchall()


# --------------------------------------------------------------------------- overview

_AGG = """
  COALESCE(SUM(cost), 0) cost,
  COALESCE(SUM(cost_input), 0) cost_input, COALESCE(SUM(cost_output), 0) cost_output,
  COALESCE(SUM(cost_cache_write), 0) cost_cache_write, COALESCE(SUM(cost_cache_read), 0) cost_cache_read,
  COALESCE(SUM(cost_tools), 0) cost_tools, COALESCE(SUM(nocache_cost), 0) nocache_cost,
  COALESCE(SUM(input), 0) input, COALESCE(SUM(output), 0) output,
  COALESCE(SUM(cache_write_5m), 0) cache_write_5m, COALESCE(SUM(cache_write_1h), 0) cache_write_1h,
  COALESCE(SUM(cache_read), 0) cache_read, COALESCE(SUM(thinking), 0) thinking,
  COALESCE(SUM(web_search), 0) web_search, COALESCE(SUM(web_fetch), 0) web_fetch,
  COALESCE(SUM(CASE WHEN kind = 'unlogged' THEN cost END), 0) unlogged_cost,
  COALESCE(SUM(CASE WHEN sidechain = 1 THEN cost END), 0) subagent_cost,
  COALESCE(SUM(CASE WHEN speed = 'fast' THEN cost END), 0) fast_cost,
  COUNT(CASE WHEN kind = 'logged' THEN 1 END) messages,
  COUNT(CASE WHEN kind = 'logged' AND priced = 0 THEN 1 END) unpriced,
  COUNT(DISTINCT session_id) sessions, COUNT(DISTINCT project) projects,
  MIN(ts) first_ts, MAX(ts) last_ts
"""


def _aggregate(conn: sqlite3.Connection, f: Filters) -> dict[str, Any]:
    where, args = f.where()
    row = dict(conn.execute(f"SELECT {_AGG} FROM messages WHERE {where}", args).fetchone())
    row["cache_write"] = row["cache_write_5m"] + row["cache_write_1h"]
    row["tokens"] = row["input"] + row["output"] + row["cache_write"] + row["cache_read"]
    prompt = row["input"] + row["cache_write"] + row["cache_read"]
    row["cache_hit_rate"] = row["cache_read"] / prompt if prompt else 0.0
    row["cache_savings"] = row["nocache_cost"] - row["cost"]
    return row


def overview(conn: sqlite3.Connection, f: Filters) -> dict[str, Any]:
    start, end = f.bounds(conn)
    cur = _aggregate(conn, replace(f, start=start, end=end))
    # Shown beside the headline even when excluded, so the estimate is never hidden.
    unlogged_available = cur["unlogged_cost"] if f.unlogged else \
        _aggregate(conn, replace(f, start=start, end=end, unlogged=True))["unlogged_cost"]
    span = end - start
    prev = _aggregate(conn, replace(f, start=start - span, end=start))

    daily_map: dict[int, float] = defaultdict(float)
    for r in _quarters(conn, replace(f, start=start, end=end), "0", "SUM(cost) cost"):
        daily_map[floor_local(r["q"] * QUARTER, f.tz, "day")] += r["cost"] or 0
    days = bucket_list(start, end, f.tz, "day", cap=4000)
    daily = [round(daily_map.get(d, 0.0), 6) for d in days]
    active = [v for v in daily if v > 0]
    peak_i = max(range(len(daily)), key=lambda i: daily[i]) if daily else None

    # Month to date always means the calendar month containing "now", whatever the range.
    now = now_ms()
    m0 = _floor_dt(now, f.tz, "month")
    m1 = next_bucket(m0, f.tz, "month")
    pm0 = _floor_dt(m0 - 1, f.tz, "month")
    mtd = _aggregate(conn, replace(f, start=m0, end=now + 1))["cost"]
    last_month = _aggregate(conn, replace(f, start=pm0, end=m0))["cost"]
    elapsed = max((now - m0) / (m1 - m0), 1e-6)

    where, args = replace(f, start=start, end=end).where()
    unpriced = [r[0] for r in conn.execute(
        f"SELECT DISTINCT model FROM messages WHERE {where} AND priced = 0 AND kind = 'logged'", args)]
    return {
        "start": start, "end": end, "current": cur, "previous": prev, "unlogged_available": unlogged_available,
        "daily": {"days": days, "cost": daily},
        "active_days": len(active),
        "avg_per_active_day": sum(active) / len(active) if active else 0.0,
        "peak_day": {"day": days[peak_i], "cost": daily[peak_i]} if peak_i is not None and daily[peak_i] > 0 else None,
        "month": {"start": m0, "end": m1, "mtd": mtd, "projected": mtd / elapsed if elapsed > 0.02 else None,
                  "last_month": last_month, "elapsed": elapsed},
        "unpriced_models": unpriced,
    }


# --------------------------------------------------------------------------- time series

def timeseries(conn: sqlite3.Connection, f: Filters, unit: str, split: str, slots: dict[str, int]) -> dict[str, Any]:
    start, end = f.bounds(conn)
    if unit not in ("hour", "day", "week", "month"):
        unit = auto_unit(start, end)
    buckets = bucket_list(start, end, f.tz, unit)
    index = {b: i for i, b in enumerate(buckets)}
    n = len(buckets)
    fr = replace(f, start=start, end=end)
    token_sum = "SUM(input + output + cache_write_5m + cache_write_1h + cache_read)"

    series: list[dict[str, Any]] = []
    if split == "type":
        rows = _quarters(conn, fr, "0", ", ".join(f"SUM({c}) {c}" for c in COST_COLS)
                         + ", SUM(input) t_input, SUM(output) t_output, SUM(cache_write_5m + cache_write_1h) t_cache_write,"
                           " SUM(cache_read) t_cache_read, SUM(web_search) t_tools")
        acc = {k: ([0.0] * n, [0] * n) for k in TYPE_LABELS}
        for r in rows:
            i = index.get(floor_local(r["q"] * QUARTER, f.tz, unit))
            if i is None:
                continue
            for k in TYPE_LABELS:
                acc[k][0][i] += r[f"cost_{k}"] or 0
                acc[k][1][i] += r[f"t_{k}"] or 0
        for k, label in TYPE_LABELS.items():
            if any(acc[k][0]) or any(acc[k][1]):
                series.append({"key": k, "label": label, "cost": acc[k][0], "tokens": acc[k][1]})
    else:
        col = "project" if split == "project" else "price_model"
        rows = _quarters(conn, fr, f"COALESCE({col}, '')", f"SUM(cost) cost, {token_sum} tokens")
        totals: dict[str, float] = defaultdict(float)
        for r in rows:
            totals[r["s"]] += r["cost"] or 0
        if split == "project":
            ranked = sorted(totals, key=lambda k: -totals[k])
            keep = set(ranked[:7])
        else:
            keep = {k for k in totals if slots.get(k, -1) >= 0}
        acc2: dict[str, tuple[list[float], list[int]]] = {}
        for r in rows:
            i = index.get(floor_local(r["q"] * QUARTER, f.tz, unit))
            if i is None:
                continue
            k = r["s"] if r["s"] in keep else "__other__"
            c, t = acc2.setdefault(k, ([0.0] * n, [0] * n))
            c[i] += r["cost"] or 0
            t[i] += r["tokens"] or 0
        keys = sorted((k for k in acc2 if k != "__other__"),
                      key=(lambda k: slots.get(k, 99)) if split != "project" else (lambda k: -totals[k]))
        for idx, k in enumerate(keys):
            entry: dict[str, Any] = {"key": k, "cost": acc2[k][0], "tokens": acc2[k][1]}
            if split == "project":
                entry.update(label=project_label(k), slot=idx)
            else:
                entry.update(label=model_label(k), slot=slots.get(k, -1))
            series.append(entry)
        if "__other__" in acc2:
            series.append({"key": "__other__", "label": "Other", "slot": -1,
                           "cost": acc2["__other__"][0], "tokens": acc2["__other__"][1]})
    return {"unit": unit, "start": start, "end": end, "buckets": buckets, "series": series}


def project_label(path: str | None) -> str:
    if not path:
        return "(no project)"
    parts = [p for p in path.split("/") if p]
    return parts[-1] if parts else path


# --------------------------------------------------------------------------- breakdowns

def models(conn: sqlite3.Connection, f: Filters, slots: dict[str, int], pricebook) -> list[dict[str, Any]]:
    start, end = f.bounds(conn)
    where, args = replace(f, start=start, end=end).where()
    out = []
    for r in conn.execute(f"SELECT price_model, {_AGG} FROM messages WHERE {where} GROUP BY price_model "
                          f"ORDER BY cost DESC", args):
        d = dict(r)
        d["cache_write"] = d["cache_write_5m"] + d["cache_write_1h"]
        d["tokens"] = d["input"] + d["output"] + d["cache_write"] + d["cache_read"]
        d["model"] = d.pop("price_model")
        d["label"] = model_label(d["model"])
        d["slot"] = slots.get(d["model"], -1)
        price = pricebook.resolve(d["model"])
        d["rates"] = price.to_dict() if price else None
        out.append(d)
    return out


def projects(conn: sqlite3.Connection, f: Filters) -> list[dict[str, Any]]:
    start, end = f.bounds(conn)
    fr = replace(f, start=start, end=end)
    where, args = fr.where()
    rows = [dict(r) for r in conn.execute(
        f"SELECT project, COALESCE(SUM(cost),0) cost, COUNT(CASE WHEN kind='logged' THEN 1 END) messages, "
        f"COUNT(DISTINCT session_id) sessions, MAX(ts) last_ts, "
        f"SUM(input + output + cache_write_5m + cache_write_1h + cache_read) tokens, SUM(cache_read) cache_read, "
        f"SUM(input + cache_write_5m + cache_write_1h + cache_read) prompt "
        f"FROM messages WHERE {where} GROUP BY project ORDER BY cost DESC", args)]
    seg = 24
    span = max(end - start, 1)
    trend: dict[str, list[float]] = defaultdict(lambda: [0.0] * seg)
    for r in conn.execute(f"SELECT project, MIN({seg - 1}, (ts - ?) * {seg} / ?) b, SUM(cost) c FROM messages "
                          f"WHERE {where} GROUP BY project, b", [start, span, *args]):
        trend[r["project"]][int(r["b"])] += r["c"] or 0
    top_model = {}
    for r in conn.execute(f"SELECT project, price_model, SUM(cost) c FROM messages WHERE {where} "
                          f"GROUP BY project, price_model ORDER BY c ASC", args):
        top_model[r["project"]] = r["price_model"]
    for d in rows:
        d["label"] = project_label(d["project"])
        d["trend"] = trend.get(d["project"], [0.0] * seg)
        d["top_model"] = top_model.get(d["project"])
        d["cache_hit_rate"] = (d["cache_read"] or 0) / d["prompt"] if d["prompt"] else 0.0
    return rows


def attribution(conn: sqlite3.Connection, f: Filters) -> dict[str, Any]:
    start, end = f.bounds(conn)
    where, args = replace(f, start=start, end=end).where()

    def group(expr: str, extra: str = "", limit: int = 8) -> list[dict[str, Any]]:
        return [dict(r) for r in conn.execute(
            f"SELECT {expr} AS name, SUM(cost) cost, COUNT(CASE WHEN kind='logged' THEN 1 END) messages, "
            f"COUNT(DISTINCT session_id) sessions FROM messages WHERE {where} {extra} "
            f"GROUP BY name ORDER BY cost DESC LIMIT {limit}", args)]

    split = conn.execute(
        f"SELECT COALESCE(SUM(CASE WHEN sidechain = 0 AND kind='logged' THEN cost END),0) main, "
        f"COALESCE(SUM(CASE WHEN sidechain = 1 THEN cost END),0) subagents, "
        f"COALESCE(SUM(CASE WHEN kind = 'unlogged' THEN cost END),0) unlogged, "
        f"COUNT(DISTINCT agent_id) agents FROM messages WHERE {where}", args).fetchone()
    return {
        "split": dict(split),
        "agents": group("COALESCE(agent_type, 'subagent')", "AND sidechain = 1"),
        "skills": group("skill", "AND skill IS NOT NULL"),
        "mcp": group("mcp_server", "AND mcp_server IS NOT NULL"),
        "plugins": group("plugin", "AND plugin IS NOT NULL"),
        "effort": group("COALESCE(effort, 'default')", "AND kind = 'logged'"),
    }


def tools(conn: sqlite3.Connection, f: Filters) -> dict[str, Any]:
    start, end = f.bounds(conn)
    clauses, args = ["ts >= ?", "ts < ?"], [start, end]
    if f.project:
        clauses.append("project = ?")
        args.append(f.project)
    if f.model:
        clauses.append("price_model = ?")
        args.append(f.model)
    where = " AND ".join(clauses)
    rows = conn.execute(f"SELECT name, COUNT(*) n, SUM(sidechain) sub FROM tool_uses WHERE {where} "
                        f"GROUP BY name ORDER BY n DESC", args).fetchall()
    builtin, servers = [], defaultdict(lambda: {"calls": 0, "tools": 0})
    total = 0
    for r in rows:
        total += r["n"]
        name = r["name"]
        if name.startswith("mcp__"):
            server = name.split("__")[1] if name.count("__") >= 2 else name
            servers[server]["calls"] += r["n"]
            servers[server]["tools"] += 1
        builtin.append({"name": name, "calls": r["n"], "subagent_calls": r["sub"] or 0})
    return {
        "total": total,
        "tools": builtin[:16],
        "servers": sorted(({"name": k, **v} for k, v in servers.items()), key=lambda x: -x["calls"])[:10],
    }


def heatmap(conn: sqlite3.Connection, f: Filters) -> dict[str, Any]:
    start, end = f.bounds(conn)
    grid = [[0.0] * 24 for _ in range(7)]
    msgs = [[0] * 24 for _ in range(7)]
    for r in _quarters(conn, replace(f, start=start, end=end), "0",
                       "SUM(cost) cost, COUNT(CASE WHEN kind='logged' THEN 1 END) n"):
        dt = datetime.fromtimestamp(r["q"] * QUARTER / 1000, f.tz)
        grid[dt.weekday()][dt.hour] += r["cost"] or 0
        msgs[dt.weekday()][dt.hour] += r["n"] or 0

    # The calendar is context: always the 53 weeks ending with the range, so a short range still shows the year.
    cal_end = min(end, now_ms() + 1)
    cal_start = _floor_dt(cal_end - 370 * 24 * HOUR, f.tz, "week")
    days = bucket_list(cal_start, cal_end, f.tz, "day", cap=400)
    daily: dict[int, float] = defaultdict(float)
    for r in _quarters(conn, replace(f, start=cal_start, end=cal_end), "0", "SUM(cost) cost"):
        daily[floor_local(r["q"] * QUARTER, f.tz, "day")] += r["cost"] or 0
    return {"punchcard": grid, "punchcard_messages": msgs,
            "calendar": {"days": days, "cost": [round(daily.get(d, 0.0), 6) for d in days]}}


# --------------------------------------------------------------------------- plan limits

FIVE_HOUR = 5 * HOUR
WEEK = 7 * 24 * HOUR
TEN_MIN = 600_000
LIMIT_SPANS = {"five_hour": FIVE_HOUR, "seven_day": WEEK, "seven_day_overage_included": WEEK}


def windows(conn: sqlite3.Connection, f: Filters, start: int, end: int) -> list[dict[str, Any]]:
    """Claude plans meter the whole account in 5-hour windows. A window opens with the first message after
    the previous one ended, at that message's time rounded down to 10 minutes; that matches the resetsAt
    Claude Code records when a request is refused. Project and model filters don't apply to an account."""
    where, args = Filters(start=start, end=end, unlogged=f.unlogged).where()
    out: list[dict[str, Any]] = []
    cur: dict[str, Any] | None = None
    for r in conn.execute(f"SELECT ts, cost, kind, price_model FROM messages WHERE {where} ORDER BY ts", args):
        ts = r["ts"]
        if cur is None or ts >= cur["end"]:
            if r["kind"] != "logged":
                continue  # estimated spend is placed mid-hour, so it can't say when a window opened
            cur = {"start": ts - ts % TEN_MIN, "end": ts - ts % TEN_MIN + FIVE_HOUR, "first": ts, "last": ts,
                   "cost": 0.0, "messages": 0, "models": defaultdict(float)}
            out.append(cur)
        cur["cost"] += r["cost"] or 0
        cur["models"][r["price_model"] or "?"] += r["cost"] or 0
        if r["kind"] == "logged":
            cur["last"] = ts
            cur["messages"] += 1
    return out


def _calibrate(at_hits: list[float], past: list[float]) -> dict[str, Any]:
    """The limit in API dollars: the median spend at the last five refusals, else a heavy (90th percentile)
    past period when the account has never been refused."""
    recent = [c for c in at_hits if c > 0][-5:]
    if recent:
        return {"limit": statistics.median(recent), "basis": "hits", "samples": len(recent)}
    srt = sorted(c for c in past if c > 0)
    if srt:
        return {"limit": srt[min(len(srt) - 1, int(len(srt) * 0.9))], "basis": "heavy", "samples": len(srt)}
    return {"limit": None, "basis": None, "samples": 0}


def limits(conn: sqlite3.Connection, f: Filters, now: int | None = None) -> dict[str, Any]:
    now = now if now is not None else now_ms()
    kind = "" if f.unlogged else " AND kind = 'logged'"

    def spent(a: int, b: int) -> float:  # inclusive of b: a refusal counts the spend up to that request
        return conn.execute(f"SELECT COALESCE(SUM(cost), 0) FROM messages WHERE ts >= ? AND ts <= ?{kind}",
                            (a, b)).fetchone()[0]

    hits = [dict(r) for r in conn.execute("SELECT type, resets_at, ts FROM limit_hits ORDER BY ts")]
    for h in hits:
        span = LIMIT_SPANS.get(h["type"])
        h["cost"] = spent(h["resets_at"] - span, h["ts"]) if span else None

    wins = windows(conn, f, now - 30 * 24 * HOUR - FIVE_HOUR, now + 1)
    cur = wins[-1] if wins and wins[-1]["end"] > now else None
    five = _calibrate([h["cost"] for h in hits if h["type"] == "five_hour"], [w["cost"] for w in wins if w is not cur])
    if cur:
        elapsed = max(now - cur["start"], 15 * 60_000)
        five.update(start=cur["start"], end=cur["end"], cost=cur["cost"], messages=cur["messages"],
                    projected=cur["cost"] * FIVE_HOUR / elapsed,
                    models=sorted(({"model": k, "label": model_label(k), "cost": v} for k, v in cur["models"].items()),
                                  key=lambda x: -x["cost"]))
    else:
        five.update(start=None, end=None, cost=0.0, messages=0, projected=None, models=[])

    # Weekly limits reset at a fixed time; the latest weekly refusal tells which.
    weekly = [h for h in hits if h["type"] in ("seven_day", "seven_day_overage_included")]
    if weekly:
        anchor = weekly[-1]["resets_at"]
        w0 = anchor + (now - anchor) // WEEK * WEEK
    else:
        w0 = now - WEEK
    seven = _calibrate([h["cost"] for h in hits if h["type"] == "seven_day"],
                       [spent(w0 - k * WEEK, w0 - (k - 1) * WEEK - 1) for k in range(1, 9)])
    seven.update(start=w0, end=w0 + WEEK, resets_known=bool(weekly), cost=spent(w0, now))

    burn = conn.execute("SELECT COALESCE(SUM(cost), 0) FROM messages WHERE kind = 'logged' AND ts > ? AND ts <= ?",
                        (now - 15 * 60_000, now)).fetchone()[0] * 4
    hit_times = [h["ts"] for h in hits if h["type"] == "five_hour"]
    recent = [{"start": w["start"], "end": w["end"], "cost": w["cost"], "messages": w["messages"],
               "hit": any(w["start"] <= t < w["end"] for t in hit_times)} for w in wins[-12:]]
    return {"now": now, "burn_per_hour": burn, "five_hour": five, "seven_day": seven, "windows": recent,
            "hits": hits[-20:]}


# --------------------------------------------------------------------------- sessions

SESSION_SORTS = {"cost": "cost DESC", "recent": "last_ts DESC", "tokens": "tokens DESC",
                 "duration": "(last_ts - first_ts) DESC", "messages": "messages DESC", "oldest": "first_ts ASC"}


def sessions(conn: sqlite3.Connection, f: Filters, q: str | None, sort: str, limit: int, offset: int) -> dict[str, Any]:
    start, end = f.bounds(conn)
    where, args = replace(f, start=start, end=end).where("m")
    if q:
        like = f"%{q.strip()}%"
        where += (" AND (s.title LIKE ? OR s.first_prompt LIKE ? OR s.last_prompt LIKE ? OR s.agent_name LIKE ? "
                  "OR m.project LIKE ? OR m.session_id LIKE ? OR m.git_branch LIKE ?)")
        args += [like] * 7
    base = (f"FROM messages m LEFT JOIN sessions s ON s.session_id = m.session_id WHERE {where} "
            f"GROUP BY m.session_id")
    total = conn.execute(f"SELECT COUNT(*) FROM (SELECT 1 {base})", args).fetchone()[0]
    rows = conn.execute(
        f"SELECT m.session_id, MIN(m.ts) first_ts, MAX(m.ts) last_ts, SUM(m.cost) cost, "
        f"SUM(CASE WHEN m.kind='unlogged' THEN m.cost ELSE 0 END) unlogged_cost, "
        f"SUM(CASE WHEN m.sidechain=1 THEN m.cost ELSE 0 END) subagent_cost, "
        f"SUM(m.input + m.output + m.cache_write_5m + m.cache_write_1h + m.cache_read) tokens, "
        f"SUM(m.cache_read) cache_read, SUM(m.input + m.cache_write_5m + m.cache_write_1h + m.cache_read) prompt, "
        f"COUNT(CASE WHEN m.kind='logged' THEN 1 END) messages, COUNT(DISTINCT m.agent_id) agents, "
        f"GROUP_CONCAT(DISTINCT m.price_model) models, MAX(m.project) project, MAX(m.git_branch) branch, "
        f"MAX(s.title) title, MAX(s.agent_name) agent_name, MAX(s.first_prompt) first_prompt, "
        f"MAX(s.last_prompt) last_prompt {base} ORDER BY {SESSION_SORTS.get(sort, SESSION_SORTS['cost'])} "
        f"LIMIT ? OFFSET ?", [*args, limit, offset]).fetchall()
    out = []
    for r in rows:
        d = dict(r)
        d["models"] = sorted(set((d["models"] or "").split(","))) if d["models"] else []
        d["project_label"] = project_label(d["project"])
        d["cache_hit_rate"] = (d["cache_read"] or 0) / d["prompt"] if d["prompt"] else 0.0
        d["display_title"] = d["title"] or d["agent_name"] or d["first_prompt"] or d["last_prompt"] or "Untitled session"
        out.append(d)
    return {"total": total, "rows": out, "limit": limit, "offset": offset}


def session_detail(conn: sqlite3.Connection, sid: str, slots: dict[str, int]) -> dict[str, Any] | None:
    meta = conn.execute("SELECT * FROM sessions WHERE session_id = ?", (sid,)).fetchone()
    agg = conn.execute(f"SELECT {_AGG}, MAX(project) project, MAX(cwd) cwd, MAX(git_branch) branch, "
                       f"MAX(version) version FROM messages WHERE session_id = ?", (sid,)).fetchone()
    if not agg or agg["first_ts"] is None:
        return None
    totals = dict(agg)
    totals["cache_write"] = totals["cache_write_5m"] + totals["cache_write_1h"]
    totals["tokens"] = totals["input"] + totals["output"] + totals["cache_write"] + totals["cache_read"]
    prompt = totals["input"] + totals["cache_write"] + totals["cache_read"]
    totals["cache_hit_rate"] = totals["cache_read"] / prompt if prompt else 0.0
    totals["cache_savings"] = totals["nocache_cost"] - totals["cost"]
    timeline = [list(r) for r in conn.execute(
        "SELECT ts, price_model, cost, input, output, cache_write_5m + cache_write_1h, cache_read, sidechain, kind "
        "FROM messages WHERE session_id = ? ORDER BY ts LIMIT 20000", (sid,))]
    by_model = [dict(r, label=model_label(r["price_model"]), slot=slots.get(r["price_model"], -1)) for r in conn.execute(
        "SELECT price_model, SUM(cost) cost, COUNT(CASE WHEN kind='logged' THEN 1 END) messages, "
        "SUM(input + output + cache_write_5m + cache_write_1h + cache_read) tokens "
        "FROM messages WHERE session_id = ? GROUP BY price_model ORDER BY cost DESC", (sid,))]
    agents = [dict(r) for r in conn.execute(
        "SELECT agent_id, MAX(agent_type) agent_type, SUM(cost) cost, COUNT(*) messages, MIN(ts) first_ts, MAX(ts) last_ts "
        "FROM messages WHERE session_id = ? AND sidechain = 1 GROUP BY agent_id ORDER BY cost DESC LIMIT 50", (sid,))]
    tool_rows = [dict(r) for r in conn.execute(
        "SELECT name, COUNT(*) calls FROM tool_uses WHERE session_id = ? GROUP BY name ORDER BY calls DESC LIMIT 20", (sid,))]
    tracker = conn.execute("SELECT * FROM tracker_snapshots WHERE session_id = ? ORDER BY total_cost DESC LIMIT 1",
                           (sid,)).fetchone()
    run = None
    if tracker:
        # The tracker counts the whole app process, which can host several sessions.
        st = tracker["start_time"]
        snaps = conn.execute("SELECT session_id, MAX(total_cost) total, MAX(snapshot_ts) last FROM tracker_snapshots "
                             "WHERE start_time = ? GROUP BY session_id", (st,)).fetchall()
        members = [r["session_id"] for r in snaps]
        last = max((r["last"] or st) for r in snaps)
        ph = ",".join("?" * len(members))
        logged_in_run = conn.execute(
            f"SELECT COALESCE(SUM(m.cost), 0) FROM messages m WHERE m.kind = 'logged' AND m.ts >= ? AND m.ts <= ? "
            f"AND EXISTS (SELECT 1 FROM message_sessions ms WHERE ms.key = m.key AND ms.session_id IN ({ph}))",
            [st, last, *members]).fetchone()[0]
        unlogged_in_run = conn.execute("SELECT COALESCE(SUM(cost), 0) FROM messages WHERE kind = 'unlogged' AND key LIKE ?",
                                       (f"unlogged:{st}:%",)).fetchone()[0]
        run = {"total_cost": max(r["total"] for r in snaps), "sessions": len(members), "start_time": st,
               "logged_cost": logged_in_run, "unlogged_cost": unlogged_in_run}
    m = dict(meta) if meta else {}
    return {
        "session_id": sid,
        "title": m.get("title") or m.get("agent_name") or m.get("first_prompt") or m.get("last_prompt") or "Untitled session",
        "first_prompt": m.get("first_prompt"), "last_prompt": m.get("last_prompt"),
        "project": totals.pop("project"), "project_label": project_label(agg["project"]),
        "cwd": totals.pop("cwd"), "branch": totals.pop("branch"), "version": totals.pop("version"),
        "totals": totals, "timeline": timeline, "models": by_model, "agents": agents, "tools": tool_rows,
        "tracker": {"total_cost": tracker["total_cost"], "api_ms": tracker["api_ms"],
                    "lines_added": tracker["lines_added"], "lines_removed": tracker["lines_removed"],
                    "start_time": tracker["start_time"]} if tracker else None,
        "run": run,
    }


# --------------------------------------------------------------------------- misc

def filter_options(conn: sqlite3.Connection, slots: dict[str, int]) -> dict[str, Any]:
    projects_ = [{"value": r["project"], "label": project_label(r["project"]), "cost": r["c"]} for r in conn.execute(
        "SELECT project, SUM(cost) c FROM messages WHERE project IS NOT NULL GROUP BY project ORDER BY c DESC")]
    models_ = [{"value": r["price_model"], "label": model_label(r["price_model"]), "cost": r["c"],
                "slot": slots.get(r["price_model"], -1)} for r in conn.execute(
        "SELECT price_model, SUM(cost) c FROM messages WHERE price_model IS NOT NULL GROUP BY price_model ORDER BY c DESC")]
    span = conn.execute("SELECT MIN(ts), MAX(ts) FROM messages").fetchone()
    return {"projects": projects_, "models": models_, "first_ts": span[0], "last_ts": span[1]}


def export_rows(conn: sqlite3.Connection, f: Filters) -> tuple[list[str], list[list[Any]]]:
    start, end = f.bounds(conn)
    acc: dict[tuple[int, str, str], list[float]] = defaultdict(lambda: [0.0] * 8)
    cols = ("input", "output", "cache_write_5m", "cache_write_1h", "cache_read", "web_search", "cost", "nocache_cost")
    for r in _quarters(conn, replace(f, start=start, end=end), "COALESCE(price_model,'') || '|' || COALESCE(project,'')",
                       ", ".join(f"SUM({c}) {c}" for c in cols)):
        model, _, project = r["s"].partition("|")
        k = (floor_local(r["q"] * QUARTER, f.tz, "day"), model, project)
        for i, c in enumerate(cols):
            acc[k][i] += r[c] or 0
    header = ["date", "model", "project", *cols]
    rows = []
    for (day, model, project), v in sorted(acc.items()):
        date = datetime.fromtimestamp(day / 1000, f.tz).date().isoformat()
        rows.append([date, model, project, *(int(x) for x in v[:6]), round(v[6], 6), round(v[7], 6)])
    return header, rows
