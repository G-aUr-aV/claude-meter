"""Write invented Claude Code transcripts for screenshots and UI checks (no real data).

    .venv/bin/python scripts/demo_data.py <out_dir> [days]

Point CLAUDE_PROJECTS_DIRS at <out_dir> and METER_DB at a scratch file to run the app on it.
"""
import json
import random
import sys
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path

R = random.Random(7)
OUT = Path(sys.argv[1])
DAYS = int(sys.argv[2]) if len(sys.argv) > 2 else 75
NOW = datetime.now(timezone.utc)
IST = timezone(timedelta(hours=5, minutes=30))

PROJECTS = {
    "/Users/demo/code/atlas-api": 0.34, "/Users/demo/code/harbor-web": 0.22, "/Users/demo/code/ledger-sync": 0.14,
    "/Users/demo/code/notes-ios": 0.1, "/Users/demo/code/infra": 0.08, "/Users/demo/code/scratch": 0.06,
    "/Users/demo/code/blog": 0.06,
}
MODELS = [("claude-opus-5-5", 0.78), ("claude-sonnet-5-5", 0.12), ("claude-fable-5-2", 0.05), ("claude-haiku-5-5", 0.05)]
TOOLS = ["Read", "Edit", "Bash", "Grep", "Write", "Glob", "TodoWrite", "WebSearch", "mcp__postgres__execute_sql",
         "mcp__github__get_pull_request", "mcp__linear__list_issues", "Agent"]
TITLES = [
    "Fix flaky retry test in payment client", "Add CSV export to reports page", "Migrate auth middleware to sessions",
    "Explain the cache invalidation bug", "Speed up search indexing", "Refactor billing webhooks",
    "Write release notes for 2.4", "Dark mode for settings screen", "Investigate memory leak in worker",
    "Add rate limiting to public API", "Upgrade to Postgres 18", "Clean up feature flags", "Review PR 412",
    "Draft onboarding email copy", "Paginate the audit log", "Port charts to SVG", "Tidy CI pipeline",
]
AGENTS = ["Explore", "general-purpose", "Plan", "code-reviewer"]
SKILLS = ["frontend-design", "release-notes", "code-review", None, None, None]


def pick(pairs):
    x, acc = R.random(), 0.0
    for v, w in pairs:
        acc += w
        if x <= acc:
            return v
    return pairs[-1][0]


def iso(dt):
    return dt.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def assistant(sid, cwd, dt, model, ctx, *, side=False, agent=None, skill=None):
    mid, rid = f"msg_{uuid.uuid4().hex[:20]}", f"req_{uuid.uuid4().hex[:20]}"
    out = int(R.lognormvariate(6.3, 0.9))
    cw = int(R.lognormvariate(8.2, 1.0))
    tools = R.sample(TOOLS, k=R.choice([0, 1, 1, 2]))
    content = [{"type": "tool_use", "id": f"toolu_{uuid.uuid4().hex[:18]}", "name": t, "input": {}} for t in tools] \
        or [{"type": "text", "text": "ok"}]
    rec = {
        "type": "assistant", "sessionId": sid, "uuid": str(uuid.uuid4()), "timestamp": iso(dt), "cwd": cwd,
        "gitBranch": R.choice(["main", "main", "feat/export", "fix/retry"]), "isSidechain": side, "requestId": rid,
        "version": "2.3.14", "effort": R.choice(["high", "high", "medium", "xhigh"]),
        "message": {"id": mid, "model": model, "role": "assistant", "content": content, "usage": {
            "input_tokens": R.randint(1, 12), "output_tokens": out, "cache_read_input_tokens": ctx,
            "cache_creation_input_tokens": cw,
            "cache_creation": {"ephemeral_5m_input_tokens": 0 if not side else cw, "ephemeral_1h_input_tokens": 0 if side else cw},
            "server_tool_use": {"web_search_requests": 1 if "WebSearch" in tools else 0, "web_fetch_requests": 0},
            "service_tier": "standard", "inference_geo": "global", "speed": "standard",
            "output_tokens_details": {"thinking_tokens": out // 3},
        }},
    }
    if agent:
        rec.update(agentId=agent[0], attributionAgent=agent[1])
    if skill:
        rec["attributionSkill"] = skill
    return rec, cw


def session(start):
    proj = pick(list(PROJECTS.items()))
    cwd = proj if R.random() > 0.3 else f"{proj}/.claude/worktrees/{R.choice(['brave', 'calm', 'quick'])}-{R.randint(100, 999)}"
    sid = str(uuid.uuid4())
    model = pick(MODELS)
    folder = OUT / ("-" + proj.strip("/").replace("/", "-"))
    lines = [{"type": "user", "sessionId": sid, "timestamp": iso(start), "isSidechain": False,
              "message": {"role": "user", "content": R.choice(TITLES) + ", and keep the tests passing"}}]
    n = int(R.lognormvariate(3.4, 0.8)) + 3
    dt, ctx, cost_like = start, R.randint(18_000, 30_000), 0
    skill = R.choice(SKILLS)
    for _ in range(min(n, 260)):
        dt += timedelta(seconds=R.randint(8, 140))
        if dt > NOW:
            break
        rec, cw = assistant(sid, cwd, dt, model, ctx, skill=skill)
        lines.append(rec)
        ctx = min(ctx + cw + R.randint(500, 4000), 420_000)
        if ctx > 380_000:
            ctx = R.randint(30_000, 60_000)  # compaction
        if R.random() < 0.035:  # a subagent run
            aid = uuid.uuid4().hex[:16]
            atype = R.choice(AGENTS)
            sub = []
            t2, c2 = dt, R.randint(8_000, 20_000)
            for _ in range(R.randint(4, 30)):
                t2 += timedelta(seconds=R.randint(4, 40))
                r2, cw2 = assistant(sid, cwd, t2, R.choice(["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]), c2,
                                    side=True, agent=(aid, atype))
                sub.append(r2)
                c2 += cw2
            write(folder / sid / "subagents" / f"agent-{aid}.jsonl", sub)
    lines.append({"type": "custom-title", "customTitle": R.choice(TITLES), "sessionId": sid})
    write(folder / f"{sid}.jsonl", lines)
    return dt, sid, folder / f"{sid}.jsonl", len(lines)


def refusal(sid, dt, typ, resets):
    """A request refused at a plan limit, shaped like the line Claude Code writes."""
    return {"type": "assistant", "sessionId": sid, "uuid": str(uuid.uuid4()), "timestamp": iso(dt),
            "isApiErrorMessage": True, "error": "rate_limit", "requestId": f"req_{uuid.uuid4().hex[:20]}",
            "message": {"id": f"msg_{uuid.uuid4().hex[:20]}", "model": "<synthetic>", "role": "assistant",
                        "content": [{"type": "text", "text": "Limit reached"}],
                        "usage": {"input_tokens": 0, "output_tokens": 0}},
            "quotaLimits": {"status": "rejected", "resetsAt": int(resets.timestamp()), "rateLimitType": typ}}


def append(path, rec):
    with open(path, "a") as f:
        f.write(json.dumps(rec, separators=(",", ":")) + "\n")


def next_reset(dt):
    """Weekly limits reset Saturday 05:00 UTC in the demo."""
    d = dt.astimezone(timezone.utc).replace(hour=5, minute=0, second=0, microsecond=0)
    d += timedelta(days=(5 - d.weekday()) % 7)
    return d if d > dt else d + timedelta(days=7)


def write(path, recs):
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w") as f:
        for r in recs:
            f.write(json.dumps(r, separators=(",", ":")) + "\n")


def main():
    day0 = (NOW.astimezone(IST) - timedelta(days=DAYS)).replace(hour=0, minute=0, second=0, microsecond=0)
    ended = []
    for d in range(DAYS + 1):
        day = day0 + timedelta(days=d)
        weekend = day.weekday() >= 5
        busy = R.random()
        count = 0 if (weekend and busy < 0.6) else int(busy * (3 if weekend else 7)) + (0 if weekend else 1)
        for _ in range(count):
            start = day + timedelta(hours=R.choice([9, 10, 11, 12, 14, 15, 16, 17, 18, 21, 22]), minutes=R.randint(0, 59))
            if start > NOW:
                continue
            ended.append(session(start))
    # The longest recent sessions ran into the 5-hour limit, and one ran into the weekly limit.
    recent = [e for e in ended if NOW - timedelta(days=30) < e[0] < NOW - timedelta(hours=6)]
    for end, sid, path, _ in sorted(recent, key=lambda e: -e[3])[:6]:
        append(path, refusal(sid, end + timedelta(minutes=1), "five_hour", end + timedelta(minutes=R.randint(20, 160))))
    # The last session before a past weekly reset, so most of that week's spend comes before the refusal.
    week = [e for e in recent if next_reset(e[0]) < NOW]
    if week:
        end, sid, path, _ = max(week, key=lambda e: e[0])
        append(path, refusal(sid, end + timedelta(minutes=2), "seven_day", next_reset(end)))
    # Live sessions running right now, so the current 5-hour window has data and the disc turns.
    session(NOW - timedelta(minutes=35))
    session(NOW - timedelta(minutes=12))
    print(f"wrote demo transcripts to {OUT}")


main()
