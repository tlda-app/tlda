import { createRotatingAppender } from '../../shared/rotating-log.mjs'

const MAX_ACKNOWLEDGED_BATCHES = 10_000

/**
 * `evidenceStore` (createClientEvidenceStore) and `resolveAudience` are optional.
 * With them, every live-perf entry is ALSO appended to its audience's pool, so a
 * person's samples are retained under the human budget independently of
 * client.log's rotation. The pool write happens first; client.log second; the
 * delivery is acknowledged only after both. A failed pool write answers 507 (disk
 * floor) or 500 before client.log is touched, so the client's retry of the same
 * delivery cannot duplicate lines in client.log.
 * `resolveAudience({ entry, req })` -> 'human' | 'agent' | null; null goes to
 * `unknownAudience` ('human' by default, preserving records sent before identity loads).
 */
export function createClientLogHandler({ clientLogFile, recordLivePerfEntry = () => {}, recordKatexError = () => {}, recordRuntimeError = () => {}, append = null, evidenceStore = null, resolveAudience = null, unknownAudience = 'human', log = console }) {
  let unresolved = 0
  const acknowledgedBatches = new Set()
  // Nothing rotated this file and it reached 955 MB on his disk. Rotation, not
  // truncation: this log is the instrument several of 2026-08-18's findings were
  // measured from, so the generations have to survive the file getting big.
  const appendLines = append || createRotatingAppender(clientLogFile, {
    onRotate: (file, size) => console.log(`[client-log] rotated at ${size} bytes: ${file} -> ${file}.1`),
  })

  return async function clientLogHandler(req, res) {
    const body = req.body
    const deliveryId = typeof body?.deliveryId === 'string' ? body.deliveryId : null
    const entries = deliveryId && Array.isArray(body.entries)
      ? body.entries
      : Array.isArray(body) ? body : [body]

    if (deliveryId && acknowledgedBatches.has(deliveryId)) {
      return res.json({ ok: true, n: 0, duplicate: true })
    }

    const lines = []
    const live = new Map() // `${audience} ${loadedSha|''}` -> lines
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue
      const obj = {
        ts: entry.ts || new Date().toISOString(),
        level: entry.level || 'info',
        ns: entry.ns || 'unknown',
        msg: entry.msg ?? '',
        ...(entry.data !== undefined ? { data: entry.data } : {}),
        ...(entry.session ? { session: entry.session } : {}),
      }
      if (obj.ns === 'live-perf' || obj.ns === 'socket-transition' || obj.ns === 'voice-utterance') {
        if (obj.ns === 'live-perf') recordLivePerfEntry(obj)
        if (evidenceStore) {
          let audience = null
          try {
            audience = resolveAudience ? await resolveAudience({ entry: obj, req }) : null
          } catch (error) {
            log.log?.(`[client-log] audience resolver failed: ${error.message}`)
          }
          if (audience !== 'human' && audience !== 'agent') { unresolved += 1; audience = unknownAudience }
          const sha = obj.data?.appShell?.loadedSha || obj.data?.loadedSha || ''
          const key = `${audience} ${sha}`
          if (!live.has(key)) live.set(key, [])
          live.get(key).push(JSON.stringify(obj))
        }
      }
      if (obj.ns === 'katex-error') recordKatexError(obj)
      if (obj.ns === 'doc-fault' || obj.ns === 'doc-capability') recordRuntimeError(obj)
      lines.push(JSON.stringify(obj))
    }

    // The text log is never held hostage to evidence retention. A live-perf
    // segment the evidence store refuses (a disk floor, a write error) is
    // reported in the answer and in this process's log, and the batch's lines
    // still go to client.log and are acknowledged: on 2026-12-02 a full volume
    // turned every /api/log batch carrying a perf sample into a 507, and the
    // client logs about voice and the S11 keyboard were lost with them.
    const retention = []
    if (evidenceStore) {
      const at = new Date()
      for (const [key, group] of live) {
        const [audience, loadedSha] = key.split(' ')
        try {
          await evidenceStore.appendLive({ audience, at, loadedSha: loadedSha || null, text: group.join('\n') + '\n' })
        } catch (error) {
          log.log?.(`[client-log] ${audience} live-perf retention refused ${group.length} entries; the text log keeps them: ${error.message}`)
          retention.push({ audience, entries: group.length, code: error?.code || null, error: error.message })
        }
      }
    }

    try {
      if (lines.length) await appendLines(lines.join('\n') + '\n')
      if (deliveryId) {
        acknowledgedBatches.add(deliveryId)
        if (acknowledgedBatches.size > MAX_ACKNOWLEDGED_BATCHES) {
          acknowledgedBatches.delete(acknowledgedBatches.values().next().value)
        }
      }
      res.json({ ok: true, n: lines.length, ...(evidenceStore ? { unresolved } : {}), ...(retention.length ? { liveRetentionRefused: retention } : {}) })
    } catch (error) {
      console.log(`[client-log] append failed: ${error.message}`)
      res.status(500).json({ ok: false, error: 'client log append failed' })
    }
  }
}
