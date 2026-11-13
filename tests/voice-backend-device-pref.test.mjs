import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { describe, it, beforeEach } from 'node:test'

const moduleSource = source => ({ format: 'module', source, shortCircuit: true })

registerHooks({
  load(url, context, next) {
    if (url.endsWith('/src/fleet/fleet-data.mjs')) {
      return moduleSource(`
        export function fleetEphemeral(type, body = {}) {
          return globalThis.__voicePrefTransport.ephemeral(type, body)
        }
        export function fleetDurable(type, body = {}, options = {}) {
          return globalThis.__voicePrefTransport.durable(type, body, options)
        }
      `)
    }
    return next(url, context)
  },
})

function createMockLocalStorage() {
  const store = new Map()
  return {
    store,
    getItem(key) {
      return store.has(key) ? store.get(key) : null
    },
    setItem(key, value) {
      store.set(key, String(value))
    },
    removeItem(key) {
      store.delete(key)
    },
    clear() {
      store.clear()
    },
  }
}

const mockStorage = createMockLocalStorage()
Object.defineProperty(globalThis, 'localStorage', {
  value: mockStorage,
  writable: true,
  configurable: true,
})

let serverPrefsResponse = {}
let ephemeralCalls = []
let durableCalls = []

globalThis.__voicePrefTransport = {
  async ephemeral(type, body) {
    ephemeralCalls.push({ type, body })
    if (type === 'prefs-get-all') {
      return { ...serverPrefsResponse }
    }
    return {}
  },
  async durable(type, body, options) {
    durableCalls.push({ type, body, options })
    return { ok: true }
  },
}

const {
  VOICE_BACKEND_DEVICE_STORAGE_KEY,
  getPref,
  setPref,
  getAllPrefs,
  loadPrefs,
  subscribePref,
} = await import('../src/preferences.ts')

describe('voice-backend per-device localStorage preference', () => {
  beforeEach(() => {
    mockStorage.clear()
    serverPrefsResponse = {}
    ephemeralCalls = []
    durableCalls = []
  })

  it('defaults to off ("") on a fresh tab when localStorage is unset and server pref is absent or empty', async () => {
    assert.equal(VOICE_BACKEND_DEVICE_STORAGE_KEY, 'tlda:device-pref:voice-backend')
    assert.equal(mockStorage.getItem(VOICE_BACKEND_DEVICE_STORAGE_KEY), null)
    assert.equal(getPref('voice-backend'), '')

    serverPrefsResponse = { 'voice-note-color': 'blue' }
    await loadPrefs('fleet:user-fresh')

    assert.equal(getPref('voice-backend'), '')
    assert.equal(getAllPrefs()['voice-backend'], '')
    assert.equal(mockStorage.getItem(VOICE_BACKEND_DEVICE_STORAGE_KEY), null)
    assert.equal(getPref('voice-note-color'), 'blue')
  })

  it('performs a one-time migration when localStorage is unset and server has a non-empty voice-backend', async () => {
    assert.equal(mockStorage.getItem(VOICE_BACKEND_DEVICE_STORAGE_KEY), null)
    serverPrefsResponse = { 'voice-backend': 'deepgram' }

    await loadPrefs('fleet:user-migrate')

    assert.equal(mockStorage.getItem(VOICE_BACKEND_DEVICE_STORAGE_KEY), 'deepgram')
    assert.equal(getPref('voice-backend'), 'deepgram')
    assert.equal(getAllPrefs()['voice-backend'], 'deepgram')
  })

  it('preserves local override (including "") over server voice-backend on subsequent loadPrefs() calls', async () => {
    // Device explicitly disables voice input locally:
    setPref('voice-backend', '')
    assert.equal(mockStorage.getItem(VOICE_BACKEND_DEVICE_STORAGE_KEY), '')
    assert.equal(getPref('voice-backend'), '')

    // Another device's server-stored value arrives during loadPrefs:
    serverPrefsResponse = { 'voice-backend': 'deepgram-sdk', 'voice-toggle-key': 'F18' }
    await loadPrefs('fleet:user-multi-device')

    assert.equal(getPref('voice-backend'), '', 'local "" must not be overwritten by server "deepgram-sdk"')
    assert.equal(getAllPrefs()['voice-backend'], '')
    assert.equal(mockStorage.getItem(VOICE_BACKEND_DEVICE_STORAGE_KEY), '')
    assert.equal(getPref('voice-toggle-key'), 'F18', 'server-backed prefs still hydrate normally')

    // Device switches locally to chrome:
    setPref('voice-backend', 'chrome')
    await loadPrefs('fleet:user-multi-device')
    assert.equal(getPref('voice-backend'), 'chrome', 'local "chrome" must win over server "deepgram-sdk"')
    assert.equal(mockStorage.getItem(VOICE_BACKEND_DEVICE_STORAGE_KEY), 'chrome')
  })

  it('never emits fleetDurable("prefs-set", ...) network writes when setPref("voice-backend", ...) is called', async () => {
    serverPrefsResponse = {}
    await loadPrefs('fleet:user-writer')
    durableCalls = []

    let notifications = 0
    const unsub = subscribePref(() => { notifications++ })
    try {
      setPref('voice-backend', 'deepgram')
      setPref('voice-backend', '')
      setPref('voice-backend', 'chrome')
      assert.equal(notifications, 3)
      assert.equal(
        durableCalls.filter(c => c.type === 'prefs-set' && c.body?.key === 'voice-backend').length,
        0,
        'setPref("voice-backend", ...) must not write to server fleet_prefs',
      )

      // Positive control: server-backed preferences still emit durable prefs-set writes.
      setPref('voice-toggle-key', 'F18')
      assert.equal(durableCalls.length, 1)
      assert.equal(durableCalls[0].type, 'prefs-set')
      assert.deepEqual(durableCalls[0].body, {
        user: 'fleet:user-writer',
        key: 'voice-toggle-key',
        value: 'F18',
      })
    } finally {
      unsub()
    }
  })
})
