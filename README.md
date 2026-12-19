# Claude Meter

[![Ask DeepWiki](https://img.shields.io/badge/Ask-DeepWiki-4B32C3)](https://deepwiki.com/G-aUr-aV/claude-meter)

A self-hosted dashboard that answers one question: **what would my Claude Code usage cost at Claude API prices?**
It also shows how close you are to your plan's 5-hour and weekly limits.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/overview-dark.webp">
  <img src="docs/images/overview-light.webp" alt="Claude Meter overview: spend on an odometer, a meter disc turning at the live burn rate, the last 24 hours by hour, per-model registers, and dials for the 5-hour and weekly limits" width="100%">
</picture>

<sub>Screenshots use invented demo data (`scripts/demo_data.py`).</sub>

It reads Claude Code's transcripts (`~/.claude/projects/**/*.jsonl`), prices every API response with the current
per-model rates, and keeps a local index so each pass reads only what was appended since the last one. Everything
stays on your machine.

## Quick start

Needs Docker and a machine where you use Claude Code.

```bash
git clone https://github.com/G-aUr-aV/claude-meter.git
cd claude-meter
docker compose up -d --build
open http://localhost:8787
```

The first pass indexes every transcript once, then new lines show up within seconds. To stop it, run
`docker compose down`; the index is kept in the `claude-meter_meter-data` volume.

## What you get

- **API-equivalent spend** on an odometer for any range (today, 7/30/90 days, month/year to date, all time,
  custom), with the change against the previous period of the same length. A meter disc turns at the live burn
  rate, a tape shows the last 24 hours by hour, and each model has its own register. Every dollar traces to a
  logged API response; an estimate of unlogged background calls is shown beside it and can be included.
- **Spend over time** stacked by model, token type or project, hourly to monthly, with a table view.
- **Where the money goes**: share of tokens versus share of cost for input, output, cache writes and cache reads,
  the effective $/MTok of each, and what the same work would have cost without prompt caching.
- **Plan limits**: a dial for the 5-hour window and one for the week, for the whole account. The red zone starts
  where Claude refused your requests before (the median spend at your last five refusals of that kind); with no
  refusal yet, at a heavy window for you (the 90th percentile). A 5-hour window opens on the first message after
  the previous one ends, as Claude's own do, and the last 12 windows show under the dial.
- **This month**: cumulative spend against your plan price or a budget, with a month-end projection, plus a
  "plan value" multiple (API price of the month ÷ what you pay). Plans: Pro, Max, Ultra (was Max 20×), Team
  standard seat, Team premium seat, or a custom price.
- **Models, projects, subagents, skills, MCP servers, effort levels and tool calls**, each with cost attached.
- **When you work**: weekday × hour heat map and a 12-month calendar, in your browser's timezone.
- **Sessions**: searchable and sortable, with a detail drawer showing spend over the session, subagents, tools, the
  first prompt, and Claude Code's own tracker for the app run next to every logged call in that run.
- **Pricing & plan**: the live price table, a one-click refresh, and your plan/budget settings.
- **System**: index health, checkpoints, sources, errors.

Light and dark themes, works on a phone, no external requests from the browser.

<img src="docs/images/sessions-dark.webp" alt="Sessions list in the dark theme: each session's title, project, branch, subagents, duration, calls, models, tokens, cache hit rate and cost" width="100%">

### Install it as an app

Open http://localhost:8787 in Chrome and click the install icon in the address bar. The app gets its own window and
Dock icon, and its badge shows how much of the current 5-hour limit you've used (36 means 36%). Right-click the icon
for Sessions or Pricing. If the server is stopped, the window says how to start it.

## Privacy and security

- **Local only.** The port is bound to `127.0.0.1`, so other machines can't reach it. Requests with any other `Host`
  header are refused, which stops web pages from reaching the API through DNS rebinding.
- **Read-only transcripts.** `~/.claude/projects` is mounted read-only. The index is a SQLite file in a Docker volume.
- **One outbound request.** The server fetches LiteLLM's public price table once a day (`PRICING_REFRESH_HOURS=0`
  turns it off). The browser loads nothing from the internet, fonts included. There is no telemetry.
- **Locked-down container.** Read-only root filesystem, no new privileges, all Linux capabilities dropped except the
  three the entrypoint needs to hand the data folder to the owner of your transcripts, then the server runs as that user.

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
| Retries and fallbacks | When one response records several attempts (`usage.iterations`), each attempt is priced as its own request, at its own model and prompt-size tier. |
| Models newer than the price feed | A model the feed doesn't list yet borrows the price of its closest older family member, and the Pricing page lists it as estimated. |
| **Unlogged calls** (off by default) | Claude Code makes some API calls it never writes to a transcript (classifiers, titles, summaries, background work), but its own cost tracker (`cost-state` lines) counts them. The tracker is **one cumulative counter per app process**, and a process can write it into several sessions (resume, fork, `/clear`), so the estimate is computed per process run: the tracker's per-model delta minus every logged call in that run, priced at the same rates. It can't be traced to individual responses, so the headline is transcript-only unless you turn on "Unlogged calls"; the estimate is always shown beside it. |
| Independent check | In sessions with no background calls, the transcript-only total equals Claude Code's tracker to the cent, which validates the per-response math (dedup, TTL rates, cache-read rates). |

Prices come from LiteLLM's `model_prices_and_context_window.json`, refreshed every 24 hours. A snapshot fetched on
2026-12-04 ships in the image (`app/data/pricing_snapshot.json`) along with a fallback table transcribed from
[Anthropic's pricing page](https://platform.claude.com/docs/en/about-claude/pricing) for models LiteLLM no longer
lists, so it works fully offline. When the effective price table changes, every stored row is re-priced.

All figures are Anthropic first-party API list prices before any negotiated discount, tax, or Batch API discount.
They price the requests Claude Code actually made. Claude Code writes the main conversation to the 1-hour cache
(2× input, versus 1.25× for 5-minute writes); a setup that cached for 5 minutes would pay less per write but
re-write more often after idle gaps.

The transcript-only total is a lower bound: some older subagent transcripts never logged their final output count,
and side calls (classifiers, titles) never appear. Both show up in the unlogged estimate.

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
| `METER_ALLOWED_HOSTS` | unset | Extra host names the server answers to, comma-separated. Any other `Host` header is refused, so a web page can't reach the API through DNS rebinding. |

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
`/api/activity`, `/api/limits`, `/api/sessions`, `/api/sessions/{id}`, `/api/pricing`, `POST /api/pricing/refresh`,
`/api/status`, `GET|PUT /api/settings`, `/api/export.csv` (daily rollup by model and project).

## Development

```bash
python -m venv .venv && .venv/bin/pip install -r requirements-dev.txt
.venv/bin/pytest
CLAUDE_PROJECTS_DIRS=~/.claude/projects METER_DB=./dev.db .venv/bin/uvicorn app.main:app --reload --port 8787
.venv/bin/python scripts/update_pricing_snapshot.py   # refresh the bundled price snapshot
```

To look at the UI without your own data, generate invented transcripts and run on them:

```bash
.venv/bin/python scripts/demo_data.py /tmp/meter-demo/projects
CLAUDE_PROJECTS_DIRS=/tmp/meter-demo/projects METER_DB=/tmp/meter-demo/meter.db PRICING_REFRESH_HOURS=0 .venv/bin/uvicorn app.main:app --port 8790
node scripts/render-assets.mjs assets/jobs.json   # icons from assets/app-icon.svg, install screenshots from :8790
```

The look ("Meter") is tab A of `docs/superpowers/specs/2026-12-04-ui-directions.html`. Build new surfaces from the
tokens at the top of `app/static/styles.css`: the housing (backdrop), faces (raised panels) and wells (recessed).

## Troubleshooting

- **"No transcript folder found"**: the mount is empty. On macOS, make sure Docker Desktop is allowed to share your
  home folder (Settings → Resources → File sharing).
- **Permission denied on Linux**: run as the owner of `~/.claude/projects`, e.g. `PUID=$(id -u) PGID=$(id -g)`.
- **A model shows as unpriced**: it isn't in the price table yet. Refresh prices, or add it to an override file.
  Its calls count as $0 until then and are listed on the Pricing page.
