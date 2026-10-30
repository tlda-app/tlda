import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import test, { after } from 'node:test'
import { withOutputOption, withToolOutput } from './lib/tool-output.mjs'
import { SOURCE_TOOL, VIEW_TOOL } from './lib/document-tools.mjs'
import { createDocumentReader } from './lib/document-reader.mjs'
import * as deck from './lib/deck-capture.mjs'

const dir = mkdtempSync(path.join(tmpdir(), 'output-dispatch-'))
process.env.TLDA_CONFIG_DIR = dir
process.env.TLDA_ENV = 'output-test'
process.env.FLEET_ID = 'fleet:reader'
process.env.TLDA_TOKEN_AGENT = 'output-test-token'
writeFileSync(path.join(dir, 'daemon.yaml'), 'environments:\n  default: output-test\n  values:\n    output-test:\n      database: http://127.0.0.1:1\n      store: http://127.0.0.1:1\n      licenseKey: ""\n')
writeFileSync(path.join(dir, 'server.yaml'), JSON.stringify({ tokenGating: true, tokensFromEnvironmentOnly: true }))
after(() => rmSync(dir, { recursive: true, force: true }))
const { getFleetTools, handleFleetTool, __setFleetTransportForTest } = await import('./fleet-tools.mjs')
const event = { id: 12, type: 'chat', from_id: 'fleet:reader', recipients: ['fleet:reader'], timestamp: '2026-01-01T00:00:00Z', text: 'Accepted — café\r\n  exact text  ', metadata: {} }
__setFleetTransportForTest({ ephemeral: async (operation, params) => {
  if (operation === 'event-by-id') return { event }
  if (operation === 'fleet-search') return { results: [{ ...event, source: 'fleet' }] }
  if (operation === 'store-agents-by-ids') return params.ids.map(id => ({ id, friendly_name: 'reader' }))
  if (operation === 'resolve-agent') return { agent: { id: params.agent, friendly_name: 'reader' } }
  if (operation === 'my-task') return { messages: [{ ...event, from: event.from_id }], counts: { total: 1 } }
  if (operation === 'tasks-page') return { tasks: [], total: 0 }
  if (operation === 'subscriptions') return []
  if (operation === 'active-task-by-agent') return { task: null }
  throw new Error(`unexpected transport operation ${operation}`)
}, durable: async () => { throw new Error('unexpected mutation') } })
const originalFetch = globalThis.fetch
globalThis.fetch = async url => {
  const pathname = new URL(url).pathname
  if (pathname === '/api/fleet-table') return Response.json({ agents: [], totals: { awake: 0, hibernating: 0, dead: 0, total: 0 } })
  if (pathname === '/api/fleet/viewing') return Response.json({ doc: 'paper', sourceFiles: ['paper.md'] })
  if (pathname === '/api/capture-pane') return Response.json({ pane: event.text })
  throw new Error(`unexpected HTTP request ${url}`)
}
after(() => { globalThis.fetch = originalFetch })

// Exercise the registered handler and catalog, without starting a production
// listener or contacting a live fleet. Only server/storage boundaries are supplied.
const source = readFileSync(new URL('./index.mjs', import.meta.url), 'utf8')
let dispatch
const reader = createDocumentReader({ serverFetch: async url => url.includes('/source/') ? event.text : { mainFile: 'paper.md' } })
const states = [1, 2].map(frame => ({ slideIndex: 1, frame, totalFrames: 2, title: 'Accepted text', slideId: 'accepted', text: event.text }))
const context = vm.createContext({
  withOutputOption, withToolOutput, SOURCE_TOOL, VIEW_TOOL, getFleetTools,
  CallToolRequestSchema: {}, server: { setRequestHandler: (_, handler) => { dispatch = handler } },
  noteClientRequest() {}, educationGate: async () => null, TOOLS_NEEDING_BUILD: new Set(),
  documentReader: reader, handleFleetTool, getActiveEnvName: () => 'output-test',
  listAnnotations: async () => ({ annotations: [] }), collectDrawnShapes: async () => [],
  resolveDeckForRead: async () => ({ deckFile: 'deck.html', deckHtml: '<section>text</section>', slides: [{ index: 0, frames: 1, title: 'Accepted text', id: 'accepted' }] }),
  ...deck, CONFIG_DIR: dir, PROJECT_ROOT: path.resolve(import.meta.dirname, '..'),
  runDeckRead: async () => deck.assembleDeckReadBlocks({ states, manifest: { artifactId: 'a'.repeat(64), capturedAt: event.timestamp }, pngBytesFor: () => Buffer.from('png') }),
})
vm.runInContext(source.slice(source.indexOf('const listTools ='), source.indexOf('// Track last ping')) + '\nglobalThis.catalog = listTools();', context)
vm.runInContext(source.slice(source.indexOf('function toPreparedBlock('), source.indexOf('// PNG bytes for one captured state')), context)
vm.runInContext(source.slice(source.indexOf('server.setRequestHandler(CallToolRequestSchema'), source.indexOf('// Run synctex lookup')), context)

test('every advertised local tool exposes the shared output option', () => {
  assert.ok(context.catalog.tools.length > 25)
  for (const tool of context.catalog.tools) assert.equal(tool.inputSchema.properties.output.type, 'string', tool.name)
})

for (const [name, args] of [
  ['thread', { message_id: 12 }], ['search', { query: 'Accepted' }], ['inbox', { peek: true }],
  ['tasks', {}], ['ref', { project: 'paper' }], ['annotations', { project: 'paper' }],
  ['roster', {}], ['viewer', {}], ['terminal', { agent: 'fleet:reader' }], ['subscription', {}],
  ['deck_overview', { project: 'deck' }], ['deck_read', { project: 'deck', range: '1' }],
]) test(`${name}: dispatched file bytes equal context, and failed writes refuse`, async () => {
  const call = output => dispatch({ params: { name, arguments: { ...args, ...(output === undefined ? {} : { output }) } } })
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
