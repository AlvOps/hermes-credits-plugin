<div align="center">

# Credits — for Hermes Desktop

**Live OpenRouter spend inside your Hermes desktop app.** Balance, API-key quota
and the spend of the chat you are looking at — from Hermes' own account and usage
APIs, with no credential ever read, copied or shelled out for.

[![License](https://img.shields.io/badge/license-MIT-2ea44f?style=flat-square)](LICENSE)
[![Hermes](https://img.shields.io/badge/Hermes-desktop%20plugin-8957e5?style=flat-square)](https://hermes-agent.nousresearch.com/docs)
[![Python](https://img.shields.io/badge/python-3.10%2B-3572A5?style=flat-square)](dashboard/plugin_api.py)
[![Dependencies](https://img.shields.io/badge/dependencies-none-brightgreen?style=flat-square)](#install)

</div>

<div align="center">
  <img src="assets/credits-pane.png" alt="The Credits pane: balance, API-key quota and this chat's spend" width="498">
</div>

---

## What you get

| | |
|---|---|
| **Balance** | The account credit remaining, as Hermes' `/usage` reports it. |
| **API-key quota** | How much of the key's own limit is spent, with what's left. |
| **Usage roll-up** | Total, today, this week, this month, when the provider reports it. |
| **This chat's spend** | Calls, in/out tokens, cache hit rate and cost per model for the focused chat, plus the calls its explicitly spawned subagents made. |
| **Statusbar chip** | The balance at a glance; click opens the pane. |

Estimated costs are marked `~$0.0017` — an estimate is never dressed up as an
invoice. A chat with no conversation id reads as *nothing to show*, never as
"here is every other chat's spend".

## Install

The plugin ships both halves in one package: `desktop/plugin.js` (the pane and
chip) and `dashboard/plugin_api.py` (the scoped spend route). Install it from the
Git URL:

> **Settings → Plugins → Install from Git** → `https://github.com/AlvOps/hermes-credits-plugin`

<details>
<summary>Or install by hand</summary>

```bash
git clone https://github.com/AlvOps/hermes-credits-plugin
mkdir -p ~/.hermes/plugins/credits
cp -r hermes-credits-plugin/. ~/.hermes/plugins/credits/
```

Then add `credits` to `plugins.enabled` in `config.yaml` and restart the gateway
(or enable it in **Capabilities → Plugins**). The Python half is gated
separately by Hermes, on purpose — without it the pane falls back to the
gateway's live `session.usage` figures for the chat, and the balance still works.

</details>

## How it works

```
┌──────────────────────────┐   session.account_usage   ┌──────────────────────┐
│ plugin.js (renderer)     │ ────────────────────────▶ │ gateway RPC          │
│  pane + statusbar chip   │                           │  the chat's route,   │
│                          │   GET /api/plugins/       │  resolved in its     │
│                          │       credits/usage       │  profile's scope     │
│                          │ ────────────────────────▶ │                      │
└──────────────────────────┘                           │ plugin_api.py        │
                                                       │  conversation store  │
                                                       │  usage rows, scoped  │
                                                       └──────────────────────┘
```

Two scoped Hermes surfaces, nothing else:

1. **`session.account_usage`** — the gateway's own `/usage` account block for the
   route the focused chat runs, fetched in that chat's owning profile's scope.
   Hermes resolves the credential; the renderer never sees a key, and this
   plugin never opens `.env`.
2. **`/api/plugins/credits/usage?session_id=…&profile=…`** — the conversation
   store's per-model usage rows for exactly that chat, via
   `open_persistence_reader` + `insight_model_usage`. `profile` names the chat's
   owning profile when it is not this process's; an absent or malformed value
   falls back to the ambient one instead of becoming a path. Delegate spend is
   attributed only through the store's own lineage (`lineage_kind == DELEGATE`),
   walked up from each row's session so a subagent's own subagents roll up too,
   and never by a time bracket.

There is no shell door, no `agent.log` scraper, no OpenRouter call of the
plugin's own, no borrowed session and no global cache. Backend results are
memoised in-process per `(profile home, session id)` for 10 seconds (under the
pane's 15 s poll, so a tick re-reads), under a lock because the route runs in
the server's threadpool; the pane's last-known snapshot is stored per
connection, profile and chat, the account snapshot under the chat's durable id.

## Design notes

**Scope is the whole point.** The old reader borrowed whatever session was live
to run under and matched subagents by a five-minute window around
`delegate_task`; both silently widened what "this chat" meant. Now the pane
reads the focused chat's stored id (or says it has none) and takes the delegate
tree from `parent_session_id` + `lineage_kind`, which the store records.

**Every cache is named.** Renderer snapshots key on
`<connection>:<profile>:<session>`; the backend cache keys on
`(profile_dir, session_id)`. Two windows on two backends cannot read each
other's last reading.

**Ids come in more than one shape.** A chat's stored id is whatever Hermes
minted for it: the interactive `YYYYMMDD_HHMMSS_hex`, or `run_<32 hex>` from a
remote `hermes serve` backend, plus the `api_`, `bg_`, `room_`, `cron_` and
uuid4 shapes. The guard mirrors `session_rules/session_ids.py` — Hermes' own
recognizers — instead of assuming the CLI shape, so a remote chat reads its
spend rather than reporting that it has no id. A value it does not recognise
still renders "No conversation id yet": it never reads some other chat to have
something to show. `node --test tests/session-id-shape.test.mjs` pins the list.

**The snapshot cache has a ceiling.** One key per chat visited would grow for
the life of the profile, so `index` keeps the newest 24 keys and evicts the
rest; an evicted chat simply reads cold the next time it is opened.

**Bars.** They paint from a color resolved at render time
(`getComputedStyle(document.documentElement)`, skipping empty or `var(...)`
values) and inlined as a concrete style, because the `--ui-*` tokens differ per
app build and a `var()` fallback cannot rescue a token that resolves to a faint
`color-mix()`. A bar whose percentage is unknown is **not** drawn at all — an
empty line reads as "nothing spent", which is a different claim from "not
reported".

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| No chip, no pane at all | Renderer half not loaded | Check `desktop-plugins/credits/plugin.js`, ⌘K → Reload desktop plugins |
| Balance shows `—` | No OpenRouter route on the focused chat's profile | Check the chat's model/provider and the profile's OpenRouter login |
| Spend list empty, no note | Chat has no conversation id yet | Send a message in the chat, then Refresh |
| Only one aggregate row | Python half not enabled (gated by `plugins.enabled`) | Enable `credits` in `config.yaml` and restart the gateway |
| `+N more` beside the summary | The row list is capped at 200; the totals still cover every row | Nothing to fix — the note says what is off screen |

Renderer `console.error` output lands in `~/.hermes/logs/desktop.log` on the
machine running the app:

```bash
grep -a '\[credits\]' ~/.hermes/logs/desktop.log
```

## Layout

```
desktop/plugin.js            renderer half — pane + statusbar chip
dashboard/plugin_api.py      scoped spend route (conversation store)
dashboard/manifest.json      declares the plugin API to the gateway
plugin.yaml                  plugin card metadata (name, description, version)
tests/test_plugin_api.py     scoping, lineage and cache unit tests
assets/credits-pane.png      the screenshot above
```

## License

MIT — see [LICENSE](LICENSE).
