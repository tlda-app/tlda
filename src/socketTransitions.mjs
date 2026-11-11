// Socket transitions, as observed by this tab.
//
// The fleet socket, the canvas sync socket and the voice bridge each reconnect
// on their own. What they did NOT leave behind was one comparable record per
// transition: which tab and build, which socket, how it closed, and how long the
// tab actually went without it. The lag account of 2026-11-11 had to derive
// close times from `lastWsCloseAgoMs` in 10-second samples, which keeps only the
// latest close and loses everything inside an upload gap.
//
// This module only observes. Each socket's owner calls `opened()` and `closed()`
// at the points where it already handles those events; nothing here opens,
// closes, retries or delays a socket, and there is no global WebSocket patch.
//
// One record per transition goes to the client log under ns `socket-transition`:
//   kind          'fleet' | 'canvas' | 'voice-bridge'
//   transition    'open' | 'close'
//   at            ISO time of the transition in this tab
//   tabId         perfTabId
//   sessionId, viewer, automated, loadedSha   from the injected context, or null
//   seq           per-socket transition counter in this tab
//   closes:  code, reason (<=120 chars), wasClean, codeAvailable, intentional,
//            cause, openForMs (since the open it ends), closesInOutage
//   opens:   closeToNextOpenMs  measured from the FIRST close of the outage it
//            ends (repeated failed attempts do not restart the clock),
//            closesInOutage, afterIntentional (the outage began with a close
//            the owner asked for), firstOpen
//
// Context is injected, not imported: the live-perf viewer reads fleet identity,
// and fleet-data imports this module, so importing it here would make a cycle.

import { log } from './logger.ts'
import { perfTabId } from './perfTabId.ts'

let readContext = () => null

/** Install the reader of {sessionId, viewer, automated, loadedSha}. Safe to call any time. */
export function setSocketTransitionContext(fn) {
  readContext = typeof fn === 'function' ? fn : () => null
}

function contextFields() {
  let ctx = null
  try { ctx = readContext() } catch { ctx = null }
  return {
    sessionId: ctx?.sessionId ?? null,
    viewer: ctx?.viewer ?? null,
    automated: typeof ctx?.automated === 'boolean' ? ctx.automated : null,
    loadedSha: ctx?.loadedSha ?? null,
  }
}

const defaultEmit = record => log.metric('socket-transition', `${record.kind} ${record.transition}`, record)

/**
 * @param {'fleet'|'canvas'|'voice-bridge'} kind
 * @param {object} [options]
 * @param {(record: object) => void} [options.emit]
 * @param {() => number} [options.now]
 * @param {object} [options.fields]  constant extra keys for every record (e.g. canvas room)
 */
export function createSocketTransitionTracker(kind, { emit = defaultEmit, now = () => Date.now(), fields = {} } = {}) {
  let seq = 0
  let openAt = null          // time of the open the socket is currently in
  let outageAt = null        // time of the first close since the last open
  let closesInOutage = 0
  let outageIntentional = false
  let everOpened = false

  const base = transition => ({
    kind, transition, at: new Date(now()).toISOString(), tabId: perfTabId, ...contextFields(), ...fields, seq: ++seq,
  })
  const send = record => {
    try { emit(record) } catch { /* observation must never break the socket owner */ }
    return record
  }

  return {
    opened(detail = {}) {
      const t = now()
      const record = {
        ...base('open'),
        closeToNextOpenMs: outageAt === null ? null : t - outageAt,
        closesInOutage,
        afterIntentional: outageAt === null ? null : outageIntentional,
        firstOpen: !everOpened,
        ...detail,
      }
      everOpened = true
      openAt = t
      outageAt = null
      closesInOutage = 0
      outageIntentional = false
      return send(record)
    },
    closed({ code = null, reason = null, wasClean = null, intentional = false, cause = null, codeAvailable = true, ...detail } = {}) {
      const t = now()
      if (outageAt === null) { outageAt = t; outageIntentional = !!intentional }
      closesInOutage += 1
      const record = {
        ...base('close'),
        code: typeof code === 'number' ? code : null,
        reason: typeof reason === 'string' && reason ? reason.slice(0, 120) : null,
        wasClean: typeof wasClean === 'boolean' ? wasClean : null,
        codeAvailable: !!codeAvailable,
        intentional: !!intentional,
        cause,
        openForMs: openAt === null ? null : t - openAt,
        closesInOutage,
        ...detail,
      }
      openAt = null
      return send(record)
    },
    /** Snapshot for diagnostics: is the socket in an outage, and since when. */
    state() {
      return { kind, seq, open: openAt !== null, outageSince: outageAt === null ? null : new Date(outageAt).toISOString(), closesInOutage }
    },
  }
}
