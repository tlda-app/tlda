// Observe the session Node actually used. Keep the existing fetch dispatcher,
// proxy, TLS settings, redirect handling and per-operation retry policies.
import { channel } from 'node:diagnostics_channel'
import { constants } from 'node:http2'
import { setTimeout as delay } from 'node:timers/promises'

const created = channel('http2.client.stream.created')
const failed = channel('http2.client.stream.error')
const RETIRE_INTERVAL_MS = 30_000
const FORCE_DESTROY_DELAY_MS = 15_000

export function observeDaemonHttp2({ servers, log, now = () => performance.now(), forceDestroyMs = FORCE_DESTROY_DELAY_MS }) {
  const allowed = new Set(servers.map(server => new URL(server).origin))
  const nextRetirement = new Map()
  const streams = new WeakMap()
  const sessions = new WeakMap()
  const errors = new WeakMap()
  const activeTimers = new Set()
  let stopped = false

  function clearForceDestroyTimer(state) {
    if (!state.forceDestroyTimer) return
    clearTimeout(state.forceDestroyTimer)
    activeTimers.delete(state.forceDestroyTimer)
    state.forceDestroyTimer = null
  }

  function armForceDestroyTimer(state) {
    if (state.forceDestroyTimer || !state.active || stopped || forceDestroyMs <= 0) return
    const timer = setTimeout(() => {
      activeTimers.delete(timer)
      state.forceDestroyTimer = null
      if (!state.retiring || state.shared || stopped || state.session.closed || state.session.destroyed) return
      const peers = state.session.originSet
      const timestamp = now()
      if (peers?.length !== 1 || peers[0] !== state.origin || timestamp < (nextRetirement.get(state.origin) ?? 0)) {
        state.retiring = false
        return
      }
      nextRetirement.set(state.origin, timestamp + RETIRE_INTERVAL_MS)
      try {
        const err = new Error('Retiring wedged HTTP/2 session for ' + state.origin + ' after NGHTTP2_ENHANCE_YOUR_CALM')
        state.session.destroy(err)
        state.retired = true
        log.warn(`Destroying wedged HTTP/2 session for ${state.origin} after NGHTTP2_ENHANCE_YOUR_CALM (${state.active} active stream(s) still open after ${forceDestroyMs}ms)`)
      } catch (error) {
        state.retiring = false
        log.warn('Could not destroy wedged HTTP/2 session for ' + state.origin + ': ' + error.message)
      }
    }, forceDestroyMs)
    timer.unref?.()
    state.forceDestroyTimer = timer
    activeTimers.add(timer)
  }

  function retireWhenIdle(state) {
    if (!state.retiring || state.shared || state.active || stopped || state.session.closed || state.session.destroyed) return
    clearForceDestroyTimer(state)
    const peers = state.session.originSet
    const timestamp = now()
    if (peers?.length !== 1 || peers[0] !== state.origin || timestamp < (nextRetirement.get(state.origin) ?? 0)) {
      state.retiring = false
      return
    }
    nextRetirement.set(state.origin, timestamp + RETIRE_INTERVAL_MS)
    try {
      state.session.close(() => { state.retired = true })
      log.warn('Retiring idle HTTP/2 session for ' + state.origin + ' after NGHTTP2_ENHANCE_YOUR_CALM')
    } catch (error) {
      state.retiring = false
      log.warn('Could not retire HTTP/2 session for ' + state.origin + ': ' + error.message)
    }
  }

  function onCreated({ stream, headers }) {
    const session = stream.session
    const peers = session?.originSet
    if (peers?.length !== 1 || !allowed.has(peers[0])) return
    let state = sessions.get(session)
    if (!state) {
      state = { session, origin: peers[0], active: 0, retiring: false, retired: false, shared: false, forceDestroyTimer: null }
      sessions.set(session, state)
    }
    // A shared proxy can carry other authorities. Raw headers can also lack
    // an authority we can match. Leave either session to its dispatcher.
    const authority = headers?.[':authority']
    const namedOrigin = headers?.[':scheme'] === 'https' && typeof authority === 'string'
      ? 'https://' + authority.toLowerCase().replace(/:443$/, '') : null
    if (namedOrigin !== state.origin) {
      state.shared = true
      clearForceDestroyTimer(state)
      return
    }
    streams.set(stream, state)
    state.active++
    stream.once('close', () => {
      state.active--
      retireWhenIdle(state)
    })
  }

  function onFailed({ stream, error }) {
    const state = streams.get(stream)
    if (!state || state.shared || error?.code !== 'ERR_HTTP2_STREAM_ERROR' || stream.rstCode !== constants.NGHTTP2_ENHANCE_YOUR_CALM) return
    errors.set(error, state)
    if (!state.retiring) {
      if (now() < (nextRetirement.get(state.origin) ?? 0)) return
      state.retiring = true
    }
    retireWhenIdle(state)
    if (state.retiring && state.active > 0 && !state.session.closed && !state.session.destroyed) {
      armForceDestroyTimer(state)
    }
  }

  function resetState(error) {
    // Node fetch and Response body readers can wrap the native stream error.
    return errors.get(error) ?? errors.get(error?.cause) ?? errors.get(error?.cause?.cause)
  }

  created.subscribe(onCreated)
  failed.subscribe(onFailed)
  return {
    async waitForMetadataRetry(error, signal) {
      const state = resetState(error)
      if (!state?.retiring || state.shared || stopped) return false
      // Do not wait past the original request deadline or retry onto a
      // session that a sibling upload is still using.
      await delay(1000, undefined, { signal })
      return state.retired && !stopped && !signal.aborted
    },
    close() {
      stopped = true
      for (const timer of activeTimers) clearTimeout(timer)
      activeTimers.clear()
      created.unsubscribe(onCreated)
      failed.unsubscribe(onFailed)
    },
  }
}

export function createDaemonApi({ server, token, fetchImpl = fetch }) {
  return async function daemonApi(method, route, body = null, { signal = null, requireJson = false } = {}) {
    const response = await fetchImpl(`${server}${route}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      ...(signal ? { signal } : {}),
    })
    const payload = await response.json().catch(error => {
      if (requireJson && response.ok) throw error
      return {}
    })
    if (!response.ok) {
      const error = new Error(payload.error || `${method} ${route} failed (${response.status})`)
      error.status = response.status
      throw error
    }
    return payload
  }
}
