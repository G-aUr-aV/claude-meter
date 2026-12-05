"""Incremental ingestion of Claude Code transcripts (~/.claude/projects/**/*.jsonl).

Each file keeps a checkpoint: the byte offset just past the last complete line read, plus
inode, size, mtime and a fingerprint of the first bytes. A cycle stats every file, skips the
unchanged ones and reads only the appended bytes of the rest. Parsed rows and the new offset
commit in one transaction, so a crash can neither skip nor double-count lines.

Correctness notes, learned from the logs themselves:
  * One API response is written as several lines (one per content block) that repeat the same
    message.id + requestId. Early lines can carry partial usage (e.g. output_tokens 8, then 599),
    so duplicates merge by taking the max of every counter rather than keeping the first line.
  * Resumed sessions copy history into new files; the (message.id, requestId) key dedups them.
  * Transcripts don't record every API call Claude Code makes (classifiers, titles, summaries…).
    Claude Code's own tracker (`cost-state` lines) does, as one cumulative counter per app process that
    can be written into several sessions. `reconcile_runs` turns the per-run gap into kind='unlogged' rows.
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import threading
import time
from dataclasses import dataclass, field, fields
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable, Iterator

from . import db
from .config import Settings
from .pricing import PriceBook, Usage, bundled_entries, compute_cost, fetch_litellm, load_json, merge_entries

log = logging.getLogger("claude_meter.ingest")

CHUNK = 8 * 1024 * 1024
HEAD_BYTES = 512
MAX_META_LINE = 64 * 1024          # title/prompt records are small; don't json-parse big tool results for them
MAX_PROMPT_LINE = 256 * 1024
SKIP_DIRS = {"tool-results", "memory", "scripts"}
TS_RE = re.compile(rb'"timestamp":"([0-9T:.\-]+Z)"')
TOKEN_COLS = ("input", "output", "cache_write_5m", "cache_write_1h", "cache_read", "web_search")
RECONCILE_VERSION = 2  # 2: per app-process run (v1 reconciled per session and double-counted shared runs)
INGEST_VERSION = 2  # 2: reads plan-limit refusals; files indexed before it are scanned once for them


def parse_ts(value: Any) -> int | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        return int(datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp() * 1000)
    except ValueError:
        return None


def project_of(cwd: str | None) -> str | None:
    """Group worktrees under their repository, and Claude's throwaway scratch dirs under one bucket."""
    if not cwd:
        return None
    p = cwd.rstrip("/") or "/"
    i = p.find("/.claude/worktrees/")
    if i != -1:
        p = p[:i]
    j = p.find("/scratch-workspaces/")
    if j != -1:
        p = p[: j + len("/scratch-workspaces")]
    return p


def usage_of(u: dict[str, Any]) -> Usage:
    cc = u.get("cache_creation") or {}
    total_cw = int(u.get("cache_creation_input_tokens") or 0)
    c5, c1 = cc.get("ephemeral_5m_input_tokens"), cc.get("ephemeral_1h_input_tokens")
    if c5 is None and c1 is None:
        c5, c1 = total_cw, 0
    c5, c1 = int(c5 or 0), int(c1 or 0)
    if c5 + c1 < total_cw:  # unattributed remainder bills at the default (5m) write rate
        c5 += total_cw - c5 - c1
    return Usage(
        input=int(u.get("input_tokens") or 0),
        output=int(u.get("output_tokens") or 0),
        cache_write_5m=c5,
        cache_write_1h=c1,
        cache_read=int(u.get("cache_read_input_tokens") or 0),
    )


@dataclass
class Part:
    """One billable unit: an API response, or one model's share of a multi-model response."""
    key: str
    ts: int
    session_id: str | None
    cwd: str | None
    git_branch: str | None
    model: str
    usage: Usage
    thinking: int = 0
    web_fetch: int = 0
    speed: str | None = None
    geo: str | None = None
    sidechain: int = 0
    agent_id: str | None = None
    agent_type: str | None = None
    skill: str | None = None
    plugin: str | None = None
    mcp_server: str | None = None
    effort: str | None = None
    version: str | None = None

    def merge(self, other: "Part") -> None:
        for f in fields(Usage):
            setattr(self.usage, f.name, max(getattr(self.usage, f.name), getattr(other.usage, f.name)))
        self.thinking = max(self.thinking, other.thinking)
        self.web_fetch = max(self.web_fetch, other.web_fetch)
        self.ts = min(self.ts, other.ts)
        for name in ("session_id", "cwd", "git_branch", "speed", "geo", "agent_id", "agent_type", "skill",
                     "plugin", "mcp_server", "effort", "version"):
            if getattr(self, name) is None:
                setattr(self, name, getattr(other, name))


def parts_from_assistant(d: dict[str, Any]) -> list[Part]:
    msg = d.get("message") or {}
    model = msg.get("model")
    usage = msg.get("usage")
    ts = parse_ts(d.get("timestamp"))
    if not model or model == "<synthetic>" or not isinstance(usage, dict) or ts is None:
        return []
    mid, rid = msg.get("id"), d.get("requestId")
    if mid and rid:
        key = f"{mid}:{rid}"
    elif mid:
        key = f"id:{mid}"
    else:
        key = f"uuid:{d.get('uuid')}"

    # `usage.iterations` is the per-attempt billing record (fallbacks, advisor calls…). Use it when it
    # holds more than the single attempt the top-level usage already describes. Each attempt is its own
    # request and row, because a prompt-size tier applies per request, never to a sum of them.
    iterations = [it for it in usage.get("iterations") or [] if isinstance(it, dict)]
    if len(iterations) > 1 or any(it.get("model") for it in iterations):
        attempts = [(it.get("model") or model, usage_of(it)) for it in iterations]
    else:
        attempts = [(model, usage_of(usage))]
    stu = usage.get("server_tool_use") or {}
    primary = next((i for i, (m, _) in enumerate(attempts) if m == model), 0)
    attempts[primary][1].web_search = int(stu.get("web_search_requests") or 0)

    common = dict(
        session_id=d.get("sessionId"), cwd=d.get("cwd"), git_branch=d.get("gitBranch"),
        speed=usage.get("speed"), geo=usage.get("inference_geo"),
        sidechain=1 if d.get("isSidechain") else 0, agent_id=d.get("agentId"),
        agent_type=d.get("attributionAgent"), skill=d.get("attributionSkill"), plugin=d.get("attributionPlugin"),
        mcp_server=d.get("attributionMcpServer"), effort=d.get("effort"), version=d.get("version"),
    )
    parts = []
    for i, (m, u) in enumerate(attempts):
        parts.append(Part(
            key=key if i == primary else f"{key}:{i}", ts=ts, model=m, usage=u,
            thinking=int((usage.get("output_tokens_details") or {}).get("thinking_tokens") or 0) if i == primary else 0,
            web_fetch=int(stu.get("web_fetch_requests") or 0) if i == primary else 0,
            **common,
        ))
    return parts


def limit_hit(d: dict[str, Any]) -> tuple[str, int, int, str | None] | None:
    """A request refused at a plan limit: (limit type, window end ms, refusal ms, session)."""
    q = d.get("quotaLimits")
    if not isinstance(q, dict) or q.get("status") != "rejected" or not q.get("rateLimitType"):
        return None
    ts, resets = parse_ts(d.get("timestamp")), q.get("resetsAt")
    if ts is None or not isinstance(resets, (int, float)):
        return None
    return str(q["rateLimitType"]), int(resets * 1000), ts, d.get("sessionId")


def tool_uses_from_assistant(d: dict[str, Any]) -> list[tuple[str, str]]:
    out = []
    for block in (d.get("message") or {}).get("content") or []:
        if isinstance(block, dict) and block.get("type") in ("tool_use", "server_tool_use") and block.get("id"):
            out.append((block["id"], str(block.get("name") or "unknown")))
    return out


def prompt_text(d: dict[str, Any]) -> str | None:
    if d.get("isMeta") or d.get("isSidechain"):
        return None
    content = (d.get("message") or {}).get("content")
    if isinstance(content, list):
        texts = [b.get("text") for b in content if isinstance(b, dict) and b.get("type") == "text"]
        content = texts[0] if texts else None
    if not isinstance(content, str):
        return None
    text = " ".join(content.split())
    if not text or text.startswith("<") or text.startswith("Caveat:"):
        return None
    return text[:280]


def iter_jsonl(root: Path) -> Iterator[Path]:
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
        for name in filenames:
            if name.endswith(".jsonl"):
                yield Path(dirpath) / name


@dataclass
class Batch:
    parts: dict[str, Part] = field(default_factory=dict)
    tools: dict[str, tuple] = field(default_factory=dict)
    trackers: list[tuple] = field(default_factory=list)
    limits: list[tuple] = field(default_factory=list)
    sessions: dict[str, dict[str, str]] = field(default_factory=dict)
    members: set[tuple[str, str]] = field(default_factory=set)

    def add_part(self, p: Part) -> None:
        if p.session_id:
            self.members.add((p.key, p.session_id))
        if p.key in self.parts:
            self.parts[p.key].merge(p)
        else:
            self.parts[p.key] = p

    def session(self, sid: str) -> dict[str, str]:
        return self.sessions.setdefault(sid, {})


class Ingestor:
    def __init__(self, settings: Settings):
        self.settings = settings
        self.conn = db.connect(settings.db_path)
        db.init(self.conn)
        self.lock = threading.RLock()
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._requests: set[str] = set()
        self._thread: threading.Thread | None = None
        self._prompted = {r[0] for r in self.conn.execute(
            "SELECT session_id FROM sessions WHERE first_prompt IS NOT NULL")}
        self.data_version = int(db.get_meta(self.conn, "data_version", 0))
        self._limits_ready = db.get_meta(self.conn, "ingest_version") == INGEST_VERSION
        self.status: dict[str, Any] = {
            "state": "starting", "cycles": 0, "last_cycle_at": None, "last_cycle_ms": None,
            "files_changed": 0, "rows_changed": 0, "progress": None, "errors": [],
            "pricing_error": None, "pricing_checked_at": db.get_meta(self.conn, "pricing_checked_at"),
        }
        self.pricebook = self._load_pricebook()
        self._sync_pricing()
        if db.get_meta(self.conn, "reconcile_version") != RECONCILE_VERSION:
            with self.lock:
                self.reconcile_all()
                db.set_meta(self.conn, "reconcile_version", RECONCILE_VERSION)
                self._bump()

    # ------------------------------------------------------------------ lifecycle

    def start(self) -> None:
        self._thread = threading.Thread(target=self._loop, name="claude-meter-ingest", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        self._wake.set()
        if self._thread:
            self._thread.join(timeout=10)

    def request(self, what: str) -> None:
        self._requests.add(what)
        self._wake.set()

    def _loop(self) -> None:
        while not self._stop.is_set():
            try:
                if "refresh_pricing" in self._requests:
                    self._requests.discard("refresh_pricing")
                    self.refresh_pricing()
                self.run_cycle()
                self._maybe_refresh_pricing()
            except Exception as exc:  # keep the service alive; surface the error in /api/status
                log.exception("ingest cycle failed")
                self._error(f"cycle: {exc}")
            self._wake.wait(self.settings.poll_seconds)
            self._wake.clear()

    def _error(self, msg: str) -> None:
        errs = self.status["errors"]
        errs.append({"at": int(time.time() * 1000), "message": msg[:500]})
        del errs[:-20]

    # ------------------------------------------------------------------ pricing

    def _load_pricebook(self) -> PriceBook:
        entries, info = bundled_entries()
        source, fetched_at = f"bundled snapshot ({info['source']})", info.get("fetched_at")
        live = db.get_meta(self.conn, "pricing_live")
        if live and live.get("models"):
            entries = merge_entries(entries, live["models"])
            source, fetched_at = live.get("source", "live"), live.get("fetched_at")
        path = self.settings.pricing_overrides
        if path and path.exists():
            try:
                raw = load_json(path)
                entries = merge_entries(entries, raw.get("models", raw))
                source += f" + overrides ({path.name})"
            except (OSError, ValueError) as exc:
                self._error(f"pricing overrides: {exc}")
        return PriceBook(entries, source=source, fetched_at=fetched_at)

    def _sync_pricing(self) -> None:
        """Re-price everything when the effective price table differs from the one rows were priced with."""
        if db.get_meta(self.conn, "pricing_hash") != self.pricebook.hash:
            with self.lock:
                self.recompute_costs()
                db.set_meta(self.conn, "pricing_hash", self.pricebook.hash)
                self.conn.commit()

    def refresh_pricing(self) -> bool:
        now = datetime.now(timezone.utc).replace(microsecond=0).isoformat()
        self.status["pricing_checked_at"] = now
        db.set_meta(self.conn, "pricing_checked_at", now)
        self.conn.commit()
        try:
            models = fetch_litellm(self.settings.pricing_url)
        except Exception as exc:
            self.status["pricing_error"] = f"{type(exc).__name__}: {exc}"
            log.warning("pricing refresh failed: %s", exc)
            return False
        self.status["pricing_error"] = None
        db.set_meta(self.conn, "pricing_live", {"models": models, "fetched_at": now, "source": self.settings.pricing_url})
        self.conn.commit()
        self.pricebook = self._load_pricebook()
        self._sync_pricing()
        return True

    def _maybe_refresh_pricing(self) -> None:
        hours = self.settings.pricing_refresh_hours
        if hours <= 0:
            return
        last = self.status.get("pricing_checked_at")
        if last:
            age = time.time() - datetime.fromisoformat(last).timestamp()
            if age < hours * 3600:
                return
        self.refresh_pricing()

    def recompute_costs(self) -> None:
        rows = self.conn.execute(
            "SELECT id, model, input, output, cache_write_5m, cache_write_1h, cache_read, web_search, speed, geo "
            "FROM messages WHERE kind = 'logged'").fetchall()
        self.conn.executemany("UPDATE tool_uses SET price_model = ? WHERE price_model = ?",
                              [(self.pricebook.canonical(m), m) for (m,) in
                               self.conn.execute("SELECT DISTINCT price_model FROM tool_uses WHERE price_model IS NOT NULL")])
        updates = []
        for r in rows:
            u = Usage(r["input"], r["output"], r["cache_write_5m"], r["cache_write_1h"], r["cache_read"], r["web_search"])
            cols = self._cost_columns(r["model"], u, r["speed"], r["geo"])
            updates.append((*cols.values(), r["id"]))
        if updates:
            sets = ", ".join(f"{c} = ?" for c in self._cost_columns("x", Usage(), None, None))
            self.conn.executemany(f"UPDATE messages SET {sets} WHERE id = ?", updates)
        self.reconcile_all()
        self.assign_model_slots()
        self._bump()

    def _cost_columns(self, model: str, usage: Usage, speed: str | None, geo: str | None,
                      tiered: bool = True) -> dict[str, Any]:
        price = self.pricebook.resolve(model)
        if price is None:
            return {"price_model": self.pricebook.canonical(model), "priced": 0, "cost": 0.0, "cost_input": 0.0,
                    "cost_output": 0.0, "cost_cache_write": 0.0, "cost_cache_read": 0.0, "cost_tools": 0.0,
                    "nocache_cost": 0.0}
        c = compute_cost(price, usage, speed, geo, tiered=tiered)
        return {"price_model": price.model, "priced": 1, "cost": c.total, "cost_input": c.input,
                "cost_output": c.output, "cost_cache_write": c.cache_write_5m + c.cache_write_1h,
                "cost_cache_read": c.cache_read, "cost_tools": c.web_search, "nocache_cost": c.nocache}

    # ------------------------------------------------------------------ scanning

    def run_cycle(self) -> dict[str, Any]:
        with self.lock:
            t0 = time.time()
            backfilled = 0 if self._limits_ready else self.backfill_limits()
            known = {r["path"]: dict(r) for r in self.conn.execute("SELECT * FROM files")}
            todo: list[tuple[Path, os.stat_result]] = []
            seen: set[str] = set()
            for root in self.settings.sources:
                if not root.exists():
                    continue
                for path in iter_jsonl(root):
                    key = str(path)
                    seen.add(key)
                    try:
                        st = path.stat()
                    except OSError:
                        continue
                    row = known.get(key)
                    if row and not row["missing"] and row["inode"] == st.st_ino and row["size"] == st.st_size \
                            and row["mtime_ns"] == st.st_mtime_ns:
                        continue
                    todo.append((path, st))
            gone = [p for p, r in known.items() if p not in seen and not r["missing"]]
            if gone:  # Claude Code prunes old transcripts; their rows stay, only the checkpoint is flagged
                self.conn.executemany("UPDATE files SET missing = 1 WHERE path = ?", [(p,) for p in gone])
                self.conn.commit()

            total = sum(max(0, st.st_size - (known.get(str(p)) or {}).get("offset", 0)) for p, st in todo)
            self.status.update(state="indexing" if total > 50_000_000 else "scanning",
                               progress={"done": 0, "total": total} if total else None)
            touched: set[str] = set()
            rows = 0
            done_bytes = 0
            for path, st in todo:
                try:
                    n, sessions, read = self._process_file(path, st, known.get(str(path)))
                except OSError as exc:
                    self._error(f"{path}: {exc}")
                    continue
                rows += n
                touched |= sessions
                done_bytes += read
                if total:
                    self.status["progress"] = {"done": done_bytes, "total": total}
            if touched:
                self.resolve_owners(touched)
                self.reconcile(touched)
                self.assign_model_slots()
            if rows or touched or backfilled:
                self._bump()
            ms = int((time.time() - t0) * 1000)
            self.status.update(state="idle", progress=None, cycles=self.status["cycles"] + 1,
                               last_cycle_at=int(time.time() * 1000), last_cycle_ms=ms,
                               files_changed=len(todo), rows_changed=rows)
            if todo:
                log.info("cycle: %d files changed, %d rows, %d sessions, %d ms", len(todo), rows, len(touched), ms)
            return {"files": len(todo), "rows": rows, "sessions": len(touched), "ms": ms}

    def _bump(self) -> None:
        self.data_version += 1
        db.set_meta(self.conn, "data_version", self.data_version)
        self.conn.commit()

    def _process_file(self, path: Path, st: os.stat_result, row: dict | None) -> tuple[int, set[str], int]:
        key = str(path)
        with open(path, "rb") as f:
            head = hashlib.sha1(f.read(HEAD_BYTES)).hexdigest()
            offset = 0
            last_ts = None
            if row and row["inode"] == st.st_ino and st.st_size >= row["offset"] and row["head"] == head:
                offset, last_ts = row["offset"], row["last_ts"]
            elif row:
                log.info("re-reading %s from the start (file replaced or truncated)", path)
            start = offset
            lines = row["lines"] if row and offset else 0
            stem = path.stem
            needs_prompt = "/subagents/" not in key and stem not in self._prompted
            rows = 0
            sessions: set[str] = set()
            f.seek(offset)
            pending = b""
            while True:
                chunk = f.read(CHUNK)
                if not chunk:
                    break
                data = pending + chunk
                end = data.rfind(b"\n")
                if end == -1:
                    pending = data  # one very long line; keep reading until it ends
                    continue
                batch = Batch()
                last_ts, needs_prompt, n_lines = self._parse(data[: end + 1], batch, last_ts, needs_prompt, stem)
                offset += end + 1
                lines += n_lines
                pending = data[end + 1:]
                rows += self._commit(batch, key, st, head, offset, last_ts, lines, row)
                sessions |= {p.session_id for p in batch.parts.values() if p.session_id}
                sessions |= {t[0] for t in batch.trackers}
            if offset == start:  # nothing new (or only a partial trailing line): still record the stat
                self._commit(Batch(), key, st, head, offset, last_ts, lines, row)
        return rows, sessions, offset - start

    def _parse(self, data: bytes, batch: Batch, last_ts: int | None, needs_prompt: bool,
               stem: str) -> tuple[int | None, bool, int]:
        lines = data.split(b"\n")
        prev: bytes | None = None
        count = 0
        for line in lines:
            if not line:
                continue
            count += 1
            try:
                if b'"quotaLimits"' in line and len(line) < MAX_META_LINE:
                    hit = limit_hit(json.loads(line))
                    if hit:
                        batch.limits.append(hit)
                if b'"assistant"' in line and b'"usage"' in line:
                    d = json.loads(line)
                    if d.get("type") == "assistant":
                        for p in parts_from_assistant(d):
                            batch.add_part(p)
                            last_ts = max(last_ts or 0, p.ts)
                        ts = parse_ts(d.get("timestamp"))
                        for tid, name in tool_uses_from_assistant(d):
                            batch.tools[tid] = (tid, ts, d.get("sessionId"), project_of(d.get("cwd")),
                                                d.get("message", {}).get("model"), name, 1 if d.get("isSidechain") else 0)
                elif b'"cost-state"' in line and len(line) < MAX_META_LINE:
                    d = json.loads(line)
                    if d.get("type") == "cost-state" and d.get("sessionId"):
                        snap_ts = last_ts
                        if prev is not None:
                            m = TS_RE.search(prev)
                            if m:
                                snap_ts = parse_ts(m.group(1).decode())
                        batch.trackers.append((
                            d["sessionId"], int(d.get("startTime") or 0), float(d.get("totalCostUSD") or 0),
                            snap_ts, json.dumps(d.get("modelUsage") or {}), d.get("totalAPIDuration"),
                            d.get("totalLinesAdded"), d.get("totalLinesRemoved"),
                        ))
                elif len(line) < MAX_META_LINE and (b'"custom-title"' in line or b'"agent-name"' in line
                                                    or b'"last-prompt"' in line):
                    d = json.loads(line)
                    sid, t = d.get("sessionId"), d.get("type")
                    if sid and t == "custom-title" and d.get("customTitle"):
                        batch.session(sid)["title"] = str(d["customTitle"])[:200]
                    elif sid and t == "agent-name" and d.get("agentName"):
                        batch.session(sid)["agent_name"] = str(d["agentName"])[:200]
                    elif sid and t == "last-prompt" and d.get("lastPrompt"):
                        batch.session(sid)["last_prompt"] = " ".join(str(d["lastPrompt"]).split())[:280]
                elif needs_prompt and b'"type":"user"' in line and len(line) < MAX_PROMPT_LINE:
                    d = json.loads(line)
                    text = prompt_text(d)
                    if text and d.get("sessionId"):
                        batch.session(d["sessionId"]).setdefault("first_prompt", text)
                        needs_prompt = False
            except (ValueError, TypeError, KeyError, AttributeError) as exc:
                log.debug("skipping malformed line in %s: %s", stem, exc)
            prev = line
        if prev is not None:
            m = TS_RE.search(prev)
            if m:
                last_ts = max(last_ts or 0, parse_ts(m.group(1).decode()) or 0) or last_ts
        return last_ts, needs_prompt, count

    def _commit(self, batch: Batch, path: str, st: os.stat_result, head: str, offset: int,
                last_ts: int | None, lines: int, row: dict | None) -> int:
        c = self.conn
        now = int(time.time() * 1000)
        changed = 0
        with c:
            if batch.parts:
                keys = list(batch.parts)
                existing: dict[str, Any] = {}
                for i in range(0, len(keys), 500):
                    chunk = keys[i:i + 500]
                    q = f"SELECT * FROM messages WHERE key IN ({','.join('?' * len(chunk))})"
                    existing.update({r["key"]: r for r in c.execute(q, chunk)})
                records = []
                for k, p in batch.parts.items():
                    old = existing.get(k)
                    if old is not None:
                        before = tuple(old[col] for col in TOKEN_COLS)
                        p.merge(Part(key=k, ts=old["ts"], session_id=old["session_id"], cwd=old["cwd"],
                                     git_branch=old["git_branch"], model=old["model"],
                                     usage=Usage(*(old[col] for col in TOKEN_COLS)), thinking=old["thinking"],
                                     web_fetch=old["web_fetch"]))
                        p.session_id = old["session_id"] or p.session_id  # first file seen owns the message
                        if tuple(getattr(p.usage, col) for col in TOKEN_COLS) == before:
                            continue
                    records.append(self._record(p))
                    changed += 1
                if records:
                    cols = list(records[0])
                    c.executemany(
                        f"INSERT INTO messages ({','.join(cols)}) VALUES ({','.join('?' * len(cols))}) "
                        f"ON CONFLICT(key) DO UPDATE SET {', '.join(f'{x} = excluded.{x}' for x in cols if x != 'key')}",
                        [tuple(r.values()) for r in records])
            if batch.members:
                c.executemany("INSERT OR IGNORE INTO message_sessions VALUES (?, ?)", list(batch.members))
            if batch.tools:
                c.executemany("INSERT OR IGNORE INTO tool_uses VALUES (?,?,?,?,?,?,?)",
                              [(t[0], t[1] or 0, t[2], t[3], self.pricebook.canonical(t[4]), t[5], t[6])
                               for t in batch.tools.values()])
            if batch.trackers:
                c.executemany("INSERT OR IGNORE INTO tracker_snapshots VALUES (?,?,?,?,?,?,?,?)", batch.trackers)
            if batch.limits:
                changed += self._save_limits(batch.limits)
            for sid, info in batch.sessions.items():
                c.execute("INSERT OR IGNORE INTO sessions(session_id) VALUES (?)", (sid,))
                for col in ("title", "agent_name", "last_prompt"):
                    if info.get(col):
                        c.execute(f"UPDATE sessions SET {col} = ? WHERE session_id = ?", (info[col], sid))
                if info.get("first_prompt"):
                    c.execute("UPDATE sessions SET first_prompt = COALESCE(first_prompt, ?) WHERE session_id = ?",
                              (info["first_prompt"], sid))
                    self._prompted.add(sid)
            c.execute(
                "INSERT INTO files(path, inode, head, size, offset, mtime_ns, last_ts, lines, missing, first_seen, updated_at) "
                "VALUES (?,?,?,?,?,?,?,?,0,?,?) ON CONFLICT(path) DO UPDATE SET inode=excluded.inode, head=excluded.head, "
                "size=excluded.size, offset=excluded.offset, mtime_ns=excluded.mtime_ns, last_ts=excluded.last_ts, "
                "lines=excluded.lines, missing=0, updated_at=excluded.updated_at",
                (path, st.st_ino, head, st.st_size, offset, st.st_mtime_ns, last_ts, lines,
                 (row or {}).get("first_seen") or now, now))
        return changed

    def _save_limits(self, hits: list[tuple]) -> int:
        return self.conn.executemany(
            "INSERT INTO limit_hits VALUES (?,?,?,?) ON CONFLICT(type, resets_at) DO UPDATE SET ts = excluded.ts, "
            "session_id = excluded.session_id WHERE excluded.ts < limit_hits.ts", hits).rowcount

    def backfill_limits(self) -> int:
        """Files indexed before INGEST_VERSION 2 were read without their limit refusals; read just those lines once."""
        hits = []
        for path, offset in self.conn.execute("SELECT path, offset FROM files WHERE missing = 0 AND offset > 0").fetchall():
            try:
                with open(path, "rb") as f:
                    read = 0
                    for line in f:
                        read += len(line)
                        if read > offset:
                            break
                        if b'"quotaLimits"' in line and len(line) < MAX_META_LINE:
                            try:
                                hit = limit_hit(json.loads(line))
                            except ValueError:
                                continue
                            if hit:
                                hits.append(hit)
            except OSError as exc:
                self._error(f"{path}: {exc}")
        with self.conn:
            n = self._save_limits(hits) if hits else 0
            db.set_meta(self.conn, "ingest_version", INGEST_VERSION)
        self._limits_ready = True
        return n

    def _record(self, p: Part) -> dict[str, Any]:
        rec: dict[str, Any] = {
            "key": p.key, "kind": "logged", "ts": p.ts, "session_id": p.session_id, "project": project_of(p.cwd),
            "cwd": p.cwd, "git_branch": p.git_branch, "model": p.model,
            "input": p.usage.input, "output": p.usage.output, "cache_write_5m": p.usage.cache_write_5m,
            "cache_write_1h": p.usage.cache_write_1h, "cache_read": p.usage.cache_read, "thinking": p.thinking,
            "web_search": p.usage.web_search, "web_fetch": p.web_fetch, "speed": p.speed, "geo": p.geo,
            "sidechain": p.sidechain, "agent_id": p.agent_id, "agent_type": p.agent_type, "skill": p.skill,
            "plugin": p.plugin, "mcp_server": p.mcp_server, "effort": p.effort, "version": p.version,
        }
        rec.update(self._cost_columns(p.model, p.usage, p.speed, p.geo))
        return rec

    # ------------------------------------------------------------------ reconciliation

    def reconcile(self, session_ids: Iterable[str]) -> None:
        """Rebuild unlogged rows for every tracker run these sessions wrote snapshots for."""
        sids = list(set(session_ids))
        starts: set[int] = set()
        for i in range(0, len(sids), 400):
            chunk = sids[i:i + 400]
            starts |= {r[0] for r in self.conn.execute(
                f"SELECT DISTINCT start_time FROM tracker_snapshots WHERE session_id IN ({','.join('?' * len(chunk))})",
                chunk)}
        self.reconcile_runs(starts)

    def reconcile_all(self) -> None:
        with self.conn:
            self.conn.execute("DELETE FROM messages WHERE kind = 'unlogged'")
        self.reconcile_runs([r[0] for r in self.conn.execute("SELECT DISTINCT start_time FROM tracker_snapshots")])

    def reconcile_runs(self, starts: Iterable[int]) -> None:
        """Turn the gap between Claude Code's cost tracker and the transcripts into kind='unlogged' rows.

        The tracker (`cost-state` lines) is ONE cumulative counter per app process, identified by its
        startTime, and a process writes it into every session it hosts (resume, fork, /clear). So the unit of
        reconciliation is the run, never the session: between consecutive readings of the counter, the
        per-model token delta minus what all of the run's sessions logged in that window is spend no
        transcript recorded. It is priced at our rates (tokens are the fact, prices are ours) and spread over
        the run's sessions and hours in proportion to their logged spend.
        """
        c = self.conn
        with c:
            for st in starts:
                c.execute("DELETE FROM messages WHERE kind = 'unlogged' AND key LIKE ?", (f"unlogged:{st}:%",))
                snaps = c.execute("SELECT session_id, total_cost, snapshot_ts, model_usage FROM tracker_snapshots "
                                  "WHERE start_time = ? ORDER BY total_cost", (st,)).fetchall()
                if not snaps:
                    continue
                members = sorted({s["session_id"] for s in snaps})
                projects: dict[str, tuple] = {}
                for sid in members:
                    p = c.execute("SELECT m.project, m.cwd FROM messages m JOIN message_sessions ms ON ms.key = m.key "
                                  "WHERE ms.session_id = ? AND m.kind = 'logged' GROUP BY m.project "
                                  "ORDER BY COUNT(*) DESC LIMIT 1", (sid,)).fetchone()
                    projects[sid] = (p["project"], p["cwd"]) if p else (None, None)
                records: list[dict[str, Any]] = []
                prev_usage: dict[str, dict[str, float]] = {}
                lo = st - 1  # the counter starts at zero when the process starts
                for idx, snap in enumerate(snaps):
                    usage = json.loads(snap["model_usage"] or "{}")
                    hi = max(snap["snapshot_ts"] or lo, lo)
                    records += self._unlogged_for_window(st, idx, members, snap["session_id"], lo, hi, usage,
                                                         prev_usage, projects)
                    prev_usage, lo = usage, hi
                if records:
                    cols = list(records[0])
                    c.executemany(f"INSERT OR REPLACE INTO messages ({','.join(cols)}) VALUES ({','.join('?' * len(cols))})",
                                  [tuple(r.values()) for r in records])

    def _in_run(self, members: list[str]) -> str:
        """Logged messages that appear in any of the run's transcripts, whichever session owns the row."""
        ph = ",".join("?" * len(members))
        return f"EXISTS (SELECT 1 FROM message_sessions ms WHERE ms.key = m.key AND ms.session_id IN ({ph}))"

    def _unlogged_for_window(self, st: int, idx: int, members: list[str], writer: str, lo: int, hi: int,
                             usage: dict, prev_usage: dict, projects: dict[str, tuple]) -> list[dict[str, Any]]:
        c = self.conn
        ph = ",".join("?" * len(members))
        args = [lo, hi, *members]
        logged = {r["price_model"]: r for r in c.execute(
            f"SELECT m.price_model, SUM(m.input) input, SUM(m.output) output, SUM(m.cache_write_5m) cw5, "
            f"SUM(m.cache_write_1h) cw1h, SUM(m.cache_read) cache_read, SUM(m.web_search) web_search, "
            f"SUM(m.cost) cost FROM messages m WHERE m.kind = 'logged' AND m.ts > ? AND m.ts <= ? "
            f"AND {self._in_run(members)} GROUP BY m.price_model", args)}
        weights = c.execute(
            f"SELECT ms.session_id sid, m.ts / 3600000 AS h, SUM(m.cost) w FROM messages m "
            f"JOIN message_sessions ms ON ms.key = m.key WHERE m.kind = 'logged' AND m.ts > ? AND m.ts <= ? "
            f"AND ms.session_id IN ({ph}) GROUP BY sid, h", args).fetchall()
        total_w = sum(r["w"] or 0 for r in weights)
        out = []
        for raw_model, mu in usage.items():
            before = prev_usage.get(raw_model, {})

            def delta(name: str) -> int:
                return max(0, int((mu.get(name) or 0) - (before.get(name) or 0)))

            pm = self.pricebook.canonical(raw_model) or raw_model
            lg = logged.get(pm)

            def logged_of(col: str) -> int:
                return (lg[col] or 0) if lg else 0

            gap = {
                "input": delta("inputTokens") - logged_of("input"),
                "output": delta("outputTokens") - logged_of("output"),
                "cache_read": delta("cacheReadInputTokens") - logged_of("cache_read"),
                "cache_write": delta("cacheCreationInputTokens") - logged_of("cw5") - logged_of("cw1h"),
                "web_search": delta("webSearchRequests") - logged_of("web_search"),
            }
            gap = {k: max(0, v) for k, v in gap.items()}
            if not any(gap.values()):
                continue
            share_1h = self._infer_share_1h(pm, gap, mu, before, lg, members)
            slices = ([(r["sid"], r["h"], (r["w"] or 0) / total_w) for r in weights] if total_w
                      else [(writer, hi // 3600000, 1.0)])
            for sid, h, frac in slices:
                cw = gap["cache_write"] * frac
                u = Usage(input=round(gap["input"] * frac), output=round(gap["output"] * frac),
                          cache_write_5m=round(cw * (1 - share_1h)), cache_write_1h=round(cw * share_1h),
                          cache_read=round(gap["cache_read"] * frac), web_search=round(gap["web_search"] * frac))
                if not (u.input or u.output or u.cache_write_5m or u.cache_write_1h or u.cache_read or u.web_search):
                    continue
                project, cwd = projects.get(sid, (None, None))
                rec: dict[str, Any] = {
                    "key": f"unlogged:{st}:{idx}:{raw_model}:{sid}:{h}", "kind": "unlogged",
                    "ts": min(max(h * 3600000 + 1_800_000, lo + 1), hi), "session_id": sid,
                    "project": project, "cwd": cwd, "model": raw_model,
                    "input": u.input, "output": u.output, "cache_write_5m": u.cache_write_5m,
                    "cache_write_1h": u.cache_write_1h, "cache_read": u.cache_read, "web_search": u.web_search,
                }
                # Aggregated slices can't be placed in a prompt-size tier; price them at base rates.
                rec.update(self._cost_columns(raw_model, u, None, None, tiered=False))
                out.append(rec)
        return out

    def _infer_share_1h(self, pm: str, gap: dict[str, int], mu: dict, before: dict, lg, members: list[str]) -> float:
        """The tracker reports cache-write tokens without their TTL but prices each correctly, so the
        TTL mix of the gap follows from its cost: solve cw5*r5 + cw1h*r1h = the cost left after the
        other categories. Falls back to the run's logged mix when the tracker has no cost."""
        price = self.pricebook.resolve(pm)
        cost_now, cost_before = mu.get("costUSD"), before.get("costUSD") or 0
        if price and gap["cache_write"] and cost_now is not None:
            r = price.base
            if r.cache_write_1h > r.cache_write_5m:
                gap_cost = max(0.0, cost_now - cost_before - ((lg["cost"] or 0) if lg else 0))
                other = (gap["input"] * r.input + gap["output"] * r.output + gap["cache_read"] * r.cache_read) / 1e6 \
                    + gap["web_search"] * price.web_search
                per_mtok = (gap_cost - other) / gap["cache_write"] * 1e6
                return min(1.0, max(0.0, (per_mtok - r.cache_write_5m) / (r.cache_write_1h - r.cache_write_5m)))
        mix = self.conn.execute(f"SELECT SUM(m.cache_write_5m), SUM(m.cache_write_1h) FROM messages m "
                                f"WHERE m.kind = 'logged' AND m.price_model = ? AND {self._in_run(members)}",
                                [pm, *members]).fetchone()
        s5, s1 = (mix[0] or 0), (mix[1] or 0)
        return s1 / (s5 + s1) if (s5 + s1) else 0.0

    def resolve_owners(self, session_ids: Iterable[str]) -> int:
        """A message copied into a resumed session belongs to the run that billed it: the session whose
        tracker run had started by the message's timestamp (latest such start wins)."""
        sids = list(session_ids)
        c = self.conn
        updates = []
        for i in range(0, len(sids), 400):
            chunk = sids[i:i + 400]
            ph = ",".join("?" * len(chunk))
            rows = c.execute(
                f"SELECT m.key, m.ts, m.session_id, GROUP_CONCAT(DISTINCT ms2.session_id) members "
                f"FROM message_sessions ms JOIN messages m ON m.key = ms.key "
                f"JOIN message_sessions ms2 ON ms2.key = ms.key "
                f"WHERE ms.session_id IN ({ph}) AND m.kind = 'logged' "
                f"GROUP BY m.key HAVING COUNT(DISTINCT ms2.session_id) > 1", chunk).fetchall()
            if not rows:
                continue
            involved = {s for r in rows for s in r["members"].split(",")}
            starts: dict[str, list[int]] = {}
            for r in c.execute(f"SELECT DISTINCT session_id, start_time FROM tracker_snapshots "
                               f"WHERE session_id IN ({','.join('?' * len(involved))})", list(involved)):
                starts.setdefault(r[0], []).append(r[1])
            for r in rows:
                cands = [(st, s) for s in r["members"].split(",") for st in starts.get(s, []) if st <= r["ts"]]
                if cands:
                    best = max(cands)[1]
                    if best != r["session_id"]:
                        updates.append((best, r["key"]))
        if updates:
            with c:
                c.executemany("UPDATE messages SET session_id = ? WHERE key = ?", updates)
        return len(updates)

    # ------------------------------------------------------------------ colors

    def assign_model_slots(self) -> None:
        """Give each model a permanent categorical slot (0-7), biggest spender first. Never reassigned,
        so a model keeps its color as data grows and filters change."""
        slots: dict[str, int] = db.get_meta(self.conn, "model_slots", {}) or {}
        present = [r["price_model"] for r in self.conn.execute(
            "SELECT price_model, SUM(cost) c FROM messages WHERE price_model IS NOT NULL GROUP BY price_model ORDER BY c DESC")]
        slots = {m: s for m, s in slots.items() if m in present}  # free slots of models that no longer exist
        used = set(slots.values())
        for m in present:
            if m in slots:
                continue
            free = next((i for i in range(8) if i not in used), -1)
            slots[m] = free
            if free >= 0:
                used.add(free)
        db.set_meta(self.conn, "model_slots", slots)
        self.conn.commit()
