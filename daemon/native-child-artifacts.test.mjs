import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'
import test from 'node:test'

// Point at main for the regression counterfactual, using the same command and
// assertions against its real descriptor and artifact wiring.
const sourceRoot = process.env.TLDA_NATIVE_ARTIFACT_TEST_ROOT || path.resolve(import.meta.dirname, '..')
const load = relative => import(pathToFileURL(path.join(sourceRoot, relative)))
const { createJsonlIngestor } = await load('daemon/jsonl-ingestor.mjs')
const { createLocalArtifacts } = await load('daemon/local-artifacts.mjs')
const { resolveActivityFileLinks, buildDaemonActivityRecord } = await load('server/lib/daemon-activity-ingest.mjs')
const { daemonEventFailureIncident } = await load('server/lib/daemon-event-failures.mjs')
const daemon = fs.readFileSync(path.join(sourceRoot, 'bin/fleet-daemon.mjs'), 'utf8')
const wiring = daemon.slice(daemon.indexOf('const localArtifacts ='), daemon.indexOf('const shadowMirror ='))

test('native report upload resolves the observed child cwd, preserves authorship and ignores event cwd', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-artifacts-'))
  const transcripts = path.join(root, 'transcripts')
  const childCwd = path.join(root, 'child')
  const parentCwd = path.join(root, 'parent')
  for (const dir of [transcripts, childCwd, parentCwd]) fs.mkdirSync(dir)
  fs.writeFileSync(path.join(childCwd, 'report.txt'), 'child report bytes')
  fs.writeFileSync(path.join(parentCwd, 'report.txt'), 'parent lookalike bytes')
  const cases = [
    ['codex', 'own', childCwd], ['codex', 'shared', null],
    ['claude', 'isolated', childCwd], ['claude', 'unknown', null],
    ['codex', 'invalid', 'relative/unsafe'],
  ]
  for (const [kind, id, cwd] of cases) {
    const record = kind === 'codex'
      ? { type: 'session_meta', payload: { id, parent_thread_id: 'parent-session', thread_source: 'subagent', agent_nickname: id, cwd } }
      : { type: 'user', isSidechain: true, agentId: id, sessionId: 'parent-session', cwd }
    fs.writeFileSync(path.join(transcripts, `${kind === 'codex' ? 'rollout' : 'agent'}-${id}.jsonl`), JSON.stringify(record) + '\n')
  }
  const cursorsFile = path.join(root, 'cursors.json')
  fs.writeFileSync(cursorsFile, JSON.stringify({ 'parent-session': { owner: { state: 'mine', daemon_key: 'test:test', fleet_id: 'fleet:parent' } } }))
  let parentBinding = { cwd: parentCwd }
  const permissionLedger = { get: id => id === 'fleet:parent' ? parentBinding : null }
  const ingestor = createJsonlIngestor({
    configDir: root, cursorsFile, projectsDir: transcripts, daemonDir: path.join(sourceRoot, 'daemon'),
    jsonlTranscriptRoots: [transcripts], permissionLedger,
    log: { info() {}, warn() {}, error() {} }, sendMsg() {},
    sendMsgWithReply: async msg => ({ agent: { id: `fleet:${msg.child_name}`, parent_agent_id: msg.parent_agent_id } }),
    isConnected: () => true, isServerReady: () => true, getAgents: () => [],
    listSessions: async () => ({ sessions: [] }), selectAgentKind: async () => 'codex',
    harnessAdapters: Object.fromEntries(['codex', 'claude'].map(kind => [kind, { activity: { kind, terminalChat: false, backfillSearch: false } }])),
    bufferActivity() {}, daemonKey: 'test:test', machineId: 'test', envName: 'test',
    forkProcess() { const child = new EventEmitter(); child.send = () => {}; child.kill = () => child.emit('exit', 0, null); return child },
    watchTree() { const watcher = new EventEmitter(); watcher.close = () => {}; return watcher },
  })
  const uploads = []
  const server = createServer(async (req, res) => {
    assert.equal(req.url, '/api/upload')
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    uploads.push(Buffer.concat(chunks).toString())
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ url: '/api/file?path=%2Fuploads%2Freport.txt' }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { ingestor.shutdown(); await new Promise(resolve => server.close(resolve)); fs.rmSync(root, { recursive: true, force: true }) })
  const url = `http://127.0.0.1:${server.address().port}`
  const artifacts = new Function('createLocalArtifacts', 'permissionLedger', 'jsonlIngestor', 'getDaemonStoreUrl', 'getDaemonFleetServerUrl', `${wiring}; return localArtifacts`)(createLocalArtifacts, permissionLedger, ingestor, () => url, () => url)
  const rechat = artifacts.handlers.rechat
  await assert.rejects(rechat({ agent_id: 'fleet:own', text: '[report](report.txt)', cwd: childCwd }), /cwd unavailable/, 'unobserved children cannot select a directory')
  await ingestor.sync([])
  for (const id of ['own', 'isolated']) {
    const event = await resolveActivityFileLinks({ agent_id: `fleet:${id}`, tool: '_text', arg: '[report](./report.txt) finished.', cwd: parentCwd }, rechat)
    assert.equal(uploads.at(-1), 'child report bytes')
    assert.equal(event.inlineAttachments[0].path, path.join(childCwd, 'report.txt'))
    assert.match(event.inlineAttachments[0].url, /api\/file/)
    const record = buildDaemonActivityRecord(event)
    assert.equal(record.from, `fleet:${id}`)
    assert.match(record.text, /finished/)
  }
  await rechat({ agent_id: 'fleet:shared', text: '[report](report.txt)', cwd: childCwd })
  assert.equal(uploads.at(-1), 'parent lookalike bytes')
  parentBinding = null
  await assert.rejects(rechat({ agent_id: 'fleet:shared', text: '[report](report.txt)', cwd: childCwd }), /cwd unavailable/)
  for (const id of ['unknown', 'invalid', 'unregistered']) {
    await assert.rejects(rechat({ agent_id: `fleet:${id}`, text: '[report](report.txt)', cwd: childCwd }), /cwd unavailable/)
  }
  // Retiring tails must not erase the already-observed child's directory.
  ingestor.teardown()
  await rechat({ agent_id: 'fleet:own', text: '[report](report.txt)' })
  assert.equal(uploads.at(-1), 'child report bytes')
})

test('attachment incident describes stored text and no retry, while failed writes retain their retry wording', () => {
  const msg = { type: 'activity-event', agent_id: 'fleet:child', ts: '2026-01-01T00:00:00Z' }
  const incident = daemonEventFailureIncident(msg, 'activity-file-upload', new Error('cwd unavailable'))
  assert.match(incident.impact, /text was stored/)
  assert.match(incident.impact, /attachment was not produced/)
  assert.match(incident.impact, /does not trigger a retry/)
  assert.doesNotMatch(incident.impact, /broker redelivers/)
  assert.match(daemonEventFailureIncident(msg, 'activity-write', new Error('write failed')).impact, /broker redelivers/)
})

test('the server reports the handled upload failure only after storing text; a failed write still throws', async () => {
  const server = fs.readFileSync(path.join(sourceRoot, 'server/unified-server.mjs'), 'utf8')
  const upload = server.indexOf('      let resolvedMessage = msg')
  const block = server.slice(server.lastIndexOf('    try {', upload), server.indexOf('    if (!historical) await checkQualifications', upload))
  const makeHandler = new Function('fleetStore', 'resolveActivityFileLinks', 'buildDaemonActivityRecord', 'reportDaemonEventFailure', `
    const msg = { agent_id: 'fleet:child', tool: '_text', arg: 'Retained report' };
    const agent_id = msg.agent_id, tool = msg.tool, serverReceivedAtMs = Date.now();
    const configuredAgentPreambleRef = () => null;
    const measureHotOp = (_name, _detail, run) => run();
    const ws = { _daemonKey: 'test:test' }, sendDaemonDurable = () => {};
    return async () => { ${block} };
  `)
  const order = []
  let failWrite = false
  const handler = makeHandler({ share: async record => {
    assert.equal(record.text, 'Retained report')
    if (failWrite) throw new Error('store unavailable')
    order.push('stored')
  } }, async () => { throw new Error('upload unavailable') }, buildDaemonActivityRecord,
  async (_msg, operation) => { order.push(operation) })
  await handler()
  assert.deepEqual(order, ['stored', 'activity-file-upload'])
  order.length = 0
  failWrite = true
  await assert.rejects(handler(), /store unavailable/)
  assert.deepEqual(order, ['activity-write'])
})
