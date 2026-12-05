import pytest
from fastapi.testclient import TestClient

from app import db, queries
from app.queries import WEEK, Filters

from .conftest import assistant, ms, refusal, tracker, write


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
    with TestClient(app, base_url="http://localhost") as c:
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
    assert len(act["heatmap"]["punchcard"]) == 7
    lim = client.get("/api/limits").json()
    assert lim["windows"] and {"five_hour", "seven_day", "hits"} <= set(lim)
    pricing = client.get("/api/pricing").json()
    assert any(m["model"] == "claude-opus-5-5" and m["used"] for m in pricing["models"])
    assert pricing["estimated"] == []
    st = client.get("/api/status").json()
    assert st["files"]["n"] == 2 and st["messages"]["n"] >= 3
    assert (st["latest"]["ts"], st["latest"]["label"]) == (ms(90), "Haiku 5.5")
    r = client.put("/api/settings", json={"plan": "max5", "plan_price": 100, "monthly_budget": ""}).json()
    assert r["settings"]["plan"] == "max5" and r["settings"]["monthly_budget"] is None
    assert client.put("/api/settings", json={"plan_price": "lots"}).status_code == 422
    csv = client.get("/api/export.csv", params=RANGE)
    assert csv.headers["content-type"].startswith("text/csv") and "claude-opus-5-5" in csv.text
    assert client.get("/").status_code == 200


def test_foreign_host_header_is_refused(client):
    assert client.get("/api/health", headers={"host": "attacker.example:8787"}).status_code == 400
    assert client.get("/api/health", headers={"host": "127.0.0.1:8787"}).status_code == 200


def test_installable_app_files_have_their_content_types(client):
    expected = {"/manifest.webmanifest": "application/manifest+json", "/sw.js": "text/javascript",
                "/offline.html": "text/html", "/icon-512.png": "image/png", "/favicon.svg": "image/svg+xml",
                "/screenshots/overview-wide.webp": "image/webp"}
    for path, ctype in expected.items():
        r = client.get(path)
        assert (r.status_code, r.headers["content-type"].split(";")[0]) == (200, ctype), path


def test_a_plan_no_longer_listed_reads_as_custom(client):
    ing = client.app.state.ingestor
    with ing.lock:
        db.set_meta(ing.conn, "settings", {"plan": "team_standard_monthly", "plan_price": 25})
        ing.conn.commit()
    s = client.get("/api/settings").json()["settings"]
    assert (s["plan"], s["plan_price"]) == ("custom", 25)


def test_limit_windows_are_account_wide_and_open_on_ten_minutes(env, ingestor):
    projects, _ = env
    write(projects / "a" / "s1.jsonl", [assistant("s1", "m1", 3), assistant("s1", "m2", 200)])
    write(projects / "b" / "s2.jsonl", [assistant("s2", "m3", 305, cwd="/work/other")])
    ingestor.run_cycle()
    with ingestor.conn:  # estimated spend before any window must not open one
        ingestor.conn.execute("INSERT INTO messages(key, kind, ts, cost) VALUES ('unlogged:x', 'unlogged', ?, 1.0)",
                              (ms(-30),))
    lim = queries.limits(ingestor.conn, Filters(project="/work/repo"), now=ms(310))
    assert [(w["start"], w["end"], w["messages"]) for w in lim["windows"]] == [(ms(0), ms(300), 2), (ms(300), ms(600), 1)]
    assert lim["windows"][0]["cost"] < 1
    assert (lim["five_hour"]["start"], lim["five_hour"]["messages"]) == (ms(300), 1)


def test_limit_is_the_median_spend_at_recent_refusals(env, ingestor):
    projects, _ = env
    f = projects / "p" / "s1.jsonl"
    day = 24 * 60
    write(f, [assistant("s1", f"m{i}", (i - 2) * day + 5, out=out) for i, out in enumerate([1000, 2000, 3000])])
    ingestor.run_cycle()
    cost = [(8 + out * 20) / 1e6 for out in (1000, 2000, 3000)]
    lim = queries.limits(ingestor.conn, Filters(), now=ms(day))
    assert (lim["five_hour"]["basis"], lim["five_hour"]["limit"]) == ("heavy", pytest.approx(cost[2]))
    assert lim["seven_day"]["resets_known"] is False

    write(f, [refusal("s1", (i - 2) * day + 6, "five_hour", (i - 2) * day + 300) for i in range(3)]
          + [refusal("s1", 6, "seven_day", 3 * day)], mode="a")
    ingestor.run_cycle()
    lim = queries.limits(ingestor.conn, Filters(), now=ms(day))
    five, seven = lim["five_hour"], lim["seven_day"]
    assert (five["basis"], five["samples"], five["limit"]) == ("hits", 3, pytest.approx(cost[1]))
    assert (seven["start"], seven["resets_known"]) == (ms(3 * day) - WEEK, True)
    assert seven["limit"] == pytest.approx(sum(cost))
