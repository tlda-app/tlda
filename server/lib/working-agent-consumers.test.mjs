import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import * as recipients from './build-card-recipients.mjs'

// Execute the installed caller bodies, replacing only their external store and
// transport boundaries. This catches a helper that is correct but unwired.
const source = readFileSync(new URL('../unified-server.mjs', import.meta.url), 'utf8')
const ast = ts.createSourceFile('server.mjs', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
function functionSource(name) {
  const node = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name)
  assert.ok(node, name)
  return node.getText(ast)
}
const start = source.indexOf('    // Address the card to the agent whose edit triggered this build')
const end = source.indexOf("\n  }\n  if (event?.type === 'scratch-build-failed'", start)
assert.ok(start > 0 && end > start)
const buildBody = source.slice(start, end)

function harness({ subscribers = ['fleet:watcher'], send, editedBy = null, human = false, diagnostic = true, tellFails = true } = {}) {
  const sent = []
  const notices = []
  const calls = []
  let clock = 1_000_000
  const agents = ['fleet:worker', 'fleet:watcher'].map(id => ({ id, route_daemon_key: 'machine:testing', runtime_status: { kind: 'ai', status: 'awake' } }))
  const context = vm.createContext({ ...recipients, console,
    fleetStore: {
      getAliveAgents: async () => agents,
      findAgent: async id => ({ id, human: id === 'fleet:human' }),
      chat: async (_from, to, text, metadata) => sent.push({ to, text, metadata }),
    },
    tldaFeedback: { subscribers: async () => subscribers },
    sendDaemonEphemeral: async (...args) => {
      calls.push(args)
      return send ? send(...args) : { outcomes: agents.map(({ id }) => ({ agentId: id, outcome: 'match' })) }
    },
    tellAppLane: async (text, metadata) => {
      notices.push({ text, metadata })
      if (tellFails) throw new Error('diagnostic refused')
      return { event_ids: [notices.length] }
    },
    docName: 'paper', editedBy, editorIsHuman: human,
    buildFailed: diagnostic ? 'failed' : null, mirrorFailed: null, katexError: null,
    errors: [], cardWarnings: [], lintFindings: [], figureFindings: [],
    cardText: 'build card', metadata: { type: 'build_result' }, hash: 'example', syncRefused: false, buildCancelled: false,
    noteUnattributedBuildCard: recipients.createUnattributedNotice({ now: () => clock }),
  })
  return { sent, notices, calls, context, later: ms => { clock += ms },
    build: () => vm.runInContext(`(async () => { ${buildBody} })()`, context),
    emit: (name, ...args) => vm.runInContext(`(${functionSource(name)})`, context)(...args),
  }
}

test('build sends subscribers and known saver without any lookup or diagnostic', async () => {
  const h = harness({ editedBy: 'fleet:saver', subscribers: ['fleet:watcher', 'fleet:human'] })
  await h.build()
  assert.deepEqual(h.sent.map(row => row.to), ['fleet:watcher', 'fleet:saver'])
  assert.equal(h.calls.length, 0)
  assert.equal(h.notices.length, 0)
})

test('build fallback sends each worker once, retains human-save behavior and success subscribers', async t => {
  t.mock.method(console, 'warn', () => {})
  for (const human of [false, true]) {
    const h = harness({ editedBy: human ? 'fleet:human' : null, human, diagnostic: false, subscribers: ['fleet:watcher', 'fleet:human'] })
    await h.build()
    assert.deepEqual(h.sent.map(row => row.to), ['fleet:watcher', 'fleet:human', 'fleet:worker'])
    assert.equal(h.calls.length, 1)
    assert.equal(h.notices.filter(row => row.metadata.type === 'build_unattributed').length, human ? 0 : 1)
  }
})

test('build sends known subscribers before lookup settles and diagnosis failure never suppresses them', async t => {
  t.mock.method(console, 'warn', () => {})
  let reject
  const h = harness({ send: () => new Promise((_resolve, fail) => { reject = fail }) })
  const done = h.build()
  for (let tick = 0; tick < 30 && !reject; tick++) await Promise.resolve()
  assert.equal(typeof reject, 'function', 'lookup reached the transport')
  assert.deepEqual(h.sent.map(row => row.to), ['fleet:watcher'])
  reject(new Error('old daemon: unknown op'))
  await done
  assert.equal(h.notices.length, 2)
  assert.ok(h.notices.every(row => !/none awake/.test(row.text)))
  assert.ok(h.notices.every(row => /incomplete/.test(row.text)))
})

test('build retains the six-hour unattributed gate when fallback is complete', async t => {
  t.mock.method(console, 'warn', () => {})
  const h = harness()
  await h.build()
  await h.build()
  assert.equal(h.notices.length, 1)
  assert.equal(h.sent.length, 4)
})

for (const human of [false, true]) {
  test(`repeated incomplete ${human ? 'human' : 'unknown'} saves share the six-hour project notice gate`, async () => {
    const h = harness({ editedBy: human ? 'fleet:human' : null, human, tellFails: false,
      send: async () => { throw new Error('unknown op: project-working-agents') },
    })
    const lookupNotices = () => h.notices.filter(row => row.metadata.type === 'working_agent_lookup_incomplete')
    await h.build()
    h.later(60_000)
    await h.build()
    assert.equal(lookupNotices().length, 1)
    assert.equal(h.notices.filter(row => row.metadata.type === 'build_unattributed').length, human ? 0 : 1)
    assert.equal(h.sent.length, 2, 'every subscriber card still arrives')
    assert.match(lookupNotices()[0].text, /incomplete/)
    h.later(6 * 60 * 60 * 1000 - 60_000)
    await h.build()
    assert.equal(lookupNotices().length, 2)
    assert.equal(h.sent.length, 3)
  })
}

test('repeated incomplete build reports remain throttled when diagnostic delivery fails and matches still receive cards', async t => {
  t.mock.method(console, 'warn', () => {})
  const h = harness({ human: true, editedBy: 'fleet:human', send: async () => ({ outcomes: [
    { agentId: 'fleet:worker', outcome: 'match' },
    { agentId: 'fleet:watcher', outcome: 'unresolved', reason: 'binding-unavailable' },
  ] }) })
  await h.build()
  await h.build()
  assert.equal(h.notices.length, 1)
  assert.deepEqual(h.sent.map(row => row.to), ['fleet:watcher', 'fleet:worker', 'fleet:watcher', 'fleet:worker'])
})

for (const name of ['emitKatexErrorCard', 'emitRuntimeErrorCard']) {
  test(`${name} keeps explicit subscribers and deduplicates confirmed workers`, async () => {
    const h = harness({ subscribers: ['fleet:watcher', 'fleet:human'] })
    await h.emit(name, 'paper', 'broken', 'page', 'runtime')
    assert.deepEqual(h.sent.map(row => row.to), ['fleet:watcher', 'fleet:human', 'fleet:worker'])
    assert.equal(h.calls.length, 1)
  })
  test(`${name} sends subscribers before unavailable lookup and contains diagnostic failure`, async t => {
    t.mock.method(console, 'warn', () => {})
    let reject
    const h = harness({ send: () => new Promise((_resolve, fail) => { reject = fail }) })
    const done = h.emit(name, 'paper', 'broken', 'page', 'runtime')
    for (let tick = 0; tick < 30 && !reject; tick++) await Promise.resolve()
    assert.equal(typeof reject, 'function', 'lookup reached the transport')
    assert.deepEqual(h.sent.map(row => row.to), ['fleet:watcher'])
    reject(new Error('daemon unavailable'))
    await done
    assert.equal(h.sent.length, 1)
    assert.equal(h.notices[0].metadata.type, 'working_agent_lookup_incomplete')
  })
  test(`${name} applies the existing project notice gate to repeated incomplete observations`, async () => {
    const h = harness({ tellFails: false, send: async () => { throw new Error('unknown op') } })
    await h.emit(name, 'paper', 'first error', 'page', 'runtime')
    h.later(60_000)
    await h.emit(name, 'paper', 'different error', 'page', 'runtime')
    assert.equal(h.sent.length, 2, 'distinct document error cards are preserved')
    assert.equal(h.notices.length, 1, 'lookup failure does not bypass the project cadence')
    h.later(6 * 60 * 60 * 1000)
    await h.emit(name, 'paper', 'third error', 'page', 'runtime')
    assert.equal(h.notices.length, 2)
  })
}

test('sync warning registration receives the same ephemeral transport', () => {
  assert.match(source, /createSyncWarningNotices\(\{\s*fleetStore,\s*sendDaemonEphemeral,/)
})

test('actual KaTeX fan-in retains its 24-hour dedup window', async () => {
  let at = 100
  const cards = []
  const context = vm.createContext({ console, Date: { now: () => at },
    katexSeen: new Map(), KATEX_DEDUPE_WINDOW_MS: 24 * 60 * 60 * 1000,
    katexDocName: () => 'paper',
    emitKatexErrorCard: async (...args) => cards.push(args),
  })
  vm.runInContext(functionSource('katexDedupeKey'), context)
  const record = vm.runInContext(`(${functionSource('recordKatexError')})`, context)
  const event = { data: { error: 'broken', url: '/docs/paper/chapter.html' } }
  record(event)
  record(event)
  assert.equal(cards.length, 1)
  at += 24 * 60 * 60 * 1000
  record(event)
  assert.equal(cards.length, 2)
})
