# Claude Meter

A self-hosted dashboard that answers one question: **what would my Claude Code usage cost at Claude API prices?**

It reads Claude Code's transcripts (`~/.claude/projects/**/*.jsonl`), prices every API response with the current
per-model rates, and keeps a local index so each pass reads only what was appended since the last one.

```bash
docker compose up -d --build
open http://localhost:8787
```

## What you get

- **API-equivalent spend** for any range (today, 7/30/90 days, month/year to date, all time, custom), with the
  change against the previous period of the same length.
- **Spend over time** stacked by model, token type or project, hourly to monthly, with a table view.
- **Where the money goes**: share of tokens versus share of cost for input, output, cache writes and cache reads,
  the effective $/MTok of each, and what the same work would have cost without prompt caching.
- **5-hour window**: the current subscription window, its burn rate, projected spend by reset, and how it compares
  to your typical heavy window.
- **This month**: cumulative spend against your plan price or a budget, with a month-end projection, plus a
  "plan value" multiple (API price of the month ÷ what you pay).
- **Models, projects, subagents, skills, MCP servers, effort levels and tool calls**, each with cost attached.
- **When you work**: weekday × hour heat map and a 12-month calendar, in your browser's timezone.
- **Sessions**: searchable and sortable, with a detail drawer showing spend over the session, subagents, tools, the
  first prompt, and Claude Code's own tracker total next to this meter's total.
- **Pricing & plan**: the live price table, a one-click refresh, and your plan/budget settings.
- **System**: index health, checkpoints, sources, errors.

Light and dark themes, works on a phone, no external requests from the browser.

## How the numbers are computed

This builds on what [ccusage](https://github.com/ryoppippi/ccusage) and
[Claude-Code-Usage-Monitor](https://github.com/Maciek-roboblog/Claude-Code-Usage-Monitor) established (read the
JSONL transcripts, dedupe by `message.id` + `requestId`, price with LiteLLM's model table, group usage into 5-hour
blocks) and fixes the places where that approach drifts from what the API would bill:

| Detail | What Claude Meter does |
| --- | --- |
| Streaming duplicates | One response is written as several lines with the same ids, and early lines can carry partial usage (output 8, then 599). Duplicates merge by taking the **largest value of each counter**, instead of keeping the first line. |
| Cache TTLs | 5-minute and 1-hour cache writes are priced separately (1.25× vs 2× input). Claude Code uses 1-hour writes heavily. |
| Cache read rates | Per model, not a blanket 0.1× (Fable 5.1 is 0.025×, Opus 5.5 and Sonnet 5.5 are 0.05×). |
| Prompt-size tiers | When a request's prompt (input + cache writes + cache reads) crosses a tier (Haiku 5.5 above 100K), **every** token class, output included, moves to the higher rate, as Anthropic bills it. |
| Fast mode, US-only inference | `usage.speed = "fast"` and `inference_geo = "us"` apply their per-model multipliers. Web search adds $10 per 1,000. |
| Resumed sessions | Copied history counts once, and each message belongs to the run that billed it. |
| **Unlogged calls** | Claude Code makes API calls it never writes to a transcript (permission classifiers, titles, summaries, advisor calls), but its own cost tracker (`cost-state` lines) records them. The meter turns the gap between the tracker and the transcript into "unlogged" spend, per model and per tracker interval, priced at the same rates. On real data this is about 18% of the total, and the reconciled total matches Claude Code's tracker to the cent in 166 of 170 fully tracked sessions. Toggle it off in the filter bar to see transcript-only numbers. |

Prices come from LiteLLM's `model_prices_and_context_window.json`, refreshed every 24 hours. A snapshot fetched on
2026-10-31 ships in the image (`app/data/pricing_snapshot.json`) along with a fallback table transcribed from
[Anthropic's pricing page](https://platform.claude.com/docs/en/about-claude/pricing) for models LiteLLM no longer
lists, so it works fully offline. When the effective price table changes, every stored row is re-priced.

All figures are Anthropic first-party API list prices before any negotiated discount, tax, or Batch API discount.

## How incremental reading works

Every transcript file has a checkpoint row: byte offset just past the last complete line, inode, size, mtime, and a
hash of its first 512 bytes.

- A pass `stat`s every file and skips any whose size and mtime are unchanged.
- Changed files are read from their offset. A trailing line without a newline (Claude Code mid-write) is left for
  the next pass.
- Parsed rows and the new offset commit in **one transaction**, so a crash can neither skip nor double-count.
- A file that shrank, changed inode or changed its first bytes is re-read from the start; the dedup key makes
  that safe.
- Files Claude Code prunes (its `cleanupPeriodDays`) are flagged missing, and their history stays in the index.

The first pass reads every transcript once; later passes read only new lines and take milliseconds.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `CLAUDE_DIR` (compose) | `~/.claude` | Folder whose `projects/` is mounted read-only. Set it if you use `CLAUDE_CONFIG_DIR`. |
| `METER_PORT` (compose) | `8787` | Host port, bound to `127.0.0.1` only. |
| `POLL_SECONDS` | `15` | How often to look for new transcript lines. |
| `PRICING_REFRESH_HOURS` | `24` | How often to refresh prices from LiteLLM. `0` disables it (offline). |
| `PRICING_URL` | LiteLLM raw JSON | Alternate price feed in LiteLLM's format. |
| `PRICING_OVERRIDES` | unset | Path to a JSON file of per-model rates that win over everything else. |
| `CLAUDE_PROJECTS_DIRS` | `/data/claude/projects` | Comma-separated transcript roots inside the container. |
| `METER_DB` | `/var/lib/claude-meter/meter.db` | SQLite index (kept in the `meter-data` volume). |
| `PUID` / `PGID` | owner of the mount | User the server runs as. Transcripts are mode 0600, so on Linux it must be their owner. |

An override file uses the same shape as the bundled tables, in USD per million tokens:

```json
{
  "models": {
    "claude-opus-5-5": {"input": 4, "output": 20, "cache_write_5m": 5, "cache_write_1h": 8, "cache_read": 0.2},
    "my-proxy-model": {"input": 3, "output": 15}
  }
}
```

Mount it and set `PRICING_OVERRIDES` (see the commented lines in `docker-compose.yml`).

## API

Everything the UI shows is available as JSON under `/api` (interactive docs at `/api/docs`). Most endpoints take
`start`/`end` (epoch ms), `project`, `model`, `unlogged` and `tz` (IANA name).

`/api/overview`, `/api/timeseries?split=model|type|project&unit=auto|hour|day|week|month`, `/api/breakdown`,
`/api/activity`, `/api/sessions`, `/api/sessions/{id}`, `/api/pricing`, `POST /api/pricing/refresh`,
`/api/status`, `GET|PUT /api/settings`, `/api/export.csv` (daily rollup by model and project).

## Development

```bash
python -m venv .venv && .venv/bin/pip install -r requirements-dev.txt
.venv/bin/pytest
CLAUDE_PROJECTS_DIRS=~/.claude/projects METER_DB=./dev.db .venv/bin/uvicorn app.main:app --reload --port 8787
python scripts/update_pricing_snapshot.py   # refresh the bundled price snapshot
```

## Troubleshooting

- **"No transcript folder found"**: the mount is empty. On macOS, make sure Docker Desktop is allowed to share your
  home folder (Settings → Resources → File sharing).
- **Permission denied on Linux**: run as the owner of `~/.claude/projects`, e.g. `PUID=$(id -u) PGID=$(id -g)`.
- **A model shows as unpriced**: it isn't in the price table yet. Refresh prices, or add it to an override file.
  Its calls count as $0 until then and are listed on the Pricing page.
