import fs from 'fs'
import { truncatePrettyResult } from '../shared/activity-pretty-result.mjs'
import { ACTIVITY_NOISE, isPrettyPrintTool } from '../shared/activity-tool-classification.mjs'
import { activityResult } from '../shared/activity-result.mjs'
import { editOperation, snippetChange, textChange } from './edit-operation.mjs'
import { matchesCodexCompletion } from './codex-activity.mjs'

function todoSummary(todos) {
  if (!Array.isArray(todos)) return ''
  if (todos.length === 0) return '0/0 todos'
  let done = 0
  let active = ''
  let queued = ''
  for (const item of todos) {
    const status = item?.status
    if (status === 'completed' || status === 'complete' || status === 'done') { done++; continue }
    if (typeof item?.text !== 'string' || !item.text.trim()) continue
    if (status === 'in_progress' || status === 'working') active ||= item.text.trim()
    else queued ||= item.text.trim()
  }
  const head = `${done}/${todos.length}`
  const current = active || queued
  return current ? `${head}: ${current}` : `${head} todos`
}

function normalizedToolInput(name, input, id) {
  const kind = String(name || '').toLowerCase()
  const file = input?.file_path || input?.path
  if (!['edit','write','multiedit'].includes(kind) || !file) return input
  const pairs = kind === 'multiedit'
    ? (input.edits || []).map(item => [item.old_string || '', item.new_string || ''])
    : [[input.old_string ?? input.before ?? '', input.new_string ?? input.after ?? input.content ?? '']]
  const change = kind === 'write' ? textChange : snippetChange
  return { ...input, edit_operation: editOperation(kind, id, [file], pairs.map(pair => change(file, pair[0], pair[1]))) }
}

function patchEdit(file, hunks) {
  if (!file || !Array.isArray(hunks) || !hunks.length) return null
  return {
    file,
    diff: [
      `--- ${file}`, `+++ ${file}`,
      ...hunks.flatMap(h => [`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`, ...h.lines]),
    ].join('\n'),
  }
}

// A delegation's receipt names the task it created; the card reads the task's
// brief by that id (server/lib/daemon-activity-ingest.mjs resultTaskId). The
// shapes are the delegate handler's own (mcp-server/fleet-tools.mjs). A mint's
// receipt can follow warning lines, so the receipt line is found, not assumed
// first.
const DELEGATION_RECEIPT = /^(?:(?:Delegated|Transferred|Handed off) to .*|(?:Minted|Spawned) .* (?:delegated|handed off)) \[fleet:[0-9a-f]{4}-[0-9a-z]{6,}\](?::| to )/

function delegationReceiptLine(text) {
  return String(text || '').split('\n').find(line => DELEGATION_RECEIPT.test(line)) || null
}

function claudeResultDigest(toolUseResult, text, isError) {
  const edits = (toolUseResult?.bashEditDiff?.files || [])
    .map(file => patchEdit(file.filePath, file.hunks))
  const patch = patchEdit(toolUseResult?.filePath, toolUseResult?.structuredPatch)
  if (patch) edits.push(patch)
  const file = toolUseResult?.file
  return activityResult({
    error: isError ? text || 'failed' : null,
    // A receipt states an outcome. Arbitrary stdout (or a read's first line)
    // does not, so keep it out of the outcome line.
    line: isError ? null : (/^\s*Report accepted\b/.test(text) ? text : delegationReceiptLine(text)),
    edits,
    read: file?.filePath ? {
      file: file.filePath,
      start: file.startLine,
      end: Number(file.startLine) + Number(file.numLines) - 1,
      total: file.totalLines,
    } : null,
  })
}

export function parseSessionLine(jsonStr) {
  let obj
  try { obj = JSON.parse(jsonStr) } catch { return null }
  return parseSessionRecord(obj)
}

export function parseSessionRecord(obj) {
  const t = obj.type
  if (t === 'progress' || t === 'file-history-snapshot') return null
  const msg = obj.message || {}
  const ev = { type: t, timestamp: obj.timestamp,
    ...(typeof obj.cwd === 'string' && obj.cwd.startsWith('/') ? { cwd: obj.cwd } : {}) }
  if (obj.isApiErrorMessage === true || msg.model === '<synthetic>') ev.synthetic = true

  if (t === 'assistant' && msg.content) {
    const content = Array.isArray(msg.content) ? msg.content : [{ type: 'text', text: msg.content }]
    ev.blocks = content.map(c => {
      if (c.type === 'tool_use') return { type: 'tool_use', name: c.name, input: normalizedToolInput(c.name, c.input || {}, c.id), id: c.id }
      if (c.type === 'text') return { type: 'text', text: c.text }
      if (c.type === 'thinking' && typeof c.thinking === 'string' && c.thinking.trim()) return { type: 'thinking', thinking: c.thinking }
      return { type: c.type }
    })
    if (msg.usage) {
      const u = msg.usage
      ev.usage = {
        input: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0),
        output: u.output_tokens || 0,
      }
    }
  } else if (t === 'user' && msg.content) {
    const content = Array.isArray(msg.content) ? msg.content : [{ type: 'text', text: msg.content }]
    ev.blocks = content.map(c => {
      if (c.type === 'tool_result') {
        const items = typeof c.content === 'string' ? [{ type: 'text', text: c.content }] :
          Array.isArray(c.content) ? c.content : []
        const text = items.map(x => x.text || '').join('')
        const imgItem = items.find(x => x.type === 'image')
        const imgData = imgItem?.source?.type === 'base64' ? imgItem.source.data : (imgItem?.data || null)
        const imgMime = imgItem?.source?.media_type || imgItem?.mimeType || 'image/png'
        const result = claudeResultDigest(obj.toolUseResult, items.map(x => x.text || '').join('\n'), c.is_error)
        return { type: 'tool_result', id: c.tool_use_id, text, is_error: c.is_error || false, imgData, imgMime,
          ...(result ? { result } : {}),
        }
      }
      if (c.type === 'text') return { type: 'text', text: c.text }
      return { type: c.type }
    })
  } else {
    return null
  }
  return ev
}

export const PENDING_TOOLS_MAX = 2000

export function createActivityExtractor({ now = () => Date.now(), maxPendingTools = PENDING_TOOLS_MAX } = {}) {
  // Pending pretty-print tool_uses waiting for their results. Keyed by
  // tool_use_id. Entries expire after 30s to avoid leaking memory on abandoned
  // tool calls.
  const pendingPrettyPrint = new Map()
  const pendingTools = new Map()
  const pendingOutputParents = new Map()

  function rememberPendingTool(id, entry) {
    if (pendingTools.has(id)) pendingTools.delete(id)
    pendingTools.set(id, entry)
    while (pendingTools.size > maxPendingTools) {
      pendingTools.delete(pendingTools.keys().next().value)
    }
  }

  /**
   * The thing a poll is parked on, when the poll itself has one.
   *
   * A backgrounded command is polled through a chain: the shell yields a cell,
   * a `wait` polls the cell, and its own result yields a cell again. Without
   * this the second link registers the FIRST POLL as the parent, and since a
   * poll has no command to name, `pendingOperationLabel` falls back to the bare
   * tool name -- so the card reads `waitingOn: BashOutput`, naming the thing
   * doing the waiting instead of the thing being waited on. Carry the original
   * command forward instead of letting a poll stand in for it.
   */
  function inheritedWaitParent(pending) {
    if (!pending?.input?.waitingOn) return null
    return { label: pending.input.waitingOn, id: pending.input._semanticWaitingOnId || '' }
  }

  /** A call that is only waiting on something else has no subject of its own. */
  function isWaitPoll(pending) {
    const action = pending?.input?.action
    return action === 'wait for output' || Boolean(pending?.input?.waitingOn)
  }

  function pendingOperationLabel(pendings) {
    const operations = pendings.filter(Boolean)
    if (operations.length > 1) {
      const tools = [...new Set(operations.map(p => p.tool).filter(Boolean))]
      return `Code: ${operations.length} operations${tools.length ? ` (${tools.join(', ')})` : ''}`
    }
    const pending = operations[0]
    if (!pending) return ''
    if (pending.tool === 'Code') return 'Code'
    const input = pending.input || {}
    const subject = input.command || input.description || pending.arg || ''
    const oneLine = String(subject).replace(/\s+/g, ' ').trim()
    const bounded = oneLine.length > 120 ? `${oneLine.slice(0, 119)}…` : oneLine
    return bounded ? `${pending.tool}: ${bounded}` : (pending.tool || '')
  }

  function extractActivityEvents(events, { operationIdFor, correlationScope = '' } = {}) {
    const result = []
    // Creation-order index for operation stamps. Deferred emissions (pretty
    // cards resolved by a later record, expiry flushes) keep the stamp they
    // were created with, so the same record yields the same identities no
    // matter which later record triggers their release.
    let nextOperationIndex = 0
    const stampOperationId = evt => {
      if (!operationIdFor) return evt
      const operationId = operationIdFor(nextOperationIndex++)
      if (operationId) evt.operationId = operationId
      return evt
    }
    // Collect tool_results keyed by tool_use_id so we can match them
    const toolResults = new Map()
    for (const ev of events) {
      if (!ev.blocks) continue
      for (const block of ev.blocks) {
        if (block.type === 'tool_result' && block.id) {
          let text = block.text || ''
          if (block.imgData) {
            try {
              const imgPath = `/tmp/tlda-ss-${block.id.replace(/[^a-z0-9]/gi, '_')}.png`
              fs.writeFileSync(imgPath, Buffer.from(block.imgData, 'base64'))
              text = text ? text + '\n\nimage:' + imgPath : 'image:' + imgPath
            } catch { /* disk write failed — fall back to text-only prettyResult */ }
          }
          const digest = block.result || activityResult({ error: block.is_error ? block.text || 'failed' : null })
          toolResults.set(block.id, { text, isError: block.is_error === true || Boolean(digest?.error), result: digest })
        }
      }
    }
    for (const ev of events) {
      if (!ev.blocks) continue
      for (const originalBlock of ev.blocks) {
        let block = originalBlock
        // Skip text from user turns — terminal input is captured separately
        // as terminal-chat. tool_result blocks fall through fine.
        if (ev.type === 'user' && (block.type === 'text' || block.type === 'thinking')) continue
        if (block.type === 'tool_use') {
          if (block.codexCompletion) {
            const match = [...pendingTools].reverse().find(([, pending]) => pending.scope === correlationScope && matchesCodexCompletion(block, pending))
            if (match) {
              const [id, pending] = match
              block = { ...block, id, correlationId: id, input: { ...block.input, ...pending.input } }
            }
          }
          const blockStatus = block.status === 'failed' ? 'error' : block.status
          if (blockStatus === 'completed' || blockStatus === 'error') {
            pendingTools.delete(block.id)
            pendingPrettyPrint.delete(block.id)
          }
          const name = block.name || ''
          if (ACTIVITY_NOISE.has(name)) continue
          const humanName = name.replace(/^mcp__/, '').replace(/__/g, '/')
          let input = block.input || {}
          // A backgrounded command is reached by cell (codex `wait`) or by shell
          // session (codex `write_stdin`). Both are the same thing to a reader --
          // a poll of something running elsewhere -- so both get a handle, and
          // the session case is why a `BashOutput` run never resolved before.
          const outputHandle = input.cell != null
            ? `cell:${input.cell}`
            : (input.session != null ? `session:${input.session}` : '')
          if (outputHandle && input.action === 'wait for output') {
            // The handle is stamped whether or not the parent is known: it is
            // what marks this call as one link in a poll of something running
            // elsewhere, and a run has to be recognisable as one run before
            // anything can be said about what it is waiting for. `waitingOn`
            // replaces the raw cell/session only once there is a command to
            // name -- otherwise the call keeps its own arguments.
            const parent = pendingOutputParents.get(outputHandle)
            input = parent
              ? {
                  waitingOn: parent.label,
                  action: input.action,
                  _semanticOutputHandle: outputHandle,
                  // The card the reader wants is the one that STARTED the
                  // command, so carry its tool_use id and not just its text.
                  // Skip, 2026-08-25: "can we have a hover to the actual cmd?
                  // like the bash card? do we have a reference to it?"
                  ...(parent.id ? { _semanticWaitingOnId: parent.id } : {}),
                }
              : { ...input, _semanticOutputHandle: outputHandle }
          }
          const arg = input.file_path || input.path ||
            input.command || input.cat || input.pattern || input.message ||
            input.query || input.description || input.reason ||
            input.agent || input.doc || input.ref ||
            todoSummary(input.todos) || input.name || input.action || input.session || input.filter ||
            input.text || input._raw || ''
          const evt = stampOperationId({ tool: humanName, arg, ts: ev.timestamp, id: block.id })
          evt.status = blockStatus || 'started'
          if (block.result) evt.result = block.result
          if (block.duration) evt.duration = block.duration
          if (block.correlationId) evt.correlationId = block.correlationId
          if (Object.keys(input).length > 0) evt.input = input
          if (block.id && evt.status !== 'completed' && evt.status !== 'error') {
            rememberPendingTool(block.id, {
              tool: humanName, arg, input, ts: ev.timestamp,
              codex: block.codex === true, scope: correlationScope,
              completionExpected: block.completionExpected === true,
              ...(evt.operationId ? { operationId: evt.operationId } : {}),
            })
          }
          // Unknown Codex-native tools use the same result-bearing fallback as
          // established pretty-print cards. The marker is internal adapter
          // metadata; the call's own arguments remain unchanged in the UI.
          if ((isPrettyPrintTool(name, input) || input._unknownCodexToolKind) && block.id) {
            if (toolResults.has(block.id)) {
              const raw = toolResults.get(block.id).text
              evt.prettyResult = truncatePrettyResult(raw, name)
            } else {
              // Result not in this batch — stash and wait so the eventual card
              // has the same shape as a same-batch Claude pretty-result card.
              pendingPrettyPrint.set(block.id, { evt: { ...evt }, expiresAt: now() + 30000 })
              continue
            }
          }
          result.push(evt)
        } else if (block.type === 'text' && block.text?.trim().length > 0) {
          result.push(stampOperationId({
            tool: '_text',
            arg: block.text,
            ts: ev.timestamp,
            ...(ev.synthetic ? { synthetic: true } : {}),
          }))
        } else if (block.type === 'thinking' && block.thinking?.trim().length > 0) {
          result.push(stampOperationId({
            tool: '_reasoning',
            arg: block.thinking.trim(),
            ts: ev.timestamp,
          }))
        }
      }
      // Token usage is not extracted. Nothing consumes a `_usage` activity event:
      // the server discards it at ingest (`shouldStoreDaemonActivity`), so it was
      // built, queued, sent over the websocket and accepted only to be dropped.
    }
    for (const [resultId] of toolResults) {
      const matchingIds = pendingTools.has(resultId)
        ? [resultId]
        : [...pendingTools.keys()].filter(id => id.startsWith(`${resultId}#`))
      const matchingPendings = matchingIds.map(id => pendingTools.get(id)).filter(Boolean)
      const stored = toolResults.get(resultId)
      const resultText = stored.text
      const yieldedCell = resultText.match(/Script running with cell ID\s+([^\s]+)/)?.[1]
      const yieldedLabel = pendingOperationLabel(matchingPendings)
      for (const id of matchingIds) {
        const pending = pendingTools.get(id)
        if (yieldedCell) {
          // A poll is never a parent. It either passes on what it was waiting
          // for or it registers nothing, so the chain keeps naming the command.
          const parent = isWaitPoll(pending)
            ? inheritedWaitParent(pending)
            : (yieldedLabel ? { label: yieldedLabel, id } : null)
          if (parent) pendingOutputParents.set(`cell:${yieldedCell}`, parent)
        } else if (pending.input?._semanticOutputHandle) {
          pendingOutputParents.delete(pending.input._semanticOutputHandle)
        } else if (pending.input?.cell != null) {
          pendingOutputParents.delete(`cell:${pending.input.cell}`)
        }
        // An exec script finishing (or yielding) does not establish that each
        // command it mentioned succeeded. Its completed items carry that fact.
        // If the enclosing script itself errored without yielding a cell, any
        // remaining inner call never ran and can be dropped immediately.
        if (pending.completionExpected) {
          if (stored.isError && !yieldedCell) pendingTools.delete(id)
          continue
        }
        pendingTools.delete(id)
        result.push({
          tool: pending.tool,
          arg: pending.arg,
          input: pending.input,
          ts: events.at(-1)?.timestamp || pending.ts,
          id,
          status: stored.isError ? 'error' : 'completed',
          ...(stored.result ? { result: stored.result } : {}),
          correlationId: id,
          ...(pending.operationId ? { operationId: pending.operationId } : {}),
        })
      }
    }
    // Check if any tool_results in this batch match pending pretty-print requests
    for (const [id, stored] of toolResults) {
      const pending = pendingPrettyPrint.get(id)
      if (pending) {
        pendingPrettyPrint.delete(id)
        const capped = truncatePrettyResult(stored.text, pending.evt.tool)
        result.push({ ...pending.evt, prettyResult: capped,
          status: stored.isError ? 'error' : 'completed',
          ...(stored.result ? { result: stored.result } : {}),
        })
      }
    }
    // Expire old pending entries
    const ts = now()
    for (const [id, entry] of pendingPrettyPrint) {
      if (ts > entry.expiresAt) {
        pendingPrettyPrint.delete(id)
        result.push(entry.evt)
      }
    }
    return result
  }

  return {
    extractActivityEvents,
    pendingCount: () => pendingPrettyPrint.size,
    pendingToolsCount: () => pendingTools.size,
  }
}

export const defaultActivityExtractor = createActivityExtractor()
