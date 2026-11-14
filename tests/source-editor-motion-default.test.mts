import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

// The preferences module's transport, answered here: what the server holds,
// and what the client writes back.
let stored: Record<string, unknown> = {}
const writes: Array<{ key: string; value: unknown }> = []
Object.assign(globalThis, {
  __motionPrefTransport: {
    ephemeral: async () => ({ ...stored }),
    durable: async (_type: string, body: { key: string; value: unknown }) => { writes.push({ key: body.key, value: body.value }); return {} },
  },
})
registerHooks({
  load(url, context, next) {
    if (url.endsWith('/src/fleet/fleet-data.mjs')) {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          export const fleetEphemeral = (type, body) => globalThis.__motionPrefTransport.ephemeral(type, body)
          export const fleetDurable = (type, body) => globalThis.__motionPrefTransport.durable(type, body)
        `,
      }
    }
    return next(url, context)
  },
})

const { DEFAULTS, getPref, loadPrefs, setPref } = await import('../src/preferences')

test('Follow is off for anyone who has not chosen', () => {
  assert.equal(getPref('source-editor-motion'), 'off')
})

test('Follow has two choices, on and off', () => {
  setPref('source-editor-motion', 'follow')
  assert.equal(getPref('source-editor-motion'), 'follow')
  setPref('source-editor-motion', 'off')
  assert.equal(getPref('source-editor-motion'), 'off')
})

test('a stored elastic is read as off, and written back as off once', async () => {
  stored = { 'source-editor-motion': 'elastic' }
  writes.length = 0
  await loadPrefs('fleet:test')
  assert.equal(getPref('source-editor-motion'), 'off')
  assert.deepEqual(writes.filter(w => w.key === 'source-editor-motion'), [{ key: 'source-editor-motion', value: 'off' }])
})

test('a stored follow is kept and not rewritten', async () => {
  stored = { 'source-editor-motion': 'follow' }
  writes.length = 0
  await loadPrefs('fleet:test')
  assert.equal(getPref('source-editor-motion'), 'follow')
  assert.equal(writes.filter(w => w.key === 'source-editor-motion').length, 0)
})

test('the fragment-step hover preference is gone', () => {
  assert.equal('source-hover-fragment-step' in DEFAULTS, false)
})
