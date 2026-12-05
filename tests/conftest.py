from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from app.config import Settings
from app.ingest import Ingestor

# Two days ago at 09:00 UTC: recent enough for "last 30 days" views, and a day after it is still in the past.
T0 = datetime.now(timezone.utc).replace(hour=9, minute=0, second=0, microsecond=0) - timedelta(days=2)


def iso(minutes: float) -> str:
    return (T0 + timedelta(minutes=minutes)).isoformat().replace("+00:00", "Z")


def ms(minutes: float) -> int:
    return int((T0 + timedelta(minutes=minutes)).timestamp() * 1000)


def assistant(session: str, msg_id: str, minutes: float, *, model: str = "claude-opus-5-5", inp: int = 2,
              out: int = 100, cr: int = 0, cw5: int = 0, cw1h: int = 0, req: str | None = None,
              cwd: str = "/work/repo", sidechain: bool = False, tools: list[str] | None = None,
              speed: str = "standard", geo: str = "global", web_search: int = 0, **extra) -> dict:
    content = [{"type": "tool_use", "id": f"tu_{msg_id}_{i}", "name": n, "input": {}} for i, n in enumerate(tools or [])]
    return {
        "type": "assistant", "sessionId": session, "uuid": f"u-{msg_id}-{minutes}", "timestamp": iso(minutes),
        "cwd": cwd, "gitBranch": "main", "isSidechain": sidechain, "requestId": req or f"req_{msg_id}",
        "version": "2.1.300", **extra,
        "message": {
            "id": msg_id, "model": model, "role": "assistant", "content": content or [{"type": "text", "text": "ok"}],
            "usage": {
                "input_tokens": inp, "output_tokens": out, "cache_read_input_tokens": cr,
                "cache_creation_input_tokens": cw5 + cw1h,
                "cache_creation": {"ephemeral_5m_input_tokens": cw5, "ephemeral_1h_input_tokens": cw1h},
                "server_tool_use": {"web_search_requests": web_search, "web_fetch_requests": 0},
                "service_tier": "standard", "inference_geo": geo, "speed": speed,
            },
        },
    }


def user(session: str, text: str, minutes: float) -> dict:
    return {"type": "user", "sessionId": session, "timestamp": iso(minutes), "isSidechain": False,
            "message": {"role": "user", "content": text}}


def tracker(session: str, start_minutes: float, total: float, usage: dict) -> dict:
    return {"type": "cost-state", "sessionId": session, "totalCostUSD": total, "startTime": ms(start_minutes),
            "totalAPIDuration": 1000, "totalLinesAdded": 5, "totalLinesRemoved": 1, "modelUsage": usage}


def refusal(session: str, minutes: float, typ: str, resets_minutes: float, status: str = "rejected") -> dict:
    """A request Claude refused at a plan limit, as Claude Code writes it."""
    return {"type": "assistant", "sessionId": session, "timestamp": iso(minutes), "isApiErrorMessage": True,
            "error": "rate_limit", "requestId": f"req_r{minutes}", "uuid": f"r-{minutes}",
            "message": {"id": f"r{minutes}", "model": "<synthetic>", "role": "assistant",
                        "content": [{"type": "text", "text": "limit reached"}],
                        "usage": {"input_tokens": 0, "output_tokens": 0}},
            "quotaLimits": {"status": status, "resetsAt": ms(resets_minutes) // 1000, "rateLimitType": typ}}


def write(path: Path, records: list[dict], mode: str = "w", newline_last: bool = True) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    body = "\n".join(json.dumps(r, separators=(",", ":")) for r in records)
    with open(path, mode) as f:
        f.write(body + ("\n" if newline_last and records else ""))


@pytest.fixture
def env(tmp_path: Path):
    projects = tmp_path / "projects"
    projects.mkdir()
    settings = Settings(sources=[projects], db_path=tmp_path / "meter.db", poll_seconds=5,
                        pricing_url="http://invalid.local", pricing_refresh_hours=0, pricing_overrides=None,
                        default_tz="UTC")
    return projects, settings


@pytest.fixture
def ingestor(env):
    _, settings = env
    ing = Ingestor(settings)
    yield ing
    ing.conn.close()
