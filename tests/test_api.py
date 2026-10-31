import pytest
from fastapi.testclient import TestClient

from .conftest import assistant, ms, tracker, write


@pytest.fixture
def client(tmp_path, monkeypatch):
    projects = tmp_path / "projects"
    write(projects / "-work-repo" / "s1.jsonl", [
        {"type": "custom-title", "customTitle": "Refactor parser", "sessionId": "s1"},
        assistant("s1", "m1", 0, inp=10, out=1000, cr=100_000, cw1h=5_000, tools=["Read"]),
        assistant("s1", "m2", 90, model="claude-haiku-5-5", inp=1000, out=200),
        tracker("s1", -1, 1.0, {}),
    ])
    write(projects / "-work-other" / "s2.jsonl", [
        assistant("s2", "m3", 30, cwd="/work/other", out=500, web_search=2),
    ])
    monkeypatch.setenv("CLAUDE_PROJECTS_DIRS", str(projects))
    monkeypatch.setenv("METER_DB", str(tmp_path / "meter.db"))
    monkeypatch.setenv("PRICING_REFRESH_HOURS", "0")
    from app.main import create_app

    app = create_app()
    with TestClient(app) as c:
        app.state.ingestor.run_cycle()
        yield c


RANGE = {"start": ms(-60), "end": ms(24 * 60), "tz": "Asia/Kolkata"}


def test_overview_totals(client):
    d = client.get("/api/overview", params=RANGE).json()
    c = d["current"]
    expected = (10 * 4 + 1000 * 20 + 100_000 * 0.2 + 5_000 * 8 + 1000 * 0.1 + 200 * 0.5 + 2 * 4 + 500 * 20) / 1e6 + 0.02
    assert c["cost"] == pytest.approx(expected)
    assert (c["messages"], c["sessions"], c["projects"], c["web_search"]) == (3, 2, 2, 2)
    assert c["cache_savings"] == pytest.approx(c["nocache_cost"] - c["cost"])


def test_timeseries_buckets_in_viewer_timezone(client):
    d = client.get("/api/timeseries", params={**RANGE, "unit": "hour", "split": "model"}).json()
    assert d["unit"] == "hour"
    # Asia/Kolkata is UTC+5:30, so local hour buckets sit on :30 UTC boundaries.
    assert all((b // 60000) % 60 == 30 for b in d["buckets"])
    total = sum(sum(s["cost"]) for s in d["series"])
    assert total == pytest.approx(client.get("/api/overview", params=RANGE).json()["current"]["cost"])


def test_breakdowns_sessions_and_detail(client):
    br = client.get("/api/breakdown", params=RANGE).json()
    assert [m["model"] for m in br["models"]][0] == "claude-opus-5-5"
    assert {p["label"] for p in br["projects"]} == {"repo", "other"}
    assert br["tools"]["tools"][0]["name"] == "Read"
    s = client.get("/api/sessions", params={**RANGE, "q": "parser"}).json()
    assert s["total"] == 1 and s["rows"][0]["display_title"] == "Refactor parser"
    detail = client.get("/api/sessions/s1").json()
    assert detail["tracker"]["total_cost"] == 1.0 and len(detail["timeline"]) >= 2
    assert client.get("/api/sessions/nope").status_code == 404


def test_activity_pricing_status_settings_export(client):
    act = client.get("/api/activity", params=RANGE).json()
    assert len(act["heatmap"]["punchcard"]) == 7 and act["blocks"]["blocks"]
    pricing = client.get("/api/pricing").json()
    assert any(m["model"] == "claude-opus-5-5" and m["used"] for m in pricing["models"])
    st = client.get("/api/status").json()
    assert st["files"]["n"] == 2 and st["messages"]["n"] >= 3
    r = client.put("/api/settings", json={"plan": "max5", "plan_price": 100, "monthly_budget": ""}).json()
    assert r["settings"]["plan"] == "max5" and r["settings"]["monthly_budget"] is None
    assert client.put("/api/settings", json={"plan_price": "lots"}).status_code == 422
    csv = client.get("/api/export.csv", params=RANGE)
    assert csv.headers["content-type"].startswith("text/csv") and "claude-opus-5-5" in csv.text
    assert client.get("/").status_code == 200
