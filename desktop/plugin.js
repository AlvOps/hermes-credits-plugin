/**
 * Credits — OpenRouter balance and this chat's spend in the Hermes desktop app.
 *
 * TWO Hermes surfaces, both scoped, and nothing else:
 *
 *  1. `session.account_usage` — the gateway's own /usage account blocks for the
 *     route the focused chat runs, fetched in that chat's owning profile's
 *     scope. It resolves the credential itself; the renderer never sees a key.
 *  2. This plugin's `plugin_api.py` route `/usage?session_id=…` — the
 *     conversation store's per-model usage rows for exactly that chat, plus its
 *     explicitly declared delegate children (`lineage_kind == DELEGATE`).
 *
 * There is no shell door, no `.env` reader, no log scraper, no borrowed
 * session and no time-bracket attribution. The pane reads the chat the user is
 * looking at or says it has nothing to read.
 */

import {
  compactNumber, GlyphSpinner, host, PALETTE_AREA, STATUSBAR_AREAS,
  Tip, usePluginI18n, useQuery, useValue
} from '@hermes/plugin-sdk'
import { jsx, jsxs } from 'react/jsx-runtime'

const ID = 'credits'
const PANE_ID = `${ID}:pane`
const POLL_MS = 120_000
const USAGE_MS = 15_000
/** Bring the pane up on every app start (plugin load), instead of leaving it
 *  behind the palette. Set false to make it fully manual — statusbar chip and
 *  Ctrl+K still open it either way. */
const AUTO_REVEAL = true
/** How long a load keeps re-asserting the pane before it leaves the layout
 *  alone: long enough to outlast the tree restore, short enough that closing
 *  the pane mid-session sticks. */
const STARTUP_WINDOW_MS = 15_000

function oneLine(value, max = 96) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/** `deepseek/deepseek-v4.1-flash` → `deepseek-v4.1-flash`; long slugs elide. */
function shortModel(model) {
  const slug = String(model || '').split('/').pop().replace(/-\d{8}$/, '')
  return slug.length > 26 ? `${slug.slice(0, 25)}…` : slug || 'model'
}

function price(value) {
  if (!Number.isFinite(value)) return null
  return `$${value < 0.01 ? value.toFixed(5) : value.toFixed(4)}`
}

function money(value) {
  return `$${value.toFixed(2)}`
}

/** The dim second line: what the row consumed. */
function rowStats(row) {
  const bits = [`${compactNumber(row.calls)} ${row.calls === 1 ? 'call' : 'calls'}`]
  bits.push(`in ${compactNumber(row.in)} · out ${compactNumber(row.out)}`)

  if (row.cache_pct) bits.push(`cache ${row.cache_pct}%`)
  if (row.provider) bits.push(row.provider)
  if (row.task) bits.push(row.task)

  return oneLine(bits.join(' · '), 78)
}

const EN = {
  pane: 'Credits',
  chipTip: 'OpenRouter credits — click for the pane',
  balance: 'credits balance',
  quota: 'API key quota',
  usage: 'Usage',
  // Values arrive already formatted by money(); adding "$" here doubled it.
  quotaRemaining: (have, of) => `${have} of ${of} remaining`,
  usedPercent: used => `${used}% used`,
  refresh: 'Refresh',
  refreshing: 'Refreshing',
  updated: when => `updated ${when}`,
  cached: when => `last known ${when}`,
  backend: 'hermes',
  noSession: 'Open or send in a chat to read its account limits.',
  activity: 'Spend in this chat',
  estTip: 'estimated by Hermes from the model price (no billed figure recorded)',
  feedEmpty: 'No API calls recorded for this chat yet.',
  olderHidden: count => `+${count} more`,
  noConversation: 'No conversation id yet — open or send in the chat you want read.',
  feedFailed: 'Could not read the spend.',
  notFresh: reason => `last known — ${reason}`,
  callsSummary: (count, total) => `${count} calls · ${total}`,
  delegatedNote: (count, total) => `↳ ${count} delegated calls · ${total}`,
  unpriced: count => `${count} unpriced`,
  failed: 'Could not read the balance.',
  reveal: 'Show credits pane'
}

const CSS = `
.hc-pane{display:flex;flex-direction:column;gap:10px;height:100%;padding:10px 12px;overflow:auto;font-size:12px;line-height:17px;color:var(--ui-text-secondary)}
.hc-head{display:flex;align-items:baseline;gap:6px;flex-wrap:wrap}
.hc-title{font-size:12px;color:var(--ui-text-primary)}
.hc-provider{font-size:10px;letter-spacing:.06em;text-transform:uppercase;color:var(--ui-text-quaternary)}
.hc-balance{font-size:26px;line-height:30px;font-weight:600;color:var(--ui-text-primary);font-variant-numeric:tabular-nums}
.hc-balance-label{font-size:11px;color:var(--ui-text-quaternary)}
.hc-block{display:flex;flex-direction:column;gap:4px}
.hc-bar{height:5px;border-radius:3px;background:var(--ui-stroke-secondary,var(--border,rgba(127,127,140,.30)));overflow:hidden}
.hc-bar-fill{height:100%;min-height:1px;background:var(--ui-accent,var(--accent,#6ea8fe))}
.hc-split{display:flex;align-items:baseline;justify-content:space-between;gap:8px;font-size:11px}
.hc-key{color:var(--ui-text-tertiary)}
.hc-note{font-size:11px;color:var(--ui-text-quaternary)}
.hc-delegated{font-size:11px;color:var(--ui-text-quaternary);opacity:.9}
.hc-raw{display:block;font-family:var(--font-mono,monospace);font-size:10px;line-height:14px;color:var(--ui-text-quaternary);white-space:pre-wrap;word-break:break-word}
.hc-list{display:flex;flex-direction:column;gap:2px;font-size:11px;color:var(--ui-text-tertiary)}
.hc-foot{display:flex;align-items:center;gap:8px;margin-top:auto;padding-top:6px}
.hc-action{display:inline-flex;align-items:center;gap:5px;height:22px;padding:0 8px;border:1px solid var(--ui-stroke-secondary);border-radius:5px;background:none;color:var(--ui-text-secondary);font-size:11px;cursor:pointer}
.hc-action:hover{background:var(--chrome-action-hover);color:var(--ui-text-primary)}
.hc-action:disabled{opacity:.5;cursor:default}
.hc-chip{display:inline-flex;align-items:center;gap:5px;height:100%;padding:0 6px;border:0;background:none;color:var(--ui-text-tertiary);font-size:11px;font-variant-numeric:tabular-nums;cursor:pointer}
.hc-feed-wrap{display:flex;flex-direction:column;gap:3px;min-height:0}
.hc-feed-head{display:flex;align-items:baseline;gap:6px;padding-top:7px;border-top:1px solid var(--ui-stroke-secondary)}
.hc-feed-title{font-size:10px;letter-spacing:.06em;text-transform:uppercase;color:var(--ui-text-quaternary)}
.hc-feed-live{font-size:10px;color:var(--ui-accent,var(--accent,#6ea8fe))}
.hc-feed-live::before{content:'●';display:inline-block;margin-right:4px;animation:hc-pulse 1.4s ease-in-out infinite}
@keyframes hc-pulse{0%,100%{opacity:1}50%{opacity:.25}}
.hc-feed-clear{margin-left:auto;padding:0 0 0 6px;border:0;background:none;color:var(--ui-text-quaternary);font-size:10px;cursor:pointer}
.hc-feed-clear:hover{color:var(--ui-text-secondary)}
.hc-feed{display:flex;flex-direction:column;max-height:260px;overflow:auto;margin:0 -4px}
.hc-call{display:flex;flex-direction:column;gap:1px;padding:4px;border-left:2px solid transparent;border-radius:3px}
.hc-call:hover{background:var(--ui-row-hover-background)}
.hc-call[data-priced=yes]{border-left-color:var(--ui-accent,var(--accent,#6ea8fe))}
.hc-call[data-priced=est]{border-left-color:var(--ui-text-quaternary)}
.hc-call-top{display:flex;align-items:baseline;gap:6px}
.hc-call-time{flex:none;font-family:var(--font-mono,monospace);font-size:10px;font-variant-numeric:tabular-nums;color:var(--ui-text-quaternary)}
.hc-call-model{flex:1;min-width:0;overflow:hidden;font-size:11px;color:var(--ui-text-primary);text-overflow:ellipsis;white-space:nowrap}
.hc-call-cost{flex:none;font-size:11px;font-variant-numeric:tabular-nums;color:var(--ui-accent,var(--accent,#6ea8fe));white-space:nowrap}
.hc-call[data-priced=no] .hc-call-cost{color:var(--ui-text-quaternary)}
.hc-call[data-priced=est] .hc-call-cost{color:var(--ui-text-tertiary,var(--ui-text-secondary))}
.hc-call-stats{overflow:hidden;font-size:10px;color:var(--ui-text-quaternary);text-overflow:ellipsis;white-space:nowrap}
.hc-chip:hover{background:var(--chrome-action-hover);color:var(--ui-text-primary)}
.hc-dot{width:6px;height:6px;border-radius:50%;background:var(--ui-accent,var(--accent,#6ea8fe));flex:none}
.hc-dot[data-state=stale]{background:var(--ui-text-quaternary)}
`

// ── colors ─────────────────────────────────────────────────────────────────
// Resolve the first real token value and inline it; a `var()` fallback only
// helps when the variable is undefined, which is not this app's failure mode.

function resolvedToken() {
  try {
    const styles = getComputedStyle(document.documentElement)
    for (const name of arguments) {
      const value = String(styles.getPropertyValue(name) || '').trim()
      if (value && !/^var\(/.test(value)) return value
    }
  } catch {
    // No DOM (headless render): the caller falls back.
  }
  return ''
}

function accentColor() {
  return resolvedToken('--ui-accent', '--accent') || '#6ea8fe'
}

function trackColor() {
  return resolvedToken('--ui-stroke-secondary', '--border') || 'rgba(127,127,140,.30)'
}

// ── account limits: the gateway's own scoped RPC ───────────────────────────

function parseAccountLines(lines) {
  const text = Array.isArray(lines) ? lines.filter(line => typeof line === 'string' && line.trim()) : []
  const find = re => {
    for (const line of text) {
      const match = line.match(re)
      if (match) return match
    }
    return null
  }
  if (!text.length) return null

  const balance = find(/Credits balance:\s*\$([0-9][0-9,]*\.?[0-9]*)/)
  const quota = find(/\$([0-9][0-9,.]*)\s+of\s+\$([0-9][0-9,.]*)\s+remaining/)
  const remainingPercent = find(/([0-9]{1,3})%\s+remaining/)
  const usedPercent = find(/([0-9]{1,3})%\s+used/)
  const provider = find(/^Provider:\s*([a-z0-9._-]+)/i)
  const usage = text.find(line => /^API key usage:/i.test(line)) || ''
  const unavailable = text.find(line => /^Unavailable:/i.test(line)) || ''

  const number = value => {
    if (value === null || value === undefined) return null
    const parsed = Number(String(value).replace(/,/g, ''))
    return Number.isFinite(parsed) ? parsed : null
  }

  return {
    source: 'backend',
    provider: provider ? provider[1].toLowerCase() : 'openrouter',
    balance: number(balance && balance[1]),
    quotaRemaining: number(quota && quota[1]),
    quotaLimit: number(quota && quota[2]),
    quotaUsedPercent: usedPercent
      ? Number(usedPercent[1])
      : remainingPercent ? 100 - Number(remainingPercent[1]) : null,
    usage: usage.replace(/^API key usage:\s*/i, '').trim(),
    unavailable,
    lines: text.filter(line => !/^📈/.test(line) && !/^Provider:/i.test(line)),
    at: Date.now()
  }
}

// ── shared state, scoped per connection and chat ───────────────────────────

let store = null
let rest = null

/** The connection and the owning profile of the focused chat, read as atoms so a
 *  profile switch or a re-pointed gateway re-keys the queries instead of reusing
 *  the previous backend's snapshot. `focusedSessionProfile` is the chat's owner;
 *  `profile` is the fallback when the atom is absent. */
function useScope() {
  const connection = useValue(host.state.connectionId)
  const focused = useValue(host.state.focusedSessionProfile || host.state.profile)
  return {
    connection: String(connection || ''),
    profile: String(focused || '')
  }
}

/** Every cache key names the connection, profile and chat it belongs to: two
 *  windows on two backends must never read each other's last snapshot. */
function storageKey(kind, scope, sessionId) {
  return `${kind}:${scope?.connection || 'local'}:${scope?.profile || 'default'}:${sessionId || 'none'}`
}

/** Storage is localStorage-backed and lives for the life of the profile, so the
 *  snapshot keys need a ceiling: one key per chat visited would otherwise grow
 *  without bound (and never shrink, since a chat is never revisited in order).
 *  The index is the newest-first list of keys this plugin owns. */
const CACHE_INDEX = 'index'
const CACHE_MAX_KEYS = 24

function readCached(kind, scope, sessionId) {
  try {
    const cached = store?.get(storageKey(kind, scope, sessionId), null)
    return cached && typeof cached === 'object' && Number.isFinite(cached.at) ? cached : null
  } catch {
    return null
  }
}

function remember(kind, scope, sessionId, payload) {
  const key = storageKey(kind, scope, sessionId)

  try {
    store?.set(key, payload)

    // Re-index this key as the newest, then evict past the ceiling. Eviction
    // only costs a cold read next time that chat is opened.
    const previous = store?.get(CACHE_INDEX, null)
    const keys = Array.isArray(previous) ? previous.filter(entry => entry && entry !== key) : []

    keys.push(key)

    while (keys.length > CACHE_MAX_KEYS) {
      const dropped = keys.shift()

      try {
        store?.remove?.(dropped)
      } catch {
        // A key that will not delete is not worth failing the readout over.
      }
    }

    store?.set(CACHE_INDEX, keys)
  } catch {
    // Persistence is a nicety; a failed write must never break the readout.
  }
}

/** One `/usage` read from this plugin's own backend route, naming the chat's
 *  owning profile so a chat from another profile is read from its own store. */
async function readUsage(sessionId, scope) {
  if (!sessionId) throw new Error('no conversation id')
  if (!rest) throw new Error('this plugin has no backend namespace')

  const owner = scope?.profile ? `&profile=${encodeURIComponent(scope.profile)}` : ''
  const payload = await rest(`/usage?session_id=${encodeURIComponent(sessionId)}${owner}`)

  if (!payload || typeof payload !== 'object') throw new Error('empty usage answer')
  if (payload.error) throw new Error(String(payload.error).slice(0, 200))

  return { ...payload, at: Date.now() }
}

function useAccount(sessionId, cacheId, scope) {
  return useQuery({
    queryKey: [ID, 'account', scope?.connection || '', scope?.profile || '', sessionId || 'none'],
    enabled: Boolean(sessionId),
    queryFn: async () => {
      const result = await host.request('session.account_usage', { session_id: sessionId })
      const parsed = parseAccountLines(result?.lines)

      if (!parsed) throw new Error('backend reported no account limits')

      // Cached under the durable id: a runtime id dies with the app, so keying on
      // it would grow storage forever and never hit after a restart.
      remember('account', scope, cacheId || sessionId, parsed)
      return parsed
    },
    staleTime: 30_000,
    refetchInterval: POLL_MS,
    retry: 0
  })
}

function useUsage(sessionId, scope) {
  return useQuery({
    queryKey: [ID, 'usage', scope?.connection || '', scope?.profile || '', sessionId || 'none'],
    enabled: Boolean(sessionId),
    queryFn: async () => {
      const payload = await readUsage(sessionId, scope)
      remember('usage', scope, sessionId, payload)
      return payload
    },
    staleTime: 5_000,
    refetchInterval: USAGE_MS,
    retry: 1,
    retryDelay: 2_000
  })
}

/** Every shape Hermes itself mints for a stored session id — a mirror of
 *  ``session_rules/session_ids.py`` (SESSION_ID_RECOGNIZERS), which is the one
 *  authority on this. The renderer used to accept only the interactive
 *  CLI/TUI timestamp shape, so a chat opened through a remote ``hermes serve``
 *  backend (``run_<32hex>``) reported "No conversation id yet" instead of its
 *  spend. Scoping is unchanged: only the focused chat is read, by its stored
 *  id; a runtime id is accepted for the account RPC (which resolves it), never
 *  to pick some other session. */
const DURABLE_ID = /^(?:local-[0-9a-f]{64}|\d{8}_\d{6}_[0-9a-z]+|cron_[A-Za-z0-9][A-Za-z0-9._-]*_\d{8}_\d{6}|bg_(?:\d{6}_)?[0-9a-f]{6}|room_[0-9a-f]{32}|api_\d{9,}_[0-9a-f]{8}|api-[0-9a-f]{16}|run_[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i

function useFocusedStoredId() {
  const stored = useValue(host.state.focusedStoredSessionId)
  return String(stored || '')
}

function useFocusedRuntimeId() {
  const focused = useValue(host.state.focusedSessionId)
  return focused || null
}

function ago(at) {
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000))
  if (seconds < 45) return 'just now'
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  return `${Math.round(minutes / 60)}h ago`
}

// ── the spend list ─────────────────────────────────────────────────────────

function SpendFeed({ sessionId, scope }) {
  const t = usePluginI18n(ID)
  const busy = useValue(host.state.busy)
  const live = useValue(host.state.focusedUsage)
  const query = useUsage(sessionId, scope)
  const cached = readCached('usage', scope, sessionId)
  const payload = query.data || cached || {}
  const fresh = Boolean(query.data)
  const detailed = payload.rows || []
  // The streamed atom is the fallback: it is the gateway's own scoped usage
  // for the focused chat, so the pane still answers when the Python half is
  // not enabled. One aggregate row, clearly the fallback shape.
  const liveRow = live && Number(live.calls) > 0
    ? {
        key: 'live', session: sessionId || 'live', model: live.model || '',
        provider: live.provider || '', task: '', calls: Number(live.calls),
        in: Number(live.input) || 0, out: Number(live.output) || 0,
        cache_read: Number(live.cache_read) || 0,
        cache_pct: Number.isFinite(live.cache_hit_pct) ? live.cache_hit_pct : null,
        cost: Number.isFinite(live.cost_usd) ? live.cost_usd : null,
        est: live.cost_status === 'estimated'
      }
    : null
  const rows = detailed.length ? detailed : (liveRow ? [liveRow] : [])
  const totals = detailed.length ? (payload.totals || {}) : {
    calls: liveRow?.calls || 0,
    cost: liveRow?.cost || 0,
    estimated: Boolean(liveRow?.est),
    delegated_calls: 0,
    delegated_cost: 0
  }
  const costTotal = Number.isFinite(totals.cost) ? totals.cost : 0
  const totalText = `${totals.estimated ? '~' : ''}${price(costTotal) || '$0'}`
  const delegated = Number.isFinite(totals.delegated_calls) && totals.delegated_calls > 0
    ? t('delegatedNote', totals.delegated_calls, `${totals.estimated ? '~' : ''}${price(totals.delegated_cost || 0)}`)
    : null

  const head = jsxs('div', { className: 'hc-feed-head', children: [
    jsx('span', { className: 'hc-feed-title', children: t('activity') }),
    busy ? jsx('span', { className: 'hc-feed-live', children: 'live' }) : null,
    fresh || liveRow ? null : jsx('span', { className: 'hc-note', children: t('notFresh', oneLine(String(query.error?.message || ''), 60)) }),
    rows.length ? jsx('span', { className: 'hc-note', children: t('callsSummary', totals.calls || 0, totalText) }) : null,
    delegated ? jsx('span', { className: 'hc-note hc-delegated', children: delegated }) : null,
    totals.unpriced ? jsx('span', { className: 'hc-note', children: t('unpriced', totals.unpriced) }) : null,
    // The payload caps the rows it renders; the totals above still cover all of
    // them, so say how many are not on screen.
    payload.truncated ? jsx('span', { className: 'hc-note', children: t('olderHidden', payload.truncated) }) : null,
    jsx('button', {
      className: 'hc-feed-clear',
      type: 'button',
      disabled: query.isFetching || !sessionId,
      onClick: () => void query.refetch(),
      children: query.isFetching ? '…' : t('refresh')
    })
  ] })

  let list

  if (!sessionId) {
    list = jsx('span', { className: 'hc-note', children: t('noConversation') })
  } else if (query.isError && !rows.length) {
    list = jsxs('div', { children: [
      jsx('span', { className: 'hc-note', children: t('feedFailed') }),
      jsx('code', { className: 'hc-raw', children: String(query.error?.message || '').slice(0, 240) })
    ] })
  } else if (!rows.length) {
    list = jsx('span', { className: 'hc-note', children: query.isFetching ? t('refreshing') : t('feedEmpty') })
  } else {
    list = jsx('div', { className: 'hc-feed', children: rows.map(row => jsxs('div', {
      'data-priced': Number.isFinite(row.cost) ? (row.est ? 'est' : 'yes') : 'no',
      className: 'hc-call',
      children: [
        jsxs('div', { className: 'hc-call-top', children: [
          jsx('span', { className: 'hc-call-time', children: row.sub ? '↳' : '' }),
          jsx('span', { className: 'hc-call-model', children: shortModel(row.model) }),
          jsx('span', {
            className: 'hc-call-cost',
            title: row.est ? t('estTip') : undefined,
            children: Number.isFinite(row.cost) ? `${row.est ? '~' : ''}${price(row.cost)}` : '—'
          })
        ] }),
        jsx('span', { className: 'hc-call-stats', children: rowStats(row) })
      ]
    }, row.key + row.session)) })
  }

  return jsxs('div', { className: 'hc-feed-wrap', 'data-tour': 'credits-feed', children: [head, list] })
}

// ── the pane ───────────────────────────────────────────────────────────────

function CreditsPane() {
  const t = usePluginI18n(ID)
  const runtimeId = useFocusedRuntimeId()
  const storedId = useFocusedStoredId()
  const scope = useScope()
  const sessionId = storedId && DURABLE_ID.test(storedId) ? storedId : ''
  const cacheId = sessionId || runtimeId
  const query = useAccount(runtimeId, cacheId, scope)
  const snapshot = query.data || readCached('account', scope, cacheId)
  const fresh = Boolean(query.data)

  const header = jsxs('div', { className: 'hc-head', children: [
    jsx('span', { className: 'hc-title', children: t('pane') }),
    snapshot?.provider ? jsx('span', { className: 'hc-provider', children: snapshot.provider }) : null,
    snapshot?.source ? jsx('span', { className: 'hc-provider', children: t(snapshot.source) }) : null
  ] })

  const footer = jsxs('div', { className: 'hc-foot', children: [
    jsx('button', {
      className: 'hc-action',
      type: 'button',
      disabled: query.isFetching || !runtimeId,
      onClick: () => void query.refetch(),
      children: query.isFetching ? jsx(GlyphSpinner, { ariaLabel: t('refreshing') }) : t('refresh')
    }),
    jsx('span', {
      className: 'hc-note',
      children: snapshot ? t(fresh ? 'updated' : 'cached', ago(snapshot.at)) : ''
    })
  ] })

  let body

  if (!runtimeId) {
    body = jsx('span', { className: 'hc-note', children: t('noSession') })
  } else if (!snapshot && query.isError) {
    body = jsxs('div', { className: 'hc-block', children: [
      jsx('span', { className: 'hc-note', children: t('failed') }),
      jsx('code', { className: 'hc-raw', children: String(query.error?.message || '').slice(0, 320) })
    ] })
  } else if (!snapshot) {
    body = jsx('span', { className: 'hc-note', children: query.isFetching ? t('refreshing') : t('noSession') })
  } else {
    const used = snapshot.quotaUsedPercent
    const quotaPercent = snapshot.quotaLimit
      ? (Number.isFinite(used)
        ? used
        : Number.isFinite(snapshot.quotaRemaining)
          ? (1 - snapshot.quotaRemaining / snapshot.quotaLimit) * 100
          : null)
      : null
    const children = [jsxs('div', { className: 'hc-block', children: [
      jsx('div', { className: 'hc-balance', children: Number.isFinite(snapshot.balance) ? money(snapshot.balance) : '—' }),
      jsx('div', { className: 'hc-balance-label', children: t('balance') })
    ] })]

    if (snapshot.quotaLimit && Number.isFinite(quotaPercent)) {
      const percent = quotaPercent

      children.push(jsxs('div', { className: 'hc-block', children: [
        jsxs('div', { className: 'hc-split', children: [
          jsx('span', { className: 'hc-key', children: t('quota') }),
          jsx('span', { className: 'hc-note', children: t('usedPercent', Math.round(percent)) })
        ] }),
        jsx('div', { className: 'hc-bar', style: { background: trackColor() }, children: jsx('div', {
          className: 'hc-bar-fill',
          style: { width: `${Math.min(100, Math.max(0, percent))}%`, background: accentColor() }
        }) }),
        jsx('span', {
          className: 'hc-note',
          children: t('quotaRemaining', money(snapshot.quotaRemaining), money(snapshot.quotaLimit))
        })
      ] }))
    }

    if (snapshot.usage) {
      children.push(jsxs('div', { className: 'hc-block', children: [
        jsx('span', { className: 'hc-key', children: t('usage') }),
        jsx('span', { className: 'hc-note', children: snapshot.usage })
      ] }))
    }

    // Anything the backend explained that this pane does not model — shown,
    // not swallowed.
    if (snapshot.unavailable) {
      children.push(jsx('span', { className: 'hc-note', children: snapshot.unavailable }))
    }

    const extraLines = (snapshot.lines || []).filter(
      line => !/^API key usage:|^Unavailable:|^API key quota:|^Credits balance:/i.test(line)
    )

    if (extraLines.length) {
      children.push(jsx('div', { className: 'hc-list', children: extraLines.map((line, index) => jsx('span', { children: line }, index)) }))
    }

    if (!fresh) {
      children.push(jsx('span', { className: 'hc-note', children: t('cached', ago(snapshot.at)) }))
    }

    body = jsxs('div', { className: 'hc-block', children })
  }

  return jsxs('div', {
    className: 'hc-pane',
    'data-tour': 'credits-pane',
    children: [header, body, jsx(SpendFeed, { sessionId, scope }), footer]
  })
}

// ── the statusbar chip ─────────────────────────────────────────────────────

function CreditsChip() {
  const t = usePluginI18n(ID)
  const runtimeId = useFocusedRuntimeId()
  const storedId = useFocusedStoredId()
  const scope = useScope()
  const cacheId = DURABLE_ID.test(storedId) ? storedId : runtimeId
  const query = useAccount(runtimeId, cacheId, scope)
  const snapshot = query.data || readCached('account', scope, cacheId)

  const label = Number.isFinite(snapshot?.balance)
    ? money(snapshot.balance)
    : query.isFetching ? '…' : '—'

  return jsx(Tip, {
    label: t('chipTip'),
    children: jsx('button', {
      className: 'hc-chip',
      type: 'button',
      onClick: () => host.revealPane?.(PANE_ID),
      children: [
        jsx('span', { className: 'hc-dot', 'data-state': query.data ? 'live' : 'stale' }),
        jsx('span', { children: label })
      ]
    })
  })
}

// ── plugin ─────────────────────────────────────────────────────────────────

export default {
  id: ID,
  name: 'Credits',
  description: 'OpenRouter credits balance, API-key quota and this chat’s spend: a statusbar chip plus a dockable pane.',
  register(ctx) {
    store = ctx.storage
    rest = ctx.rest?.bind(ctx) || null
    ctx.i18n.register({ en: EN })

    const style = document.createElement('style')
    style.textContent = CSS
    document.head.append(style)
    ctx.onDispose(() => style.remove())

    ctx.register({
      id: 'pane',
      area: 'panes',
      title: 'credits',
      data: { placement: 'right', dock: { pane: 'workspace', pos: 'right' }, width: '292px' },
      render: () => jsx(CreditsPane, {})
    })

    ctx.register({
      id: 'chip',
      area: STATUSBAR_AREAS.right,
      order: 140,
      render: () => jsx(CreditsChip, {})
    })

    // Keep the pane on screen through the startup window: the layout tree is
    // restored after plugins load, so a single early reveal can be re-fronted
    // back to another tab of the zone. Poll until the pane reports visible
    // (then stop calling), and give up after STARTUP_WINDOW_MS so a later
    // manual close during the session sticks.
    if (AUTO_REVEAL) {
      const visibility = host.paneVisibility?.(PANE_ID)
      const stopAt = Date.now() + STARTUP_WINDOW_MS

      const ensureVisible = () => {
        if (Date.now() > stopAt) {
          window.clearInterval(timer)
          return
        }

        if (!visibility || !visibility.get()) {
          host.revealPane?.(PANE_ID)
        }
      }

      const timer = window.setInterval(ensureVisible, 1_000)

      ensureVisible()
      ctx.onDispose(() => window.clearInterval(timer))
    }

    ctx.register({
      id: 'reveal',
      area: PALETTE_AREA,
      data: {
        id: `${ID}.reveal`,
        label: EN.reveal,
        keywords: ['credits', 'balance', 'openrouter', 'usage', 'quota', 'spend'],
        run: () => host.revealPane?.(PANE_ID)
      }
    })
  }
}
