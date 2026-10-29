import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { agyActivityTick, agyConversationIdForCwd, agyStepEvents, protoStrings } from './agy-activity.mjs'

// Real step payloads captured from live agy sessions (hex): an assistant
// reply ("RESUMED42") and an MCP tool call (tlda login). The walker is
// schema-less, so these are the contract — a hand-built protobuf would only
// prove the walker against its own encoding.
const ASSISTANT_HEX = '080F20032ADF020A0B08B8D9A8D50610B8B4A5281802320C08B9D9A8D50610D09CB0B1013A0C08B9D9A8D50610988CCEC201420C08B9D9A8D50610988CCEC2014A7408A60A10F265182830183A28626F742D34306466356530622D383030382D346665322D396164352D66653633333363336666663042210A0973657373696F6E494412142D33373530373633303334333632383935353739482350055A17754379716175656D472D6562314D6B50343962746F515958A60A622435663963393162662D613932322D346432352D613234352D383163333733356465313638A2014E0A2436626536633161632D353066622D343634362D623562382D3937323939343930613363371001222435303932633166362D663630322D343432322D383966312D363833353432303433643761D201240A100808120C08B9D9A8D50610E081D3B1010A100803120C08B9D9A8D50610B8ABCEC20182020C08B9D9A8D50610988CCEC201A201D4020A09524553554D454434323228626F742D34306466356530622D383030382D346665322D396164352D6665363333336333666666304209524553554D454434326002728F02128C020A890201114D320F2C7B76C9FEB40257C43803F655F5DB94E17E321F15F6A04E7131EB441621CD85966D5732ED4F22829E0ACFC2AC6FE7EEB5D82B1697C7875F2677602893C902BDF4590CF2F4CD3BE8323E152736D9D5B2DB9C8A7B5B1CF5E345AD4694A205DB44C230AD65CD0B1780C66D1541491E342111AF23F04E5FBB8AAA9A7544DB5EA8507424C7E78F86F853D81280E9D5E720BE1DA33F107FB4B71A113F641FA72D8BF7D38C67CE5CDAEE7E5B7B538ABAFB5A1FDE59158DF5B6F82E6752C3280CBD1579BCEA0FC1A6209BFDF9417CACE14AB7A860124E33505ECE6EA8B22B1858D3F1DEBBFCD3098C7C92B5969DD68C5323811A42C05E40F26457E99A2CC47CEDA0B7E26872EDFF'
const MCP_TOOL_HEX = '08840120072AE9040A0B08D6D4A8D5061080ADA917180222BB020A0B63616C6C5F313731333534120D63616C6C5F6D63705F746F6F6C1A7C7B22417267756D656E7473223A7B7D2C225365727665724E616D65223A22746C6461222C22546F6F6C4E616D65223A226C6F67696E222C22746F6F6C416374696F6E223A224C6F6767696E6720696E746F20746C6461207368656C6C222C22746F6F6C53756D6D617279223A224C6F67696E20746F20746C6461227D3A9E01129B010A980101114D320F64B4F8139AA491031024A1404126BC5D40C401CE0B3FADD90D3169916B74B25F1BC603AC294C6ACE48996C76CA5F2574B29093DF94CCE9EF8DBB930056BD5060291EDEB373C41BCA90C74E7C10D3D19FA1712B3A8E2F989C5548068074744FD139463CE26C48D596D82EC062F2751B0773A783F4C239948EE5446C067992DBE4F2C49404A39394A9A177AE5BA541F0654504D9320B08D6D4A8D50610A09FC63C3A0B08D6D4A8D50610A09FC63C420C0880D5A8D50610F8E6CA940358A70A622436326262643566642D333934362D346431652D386635322D363635326565663331656534A201500A2438306264666531362D656338372D346165662D613463622D31666537343465383930643910061802222461353131386130362D363431332D343134612D626637322D313563663163366663383863D201590A0F0801120B08D6D4A8D50610E08CAE4D0A100802120C08D6D4A8D50610A0B9D4E9010A100809120C08D6D4A8D506109895DB90020A100802120C0880D5A8D5061098F3E1CC010A100807120C0880D5A8D50610E0EBCB940382020C08D6D4A8D50610C082A4CB019202072205616C6C6F77B00203FA01A001124E63616C6C696E672022746F6F6C732F63616C6C223A20464C4545545F4841524E4553532069732072657175697265643B206E6F206861726E6573732064656661756C7420697320616C6C6F776564AA082812260A110A036D6370120A746C64612F6C6F67696E10012A036D6370320A746C64612F6C6F67696E9A09660A33AA01300A110A036D6370120A746C64612F6C6F67696E2A174C6F6767696E6720696E746F20746C6461207368656C6C32020805122F0A2438306264666531362D656338372D346165662D613463622D3166653734346538393064391006AA010408012200E208B00A0A250A0A746F6F6C416374696F6E12174C6F6767696E6720696E746F20746C6461207368656C6C0A1C0A0B746F6F6C53756D6D617279120D4C6F67696E20746F20746C64610A0F0A09417267756D656E747312027B7D0A120A0A5365727665724E616D651204746C64610A110A08546F6F6C4E616D6512056C6F67696E12B0090A73456E636F756E7465726564206572726F7220696E207374657020657865637574696F6E3A2063616C6C696E672022746F6F6C732F63616C6C223A20464C4545545F4841524E4553532069732072657175697265643B206E6F206861726E6573732064656661756C7420697320616C6C6F77656432BC070A25747970652E676F6F676C65617069732E636F6D2F67656D696E695F636F6465722E53746570129207082620072A81050A0B08D6D4A8D5061080ADA917180222BB020A0B63616C6C5F313731333534120D63616C6C5F6D63705F746F6F6C1A7C7B22417267756D656E7473223A7B7D2C225365727665724E616D65223A22746C6461222C22546F6F6C4E616D65223A226C6F67696E222C22746F6F6C416374696F6E223A224C6F6767696E6720696E746F20746C6461207368656C6C222C22746F6F6C53756D6D617279223A224C6F67696E20746F20746C6461227D3A9E01129B010A980101114D320F64B4F8139AA491031024A1404126BC5D40C401CE0B3FADD90D3169916B74B25F1BC603AC294C6ACE48996C76CA5F2574B29093DF94CCE9EF8DBB930056BD5060291EDEB373C41BCA90C74E7C10D3D19FA1712B3A8E2F989C5548068074744FD139463CE26C48D596D82EC062F2751B0773A783F4C239948EE5446C067992DBE4F2C49404A39394A9A177AE5BA541F0654504D9320B08D6D4A8D50610A09FC63C3A0B08D6D4A8D50610A09FC63C420C0880D5A8D50610D8B592FF0258A70A622436326262643566642D333934362D346431652D386635322D363635326565663331656534A201500A2438306264666531362D656338372D346165662D613463622D31666537343465383930643910061802222461353131386130362D363431332D343134612D626637322D313563663163366663383863D201470A0F0801120B08D6D4A8D50610E08CAE4D0A100802120C08D6D4A8D50610A0B9D4E9010A100809120C08D6D4A8D506109895DB90020A100802120C0880D5A8D5061098F3E1CC01F2010D4C6F67696E20746F20746C6461FA01174C6F6767696E6720696E746F20746C6461207368656C6C82020C08D6D4A8D50610C082A4CB019202072205616C6C6F77B00203FA0150124E63616C6C696E672022746F6F6C732F63616C6C223A20464C4545545F4841524E4553532069732072657175697265643B206E6F206861726E6573732064656661756C7420697320616C6C6F776564AA082812260A110A036D6370120A746C64612F6C6F67696E10012A036D6370320A746C64612F6C6F67696E9A09660A33AA01300A110A036D6370120A746C64612F6C6F67696E2A174C6F6767696E6720696E746F20746C6461207368656C6C32020805122F0A2438306264666531362D656338372D346165662D613463622D3166653734346538393064391006AA010408012200FA02200A04746C646112180A0B63616C6C5F31373133353412056C6F67696E1A027B7D3A7A66696C653A2F2F2F55736572732F736B69702F2E67656D696E692F616E7469677261766974792D636C692F627261696E2F61353131386130362D363431332D343134612D626637322D3135636631633666633838632F2E73797374656D5F67656E6572617465642F73746570732F362F6F75747075742E747874'

test('protoStrings walks nested messages and never mints junk from strings', () => {
  const strings = protoStrings(Buffer.from(ASSISTANT_HEX, 'hex'))
  assert.ok(strings.includes('RESUMED42'), 'the reply text is collected')
  assert.ok(!strings.some((s) => s === 'SUMED42'), 'no phantom field parsed out of a string')
  assert.ok(strings.some((s) => s.startsWith('bot-')), 'nested ids are collected too')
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
  assert.equal(events[0].input.ToolName, 'login')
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

test('the tick snapshots on first sight and emits only newer steps', t => {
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
  agyActivityTick([agent], boundedDeps)
  assert.deepEqual(checked, [path.join(cacheDir, 'last_conversations.json')])
  assert.equal(deniedSeen.size, 0, 'denied pointer cannot discover or read session history')
  checked.length = 0
  boundedDeps.transcriptPathAllowed = file => { checked.push(file); return file.endsWith('last_conversations.json') }
  agyActivityTick([agent], boundedDeps)
  assert.deepEqual(checked, [path.join(cacheDir, 'last_conversations.json'), path.join(convDir, `${convId}.db`)])
  assert.equal(deniedSeen.size, 0, 'an allowed pointer cannot widen the database boundary')
  assert.equal(agyConversationIdForCwd(cwd, home), convId)
  const seen = new Map()
  const buffered = []
  agyActivityTick([agent], { bufferActivity: (id, evts) => buffered.push([id, evts]), log: { warn() {} }, lastSeen: seen, isNoise: () => false, home })
  assert.equal(seen.get('fleet:agy-1'), 1)
  assert.deepEqual(buffered, [], 'first sight snapshots without backfilling')
  const db2 = new Database(path.join(convDir, `${convId}.db`))
  db2.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(2, 132, 3, Buffer.from(MCP_TOOL_HEX, 'hex'))
  db2.close()
  agyActivityTick([agent], { bufferActivity: (id, evts) => buffered.push([id, evts]), log: { warn() {} }, lastSeen: seen, isNoise: () => false, home })
  assert.equal(buffered.length, 1)
  assert.equal(buffered[0][0], 'fleet:agy-1')
  assert.equal(buffered[0][1][0].tool, 'tlda/login')
  assert.equal(seen.get('fleet:agy-1'), 2)
})

test('two bound agy sessions sharing one cwd each read their own conversation', t => {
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
  agyActivityTick(agents, deps)
  assert.equal(seen.get('fleet:agy-a'), 0)
  assert.equal(seen.get('fleet:agy-b'), 0)
  const append = (id, idx, hex) => {
    const db = new Database(path.join(convDir, `${id}.db`))
    db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(idx, 132, 3, Buffer.from(hex, 'hex'))
    db.close()
  }
  append(sessionA, 1, MCP_TOOL_HEX)
  agyActivityTick(agents, deps)
  assert.deepEqual(buffered.map(([id]) => id), ['fleet:agy-a'], 'a step in A is emitted under A only')
  assert.equal(seen.get('fleet:agy-b'), 0, 'B did not read A, nor A through the pointer')
  append(sessionB, 1, MCP_TOOL_HEX)
  agyActivityTick(agents, deps)
  assert.deepEqual(buffered.map(([id]) => id), ['fleet:agy-a', 'fleet:agy-b'])
})

test('a bound session never falls back to the cwd pointer, and its database path is still checked', t => {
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
  agyActivityTick([{ id: 'fleet:agy-a', cwd, session_id: 'aaaaaaaa-0000-4000-8000-000000000001', tmux_session: 's', metadata: { kind: 'agy' } }], deps)
  assert.equal(seen.size, 0)
  assert.deepEqual(checked, [path.join(convDir, 'aaaaaaaa-0000-4000-8000-000000000001.db')])
  // A session id that is not a bare conversation id never becomes a path.
  checked.length = 0
  agyActivityTick([{ id: 'fleet:agy-x', cwd, session_id: '../../etc/x', tmux_session: 's', metadata: { kind: 'agy' } }], deps)
  assert.deepEqual(checked, [])
  assert.equal(seen.size, 0)
})
