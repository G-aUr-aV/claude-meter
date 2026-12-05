import json

import pytest

from app import db
from app.ingest import Ingestor
from app.pricing import PriceBook, bundled_entries, merge_entries

from .conftest import assistant, ms, refusal, tracker, user, write


def rows(ing, where="1=1"):
    return [dict(r) for r in ing.conn.execute(f"SELECT * FROM messages WHERE {where} ORDER BY ts")]


def test_streaming_duplicates_merge_to_the_largest_counters(env, ingestor):
    projects, _ = env
    write(projects / "p" / "s1.jsonl", [
        assistant("s1", "m1", 0, out=8, cr=1000),
        assistant("s1", "m1", 0.1, out=8, cr=1000),
        assistant("s1", "m1", 0.2, out=599, cr=1000),
    ])
    ingestor.run_cycle()
    (r,) = rows(ingestor)
    assert r["output"] == 599 and r["cache_read"] == 1000
    assert r["cost"] == pytest.approx((2 * 4 + 599 * 20 + 1000 * 0.2) / 1e6)


def test_incremental_reads_only_appended_lines(env, ingestor):
    projects, _ = env
    f = projects / "p" / "s1.jsonl"
    write(f, [assistant("s1", "m1", 0), assistant("s1", "m2", 1)])
    assert ingestor.run_cycle()["rows"] == 2
    assert ingestor.run_cycle()["files"] == 0  # unchanged file: not even opened
    write(f, [assistant("s1", "m3", 2)], mode="a")
    stats = ingestor.run_cycle()
    assert (stats["files"], stats["rows"]) == (1, 1)
    cp = ingestor.conn.execute("SELECT offset, size, lines FROM files").fetchone()
    assert cp["offset"] == cp["size"] == f.stat().st_size and cp["lines"] == 3


def test_partial_trailing_line_waits_for_its_newline(env, ingestor):
    projects, _ = env
    f = projects / "p" / "s1.jsonl"
    write(f, [assistant("s1", "m1", 0)])
    line = json.dumps(assistant("s1", "m2", 1))
    with open(f, "a") as fh:
        fh.write(line[:40])  # Claude Code mid-write
    ingestor.run_cycle()
    assert len(rows(ingestor)) == 1
    with open(f, "a") as fh:
        fh.write(line[40:] + "\n")
    ingestor.run_cycle()
    assert [r["key"] for r in rows(ingestor)] == ["m1:req_m1", "m2:req_m2"]


def test_replaced_file_is_reread_without_double_counting(env, ingestor):
    projects, _ = env
    f = projects / "p" / "s1.jsonl"
    write(f, [assistant("s1", "m1", 0), assistant("s1", "m2", 1)])
    ingestor.run_cycle()
    write(f, [user("s1", "new head", -1), assistant("s1", "m1", 0), assistant("s1", "m2", 1), assistant("s1", "m3", 2)])
    ingestor.run_cycle()
    assert len(rows(ingestor)) == 3


def test_copied_history_counts_once_and_belongs_to_the_run_that_billed_it(env, ingestor):
    projects, _ = env
    write(projects / "p" / "aaa.jsonl", [
        assistant("A", "m1", 0), assistant("A", "m2", 1),
        tracker("A", -1, 0.0, {}),
    ])
    write(projects / "p" / "bbb.jsonl", [  # resumed later: history copied under the new session id
        assistant("B", "m1", 0), assistant("B", "m2", 1), assistant("B", "m3", 30),
        tracker("B", 20, 0.0, {}),
    ])
    ingestor.run_cycle()
    owners = {r["key"].split(":")[0]: r["session_id"] for r in rows(ingestor)}
    assert owners == {"m1": "A", "m2": "A", "m3": "B"}


def test_tracker_gap_becomes_unlogged_spend(env, ingestor):
    projects, _ = env
    logged = assistant("s1", "m1", 1, inp=2, out=100, cr=10_000)
    logged_cost = (2 * 4 + 100 * 20 + 10_000 * 0.2) / 1e6
    side_cost = (1000 * 1 + 50 * 5) / 1e6  # claude-haiku-4-5 classifier calls, never in the transcript
    write(projects / "p" / "s1.jsonl", [
        logged,
        tracker("s1", 0, logged_cost + side_cost, {
            "claude-opus-5-5": {"inputTokens": 2, "outputTokens": 100, "cacheReadInputTokens": 10_000,
                                "cacheCreationInputTokens": 0, "costUSD": logged_cost},
            "claude-haiku-4-5-20251001": {"inputTokens": 1000, "outputTokens": 50, "cacheReadInputTokens": 0,
                                          "cacheCreationInputTokens": 0, "costUSD": side_cost},
        }),
    ])
    ingestor.run_cycle()
    unl = rows(ingestor, "kind = 'unlogged'")
    assert [(r["price_model"], r["input"], r["output"]) for r in unl] == [("claude-haiku-4-5", 1000, 50)]
    total = ingestor.conn.execute("SELECT SUM(cost) FROM messages").fetchone()[0]
    assert total == pytest.approx(logged_cost + side_cost)


def test_tracker_shared_by_sessions_in_one_process_is_counted_once(env, ingestor):
    # One app process hosts two sessions; its single cumulative counter is written into both transcripts.
    projects, _ = env
    a_cost = (2 * 4 + 100 * 20) / 1e6
    b_cost = (2 * 4 + 300 * 20) / 1e6
    side = (1000 * 1) / 1e6
    opus = lambda inp, out, c: {"inputTokens": inp, "outputTokens": out, "costUSD": c}  # noqa: E731
    write(projects / "p" / "A.jsonl", [
        assistant("A", "m1", 1, out=100),
        tracker("A", 0, a_cost, {"claude-opus-5-5": opus(2, 100, a_cost)}),
    ])
    write(projects / "p" / "B.jsonl", [
        assistant("B", "m2", 5, out=300),
        tracker("B", 0, a_cost + b_cost + side, {
            "claude-opus-5-5": opus(4, 400, a_cost + b_cost),
            "claude-haiku-4-5": {"inputTokens": 1000, "outputTokens": 0, "costUSD": side},
        }),
    ])
    ingestor.run_cycle()
    unl = rows(ingestor, "kind = 'unlogged'")
    assert [(r["price_model"], r["input"]) for r in unl] == [("claude-haiku-4-5", 1000)]
    total = ingestor.conn.execute("SELECT SUM(cost) FROM messages").fetchone()[0]
    assert total == pytest.approx(a_cost + b_cost + side)


def test_unlogged_cache_write_ttl_is_inferred_from_tracker_cost(env, ingestor):
    projects, _ = env
    gap_cost = 1_000_000 * 8 / 1e6  # one million cache-write tokens priced at the 1h rate
    write(projects / "p" / "s1.jsonl", [
        assistant("s1", "m1", 1, inp=0, out=0, cw5=10),  # the transcript itself shows 5m writes
        tracker("s1", 0, gap_cost, {"claude-opus-5-5": {
            "inputTokens": 0, "outputTokens": 0, "cacheReadInputTokens": 0,
            "cacheCreationInputTokens": 1_000_010, "costUSD": gap_cost + 10 * 5 / 1e6}}),
    ])
    ingestor.run_cycle()
    (u,) = rows(ingestor, "kind = 'unlogged'")
    assert u["cache_write_1h"] == 1_000_000 and u["cache_write_5m"] == 0
    assert u["cost"] == pytest.approx(gap_cost)


def test_tracker_snapshot_never_double_counts_when_transcript_has_more(env, ingestor):
    projects, _ = env
    write(projects / "p" / "s1.jsonl", [
        assistant("s1", "m1", 1, out=1000),
        tracker("s1", 0, 0.0001, {"claude-opus-5-5": {"inputTokens": 0, "outputTokens": 5, "costUSD": 0.0001}}),
    ])
    ingestor.run_cycle()
    assert rows(ingestor, "kind = 'unlogged'") == []


def test_titles_prompts_tools_and_subagents(env, ingestor):
    projects, _ = env
    write(projects / "p" / "s1.jsonl", [
        user("s1", "<command-name>/clear</command-name>", 0),
        user("s1", "Fix   the login\nbug please", 0.5),
        assistant("s1", "m1", 1, tools=["Bash", "mcp__postgres__execute_sql"]),
        {"type": "custom-title", "customTitle": "Login bug", "sessionId": "s1"},
    ])
    write(projects / "p" / "s1" / "subagents" / "agent-abc.jsonl", [
        assistant("s1", "m2", 2, sidechain=True, agentId="abc", attributionAgent="Explore"),
    ])
    ingestor.run_cycle()
    s = ingestor.conn.execute("SELECT * FROM sessions WHERE session_id='s1'").fetchone()
    assert (s["title"], s["first_prompt"]) == ("Login bug", "Fix the login bug please")
    tools = {r[0] for r in ingestor.conn.execute("SELECT name FROM tool_uses")}
    assert tools == {"Bash", "mcp__postgres__execute_sql"}
    sub = rows(ingestor, "sidechain = 1")[0]
    assert (sub["agent_id"], sub["agent_type"]) == ("abc", "Explore")


def test_pruned_transcripts_keep_their_history(env, ingestor):
    projects, _ = env
    f = projects / "p" / "s1.jsonl"
    write(f, [assistant("s1", "m1", 0)])
    ingestor.run_cycle()
    f.unlink()  # Claude Code's cleanupPeriodDays removes old sessions
    ingestor.run_cycle()
    assert ingestor.conn.execute("SELECT missing FROM files").fetchone()[0] == 1
    assert len(rows(ingestor)) == 1


def test_synthetic_and_usage_less_lines_are_ignored(env, ingestor):
    projects, _ = env
    synthetic = assistant("s1", "m0", 0, model="<synthetic>")
    no_usage = assistant("s1", "m9", 0)
    del no_usage["message"]["usage"]
    write(projects / "p" / "s1.jsonl", [synthetic, no_usage, assistant("s1", "m1", 1), "not json"])
    ingestor.run_cycle()
    assert [r["key"] for r in rows(ingestor)] == ["m1:req_m1"]


def test_price_change_reprices_stored_rows(env, ingestor):
    projects, _ = env
    write(projects / "p" / "s1.jsonl", [assistant("s1", "m1", 0, inp=1_000_000, out=0)])
    ingestor.run_cycle()
    assert rows(ingestor)[0]["cost"] == pytest.approx(4.0)
    entries, _ = bundled_entries()
    ingestor.pricebook = PriceBook(merge_entries(entries, {"claude-opus-5-5": {"input": 3}}))
    ingestor._sync_pricing()
    assert rows(ingestor)[0]["cost"] == pytest.approx(3.0)


def test_each_iteration_is_priced_as_its_own_request(env, ingestor):
    # Two 80k-token Haiku 5.5 attempts: each is under the 100k tier, though their sum is over it.
    projects, _ = env
    rec = assistant("s1", "m1", 0, model="claude-haiku-5-5", inp=160_000, out=2_000)
    rec["message"]["usage"]["iterations"] = [{"input_tokens": 80_000, "output_tokens": 1_000}] * 2
    write(projects / "p" / "s1.jsonl", [rec])
    ingestor.run_cycle()
    assert [r["key"] for r in rows(ingestor)] == ["m1:req_m1", "m1:req_m1:1"]
    total = ingestor.conn.execute("SELECT SUM(cost) FROM messages").fetchone()[0]
    assert total == pytest.approx(2 * (80_000 * 0.1 + 1_000 * 0.5) / 1e6)


def test_worktrees_roll_up_to_their_repository(env, ingestor):
    projects, _ = env
    write(projects / "p" / "s1.jsonl", [
        assistant("s1", "m1", 0, cwd="/work/repo/.claude/worktrees/brave-tesla-1a2b"),
        assistant("s1", "m2", 1, cwd="/work/repo"),
    ])
    ingestor.run_cycle()
    assert {r["project"] for r in rows(ingestor)} == {"/work/repo"}


def test_cost_state_snapshot_time_comes_from_the_preceding_line(env, ingestor):
    projects, _ = env
    write(projects / "p" / "s1.jsonl", [assistant("s1", "m1", 7), tracker("s1", 0, 0.0, {})])
    ingestor.run_cycle()
    assert ingestor.conn.execute("SELECT snapshot_ts FROM tracker_snapshots").fetchone()[0] == ms(7)


def test_limit_refusals_keep_the_first_refusal_per_window(env, ingestor):
    projects, _ = env
    write(projects / "p" / "s1.jsonl", [
        assistant("s1", "m1", 0),
        refusal("s1", 12, "five_hour", 300), refusal("s1", 10, "five_hour", 300),
        refusal("s1", 11, "seven_day", 900, status="allowed_warning"),
    ])
    ingestor.run_cycle()
    hits = [tuple(r) for r in ingestor.conn.execute("SELECT type, resets_at, ts, session_id FROM limit_hits")]
    assert hits == [("five_hour", ms(300), ms(10), "s1")]
    assert len(rows(ingestor)) == 1  # the refusal itself is not a billed request


def test_files_indexed_before_limits_were_read_get_scanned_once(env, ingestor):
    projects, settings = env
    write(projects / "p" / "s1.jsonl", [assistant("s1", "m1", 0), refusal("s1", 10, "five_hour", 300)])
    ingestor.run_cycle()
    with ingestor.conn:
        ingestor.conn.execute("DELETE FROM limit_hits")
        db.set_meta(ingestor.conn, "ingest_version", 1)
    again = Ingestor(settings)
    try:
        again.run_cycle()
        assert [tuple(r) for r in again.conn.execute("SELECT type, ts FROM limit_hits")] == [("five_hour", ms(10))]
        assert db.get_meta(again.conn, "ingest_version") == 2
    finally:
        again.conn.close()
