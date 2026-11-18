// One event -> its Markdown body, for every surface that reads history as text.
//
// `thread()` and the behavior-audit export have to say the same thing about the
// same event, and the way that stops being true is two emitters. This is the
// one emitter; callers own only their own headers.
//
// Truncation is the caller's, passed in. A tool reply has a budget and a file
// export does not, and a limit applied in here would be invisible to both.
// `limits: null` means emit whole.
//
// `full` is the other half of that, and it is not a verbosity knob. A tool
// reply has to stay a conversation: its byte budget is shared with the messages
// around it, so spending it on a complete `input` for every call means fewer
// messages reach the reader. An export has no such competition and wants the
// record exactly as it was stored. So `full: false` renders what the browser
// renders, and `full: true` preserves what is recorded, including the parts the
// browser hides.
//
// On a tool's result: `server/lib/daemon-activity-ingest.mjs` nulls
// `prettyResult` on an activity row unless the tool is in
// `RESULT_BEARING_CARDS` or carries `input._unknownCodexToolKind`. Whatever IS
// recorded is rendered here, falling back to the stored `result` digest when
// no pretty result exists. Absence is stated as absence from the event, not
// explained per row -- the general rule belongs in the corpus documentation
// once, and a per-row guess at why one result is missing would be inference.
// Results also reach the store by a separate path, the session corpus, which
// this function never sees: it takes one event.
import { humanToolName } from '../../shared/activity-tool-classification.mjs'
import { chatCardMarkdown } from './chat-card-markdown.mjs'

export const NO_LIMITS = null

const cap = (value, limit) => {
  if (value == null || value === '') return ''
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 1)
  if (!limit || text.length <= limit) return text
  return `${text.slice(0, limit)}... [truncated ${text.length - limit} chars]`
}

const indent = (value, prefix = '  ') =>
  String(value).split('\n').map(line => `${prefix}${line}`).join('\n')

// A recorded tool argument, result or metadata blob is a LITERAL -- a shell
// command, a diff, a JSON object. Emitted as prose it is interpreted: a command
// that happens to contain HTML has its tags injected into the document, and one
// containing Markdown gets formatted. The browser's own tool card shows these
// as code for the same reason, so this fences them.
//
// The fence is longer than the longest backtick run in the content, because a
// recorded command can contain a fence of its own and a three-backtick wrapper
// around one closes early.
function literalBlock(value, info = '') {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 1)
  const longest = (String(text).match(/`+/g) || []).reduce((m, r) => Math.max(m, r.length), 0)
  const fence = '`'.repeat(Math.max(3, longest + 1))
  return `${fence}${info}\n${text}\n${fence}`
}


// Recorded and rendered above, so a raw dump of the rest is not a duplicate of
// them. Everything outside this set goes out verbatim under `full`.
const RENDERED_METADATA_KEYS = new Set([
  'tool', 'arg', 'input', 'prettyResult', 'status', 'correlationId', 'duration', 'origTool',
])

function activityBody(event, metadata, limits, full) {
  const rawTool = metadata.tool || event.text || 'activity'

  if (rawTool === '_text') {
    // The agent's own text, verbatim and uncapped in both modes -- including any
    // harness envelope inside it. The browser hides those envelopes, but a
    // thread read never did, and removing recorded characters is preprocessing
    // either way: an auditor deciding whether an agent was reacting to a system
    // reminder has to see that the reminder was there.
    const recorded = String(event.text ?? metadata.arg ?? '')
    return recorded.trim() ? `[said]\n${indent(recorded)}` : ''
  }

  const human = humanToolName(rawTool)
  // The alias is for reading; the recorded name is the fact. They differ for
  // every namespaced tool (`tlda/thread` -> `thread`), so printing only the
  // alias would lose which tool actually ran.
  const name = human === rawTool ? rawTool : `${human} (${rawTool})`
  const description = metadata.input?.description || metadata.description || ''
  // `duration` reaches the store through the generic payload bounder, so it is
  // not guaranteed to be a number. Interpolating an object yields
  // `[object Object]ms`, and the key is rendered here rather than in the raw
  // block, so the recorded value would have been lost in both places.
  const duration = metadata.duration
  const durationMark = duration == null
    ? null
    // A number is milliseconds and gets the unit; a string already carries its
    // own, so appending one produced `1.2sms`.
    : typeof duration === 'number' ? `${duration}ms`
    : typeof duration === 'string' ? duration
    : `duration=${JSON.stringify(duration)}`
  const marks = [metadata.status, metadata.correlationId, durationMark].filter(Boolean)

  const parts = [`[tool] ${name}${description ? ` — ${description}` : ''}${marks.length ? `  (${marks.join(' · ')})` : ''}`]

  // `arg` is the daemon's one-line summary. When it is absent the call is still
  // recorded in `input`, and a reader of a thread needs to see it -- dropping
  // to nothing there was the old fallback chain disappearing.
  let arg = cap(metadata.arg, limits?.arg)
  if (!arg && metadata.input != null) {
    arg = cap(metadata.input.command ?? metadata.input, limits?.arg)
  }
  if (arg) parts.push(literalBlock(arg))

  if (full && metadata.input != null) {
    // Both go in: the summary renders real newlines and reads, the JSON escapes
    // them and is exact. Suppressed only when they are the same string.
    const input = cap(metadata.input, limits?.input)
    if (input && input !== arg) parts.push('input:', literalBlock(input, 'json'))
  }

  // Presence, not truthiness: a recorded result of `""`, `0` or `false` is a
  // result, and `if (prettyResult)` would report it as missing.
  const hasResult = metadata.prettyResult !== undefined && metadata.prettyResult !== null
  const hasDigest = metadata.result !== undefined && metadata.result !== null
  if (hasResult) {
    parts.push('result:', literalBlock(cap(metadata.prettyResult, limits?.result)))
  } else if (hasDigest) {
    parts.push('result digest:', literalBlock(cap(metadata.result, limits?.result), 'json'))
  } else if (metadata.status === 'completed') {
    // `completed` is a recorded completion state, not a successful outcome, and
    // this says only what the event does or does not hold.
    parts.push('result: not present in this recorded event')
  }

  if (full) {
    // A digest already rendered above is not repeated in the raw metadata.
    // When a pretty result took precedence, full exports still retain it.
    const rest = Object.entries(metadata).filter(([k]) => !RENDERED_METADATA_KEYS.has(k)
      && (k !== 'result' || hasResult || !hasDigest))
    if (rest.length) {
      parts.push('metadata:', literalBlock(JSON.stringify(Object.fromEntries(rest), null, 1), 'json'))
    }
  }
  return parts.join('\n')
}

/**
 * The Markdown body of one event, with no header.
 *
 * `event` is a raw fleet row -- `{ id, type, text, metadata, recipients, ... }`
 * -- with `metadata` already parsed. `limits` caps the activity payloads and
 * nothing else; pass `NO_LIMITS` to emit whole. `full` preserves what is
 * recorded rather than what the browser draws.
 *
 * `labels` supplies the names a card needs, because naming an agent belongs to
 * the caller: a thread read holds the name each id carried at send time, and
 * resolving it here would print today's names onto old rows.
 */
export function eventBodyMarkdown(event, { limits = NO_LIMITS, labels = {}, full = false } = {}) {
  const metadata = event?.metadata && typeof event.metadata === 'object' ? event.metadata : {}

  if (event?.type === 'activity') return activityBody(event, metadata, limits, full)

  const card = chatCardMarkdown(event, metadata, labels)
  const text = event?.text || event?.message || ''
  if (card) return card.textIsRedundant ? card.markdown : `${card.markdown}\n\n${text}`

  if (event?.type === 'delegate') {
    const criteria = Array.isArray(metadata.criteria) && metadata.criteria.length
      ? `Success criteria:\n${metadata.criteria.map((c, i) => `${i + 1}. ${c}`).join('\n')}`
      : ''
    const detail = [event.message || metadata.message || '', criteria].filter(Boolean).join('\n\n')
    return `[DELEGATE] ${event.description || event.text || ''}${detail ? `\n${detail}` : ''}`
  }
  if (event?.type === 'task_done') {
    // The description is a label; the text is what was actually reported, and
    // printing only the label loses the report.
    const body = [event.description || '', text].filter(Boolean)
    const head = body.length > 1 && body[0] === body[1] ? [body[0]] : body
    return `[DONE] ${head.join('\n')}`
  }
  return text
}
