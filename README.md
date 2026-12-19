<div align="center">

# Credits — for Hermes Desktop

**Live OpenRouter spend inside your Hermes desktop app.** Balance, API-key quota,
monthly budget, and a per-conversation log of every API call with what it actually
cost — no browser tab, no billing-page round trip.

[![License](https://img.shields.io/badge/license-MIT-2ea44f?style=flat-square)](LICENSE)
[![Hermes](https://img.shields.io/badge/Hermes-desktop%20plugin-8957e5?style=flat-square)](https://hermes-agent.nousresearch.com/docs)
[![Python](https://img.shields.io/badge/python-3.8%2B%20stdlib%20only-3572A5?style=flat-square)](backend/)
[![Dependencies](https://img.shields.io/badge/dependencies-none-brightgreen?style=flat-square)](#install)

</div>

<div align="center">
  <img src="assets/credits-pane.png" alt="The Credits pane: balance, quota and budget bars, usage roll-up, live call log" width="498">
</div>

---

## What you get

| | |
|---|---|
| **Balance** | The account credit remaining, straight from OpenRouter's key endpoint. |
| **API-key quota** | How much of the key's own limit is spent, with what's left. |
| **Monthly budget** | The budget the account is *actually billed against* (`key.effective_budget`), not the key limit. |
| **Usage roll-up** | Total, today, this week, this month. |
| **Live calls** | Every generation in this conversation: model, in/out tokens, latency, cache hit rate, serving provider, and the billed price. |
| **Scope toggle** | `this chat` by default; `all chats` is one click, never a silent widening. |

Estimated prices are marked `~$0.0017` — an estimate is never dressed up as an invoice.

## Install

Two halves: a **renderer half** on the machine running the desktop app, and
**reader scripts** on the backend host (the machine `hermes serve` runs on, whose
`~/.hermes/.env` holds `OPENROUTER_API_KEY`).

### 1 — Desktop half

`desktop/plugin.js` is the SDK entrypoint the Hermes desktop installer looks for
(it accepts this, or a root `plugin.js`), so install it from the Git URL:

> **Settings → Plugins → Install from Git** → `https://github.com/AlvOps/hermes-credits-plugin`

<details>
<summary>Or do it by hand</summary>

```bash
git clone https://github.com/AlvOps/hermes-credits-plugin
cp hermes-credits-plugin/desktop/plugin.js ~/.hermes/desktop-plugins/credits/plugin.js
```

The app watches `desktop-plugins/` and hot-reloads on save. Fallback: **⌘K →
Reload desktop plugins**.

</details>

Desktop-only plugin: `plugin.yaml` is card metadata, not an agent package, so
nothing is added to your agent profile.

### 2 — Backend half (the readers)

```bash
install -m 0755 backend/openrouter-credits.py   ~/.hermes/bin/
install -m 0755 backend/openrouter-calls.py     ~/.hermes/bin/
install -m 0755 backend/openrouter-calibrate.py ~/.hermes/bin/

python3 ~/.hermes/bin/openrouter-calibrate.py --dry-run   # sanity check
python3 ~/.hermes/bin/openrouter-calibrate.py             # fit billed rates
```

Standard library only — no pip, no venv, no npm. The scripts read
`OPENROUTER_API_KEY` / `OPENROUTER_BASE_URL` from the backend's own `.env`;
**no credential ever crosses into the renderer**, and `shell.exec` redacts its
output on the way back.

### 3 — Confirm it works

```bash
python3 ~/.hermes/bin/openrouter-credits.py | python3 -m json.tool | head -20
python3 ~/.hermes/bin/openrouter-calls.py --limit 24 --max-bytes 3600 | wc -c   # must stay < 4000
```

A healthy read prices every row: `priced` equals the row count, and
`estimated + exact` adds up. `priced < rows` means neither `/generation` nor the
rate table had a price for that model — the row shows `pricing…`, a data gap,
not a bug.

## How it works

```
┌──────────────────────┐   shell.exec    ┌──────────────────────────┐
│ plugin.js (renderer) │ ─────────────▶  │ backend host             │
│  pane + chip         │                 │  openrouter-credits.py   │
│  polls every 60 s    │ ◀─────────────  │  openrouter-calls.py     │
└──────────────────────┘  ≤4 kB JSON     │  openrouter-calibrate.py │
                                          └──────────────────────────┘
                                          OPENROUTER_API_KEY (.env)
```

The pane reads in this order:

1. **The backend reader** — balance, API-key quota, and the monthly budget.
2. **`session.usage` → `account_lines`** — kept as a fallback only; it never
   carries the monthly budget, so preferring it made the budget bar appear and
   vanish between polls.

The call log is **never** read from the gateway event stream — events carry tool
names, never the model that was billed or what a call cost. It comes from
`openrouter-calls.py`, which tails `agent.log` and prices each generation from
OpenRouter's `/generation` endpoint (the same `total_cost` the workspace billing
page shows). Prices are immutable, so each generation id is fetched once and
cached in `<hermes_home>/cache/openrouter-generation-costs.json`.

## When `/generation` stops answering

`/generation?id=` began returning `404 Generation … not found` for every id on
2026-10-16 — including ids minted seconds earlier on the same key — so every row
sat on "pricing…" and no cost ever appeared. The reader prices in two steps:

1. **Exact** — cached / `/generation` `total_cost`, unchanged.
2. **Estimated** — tokens × the rate of the provider that served the call. Rows
   priced this way carry `"est": true`, render as `~$0.0017`, and the feed total
   gains a `~`.

The estimate is a three-unknown fit: billed cost is exactly linear in
`(prompt − cached) × prompt_rate + cached × cache_read_rate + completion × completion_rate`,
and each call names its provider (`upstream=Morph`) in the agent log.
`openrouter-calibrate.py` solves those rates against generations we hold exact
costs for and writes `<hermes_home>/cache/openrouter-rate-fit.json`.

> Use the fit — the rates OpenRouter **publishes** per endpoint are not the rates
> it **bills**. Fitted Morph rates for `deepseek/deepseek-v4.1-flash` are
> 4.9e-8 / 9.0e-9 / 6.9e-7 while the endpoint list advertises
> 4.0e-8 / 9.0e-9 / 7.0e-7 — that understated every row by ~23%. With the fit,
> a corpus of 1439 billed generations reproduces to a median error of 0.0000.
> Without a fit file, the reader falls back to the published table.

Prices drift, so refit when the numbers look stale:

```bash
python3 openrouter-calibrate.py --dry-run   # what would be fitted, writes nothing
python3 openrouter-calibrate.py             # write cache/openrouter-rate-fit.json
```

## Design notes

**The reader caps its own output.** `shell.exec` returns only `stdout[-4000:]`
(see `tui_gateway/methods_tools.py`); a taller payload arrives headless and
unparseable. So the reader emits compact JSON, only the fields the pane reads,
oldest rows dropped until the body fits (`--max-bytes`, default 3600), with
`dropped` reporting the count it hid. `--max-bytes 0` disables the cap.

**Delegations are priced too.** A delegated subagent runs as its own session
(`platform=subagent`, a fresh durable id), and its API-call lines put `write=` /
`hdr=` / `ttfb=` where a plain call has `id=` right after the latency — so a
positional regex silently dropped every delegation and the pane looked cheap.
The reader parses the key/value tail instead, attributes subagent sessions to the
chat that spawned them (the `delegate_task` → first-turn bracket, the log carries
no explicit edge), and reports scope totals over every matched row
(`calls_total`, `cost_total`, `delegated_calls`, `delegated_cost`) so the
`↳ N delegated · ~$X` note survives the payload cap.

**The call log is per-conversation.** `agent.log` records durable session ids
(`20261013_130515_60c42a`), never a runtime handle. The plugin scopes the read to
`host.state.focusedStoredSessionId`, validates the shape
(`/^\d{8}_\d{6}_[0-9a-z]+$/i`), and never widens on its own — an empty result
means *this conversation is idle*, not *show me everything*.

**Bars.** They paint from a color resolved at render time
(`getComputedStyle(document.documentElement)`, skipping empty or `var(...)`
values) and inlined as a concrete style, because the `--ui-*` tokens differ per
app build and a `var()` fallback cannot rescue a token that resolves to a faint
`color-mix()`. A bar whose percentage is unknown is **not** drawn at all — an
empty line reads as "nothing spent", which is a different claim from "not
reported".

**Session addressing.** `shell.exec` needs a session id the *owner* recognizes.
The focus atom sometimes hands over `null` or a `local-…` id from another
connection's namespace, which is refused with `invalid_params` while the pane
happily renders its stale cache. The plugin therefore resolves the id from
`session.active_list` (backend ids, `current: true` marks this chat), memoises
the pick, and resends exactly once if the door still refuses.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| No chip, no pane at all | Renderer half not loaded | Check `plugin.js` is in `desktop-plugins/credits/`, ⌘K → Reload desktop plugins |
| Pane renders, numbers frozen | `shell.exec` refused (`invalid_params`) — focus atom gave `null` or a foreign `local-…` id | Resolved from `session.active_list` since `f40d348`; check the `[credits] session ids` line |
| Every row says `pricing…` | `/generation` 404s and no rate for that model | Run `openrouter-calibrate.py`; check `--dry-run` output |
| Costs look systematically low | Published rates instead of billed rates | Refit with `openrouter-calibrate.py` (see above) |
| `unreadable reader output` | Payload exceeded the 4000-char shell door | Lower `--max-bytes`, or `--limit` |
| Budget bar disappears between polls | Something preferring `account_lines` | Keep the reader first — `account_lines` has no budget |

Renderer `console.error` output — the plugin's own breadcrumbs included — lands
in `~/.hermes/logs/desktop.log` on the machine running the app:

```bash
grep -a '\[credits\]' ~/.hermes/logs/desktop.log
```

The pane logs one `diag` line per app run (resolved accent token, resolved
session ids, row count) and a `bars warn` line only when a bar renders empty.
Silence there means both bars are painting.

## Layout

```
desktop/desktop/plugin.js                renderer half — pane + statusbar chip
plugin.yaml                      plugin card metadata (name, description, version)
assets/credits-pane.png          the screenshot above
backend/openrouter-credits.py    balance, API-key quota, monthly budget
backend/openrouter-calls.py      per-conversation call log, priced per generation
backend/openrouter-calibrate.py  fit billed rates from our own invoices
```

## License

MIT — see [LICENSE](LICENSE).
