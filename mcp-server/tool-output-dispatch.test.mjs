import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import test, { after } from 'node:test'
import { withOutputOption, withToolOutput } from './lib/tool-output.mjs'
import { ATTEND_TOOL, REHEARSE_TOOL, SOURCE_TOOL, TEX_OUTLINE_TOOL, VIEW_TOOL } from './lib/document-tools.mjs'
import { requestTexOutline } from '../cli/lib/tex-outline.mjs'
import { createDocumentReader } from './lib/document-reader.mjs'
import { pendingViewsFor } from './lib/view-result.mjs'
import * as deck from './lib/deck-capture.mjs'
import { operationMailboxStartedResult } from '../shared/operation-mailbox.mjs'
import { resolveMarkdownSelectorBody } from './lib/markdown-selector-body.mjs'

const dir = mkdtempSync(path.join(tmpdir(), 'output-dispatch-'))
process.env.TLDA_CONFIG_DIR = dir
process.env.TLDA_ENV = 'output-test'
process.env.FLEET_ID = 'fleet:reader'
process.env.FLEET_HARNESS = 'claude'
process.env.TLDA_TOKEN_AGENT = 'output-test-token'
writeFileSync(path.join(dir, 'daemon.yaml'), 'environments:\n  default: output-test\n  values:\n    output-test:\n      database: http://127.0.0.1:1\n      store: http://127.0.0.1:1\n      licenseKey: ""\n')
writeFileSync(path.join(dir, 'server.yaml'), JSON.stringify({ tokenGating: true, tokensFromEnvironmentOnly: true }))
after(() => rmSync(dir, { recursive: true, force: true }))
const { getFleetTools, handleFleetTool, __setFleetTransportForTest, __closeFleetChannelForTest, formatInboxText, formatInboxContent, inboxViewForArgs } = await import('./fleet-tools.mjs')
const { ledger } = await import('./identity.mjs')
const originalUpsertAgent = ledger.upsertAgent
ledger.upsertAgent = () => {}
after(() => { ledger.upsertAgent = originalUpsertAgent; __closeFleetChannelForTest() })
const event = { id: 12, type: 'chat', from_id: 'fleet:reader', recipients: ['fleet:reader'], timestamp: '2026-01-01T00:00:00Z', text: 'Accepted — café\r\n  exact text  ', metadata: {} }
let unread = true
let acknowledgments = 0
let acknowledgeCheck = () => {}
__setFleetTransportForTest({ ephemeral: async (operation, params) => {
  if (operation === 'event-by-id') return { event }
  if (operation === 'fleet-search') return { results: [{ ...event, source: 'fleet' }] }
  if (operation === 'store-agents-by-ids') return params.ids.map(id => ({ id, friendly_name: 'reader' }))
  if (operation === 'resolve-agent') return { agent: { id: params.agent, friendly_name: 'reader' } }
  if (operation === 'my-task') return { messages: unread ? [{ ...event, from: event.from_id }] : [], counts: { total: unread ? 1 : 0 } }
  if (operation === 'ack-inbox') { acknowledgeCheck(); acknowledgments++; unread = false; return { ok: true, event_ids: params.event_ids } }
  if (operation === 'chat-plan') return { ok: true, events: [{ ...event, metadata: { chat_marks: [{ id: 'mark', status: 'live', quote: 'Accepted', start: 0, end: 8, slide: { deck: 'deck', id: 'accepted' } }] } }] }
  if (operation === 'spawn-mailbox') return { status: 'ready', mailbox_id: params.mailbox_id, agent_id: 'fleet:reader' }
  if (operation === 'cloud-launch') return { name: 'reader', agent_id: 'fleet:reader', session_url: 'https://example.test/session' }
  if (operation === 'task-by-id') return { task: { id: 'task', agent: 'fleet:reader' } }
  if (operation === 'tasks-page') return { tasks: [], total: 0 }
  if (operation === 'subscriptions') return []
  if (operation === 'active-task-by-agent') return { task: null }
  throw new Error(`unexpected transport operation ${operation}`)
}, durable: async (operation, params) => {
  if (operation === 'chat-mark') return { ok: true, marks: [{ id: 'mark', status: 'live', quote: 'Accepted' }] }
  if (operation === 'lecture-recording-proposal') return { startMs: params.start_ms, endMs: params.end_ms, proposedBy: 'fleet:reader' }
  if (operation === 'interrupt') return { stopped: true, agent: params.agent }
  if (operation === 'task-append') return { ok: true, task_id: params.task_id, event_id: 13 }
  if (['timer-cancel', 'inbox-status', 'rename', 'hibernate-session'].includes(operation)) return { ok: true }
  if (operation === 'report-close') return { ok: true, task: { description: 'Read accepted text' } }
  if (operation === 'login') return { agent: { id: 'fleet:reader', friendly_name: 'reader' } }
  if (operation === 'amend') return { ok: true, id: 12 }
  throw new Error(`unexpected mutation ${operation}`)
} })
const originalFetch = globalThis.fetch
globalThis.fetch = async url => {
  const pathname = new URL(url).pathname
  if (pathname === '/api/fleet-table') return Response.json({ agents: [], totals: { awake: 0, hibernating: 0, dead: 0, total: 0 } })
  if (pathname === '/api/fleet/viewing') return Response.json({ doc: 'paper', sourceFiles: ['paper.md'] })
  if (pathname === '/api/capture-pane') return Response.json({ pane: event.text })
  if (pathname === '/api/health') return Response.json({ machines: [] })
  if (pathname.startsWith('/api/education/dismiss/')) return Response.json({ dismissed: [] })
  if (pathname.startsWith('/api/agents/')) return Response.json({ id: 'fleet:reader', cwd: dir, metadata: {} })
  throw new Error(`unexpected HTTP request ${url}`)
}
after(() => { globalThis.fetch = originalFetch })

// Exercise the registered handler and catalog, without starting a production
// listener or contacting a live fleet. Only server/storage boundaries are supplied.
const source = readFileSync(new URL('./index.mjs', import.meta.url), 'utf8')
let dispatch
const reader = createDocumentReader({ serverFetch: async url => url.includes('/source/') ? event.text : { mainFile: 'paper.md', documentRoots: ['paper.md'] } })
const states = [1, 2].map(frame => ({ slideIndex: 1, frame, totalFrames: 2, title: 'Accepted text', slideId: 'accepted', text: event.text }))
const context = vm.createContext({
  withOutputOption, withToolOutput, SOURCE_TOOL, TEX_OUTLINE_TOOL, VIEW_TOOL, REHEARSE_TOOL, ATTEND_TOOL, getFleetTools,
  requestTexOutline, _tldaFetch: async () => ({ markdown: '# Example {#h1 .locked}\n' }), TLDA_SERVER: 'http://example.test', TLDA_TOKEN: null,
  CallToolRequestSchema: {}, server: { setRequestHandler: (_, handler) => { dispatch = handler } },
  noteClientRequest() {}, educationGate: async () => null, TOOLS_NEEDING_BUILD: new Set(),
  documentReader: reader, handleFleetTool, pendingViewsFor, activeAgentId: () => 'fleet:reader',
  // rehearse/attend behaviour is covered in lib/deck-rehearsal.test.mjs; here only dispatch parity.
  deckRehearsal: {
    rehearse: async args => ({ content: [{ type: 'text', text: `rehearse ${args.action}` }, { type: 'image', data: 'cG5n', mimeType: 'image/png' }] }),
    attend: async args => ({ content: [{ type: 'text', text: `attend ${args.action}` }] }),
  }, getActiveEnvName: () => 'output-test',
  listAnnotations: async () => ({ annotations: [] }), collectDrawnShapes: async () => [],
  // Only the 'deck' project is a slide deck, as on a real server; a screenshot
  // of a deck is refused (the canvas cannot draw slides), so 'paper' is not one.
  resolveDeckForRead: async (project, { version } = {}) => {
    if (project !== 'deck') throw new Error(`deck: project "${project}" has no slides deck page`)
    return { deckFile: 'deck.html', deckHtml: '<section>text</section>', buildId: version ? `shadow-${version}` : 'current',
      slides: [{ index: 0, frames: 1, title: 'Accepted text', id: 'accepted' }] }
  },
  ...deck, CONFIG_DIR: dir, PROJECT_ROOT: path.resolve(import.meta.dirname, '..'),
  runDeckRead: async () => deck.assembleDeckReadBlocks({ states, manifest: { artifactId: 'a'.repeat(64), capturedAt: event.timestamp }, pngBytesFor: () => Buffer.from('png') }),
  resolveMarkdownSelectorBody, operationMailboxStartedResult,
  TLDA_SYNC_SERVER: 'http://127.0.0.1:1',
  stageCard: async () => ({ ok: true, shapeId: 'card', title: 'Accepted text', url: 'https://example.test/card' }),
  addAnnotation: async () => ({ ok: true, shapeId: 'note', page: 1, x: 10, y: 20 }),
  validateRefs: () => [], formatRefWarnings: () => '', tagSearchNote: () => '',
  deleteAnnotation: async () => ({ ok: true, id: 'note' }),
  readSourceLookup: async () => ({}), sourceLookupFetchers: {},
  stageHighlight: async () => ({ ok: true, page: 1, shapeId: 'highlight' }),
  requireTeachingOperation: async () => {}, rebuildAcceptedRevisionAndWait: async () => ({ ok: true, revision: 'abc1234' }),
  startOperationMailbox: () => ({ id: 'mailbox:output-test', kind: 'screenshot', meta: {} }),
  broadcastSignalRest: async () => { throw new Error('capture worker stopped after receipt') },
  deliverOperationMailboxCompletion: () => {},
})
vm.runInContext(source.slice(source.indexOf('const listTools ='), source.indexOf('// Track last ping')) + '\nglobalThis.catalog = listTools();', context)
vm.runInContext(source.slice(source.indexOf('function toPreparedBlock('), source.indexOf('// PNG bytes for one captured state')), context)
vm.runInContext(source.slice(source.indexOf('server.setRequestHandler(CallToolRequestSchema'), source.indexOf('// Run synctex lookup')), context)

test('every advertised local tool exposes the shared output option', () => {
  assert.ok(context.catalog.tools.length > 25)
  for (const tool of context.catalog.tools) assert.equal(tool.inputSchema.properties.output.type, 'string', tool.name)
})

const toolCases = [
  ['thread', { message_id: 12 }], ['search', { query: 'Accepted' }], ['inbox', { peek: true }],
  ['tasks', {}], ['ref', { project: 'paper' }], ['annotations', { project: 'paper' }],
  ['tex_outline', { action: 'open', project: 'paper', file: 'main.tex' }],
  ['roster', {}], ['viewer', {}], ['terminal', { agent: 'fleet:reader' }], ['subscription', {}],
  ['chat_plan', { deck: 'deck' }], ['spawn-mailbox', { mailbox_id: 'mailbox:ready' }],
  ['screenshot', { project: 'paper' }], ['note', { project: 'paper', line: 1, text: 'Accepted' }],
  ['card', { project: 'paper', line: 1, from_project: 'deck' }], ['delete', { project: 'paper', id: 'note' }],
  ['draw', { project: 'paper', type: 'highlight', startLine: 1 }], ['rebuild_accepted_revision', { project: 'paper', revision: 'abc1234' }],
  ['chat_mark', { message_id: 12, quote: 'Accepted', status: 'live' }], ['dismiss', { reason: 'Not applicable' }],
  ['configuration', { status: 'available' }], ['label', { agent: 'fleet:reader', name: 'reader' }],
  ['lifecycle', { agent: 'fleet:reader', action: 'hibernate' }], ['interrupt', { agent: 'fleet:reader' }],
  ['task-append', { task_id: 'task', message: 'Accepted' }], ['timer', { cancel: 12 }],
  ['cloud_launch', { machine: 'test', name: 'reader', prompt: 'Read' }],
  ['report', { task_id: 'task', summary: 'Read accepted text.' }], ['delegate', { help: true }],
  ['propose_lecture_interval', { project: 'paper', recording_id: 'recording', start_ms: 0, end_ms: 1000 }],
  ['login', {}], ['chat', { amend_id: 12, message: 'Accepted' }],
  ['rehearse', { action: 'status', rehearsalId: 'deck-1' }], ['attend', { action: 'status', attendanceId: 'deck-1-att-1' }],
  ['region_transfer', { source_file: path.join(dir, 'source.md'), source_start_line: 1, source_end_line: 1, target_file: path.join(dir, 'target.md'), target_start_line: 1, target_end_line: 1, expected: 'before' }],
]
test('overview resolves the requested build and still defaults to the current build', async () => {
  for (const [version, expected] of [['abcdef1', 'shadow-abcdef1'], [undefined, 'current']]) {
    const result = await dispatch({ params: { name: 'view', arguments: { project: 'deck', overview: true, version } } })
    assert.equal(JSON.parse(result.content[0].text).buildId, expected)
  }
})

test('every advertised tool has a dispatch parity/failure case or the asynchronous view completion test', () => {
  assert.deepEqual([...toolCases.map(([name]) => name), 'view'].sort(), Array.from(context.catalog.tools, tool => tool.name).sort())
})
for (const [name, args] of toolCases) test(`${name}: dispatched file bytes equal context, and failed writes refuse`, async () => {
  const call = output => {
    if (name === 'region_transfer') { writeFileSync(args.source_file, 'Accepted\n'); writeFileSync(args.target_file, 'before\n') }
    return dispatch({ params: { name, arguments: { ...args, ...(output === undefined ? {} : { output }) } } })
  }
  const normal = await call()
  assert.ok(!normal.isError, JSON.stringify(normal))
  const expected = Buffer.from(normal.content.filter(block => block.type === 'text').map(block => block.text).join(''))
  assert.ok(expected.length)
  const explicit = await call('context')
  assert.deepEqual(JSON.parse(JSON.stringify(explicit)), JSON.parse(JSON.stringify(normal)))
  const destination = path.join(dir, `${name}.md`)
  const saved = await call(destination)
  assert.ok(!saved.isError, JSON.stringify(saved))
  assert.equal(saved.content[0].text, destination)
  assert.deepEqual(readFileSync(destination), expected)
  assert.deepEqual(JSON.parse(JSON.stringify(saved.content.filter(block => block.type !== 'text'))), JSON.parse(JSON.stringify(normal.content.filter(block => block.type !== 'text'))))
  const missing = path.join(dir, 'missing', `${name}.md`)
  const failure = await call(missing)
  assert.equal(failure.isError, true)
  assert.ok(failure.content[0].text.includes(missing))
  assert.match(failure.content[0].text, /ENOENT/)
  assert.equal(failure.content.length, 1)
})

test('default non-peek inbox leaves unread mail on write/rename failure and acknowledges only after a successful retry', async () => {
  const baseline = await dispatch({ params: { name: 'inbox', arguments: { peek: true } } })
  const expected = Buffer.from(baseline.content.filter(block => block.type === 'text').map(block => block.text).join(''))
  const destination = path.join(dir, 'retry-inbox.md')
  const directory = path.join(dir, 'is-directory')
  mkdirSync(directory)
  for (const output of [path.join(dir, 'missing', 'inbox.md'), directory]) {
    const failure = await dispatch({ params: { name: 'inbox', arguments: { output } } })
    assert.equal(failure.isError, true)
    assert.ok(failure.content[0].text.includes(output))
    assert.equal(unread, true)
    assert.equal(acknowledgments, 0)
  }
  acknowledgeCheck = () => assert.deepEqual(readFileSync(destination), expected, 'full bytes must exist at ACK time')
  const saved = await dispatch({ params: { name: 'inbox', arguments: { output: destination } } })
  assert.equal(saved.content[0].text, destination)
  assert.equal(unread, false)
  assert.equal(acknowledgments, 1)
  acknowledgeCheck = () => {}
  unread = true
  await dispatch({ params: { name: 'inbox', arguments: {} } })
  assert.equal(unread, false, 'default context mode still acknowledges normally')
})

test('explicit inbox environment preserves byte equality and delivery-before-ACK', async () => {
  unread = true
  const args = { env: 'output-test' }
  const baseline = await dispatch({ params: { name: 'inbox', arguments: { ...args, peek: true } } })
  const expected = Buffer.from(baseline.content.filter(block => block.type === 'text').map(block => block.text).join(''))
  const destination = path.join(dir, 'env-inbox.md')
  const before = acknowledgments
  const failure = await dispatch({ params: { name: 'inbox', arguments: { ...args, output: path.join(dir, 'missing', 'env.md') } } })
  assert.equal(failure.isError, true)
  assert.equal(acknowledgments, before)
  assert.equal(unread, true)
  acknowledgeCheck = () => assert.deepEqual(readFileSync(destination), expected)
  const saved = await dispatch({ params: { name: 'inbox', arguments: { ...args, output: destination } } })
  assert.equal(saved.content[0].text, destination)
  assert.equal(unread, false)
  acknowledgeCheck = () => {}
})

test('an ACK failure after saving reports the saved path and keeps the original text on disk', async () => {
  unread = true
  const destination = path.join(dir, 'ack-failed.md')
  acknowledgeCheck = () => { throw new Error('ACK transport unavailable') }
  const result = await dispatch({ params: { name: 'inbox', arguments: { output: destination } } })
  assert.ok(result.content[0].text.startsWith(destination))
  assert.match(result.content[0].text, /ACK transport unavailable/)
  assert.ok(readFileSync(destination, 'utf8').includes('Accepted'))
  assert.equal(unread, true)
  acknowledgeCheck = () => {}
})

test('native-child inbox persists before both ordinary and parent notification ACKs', async () => {
  const fleetSource = readFileSync(new URL('./fleet-tools.mjs', import.meta.url), 'utf8')
  const branch = fleetSource.slice(fleetSource.indexOf("  if (name === 'inbox') {"), fleetSource.indexOf('  // ---- configuration ----'))
  let pending = true
  const acks = []
  const destination = path.join(dir, 'native-inbox.md')
  const nativeContext = vm.createContext({
    process: { env: { FLEET_HARNESS: 'codex' } },
    inboxViewForArgs, formatInboxText, formatInboxContent, _inboxBriefSeen: new Map(),
    activeAgentId: () => 'fleet:child', activeNativeBinding: () => ({ child_agent_id: 'fleet:child' }), PARENT_AGENT_ID: 'fleet:parent',
    resolveInboxMessage: async message => ({ ...message, line: message.text }),
    resolveInboxChipTokens() {}, resolveTheoremRefs() {}, resolveInboxImages() {},
    mcpFleetTransport: { ephemeral: async (operation, params) => {
      if (operation === 'my-task') return { messages: pending ? [{ ...event, from: event.from_id }] : [], task: { id: 'native-task', description: 'Read the passage', message: 'The full task brief must survive a failed write.' } }
      assert.equal(operation, 'ack-inbox')
      assert.ok(readFileSync(destination, 'utf8').includes('Accepted'))
      acks.push(operation); pending = false
      return { event_ids: params.event_ids }
    } },
    sendFleetRequestAttempt: async operation => {
      assert.equal(operation, 'native-subagent-notification-ack')
      assert.ok(readFileSync(destination, 'utf8').includes('Accepted'))
      acks.push(operation)
    },
  })
  const inbox = vm.runInContext(`(async (name, args, context) => { ${branch} })`, nativeContext)
  const call = withToolOutput(request => inbox('inbox', request.params.arguments, { deliverToolOutput: request.deliverToolOutput }))
  const failed = await call({ params: { name: 'inbox', arguments: { output: path.join(dir, 'missing', 'native.md') } } })
  assert.equal(failed.isError, true)
  assert.equal(pending, true)
  assert.deepEqual(acks, [])
  assert.equal(nativeContext._inboxBriefSeen.has('native-task'), false)
  const saved = await call({ params: { name: 'inbox', arguments: { output: destination } } })
  assert.equal(saved.content[0].text, destination)
  assert.equal(pending, false)
  assert.match(readFileSync(destination, 'utf8'), /The full task brief must survive/)
  assert.equal(nativeContext._inboxBriefSeen.get('native-task'), 'The full task brief must survive a failed write.')
  assert.deepEqual(acks, ['ack-inbox', 'native-subagent-notification-ack'])
})

test('a screenshot of a slide deck is refused with the call that draws slides, not returned blank', async () => {
  const result = await dispatch({ params: { name: 'screenshot', arguments: { project: 'deck' } } })
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /cannot draw slides/)
  assert.match(result.content[0].text, /view\(\{ project: "deck"/)
})
