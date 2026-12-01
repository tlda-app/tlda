// delegate(help: true) is drawn from its RESULT: the list of delegation
// choices exists nowhere at render time but the result string. 98d2c888c taught
// ingest and the renderer to keep and draw it, but every producer gated the
// result on the tool's name alone, so the daemon never extracted it and the
// browser drew the one-line fallback ("listed delegation choices" and one
// harness's aliases). A renderer test that builds the item in-process never
// touches that gap, so this one starts from each harness's own transcript
// record and crosses every in-process stage of the trip:
//
//   harness record -> extractor -> activity-event message (daemon side)
//   -> normalizeDaemonActivityEvent / buildDaemonActivityRecord (server ingest)
//   -> convertChatEvent -> renderActivityGroup -> DOM.
//
// The broker transport between the daemon message and ingest is covered for a
// result-bearing card by region-transfer-card-wire.test.mjs.
import './test-support/wire-env.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { marked } from 'marked'

import { createActivityExtractor, parseSessionRecord } from '../../agent-runtime/jsonl-event-extract.mjs'
import { parseCodexRecord } from '../../agent-runtime/codex-activity.mjs'
import { agyStepEvents } from '../../agent-runtime/agy-activity.mjs'
import { gooseMessageEvents } from '../../agent-runtime/goose-activity.mjs'
import { extractActivityEvents as daemonExtractActivityEvents } from '../../daemon/activity-events.mjs'
import { activityEventMessage } from '../../agent-runtime/activity-send.mjs'
import { formatSpawnModelSummary } from '../../shared/spawn-model-validation.mjs'
import { normalizeChatDisplayMathDelimiters } from '../../shared/chat-math-normalize.mjs'
import { buildDaemonActivityRecord } from './daemon-activity-ingest.mjs'
import { convertChatEvent } from '../../src/fleet/convert-chat-event.mjs'
import { renderActivityGroup } from '../../src/fleet/activity-render.mjs'

const HARNESSES = ['agy', 'claude', 'codex', 'deepseek', 'gemini', 'goose', 'muse']

const effort = (values, dflt) => ({ effort: { values: Object.fromEntries(values.map(v => [v, {}])), default: dflt } })
const CATALOG = {
  defaultAlias: 'muse',
  models: [
    { alias: 'opus-agy', id: 'claude-opus-5-5', kind: 'agy', options: effort(['low', 'medium', 'high'], 'medium') },
    { alias: 'opus', id: 'claude-opus-5-5', kind: 'claude', options: effort(['low', 'medium', 'high'], 'medium') },
    { alias: 'sonnet', id: 'claude-sonnet-5-5', kind: 'claude', options: effort(['low', 'medium', 'high'], 'medium') },
    { alias: 'astra', id: 'gpt-6-astra', kind: 'codex', options: effort(['low', 'medium', 'high', 'max'], 'medium') },
    { alias: 'luna', id: 'gpt-6-luna', kind: 'codex', options: effort(['low', 'medium', 'high', 'max'], 'max') },
    { alias: 'deepseek', id: 'deepseek-flash[1m]', kind: 'deepseek', options: effort(['low', 'medium', 'high', 'max'], 'max') },
    { alias: 'argon', id: 'gemini-4-argon', kind: 'gemini', options: effort(['low', 'medium', 'high'], 'high') },
    { alias: 'glm', id: 'z-ai/glm-5.2', kind: 'goose', options: effort(['low', 'medium', 'high'], 'medium') },
    { alias: 'muse', id: 'muse-spark-1.3-contributor', kind: 'muse', options: effort(['low', 'medium', 'high', 'max'], 'max') },
  ],
}

// The help text as the delegate handler assembles it (mcp-server/fleet-tools.mjs,
// `if (args.help)`), from the same model formatter. The machines line is the
// one the testing server answered on 2026-11-15 (fleet-tools.mjs needs a daemon
// config to import, so its machines formatter is not called here).
const HELP = `${formatSpawnModelSummary(CATALOG, { showOptions: true, markdown: true })}\n\nDefault: ${CATALOG.defaultAlias}` +
  `\nPermission profiles: app-dev, writer\nMachines: mini:testing` +
  '\nMint targets your own machine by default; an operator sets spawn_machine_id per minter.'
const TS = '2026-11-15T01:00:00.000Z'

const RENDER_CTX = {
  agentLabel: id => id,
  getNickClass: () => '',
  getAgents: () => [],
  getTasks: () => [],
  renderMarkdown: html => marked.parse(normalizeChatDisplayMathDelimiters(html), { breaks: true }),
  langFromFilePath: () => '',
  highlightSyntax: code => code,
  preambleMacros: {},
  // Below the help's line count, so an unfolded block is not merely short.
  foldHeights: { toolMarkdown: 4 },
}

// --- Each harness's own record of the call and its result -------------------

function claudeEvents(input, resultText) {
  return createActivityExtractor().extractActivityEvents([
    parseSessionRecord({ type: 'assistant', timestamp: TS, message: { content: [{ type: 'tool_use', name: 'mcp__tlda__delegate', id: 'toolu_delegate_help', input }] } }),
    parseSessionRecord({ type: 'user', timestamp: TS, message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_delegate_help', content: [{ type: 'text', text: resultText }] }] } }),
  ])
}

function codexEvents(input, resultText) {
  const record = parseCodexRecord({
    timestamp: TS,
    type: 'event_msg',
    payload: {
      type: 'item_completed',
      turn_id: 'turn-1',
      item: { type: 'McpToolCall', id: 'call_delegate_help', server: 'tlda', tool: 'delegate', arguments: input, status: 'completed', result: { content: [{ type: 'text', text: resultText }] } },
    },
  })
  return createActivityExtractor().extractActivityEvents([record])
}

function varint(n) {
  const out = []
  let v = BigInt(n)
  do {
    let byte = Number(v & 0x7fn)
    v >>= 7n
    if (v) byte |= 0x80
    out.push(byte)
  } while (v)
  return Buffer.from(out)
}
const lenField = (field, value) => {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8')
  return Buffer.concat([varint((field << 3) | 2), varint(bytes.length), bytes])
}
const intField = (field, value) => Buffer.concat([varint(field << 3), varint(value)])

// An Antigravity tool step: field 5.4 is the call (id, name, JSON arguments),
// 140.2.1 the result text with agy's timing preamble.
function agyEvents(input, resultText) {
  const call = lenField(4, Buffer.concat([
    lenField(1, 'call_771201'),
    lenField(2, 'call_mcp_tool'),
    lenField(3, JSON.stringify({ ServerName: 'tlda', ToolName: 'delegate', Arguments: input, toolSummary: 'List delegation choices' })),
  ]))
  const stamp = lenField(1, Buffer.concat([intField(1, 1794704400), intField(2, 0)]))
  const result = lenField(140, lenField(2, lenField(1,
    `Created At: 2026-11-15T01:00:00Z\nCompleted At: 2026-11-15T01:00:01Z\n\n${resultText}`)))
  const payload = Buffer.concat([intField(1, 132), intField(4, 3), lenField(5, Buffer.concat([stamp, call])), result])
  return agyStepEvents({ idx: 7, step_type: 132, status: 3, step_payload: payload }, () => false, () => TS)
}

function gooseEvents(input, resultText) {
  return gooseMessageEvents({
    created_timestamp: 1794704400,
    content_json: JSON.stringify([
      { type: 'toolRequest', id: 'goose_delegate_help', toolCall: { status: 'success', value: { name: 'tlda__delegate', arguments: input } } },
      { type: 'toolResponse', id: 'goose_delegate_help', toolResult: { status: 'success', value: [{ type: 'text', text: resultText }] } },
    ]),
  }, () => false)
}

function daemonEvents(input, resultText) {
  return daemonExtractActivityEvents([
    { type: 'assistant', timestamp: TS, blocks: [{ type: 'tool_use', name: 'mcp__tlda__delegate', id: 'toolu_daemon_help', input }] },
    { type: 'user', timestamp: TS, blocks: [{ type: 'tool_result', id: 'toolu_daemon_help', text: resultText }] },
  ])
}

const PRODUCERS = {
  'Claude JSONL': claudeEvents,
  'Codex rollout': codexEvents,
  'Antigravity call_mcp_tool': agyEvents,
  'Goose session row': gooseEvents,
  'daemon activity-events': daemonEvents,
}

// --- The trip ----------------------------------------------------------------

function cross(evt) {
  const message = JSON.parse(JSON.stringify(activityEventMessage('fleet:delegate-help-wire', evt)))
  const record = buildDaemonActivityRecord(message)
  // What a subscriber receives back from the store: metadata as stored JSON.
  const stored = JSON.parse(JSON.stringify({ ...record, id: 1, metadata: JSON.stringify(record.metadata) }))
  return { message, record, item: convertChatEvent(stored) }
}

// A Claude call emits two rows under one correlation id: the call (which
// carries a pretty result) and then its completion (which carries the outcome
// line). The help card is drawn from the row with the result; the task id is
// read from the completion.
function delegateEvent(events, { completion = false } = {}) {
  const delegates = events.filter(e => /(?:^|\/)delegate$/.test(e.tool))
  const evt = completion ? delegates.at(-1) : (delegates.find(e => e.prettyResult) || delegates[0])
  assert.ok(evt, `no delegate activity among ${JSON.stringify(events.map(e => e.tool))}`)
  return evt
}

for (const [name, produce] of Object.entries(PRODUCERS)) {
  test(`${name}: delegate(help: true) reaches the browser as every delegation choice`, () => {
    const evt = delegateEvent(produce({ help: true }, HELP))
    assert.equal(evt.prettyResult, HELP, 'the extractor carries the whole help result')

    const { message, record, item } = cross(evt)
    assert.equal(message.prettyResult, HELP, 'the daemon message carries it')
    assert.equal(record.metadata.prettyResult, HELP, 'ingest keeps it')
    assert.equal(item._prettyResult, HELP, 'the browser item has it')

    const document = new JSDOM(renderActivityGroup([item], RENDER_CTX)).window.document
    const block = document.querySelector('.tool-pretty-markdown')
    assert.ok(block, 'drawn as a pretty markdown block, not the one-line fallback')
    const groups = [...block.querySelectorAll('p')].slice(0, -1)
    assert.deepEqual(groups.map(p => p.firstElementChild?.textContent), HARNESSES)
    const rows = group => [...group.childNodes].map(node => node.nodeName === 'BR' ? '\n' : node.textContent).join('').split('\n')
    assert.deepEqual(rows(groups[1]), [
      'claude · effort low|medium|high · default medium',
      'opus → claude-opus-5-5',
      'sonnet → claude-sonnet-5-5',
    ])
    assert.deepEqual(rows(groups[2]), [
      'codex',
      'astra → gpt-6-astra · effort low|medium|high|max · default medium',
      'luna → gpt-6-luna · effort low|medium|high|max · default max',
    ])
    assert.equal(block.querySelector('.code-block-lang'), null)
    assert.equal(block.querySelector('.fold-body')?.classList.contains('code-collapsed'), false, 'not folded')
    assert.equal(block.querySelector('.code-block-toggle'), null, 'no show-all control')
    assert.ok(block.textContent.includes('deepseek → deepseek-flash[1m]'))
    assert.ok(block.textContent.includes('Default: muse'))
    assert.ok(block.textContent.includes('Permission profiles: app-dev, writer'))
    assert.ok(block.textContent.includes('Machines: mini:testing'))
    assert.ok(block.textContent.includes('Mint targets your own machine'))
    assert.equal(document.querySelectorAll('.tool-detail').length, 0, 'the first line is not repeated as a digest')
  })

  test(`${name}: an ordinary delegation's result does not cross`, () => {
    const receipt = 'Delegated to page-scribe [fleet:7340-mw9o6fq2]: Fix the figure caption'
    const events = produce({ agent: 'page-scribe', file: 'brief.md', selector: 'brief' }, receipt)
    delegateEvent(events)
    for (const evt of events) assert.equal(cross(evt).record.metadata.prettyResult, undefined)
  })
}

// A delegation by file names no task in its arguments; its card reads the task
// its result names. Ordinary delegations carry no prettyResult, so the id comes
// from the result's outcome line.
for (const [name, produce] of Object.entries({ 'Claude JSONL': claudeEvents, 'Codex rollout': codexEvents, 'Antigravity call_mcp_tool': agyEvents })) {
  test(`${name}: an ordinary delegation keeps the task id its result names`, () => {
    const receipt = 'Delegated to page-scribe [fleet:7340-mw9o6fq2]: Fix the figure caption'
    const events = produce({ agent: 'page-scribe', file: 'brief.md', selector: 'brief' }, receipt)
    assert.ok(events.every(e => e.prettyResult === undefined), 'not extracted for an ordinary delegation')
    const evt = delegateEvent(events, { completion: true })
    const { record } = cross(evt)
    assert.equal(record.metadata.resultTaskId, 'fleet:7340-mw9o6fq2')
  })
}

// A mint's receipt can follow warning lines; the receipt line is still found.
test('Claude JSONL: a mint by file keeps the task id its receipt names', () => {
  const receipt = 'warning: model alias argon is unverified\nMinted nsw-calc-argon and delegated [fleet:7340-mw9o6fq2] to fleet:734068af: Redesign\nmint_mailbox_id: m1'
  const events = claudeEvents({ mint: { name: 'nsw-calc-argon' }, file: 'brief.md', selector: 'brief' }, receipt)
  assert.ok(events.every(e => e.prettyResult === undefined))
  const evt = delegateEvent(events, { completion: true })
  const { record } = cross(evt)
  assert.equal(record.metadata.resultTaskId, 'fleet:7340-mw9o6fq2')
  assert.equal(record.metadata.prettyResult, undefined)
})

// Arbitrary output that merely mentions a task id is not an outcome line.
test('Claude JSONL: other output naming a task id is not kept as an outcome line', () => {
  const events = createActivityExtractor().extractActivityEvents([
    parseSessionRecord({ type: 'assistant', timestamp: TS, message: { content: [{ type: 'tool_use', name: 'Bash', id: 'toolu_bash', input: { command: 'grep fleet log' } }] } }),
    parseSessionRecord({ type: 'user', timestamp: TS, message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_bash', content: 'Delegated to x [fleet:7340-mw9o6fq2] was logged' }] } }),
  ])
  for (const evt of events) assert.equal(evt.result?.line, undefined)
})
