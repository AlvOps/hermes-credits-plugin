/**
 * The renderer's DURABLE_ID guard must accept every session-id shape Hermes
 * itself mints — `session_rules/session_ids.py` (SESSION_ID_RECOGNIZERS) is the
 * authority. Up to 1.2.1 the guard accepted only the interactive
 * `YYYYMMDD_HHMMSS_hex` shape, so a chat opened through a remote
 * `hermes serve` backend (ids like `run_<32 hex>`) rendered "No conversation id
 * yet" instead of its spend. These cases fail against that regex.
 *
 * Run with: node --test tests/
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, '..', 'desktop', 'plugin.js'), 'utf8')

/** The literal out of the plugin source, rebuilt as a RegExp (no eval — the
 *  admission scan refuses it, and the entry file is loaded uncompiled). */
function durableId() {
  const match = source.match(/const DURABLE_ID = (\/.*\/i)\n/)
  assert.ok(match, 'desktop/plugin.js must declare DURABLE_ID as a /…/i literal')

  const literal = match[1]
  return new RegExp(literal.slice(1, literal.lastIndexOf('/')), 'i')
}

// One representative of every shape in SESSION_ID_RECOGNIZERS.
const ACCEPTED = {
  'timestamp (CLI/TUI)': '20261013_130515_60c42a',
  'cron job': 'cron_job-1_20261223_120000',
  'cron job, hex id': 'cron_9f2c1a4b7d0e_20261223_120000',
  'bg, gateway': 'bg_120000_abcdef',
  'bg, TUI/desktop': 'bg_abcdef',
  'room dispatch': `room_${'a1'.repeat(16)}`,
  'api_server session': 'api_1798000000_ab12cd34',
  'chat-completions derived': 'api-0123456789abcdef',
  'run (/v1/runs fallback)': 'run_6296f33d2a7c40598df2960b9229663c',
  // persistence/authority/bindings.py local_session_id: "local-" + sha256 hex.
  // Bound local-workspace chats (Desktop attached to a local backend) are stored
  // under this id; the store resolves it and /usage answers for it.
  'bound local session': 'local-81c86766887ff2c0b698b74578e16bcfa6666ce36264d0e07d03fce8ccda5f17',
  'uuid4 (acp / v1/responses)': '0123abcd-1234-4abc-8def-0123456789ab'
}

// Values that must NOT be read as a session id: an empty state is honest, a
// store read on junk answers "unknown session".
const REJECTED = {
  empty: '',
  'arbitrary text': 'not-a-session-id',
  'local-, 63 hex': `local-${'a'.repeat(63)}`,
  'local-, non-hex tail': `local-${'g'.repeat(64)}`,
  'run_, 31 hex': `run_${'a'.repeat(31)}`,
  'run_, 33 hex': `run_${'a'.repeat(33)}`,
  'timestamp, no random tail': '20261013_130515_',
  'timestamp, wrong date width': '2026101_130515_60c42a'
}

test('accepts every session-id shape Hermes mints', () => {
  const pattern = durableId()

  for (const [shape, id] of Object.entries(ACCEPTED)) {
    assert.ok(pattern.test(id), `${shape} must be accepted: ${id}`)
  }
})

test('rejects values that are not a stored session id', () => {
  const pattern = durableId()

  for (const [shape, id] of Object.entries(REJECTED)) {
    assert.ok(!pattern.test(id), `${shape} must be rejected: ${JSON.stringify(id)}`)
  }
})

test('the remote-backend id from the reported bug is accepted', () => {
  // The exact id the Desktop app was focused on when the pane said
  // "No conversation id yet" (Windows app → Talos `hermes serve`).
  assert.ok(durableId().test('run_6296f33d2a7c40598df2960b9229663c'))
})
