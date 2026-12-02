#!/usr/bin/env node
// Niced child of the fleet daemon. Owns JSONL tail IO, parsing, and extraction
// so the daemon's main loop stays available for WS heartbeats, RPC, and
// presence. The parent remains the single owner of daemon state, delivery, and
// cursor persistence.
import os from 'os'
import path from 'path'
import fs from 'fs'
import { createHash } from 'crypto'
import { PassThrough } from 'stream'
import { pathToFileURL } from 'url'
import chokidar from 'chokidar'
import Database from 'better-sqlite3'
import { parser as jsonlParser } from 'stream-json/jsonl/parser.js'
import { SEARCH_INDEX_RECORD_BYTES } from '../shared/search-index-record.mjs'
import { extractCodexStatusFacts, parseCodexRecord } from '../agent-runtime/codex-activity.mjs'
import { createClaudeStatusState, extractClaudeStatusFacts } from '../agent-runtime/claude-status.mjs'
import { createTranscriptStatusState, applyTranscriptStatusFacts } from '../agent-runtime/transcript-status.mjs'
import { createMuseStatusState, extractMuseStatusFacts } from '../agent-runtime/muse-status.mjs'
import { createMuseRecordParser, museLoginMarkerFromRecord, parseMuseRecord } from '../agent-runtime/muse-activity.mjs'
import {
  extractIdentityFromRecord,
} from '../agent-runtime/daemon-jsonl-hot-path.mjs'
import {
  defaultActivityExtractor,
  parseSessionRecord,
} from '../agent-runtime/jsonl-event-extract.mjs'
import { nativeSubagentEvents } from '../agent-runtime/native-subagent-events.mjs'
import {
  createNativeTaskState,
  extractNativeTaskEvents,
} from '../agent-runtime/native-task-events.mjs'
import {
  terminalChatFromShapes,
} from '../agent-runtime/terminal-chat-authorship.mjs'

const MAX_CONTEXT = 200_000
const watchers = new Map()
const pendingJobAcks = new Map()
const activeJobs = new Map()

export function rawNotificationMatchesTail(filename, event, eventPath, details) {
  if ((event !== 'change' && event !== 'rename') ||
      typeof details?.watchedPath !== 'string' || !path.isAbsolute(details.watchedPath)) return false
  const target = path.resolve(filename)
  const parent = path.dirname(target)
  const watched = path.normalize(details.watchedPath)
  if (watched !== details.watchedPath) return false
  if (watched !== target && watched !== parent) return false
  // A native filename may be absent even for a valid file notification.
  // The exact watched file identifies the target; a directory alone cannot.
  if (eventPath == null) return watched === target
  if (typeof eventPath !== 'string' || !eventPath.length) return false
  // Installed Chokidar reports a file or its immediate directory as watchedPath
  // and a basename (or absolute file path) when eventPath is present. Never
  // read for a sibling or an ambiguous relative path.
  if (path.isAbsolute(eventPath)) return eventPath === target
  return eventPath === path.basename(target)
}

export class WatchReadTailFile extends PassThrough {
  constructor(filename, {
    startPos = null,
    watch = chokidar.watch,
    readStream = fs.createReadStream,
    stat = fs.promises.stat,
    ...superOpts
  } = {}) {
    super(superOpts)
    if (typeof filename !== 'string' || !filename.length) {
      const err = new TypeError('filename must be a non-empty string')
      err.code = 'EFILENAME'
      throw err
    }
    if (startPos !== null && startPos !== undefined) {
      if (!Number.isInteger(startPos) || startPos < 0) {
        const err = new RangeError('startPos must be an integer >= 0')
        err.code = 'ESTARTPOS'
        throw err
      }
    }
    this.filename = filename
    this.offset = startPos >= 0 ? startPos : null
    this.watch = watch
    this.readStream = readStream
    this.stat = stat
    this.watcher = null
    this.currentStream = null
    this.quitting = false
    this.reading = false
    this.pendingRead = false
    this._quitResolve = null
    this._quitPromise = new Promise(resolve => { this._quitResolve = resolve })
  }

  // A tail that has been quit (or whose stream ended/died) must never be
  // written to again. Every await in the read loop is a point where quit()
  // can land first, so the loop re-checks this after each one.
  isWritable() {
    return !this.quitting && !this.writableEnded && !this.destroyed
  }

  async start() {
    this.watcher = this.watch(this.filename, {
      ignoreInitial: true,
      persistent: true,
      awaitWriteFinish: false,
      usePolling: false,
      alwaysStat: false,
    })
      .on('add', () => this.requestRead())
      // Normalized change drops events within Chokidar's throttle window and
      // never emits a trailing change. A final append can remain unread until
      // another append. Keep the same watcher and serialize exact-target
      // native notifications through the existing pendingRead loop.
      .on('raw', (event, eventPath, details) => {
        if (rawNotificationMatchesTail(this.filename, event, eventPath, details)) this.requestRead()
      })
      .on('error', e => this.emit('tail_error', e))
    await this.readAvailable()
  }

  requestRead() {
    if (this.quitting) return
    if (this.reading) {
      this.pendingRead = true
      return
    }
    this.readAvailable().catch(e => {
      if (!this.quitting) this.emit('tail_error', e)
    })
  }

  async readAvailable() {
    if (this.reading) {
      this.pendingRead = true
      return
    }
    this.reading = true
    try {
      do {
        this.pendingRead = false
        await this.readOnce()
      } while (this.pendingRead && !this.quitting)
    } finally {
      this.reading = false
    }
  }

  async readOnce() {
    let stats
    try {
      stats = await this.stat(this.filename)
    } catch (e) {
      if (e?.code === 'ENOENT') return
      throw e
    }
    // quit() may have run (and ended the stream) while stat was in flight.
    if (!this.isWritable()) return

    if (this.offset === null) this.offset = stats.size
    if (stats.size <= this.offset) {
      this.emitFlush()
      return
    }

    await this.streamRange(this.offset, stats.size)
    this.emitFlush()
  }

  async streamRange(start, end) {
    const stream = this.readStream(this.filename, { start, end: end - 1 })
    this.currentStream = stream
    try {
      const iterator = stream.iterator ? stream.iterator({ destroyOnReturn: false }) : stream
      for await (const chunk of iterator) {
        if (!this.isWritable()) {
          stream.destroy()
          break
        }
        this.offset += chunk.length
        if (!this.write(chunk)) {
          // Backpressure wait, but quit() wakes it: otherwise a tail quit
          // while blocked here would hold `reading` forever and never settle.
          await Promise.race([
            new Promise(resolve => this.once('drain', resolve)),
            this._quitPromise,
          ])
          if (!this.isWritable()) {
            stream.destroy()
            break
          }
        }
      }
    } finally {
      if (this.currentStream === stream) this.currentStream = null
    }
  }

  emitFlush() {
    // A quit tail's flush would be dropped downstream (the watcher is already
    // stopped); skip it rather than waking a dead pipeline.
    if (this.quitting) return
    setImmediate(this.emit.bind(this), 'flush', { lastReadPosition: this.offset || 0 })
  }

  async quit() {
    this.quitting = true
    this._quitResolve?.()
    if (this.watcher) {
      try { await this.watcher.close() } catch (e) { this.emit('tail_error', e) }
    }
    if (this.currentStream) this.currentStream.destroy()
    this.end()
  }
}

export function createSafeIpcSender(processLike = process, {
  onClosed = () => {},
} = {}) {
  let ipcOpen = !!processLike.send
  let warnedClosed = false
  function markClosed(e) {
    ipcOpen = false
    if (!warnedClosed) {
      warnedClosed = true
      onClosed(e)
    }
  }
  return function safeSend(msg) {
    if (!ipcOpen || !processLike.connected || !processLike.send) {
      const e = new Error('IPC channel closed')
      e.code = 'ERR_IPC_CHANNEL_CLOSED'
      markClosed(e)
      return false
    }
    try {
      processLike.send(msg)
      return true
    } catch (e) {
      if (e?.code === 'EPIPE' || e?.code === 'ERR_IPC_CHANNEL_CLOSED') {
        markClosed(e)
        return false
      }
      throw e
    }
  }
}

const send = createSafeIpcSender(process, {
  onClosed: (e) => {
    // A closed IPC channel leaves this child tailing files with no way to
    // deliver activity or terminal-chat records. Exit so the parent can
    // recreate the child and resync every live watcher.
    try { process.stderr.write(`[fleet-jsonl-ingester] parent IPC closed: ${e.code}; exiting for resync\n`) } catch {
      // Best-effort diagnostic after parent IPC closure; do not crash while exiting.
    }
    process.exit(1)
  },
})

function parseRecordForHarness(harnessKind, record) {
  if (harnessKind === 'claude') return parseSessionRecord(record)
  if (harnessKind === 'codex') return parseCodexRecord(record)
  if (harnessKind === 'muse') return parseMuseRecord(record)
  return null
}

export function terminalChatFromRecord(record, ev = null) {
  return terminalChatFromShapes(record, ev)
}

export function searchEntriesFromRecord(agentId, sessionId, parsed) {
  return searchEntriesFromEvent(agentId, sessionId, parsed)
}

function searchTextFromEvent(event) {
  const blocks = Array.isArray(event?.blocks) ? event.blocks : []
  return blocks
    .filter(block => block?.type === 'text' || block?.type === 'tool_result')
    .map(block => block.text || '')
    .filter(Boolean)
    .join('\n')
}

const MAX_SEARCH_ENTRY_CHARS = 16_000

export function searchEntriesFromEvent(agentId, sessionId, event) {
  if (event?.type !== 'user' && event?.type !== 'assistant') return []
  const ts = event.timestamp || event.message?.timestamp || event.snapshot?.timestamp || null
  if (!ts) return []
  let text = searchTextFromEvent(event)
  if (!text) {
    const content = event.message?.content
    if (typeof content === 'string') text = content
    else if (Array.isArray(content)) text = content.filter(c => c?.type === 'text').map(c => c.text).join('\n')
  }
  if (!text || text.length < 3) return []
  if (text.length > MAX_SEARCH_ENTRY_CHARS) text = text.slice(0, MAX_SEARCH_ENTRY_CHARS)
  return [{ agent_id: agentId, session_id: sessionId, role: event.type, timestamp: ts, text }]
}

export function searchEntriesFromHarnessRecord(agentId, sessionId, harnessKind, record) {
  const event = parseRecordForHarness(harnessKind, record)
  if (event) return searchEntriesFromEvent(agentId, sessionId, event)
  if (record?.type !== 'user' && record?.type !== 'assistant') return []
  const ts = record.timestamp || record.message?.timestamp || record.snapshot?.timestamp || null
  if (!ts) return []
  const content = record.message?.content
  let text = ''
  if (typeof content === 'string') text = content
  else if (Array.isArray(content)) text = content.filter(c => c?.type === 'text').map(c => c.text).join('\n')
  if (!text || text.length < 3) return []
  if (text.length > MAX_SEARCH_ENTRY_CHARS) text = text.slice(0, MAX_SEARCH_ENTRY_CHARS)
  return [{ agent_id: agentId, session_id: sessionId, role: record.type, timestamp: ts, text }]
}

export function museHistoryOperationStamper({ harnessKind, jsonlPath, recordKey }) {
  if (harnessKind !== 'muse' || !jsonlPath || recordKey == null || recordKey === '') return undefined
  // The live tail and the history backfill must stamp the same record with the
  // same identity, or the server cannot tell a backfill copy from its live
  // twin. Both derive the session from the file path (never the parent's
  // session id, which an agent row may override) and the record key from the
  // durable record, in this one function, so the two paths cannot drift.
  const sessionId = path.basename(path.dirname(jsonlPath))
  return { operationIdFor: index => `muse-history:${sessionId}:${recordKey}:${index}` }
}

export function extractRecordOutputs({ agentId, sessionId, harnessKind, terminalChat, backfillSearch, jsonlPath, claudeStatusState, museStatusState, transcriptStatusState }, record) {
  const outputs = []
  const museMarker = harnessKind === 'muse' ? museLoginMarkerFromRecord(record) : null
  const identity = museMarker ? { marker: museMarker } : extractIdentityFromRecord(record)
  if (identity) outputs.push({ type: 'identity', identity })
  // Codex turn/tool edges for the daemon's status machine. Facts only — the
  // parent maps them to evidence envelopes (and skips them on catchup replay).
  const statusFacts = harnessKind === 'codex' ? extractCodexStatusFacts(record)
    : harnessKind === 'claude' && claudeStatusState ? extractClaudeStatusFacts(record, claudeStatusState, sessionId)
      : harnessKind === 'muse' && museStatusState ? extractMuseStatusFacts(record, museStatusState) : null
  if (transcriptStatusState) applyTranscriptStatusFacts(transcriptStatusState, statusFacts)
  const ev = parseRecordForHarness(harnessKind, record)
  if (ev) {
    const activity = defaultActivityExtractor.extractActivityEvents([ev], {
      ...museHistoryOperationStamper({ harnessKind, jsonlPath, recordKey: record?.id || record?.sequence }),
      correlationScope: sessionId || jsonlPath || agentId,
    })
    if (activity.length > 0) outputs.push({ type: 'activity', events: activity })
    if (ev.usage) {
      const used = ev.usage.input
      const pct = Math.max(0, Math.round((1 - used / (ev.usage.contextWindow || MAX_CONTEXT)) * 100))
      outputs.push({ type: 'context', contextPercent: pct, inputTokens: used })
    }
    outputs.push({ type: 'qualification', event: ev })
  }
  // The final outcome follows activity from the SAME record, so rendered text
  // cannot overwrite a harness-declared completion with a generic heartbeat.
  if (statusFacts) outputs.push({ type: `${harnessKind}Status`, facts: statusFacts })

  if (terminalChat) {
    const chat = terminalChatFromRecord(record, ev)
    if (chat) outputs.push({ type: 'terminalChat', ...chat })
  }
  if (backfillSearch) {
    const entries = searchEntriesFromHarnessRecord(agentId, sessionId, harnessKind, record)
    if (entries.length > 0) outputs.push({ type: 'searchIndex', entries })
  }
  return outputs
}

export function extractRecordOutputsWithState(opts, record, nativeTaskState) {
  const outputs = extractRecordOutputs(opts, record)
  const nativeTasks = extractNativeTaskEvents({
    harnessKind: opts.harnessKind,
    record,
    state: nativeTaskState,
  })
  if (nativeTasks.length > 0) outputs.push({ type: 'nativeTask', events: nativeTasks })
  for (const event of nativeSubagentEvents(opts.harnessKind, record, nativeTaskState, opts.nativeSubagent)) {
    outputs.push({ type: 'nativeSubagent', event })
  }
  return outputs
}

async function sendJobBatch(job, payload) {
  const seq = ++job.nextSeq
  return new Promise((resolve, reject) => {
    pendingJobAcks.set(`${job.jobId}:${seq}`, { resolve, reject })
    send({ type: 'job-batch', jobId: job.jobId, seq, ...payload })
  })
}

function ackJobBatch(msg) {
  const key = `${msg.jobId}:${msg.seq}`
  const waiter = pendingJobAcks.get(key)
  if (!waiter) return
  pendingJobAcks.delete(key)
  if (msg.ok) waiter.resolve()
  else waiter.reject(new Error(msg.error || 'parent rejected job batch'))
}

// The lines of a utf8 JSONL stream, split at '\n' alone. readline also breaks
// at U+2028 and U+2029, which JSON allows unescaped inside a string, so it cut
// such a record in two: priming refused the whole transcript (a Codex agent
// quoting a textbook could never be confirmed idle, measured 2026-11-10, 1,447
// failed tail starts), and the backfill and Muse walks dropped the record.
export async function *jsonlTextLines(input) {
  let pending = []
  for await (const chunk of input) {
    let start = 0
    let end
    while ((end = chunk.indexOf('\n', start)) !== -1) {
      pending.push(chunk.slice(start, end))
      const line = pending.join('')
      pending = []
      yield line.endsWith('\r') ? line.slice(0, -1) : line
      start = end + 1
    }
    if (start < chunk.length) pending.push(chunk.slice(start))
  }
  if (pending.length) yield pending.join('')
}

async function readJsonlLines(filePath, onRecord) {
  const input = fs.createReadStream(filePath, { encoding: 'utf8' })
  let count = 0
  for await (const line of jsonlTextLines(input)) {
    if (!line.trim()) continue
    let parsed
    try { parsed = JSON.parse(line) } catch (e) {
      if (!(e instanceof SyntaxError)) throw e
      continue
    }
    await onRecord(parsed, line)
    if (++count % 250 === 0) await yieldToEventLoop()
  }
}

const MUSE_AGENT_LAUNCH_PROMPT = /^(?:💻 )?Call (?:the exact registered tool )?mcp__tlda__login\b/i

function museSessionFiles(sessionsRoot) {
  const files = []
  const stack = [sessionsRoot]
  while (stack.length) {
    const current = stack.pop()
    let entries
    try { entries = fs.readdirSync(current, { withFileTypes: true }) } catch (e) {
      if (e?.code === 'ENOENT') continue
      throw e
    }
    for (const entry of entries) {
      const child = path.join(current, entry.name)
      if (entry.isDirectory()) stack.push(child)
      else if (entry.isFile() && entry.name === 'session.jsonl') files.push(child)
    }
  }
  return files.sort()
}

function museIndexRows(sessionIndexPath) {
  if (!sessionIndexPath || !fs.existsSync(sessionIndexPath)) return []
  const db = new Database(sessionIndexPath, { readonly: true, fileMustExist: true })
  try {
    return db.prepare('SELECT session_id, prompt_count, first_user_prompt FROM sessions').all()
  } finally {
    db.close()
  }
}

export function classifyUnattributedMuseSession({ promptCount = 0, firstPrompt = '' } = {}) {
  if (!promptCount) return 'noPrompt'
  if (MUSE_AGENT_LAUNCH_PROMPT.test(firstPrompt || '')) return 'agentLaunchWithoutIdentity'
  return 'probe'
}

// Records parsed between event-loop yields during the muse history walk.
// The walk covers gigabytes of session JSONL; without yields it wedges this
// child for ~10 minutes per daemon boot — no tail progresses, the parent
// lag-retires every frozen tail in a loop, and the queued stops race resumed
// reads at unwedge, which is where 'write after end' bursts come from.
export const MUSE_HISTORY_YIELD_EVERY_RECORDS = 500
const yieldToEventLoop = () => new Promise(resolve => setImmediate(resolve))

// One line at a time, never the whole file: this walk used to readFileSync and
// split every session log, so a 303MB log sat in memory twice (string plus
// split array) to yield kilobyte summaries, and RSS grew ~440MB/min across a
// full walk. Both passes below hold one line plus one event chunk.
// `end`, when given, is the number of bytes to read: the history walk reads a
// file only up to the size it recorded, so its record count matches the
// bytes it will check on the next walk.
export async function *readMuseJsonlRecords(filePath, { end = null } = {}) {
  if (end === 0) return
  const input = fs.createReadStream(filePath, { encoding: 'utf8', ...(end != null ? { end: end - 1 } : {}) })
  // Iterating the stream itself rejects on an open or read failure, so the job
  // fails visibly, as it did when this was a readFileSync.
  try {
    for await (const line of jsonlTextLines(input)) {
      if (!line.trim()) continue
      let record
      try { record = JSON.parse(line) } catch { continue }
      yield record
    }
  } finally {
    input.destroy()
  }
}

async function collectMuseSessionAttribution(jsonlPath, { end = null } = {}) {
  let marker = null
  let observedPromptCount = 0
  let observedFirstPrompt = ''
  let records = 0
  for await (const record of readMuseJsonlRecords(jsonlPath, { end })) {
    marker ||= museLoginMarkerFromRecord(record)
    // Attribution decided: prompt counts only classify the unattributed, so
    // this pass has nothing left to learn. The event pass re-reads the file,
    // so a read failure still surfaces there.
    if (marker?.fleet_id) break
    if (record?.payload_type === 'runtime.user_intent.accepted') {
      const prompt = (record.payload?.refill_blocks || [])
        .filter(block => block?.kind === 'text')
        .map(block => block.text || '')
        .join('')
      if (prompt) {
        observedPromptCount += 1
        observedFirstPrompt ||= prompt
      }
    }
    records += 1
    if (records % MUSE_HISTORY_YIELD_EVERY_RECORDS === 0) await yieldToEventLoop()
  }
  return { marker, observedPromptCount, observedFirstPrompt }
}

// Events per history-walk batch item. One item per session held every
// extracted event — with full edit contents — for the whole file; chunked
// items keep the walk's live set to one line plus one chunk.
export const MUSE_HISTORY_EVENT_CHUNK = 100

// `emitAfter` records are parsed but not emitted: they went out on an earlier
// walk. They are still parsed so the parser holds the same state, and the
// records after them keep the same ordinals. `read.records` ends as the number
// of records in the bytes read.
export async function *streamMuseSessionEvents(jsonlPath, { emitAfter = 0, read = {}, end = null } = {}) {
  const parse = createMuseRecordParser()
  let recordOrdinal = 0
  let chunk = []
  for await (const record of readMuseJsonlRecords(jsonlPath, { end })) {
    recordOrdinal += 1
    read.records = recordOrdinal
    const parsed = parse(record)
    if (parsed && recordOrdinal > emitAfter) {
      const extracted = defaultActivityExtractor.extractActivityEvents([parsed],
        museHistoryOperationStamper({
          harnessKind: 'muse',
          jsonlPath,
          recordKey: record.id || record.sequence || recordOrdinal,
        }))
      chunk.push(...extracted)
      if (chunk.length >= MUSE_HISTORY_EVENT_CHUNK) {
        yield chunk
        chunk = []
      }
    }
    if (recordOrdinal % MUSE_HISTORY_YIELD_EVERY_RECORDS === 0) await yieldToEventLoop()
  }
  if (chunk.length > 0) yield chunk
}

// A Muse session.jsonl is an append-only log: records are added at the end
// and never rewritten. The resume below relies on that, and checks it where it
// is cheap: the first and the last MUSE_HISTORY_ANCHOR_BYTES of the bytes
// already read must be unchanged, or the file is walked again from the start.
// A rewrite strictly between those two anchors is not detected.
export const MUSE_HISTORY_ANCHOR_BYTES = 4096

function museFileRangeHash(jsonlPath, start, length) {
  const fd = fs.openSync(jsonlPath, 'r')
  try {
    const buffer = Buffer.alloc(length)
    const n = fs.readSync(fd, buffer, 0, length, start)
    return createHash('sha256').update(buffer.subarray(0, n)).digest('hex')
  } finally {
    fs.closeSync(fd)
  }
}

// How much of a file an earlier walk already emitted. `previous` is what that
// walk recorded when it finished the file: unchanged means nothing to do;
// grown, with the same inode and both anchors of the bytes it read unchanged,
// means only the records after `emittedThrough`; anything else (replaced,
// shrunk, rewritten) is walked again from the start.
export function museHistoryResumePoint(jsonlPath, previous, stat) {
  const fromStart = { unchanged: false, emittedThrough: 0 }
  if (!previous || previous.ino !== stat.ino) return fromStart
  if (previous.size === stat.size && previous.mtimeMs === stat.mtimeMs) return { unchanged: true }
  if (!(stat.size > previous.size) || !previous.head || !previous.tail) return fromStart
  if (museFileRangeHash(jsonlPath, 0, previous.headLength) !== previous.head) return fromStart
  if (museFileRangeHash(jsonlPath, previous.tailStart, previous.size - previous.tailStart) !== previous.tail) return fromStart
  return { unchanged: false, emittedThrough: previous.emittedThrough || 0 }
}

// What the next walk compares against. `stat` is taken before the file is
// read, and the walk reads only `stat.size` bytes, so `emittedThrough` counts
// the records in exactly the bytes the anchors cover; anything written during
// the walk is read by the next one.
function museFileProgress(jsonlPath, stat, emittedThrough) {
  const headLength = Math.min(stat.size, MUSE_HISTORY_ANCHOR_BYTES)
  const tailStart = Math.max(0, stat.size - MUSE_HISTORY_ANCHOR_BYTES)
  return {
    ino: stat.ino,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    headLength,
    head: museFileRangeHash(jsonlPath, 0, headLength),
    tailStart,
    tail: museFileRangeHash(jsonlPath, tailStart, stat.size - tailStart),
    emittedThrough,
  }
}

// With `progress` (path -> what an earlier walk recorded), files that have not
// changed are skipped and files that grew emit only their new records; each
// file the walk finishes is reported as a `file-done` item for the caller to
// record once its batches are delivered.
export async function *walkMuseHistoricalSessions({ sessionsRoot, sessionIndexPath, indexRows = null, progress = null } = {}) {
  const files = museSessionFiles(sessionsRoot)
  const indexed = new Map((indexRows || museIndexRows(sessionIndexPath)).map(row => [row.session_id, row]))
  yield { type: 'walked', count: files.length }
  for (const jsonlPath of files) {
    if (jsonlPath.includes(`${path.sep}subagent${path.sep}`)) {
      yield { type: 'skipped', reason: 'subagent' }
      continue
    }
    const stat = progress ? fs.statSync(jsonlPath) : null
    const resume = progress ? museHistoryResumePoint(jsonlPath, progress[jsonlPath], stat) : { emittedThrough: 0 }
    if (resume.unchanged) {
      yield { type: 'unchanged' }
      continue
    }
    const sessionId = path.basename(path.dirname(jsonlPath))
    // Attribution first: most sessions are unattributed probes, and they cost
    // one cheap scan instead of a full parse-and-extract that would be thrown
    // away. Only attributed sessions pay for the event pass.
    const end = stat ? stat.size : null
    const found = await collectMuseSessionAttribution(jsonlPath, { end })
    if (found.marker?.fleet_id) {
      // An attributed session with no activity still yields one empty batch:
      // ingested counts sessions, and the old per-file item existed even when
      // its events array was empty.
      let yielded = false
      const read = { records: 0 }
      for await (const events of streamMuseSessionEvents(jsonlPath, { emitAfter: resume.emittedThrough, read, end })) {
        yielded = true
        yield { type: 'batch', agentId: found.marker.fleet_id, sessionId, jsonlPath, events }
      }
      if (!yielded) yield { type: 'batch', agentId: found.marker.fleet_id, sessionId, jsonlPath, events: [] }
      if (progress) yield { type: 'file-done', jsonlPath, progress: museFileProgress(jsonlPath, stat, read.records) }
      continue
    }
    const indexRow = indexed.get(sessionId)
    yield {
      type: 'skipped',
      reason: classifyUnattributedMuseSession({
        promptCount: indexRow?.prompt_count ?? found.observedPromptCount,
        firstPrompt: indexRow?.first_user_prompt || found.observedFirstPrompt,
      }),
    }
    // Nothing of an unattributed file was emitted: if it later gains a login
    // marker, all of it goes out.
    if (progress) yield { type: 'file-done', jsonlPath, progress: museFileProgress(jsonlPath, stat, 0) }
  }
}

function emptyMuseHistoryCensus() {
  return {
    sessionsWalked: 0,
    ingested: 0,
    skippedSubagent: 0,
    skippedProbe: 0,
    skippedNoPrompt: 0,
    skippedAgentLaunchWithoutIdentity: 0,
    activityEvents: 0,
    unchanged: 0,
  }
}

function countMuseHistorySkipped(census, reason) {
  if (reason === 'subagent') census.skippedSubagent += 1
  else if (reason === 'noPrompt') census.skippedNoPrompt += 1
  else if (reason === 'agentLaunchWithoutIdentity') census.skippedAgentLaunchWithoutIdentity += 1
  else census.skippedProbe += 1
}

export async function collectMuseHistoricalSessions(opts = {}) {
  const batches = []
  const census = emptyMuseHistoryCensus()
  for await (const item of walkMuseHistoricalSessions(opts)) {
    if (item.type === 'walked') census.sessionsWalked = item.count
    else if (item.type === 'unchanged') census.unchanged += 1
    else if (item.type === 'file-done') continue
    else if (item.type === 'batch') {
      census.activityEvents += item.events.length
      // The walk streams one session as consecutive chunk items; collect
      // merges them so callers keep seeing one batch per session.
      const last = batches[batches.length - 1]
      if (last && last.sessionId === item.sessionId) last.events.push(...item.events)
      else {
        census.ingested += 1
        batches.push({ agentId: item.agentId, sessionId: item.sessionId, jsonlPath: item.jsonlPath, events: [...item.events] })
      }
    }
    else countMuseHistorySkipped(census, item.reason)
  }
  return { census, batches }
}

export async function runMuseHistoryBackfillJob(job) {
  const census = emptyMuseHistoryCensus()
  const ingestedSessions = new Set()
  for await (const item of walkMuseHistoricalSessions(job)) {
    if (item.type === 'walked') census.sessionsWalked = item.count
    else if (item.type === 'skipped') countMuseHistorySkipped(census, item.reason)
    else if (item.type === 'unchanged') census.unchanged += 1
    // After the file's batches, each acknowledged once delivered, so the
    // parent records a file only when everything it emitted is on its way.
    else if (item.type === 'file-done') await sendJobBatch(job, { museHistoryFile: { path: item.jsonlPath, progress: item.progress } })
    else {
      if (!ingestedSessions.has(item.sessionId)) {
        ingestedSessions.add(item.sessionId)
        census.ingested += 1
      }
      census.activityEvents += item.events.length
      for (let i = 0; i < item.events.length; i += 100) {
        await sendJobBatch(job, {
          activities: [{
            agentId: item.agentId,
            sessionId: item.sessionId,
            jsonlPath: item.jsonlPath,
            events: item.events.slice(i, i + 100),
          }],
        })
      }
    }
  }
  return census
}

export async function runSearchBackfillJob(job) {
  const entries = []
  const identities = []
  let sentEntries = 0
  let batchBytes = 0
  const identityBase = {
    session_id: job.sessionId,
    harness_kind: job.harnessKind || null,
    jsonl_path: job.jsonlPath,
  }
  let ownerPushed = false
  await readJsonlLines(job.jsonlPath, async (parsed, line) => {
    const identity = extractIdentityFromRecord(parsed)
    if (identity) {
      // FIRST-REGISTERED-WINS: only the first genuine hex `Registered fleet:<id>` line
      // supplies the session's fleet_id (the login handshake). Later ones are the agent
      // quoting other agents' logs — keep any cwd/name but strip the polluted fleet_id,
      // else a log-reader writes its session id onto every agent it ever grepped.
      if (identity.fleet_id && !ownerPushed && /Registered fleet:[0-9a-f]{8}\b/.test(line)) {
        identities.push({ ...identityBase, ...identity })
        ownerPushed = true
      } else {
        const { fleet_id, ...rest } = identity
        if (Object.keys(rest).length) identities.push({ ...identityBase, ...rest })
      }
    } else if (!ownerPushed && line.includes('Registered fleet:')) {
      const m = /Registered fleet:([0-9a-f]{8})\b/.exec(line)
      if (m) {
        identities.push({ ...identityBase, fleet_id: 'fleet:' + m[1] })
        ownerPushed = true
      }
    }
    const searchEntries = searchEntriesFromHarnessRecord(job.agentId, job.sessionId, job.harnessKind, parsed)
    for (const entry of searchEntries) {
      const entryBytes = Buffer.byteLength(entry.text || '', 'utf8') + 256
      if (entries.length > 0 && (entries.length >= 100 || batchBytes + entryBytes > SEARCH_INDEX_RECORD_BYTES)) {
        const batch = entries.splice(0)
        batchBytes = 0
        sentEntries += batch.length
        await sendJobBatch(job, { entries: batch })
      }
      entries.push(entry)
      batchBytes += entryBytes
    }
  })
  if (entries.length > 0) {
    const batch = entries.splice(0)
    batchBytes = 0
    sentEntries += batch.length
    await sendJobBatch(job, { entries: batch })
  }
  return { entries: sentEntries, identities }
}

async function startJob(msg) {
  const job = { ...msg, nextSeq: 0 }
  activeJobs.set(job.jobId, job)
  try {
    let result
    if (job.jobKind === 'search') {
      result = await runSearchBackfillJob(job)
    } else if (job.jobKind === 'muse-history') {
      result = await runMuseHistoryBackfillJob(job)
    } else {
      throw new Error(`unknown job kind: ${job.jobKind}`)
    }
    send({ type: 'job-complete', jobId: job.jobId, jobKind: job.jobKind, result })
  } catch (e) {
    send({ type: 'job-failed', jobId: job.jobId, jobKind: job.jobKind, error: e?.message || String(e) })
  } finally {
    activeJobs.delete(job.jobId)
  }
}

function pauseWatcher(w) {
  if (w.paused) return
  w.paused = true
  try { w.parser?.pause?.() } catch (e) {
    send({ type: 'warn', watchId: w.watchId, sessionId: w.sessionId, jsonlPath: w.jsonlPath, warning: `parser pause failed: ${e?.message || e}` })
  }
  try { w.tail?.pause?.() } catch (e) {
    send({ type: 'warn', watchId: w.watchId, sessionId: w.sessionId, jsonlPath: w.jsonlPath, warning: `tail pause failed: ${e?.message || e}` })
  }
}

function resumeWatcher(w) {
  if (!w.paused || w.inFlightSeq || w.queue.length > 0) return
  w.paused = false
  try { w.tail?.resume?.() } catch (e) {
    send({ type: 'warn', watchId: w.watchId, sessionId: w.sessionId, jsonlPath: w.jsonlPath, warning: `tail resume failed: ${e?.message || e}` })
  }
  try { w.parser?.resume?.() } catch (e) {
    send({ type: 'warn', watchId: w.watchId, sessionId: w.sessionId, jsonlPath: w.jsonlPath, warning: `parser resume failed: ${e?.message || e}` })
  }
}

function maybeSendFlush(w) {
  if (w.pendingFlushOffset == null) return
  if (w.inFlightSeq || w.queue.length > 0) return
  const offset = w.pendingFlushOffset
  w.pendingFlushOffset = null
  send({ type: 'flush', watchId: w.watchId, sessionId: w.sessionId, jsonlPath: w.jsonlPath, offset,
    completedTurnNow: w.transcriptStatusState.completed, completedAtMs: w.transcriptStatusState.completedAtMs })
}

function watcherIdle(w) {
  return !w.inFlightSeq && w.queue.length === 0 && w.pendingFlushOffset == null
}

function completeDrainRequests(w) {
  if (!w.drainRequests?.length || !watcherIdle(w)) return
  const requests = w.drainRequests.splice(0)
  for (const req of requests) {
    clearTimeout(req.timer)
    send({
      type: 'drained',
      requestId: req.requestId,
      watchId: w.watchId,
      sessionId: w.sessionId,
      jsonlPath: w.jsonlPath,
      ok: true,
      active: true,
    })
  }
}

function sendNext(w) {
  if (w.inFlightSeq || w.queue.length === 0) {
    maybeSendFlush(w)
    completeDrainRequests(w)
    resumeWatcher(w)
    return
  }
  pauseWatcher(w)
  const batch = w.queue.shift()
  w.inFlightSeq = batch.seq
  send({
    type: 'batch',
    watchId: w.watchId,
    sessionId: w.sessionId,
    jsonlPath: w.jsonlPath,
    seq: batch.seq,
    outputs: batch.outputs,
  })
}

// A record type the Claude status reader does not know is read as bookkeeping
// (agent-runtime/claude-status.mjs). Each one is reported the first time a
// watch meets it, so a Claude Code release that adds one is seen.
function reportUnrecognizedRecordTypes(w) {
  for (const [recordType, count] of w.claudeStatusState?.unrecognized || []) {
    w.reportedRecordTypes ||= new Set()
    if (w.reportedRecordTypes.has(recordType)) continue
    w.reportedRecordTypes.add(recordType)
    send({ type: 'unrecognized-record', watchId: w.watchId, sessionId: w.sessionId, jsonlPath: w.jsonlPath, recordType, count })
  }
}

function enqueueRecord(w, record, recordKey) {
  const daemonReceivedAtMs = Date.now()
  const outputs = extractRecordOutputsWithState(w, record, w.nativeTaskState)
  reportUnrecognizedRecordTypes(w)
  for (const output of outputs) {
    if (output.type === 'codexStatus' || output.type === 'claudeStatus' || output.type === 'museStatus') output.recordKey = recordKey
    if (output.type !== 'activity') continue
    for (const event of output.events || []) {
      event.daemonReceivedAtMs = daemonReceivedAtMs
      event.daemonReceivedAt = new Date(daemonReceivedAtMs).toISOString()
    }
  }
  if (outputs.length === 0) return
  w.queue.push({ seq: ++w.nextSeq, outputs })
  sendNext(w)
}

// A Claude fork starts in inherited context and has no initial user brief.
// Its sidecar names the exact parent Agent call. Read in the IO worker so a
// foreground subagent is visible while it is still running.
export async function claudeForkBrief({ meta, parent }, parentSessionId) {
  let toolUseId
  try { ({ toolUseId } = JSON.parse(await fs.promises.readFile(meta, 'utf8'))) } catch { return null }
  if (typeof toolUseId !== 'string' || !toolUseId) return null
  const input = fs.createReadStream(parent, { encoding: 'utf8' })
  try {
    for await (const line of jsonlTextLines(input)) {
      if (!line.includes(toolUseId)) continue
      let record
      try { record = JSON.parse(line) } catch { continue }
      if (record.type !== 'assistant' || record.sessionId !== parentSessionId || !Array.isArray(record.message?.content)) continue
      const call = record.message.content.find(b => b.type === 'tool_use' && b.id === toolUseId && ['Agent', 'Task'].includes(b.name))
      if (call?.input?.prompt && record.timestamp) return { kind: 'spawn', peer: 'parent', direction: 'to_child',
        record_id: toolUseId, text: call.input.prompt, subject: call.input.description, timestamp: record.timestamp }
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  } finally { input.destroy() }
  return null
}

function startWatch(msg) {
  stopWatch(msg.watchId, 'replace')
  const invalidRecord = Symbol('invalid JSONL record')
  const parser = jsonlParser.asStream({ errorIndicator: invalidRecord })
  const tail = new WatchReadTailFile(msg.jsonlPath, {
    startPos: msg.startOffset,
  })
  const w = {
    watchId: msg.watchId,
    jsonlPath: msg.jsonlPath,
    sessionId: msg.sessionId,
    agentId: msg.agentId,
    harnessKind: msg.harnessKind,
    terminalChat: !!msg.terminalChat,
    backfillSearch: !!msg.backfillSearch,
    tail,
    parser,
    queue: [],
    nextSeq: 0,
    inFlightSeq: null,
    pendingFlushOffset: null,
    nativeTaskState: createNativeTaskState(),
    nativeSubagent: msg.nativeSubagent || null,
    claudeStatusState: createClaudeStatusState(),
    reportedRecordTypes: new Set(),
    museStatusState: createMuseStatusState(),
    transcriptStatusState: createTranscriptStatusState(),
    drainRequests: [],
    paused: false,
    stopped: false,
  }
  parser.on('data', item => {
    if (w.stopped || !item || item.value === undefined) return
    if (item.value === invalidRecord || !item.value || typeof item.value !== 'object') {
      send({ type: 'warn', watchId: w.watchId, sessionId: w.sessionId, jsonlPath: w.jsonlPath,
        warning: 'JSONL record is unreadable; automatic idle eligibility is unavailable for this tail' })
      return
    }
    try {
      enqueueRecord(w, item.value, item.key)
    } catch (e) {
      send({ type: 'error', watchId: w.watchId, sessionId: w.sessionId, jsonlPath: w.jsonlPath, error: e?.message || String(e) })
    }
  })
  parser.on('error', e => {
    send({ type: 'warn', watchId: w.watchId, sessionId: w.sessionId, jsonlPath: w.jsonlPath, warning: `JSONL parser error: ${e?.message || e}` })
  })
  tail.on('flush', ({ lastReadPosition }) => {
    if (w.stopped) return
    w.pendingFlushOffset = lastReadPosition
    maybeSendFlush(w)
  })
  tail.on('tail_error', e => send({ type: 'warn', watchId: w.watchId, sessionId: w.sessionId, jsonlPath: w.jsonlPath, warning: `watch-read tail error: ${e?.message || e}` }))
  tail.on('error', e => send({ type: 'warn', watchId: w.watchId, sessionId: w.sessionId, jsonlPath: w.jsonlPath, warning: `tail stream error: ${e?.message || e}` }))
  tail.pipe(parser)
  watchers.set(w.watchId, w)
  // Only a live, independently owned session needs cold completion evidence.
  // Read the skipped prefix once in this IO worker, without emitting history.
  // The existing parser then continues from exactly that offset.
  primeTranscriptStatus(w, msg.primeStatus || msg.nativeSubagent ? msg.startOffset : 0)
    .then(async () => {
      if (!msg.forkBrief || w.stopped) return
      const event = await claudeForkBrief(msg.forkBrief, msg.nativeSubagent.parentSessionId)
      if (event && !w.stopped) {
        w.queue.push({ seq: ++w.nextSeq, outputs: [{ type: 'nativeSubagent', event }] })
        sendNext(w)
      }
    })
    .then(() => w.stopped ? undefined : tail.start())
    .then(() => send({ type: 'started', watchId: w.watchId, sessionId: w.sessionId, jsonlPath: w.jsonlPath }))
    .catch(e => {
      if (!w.stopped) {
        send({ type: 'start-failed', watchId: w.watchId, sessionId: w.sessionId, jsonlPath: w.jsonlPath, error: e?.message || String(e) })
        stopWatch(w.watchId, 'start failed')
      }
    })
}

export async function primeTranscriptStatus(w, end) {
  if (!(end > 0) || !['claude', 'codex', 'muse'].includes(w.harnessKind)) return
  const input = fs.createReadStream(w.jsonlPath, { end: end - 1, encoding: 'utf8' })
  let count = 0
  try {
    for await (const line of jsonlTextLines(input)) {
      if (w.stopped) return
      if (!line.trim()) continue
      const record = JSON.parse(line)
      if (w.nativeTaskState) nativeSubagentEvents(w.harnessKind, record, w.nativeTaskState, w.nativeSubagent)
      const facts = w.harnessKind === 'codex' ? extractCodexStatusFacts(record)
        : w.harnessKind === 'claude' ? extractClaudeStatusFacts(record, w.claudeStatusState, w.sessionId)
          : extractMuseStatusFacts(record, w.museStatusState)
      applyTranscriptStatusFacts(w.transcriptStatusState, facts)
      if (++count % 500 === 0) await yieldToEventLoop()
    }
    reportUnrecognizedRecordTypes(w)
  } finally {
    input.destroy()
  }
}

function ackBatch(msg) {
  const w = watchers.get(msg.watchId)
  if (!w || w.inFlightSeq !== msg.seq) return
  w.inFlightSeq = null
  if (!msg.ok) {
    stopWatch(w.watchId, 'parent rejected batch')
    return
  }
  sendNext(w)
}

function drainOnce(msg) {
  const w = watchers.get(msg.watchId)
  if (!w) {
    send({ type: 'drained', requestId: msg.requestId, watchId: msg.watchId, ok: false, active: false, reason: 'no-live-tail' })
    return
  }
  const requestId = msg.requestId || `${msg.watchId}:${Date.now()}`
  const timeoutMs = Number(msg.timeoutMs || 2000)
  const minWaitMs = Number(msg.minWaitMs || 0)
  const req = {
    requestId,
    timer: setTimeout(() => {
      const idx = w.drainRequests.findIndex(item => item.requestId === requestId)
      if (idx !== -1) w.drainRequests.splice(idx, 1)
      send({
        type: 'drained',
        requestId,
        watchId: w.watchId,
        sessionId: w.sessionId,
        jsonlPath: w.jsonlPath,
        ok: false,
        active: true,
        reason: 'timeout',
      })
    }, timeoutMs),
  }
  w.drainRequests.push(req)
  setTimeout(() => {
    maybeSendFlush(w)
    completeDrainRequests(w)
  }, minWaitMs)
}

function updateWatch(msg) {
  const w = watchers.get(msg.watchId)
  if (!w) return
  if (msg.agentId) w.agentId = msg.agentId
  if (msg.harnessKind) w.harnessKind = msg.harnessKind
  if (typeof msg.terminalChat === 'boolean') w.terminalChat = msg.terminalChat
  if (typeof msg.backfillSearch === 'boolean') w.backfillSearch = msg.backfillSearch
}

function stopWatch(watchId, reason = 'stop') {
  const w = watchers.get(watchId)
  if (!w) return
  watchers.delete(watchId)
  w.stopped = true
  try { w.tail?.unpipe?.(w.parser) } catch (e) {
    send({ type: 'warn', watchId: w.watchId, sessionId: w.sessionId, jsonlPath: w.jsonlPath, warning: `tail unpipe failed (${reason}): ${e?.message || e}` })
  }
  try { w.parser?.destroy?.() } catch (e) {
    send({ type: 'warn', watchId: w.watchId, sessionId: w.sessionId, jsonlPath: w.jsonlPath, warning: `parser destroy failed (${reason}): ${e?.message || e}` })
  }
  Promise.resolve(w.tail?.quit?.()).catch(e => {
    send({ type: 'warn', watchId: w.watchId, sessionId: w.sessionId, jsonlPath: w.jsonlPath, warning: `watch-read tail quit failed (${reason}): ${e?.message || e}` })
  })
}

function shutdown() {
  for (const watchId of [...watchers.keys()]) stopWatch(watchId, 'shutdown')
  process.exit(0)
}

function runMain() {
  try { os.setPriority(process.pid, 10) } catch { /* priority is advisory */ }
  process.on('message', (msg) => {
    if (msg?.type === 'watch') startWatch(msg)
    else if (msg?.type === 'update') updateWatch(msg)
    else if (msg?.type === 'ack') ackBatch(msg)
    else if (msg?.type === 'drain-once') drainOnce(msg)
    else if (msg?.type === 'job') void startJob(msg)
    else if (msg?.type === 'job-ack') ackJobBatch(msg)
    else if (msg?.type === 'stop') stopWatch(msg.watchId)
    else if (msg?.type === 'shutdown') shutdown()
  })

  process.on('disconnect', () => {
    shutdown()
  })

  send({ type: 'ready' })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runMain()
}
