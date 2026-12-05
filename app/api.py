from __future__ import annotations

import csv
import io
import os
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from fastapi import APIRouter, Body, HTTPException, Query, Request
from fastapi.responses import Response

from . import __version__, db, queries
from .queries import Filters

router = APIRouter()

PLANS = {
    "api": {"label": "Pay as you go (API)", "price": 0},
    "pro": {"label": "Claude Pro", "price": 20},
    "max5": {"label": "Claude Max", "price": 100},
    "max20": {"label": "Claude Ultra (was Max 20×)", "price": 200},
    "team_standard": {"label": "Claude Team, Standard seat", "price": 25},
    "team": {"label": "Claude Team, Premium seat", "price": 125},
    "custom": {"label": "Custom", "price": None},
}
DEFAULT_SETTINGS = {"plan": "max20", "plan_price": 200, "monthly_budget": None}


def _ctx(request: Request):
    return request.app.state.ingestor, request.app.state.reads.get()


def _tz(name: str | None, default: str) -> ZoneInfo:
    for candidate in (name, default, "UTC"):
        if not candidate:
            continue
        try:
            return ZoneInfo(candidate)
        except (ZoneInfoNotFoundError, ValueError):
            continue
    return ZoneInfo("UTC")


def _filters(request: Request, start: int | None, end: int | None, project: str | None, model: str | None,
             unlogged: bool, tz: str | None) -> Filters:
    return Filters(start=start, end=end, project=project or None, model=model or None, unlogged=unlogged,
                   tz=_tz(tz, request.app.state.settings.default_tz))


def _slots(conn) -> dict[str, int]:
    return db.get_meta(conn, "model_slots", {}) or {}


Common = dict(
    start=Query(None, description="Range start, epoch ms (inclusive)"),
    end=Query(None, description="Range end, epoch ms (exclusive)"),
    project=Query(None), model=Query(None),
    unlogged=Query(True, description="Include spend Claude Code tracked but never wrote to transcripts"),
    tz=Query(None, description="IANA timezone for bucketing, e.g. Asia/Kolkata"),
)


@router.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@router.get("/overview")
def overview(request: Request, start: int | None = Common["start"], end: int | None = Common["end"],
             project: str | None = Common["project"], model: str | None = Common["model"],
             unlogged: bool = Common["unlogged"], tz: str | None = Common["tz"]) -> dict[str, Any]:
    _, conn = _ctx(request)
    return queries.overview(conn, _filters(request, start, end, project, model, unlogged, tz))


@router.get("/timeseries")
def timeseries(request: Request, start: int | None = Common["start"], end: int | None = Common["end"],
               project: str | None = Common["project"], model: str | None = Common["model"],
               unlogged: bool = Common["unlogged"], tz: str | None = Common["tz"],
               unit: str = Query("auto", pattern="^(auto|hour|day|week|month)$"),
               split: str = Query("model", pattern="^(model|type|project)$")) -> dict[str, Any]:
    _, conn = _ctx(request)
    return queries.timeseries(conn, _filters(request, start, end, project, model, unlogged, tz), unit, split,
                              _slots(conn))


@router.get("/breakdown")
def breakdown(request: Request, start: int | None = Common["start"], end: int | None = Common["end"],
              project: str | None = Common["project"], model: str | None = Common["model"],
              unlogged: bool = Common["unlogged"], tz: str | None = Common["tz"]) -> dict[str, Any]:
    ingestor, conn = _ctx(request)
    f = _filters(request, start, end, project, model, unlogged, tz)
    return {
        "models": queries.models(conn, f, _slots(conn), ingestor.pricebook),
        "projects": queries.projects(conn, f),
        "attribution": queries.attribution(conn, f),
        "tools": queries.tools(conn, f),
    }


@router.get("/activity")
def activity(request: Request, start: int | None = Common["start"], end: int | None = Common["end"],
             project: str | None = Common["project"], model: str | None = Common["model"],
             unlogged: bool = Common["unlogged"], tz: str | None = Common["tz"]) -> dict[str, Any]:
    _, conn = _ctx(request)
    f = _filters(request, start, end, project, model, unlogged, tz)
    return {"heatmap": queries.heatmap(conn, f)}


@router.get("/limits")
def limits(request: Request, unlogged: bool = Common["unlogged"]) -> dict[str, Any]:
    """Plan limits for the whole account, so range, project and model filters don't apply."""
    _, conn = _ctx(request)
    return queries.limits(conn, Filters(unlogged=unlogged))


@router.get("/sessions")
def sessions(request: Request, start: int | None = Common["start"], end: int | None = Common["end"],
             project: str | None = Common["project"], model: str | None = Common["model"],
             unlogged: bool = Common["unlogged"], tz: str | None = Common["tz"],
             q: str | None = None, sort: str = "cost",
             limit: int = Query(50, ge=1, le=500), offset: int = Query(0, ge=0)) -> dict[str, Any]:
    _, conn = _ctx(request)
    return queries.sessions(conn, _filters(request, start, end, project, model, unlogged, tz), q, sort, limit, offset)


@router.get("/sessions/{session_id}")
def session_detail(request: Request, session_id: str) -> dict[str, Any]:
    _, conn = _ctx(request)
    detail = queries.session_detail(conn, session_id, _slots(conn))
    if detail is None:
        raise HTTPException(404, "session not found")
    return detail


@router.get("/filters")
def filters(request: Request) -> dict[str, Any]:
    _, conn = _ctx(request)
    return queries.filter_options(conn, _slots(conn))


@router.get("/pricing")
def pricing(request: Request) -> dict[str, Any]:
    ingestor, conn = _ctx(request)
    book = ingestor.pricebook
    used = {r[0]: (r[1], r[2]) for r in conn.execute(
        "SELECT price_model, SUM(cost), COUNT(*) FROM messages GROUP BY price_model")}
    unpriced = [dict(r) for r in conn.execute(
        "SELECT model, COUNT(*) messages FROM messages WHERE priced = 0 AND kind = 'logged' GROUP BY model")]
    rows = []
    for name, price in book.models.items():
        cost, n = used.get(name, (0.0, 0))
        rows.append({"model": name, "label": queries.model_label(name), "used": n > 0, "cost": cost or 0.0,
                     "messages": n, **price.to_dict()})
    rows.sort(key=lambda r: (not r["used"], -(r["cost"] or 0), r["model"]))
    estimated = [{"model": r[0], "priced_as": book.canonical(r[0]), "messages": r[1]} for r in conn.execute(
        "SELECT model, COUNT(*) FROM messages WHERE kind = 'logged' AND priced = 1 GROUP BY model")
        if book.estimated(r[0])]
    return {"source": book.source, "fetched_at": book.fetched_at, "hash": book.hash,
            "checked_at": ingestor.status.get("pricing_checked_at"), "error": ingestor.status.get("pricing_error"),
            "refresh_hours": request.app.state.settings.pricing_refresh_hours,
            "models": rows, "unpriced": unpriced, "estimated": estimated}


@router.post("/pricing/refresh")
def pricing_refresh(request: Request) -> dict[str, Any]:
    ingestor, _ = _ctx(request)
    ingestor.request("refresh_pricing")
    return {"queued": True}


@router.post("/rescan")
def rescan(request: Request) -> dict[str, Any]:
    ingestor, _ = _ctx(request)
    ingestor.request("scan")
    return {"queued": True}


@router.get("/status")
def status(request: Request) -> dict[str, Any]:
    ingestor, conn = _ctx(request)
    s = request.app.state.settings
    files = conn.execute("SELECT COUNT(*) n, COALESCE(SUM(missing),0) missing, COALESCE(SUM(offset),0) bytes, "
                         "COALESCE(SUM(lines),0) lines FROM files").fetchone()
    rows = conn.execute("SELECT COUNT(*) n, COUNT(CASE WHEN kind='unlogged' THEN 1 END) unlogged, "
                        "COUNT(DISTINCT session_id) sessions, MIN(ts) first_ts, MAX(ts) last_ts FROM messages").fetchone()
    latest = conn.execute("SELECT ts, cost, price_model, project FROM messages WHERE kind = 'logged' "
                          "ORDER BY ts DESC LIMIT 1").fetchone()
    try:
        db_bytes = sum(os.path.getsize(p) for p in (s.db_path, f"{s.db_path}-wal") if os.path.exists(p))
    except OSError:
        db_bytes = None
    return {
        "version": __version__, "data_version": ingestor.data_version, "ingest": ingestor.status,
        "sources": [{"path": str(p), "exists": p.exists()} for p in s.sources],
        "poll_seconds": s.poll_seconds, "db_path": str(s.db_path), "db_bytes": db_bytes,
        "files": dict(files), "messages": dict(rows),
        "trackers": conn.execute("SELECT COUNT(DISTINCT session_id) FROM tracker_snapshots").fetchone()[0],
        "pricing": {"source": ingestor.pricebook.source, "fetched_at": ingestor.pricebook.fetched_at,
                    "models": len(ingestor.pricebook.models)},
        "latest": {**dict(latest), "label": queries.model_label(latest["price_model"]),
                   "project_label": queries.project_label(latest["project"])} if latest else None,
    }


@router.get("/settings")
def get_settings(request: Request) -> dict[str, Any]:
    _, conn = _ctx(request)
    return {"settings": _settings(db.get_meta(conn, "settings", {}) or {}), "plans": PLANS}


def _settings(saved: dict[str, Any]) -> dict[str, Any]:
    out = {**DEFAULT_SETTINGS, **saved}
    if out["plan"] not in PLANS:  # a plan this version no longer lists keeps its price as a custom plan
        out["plan"] = "custom"
    return out


@router.put("/settings")
def put_settings(request: Request, body: dict[str, Any] = Body(...)) -> dict[str, Any]:
    ingestor, _ = _ctx(request)
    clean: dict[str, Any] = {}
    if body.get("plan") in PLANS:
        clean["plan"] = body["plan"]
    for key in ("plan_price", "monthly_budget"):
        if key in body:
            v = body[key]
            if v in (None, ""):
                clean[key] = None
            else:
                try:
                    clean[key] = max(0.0, float(v))
                except (TypeError, ValueError):
                    raise HTTPException(422, f"{key} must be a number")
    with ingestor.lock:
        current = db.get_meta(ingestor.conn, "settings", {}) or {}
        current.update(clean)
        db.set_meta(ingestor.conn, "settings", current)
        ingestor.conn.commit()
    return {"settings": _settings(current), "plans": PLANS}


@router.get("/export.csv")
def export_csv(request: Request, start: int | None = Common["start"], end: int | None = Common["end"],
               project: str | None = Common["project"], model: str | None = Common["model"],
               unlogged: bool = Common["unlogged"], tz: str | None = Common["tz"]) -> Response:
    _, conn = _ctx(request)
    header, rows = queries.export_rows(conn, _filters(request, start, end, project, model, unlogged, tz))
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(header)
    w.writerows(rows)
    return Response(buf.getvalue(), media_type="text/csv",
                    headers={"Content-Disposition": 'attachment; filename="claude-meter-daily.csv"'})
