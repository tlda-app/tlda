import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { execFile as execFileCb } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { editOperation, snippetChange, textChange } from './edit-operation.mjs'
import { createJsonlIngestor } from '../daemon/jsonl-ingestor.mjs'
import { createGitProjectSync } from '../daemon/git-project-sync.mjs'
import { EditOperationStore } from '../daemon/edit-operation-store.mjs'
import { parseActorTrailers } from '../shared/revision-actor-trailers.mjs'
import { createPermissionLedger } from '../agent-launch/permission-ledger.mjs'
import { projectJsonlAgentsFromProcessBindings } from '../daemon/jsonl-local-bindings.mjs'
import { createAgySupervisor } from '../daemon/agy-supervisor.mjs'
import { agyActivityTick, agyConversationIdForAgent, agyConversationIdForCwd, agyIdleEvidence, agyStepEvents, agyStepIsSettled, agyStepSearchEntry, protoFields } from './agy-activity.mjs'

// Real step payloads captured from live agy sessions (hex): an assistant
// reply ("RESUMED42") and an MCP tool call (tlda login). The walker is
// schema-less, so these are the contract — a hand-built protobuf would only
// prove the walker against its own encoding.
const ASSISTANT_HEX = '080F20032ADF020A0B08B8D9A8D50610B8B4A5281802320C08B9D9A8D50610D09CB0B1013A0C08B9D9A8D50610988CCEC201420C08B9D9A8D50610988CCEC2014A7408A60A10F265182830183A28626F742D34306466356530622D383030382D346665322D396164352D66653633333363336666663042210A0973657373696F6E494412142D33373530373633303334333632383935353739482350055A17754379716175656D472D6562314D6B50343962746F515958A60A622435663963393162662D613932322D346432352D613234352D383163333733356465313638A2014E0A2436626536633161632D353066622D343634362D623562382D3937323939343930613363371001222435303932633166362D663630322D343432322D383966312D363833353432303433643761D201240A100808120C08B9D9A8D50610E081D3B1010A100803120C08B9D9A8D50610B8ABCEC20182020C08B9D9A8D50610988CCEC201A201D4020A09524553554D454434323228626F742D34306466356530622D383030382D346665322D396164352D6665363333336333666666304209524553554D454434326002728F02128C020A890201114D320F2C7B76C9FEB40257C43803F655F5DB94E17E321F15F6A04E7131EB441621CD85966D5732ED4F22829E0ACFC2AC6FE7EEB5D82B1697C7875F2677602893C902BDF4590CF2F4CD3BE8323E152736D9D5B2DB9C8A7B5B1CF5E345AD4694A205DB44C230AD65CD0B1780C66D1541491E342111AF23F04E5FBB8AAA9A7544DB5EA8507424C7E78F86F853D81280E9D5E720BE1DA33F107FB4B71A113F641FA72D8BF7D38C67CE5CDAEE7E5B7B538ABAFB5A1FDE59158DF5B6F82E6752C3280CBD1579BCEA0FC1A6209BFDF9417CACE14AB7A860124E33505ECE6EA8B22B1858D3F1DEBBFCD3098C7C92B5969DD68C5323811A42C05E40F26457E99A2CC47CEDA0B7E26872EDFF'
const MCP_TOOL_HEX = '08840120072AE9040A0B08D6D4A8D5061080ADA917180222BB020A0B63616C6C5F313731333534120D63616C6C5F6D63705F746F6F6C1A7C7B22417267756D656E7473223A7B7D2C225365727665724E616D65223A22746C6461222C22546F6F6C4E616D65223A226C6F67696E222C22746F6F6C416374696F6E223A224C6F6767696E6720696E746F20746C6461207368656C6C222C22746F6F6C53756D6D617279223A224C6F67696E20746F20746C6461227D3A9E01129B010A980101114D320F64B4F8139AA491031024A1404126BC5D40C401CE0B3FADD90D3169916B74B25F1BC603AC294C6ACE48996C76CA5F2574B29093DF94CCE9EF8DBB930056BD5060291EDEB373C41BCA90C74E7C10D3D19FA1712B3A8E2F989C5548068074744FD139463CE26C48D596D82EC062F2751B0773A783F4C239948EE5446C067992DBE4F2C49404A39394A9A177AE5BA541F0654504D9320B08D6D4A8D50610A09FC63C3A0B08D6D4A8D50610A09FC63C420C0880D5A8D50610F8E6CA940358A70A622436326262643566642D333934362D346431652D386635322D363635326565663331656534A201500A2438306264666531362D656338372D346165662D613463622D31666537343465383930643910061802222461353131386130362D363431332D343134612D626637322D313563663163366663383863D201590A0F0801120B08D6D4A8D50610E08CAE4D0A100802120C08D6D4A8D50610A0B9D4E9010A100809120C08D6D4A8D506109895DB90020A100802120C0880D5A8D5061098F3E1CC010A100807120C0880D5A8D50610E0EBCB940382020C08D6D4A8D50610C082A4CB019202072205616C6C6F77B00203FA01A001124E63616C6C696E672022746F6F6C732F63616C6C223A20464C4545545F4841524E4553532069732072657175697265643B206E6F206861726E6573732064656661756C7420697320616C6C6F776564AA082812260A110A036D6370120A746C64612F6C6F67696E10012A036D6370320A746C64612F6C6F67696E9A09660A33AA01300A110A036D6370120A746C64612F6C6F67696E2A174C6F6767696E6720696E746F20746C6461207368656C6C32020805122F0A2438306264666531362D656338372D346165662D613463622D3166653734346538393064391006AA010408012200E208B00A0A250A0A746F6F6C416374696F6E12174C6F6767696E6720696E746F20746C6461207368656C6C0A1C0A0B746F6F6C53756D6D617279120D4C6F67696E20746F20746C64610A0F0A09417267756D656E747312027B7D0A120A0A5365727665724E616D651204746C64610A110A08546F6F6C4E616D6512056C6F67696E12B0090A73456E636F756E7465726564206572726F7220696E207374657020657865637574696F6E3A2063616C6C696E672022746F6F6C732F63616C6C223A20464C4545545F4841524E4553532069732072657175697265643B206E6F206861726E6573732064656661756C7420697320616C6C6F77656432BC070A25747970652E676F6F676C65617069732E636F6D2F67656D696E695F636F6465722E53746570129207082620072A81050A0B08D6D4A8D5061080ADA917180222BB020A0B63616C6C5F313731333534120D63616C6C5F6D63705F746F6F6C1A7C7B22417267756D656E7473223A7B7D2C225365727665724E616D65223A22746C6461222C22546F6F6C4E616D65223A226C6F67696E222C22746F6F6C416374696F6E223A224C6F6767696E6720696E746F20746C6461207368656C6C222C22746F6F6C53756D6D617279223A224C6F67696E20746F20746C6461227D3A9E01129B010A980101114D320F64B4F8139AA491031024A1404126BC5D40C401CE0B3FADD90D3169916B74B25F1BC603AC294C6ACE48996C76CA5F2574B29093DF94CCE9EF8DBB930056BD5060291EDEB373C41BCA90C74E7C10D3D19FA1712B3A8E2F989C5548068074744FD139463CE26C48D596D82EC062F2751B0773A783F4C239948EE5446C067992DBE4F2C49404A39394A9A177AE5BA541F0654504D9320B08D6D4A8D50610A09FC63C3A0B08D6D4A8D50610A09FC63C420C0880D5A8D50610D8B592FF0258A70A622436326262643566642D333934362D346431652D386635322D363635326565663331656534A201500A2438306264666531362D656338372D346165662D613463622D31666537343465383930643910061802222461353131386130362D363431332D343134612D626637322D313563663163366663383863D201470A0F0801120B08D6D4A8D50610E08CAE4D0A100802120C08D6D4A8D50610A0B9D4E9010A100809120C08D6D4A8D506109895DB90020A100802120C0880D5A8D5061098F3E1CC01F2010D4C6F67696E20746F20746C6461FA01174C6F6767696E6720696E746F20746C6461207368656C6C82020C08D6D4A8D50610C082A4CB019202072205616C6C6F77B00203FA0150124E63616C6C696E672022746F6F6C732F63616C6C223A20464C4545545F4841524E4553532069732072657175697265643B206E6F206861726E6573732064656661756C7420697320616C6C6F776564AA082812260A110A036D6370120A746C64612F6C6F67696E10012A036D6370320A746C64612F6C6F67696E9A09660A33AA01300A110A036D6370120A746C64612F6C6F67696E2A174C6F6767696E6720696E746F20746C6461207368656C6C32020805122F0A2438306264666531362D656338372D346165662D613463622D3166653734346538393064391006AA010408012200FA02200A04746C646112180A0B63616C6C5F31373133353412056C6F67696E1A027B7D3A7A66696C653A2F2F2F55736572732F736B69702F2E67656D696E692F616E7469677261766974792D636C692F627261696E2F61353131386130362D363431332D343134612D626637322D3135636631633666633838632F2E73797374656D5F67656E6572617465642F73746570732F362F6F75747075742E747874'

// Minimal encoder for constructing payloads with the measured layout.
const varint = (n) => { const out = []; do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; out.push(b) } while (n); return Buffer.from(out) }
const lenField = (field, bytes) => Buffer.concat([varint((field << 3) | 2), varint(bytes.length), Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)])
const intField = (field, n) => Buffer.concat([varint(field << 3), varint(n)])
const planner = (...fields) => Buffer.concat([intField(1, 15), intField(4, 3), lenField(5, lenField(12, 'bot-0fae440a-7e38-4542-83dc-9a8f3b6c0001')), lenField(20, Buffer.concat(fields))])
const toolRequest = (name, args) => lenField(7, Buffer.concat([lenField(1, 'call_502137'), lenField(2, name), lenField(3, JSON.stringify(args))]))

test('protoFields reads the length-delimited top-level fields and stops cleanly on a bad payload', () => {
  const fields = protoFields(Buffer.from(ASSISTANT_HEX, 'hex'))
  assert.deepEqual(fields.filter((f) => f.bytes).map((f) => f.field), [5, 20])
  assert.deepEqual(fields.filter((f) => f.value !== undefined).map((f) => [f.field, f.value]), [[1, 15n], [4, 3n]])
  assert.equal(protoFields(Buffer.from([0xff, 0xff])).length, 0)
  assert.equal(protoFields(null).length, 0)
})

test('an assistant step that is only a tool-call request emits no text', () => {
  const payload = planner(lenField(6, 'bot-4d6f1b2a-0000-4000-8000-000000000001'), toolRequest('call_mcp_tool', { ServerName: 'tlda', ToolName: 'inbox', Arguments: {} }))
  assert.deepEqual(agyStepEvents({ idx: 5, step_type: 15, step_payload: payload }, () => false), [])
})

test('an assistant step with prose and a tool-call request emits only the prose', () => {
  const payload = planner(lenField(1, 'Checking the inbox now.'), lenField(6, 'bot-4d6f1b2a-0000-4000-8000-000000000001'), toolRequest('call_mcp_tool', { ServerName: 'tlda', ToolName: 'inbox' }), lenField(8, 'Checking the inbox now.'))
  const events = agyStepEvents({ idx: 5, step_type: 15, step_payload: payload }, () => false)
  assert.deepEqual(events.map((e) => [e.tool, e.arg]), [['_text', 'Checking the inbox now.']])
})

test('an MCP tool step with no noise filter shows as a tool card for its real address', () => {
  const call = lenField(5, lenField(4, Buffer.concat([lenField(1, 'call_502137'), lenField(2, 'call_mcp_tool'), lenField(3, JSON.stringify({ ServerName: 'tlda', ToolName: 'inbox', Arguments: {} }))])))
  const events = agyStepEvents({ idx: 6, step_type: 132, step_payload: Buffer.concat([intField(1, 132), call]) }, () => false)
  assert.equal(events.length, 1)
  assert.equal(events[0].tool, 'tlda/inbox')
  assert.equal(events[0].id, 'call_502137')
})

test('an assistant step emits its reply as a text card', () => {
  const events = agyStepEvents(
    { idx: 1, step_type: 15, step_payload: Buffer.from(ASSISTANT_HEX, 'hex') },
    () => false,
    () => '2026-09-16T05:44:25.000Z',
  )
  assert.equal(events.length, 1)
  assert.equal(events[0].tool, '_text')
  assert.ok(events[0].arg.includes('RESUMED42'))
  assert.ok(!events[0].arg.includes('5092c1f6'), 'ids are not card text')
})

test('an MCP tool step resolves to server slash tool with its summary', () => {
  const events = agyStepEvents(
    { idx: 6, step_type: 132, step_payload: Buffer.from(MCP_TOOL_HEX, 'hex') },
    () => false,
    () => '2026-09-16T05:46:06.000Z',
  )
  assert.equal(events.length, 1)
  assert.equal(events[0].tool, 'tlda/login')
  assert.equal(events[0].id, 'call_171354')
  assert.equal(events[0].arg, 'Login to tlda')
  assert.equal(events[0].input.ToolName, undefined, "the input is the call's arguments, not agy's wrapper")
  assert.equal(events[0].input.toolSummary, 'Login to tlda')
})

test('noise tools and non-activity steps emit nothing', () => {
  const isNoise = (base) => base === 'login'
  assert.deepEqual(agyStepEvents(
    { idx: 6, step_type: 132, step_payload: Buffer.from(MCP_TOOL_HEX, 'hex') }, isNoise,
  ), [])
  assert.deepEqual(agyStepEvents({ idx: 0, step_type: 14, step_payload: Buffer.from([1, 2, 3, 4]) }, () => false), [])
  assert.deepEqual(agyStepEvents({ idx: 9, step_type: 101, step_payload: Buffer.from([1, 2, 3, 4]) }, () => false), [])
  assert.deepEqual(agyStepEvents({ idx: 9, step_type: 132, step_payload: Buffer.from([0xff, 0xff]) }, () => false), [])
  assert.deepEqual(agyStepEvents({ idx: 9, step_type: 132, step_payload: Buffer.alloc(0) }, () => false), [])
})

test('the tick snapshots on first sight and emits only newer steps', async t => {
  const home = mkdtempSync(path.join(tmpdir(), 'agy-activity-home-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const cwd = mkdtempSync(path.join(tmpdir(), 'agy-activity-cwd-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const convId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  const cacheDir = path.join(home, '.gemini', 'antigravity-cli', 'cache')
  mkdirSync(cacheDir, { recursive: true })
  writeFileSync(path.join(cacheDir, 'last_conversations.json'), JSON.stringify({ [cwd]: convId }))
  const convDir = path.join(home, '.gemini', 'antigravity-cli', 'conversations')
  mkdirSync(convDir, { recursive: true })
  const db = new Database(path.join(convDir, `${convId}.db`))
  db.exec('CREATE TABLE steps (idx integer, step_type integer, status integer, step_payload blob)')
  const insert = db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)')
  insert.run(0, 14, 3, Buffer.from(ASSISTANT_HEX, 'hex'))
  insert.run(1, 15, 3, Buffer.from(ASSISTANT_HEX, 'hex'))
  db.close()
  const agent = { id: 'fleet:agy-1', cwd, tmux_session: 's', metadata: { kind: 'agy' } }
  const deniedSeen = new Map()
  const checked = []
  const boundedDeps = { home, lastSeen: deniedSeen, transcriptPathAllowed: file => { checked.push(file); return false } }
  await agyActivityTick([agent], boundedDeps)
  assert.deepEqual(checked, [path.join(cacheDir, 'last_conversations.json')])
  assert.equal(deniedSeen.size, 0, 'denied pointer cannot discover or read session history')
  checked.length = 0
  boundedDeps.transcriptPathAllowed = file => { checked.push(file); return file.endsWith('last_conversations.json') }
  await agyActivityTick([agent], boundedDeps)
  assert.deepEqual(checked, [path.join(cacheDir, 'last_conversations.json'), path.join(convDir, `${convId}.db`)])
  assert.equal(deniedSeen.size, 0, 'an allowed pointer cannot widen the database boundary')
  assert.equal(agyConversationIdForCwd(cwd, home), convId)
  const seen = new Map()
  const buffered = []
  await agyActivityTick([agent], { bufferActivity: (id, evts) => buffered.push([id, evts]), log: { warn() {} }, lastSeen: seen, isNoise: () => false, home })
  assert.equal(seen.get('fleet:agy-1'), 1)
  assert.deepEqual(buffered, [], 'first sight snapshots without backfilling')
  const db2 = new Database(path.join(convDir, `${convId}.db`))
  db2.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(2, 132, 3, Buffer.from(MCP_TOOL_HEX, 'hex'))
  db2.close()
  await agyActivityTick([agent], { bufferActivity: (id, evts) => buffered.push([id, evts]), log: { warn() {} }, lastSeen: seen, isNoise: () => false, home })
  assert.equal(buffered.length, 1)
  assert.equal(buffered[0][0], 'fleet:agy-1')
  assert.equal(buffered[0][1][0].tool, 'tlda/login')
  assert.equal(seen.get('fleet:agy-1'), 2)
})

test('two bound agy sessions sharing one cwd each read their own conversation', async t => {
  const home = mkdtempSync(path.join(tmpdir(), 'agy-activity-home-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const cwd = mkdtempSync(path.join(tmpdir(), 'agy-activity-cwd-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const sessionA = 'aaaaaaaa-0000-4000-8000-000000000001'
  const sessionB = 'bbbbbbbb-0000-4000-8000-000000000002'
  const cacheDir = path.join(home, '.gemini', 'antigravity-cli', 'cache')
  mkdirSync(cacheDir, { recursive: true })
  // The pointer names the last writer in this cwd: B.
  writeFileSync(path.join(cacheDir, 'last_conversations.json'), JSON.stringify({ [cwd]: sessionB }))
  const convDir = path.join(home, '.gemini', 'antigravity-cli', 'conversations')
  mkdirSync(convDir, { recursive: true })
  for (const id of [sessionA, sessionB]) {
    const db = new Database(path.join(convDir, `${id}.db`))
    db.exec('CREATE TABLE steps (idx integer, step_type integer, status integer, step_payload blob)')
    db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(0, 14, 3, Buffer.from(ASSISTANT_HEX, 'hex'))
    db.close()
  }
  const agents = [
    { id: 'fleet:agy-a', cwd, session_id: sessionA, tmux_session: 'sa', metadata: { kind: 'agy' } },
    { id: 'fleet:agy-b', cwd, session_id: sessionB, tmux_session: 'sb', metadata: { kind: 'agy' } },
  ]
  const seen = new Map()
  const buffered = []
  const deps = { bufferActivity: (id, evts) => buffered.push([id, evts]), log: { warn() {} }, lastSeen: seen, isNoise: () => false, home }
  await agyActivityTick(agents, deps)
  assert.equal(seen.get('fleet:agy-a'), 0)
  assert.equal(seen.get('fleet:agy-b'), 0)
  const append = (id, idx, hex) => {
    const db = new Database(path.join(convDir, `${id}.db`))
    db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(idx, 132, 3, Buffer.from(hex, 'hex'))
    db.close()
  }
  append(sessionA, 1, MCP_TOOL_HEX)
  await agyActivityTick(agents, deps)
  assert.deepEqual(buffered.map(([id]) => id), ['fleet:agy-a'], 'a step in A is emitted under A only')
  assert.equal(seen.get('fleet:agy-b'), 0, 'B did not read A, nor A through the pointer')
  append(sessionB, 1, MCP_TOOL_HEX)
  await agyActivityTick(agents, deps)
  assert.deepEqual(buffered.map(([id]) => id), ['fleet:agy-a', 'fleet:agy-b'])
})

test('a bound session never falls back to the cwd pointer, and its database path is still checked', async t => {
  const home = mkdtempSync(path.join(tmpdir(), 'agy-activity-home-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const cwd = mkdtempSync(path.join(tmpdir(), 'agy-activity-cwd-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const pointed = 'bbbbbbbb-0000-4000-8000-000000000002'
  const cacheDir = path.join(home, '.gemini', 'antigravity-cli', 'cache')
  const convDir = path.join(home, '.gemini', 'antigravity-cli', 'conversations')
  mkdirSync(cacheDir, { recursive: true })
  mkdirSync(convDir, { recursive: true })
  writeFileSync(path.join(cacheDir, 'last_conversations.json'), JSON.stringify({ [cwd]: pointed }))
  const db = new Database(path.join(convDir, `${pointed}.db`))
  db.exec('CREATE TABLE steps (idx integer, step_type integer, status integer, step_payload blob)')
  db.close()
  const seen = new Map()
  const checked = []
  const deps = { bufferActivity() {}, log: { warn() {} }, lastSeen: seen, isNoise: () => false, home, transcriptPathAllowed: file => { checked.push(file); return true } }
  // Bound to a session with no database yet: nothing is read, not the pointed one.
  await agyActivityTick([{ id: 'fleet:agy-a', cwd, session_id: 'aaaaaaaa-0000-4000-8000-000000000001', tmux_session: 's', metadata: { kind: 'agy' } }], deps)
  assert.equal(seen.size, 0)
  assert.deepEqual(checked, [path.join(convDir, 'aaaaaaaa-0000-4000-8000-000000000001.db')])
  // A session id that is not a bare conversation id never becomes a path.
  checked.length = 0
  await agyActivityTick([{ id: 'fleet:agy-x', cwd, session_id: '../../etc/x', tmux_session: 's', metadata: { kind: 'agy' } }], deps)
  assert.deepEqual(checked, [])
  assert.equal(seen.size, 0)
})

// ---- session search entries (the existing jsonl-index shape) ----

const stamp = (seconds, nanos = 0) => lenField(5, lenField(1, Buffer.concat([intField(1, seconds), intField(2, nanos)])))
const userStep = (seconds, text) => Buffer.concat([intField(1, 14), stamp(seconds, 250_000_000), lenField(19, lenField(2, text))])

test('a confirmed AGY invocation binds just its child DB and records received messages once', async t => {
  const parent = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', child = '12345678-1234-4321-abcd-123456789012'
  const seconds = 1793309908
  const tool = (name, args, result) => Buffer.concat([
    lenField(5, Buffer.concat([lenField(1, intField(1, seconds)),
      lenField(4, Buffer.concat([lenField(2, name), lenField(3, JSON.stringify(args))]))])),
    lenField(140, lenField(2, lenField(1, result))),
  ])
  const notice = (id, sender, recipient, text) => Buffer.concat([stamp(seconds), lenField(114, Buffer.concat([
    lenField(3, 'agent_message'), lenField(4, Buffer.concat([
      lenField(1, id), lenField(2, recipient), lenField(3, sender), lenField(4, text),
    ])),
  ]))])
  const { home, append } = indexHome(t, parent, [])
  const dir = path.join(home, '.gemini/antigravity-cli/conversations')
  const db = new Database(path.join(dir, child + '.db'))
  t.after(() => db.close())
  db.exec('CREATE TABLE steps (idx integer, step_type integer, status integer, step_payload blob)')
  const write = db.prepare('INSERT INTO steps VALUES (?, ?, 3, ?)')
  write.run(0, 101, notice('initial', parent, child, 'Full brief'))
  write.run(1, 132, tool('send_message', { Recipient: parent, Message: 'An interim reply' }, 'Message sent'))
  const parentAgent = { id: 'fleet:parent', session_id: parent, tmux_session: 'test', metadata: { kind: 'agy' } }
  const links = [], events = [], cards = []
  const deps = { home, lastSeen: new Map(), nativeChildren: new Map(), log: { warn: assert.fail },
    observeChild: async (id, conv) => { links.push([id, conv]); return 'fleet:child' },
    sendNativeEvent: e => { events.push(e); return true }, bufferActivity: id => cards.push(id) }
  const tick = () => agyActivityTick([parentAgent], deps)
  await tick()
  append(0, 132, tool('invoke_subagent', { Prompt: 'Full brief', TypeName: 'research', Role: 'Critic' },
    `Created the following subagent:\n{"conversationId": "${child}"}`))
  append(1, 101, notice('reply', child, parent, 'An interim reply'))
  append(2, 101, notice('stranger', 'other', parent, 'unrelated'))
  await tick()
  assert.deepEqual(links, [['fleet:parent', child]])
  assert.deepEqual(events.map(e => [e.kind, e.direction, e.text]), [
    ['spawn', 'to_child', 'Full brief'], ['message', 'to_parent', 'An interim reply'],
  ])
  assert.ok(cards.includes('fleet:child'))
  write.run(2, 101, notice('followup', parent, child, 'Next detail'))
  write.run(3, 15, assistantStep(seconds + 4, 'Private final prose'))
  await tick()
  await tick()
  assert.deepEqual(events.slice(2).map(e => [e.kind, e.direction, e.text]), [
    ['message', 'to_child', 'Next detail'], ['return', 'to_parent', undefined],
  ])
})
const assistantStep = (seconds, text) => Buffer.concat([intField(1, 15), stamp(seconds, 500_000_000), lenField(20, lenField(1, text))])

test('user and assistant steps become jsonl-index entries; tool calls and ids do not', () => {
  const ids = { agentId: 'fleet:agy-1', sessionId: 'aaaaaaaa-0000-4000-8000-000000000001' }
  assert.deepEqual(agyStepSearchEntry({ idx: 0, step_type: 14, step_payload: userStep(1793309897, 'Please review the sdid draft.') }, ids), {
    agent_id: 'fleet:agy-1', session_id: ids.sessionId, role: 'user', timestamp: '2026-10-29T21:38:17.250Z', text: 'Please review the sdid draft.',
  })
  const assistant = agyStepSearchEntry({ idx: 1, step_type: 15, step_payload: assistantStep(1793309908, 'The proof of Lemma 2 is complete.') }, ids)
  assert.equal(assistant.role, 'assistant')
  assert.equal(assistant.text, 'The proof of Lemma 2 is complete.')
  assert.equal(assistant.timestamp, '2026-10-29T21:38:28.500Z')
  // The captured live assistant payload indexes its reply and none of its ids.
  const live = agyStepSearchEntry({ idx: 1, step_type: 15, step_payload: Buffer.from(ASSISTANT_HEX, 'hex') }, ids)
  assert.equal(live.text, 'RESUMED42')
  assert.ok(Date.parse(live.timestamp) > 0)
  // Not indexed: a tool-call request with no prose, a tool step, a system step, short text, no timestamp.
  const request = Buffer.concat([intField(1, 15), stamp(1793309908), lenField(20, toolRequest('call_mcp_tool', { ToolName: 'inbox' }))])
  assert.equal(agyStepSearchEntry({ idx: 2, step_type: 15, step_payload: request }, ids), null)
  assert.equal(agyStepSearchEntry({ idx: 3, step_type: 132, step_payload: Buffer.from(MCP_TOOL_HEX, 'hex') }, ids), null)
  assert.equal(agyStepSearchEntry({ idx: 4, step_type: 101, step_payload: userStep(1793309897, 'system text here') }, ids), null)
  assert.equal(agyStepSearchEntry({ idx: 5, step_type: 14, step_payload: userStep(1793309897, 'hi') }, ids), null)
  assert.equal(agyStepSearchEntry({ idx: 6, step_type: 14, step_payload: Buffer.concat([intField(1, 14), lenField(19, lenField(2, 'no timestamp here'))]) }, ids), null)
})

function indexHome(t, sessionId, rows) {
  const home = mkdtempSync(path.join(tmpdir(), 'agy-activity-home-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const convDir = path.join(home, '.gemini', 'antigravity-cli', 'conversations')
  mkdirSync(convDir, { recursive: true })
  const dbPath = path.join(convDir, `${sessionId}.db`)
  const db = new Database(dbPath)
  db.exec('CREATE TABLE steps (idx integer, step_type integer, status integer, step_payload blob)')
  const insert = db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)')
  for (const [idx, type, payload] of rows) insert.run(idx, type, 3, payload)
  db.close()
  return { home, append(idx, type, payload) { const d = new Database(dbPath); d.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(idx, type, 3, payload); d.close() } }
}

test('cooperative first sight retries a rejected later index chunk without committing its cursor', async t => {
  const rows = Array.from({ length: 450 }, (_, i) => [i, 15, assistantStep(1793309908 + i, `Historical reply ${i}.`)])
  const { home } = indexHome(t, 'retry-store', rows)
  const agent = { id: 'fleet:retry', session_id: 'retry-store', tmux_session: 's', metadata: { kind: 'agy' } }
  const lastSeen = new Map(), delivered = [], cards = [], status = []
  let calls = 0, reject = true, yields = 0
  const deps = { home, lastSeen, bufferActivity: (...args) => cards.push(args), submitStatus: e => status.push(e),
    indexEntries: entries => { calls++; if (reject && calls === 2) return false; delivered.push(...entries); return true },
    yieldControl: async () => { yields++; await new Promise(resolve => setImmediate(resolve)) },
  }
  await agyActivityTick([agent], deps)
  assert.ok(yields > 1)
  assert.equal(lastSeen.has(agent.id), false)
  assert.equal(delivered.length, 200)
  reject = false
  await agyActivityTick([agent], deps)
  assert.equal(lastSeen.get(agent.id), 449)
  assert.deepEqual(delivered.slice(200).map(e => e.text), rows.map((_, i) => `Historical reply ${i}.`))
  assert.deepEqual(cards, []); assert.deepEqual(status, [])
})

test('rebinding during a yielded read cannot commit the old cursor or reuse it for another conversation', async t => {
  const { home } = indexHome(t, 'old-store', Array.from({ length: 450 }, (_, i) => [i, 15, assistantStep(1793309908 + i, `Old reply ${i}.`)]))
  const next = new Database(path.join(home, '.gemini/antigravity-cli/conversations/new-store.db'))
  next.exec('CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer, status integer, step_payload blob)')
  next.prepare('INSERT INTO steps VALUES (0,15,3,?)').run(assistantStep(1793309908, 'New conversation reply.')); next.close()
  let agent = { id: 'fleet:rebind', session_id: 'old-store', tmux_session: 's', metadata: { kind: 'agy' } }
  const lastSeen = new Map(), entries = [], cards = []
  let yields = 0
  const old = agent
  await assert.rejects(async () => agyActivityTick([old], { home, lastSeen,
    bufferActivity: e => cards.push(e), indexEntries: e => { entries.push(...e); return true },
    isCurrent: () => agent === old,
    yieldControl: async () => { if (++yields === 2) agent = { ...agent, session_id: 'new-store' }; await new Promise(r => setImmediate(r)) },
  }), { code: 'AGY_BINDING_CHANGED' })
  assert.equal(lastSeen.has(old.id), false)
  await agyActivityTick([agent], { home, lastSeen, bufferActivity: e => cards.push(e), indexEntries: e => { entries.push(...e); return true } })
  assert.equal(lastSeen.get(agent.id), 0)
  assert.equal(entries.at(-1).session_id, 'new-store'); assert.deepEqual(cards, [])
  // Even a completed cursor cannot silently migrate when the fleet ID stays.
  agent = { ...agent, session_id: 'old-store' }
  assert.equal(agyIdleEvidence(agent, { home, lastSeen }).reason, 'agy-conversation-binding-changed')
  await agyActivityTick([agent], { home, lastSeen, bufferActivity: e => cards.push(e) })
  assert.equal(lastSeen.get(agent.id), 449); assert.deepEqual(cards, [])
})

test('supervisor coalesces concurrent flushes and idle proof, then awaits late prose on stop', async t => {
  const { home, append } = indexHome(t, 'coalesced-store', [[0, 14, userStep(1793309908, 'Please review this.')]])
  const agents = [{ id: 'fleet:coalesced', session_id: 'coalesced-store', tmux_session: 's', metadata: { kind: 'agy' } }]
  const indexed = [], cards = [], statuses = []
  let release, paused = false, gate = null
  const supervisor = createAgySupervisor({ home, getAgents: () => agents,
    log: { warn: message => assert.fail(message) },
    indexEntries: e => { indexed.push(...e); return true }, bufferActivity: (_id, e) => cards.push(...e), submitStatus: e => statuses.push(e),
    yieldControl: async () => { if (gate && !paused) { paused = true; await gate } else await new Promise(r => setImmediate(r)) },
  })
  await supervisor.flushActivity()
  gate = new Promise(r => { release = r })
  const one = supervisor.flushActivity(), two = supervisor.flushActivity()
  assert.equal(one, two)
  const proof = supervisor.inspectIdleEvidence(agents[0].id)
  await new Promise(r => setImmediate(r))
  const stop = supervisor.stopActivityPolling()
  assert.equal(stop, supervisor.stopActivityPolling())
  append(1, 15, assistantStep(1793309910, 'The final review is complete.'))
  release()
  await Promise.all([one, two, proof, stop])
  assert.equal(indexed.filter(e => e.text === 'The final review is complete.').length, 1)
  assert.deepEqual(cards.map(e => e.arg), ['The final review is complete.'])
  assert.equal(statuses.at(-1).completed, true)
})

test('cancelling a yielded reader closes its SQLite iterator before rejecting', async t => {
  const { home } = indexHome(t, 'cancel-store', Array.from({ length: 450 }, (_, i) => [i, 15, assistantStep(1793309908 + i, `Reply ${i}.`)]))
  const agent = { id: 'fleet:cancel', session_id: 'cancel-store', tmux_session: 's', metadata: { kind: 'agy' } }
  const controller = new AbortController(), lastSeen = new Map(), entries = []
  let readerDb = null, closes = 0
  const prepare = Database.prototype.prepare
  t.mock.method(Database.prototype, 'prepare', function (sql, ...args) {
    if (sql.includes('CASE WHEN step_type IN')) readerDb = this
    return prepare.call(this, sql, ...args)
  })
  const close = Database.prototype.close
  t.mock.method(Database.prototype, 'close', function () { if (this === readerDb) closes++; return close.call(this) })
  const reason = new Error('shutdown budget expired')
  await assert.rejects(agyActivityTick([agent], { home, lastSeen, signal: controller.signal,
    indexEntries: e => { entries.push(...e); return true }, bufferActivity: () => assert.fail('historical cards'),
    yieldControl: async () => { if (readerDb) controller.abort(reason); await new Promise(r => setImmediate(r)) },
  }), error => error === reason)
  assert.equal(closes, 1, 'database/iterator must close before rejection reaches shutdown')
  assert.equal(readerDb.open, false)
  assert.equal(lastSeen.size, 0)
  const accepted = entries.length
  await new Promise(r => setImmediate(r))
  assert.equal(entries.length, accepted, 'no reader work remains after rejection')
})

test('shutdown cancels binding churn instead of retrying forever', async () => {
  let agent = { id: 'fleet:churn', session_id: 'a', tmux_session: 's', metadata: { kind: 'agy' } }, yields = 0
  const supervisor = createAgySupervisor({ getAgents: () => [agent], log: { warn() {} }, transcriptPathAllowed: () => false,
    yieldControl: async () => { await new Promise(r => setTimeout(r, 5)); agent = { ...agent, session_id: String(++yields) } },
  })
  const start = performance.now()
  await assert.rejects(supervisor.stopActivityPolling(), { code: 'AGY_SHUTDOWN_TIMEOUT' })
  assert.ok(performance.now() - start < 3000)
  const stoppedYields = yields
  await new Promise(r => setTimeout(r, 15))
  assert.equal(yields, stoppedYields, 'no detached scan survives cancellation')
})

test('the tick indexes existing text once on first sight without emitting cards, then indexes and emits new steps', async t => {
  const sessionId = 'aaaaaaaa-0000-4000-8000-000000000001'
  const { home, append } = indexHome(t, sessionId, [
    [0, 14, userStep(1793309897, 'Please review the sdid draft.')],
    [1, 15, assistantStep(1793309908, 'The proof of Lemma 2 is complete.')],
  ])
  const agent = { id: 'fleet:agy-1', cwd: '/x', session_id: sessionId, tmux_session: 's', metadata: { kind: 'agy' } }
  const indexed = []
  const cards = []
  const deps = { home, lastSeen: new Map(), log: { warn() {} }, isNoise: () => false,
    indexEntries: (entries) => { indexed.push(...entries); return true }, bufferActivity: (id, evts) => cards.push([id, evts]) }
  await agyActivityTick([agent], deps)
  assert.deepEqual(indexed.map((e) => [e.role, e.text]), [['user', 'Please review the sdid draft.'], ['assistant', 'The proof of Lemma 2 is complete.']])
  assert.deepEqual(cards, [], 'existing history is searchable but produces no old cards')
  append(2, 15, assistantStep(1793309930, 'Next I will check the standard errors.'))
  await agyActivityTick([agent], deps)
  assert.deepEqual(indexed.slice(2).map((e) => [e.agent_id, e.session_id, e.role, e.text]), [['fleet:agy-1', sessionId, 'assistant', 'Next I will check the standard errors.']])
  assert.deepEqual(cards.map(([id, evts]) => [id, evts.map((e) => e.arg)]), [['fleet:agy-1', ['Next I will check the standard errors.']]])
})

test('an undelivered index batch is retried with nothing emitted or skipped in between', async t => {
  const sessionId = 'aaaaaaaa-0000-4000-8000-000000000001'
  const { home, append } = indexHome(t, sessionId, [[0, 14, userStep(1793309897, 'Please review the sdid draft.')]])
  const agent = { id: 'fleet:agy-1', cwd: '/x', session_id: sessionId, tmux_session: 's', metadata: { kind: 'agy' } }
  let delivering = false
  const sent = []
  const cards = []
  const lastSeen = new Map()
  const deps = { home, lastSeen, log: { warn() {} }, isNoise: () => false,
    indexEntries: (entries) => { if (!delivering) return false; sent.push(...entries); return true }, bufferActivity: (id, evts) => cards.push(evts) }
  await agyActivityTick([agent], deps)
  assert.equal(lastSeen.has('fleet:agy-1'), false, 'first-sight index not delivered: not recorded as seen')
  delivering = true
  await agyActivityTick([agent], deps)
  assert.equal(sent.length, 1)
  delivering = false
  append(1, 15, assistantStep(1793309908, 'The proof of Lemma 2 is complete.'))
  await agyActivityTick([agent], deps)
  assert.deepEqual(cards, [], 'nothing emitted while the index batch is undelivered')
  assert.equal(lastSeen.get('fleet:agy-1'), 0, 'cursor stays before the undelivered step')
  delivering = true
  await agyActivityTick([agent], deps)
  assert.deepEqual(sent.map((e) => e.role), ['user', 'assistant'])
  assert.equal(cards.length, 1)
  assert.equal(lastSeen.get('fleet:agy-1'), 1)
})

test('first sight reads only search payloads and keeps the cursor, retry, and new tool activity', async t => {
  const sessionId = 'aaaaaaaa-0000-4000-8000-000000000001'
  const toolPayload = Buffer.from(MCP_TOOL_HEX, 'hex')
  const { home, append } = indexHome(t, sessionId, [
    [0, 14, userStep(1793309897, 'Please review the draft.')],
    [1, 132, toolPayload],
    [2, 15, assistantStep(1793309908, 'The review is complete.')],
    [3, 101, toolPayload],
  ])
  const agent = { id: 'fleet:agy-startup', cwd: '/x', session_id: sessionId, tmux_session: 's', metadata: { kind: 'agy' } }
  // Resolve ownership from the normal kickoff record, independently of the
  // activity reader whose database transfers this test measures.
  const logs = path.join(home, '.gemini', 'antigravity-cli', 'brain', sessionId, '.system_generated', 'logs')
  mkdirSync(logs, { recursive: true })
  writeFileSync(path.join(logs, 'transcript.jsonl'), `${JSON.stringify({ type: 'USER_INPUT', content: `Logged in ${agent.id}` })}\n`)
  const prepare = Database.prototype.prepare
  let nonSearchPayloadBytes = 0
  t.mock.method(Database.prototype, 'prepare', function (...args) {
    const statement = prepare.apply(this, args)
    const iterate = statement.iterate
    statement.iterate = function* (...bindings) {
      for (const row of iterate.apply(this, bindings)) {
        if (row.step_type !== 14 && row.step_type !== 15) nonSearchPayloadBytes += row.step_payload?.length || 0
        yield row
      }
    }
    return statement
  })
  let delivering = false
  const indexed = []
  const cards = []
  const statuses = []
  const lastSeen = new Map()
  const deps = { home, lastSeen, isNoise: () => false,
    log: { warn(message) { assert.fail(message) } },
    indexEntries(entries) { if (!delivering) return false; indexed.push(...entries); return true },
    bufferActivity(id, events) { cards.push(...events) },
    submitStatus(envelope) { statuses.push(envelope) },
  }
  await agyActivityTick([agent], deps)
  assert.equal(lastSeen.has(agent.id), false, 'a rejected initial index does not advance the cursor')
  delivering = true
  await agyActivityTick([agent], deps)
  assert.deepEqual(indexed.map(e => [e.role, e.text]), [['user', 'Please review the draft.'], ['assistant', 'The review is complete.']])
  assert.equal(lastSeen.get(agent.id), 3, 'the cursor includes the final non-search row')
  assert.deepEqual(cards, [], 'first sight emits no old activity')
  assert.deepEqual(statuses, [], 'first sight emits no old completion')
  assert.equal(nonSearchPayloadBytes, 0, 'historical tool/notice blobs never cross the database boundary')

  append(4, 132, toolPayload)
  append(5, 15, assistantStep(1793309930, 'The next review is complete.'))
  await agyActivityTick([agent], deps)
  assert.equal(nonSearchPayloadBytes, toolPayload.length, 'new tool activity still reads the complete payload')
  assert.equal(lastSeen.get(agent.id), 5)
  assert.deepEqual(cards.map(e => e.tool), ['tlda/login', '_text'])
  assert.equal(indexed.at(-1).text, 'The next review is complete.')
  assert.equal(statuses.at(-1).completed, true)
})

// Gemini's native tools, rendered as the app's own cards. Each case carries
// the argument shape measured in the live conversation databases, not an
// invented one.
function nativeCall(name, args) {
  const call = lenField(5, lenField(4, Buffer.concat([
    lenField(1, 'call_900001'), lenField(2, name), lenField(3, JSON.stringify(args)),
  ])))
  return { idx: 7, step_type: 132, status: 3, step_payload: Buffer.concat([intField(1, 132), call]) }
}

test('a Gemini file read is a Read card over the lines it actually read', () => {
  // EndLine is the last line to read; `limit` is a count. Passing one as the
  // other renders a command the agent never ran, and 56 reads in the corpus
  // start past line one (pic-route-reviewer, 9993866).
  const cases = [
    [{ Path: '/example/work/server.mjs', StartLine: 1, EndLine: 250 }, { file_path: '/example/work/server.mjs', offset: 1, limit: 250 }],
    [{ Path: '/example/work/server.mjs', StartLine: 100, EndLine: 120 }, { file_path: '/example/work/server.mjs', offset: 100, limit: 21 }],
    [{ Path: '/example/work/server.mjs', EndLine: 40 }, { file_path: '/example/work/server.mjs', limit: 40 }],
    [{ Path: '/example/work/server.mjs', StartLine: 12 }, { file_path: '/example/work/server.mjs', offset: 12 }],
    [{ Path: '/example/work/server.mjs' }, { file_path: '/example/work/server.mjs' }],
  ]
  for (const [args, input] of cases) {
    const [event] = agyStepEvents(nativeCall('read_file', args), () => false)
    assert.equal(event.tool, 'Read')
    assert.equal(event.arg, '/example/work/server.mjs')
    assert.deepEqual(event.input, input, JSON.stringify(args))
  }
})

test('a Gemini shell call is a Bash card carrying the command', () => {
  const [event] = agyStepEvents(nativeCall('run_command',
    { CommandLine: 'rg -n ensureConsumers', Cwd: '/example/work', WaitMsBeforeAsync: 1000, toolSummary: 'Search ensureConsumers occurrences' }), () => false)
  assert.equal(event.tool, 'Bash')
  assert.equal(event.arg, 'Search ensureConsumers occurrences')
  assert.equal(event.input.command, 'rg -n ensureConsumers')
  assert.equal(event.input.workdir, '/example/work')
  assert.equal(event.input.WaitMsBeforeAsync, undefined, 'agy-only arguments do not ride along')
})

test('Gemini edits, writes, searches and globs land on their own cards', () => {
  const cases = [
    ['replace_file_content', { TargetFile: '/example/a.mjs', TargetContent: 'before', ReplacementContent: 'after' },
      'Edit', { file_path: '/example/a.mjs', old_string: 'before', new_string: 'after' }],
    ['edit_file', { Path: '/example/b.mjs', Target: 'one', Replacement: 'two' },
      'Edit', { file_path: '/example/b.mjs', old_string: 'one', new_string: 'two' }],
    // A deletion is an empty replacement, not a missing one.
    ['edit_file', { Path: '/example/b.mjs', Target: 'gone', Replacement: '' },
      'Edit', { file_path: '/example/b.mjs', old_string: 'gone', new_string: '' }],
    ['write_to_file', { TargetFile: '/example/c.md', CodeContent: '# title' },
      'Write', { file_path: '/example/c.md', content: '# title' }],
    ['write_file', { Path: '/example/d.md', Content: '' },
      'Write', { file_path: '/example/d.md', content: '' }],
    ['grep_search', { Query: 'library\\(', SearchPath: '/example', Includes: ['*.R'] },
      'Grep', { pattern: 'library\\(', path: '/example', glob: '*.R' }],
    ['find_by_name', { Pattern: '*.qmd', SearchDirectory: '/example' },
      'Glob', { pattern: '*.qmd', path: '/example' }],
    ['search_web', { query: 'synthetic difference in differences' },
      'WebSearch', { query: 'synthetic difference in differences' }],
  ]
  const conversationId = 'aaaaaaaa-0000-4000-8000-0000000000ed'
  for (const [name, args, tool, input] of cases) {
    const [event] = agyStepEvents(nativeCall(name, args), () => false, undefined, conversationId)
    assert.equal(event.tool, tool, name)
    const { edit_operation: operation, ...rest } = event.input
    assert.deepEqual(rest, input, `${name} ${JSON.stringify(args)}`)
    if (tool !== 'Edit' && tool !== 'Write') {
      assert.equal(operation, undefined, `${name} records no edit`)
      continue
    }
    // The record the other harnesses attach, scoped to the conversation and
    // step, because call_N repeats across conversations.
    const [before, after] = tool === 'Write' ? ['', input.content] : [input.old_string, input.new_string]
    assert.deepEqual(operation, editOperation(tool, `agy:${conversationId}#7:call_900001`, [input.file_path],
      [(tool === 'Write' ? textChange : snippetChange)(input.file_path, before, after)]), name)
  }
  // Without a conversation to scope it, no edit_operation is attached.
  const [unscoped] = agyStepEvents(nativeCall('edit_file', { Path: '/example/b.mjs', Target: 'one', Replacement: 'two' }), () => false)
  assert.equal(unscoped.input.edit_operation, undefined)
})

test('shapes our cards cannot say keep their own', () => {
  // Each of these carries meaning the target card has no field for, so the
  // call keeps its native representation rather than being quietly flattened
  // into a card that misstates it (pic-route-reviewer, 9993866).
  const cases = [
    // The renderer interpolates `glob` as one string, so several filters would
    // become one comma-joined --include selecting none of them.
    ['grep_search', { Query: 'x', SearchPath: '/example', Includes: ['*.R', '*.qmd', '*.Rmd'] },
      'grep_search', e => assert.deepEqual(e.input, { Query: 'x', SearchPath: '/example', Includes: ['*.R', '*.qmd', '*.Rmd'] })],
    // Append is the only thing separating adding to a file from replacing it.
    ['write_file', { Path: '/example/log.md', Content: 'more', Append: true },
      'write_file', e => assert.deepEqual(e.input, { Path: '/example/log.md', Content: 'more', Append: true })],
    // A Glob card renders a recursive find; list_dir lists one directory.
    ['list_dir', { DirectoryPath: '/example', toolSummary: 'List /example' },
      'list_dir', e => assert.equal(e.input.DirectoryPath, '/example')],
  ]
  for (const [name, args, tool, check] of cases) {
    const [event] = agyStepEvents(nativeCall(name, args), () => false)
    assert.equal(event.tool, tool, name)
    check(event)
  }
})

test('a tool we have not mapped keeps its own name and arguments', () => {
  // Renaming without a matching shape would promise a card the data cannot
  // fill, so an unknown tool is left exactly as agy sent it.
  const [event] = agyStepEvents(nativeCall('manage_task',
    { Action: 'status', TaskId: 'conv/task-18', toolSummary: 'Check task 18 status' }), () => false)
  assert.equal(event.tool, 'manage_task')
  assert.deepEqual(event.input, { Action: 'status', TaskId: 'conv/task-18', toolSummary: 'Check task 18 status' })
})

test("an MCP call carries the call's own arguments, not agy's wrapper", () => {
  const [event] = agyStepEvents(nativeCall('call_mcp_tool',
    { ServerName: 'tlda', ToolName: 'inbox', Arguments: {} }), () => false)
  assert.equal(event.tool, 'tlda/inbox')
  assert.equal(event.input, undefined, 'no arguments, no input')

  // 2026-11-10: a report's summary sat under Arguments, so the card could not
  // show it; the row read `Arguments: {"close":true,…}, ServerName: tlda`.
  const [report] = agyStepEvents(nativeCall('call_mcp_tool',
    { ServerName: 'tlda', ToolName: 'report', Arguments: { close: true, summary: 'Review done.' } }), () => false)
  assert.equal(report.tool, 'tlda/report')
  assert.deepEqual(report.input, { close: true, summary: 'Review done.' })

  const [stringArgs] = agyStepEvents(nativeCall('call_mcp_tool',
    { ServerName: 'tlda', ToolName: 'thread', Arguments: JSON.stringify({ task_id: 'fleet:abcd-123456' }) }), () => false)
  assert.deepEqual(stringArgs.input, { task_id: 'fleet:abcd-123456' })
})

test('a long conversation is indexed in records under the search record bound, all of it, in order', async t => {
  // 2026-11-11: first sight after a daemon restart sent agy conversations in
  // records of 200 entries whatever their size, up to 144 KB each, which the
  // Mini's 45 KB/s uplink could not acknowledge in a window.
  const sessionId = 'aaaaaaaa-0000-4000-8000-000000000001'
  const rows = Array.from({ length: 30 }, (_, i) => [i, 15, assistantStep(1793309900 + i, `${i} ${'x'.repeat(10_000)}`)])
  const { home } = indexHome(t, sessionId, rows)
  const agent = { id: 'fleet:agy-1', cwd: '/x', session_id: sessionId, tmux_session: 's', metadata: { kind: 'agy' } }
  const records = []
  await agyActivityTick([agent], { home, lastSeen: new Map(), log: { warn() {} }, isNoise: () => false,
    indexEntries: entries => { records.push(entries); return true }, bufferActivity: () => {} })
  assert.ok(records.length > 1, `split into ${records.length} record(s)`)
  for (const entries of records) {
    const bytes = Buffer.byteLength(JSON.stringify({ type: 'jsonl-index', entries }))
    assert.ok(bytes <= 64 * 1024, `record of ${entries.length} entries is ${bytes} bytes`)
  }
  assert.deepEqual(records.flat().map(e => Number(e.text.split(' ')[0])), [...Array(30).keys()])
})

test('3 concurrent agy agents sharing a cwd never cross-attribute last_conversations.json[cwd] or misbound session_id', async t => {
  const home = mkdtempSync(path.join(tmpdir(), 'agy-activity-3way-home-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const cwd = mkdtempSync(path.join(tmpdir(), 'agy-activity-3way-cwd-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))

  const conv1 = '11111111-0000-4000-8000-000000000001'
  const conv2 = '22222222-0000-4000-8000-000000000002'
  const conv3 = '33333333-0000-4000-8000-000000000003'

  const cacheDir = path.join(home, '.gemini', 'antigravity-cli', 'cache')
  const convDir = path.join(home, '.gemini', 'antigravity-cli', 'conversations')
  mkdirSync(cacheDir, { recursive: true })
  mkdirSync(convDir, { recursive: true })
  // Agent 3 overwrote last_conversations.json[cwd] with conv3.
  writeFileSync(path.join(cacheDir, 'last_conversations.json'), JSON.stringify({ [cwd]: conv3 }))

  const seedConv = (convId, ownerName, fleetId) => {
    const logDir = path.join(home, '.gemini', 'antigravity-cli', 'brain', convId, '.system_generated', 'logs')
    mkdirSync(logDir, { recursive: true })
    writeFileSync(
      path.join(logDir, 'transcript.jsonl'),
      `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: `Logged in ${fleetId}\nYour name: "${ownerName}"` })}\n`,
    )
    const db = new Database(path.join(convDir, `${convId}.db`))
    db.exec('CREATE TABLE steps (idx integer, step_type integer, status integer, step_payload blob)')
    db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(
      0,
      14,
      3,
      userStep(1793309897, `Logged in ${fleetId}\nYour name: "${ownerName}"`),
    )
    db.close()
  }
  seedConv(conv1, 'argon-1', 'fleet:agy-1')
  seedConv(conv2, 'argon-2', 'fleet:agy-2')
  seedConv(conv3, 'argon-3', 'fleet:agy-3')

  // Counterfactual 1: Unbound agents 1 and 2 in the same cwd refuse conv3 from last_conversations.json[cwd].
  const unbound1 = { id: 'fleet:agy-1', friendly_name: 'argon-1', cwd, tmux_session: 's1', metadata: { kind: 'agy' } }
  const unbound2 = { id: 'fleet:agy-2', friendly_name: 'argon-2', cwd, tmux_session: 's2', metadata: { kind: 'agy' } }
  const unbound3 = { id: 'fleet:agy-3', friendly_name: 'argon-3', cwd, tmux_session: 's3', metadata: { kind: 'agy' } }

  assert.equal(agyConversationIdForAgent(unbound1, home), null, 'argon-1 refuses conv3 pointer owned by argon-3')
  assert.equal(agyConversationIdForAgent(unbound2, home), null, 'argon-2 refuses conv3 pointer owned by argon-3')
  assert.equal(agyConversationIdForAgent(unbound3, home), conv3, 'argon-3 matches its own conv3 pointer')

  // Counterfactual 2: A misbound session_id (argon-1 accidentally bound to conv3) is refused by both tick and idle evidence.
  const misbound1 = { ...unbound1, session_id: conv3 }
  assert.equal(agyConversationIdForAgent(misbound1, home), null, 'misbound session_id owned by argon-3 is refused')
  assert.deepEqual(
    agyIdleEvidence(misbound1, { lastSeen: new Map([[misbound1.id, 0]]), home }),
    { held: true, reason: 'agy-conversation-unresolved' },
  )

  // Positive control: With PID-owned presence locks (or verified per-seat bindings), all 3 agents in the same cwd read only their own conversation.
  const pidConversationsByAgentId = new Map([
    ['fleet:agy-1', conv1],
    ['fleet:agy-2', conv2],
    ['fleet:agy-3', conv3],
  ])
  const seen = new Map()
  const buffered = []
  const deps = {
    home,
    lastSeen: seen,
    pidConversationsByAgentId,
    log: { warn() {} },
    isNoise: () => false,
    bufferActivity: (id, evts) => buffered.push([id, evts]),
  }
  await agyActivityTick([misbound1, unbound2, unbound3], deps)
  assert.equal(seen.get('fleet:agy-1'), 0)
  assert.equal(seen.get('fleet:agy-2'), 0)
  assert.equal(seen.get('fleet:agy-3'), 0)

  const appendReply = (convId, text) => {
    const db = new Database(path.join(convDir, `${convId}.db`))
    db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(1, 15, 3, assistantStep(1793309920, text))
    db.close()
  }
  appendReply(conv1, 'Reply from argon-1 only.')
  appendReply(conv2, 'Reply from argon-2 only.')
  appendReply(conv3, 'Reply from argon-3 only.')

  await agyActivityTick([misbound1, unbound2, unbound3], deps)
  assert.deepEqual(
    buffered.map(([id, evts]) => [id, evts.map(e => e.arg)]),
    [
      ['fleet:agy-1', ['Reply from argon-1 only.']],
      ['fleet:agy-2', ['Reply from argon-2 only.']],
      ['fleet:agy-3', ['Reply from argon-3 only.']],
    ],
  )
})

test('agyActivityTick yields while resolving 600 observable agy agents', async t => {
  const home = mkdtempSync(path.join(tmpdir(), 'agy-activity-600-home-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const sharedCwd = mkdtempSync(path.join(tmpdir(), 'agy-activity-600-cwd-'))
  t.after(() => rmSync(sharedCwd, { recursive: true, force: true }))

  const cacheDir = path.join(home, '.gemini', 'antigravity-cli', 'cache')
  const convDir = path.join(home, '.gemini', 'antigravity-cli', 'conversations')
  mkdirSync(cacheDir, { recursive: true })
  mkdirSync(convDir, { recursive: true })

  const pointerWinnerConv = 'conv-shared-winner-599'
  writeFileSync(
    path.join(cacheDir, 'last_conversations.json'),
    JSON.stringify({ [sharedCwd]: pointerWinnerConv }),
  )

  const writeTranscriptOwner = (convId, name, fleetId) => {
    const logDir = path.join(home, '.gemini', 'antigravity-cli', 'brain', convId, '.system_generated', 'logs')
    mkdirSync(logDir, { recursive: true })
    writeFileSync(
      path.join(logDir, 'transcript.jsonl'),
      `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: `Logged in ${fleetId}\nYour name: "${name}"` })}\n`,
    )
  }

  writeTranscriptOwner(pointerWinnerConv, 'argon-seat-599', 'fleet:agy-599')
  const winnerDb = new Database(path.join(convDir, `${pointerWinnerConv}.db`))
  winnerDb.exec('CREATE TABLE steps (idx integer, step_type integer, status integer, step_payload blob)')
  winnerDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(
    0,
    14,
    3,
    userStep(1793309897, 'Logged in fleet:agy-599\nYour name: "argon-seat-599"'),
  )
  winnerDb.close()

  const agents = []
  for (let i = 0; i < 600; i++) {
    const id = `fleet:agy-${i}`
    const name = `argon-seat-${i}`
    if (i < 400) {
      // 400 bound agents with verified transcript.jsonl owners
      const convId = `conv-claimed-${i}`
      writeTranscriptOwner(convId, name, id)
      agents.push({
        id,
        friendly_name: name,
        cwd: sharedCwd,
        session_id: convId,
        tmux_session: `s-${i}`,
        metadata: { kind: 'agy' },
      })
    } else if (i < 550) {
      // 150 bound agents with unclaimed/not-yet-written conversations
      agents.push({
        id,
        friendly_name: name,
        cwd: sharedCwd,
        session_id: `conv-unclaimed-${i}`,
        tmux_session: `s-${i}`,
        metadata: { kind: 'agy' },
      })
    } else {
      // 50 unbound agents sharing sharedCwd (only i === 599 matches pointerWinnerConv)
      agents.push({
        id,
        friendly_name: name,
        cwd: sharedCwd,
        tmux_session: `s-${i}`,
        metadata: { kind: 'agy' },
      })
    }
  }

  const lastSeen = new Map()
  const deps = {
    home,
    lastSeen,
    log: { warn() {} },
    isNoise: () => false,
    bufferActivity() {},
  }

  // First tick warms caches and snapshots the winner conversation DB.
  await agyActivityTick(agents, deps)
  assert.equal(lastSeen.get('fleet:agy-599'), 0, 'winner seat resolved its shared-cwd conversation')
  assert.equal(lastSeen.has('fleet:agy-550'), false, 'other unbound seats refused the shared-cwd winner conversation')

  // Measure synchronous work, excluding time deliberately given to other
  // event-loop users. Total catch-up latency is measured by the corpus replay.
  let resumedAt = performance.now(), maxSliceMs = 0, yields = 0
  await agyActivityTick(agents, { ...deps, yieldControl: async () => {
    maxSliceMs = Math.max(maxSliceMs, performance.now() - resumedAt)
    yields++
    await new Promise(resolve => setImmediate(resolve))
    resumedAt = performance.now()
  } })
  maxSliceMs = Math.max(maxSliceMs, performance.now() - resumedAt)
  assert.ok(yields > 3, 'ownership, resolution and reads must release the event loop')
  assert.ok(maxSliceMs < 50, `expected synchronous slices < 50ms, got ${maxSliceMs.toFixed(2)}ms`)
  assert.equal(lastSeen.get('fleet:agy-599'), 0)
  assert.equal(lastSeen.has('fleet:agy-550'), false)
})

function toolStepWithOutcome(name, args, {
  idx = 7,
  status = 3,
  callId = 'call_900001',
  seconds = 1793309915,
  nanos = 125_000_000,
  error31 = null,
  resultText = null,
  outcome = null,
  exitCode = null,
  bg148 = null,
} = {}) {
  const call = lenField(4, Buffer.concat([
    lenField(1, callId),
    lenField(2, name),
    lenField(3, JSON.stringify(args)),
  ]))
  const tsField = lenField(1, Buffer.concat([intField(1, seconds), intField(2, nanos)]))
  const f5 = lenField(5, Buffer.concat([tsField, call]))
  const fields = [intField(1, 132), intField(4, status), f5]
  if (error31 != null) {
    fields.push(lenField(31, lenField(2, error31)))
  }
  if (resultText != null || outcome != null || exitCode != null) {
    const meta3Parts = []
    if (outcome != null) meta3Parts.push(lenField(5, outcome))
    if (exitCode != null) meta3Parts.push(lenField(10, lenField(3, intField(3, exitCode))))
    const res2Parts = []
    if (resultText != null) res2Parts.push(lenField(1, resultText))
    if (meta3Parts.length) res2Parts.push(lenField(3, Buffer.concat(meta3Parts)))
    fields.push(lenField(140, lenField(2, Buffer.concat(res2Parts))))
  }
  if (bg148) {
    const parts = []
    if (bg148.taskId) parts.push(lenField(1, bg148.taskId))
    if (bg148.logPath) parts.push(lenField(2, bg148.logPath))
    if (bg148.command) parts.push(lenField(4, bg148.command))
    if (bg148.summary) parts.push(lenField(7, bg148.summary))
    fields.push(lenField(148, Buffer.concat(parts)))
  }
  return { idx, step_type: 132, status, step_payload: Buffer.concat(fields) }
}

test('tool events carry 5.1 timestamp, correlationId, status, and activityResult digest', () => {
  // Captured live failed MCP login step: status 7 and 31.2 error text.
  const [liveFailed] = agyStepEvents(
    { idx: 6, step_type: 132, status: 7, step_payload: Buffer.from(MCP_TOOL_HEX, 'hex') },
    () => false,
    () => '2026-09-16T05:46:06.000Z',
  )
  assert.equal(liveFailed.status, 'error')
  assert.equal(liveFailed.correlationId, 'call_171354')
  assert.equal(liveFailed.ts, '2026-09-16T05:34:14.048Z', 'timestamp comes from 5.1, not now()')
  assert.deepEqual(liveFailed.result, {
    error: 'calling "tools/call": FLEET_HARNESS is required; no harness default is allowed',
  })

  // read_file: parses read range { file, start, end, total } and first-line digest.
  const [readEvt] = agyStepEvents(toolStepWithOutcome(
    'read_file',
    { Path: '/example/work/agent-runtime/agy-activity.mjs', StartLine: 1, EndLine: 800 },
    {
      callId: 'call_900010',
      outcome: 'Analyzed',
      resultText: 'Created At: 2026-11-10T18:55:47-05:00\nCompleted At: 2026-11-10T18:55:48-05:00\nShowing lines 1-800 of 1524\n1: // header',
    },
  ), () => false)
  assert.equal(readEvt.status, 'completed')
  assert.equal(readEvt.correlationId, 'call_900010')
  assert.equal(readEvt.ts, '2026-10-29T21:38:35.125Z')
  assert.deepEqual(readEvt.result, {
    line: 'Showing lines 1-800 of 1524',
    read: {
      file: '/example/work/agent-runtime/agy-activity.mjs',
      start: 1,
      end: 800,
      total: 1524,
    },
  })

  // edit_file: carries the replacement summary line in result.line.
  const [editEvt] = agyStepEvents(toolStepWithOutcome(
    'edit_file',
    { Path: '/example/deck.qmd', Target: 'old', Replacement: 'new', toolSummary: 'Update deck header' },
    {
      callId: 'call_900011',
      outcome: 'Edited',
      resultText: 'Made 1 replacement in /example/deck.qmd at line 101 (+3/-21 lines).',
    },
  ), () => false)
  assert.equal(editEvt.status, 'completed')
  assert.equal(editEvt.correlationId, 'call_900011')
  assert.equal(editEvt.arg, 'Update deck header')
  assert.deepEqual(editEvt.result, {
    line: 'Made 1 replacement in /example/deck.qmd at line 101 (+3/-21 lines).',
  })

  // run_command: preserves toolSummary in arg and input, and sets result.line from 140.2.1 or exit code.
  const [bashEvt] = agyStepEvents(toolStepWithOutcome(
    'run_command',
    { CommandLine: 'node --test agent-runtime/agy-activity.test.mjs', Cwd: '/example/work', toolSummary: 'Run agy-activity unit tests' },
    {
      callId: 'call_900012',
      outcome: 'Ran',
      exitCode: 0,
      resultText: 'exit 0\n✔ 19 tests passed',
    },
  ), () => false)
  assert.equal(bashEvt.tool, 'Bash')
  assert.equal(bashEvt.arg, 'Run agy-activity unit tests')
  assert.equal(bashEvt.input.toolSummary, 'Run agy-activity unit tests')
  assert.equal(bashEvt.status, 'completed')
  assert.equal(bashEvt.correlationId, 'call_900012')
  assert.deepEqual(bashEvt.result, { line: 'exit 0' })

  // run_command with non-zero exitCode marks status as error.
  const [failedBashEvt] = agyStepEvents(toolStepWithOutcome(
    'run_command',
    { CommandLine: 'false', Cwd: '/example/work', toolSummary: 'Failing command' },
    {
      callId: 'call_900013',
      outcome: 'Ran',
      exitCode: 2,
      resultText: 'Created At: 2026-11-10T18:55:47-05:00\nCompleted At: 2026-11-10T18:55:48-05:00\nCommand exited with code 2.',
    },
  ), () => false)
  assert.equal(failedBashEvt.status, 'error')
  assert.deepEqual(failedBashEvt.result, { error: 'Command exited with code 2.' })

  // Error from 140.2.1 when 31.2 is absent and outcome is 'Errored'.
  const [erroredFrom140] = agyStepEvents(toolStepWithOutcome(
    'read_file',
    { Path: '/missing/file.mjs' },
    {
      status: 3,
      outcome: 'Errored',
      resultText: 'open /missing/file.mjs: no such file or directory',
    },
  ), () => false)
  assert.equal(erroredFrom140.status, 'error')
  assert.deepEqual(erroredFrom140.result, {
    error: 'open /missing/file.mjs: no such file or directory',
  })

  // Cancelled from status 6 or outcome 'Canceled'.
  const [cancelledByStatus] = agyStepEvents(toolStepWithOutcome(
    'run_command',
    { CommandLine: 'sleep 30', toolSummary: 'Wait 30s' },
    { status: 6, outcome: 'Canceled' },
  ), () => false)
  assert.equal(cancelledByStatus.status, 'cancelled')

  // Pretty-print MCP tool (e.g. tlda/inbox) populates prettyResult with preamble stripped.
  const [inboxEvt] = agyStepEvents(toolStepWithOutcome(
    'call_mcp_tool',
    { ServerName: 'tlda', ToolName: 'inbox', Arguments: {} },
    {
      callId: 'call_900014',
      resultText: 'Created At: 2026-11-10T18:55:47-05:00\nCompleted At: 2026-11-10T18:55:48-05:00\n\n{"messages":[{"id":"m1","text":"hello"}]}',
    },
  ), () => false)
  assert.equal(inboxEvt.tool, 'tlda/inbox')
  assert.equal(inboxEvt.status, 'completed')
  assert.equal(inboxEvt.prettyResult, '{"messages":[{"id":"m1","text":"hello"}]}')
})

test('background commands emit Backgrounded on start (148) and Finished (exit N) on type 101 task_notification', () => {
  const startStep = toolStepWithOutcome(
    'run_command',
    {
      CommandLine: 'quarto render homework/homework-06.qmd',
      Cwd: '/example/homework-06',
      WaitMsBeforeAsync: 10000,
      toolSummary: 'Render homework-06 with Quarto',
    },
    {
      idx: 61,
      callId: 'call_900061',
      seconds: 1793933176,
      bg148: {
        taskId: '09e8bba7-ac3a-4a2e-b2c0-683ad11e72d2/task-61',
        logPath: 'file:///tmp/task-61.log',
        command: 'quarto render homework/homework-06.qmd',
        summary: 'Render homework-06, handout, and solutions with Quarto',
      },
    },
  )
  const [bgStart] = agyStepEvents(startStep, () => false)
  assert.equal(bgStart.tool, 'Bash')
  assert.equal(bgStart.arg, 'Backgrounded: Render homework-06, handout, and solutions with Quarto')
  assert.equal(bgStart.input.toolSummary, 'Backgrounded: Render homework-06, handout, and solutions with Quarto')
  assert.equal(bgStart.correlationId, 'call_900061')
  assert.equal(bgStart.status, 'completed')

  const notice114 = lenField(114, Buffer.concat([
    lenField(2, Buffer.concat([
      lenField(1, 'Render homework-06, handout, and solutions with Quarto finished'),
      lenField(10, lenField(3, Buffer.concat([
        lenField(1, 'quarto render homework/homework-06.qmd'),
        intField(3, 0),
      ]))),
    ])),
    lenField(3, 'task_notification'),
    lenField(4, Buffer.concat([
      lenField(3, '09e8bba7-ac3a-4a2e-b2c0-683ad11e72d2/task-61'),
      lenField(4, 'Task id "09e8bba7-ac3a-4a2e-b2c0-683ad11e72d2/task-61" finished with result:\nCommand exited with code 0.\n\nCommand output:\nOutput created: homework-06.html'),
    ])),
  ]))
  const finishStep = {
    idx: 63,
    step_type: 101,
    status: 3,
    step_payload: Buffer.concat([intField(1, 101), intField(4, 3), stamp(1793933595, 336_000_000), notice114]),
  }
  const [bgFinish] = agyStepEvents(finishStep, () => false)
  assert.equal(bgFinish.tool, 'Bash')
  assert.equal(bgFinish.arg, 'Finished: Render homework-06, handout, and solutions with Quarto (exit 0)')
  assert.equal(bgFinish.id, '09e8bba7-ac3a-4a2e-b2c0-683ad11e72d2/task-61')
  assert.equal(bgFinish.correlationId, '09e8bba7-ac3a-4a2e-b2c0-683ad11e72d2/task-61')
  assert.equal(bgFinish.status, 'completed')
  assert.equal(bgFinish.ts, '2026-11-06T02:53:15.336Z')
  assert.deepEqual(bgFinish.result, { line: 'Command exited with code 0.' })
})

test('an assistant step with field 20.3 reasoning emits _reasoning before _text when distinct, and skips identical or empty reasoning', () => {
  const withReasoning = planner(lenField(1, 'Checking the inbox now.'), lenField(3, 'Need to inspect inbox first.'))
  const events = agyStepEvents({ idx: 7, step_type: 15, step_payload: withReasoning }, () => false, () => '2026-11-13T06:00:00.000Z')
  assert.deepEqual(events.map(e => [e.tool, e.arg]), [
    ['_reasoning', 'Need to inspect inbox first.'],
    ['_text', 'Checking the inbox now.'],
  ])

  const duplicateReasoning = planner(lenField(1, 'Same text'), lenField(3, 'Same text'))
  const dupEvents = agyStepEvents({ idx: 8, step_type: 15, step_payload: duplicateReasoning }, () => false)
  assert.deepEqual(dupEvents.map(e => [e.tool, e.arg]), [['_text', 'Same text']])
})

test('supervisor epoch fast-path avoids scanning bindings on yield checkpoints and isolates unrelated agent rebinds', async t => {
  const rows0 = Array.from({ length: 450 }, (_, i) => [i, 15, assistantStep(1793309908 + i, `Agent0 reply ${i}.`)])
  const { home } = indexHome(t, 'conv-00000000', rows0)
  const convDir = path.join(home, '.gemini', 'antigravity-cli', 'conversations')
  for (const [id, text] of [['conv-1111111a', 'Stale conv1a reply.'], ['conv-1111111b', 'Fresh conv1b reply.']]) {
    const db = new Database(path.join(convDir, `${id}.db`))
    db.exec('CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer, status integer, step_payload blob)')
    db.prepare('INSERT INTO steps VALUES (0, 15, 3, ?)').run(assistantStep(1793310500, text))
    db.close()
  }

  let epoch = 0
  let getAgentsCalls = 0
  let yields = 0
  let agents = [
    { id: 'fleet:agy-0', session_id: 'conv-00000000', tmux_session: 's0', metadata: { kind: 'agy' } },
    { id: 'fleet:agy-1', session_id: 'conv-1111111a', tmux_session: 's1', metadata: { kind: 'agy' } },
    { id: 'fleet:claude-other', session_id: 'claude-1', tmux_session: 'sc', metadata: { kind: 'claude' } },
  ]
  const indexed = []
  let mode = 'quiet'
  const supervisor = createAgySupervisor({
    home,
    log: { warn: msg => assert.fail(msg) },
    getAgents: () => {
      getAgentsCalls++
      return agents
    },
    getBindingEpoch: () => epoch,
    indexEntries: entries => {
      indexed.push(...entries)
      return true
    },
    bufferActivity() {},
    yieldControl: async () => {
      yields++
      if (mode === 'non-agy-bump' && yields === 2) {
        agents = [
          agents[0],
          agents[1],
          { ...agents[2], session_id: 'claude-2' },
        ]
        epoch++
      } else if (mode === 'unrelated-agy-rebind' && yields === 2) {
        agents = [
          agents[0],
          { ...agents[1], session_id: 'conv-1111111b' },
          agents[2],
        ]
        epoch++
      }
      await new Promise(resolve => setImmediate(resolve))
    },
  })

  // 1. Quiet multi-yield sweep: epoch stays constant -> getAgents() called only once across all yields!
  await supervisor.flushActivity()
  assert.ok(yields >= 3, `expected >= 3 cooperative yields, got ${yields}`)
  assert.equal(getAgentsCalls, 1, 'quiet sweep must not re-evaluate getAgents() on 5ms yield checkpoints')
  assert.equal(indexed.filter(e => e.agent_id === 'fleet:agy-0').length, 450)
  assert.equal(indexed.filter(e => e.agent_id === 'fleet:agy-1' && e.session_id === 'conv-1111111a').length, 1)

  // 2. Non-Agy binding change during sweep: re-checks once on epoch bump, sees identical Agy signature, does not retry
  const rows0Extra = Array.from({ length: 250 }, (_, i) => [450 + i, 15, assistantStep(1793311000 + i, `Agent0 burst ${i}.`)])
  {
    const db = new Database(path.join(convDir, 'conv-00000000.db'))
    const ins = db.prepare('INSERT INTO steps VALUES (?, ?, 3, ?)')
    for (const [idx, type, payload] of rows0Extra) ins.run(idx, type, payload)
    db.close()
  }
  getAgentsCalls = 0
  yields = 0
  mode = 'non-agy-bump'
  await supervisor.flushActivity()
  assert.equal(getAgentsCalls, 2, 'non-agy epoch bump checks getAgents() once and resumes O(1) epoch checks')

  // 3. Unrelated Agy agent rebinds while fleet:agy-0 is mid-read: fleet:agy-0 finishes without aborting, and fleet:agy-1 picks up conv-1111111b
  {
    const db = new Database(path.join(convDir, 'conv-00000000.db'))
    const ins = db.prepare('INSERT INTO steps VALUES (?, ?, 3, ?)')
    for (let i = 0; i < 250; i++) {
      ins.run(700 + i, 15, assistantStep(1793312000 + i, `Agent0 wave2 ${i}.`))
    }
    db.close()
  }
  indexed.length = 0
  yields = 0
  mode = 'unrelated-agy-rebind'
  await supervisor.flushActivity()
  assert.equal(indexed.filter(e => e.agent_id === 'fleet:agy-0').length, 250, 'unaffected agent finishes once without duplicate retry')
  assert.deepEqual(
    indexed.filter(e => e.agent_id === 'fleet:agy-1').map(e => [e.session_id, e.text]),
    [['conv-1111111b', 'Fresh conv1b reply.']],
  )
})

test('5892-row permission ledger + 191 agy agents keeps checkpoint verification under 5ms', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'agy-ledger-bench-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const home = path.join(dir, 'home')
  const convDir = path.join(home, '.gemini', 'antigravity-cli', 'conversations')
  mkdirSync(convDir, { recursive: true })

  let bindingEpoch = 0
  let cachedProjected = null
  let cachedEpoch = -1
  const ledgerPath = path.join(dir, 'permission-ledger.sqlite')
  const ledger = createPermissionLedger(ledgerPath, {
    onProcessBindingChange: () => {
      bindingEpoch++
      cachedProjected = null
    },
  })
  t.after(() => ledger.close())

  const grantJson = JSON.stringify({ profile: 'worker', tools: ['inbox', 'chat'] })
  const now = '2026-11-19T15:00:00.000Z'
  const daemonKey = 'mini:testing'
  const populate = ledger.db.transaction(() => {
    const stmt = ledger.db.prepare(`
      INSERT INTO permission_grants (
        id, permission_grant, updated_at, source,
        friendly_name, session_id, session_kind, session_path,
        tmux_session, model, machine_id, env_name, daemon_key, cwd, last_seen, dead
      ) VALUES (?, ?, ?, 'spawn', ?, ?, ?, NULL, ?, 'gemini-2.5-pro', 'mini', 'testing', ?, ?, ?, 0)
    `)
    for (let i = 0; i < 5892; i++) {
      const isAgy = i < 191
      const convId = isAgy ? `00000000-0000-4000-8000-${String(i).padStart(12, '0')}` : `claude-sess-${i}`
      stmt.run(
        `fleet:bench-${i}`,
        grantJson,
        now,
        `bench-${i}`,
        convId,
        isAgy ? 'agy' : 'claude',
        isAgy ? `tmux-agy-${i}` : (i < 500 ? `tmux-claude-${i}` : null),
        daemonKey,
        `/tmp/work-${i % 20}`,
        now,
      )
    }
  })
  populate()
  bindingEpoch++

  // Create SQLite conversation DB for agent 0 with 450 rows so it yields multiple times, plus settled DBs for several peers.
  for (let i = 0; i < 12; i++) {
    const convId = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`
    const db = new Database(path.join(convDir, `${convId}.db`))
    db.exec('CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer, status integer, step_payload blob)')
    const ins = db.prepare('INSERT INTO steps VALUES (?, ?, 3, ?)')
    const count = i === 0 ? 450 : 2
    for (let r = 0; r < count; r++) {
      ins.run(r, 15, assistantStep(1793309908 + r, `Bench agent ${i} step ${r}.`))
    }
    db.close()
  }

  // Measure legacy uncached full-ledger check (simulating data_version invalidation from grant writes)
  const legacyCheckStart = performance.now()
  ledger._bindingSummariesCache = null
  const legacyProjected = projectJsonlAgentsFromProcessBindings(ledger.listProcessBindingSummaries(), { daemonKey })
  const legacySig = JSON.stringify(legacyProjected.filter(a => a?.metadata?.kind === 'agy'))
  const legacyCheckMs = performance.now() - legacyCheckStart
  assert.equal(legacyProjected.filter(a => a?.metadata?.kind === 'agy').length, 191)
  assert.ok(legacySig.length > 1000)

  let ledgerScanCount = 0
  const currentJsonlBindingAgents = () => {
    if (cachedProjected && cachedEpoch === bindingEpoch) return cachedProjected
    ledgerScanCount++
    const epoch = bindingEpoch
    const projected = Object.freeze(
      projectJsonlAgentsFromProcessBindings(ledger.listProcessBindingSummaries(), { daemonKey }),
    )
    if (epoch === bindingEpoch) {
      cachedProjected = projected
      cachedEpoch = epoch
    }
    return projected
  }

  let yieldCount = 0
  let maxResumeCheckMs = 0
  const supervisor = createAgySupervisor({
    home,
    log: { warn: msg => assert.fail(msg) },
    getAgents: currentJsonlBindingAgents,
    getBindingEpoch: () => bindingEpoch,
    indexEntries: () => true,
    bufferActivity() {},
    yieldControl: async () => {
      yieldCount++
      await new Promise(resolve => setImmediate(resolve))
      const t0 = performance.now()
      // Next synchronous slice begins immediately after this promise resolves (running checkCurrent() first).
      queueMicrotask(() => {
        const dt = performance.now() - t0
        if (dt > maxResumeCheckMs) maxResumeCheckMs = dt
      })
    },
  })

  await supervisor.flushActivity()
  // Quiet second tick across all 191 bound Agy agents (unchanged DBs hit sigMap + cached epoch):
  const quietTickStart = performance.now()
  await supervisor.flushActivity()
  const quietTickMs = performance.now() - quietTickStart

  t.diagnostic(
    `5892-row ledger benchmark: legacyCheckMs=${legacyCheckMs.toFixed(2)}ms, ` +
    `maxResumeCheckMs=${maxResumeCheckMs.toFixed(3)}ms, quiet191AgentTickMs=${quietTickMs.toFixed(2)}ms, ` +
    `ledgerScanCount=${ledgerScanCount}, yieldCount=${yieldCount}`,
  )
  assert.equal(ledgerScanCount, 1, '5,892-row ledger must be scanned once across both sweeps when bindings are unchanged')
  assert.ok(maxResumeCheckMs < 5, `yield resume checkCurrent() slice must be < 5ms, got ${maxResumeCheckMs.toFixed(3)}ms`)
})

// ---- an AGY edit, settled, names the AGY agent ----
//
// The whole daemon path on real parts: the tick reads a conversation DB, hands
// its events to bufferActivity, which (as bin/fleet-daemon.mjs bufferActivity
// does) records each event's edit_operation; the settle's Tlda-Actor trailer
// comes from the real ingester and edit-operation store.
async function agySettleHarness(t) {
  const execFile = promisify(execFileCb)
  const git = (cwd, args) => execFile('git', args, { cwd, encoding: 'utf8', timeout: 30000 })
  const quiet = { info() {}, warn() {}, error() {} }
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'agy-settle-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const remote = path.join(root, 'server.git')
  const checkout = path.join(root, 'checkout')
  const home = path.join(root, 'home')
  mkdirSync(path.join(root, 'config'))
  await git(root, ['init', '--bare', remote])
  await git(root, ['init', '-b', 'main', checkout])
  await git(checkout, ['config', 'user.name', 'fixture'])
  await git(checkout, ['config', 'user.email', 'fixture@example.test'])
  writeFileSync(path.join(checkout, 'main.tex'), 'base\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-m', 'base'])
  const convId = 'aaaaaaaa-bbbb-4ccc-8ddd-0000000000ed'
  const cacheDir = path.join(home, '.gemini', 'antigravity-cli', 'cache')
  mkdirSync(cacheDir, { recursive: true })
  writeFileSync(path.join(cacheDir, 'last_conversations.json'), JSON.stringify({ [checkout]: convId }))
  const convDir = path.join(home, '.gemini', 'antigravity-cli', 'conversations')
  mkdirSync(convDir, { recursive: true })
  const dbPath = path.join(convDir, `${convId}.db`)
  const db = new Database(dbPath)
  db.exec('CREATE TABLE steps (idx integer, step_type integer, status integer, step_payload blob)')
  db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(0, 14, 3, userStep(1793309897, 'Fix the abstract.'))
  db.close()
  const agent = { id: 'fleet:agy-editor', cwd: checkout, tmux_session: 'agy-editor', metadata: { kind: 'agy' } }
  const store = new EditOperationStore(path.join(root, 'edit-operations.sqlite'))
  t.after(() => store.close())
  const ingestor = createJsonlIngestor({
    configDir: path.join(root, 'config'), cursorsFile: path.join(root, 'config', 'cursors.json'),
    projectsDir: root, jsonlTranscriptRoots: [path.join(root, 'transcripts')],
    daemonDir: fileURLToPath(new URL('../bin', import.meta.url)),
    log: quiet, sendMsg: () => true, sendMsgWithReply: async () => ({}),
    isConnected: () => true, isServerReady: () => true,
    getAgents: () => [agent], listSessions: async () => ({ sessions: [] }),
    selectAgentKind: () => 'claude',
    harnessAdapters: { claude: { activity: { kind: 'claude', backfillSearch: false } } },
    bufferActivity: () => true, extractActivityEvents: () => [],
    daemonKey: 'test:testing', editOperationStore: store,
  })
  const sync = createGitProjectSync({
    sourceDir: checkout, project: 'paper', daemonId: 'daemon-a', bindingId: 'binding-a', remote, log: quiet,
    resolveActor: async (members, readContent) => {
      if (!members.length) return { unknown: 'no-members' }
      const found = await ingestor.resolveCommittedEditor(checkout, members, readContent)
      return found ? { actor: found } : { unknown: 'no-observed-edit' }
    },
    settleActor: (members, readContent, revision) => ingestor.settleCommittedEdits(checkout, members, readContent, revision),
    onSubmitted: async () => {},
  })
  const lastSeen = new Map()
  const buffered = []
  const deps = {
    home, lastSeen, isNoise: () => false, log: quiet,
    bufferActivity: (agentId, events) => {
      buffered.push(...events)
      for (const evt of events) {
        const operation = evt.input?.edit_operation
        if (operation) ingestor.recordEdit(agentId, evt.input.file_path, { ...operation, operation_id: `${agentId}:${operation.operation_id}` })
      }
    },
    recordCommand: (agentId, command, workdir) => ingestor.recordCommand(agentId, command, workdir),
  }
  await agyActivityTick([agent], deps)
  assert.equal(lastSeen.get(agent.id), 0, 'first sight snapshots the conversation')
  return {
    agent, checkout, store, buffered,
    file: path.join(checkout, 'main.tex'),
    async step(idx, payload) {
      const d = new Database(dbPath)
      d.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(idx, payload.step_type, payload.status, payload.step_payload)
      d.close()
      await agyActivityTick([agent], deps)
    },
    async settle() {
      const result = await sync.submitCurrent()
      assert.equal(result.ok, true, JSON.stringify(result))
      return parseActorTrailers((await git(checkout, ['log', '-1', '--format=%B', result.revision])).stdout)
    },
  }
}

test('an AGY edit_file, settled, names the AGY agent', async t => {
  const h = await agySettleHarness(t)
  writeFileSync(h.file, 'An abstract with substance.\n')
  await h.step(1, toolStepWithOutcome('edit_file', { Path: h.file, Target: 'base', Replacement: 'An abstract with substance.' },
    { idx: 1, callId: 'call_3', outcome: 'Edited', resultText: 'Made 1 replacement.' }))
  assert.equal(h.buffered.at(-1)?.tool, 'Edit')
  const trailers = await h.settle()
  assert.equal(trailers.actor, h.agent.id, `the settle names the AGY agent (got ${JSON.stringify(trailers)})`)
  const opId = `${h.agent.id}:agy:aaaaaaaa-bbbb-4ccc-8ddd-0000000000ed#1:call_3`
  assert.equal(h.store.state(opId)?.state, 'settled', 'the settle consumed the AGY record')
})

// An agy edit replaces a snippet, like a Claude Edit. Hashing the snippet's
// lines as whole lines meant an edit to part of a line matched no committed
// line, and the settle stamped no-observed-edit over the agy agent.
test('an AGY edit_file to part of a line, settled, names the AGY agent', async t => {
  const h = await agySettleHarness(t)
  writeFileSync(h.file, 'A based abstract with substance.\n')
  await h.step(1, toolStepWithOutcome('edit_file', { Path: h.file, Target: 'base', Replacement: 'based abstract with' },
    { idx: 1, callId: 'call_5', outcome: 'Edited', resultText: 'Made 1 replacement.' }))
  assert.equal(h.buffered.at(-1)?.tool, 'Edit')
  const trailers = await h.settle()
  assert.equal(trailers.actor, h.agent.id, `the settle names the AGY agent (got ${JSON.stringify(trailers)})`)
})

test('an AGY replace_file_content spanning lines from mid-line, settled, names the AGY agent', async t => {
  const h = await agySettleHarness(t)
  writeFileSync(h.file, 'The base case.\nA whole new line.\nThe end of it.\n')
  await h.step(1, toolStepWithOutcome('replace_file_content', { TargetFile: h.file, TargetContent: 'base', ReplacementContent: 'base case.\nA whole new line.\nThe end' },
    { idx: 1, callId: 'call_6', outcome: 'Edited', resultText: 'Made 1 replacement.' }))
  assert.equal(h.buffered.at(-1)?.tool, 'Edit')
  const trailers = await h.settle()
  assert.equal(trailers.actor, h.agent.id, `the settle names the AGY agent (got ${JSON.stringify(trailers)})`)
})

test('an AGY multi-line edit whose whole lines never landed credits nobody', async t => {
  const h = await agySettleHarness(t)
  await h.step(1, toolStepWithOutcome('replace_file_content', { TargetFile: h.file, TargetContent: 'base', ReplacementContent: 'base\nA line that never landed.\nend' },
    { idx: 1, callId: 'call_7', outcome: 'Edited', resultText: 'Made 1 replacement.' }))
  writeFileSync(h.file, 'Written by nobody the daemon saw.\n')
  const trailers = await h.settle()
  assert.equal(trailers.actor, null, `no agent is credited (got ${JSON.stringify(trailers)})`)
  assert.equal(trailers.unknown, 'no-observed-edit')
})

test('an AGY run_command that rewrites a bound file, settled, names the AGY agent', async t => {
  const h = await agySettleHarness(t)
  writeFileSync(h.file, 'rewritten from a shell\n')
  await h.step(1, toolStepWithOutcome('run_command', { CommandLine: "sed -i 's/base/rewritten from a shell/' main.tex", Cwd: h.checkout },
    { idx: 1, callId: 'call_4', exitCode: 0, resultText: '' }))
  assert.equal(h.buffered.at(-1)?.tool, 'Bash')
  const trailers = await h.settle()
  assert.equal(trailers.actor, h.agent.id, `the settle names the AGY agent (got ${JSON.stringify(trailers)})`)
})

test('terminal CortexStepStatus values (including INVALID=4, CLEARED=5, INTERRUPTED=12) settle while in-flight statuses still hold', async t => {
  for (const status of [3, 4, 5, 6, 7, 12]) {
    assert.equal(agyStepIsSettled({ status }), true, `terminal status ${status} must be settled`)
  }
  for (const status of [0, 1, 2, 8, 9, 11]) {
    assert.equal(agyStepIsSettled({ status }), false, `in-flight status ${status} must remain unsettled`)
  }

  // Real stall shape: a status-4 INVALID tool call (unknown tool) followed by
  // normal settled work and a trailing in-flight status-8 assistant row. The
  // reader must pass step 1 (status 4, classified as error) and step 2 (status 3),
  // and still hold at step 3 (status 8) until it settles.
  const home = mkdtempSync(path.join(tmpdir(), 'agy-status4-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const convId = '99b3336b-7821-4e53-b249-cd48ac42a0ee'
  const convDir = path.join(home, '.gemini/antigravity-cli/conversations')
  mkdirSync(convDir, { recursive: true })
  const dbPath = path.join(convDir, `${convId}.db`)
  const db = new Database(dbPath)
  db.exec('CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer, status integer, step_payload blob)')
  const insert = db.prepare('INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?)')
  insert.run(0, 14, 3, Buffer.concat([intField(1, 14), lenField(19, lenField(2, 'hi'))]))
  db.close()

  const agent = { id: 'fleet:status4', tmux_session: 'fleet-status4', session_id: convId, cwd: '/example/work', metadata: { kind: 'agy' } }
  const lastSeen = new Map()
  const emitted = []
  const deps = { home, lastSeen, isNoise: () => false, log: {}, bufferActivity: (_id, evts) => emitted.push(...evts) }
  await agyActivityTick([agent], deps)
  assert.equal(lastSeen.get(agent.id), 0)

  const invalidTool = toolStepWithOutcome('chat', {}, { idx: 1, status: 4, callId: 'call_401', errorText: 'unknown tool: "chat"' })
  const goodTool = toolStepWithOutcome('read_file', { Path: '/example/a.tex' }, { idx: 2, status: 3, callId: 'call_402', outcome: 'Analyzed', resultText: 'Showing lines 1-10 of 10' })
  const inFlightAssistant = { idx: 3, step_type: 15, status: 8, step_payload: Buffer.from(ASSISTANT_HEX, 'hex') }

  const db2 = new Database(dbPath)
  db2.prepare('INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?)').run(1, invalidTool.step_type, invalidTool.status, invalidTool.step_payload)
  db2.prepare('INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?)').run(2, goodTool.step_type, goodTool.status, goodTool.step_payload)
  db2.prepare('INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?)').run(3, inFlightAssistant.step_type, inFlightAssistant.status, inFlightAssistant.step_payload)
  db2.close()

  await agyActivityTick([agent], deps)
  assert.equal(lastSeen.get(agent.id), 2, 'cursor must advance past status-4 and status-3, holding before status-8')
  assert.equal(emitted.length, 2)
  assert.equal(emitted[0].tool, 'chat')
  assert.equal(emitted[0].status, 'error')
  assert.equal(emitted[1].tool, 'Read')
  assert.equal(emitted[1].status, 'completed')
  assert.equal(agyIdleEvidence(agent, { lastSeen, home }).held, true, 'in-flight status-8 tail must keep idle held')

  // Once step 3 settles to status 3, the tick consumes it and idle evidence catches up.
  const db3 = new Database(dbPath)
  db3.prepare('UPDATE steps SET status = 3 WHERE idx = 3').run()
  db3.close()
  await agyActivityTick([agent], deps)
  assert.equal(lastSeen.get(agent.id), 3)
  assert.equal(emitted.length, 3)
  assert.equal(emitted[2].tool, '_text')
  assert.equal(agyIdleEvidence(agent, { lastSeen, home }).held, false)
})

test('an in-flight background tool step does not block subsequent settled steps or thinking edges', async t => {
  const home = mkdtempSync(path.join(tmpdir(), 'agy-bg-tool-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const convId = '77a1122b-5511-4e53-b249-cd48ac42a0ff'
  const convDir = path.join(home, '.gemini/antigravity-cli/conversations')
  mkdirSync(convDir, { recursive: true })
  const dbPath = path.join(convDir, `${convId}.db`)
  const db = new Database(dbPath)
  db.exec('CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer, status integer, step_payload blob)')
  db.prepare('INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?)').run(
    0, 14, 3, Buffer.concat([intField(1, 14), lenField(19, lenField(2, 'hi'))]),
  )
  db.close()

  const agent = { id: 'fleet:bgtool', tmux_session: 'fleet-bgtool', session_id: convId, cwd: '/example/work', metadata: { kind: 'agy' } }
  const lastSeen = new Map()
  const emitted = []
  const envelopes = []
  const deps = {
    home, lastSeen, isNoise: () => false, log: {},
    bufferActivity: (_id, evts) => emitted.push(...evts),
    submitStatus: env => envelopes.push(env),
  }
  await agyActivityTick([agent], deps)
  assert.equal(lastSeen.get(agent.id), 0)

  // Step 1 is a long-running background shell command (status 2 = RUNNING).
  // Steps 2 & 3 are subsequent settled work (Read + assistant step).
  const bgCmd = toolStepWithOutcome('run_command', { CommandLine: 'sleep 600' }, { idx: 1, status: 2, callId: 'call_bg_1', resultText: '' })
  const laterRead = toolStepWithOutcome('read_file', { Path: '/example/b.tex' }, { idx: 2, status: 3, callId: 'call_bg_2', outcome: 'Analyzed', resultText: 'ok' })
  const db2 = new Database(dbPath)
  db2.prepare('INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?)').run(1, bgCmd.step_type, bgCmd.status, bgCmd.step_payload)
  db2.prepare('INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?)').run(2, laterRead.step_type, laterRead.status, laterRead.step_payload)
  db2.close()

  await agyActivityTick([agent], deps)
  assert.equal(lastSeen.get(agent.id), 2, 'cursor advances past the in-flight background tool to later settled work')
  assert.equal(emitted.length, 1)
  assert.equal(emitted[0].tool, 'Read')

  // When the background tool later settles (status 3), the next tick picks it up without regressing lastSeen.
  const db3 = new Database(dbPath)
  db3.prepare('UPDATE steps SET status = 3 WHERE idx = 1').run()
  db3.close()
  await agyActivityTick([agent], deps)
  assert.equal(lastSeen.get(agent.id), 2, 'lastSeen does not regress when an earlier pending tool settles')
  assert.equal(emitted.length, 2)
  assert.equal(emitted[1].tool, 'Bash')
})
