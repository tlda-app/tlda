import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, cpSync, existsSync, readdirSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import YAML from 'yaml'
import { fileURLToPath } from 'node:url'
import { macRoleConfigTarget, macRoleListeners, macRoleLoops, assertMacRoleCheckout, applyMacRoleConfig, verifyRole, validateHostedRoleAddition, brokerHealthProblem, validateCloudRoleMigration, validateCloudLaunchChange, validateMacRoleConfigChange, checkLaunchToken, planRoleSecrets, installRoleSecrets, installRoleConfiguration, restoreRoleSecrets, runScript, transitionMacRoleConfig, brokerSettingsDrift, prepareNewCloudAccounts, planRoleBoot, roleBootLabel, renderRoleBootPlist, launchdOverride, parseRoleEnv, resolveRoleEnvironment } from './config-apply-mac-role.mjs'

const binding = (id, session) => ({ recipientId: id, hostedThreadId: session, tokenEnv: 'OWNER_TOKEN', claudeCloud: { mode: 'cli', accountContext: '/srv/claude/owner' }, fleetChat: { mode: 'local' }, documentRead: true, fleetRead: true })
const before = { tokenGating: true, hostedEvents: { namespace: 'role', callbackOrigins: [], bindings: [binding('fleet:old', 'session_old')] } }

test('new-account dry run detects missing native login without authorizing or inheriting agent credentials', () => {
  const accountContext = '/srv/claude/team', calls = [], logs = []
  const config = { cloudMachines: { team: { accountContext } } }
  const run = (command, argv, options) => {
    calls.push({ command, argv, options })
    throw Object.assign(new Error('private credential'), { status: 1,
      stdout: JSON.stringify({ loggedIn: false, authMethod: 'none', configDirectory: accountContext }) })
  }
  assert.equal(prepareNewCloudAccounts(config, ['team'], { dryRun: true, run, log: s => logs.push(s),
    environment: { PATH: '/bin', HOME: '/home/operator', CLAUDE_CODE_OAUTH_TOKEN: 'private credential', ANTHROPIC_API_KEY: 'private credential', CLAUDE_CODE_SESSION_ID: 'parent-session' } }), false)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].command, 'claude')
  assert.deepEqual(calls[0].argv, ['auth', 'status', '--json'])
  assert.deepEqual(calls[0].options.env, { PATH: '/bin', HOME: '/home/operator', CLAUDE_CONFIG_DIR: accountContext })
  assert.match(logs.join('\n'), /needs native Claude account authorization/)
  assert.doesNotMatch(logs.join('\n'), /private credential|sign-in confirmed/)
  assert.throws(() => prepareNewCloudAccounts(config, ['team'], { interactive: true, run, log() {} }), /authorization.*was not requested/)
  assert.throws(() => prepareNewCloudAccounts(config, ['team'], { authorizeAccount: 'team', interactive: false, run, log() {} }), /owner's interactive session/)
  assert.equal(calls.length, 3, 'neither implicit nor noninteractive apply starts login')
})

test('new-account apply uses native browser authorization and checks the same isolated account afterward', () => {
  const accountContext = '/srv/claude/team', calls = [], config = { cloudMachines: { team: { accountContext }, original: { accountContext: '/srv/claude/personal' } } }
  let loggedIn = false
  const run = (_command, argv, options) => {
    calls.push(argv)
    assert.equal(options.env.CLAUDE_CONFIG_DIR, accountContext)
    if (argv[1] === 'login') { assert.equal(options.stdio, 'inherit'); loggedIn = true; return }
    return JSON.stringify({ loggedIn, authMethod: loggedIn ? 'claude.ai' : 'none', orgId: loggedIn ? 'team-org' : undefined, configDirectory: accountContext })
  }
  assert.equal(prepareNewCloudAccounts(config, ['team'], { authorizeAccount: 'team', interactive: true, run, log() {} }), true)
  assert.deepEqual(calls, [['auth', 'status', '--json'], ['auth', 'login', '--claudeai'], ['auth', 'status', '--json']])
  calls.length = 0
  assert.equal(prepareNewCloudAccounts(config, ['team'], { interactive: true, run, log() {} }), false)
  assert.deepEqual(calls, [['auth', 'status', '--json']], 'existing native login is reused without rotation')
  calls.length = 0
  prepareNewCloudAccounts(config, [], { run, log() {} })
  assert.equal(calls.length, 0, 'unrelated account/configuration changes do not run authentication')
})

test('native account preparation rejects uncertain status and canceled authorization without private output', () => {
  const accountContext = '/srv/claude/team', config = { cloudMachines: { team: { accountContext } } }
  for (const body of ['private credential', JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', orgId: 'org', configDirectory: '/other' }),
    JSON.stringify({ loggedIn: true, authMethod: 'api_key', configDirectory: accountContext }),
    JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', configDirectory: accountContext })]) {
    assert.throws(() => prepareNewCloudAccounts(config, ['team'], { interactive: true, log() {}, run(_command, argv) {
      assert.equal(argv[1], 'status', 'invalid status must not start login')
      return body
    } }), error => !/private credential/.test(error.message))
  }
  assert.throws(() => prepareNewCloudAccounts(config, ['team'], { authorizeAccount: 'team', interactive: true, log() {}, run(_command, argv) {
    if (argv[1] === 'login') throw new Error('private credential')
    return JSON.stringify({ loggedIn: false, configDirectory: accountContext })
  } }), /authorization did not complete.*no role settings or processes changed/)
  assert.throws(() => prepareNewCloudAccounts(config, ['team'], { authorizeAccount: 'team', interactive: true, log() {}, run() {
    return JSON.stringify({ loggedIn: false, configDirectory: accountContext })
  } }), /still reports no native login/)
})

test('new native account authorization rejects filesystem aliases and prior account state, but admits prepared bootstrap state', t => {
  const root = mkdtempSync(join(tmpdir(), 'claude-account-custody-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const original = join(root, 'original'), prepared = join(root, 'team')
  mkdirSync(original); mkdirSync(prepared)
  const retained = JSON.stringify({ oauthAccount: { organizationUuid: 'original-org' } })
  writeFileSync(join(original, '.claude.json'), retained)
  symlinkSync(root, join(root, 'parent-alias'))
  symlinkSync(original, join(root, 'account-alias'))
  const config = account => ({ cloudMachines: { original: { accountContext: original }, team: { accountContext: account } } })
  const noCalls = () => { throw new Error('auth must not run for an alias') }
  for (const account of [original + '/.', join(root, 'parent-alias/original'), join(root, 'account-alias')]) {
    assert.throws(() => prepareNewCloudAccounts(config(account), ['team'], { authorizeAccount: 'team', interactive: true, run: noCalls, log() {} }), /aliases an existing account|must not be a symlink/)
  }
  symlinkSync(join(original, '.claude.json'), join(prepared, '.claude.json'))
  assert.throws(() => prepareNewCloudAccounts(config(prepared), ['team'], { authorizeAccount: 'team', run: noCalls, log() {} }), /must not be a symlink/)
  rmSync(join(prepared, '.claude.json'))
  let logins = 0, loggedIn = false
  const run = (_command, argv) => {
    if (argv[1] === 'login') { logins++; loggedIn = true; return }
    return JSON.stringify({ loggedIn, authMethod: loggedIn ? 'claude.ai' : 'none', orgId: loggedIn ? 'team-org' : undefined, configDirectory: prepared })
  }
  assert.throws(() => prepareNewCloudAccounts(config(prepared), ['team'], { interactive: true, run, log() {} }), /was not requested/, 'an existing undeclared directory is not implicit authorization')
  writeFileSync(join(prepared, '.claude.json'), retained)
  assert.throws(() => prepareNewCloudAccounts(config(prepared), ['team'], { authorizeAccount: 'team', interactive: true, run, log() {} }), /prior account state exists/)
  writeFileSync(join(prepared, '.claude.json'), JSON.stringify({ firstStartTime: 'bootstrap', machineID: 'bootstrap' }))
  writeFileSync(join(prepared, '.credentials.json'), 'private retained credentials')
  assert.throws(() => prepareNewCloudAccounts(config(prepared), ['team'], { authorizeAccount: 'team', interactive: true, run, log() {} }), /prior account state exists/)
  rmSync(join(prepared, '.credentials.json'))
  mkdirSync(join(prepared, 'backups'))
  assert.equal(logins, 0)
  assert.equal(prepareNewCloudAccounts(config(prepared), ['team'], { authorizeAccount: 'team', interactive: true, run, log() {} }), true, 'the actual Team preparation shape is explicitly authorizable')
  assert.equal(logins, 1)
  assert.equal(readFileSync(join(original, '.claude.json'), 'utf8'), retained)
  assert.throws(() => prepareNewCloudAccounts(config(prepared), ['team'], { authorizeAccount: 'original', run, log() {} }), /must name a newly declared/)
})

test('role apply selects only the declared testing or preview configuration', () => {
  const role = '/srv/tlda'
  assert.deepEqual(macRoleConfigTarget(role), macRoleConfigTarget(role, 'testing'))
  assert.deepEqual(macRoleConfigTarget(role, 'testing'), {
    name: 'testing', source: '/srv/tlda/config/deployments/imac-testing/server.yaml',
    installed: '/srv/tlda/data/tlda-config/server.yaml', origin: 'http://127.0.0.1:5176',
  })
  assert.deepEqual(macRoleConfigTarget(role, 'preview-store'), {
    name: 'preview', source: '/srv/tlda/config/deployments/imac-preview/server.yaml',
    installed: '/srv/tlda/data/preview-store/config/server.yaml', origin: 'http://127.0.0.1:5179',
  })
  for (const name of ['preview', 'other', '../testing', '']) assert.throws(() => macRoleConfigTarget(role, name), /supports only/)
})

test('preview broker addition, unchanged apply and removal need no hosted bindings', () => {
  const preview = { tokenGating: true }
  const broker = { ...documentedBroker(), url: 'nats://127.0.0.1:4224', clientWebsocketUrl: 'ws://127.0.0.1:4225' }
  const next = { ...preview, broker }
  assert.deepEqual(validateMacRoleConfigChange(preview, next), { added: [], brokerChanged: true })
  assert.deepEqual(validateMacRoleConfigChange(next, structuredClone(next)), { added: [] })
  assert.deepEqual(validateMacRoleConfigChange(next, preview), { added: [], brokerChanged: true })
  assert.match(brokerHealthProblem(next, { broker: 'off' }, 'preview'), /^preview server reports.*wanted "up"/)
  assert.equal(brokerHealthProblem(next, { broker: 'up' }, 'preview'), null)
  assert.throws(() => validateMacRoleConfigChange(preview, { ...next, tokenGating: false }), /preserve every unrelated/)
})

test('preview entry selection preserves unrelated configuration and rejects arbitrary programs', () => {
  const before = { tokenGating: true, classroomReaderUrls: ['https://reader.example.test/'] }
  const after = { ...before, serverEntry: 'classroom' }
  assert.deepEqual(validateMacRoleConfigChange(before, after), { added: [], serverEntryChanged: true })
  assert.deepEqual(validateMacRoleConfigChange(after, before), { added: [], serverEntryChanged: true })
  assert.throws(() => validateMacRoleConfigChange(before, { ...after, tokenGating: false }), /preserve every unrelated/)
  assert.throws(() => validateMacRoleConfigChange(before, { ...before, serverEntry: 'other-program' }), /serverEntry/)
})

test('Preview publication input apply changes only its optional local path', () => {
  const before = { serverEntry: 'classroom', tokenGating: true, classroomReaderUrls: ['https://reader.example.test/'] }
  const after = { ...before, classroomPublicationManifest: '/srv/publication/manifest.json' }
  assert.deepEqual(validateMacRoleConfigChange(before, after), { added: [], publicationManifestChanged: true })
  assert.deepEqual(validateMacRoleConfigChange(after, before), { added: [], publicationManifestChanged: true })
  assert.throws(() => validateMacRoleConfigChange(before, { ...after, tokenGating: false }), /preserve every unrelated/)
  assert.throws(() => validateMacRoleConfigChange({ tokenGating: true }, { tokenGating: true, classroomPublicationManifest: '/srv/manifest.json' }), /Classroom entry/)
  for (const path of ['', 'https://reader.example/manifest.json', 'manifest.json', null, 42, '/srv/manifest\n.json']) {
    assert.throws(() => validateMacRoleConfigChange(before, { ...before, classroomPublicationManifest: path }), /absolute local path/)
  }
})

function previewRole(t) {
  const role = mkdtempSync(join(tmpdir(), 'config-preview-role-'))
  t.after(() => rmSync(role, { recursive: true, force: true }))
  for (const directory of ['config/deployments/imac-preview', 'data/preview-store/config', 'bin', 'run']) mkdirSync(join(role, directory), { recursive: true })
  writeFileSync(join(role, 'config/imac.env'), "IMAC_ROLE_LISTENERS='preview'\n")
  writeFileSync(join(role, 'config/deploy.json'), JSON.stringify({ previewOrigin: 'https://preview.example.test' }))
  const config = { serverEntry: 'classroom', tokenGating: true, classroomReaderUrls: ['https://reader.example.test/'] }
  const target = macRoleConfigTarget(role, 'preview-store')
  writeFileSync(target.source, YAML.stringify(config)); writeFileSync(target.installed, YAML.stringify(config))
  for (const script of ['role-stop.sh', 'role-start.sh', 'role-ports.sh']) {
    writeFileSync(join(role, 'bin', script), '#!/bin/sh\nexit 99\n')
  }
  return { role, config, target }
}

test('role ownership preserves unsplit defaults and separates Preview from testing loops', t => {
  const { role } = previewRole(t)
  assert.deepEqual(macRoleListeners(role), ['preview'])
  assert.deepEqual(macRoleLoops(macRoleListeners(role)), ['preview'])
  writeFileSync(join(role, 'config/imac.env'), "export IMAC_ROLE_LISTENERS='testing static executor voice'\n")
  assert.deepEqual(macRoleLoops(macRoleListeners(role)), ['testing', 'static', 'executor', 'preview-integration', 'voice'])
  writeFileSync(join(role, 'config/imac.env'), '')
  assert.deepEqual(macRoleLoops(macRoleListeners(role)), ['testing', 'preview', 'static', 'executor', 'preview-integration', 'voice'])
  for (const value of ['preview preview', 'unknown', 'preview; touch /srv/no']) {
    writeFileSync(join(role, 'config/imac.env'), `IMAC_ROLE_LISTENERS='${value}'\n`)
    assert.throws(() => macRoleListeners(role), /distinct supported/)
  }
})

test('selected role refuses a different canonical checkout before any configuration or lifecycle mutation', async t => {
  const { role, target } = previewRole(t)
  const wrongCheckout = join(role, 'other-checkout')
  mkdirSync(wrongCheckout); symlinkSync(wrongCheckout, join(role, 'checkout'))
  const before = readFileSync(target.source, 'utf8')
  assert.throws(() => assertMacRoleCheckout(role), /canonical checkout/)
  await assert.rejects(applyMacRoleConfig({ role, envName: 'preview-store', dryRun: true }), /canonical checkout/)
  assert.equal(readFileSync(target.source, 'utf8'), before)
  assert.deepEqual(readdirSync(join(role, 'run')), [])
})

test('selected Preview path-only dry run reads the normal declaration and changes no files or processes', async t => {
  const { role, config, target } = previewRole(t)
  const runtimeRoot = fileURLToPath(new URL('../..', import.meta.url))
  symlinkSync(runtimeRoot, join(role, 'checkout'))
  const file = join(role, 'requested.yaml')
  const publicationBaseline = join(role, 'manifest.json')
  writeFileSync(publicationBaseline, JSON.stringify({ documents: { book: { name: 'book', classroomCourseId: 'course' } } }))
  writeFileSync(file, YAML.stringify({ ...config, classroomPublicationManifest: publicationBaseline }))
  const prior = [target.source, target.installed, file, join(role, 'config/imac.env')].map(path => readFileSync(path, 'utf8'))
  const calls = []
  // Simulate the main-branch Git read only. The canonical-root check, file
  // readers, schema, apply planner and early dry-run return are the real path.
  await applyMacRoleConfig({ role, envName: 'preview-store', file, dryRun: true,
    publicationBaseline, expectedPublicationBaseline: sha256(readFileSync(publicationBaseline)),
    readGit: args => { calls.push(args); return args[0] === 'symbolic-ref' ? 'main' : 'a'.repeat(40) } })
  assert.deepEqual(calls, [['symbolic-ref', '--short', 'HEAD'], ['rev-parse', 'HEAD']])
  assert.deepEqual([target.source, target.installed, file, join(role, 'config/imac.env')].map(path => readFileSync(path, 'utf8')), prior)
  assert.deepEqual(readdirSync(join(role, 'run')), [])
  await assert.rejects(applyMacRoleConfig({ role, envName: 'testing', dryRun: true }), /does not own the testing listener/)
})

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const publication = course => JSON.stringify({ documents: { book: { name: 'book', classroomCourseId: course } } })

// Only deployed-process dependencies are replaced. Configuration publication,
// admission, canonical/main/listener checks, locks and private receipts are real.
function publicationApplyRole(t) {
  const { role, config, target } = previewRole(t), calls = []
  symlinkSync(fileURLToPath(new URL('../..', import.meta.url)), join(role, 'checkout'))
  const directory = join(role, 'config-apply'), file = join(role, 'requested.yaml')
  mkdirSync(directory, { mode: 0o700 })
  let sequence = 0
  const operations = {
    requireTeachingOperation: async (...args) => { assert.deepEqual(args, ['config-apply', {}]); calls.push('guard') },
    verifyRole: async (selected, _sha, configs) => {
      assert.equal(selected, role)
      assert.deepEqual(YAML.parse(readFileSync(target.installed, 'utf8')), configs[0][1])
      calls.push('verify')
      return { preview: 200 }
    },
    runScript: async (selected, script, environment, args) => {
      assert.equal(selected, role); assert.deepEqual(environment, {}); assert.deepEqual(args, [])
      assert.ok(['role-stop.sh', 'role-start.sh'].includes(script), 'Unchanged brokers must not reach drain')
      calls.push(script)
      if (script === 'role-start.sh') writeFileSync(target.installed, readFileSync(target.source))
    },
  }
  const apply = async (wanted, options = {}) => {
    calls.length = 0
    writeFileSync(file, YAML.stringify(wanted))
    const applyLog = { directory, id: String(++sequence) }
    await applyMacRoleConfig({ role, envName: 'preview-store', file, environment: {}, applyLog, operations,
      readGit: args => args[0] === 'symbolic-ref' ? 'main' : 'a'.repeat(40), ...options })
    return applyLog
  }
  return { role, config, target, calls, apply, operations, directory }
}

test('empty-to-nonempty publication admission requires a valid readable baseline at its reviewed hash', async t => {
  const { role, config, target, calls, apply, directory } = publicationApplyRole(t)
  const baseline = join(role, 'baseline.json'), incoming = join(role, 'incoming.json')
  writeFileSync(baseline, publication('course')); writeFileSync(incoming, publication('different'))
  const wanted = { ...config, classroomPublicationManifest: incoming }, prior = readFileSync(target.source)
  const expected = sha256(readFileSync(baseline))
  const cases = [
    [{}, /requires --publication-baseline/],
    [{ publicationBaseline: 'relative.json', expectedPublicationBaseline: expected }, /requires --publication-baseline/],
    [{ publicationBaseline: baseline }, /reviewed baseline SHA-256/],
    [{ publicationBaseline: baseline, expectedPublicationBaseline: 'invalid' }, /reviewed baseline SHA-256/],
    [{ publicationBaseline: join(role, 'missing.json'), expectedPublicationBaseline: expected }, /ENOENT/],
    [{ publicationBaseline: role, expectedPublicationBaseline: expected }, /EISDIR/],
    [{ publicationBaseline: baseline, expectedPublicationBaseline: '0'.repeat(64) }, /has SHA-256/],
    [{ publicationBaseline: baseline, expectedPublicationBaseline: expected }, /retains course.*different.*Nothing was replaced/],
  ]
  for (const [options, error] of cases) {
    await assert.rejects(apply(wanted, options), error)
    assert.deepEqual(calls, ['guard'], 'Refusal precedes verification and every lifecycle/configuration mutation')
    assert.deepEqual(readFileSync(target.source), prior); assert.deepEqual(readFileSync(target.installed), prior)
    assert.deepEqual(readdirSync(join(role, 'run')), []); assert.deepEqual(readdirSync(directory), [])
  }
  for (const invalid of ['{broken', 'null', '{}', JSON.stringify({ documents: {} }),
    publication(''), publication(' course '),
    JSON.stringify({ documents: { book: { name: 'wrong', classroomCourseId: 'course' } } }),
    JSON.stringify({ documents: { book: { name: 'book', classroomCourseId: 'course' }, other: { name: 'other', classroomCourseId: 'course' } } })]) {
    writeFileSync(baseline, invalid)
    await assert.rejects(apply(wanted, { publicationBaseline: baseline, expectedPublicationBaseline: sha256(readFileSync(baseline)) }), error => {
      if (invalid === '{broken') {
        assert.ok(error.message.startsWith(`Publication baseline ${baseline} is not valid JSON: `))
        assert.ok(error.cause instanceof SyntaxError)
        assert.ok(error.message.endsWith(error.cause.message))
      }
      return true
    })
    assert.deepEqual(calls, ['guard']); assert.deepEqual(readFileSync(target.source), prior)
    assert.deepEqual(readFileSync(target.installed), prior); assert.deepEqual(readdirSync(directory), [])
  }
})

test('a reviewed baseline changed after planning refuses immediately before configuration publication', async t => {
  const { role, config, target, calls, apply, operations, directory } = publicationApplyRole(t)
  const baseline = join(role, 'baseline.json'), incoming = join(role, 'incoming.json')
  writeFileSync(baseline, publication('course')); writeFileSync(incoming, publication('course'))
  const prior = readFileSync(target.source), verify = operations.verifyRole
  operations.verifyRole = async (...args) => { const result = await verify(...args); writeFileSync(baseline, publication('different')); return result }
  await assert.rejects(apply({ ...config, classroomPublicationManifest: incoming }, {
    publicationBaseline: baseline, expectedPublicationBaseline: sha256(readFileSync(baseline)),
  }), /has SHA-256/)
  assert.deepEqual(calls, ['guard', 'verify'])
  assert.deepEqual(readFileSync(target.source), prior); assert.deepEqual(readFileSync(target.installed), prior)
  assert.deepEqual(readdirSync(join(role, 'run')), [])
  assert.deepEqual(readdirSync(directory), ['1-role-prior.json'], 'A refused install records no accepted baseline')
})

const retainedDatabase = process.env.CLASSROOM_INTAKE_DB_SNAPSHOT
const retainedPublication = process.env.CLASSROOM_PUBLICATION_MANIFEST_SNAPSHOT
const retainedHistory = process.env.CLASSROOM_PUBLICATION_HISTORY_SNAPSHOT
test('actual withdrawal and reviewed re-enable preserve retained publication, history and genuine/private permissions', {
  skip: !retainedDatabase || !retainedPublication || !retainedHistory ? 'Requires retained database, publication and actual room history' : false,
}, async t => {
  const { default: Database } = await import('better-sqlite3')
  const { ClassroomStore } = await import('../../server/lib/classroom-store.mjs')
  const { classroomCommonRoomCourse } = await import('../../server/lib/classroom-publication-course.mjs')
  const { classroomRecordingAccess } = await import('../../server/lib/classroom-recording-access.mjs')
  const { role, config, target, calls, apply, operations, directory } = publicationApplyRole(t)
  const database = join(role, 'classroom.db'), baseline = join(role, 'publication.json'), same = join(role, 'same.json'), different = join(role, 'different.json')
  const original = new Database(retainedDatabase, { readonly: true })
  await original.backup(database); original.close()
  const store = new ClassroomStore(database)
  t.after(() => store.db.close())
  cpSync(retainedPublication, baseline); cpSync(retainedPublication, same)
  const manifest = JSON.parse(readFileSync(baseline)), document = Object.keys(manifest.documents)[0]
  const courseId = manifest.documents[document].classroomCourseId
  const otherCourse = store.db.prepare('SELECT id FROM courses WHERE id<>? LIMIT 1').get(courseId)?.id
  assert.ok(otherCourse, 'A genuine different retained course must exist')
  const changed = structuredClone(manifest); changed.documents[document].classroomCourseId = otherCourse
  writeFileSync(different, JSON.stringify(changed))
  const history = join(role, 'projects', document)
  cpSync(retainedHistory, history, { recursive: true })
  const preservedFiles = [baseline, same, database, ...['sync-snapshot.json', 'changelog.jsonl.gz'].map(name => join(history, name))]
  const beforeFiles = preservedFiles.map(path => sha256(readFileSync(path)))
  const snapshot = JSON.parse(readFileSync(join(history, 'sync-snapshot.json')))
  assert.ok(snapshot.documents.length > 0 && snapshot.documents.some(row => row.state?.typeName === 'shape'), 'Measure actual populated retained history')
  const rowsDigest = () => sha256(JSON.stringify(store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(({ name }) => [name,
    store.db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all().map(row => JSON.stringify(row)).sort()])))
  const beforeRows = rowsDigest()
  const owner = store.listStudents(courseId)[0]
  assert.ok(owner)
  const principal = { role: 'student', studentId: owner.id, courseId }
  const privateAccess = () => classroomRecordingAccess({ store, principal, documentKey: document,
    recording: { room: `doc-${document}::student::${owner.id}` } })
  const assignment = store.db.prepare('SELECT handout_doc_key FROM assignments WHERE handout_doc_key IS NOT NULL LIMIT 1').get()
  assert.ok(assignment)
  const genuineCourse = () => classroomCommonRoomCourse(store, assignment.handout_doc_key, null).courseId
  const beforeGenuine = genuineCourse()
  assert.ok(beforeGenuine); assert.equal(privateAccess(), true)
  const derivedCourse = () => classroomCommonRoomCourse(store, document, YAML.parse(readFileSync(target.installed, 'utf8')).classroomPublicationManifest).courseId
  const preserve = () => {
    assert.deepEqual(preservedFiles.map(path => sha256(readFileSync(path))), beforeFiles)
    assert.equal(rowsDigest(), beforeRows); assert.equal(genuineCourse(), beforeGenuine); assert.equal(privateAccess(), true)
  }
  const baselineOptions = { publicationBaseline: baseline, expectedPublicationBaseline: sha256(readFileSync(baseline)) }
  assert.equal(derivedCourse(), null)
  const enabled = await apply({ ...config, classroomPublicationManifest: same }, baselineOptions)
  assert.deepEqual(calls, ['guard', 'verify', 'role-stop.sh', 'role-start.sh', 'verify'])
  assert.equal(derivedCourse(), courseId); preserve()
  const receipt = join(directory, `${enabled.id}-publication-baseline.json`)
  assert.deepEqual(JSON.parse(readFileSync(receipt)), { path: baseline, sha256: baselineOptions.expectedPublicationBaseline })
  assert.equal(statSync(receipt).mode & 0o777, 0o600)
  await assert.rejects(apply({ ...config, classroomPublicationManifest: different }), /retains course.*Nothing was replaced/)
  assert.deepEqual(calls, ['guard']); assert.equal(derivedCourse(), courseId); preserve()
  await apply(config)
  assert.deepEqual(calls, ['guard', 'verify', 'role-stop.sh', 'role-start.sh', 'verify'])
  assert.equal(Object.hasOwn(YAML.parse(readFileSync(target.source, 'utf8')), 'classroomPublicationManifest'), false)
  assert.equal(Object.hasOwn(YAML.parse(readFileSync(target.installed, 'utf8')), 'classroomPublicationManifest'), false)
  assert.equal(derivedCourse(), null); preserve()
  const withdrawn = readFileSync(target.source), logFiles = readdirSync(directory)
  await assert.rejects(apply({ ...config, classroomPublicationManifest: different }, baselineOptions), /retains course.*Nothing was replaced/)
  assert.deepEqual(calls, ['guard']); assert.deepEqual(readFileSync(target.source), withdrawn)
  assert.deepEqual(readFileSync(target.installed), withdrawn); assert.deepEqual(readdirSync(directory), logFiles)
  assert.equal(derivedCourse(), null); preserve()
  const raceBaseline = join(role, 'race-baseline.json')
  cpSync(baseline, raceBaseline)
  const verify = operations.verifyRole
  operations.verifyRole = async (...args) => { const result = await verify(...args); writeFileSync(raceBaseline, JSON.stringify(changed)); return result }
  await assert.rejects(apply({ ...config, classroomPublicationManifest: same }, {
    publicationBaseline: raceBaseline, expectedPublicationBaseline: baselineOptions.expectedPublicationBaseline,
  }), /has SHA-256/)
  operations.verifyRole = verify
  assert.deepEqual(calls, ['guard', 'verify']); assert.deepEqual(readFileSync(target.source), withdrawn)
  assert.deepEqual(readFileSync(target.installed), withdrawn); assert.equal(derivedCourse(), null); preserve()
  const reenabled = await apply({ ...config, classroomPublicationManifest: same }, baselineOptions)
  assert.equal(derivedCourse(), courseId); preserve()
  assert.deepEqual(JSON.parse(readFileSync(join(directory, `${reenabled.id}-publication-baseline.json`))), { path: baseline, sha256: baselineOptions.expectedPublicationBaseline })
})

test('Preview verification reads only Preview processes, configuration and origins, and detects a wrong revision', async t => {
  const { role, config, target } = previewRole(t), sha = 'a'.repeat(40)
  const requests = [], processes = []
  const options = {
    readPids: (selected, listeners) => { assert.equal(selected, role); assert.deepEqual(listeners, ['preview']); return { preview: 200, 'preview.child': 201 } },
    readProcess: (command, args) => { processes.push([command, args]); return '/srv/role/checkout/server/classroom-server.mjs' },
    requestJSON: async url => { requests.push(url); return url.endsWith('/api/build-info')
      ? { gitSha: sha, branch: 'main', service: 'classroom' } : { status: 'ok', service: 'classroom' } },
    request: () => { throw new Error('Preview must not probe the static listener') },
  }
  await verifyRole(role, sha, [[target.origin, config]], {}, null, options)
  assert.equal(processes.length, 2)
  assert.deepEqual(requests, ['http://127.0.0.1:5179/api/build-info', 'http://127.0.0.1:5179/api/health',
    'https://preview.example.test/api/build-info', 'https://preview.example.test/api/health'])
  await assert.rejects(verifyRole(role, 'b'.repeat(40), [[target.origin, config]], {}, null, options), /expected main/)
})

test('nonempty manifest replacements cannot reassign the course; input withdrawal preserves its declaration', async t => {
  const { role, config, target } = previewRole(t)
  symlinkSync(fileURLToPath(new URL('../..', import.meta.url)), join(role, 'checkout'))
  const current = join(role, 'current.json'), incoming = join(role, 'incoming.json'), file = join(role, 'requested.yaml')
  const manifest = course => ({ documents: { book: { name: 'book', classroomCourseId: course } } })
  writeFileSync(current, JSON.stringify(manifest('course')))
  const declarationBefore = readFileSync(current, 'utf8')
  const configured = { ...config, classroomPublicationManifest: current }
  writeFileSync(target.source, YAML.stringify(configured)); writeFileSync(target.installed, YAML.stringify(configured))
  const prior = readFileSync(target.source, 'utf8')
  const readGit = args => args[0] === 'symbolic-ref' ? 'main' : 'a'.repeat(40)
  for (const next of [manifest('different'), { documents: {} }]) {
    writeFileSync(incoming, JSON.stringify(next))
    writeFileSync(file, YAML.stringify({ ...config, classroomPublicationManifest: incoming }))
    await assert.rejects(applyMacRoleConfig({ role, envName: 'preview-store', file, dryRun: true, readGit }), /Nothing was replaced/)
    assert.equal(readFileSync(target.source, 'utf8'), prior)
    assert.deepEqual(readdirSync(join(role, 'run')), [])
  }
  writeFileSync(file, YAML.stringify(config))
  await applyMacRoleConfig({ role, envName: 'preview-store', file, dryRun: true, readGit })
  assert.equal(readFileSync(current, 'utf8'), declarationBefore, 'Withdrawal leaves the actual publication course declaration intact')
  assert.equal(readFileSync(target.source, 'utf8'), prior, 'A withdrawal dry run does not publish configuration')
  assert.equal(readFileSync(target.installed, 'utf8'), prior)
  assert.deepEqual(readdirSync(join(role, 'run')), [])
  writeFileSync(incoming, JSON.stringify(manifest('course')))
  writeFileSync(file, YAML.stringify({ ...config, classroomPublicationManifest: incoming }))
  await applyMacRoleConfig({ role, envName: 'preview-store', file, dryRun: true, readGit })
  assert.equal(readFileSync(target.source, 'utf8'), prior)
})

test('a selected Preview publication-path transition uses only that role scripts and never drains unchanged brokers', async t => {
  const { role, config } = previewRole(t), calls = []
  const marker = join(role, 'calls')
  for (const script of ['role-stop.sh', 'role-start.sh']) writeFileSync(join(role, 'bin', script), `#!/bin/sh\nprintf '%s\\n' '${script}' >> '${marker}'\n`)
  const next = { ...config, classroomPublicationManifest: '/srv/static-site/manifest.json' }
  assert.deepEqual(validateMacRoleConfigChange(config, next), { added: [], publicationManifestChanged: true })
  const activeBroker = value => Boolean(value.broker && value.serverEntry !== 'classroom')
  await transitionMacRoleConfig({
    install: async () => { calls.push('install') },
    stop: () => runScript(role, 'role-stop.sh', {}), start: () => runScript(role, 'role-start.sh', {}),
    losesBroker: rollback => rollback ? activeBroker(next) && !activeBroker(config) : activeBroker(config) && !activeBroker(next),
    drain: async () => { throw new Error('An unchanged broker must never reach drain') },
    verify: async () => { calls.push('verify') }, restore: async () => { calls.push('restore') },
  })
  assert.equal(readFileSync(marker, 'utf8'), 'role-stop.sh\nrole-start.sh\n')
  assert.deepEqual(calls, ['install', 'verify'])
})

test('a selected apply does not demand another owned server configuration or hosted credentials', async t => {
  const { role, config, target } = previewRole(t), sha = 'a'.repeat(40)
  writeFileSync(join(role, 'config/imac.env'), "IMAC_ROLE_LISTENERS='testing preview'\n")
  const testing = macRoleConfigTarget(role, 'testing')
  mkdirSync(join(role, 'config/deployments/imac-testing'), { recursive: true })
  writeFileSync(testing.source, YAML.stringify({ tokenGating: true,
    hostedEvents: { bindings: [{ recipientId: 'fleet:unselected', hostedThreadId: 'unselected', tokenEnv: 'UNSELECTED_CREDENTIAL' }] } }))
  // Its installed configuration is deliberately absent: neither equality nor
  // hosted-binding verification for that unselected server belongs to this apply.
  writeFileSync(join(role, 'config/deploy.json'), JSON.stringify({ testingOrigin: 'https://testing.example.test', previewOrigin: 'https://preview.example.test' }))
  const requests = []
  await verifyRole(role, sha, [[target.origin, config]], {}, null, {
    readPids: (_role, listeners) => { assert.deepEqual(listeners, ['testing', 'preview']); return { testing: 200, preview: 201 } },
    readProcess: (_command, args) => args[1] === '200' ? '/srv/checkout/server/unified-server.mjs' : '/srv/checkout/server/classroom-server.mjs',
    requestJSON: async url => {
      requests.push(url)
      return url.endsWith('/api/build-info') ? { gitSha: sha, branch: 'main', service: 'classroom' }
        : url.includes('5176') || url.includes('testing.example') ? { ok: true, store: 'up', broker: 'off' } : { status: 'ok', service: 'classroom' }
    },
  })
  assert.equal(requests.length, 8, 'Owned origins are still checked without unrelated configuration or credential requirements')
  assert.equal(existsSync(testing.installed), false)
})

test('role voice apply can remove only the direct endpoint and keeps the local bridge', () => {
  const current = { ...structuredClone(before), deepgramBridgeUrl: 'ws://127.0.0.1:8180', deepgramDirectUrl: 'wss://voice.example.test' }
  const proposed = structuredClone(current)
  delete proposed.deepgramDirectUrl
  assert.deepEqual(validateMacRoleConfigChange(current, proposed), { added: [], voiceDirectCleared: true })
  for (const mutate of [
    config => { config.deepgramDirectUrl = '' },
    config => { config.deepgramDirectUrl = 'wss://another.example.test' },
    config => { config.deepgramBridgeUrl = 'ws://127.0.0.1:9999' },
    config => { config.tokenGating = false },
    config => { config.hostedEvents.bindings.pop() },
  ]) {
    const unsafe = structuredClone(proposed)
    mutate(unsafe)
    assert.throws(() => validateMacRoleConfigChange(current, unsafe))
  }
})
const desired = () => ({ ...structuredClone(before), hostedEvents: { ...structuredClone(before.hostedEvents), bindings: [...structuredClone(before.hostedEvents.bindings), binding('fleet:new', 'session_new')] } })

const openaiBefore = () => ({ ...structuredClone(before), hostedEvents: { ...structuredClone(before.hostedEvents), bindings: [
  ...structuredClone(before.hostedEvents.bindings),
  { recipientId: 'fleet:parent', hostedThreadId: 'existing-parent-task', tokenEnv: 'OPENAI_TOKEN', documentRead: true, fleetRead: true, fleetChat: { mode: 'local' } },
] } })
const openaiDesired = () => {
  const value = openaiBefore(), parent = value.hostedEvents.bindings[1]
  parent.openaiCloud = { owner: 'existing-connection', sessionHash: 'a'.repeat(64) }
  value.hostedEvents.bindings.push({ ...structuredClone(parent), recipientId: 'fleet:pm', hostedThreadId: 'existing-pm-task',
    openaiCloud: { owner: 'existing-connection', sessionHash: 'b'.repeat(64) } })
  return value
}

const extraOpenai = (name, fingerprint) => ({ ...structuredClone(openaiDesired().hostedEvents.bindings[2]), recipientId: `fleet:${name}`, hostedThreadId: `task-${name}`, openaiCloud: { owner: 'existing-connection', sessionHash: fingerprint.repeat(64) } })

test('role apply admits explicit same-scope OpenAI members at enrollment and for an existing owner', () => {
  assert.deepEqual(validateHostedRoleAddition(openaiBefore(), openaiDesired()).map(row => row.recipientId), ['fleet:pm'])
  assert.deepEqual(validateHostedRoleAddition(openaiDesired(), openaiDesired()), [])
  const desired = openaiDesired()
  desired.hostedEvents.bindings.push(extraOpenai('extra', 'c'), extraOpenai('another', 'd'))
  assert.deepEqual(validateHostedRoleAddition(openaiBefore(), desired).map(row => row.recipientId), ['fleet:pm', 'fleet:extra', 'fleet:another'])
  assert.deepEqual(validateHostedRoleAddition(openaiDesired(), desired).map(row => row.recipientId), ['fleet:extra', 'fleet:another'])
})

test('OpenAI role apply rejects scope, credential, owner, existing-route and unrelated configuration changes', () => {
  for (const mutate of [
    c => { c.hostedEvents.bindings.pop() },
    c => { delete c.hostedEvents.bindings[1].openaiCloud },
    c => { c.hostedEvents.bindings[2].tokenEnv = 'NEW_TOKEN' },
    c => { c.hostedEvents.bindings[2].openaiCloud.owner = 'another-owner' },
    c => { c.hostedEvents.bindings[2].fleetRead = false },
    c => { c.hostedEvents.bindings[1].fleetChat = { mode: 'scoped', to: 'fleet:other' } },
    c => { c.hostedEvents.bindings[1].hostedThreadId = 'different-parent' },
    c => { c.hostedEvents.bindings[0].fleetRead = false },
    c => { c.hostedEvents.callbackOrigins.push('https://other.example') },
    c => { c.hostedEvents.bindings.push({ ...binding('fleet:extra', 'session_extra') }) },
  ]) { const value = openaiDesired(); mutate(value); assert.throws(() => validateHostedRoleAddition(openaiBefore(), value)) }
  const changed = openaiDesired(); changed.hostedEvents.bindings[1].openaiCloud.sessionHash = 'c'.repeat(64)
  assert.throws(() => validateHostedRoleAddition(openaiDesired(), changed), /preserve existing binding/)
})

test('additional OpenAI members cannot change owner scopes, selectors, credentials or existing members', () => {
  for (const mutate of [
    c => { c.hostedEvents.bindings.at(-1).tokenEnv = 'NEW_TOKEN' },
    c => { c.hostedEvents.bindings.at(-1).openaiCloud.owner = 'new-owner' },
    c => { c.hostedEvents.bindings.at(-1).documentRead = false },
    c => { c.hostedEvents.bindings.at(-1).fleetChat = { mode: 'scoped', to: 'fleet:other' } },
    c => { c.hostedEvents.bindings.at(-1).openaiCloud.sessionHash = 'b'.repeat(64) },
    c => { c.hostedEvents.bindings.at(-1).hostedThreadId = 'existing-pm-task' },
    c => { c.hostedEvents.bindings.at(-1).recipientId = 'fleet:pm' },
    c => { c.hostedEvents.bindings.at(-1).openaiCloud.sessionHash = 'c'.repeat(16) },
    c => { c.hostedEvents.bindings[1].openaiCloud.sessionHash = 'd'.repeat(64) },
    c => { c.hostedEvents.callbackOrigins.push('https://other.example') },
  ]) {
    const desired = openaiDesired(); desired.hostedEvents.bindings.push(extraOpenai('extra', 'c')); mutate(desired)
    assert.throws(() => validateHostedRoleAddition(openaiDesired(), desired))
  }
  const unknown = openaiBefore(); unknown.hostedEvents.bindings.push(extraOpenai('extra', 'c'))
  unknown.hostedEvents.bindings.at(-1).tokenEnv = 'UNCONFIGURED_OWNER_TOKEN'
  assert.throws(() => validateHostedRoleAddition(openaiBefore(), unknown), /existing owner/)
})

test('role apply admits an addition for the existing Claude owner without changing the old seat', () => {
  assert.deepEqual(validateHostedRoleAddition(before, desired()).map(b => b.recipientId), ['fleet:new'])
  assert.deepEqual(validateHostedRoleAddition(before, structuredClone(before)), [])
})

const cloudDesired = () => ({ ...openaiDesired(), exposeHostedEndpoint: true,
  cloudMachines: { 'claude-cloud-owner': { provider: 'claude', accountContext: '/srv/claude/owner' } } })

test('cloud role migration adds the existing account machine without changing bindings or exposure', () => {
  const old = { ...openaiDesired(), exposeHostedEndpoint: true }, next = cloudDesired()
  assert.throws(() => validateHostedRoleAddition(old, next), /only hosted binding additions/)
  assert.deepEqual(validateCloudRoleMigration(old, next), { added: [], removed: [], addedMachines: ['claude-cloud-owner'] })
  assert.deepEqual(next.hostedEvents, old.hostedEvents)
})

test('cloud role migration removes only one Claude binding and preserves both OpenAI bindings', () => {
  const old = cloudDesired(), next = structuredClone(old)
  const removed = next.hostedEvents.bindings.shift()
  assert.deepEqual(validateCloudRoleMigration(old, next), { added: [], removed: [removed], addedMachines: [] })
  assert.deepEqual(next.hostedEvents.bindings, old.hostedEvents.bindings.slice(1))
})

test('a second account adds its own machine and installs its launch token without changing the first account', () => {
  const old = cloudDesired()
  old.cloudMachines['claude-cloud-owner'].launch = { routineId: 'trig_personal', tokenEnv: 'TLDA_LAUNCH_TOKEN' }
  const next = structuredClone(old)
  next.cloudMachines['claude-cloud-team'] = { provider: 'claude', accountContext: '/srv/claude/team',
    launch: { routineId: 'trig_team', tokenEnv: 'TLDA_LAUNCH_TOKEN_TEAM' } }
  assert.deepEqual(validateMacRoleConfigChange(old, next), {
    added: [], removed: [], addedMachines: ['claude-cloud-team'], launchChanged: ['claude-cloud-team'],
  })
  for (const mutate of [
    c => { c.cloudMachines['claude-cloud-team'].accountContext = '/srv/claude/owner' },
    c => { c.cloudMachines['claude-cloud-team'].launch.tokenEnv = 'TLDA_LAUNCH_TOKEN' },
    c => { c.cloudMachines['claude-cloud-team'].launch.routineId = 'trig_personal' },
    c => { c.cloudMachines['claude-cloud-owner'].launch.routineId = 'trig_changed' },
    c => { c.hostedEvents.bindings.shift() },
    c => { c.tokenGating = false },
  ]) {
    const invalid = structuredClone(next); mutate(invalid)
    assert.throws(() => validateMacRoleConfigChange(old, invalid))
  }
})

test('cloud migration rejects unrelated settings, changed accounts, OpenAI removals and combined stages', () => {
  const cases = [
    value => { value.exposeHostedEndpoint = false },
    value => { value.cloudMachines['claude-cloud-owner'].accountContext = '/srv/claude/other' },
    value => { value.cloudMachines['claude-cloud-owner'].accountContext = 'relative' },
    value => { value.cloudMachines.duplicate = structuredClone(value.cloudMachines['claude-cloud-owner']) },
    value => { value.hostedEvents.bindings.shift() },
    value => { value.hostedEvents.bindings[1].fleetRead = false },
  ]
  for (const mutate of cases) {
    const old = { ...openaiDesired(), exposeHostedEndpoint: true }, next = cloudDesired()
    mutate(next)
    assert.throws(() => validateCloudRoleMigration(old, next))
  }
  for (const mutate of [
    value => { value.hostedEvents.bindings.splice(1, 1) },
    value => { delete value.cloudMachines },
    value => { value.cloudMachines['claude-cloud-owner'].accountContext = '/srv/claude/other' },
  ]) {
    const old = cloudDesired(), next = structuredClone(old)
    mutate(next)
    assert.throws(() => validateCloudRoleMigration(old, next))
  }
})

test('role apply refuses changes outside the approved owner binding addition', () => {
  const cases = [
    d => { d.tokenGating = false },
    d => { d.hostedEvents.namespace = 'other' },
    d => { d.hostedEvents.bindings.shift() },
    d => { d.hostedEvents.bindings[0].fleetRead = false },
    d => { d.hostedEvents.bindings[1].tokenEnv = 'NEW_TOKEN' },
    d => { d.hostedEvents.bindings[1].claudeCloud.accountContext = '/srv/claude/other' },
    d => { delete d.hostedEvents.bindings[1].claudeCloud },
  ]
  for (const change of cases) { const d = desired(); change(d); assert.throws(() => validateHostedRoleAddition(before, d)) }
})

test('disk-only apply admits enable, disable, interval bounds and removal to defaults', () => {
  const enabled = { ...structuredClone(before), diskHealth: { alertsEnabled: true, intervalMs: 60_000 } }
  for (const [old, next] of [
    [before, enabled],
    [enabled, { ...enabled, diskHealth: { alertsEnabled: false } }],
    [enabled, { ...enabled, diskHealth: { intervalMs: 30_000 } }],
    [enabled, { ...enabled, diskHealth: { intervalMs: 3_600_000 } }],
    [enabled, before],
  ]) assert.deepEqual(validateMacRoleConfigChange(old, next), { added: [], diskHealthChanged: true })
  assert.deepEqual(validateMacRoleConfigChange(enabled, structuredClone(enabled)), { added: [] })
})

test('disk-only apply rejects invalid settings and configurable thresholds or recipients', () => {
  for (const diskHealth of [null, [], { alertsEnabled: 'true' }, { intervalMs: 29_999 },
    { intervalMs: 3_600_001 }, { intervalMs: 30_000.5 }, { intervalMs: null },
    { thresholds: [10e9, 5e9] }, { recipients: ['app-owner-night', 'chief-mini-opus'] }]) {
    assert.throws(() => validateMacRoleConfigChange(before, { ...before, diskHealth }), /diskHealth/)
  }
})

test('disk changes cannot accompany any unrelated field, hosted additions or migration stage', () => {
  const old = cloudDesired()
  for (const mutate of [
    c => { c.tokenGating = false },
    c => { c.appName = 'changed' },
    c => { c.hostedEvents.bindings.push(binding('fleet:extra', 'session_extra')) },
    c => { c.hostedEvents.bindings.shift() },
    c => { delete c.cloudMachines },
    c => { c.hostedEvents.callbackOrigins.push('https://example.com') },
  ]) {
    const next = { ...structuredClone(old), diskHealth: { alertsEnabled: true } }
    mutate(next)
    assert.throws(() => validateMacRoleConfigChange(old, next), /preserve every unrelated/)
  }
  assert.throws(() => validateMacRoleConfigChange(openaiDesired(), {
    ...cloudDesired(), diskHealth: { alertsEnabled: true },
  }), /preserve every unrelated/)
})

test('apply dispatcher preserves hosted and staged migration decisions', () => {
  assert.deepEqual(validateMacRoleConfigChange(before, desired()), { added: validateHostedRoleAddition(before, desired()) })
  const old = openaiDesired(), machine = cloudDesired()
  // cloudDesired also carries the existing endpoint exposure flag.
  old.exposeHostedEndpoint = machine.exposeHostedEndpoint
  assert.deepEqual(validateMacRoleConfigChange(old, machine), validateCloudRoleMigration(old, machine))
  const removed = structuredClone(machine); removed.hostedEvents.bindings.shift()
  assert.deepEqual(validateMacRoleConfigChange(machine, removed), validateCloudRoleMigration(machine, removed))
})

test('owner label policy apply admits only schema-valid enable, disable, cap and removal changes', () => {
  const old = openaiDesired()
  const policy = { enabled: true, templateRecipientId: 'fleet:pm', maxMembers: 50 }
  const enabled = { ...structuredClone(old), hostedEvents: { ...structuredClone(old.hostedEvents), ownerLabelEnrollment: policy } }
  const withPolicy = value => ({ ...structuredClone(old), hostedEvents: { ...structuredClone(old.hostedEvents), ownerLabelEnrollment: value } })
  for (const [before, after] of [
    [old, enabled], [enabled, withPolicy({ ...policy, enabled: false })],
    [enabled, withPolicy({ ...policy, maxMembers: 1 })], [enabled, withPolicy({ ...policy, maxMembers: 10000 })], [enabled, old],
    [old, withPolicy({ enabled: false, templateRecipientId: 'fleet:pm' })],
  ]) assert.deepEqual(validateMacRoleConfigChange(before, after), { added: [], ownerLabelEnrollmentChanged: true })
  assert.deepEqual(validateMacRoleConfigChange(enabled, structuredClone(enabled)), { added: [] })
  for (const invalid of [null, { ...policy, enabled: 'true' }, { ...policy, maxMembers: 0 },
    { ...policy, maxMembers: 10001 }, { ...policy, templateRecipientId: 'fleet:absent' },
    { ...policy, tokenEnv: 'NEW_TOKEN' }, { ...policy, fleetRead: true }]) {
    assert.throws(() => validateMacRoleConfigChange(old, withPolicy(invalid)))
  }
})

test('owner label policy apply refuses mixed settings, binding changes and cloud migration', () => {
  const old = openaiDesired()
  for (const mutate of [
    c => { c.tokenGating = false },
    c => { c.diskHealth = { alertsEnabled: true } },
    c => { c.hostedEvents.namespace = 'other' },
    c => { c.hostedEvents.callbackOrigins.push('https://example.com') },
    c => { c.hostedEvents.bindings.push(extraOpenai('extra', 'c')) },
    c => { c.hostedEvents.bindings[2].fleetRead = false },
    c => { c.hostedEvents.bindings.shift() },
    c => { c.cloudMachines = cloudDesired().cloudMachines },
  ]) {
    const next = structuredClone(old)
    next.hostedEvents.ownerLabelEnrollment = { enabled: true, templateRecipientId: 'fleet:pm' }
    mutate(next)
    assert.throws(() => validateMacRoleConfigChange(old, next), /preserve every unrelated/)
  }
})

test('role apply verifies the requested state before claiming success', async () => {
  const calls = []
  const record = name => async () => { calls.push(name) }
  await transitionMacRoleConfig({ install: record('install'), stop: record('stop'), start: record('start'), verify: async rollback => calls.push('verify:' + rollback), restore: record('restore') })
  assert.deepEqual(calls, ['install', 'stop', 'start', 'verify:false'])
})

test('role apply restores exact previous authority before recovery startup and verifies recovery', async () => {
  const calls = []
  const record = name => async () => { calls.push(name) }
  await assert.rejects(transitionMacRoleConfig({ install: record('install'), stop: record('stop'), start: record('start'), restore: record('restore'), verify: async rollback => { calls.push('verify:' + rollback); if (!rollback) throw new Error('new binding refused') } }), /new binding refused; previous role configuration restored and verified/)
  assert.deepEqual(calls, ['install', 'stop', 'start', 'verify:false', 'stop', 'restore', 'start', 'verify:true'])
})

test('role apply reports failed recovery and does not claim restored service', async () => {
  await assert.rejects(transitionMacRoleConfig({ install: async () => {}, stop: async () => {}, start: async () => { throw new Error('start failed') }, restore: async () => {}, verify: async () => {} }), /start failed; role configuration rollback failed: start failed/)
})

test('a failed recovery stop reports rollback failure without claiming authority restoration', async () => {
  const calls = []
  await assert.rejects(transitionMacRoleConfig({
    install: async () => { calls.push('install') },
    stop: async () => { calls.push('stop'); if (calls.filter(name => name === 'stop').length === 2) throw new Error('recovery stop failed') },
    start: async () => { calls.push('start') },
    verify: async () => { calls.push('verify'); throw new Error('new route not verified') },
    restore: async () => { calls.push('restore') },
  }), error => {
    assert.match(error.message, /new route not verified; role configuration rollback failed: recovery stop failed/)
    assert.doesNotMatch(error.message, /previous role configuration restored and verified/)
    return true
  })
  assert.deepEqual(calls, ['install', 'stop', 'start', 'verify', 'stop'])
})

test('a failed install precondition neither stops services nor overwrites a changed authority', async () => {
  const unexpected = async () => { assert.fail('no role operation may run') }
  await assert.rejects(transitionMacRoleConfig({ install: async () => { throw new Error('authority changed') }, stop: unexpected, start: unexpected, restore: unexpected, verify: unexpected }), /authority changed/)
})

function brokerTransition(calls, overrides = {}) {
  return {
    install: async () => { calls.push('install') },
    stop: async options => { calls.push(options?.keepBroker ? 'stop-writers' : 'stop-all') },
    start: async options => { calls.push(options?.keepBroker ? 'start-writers' : 'start-all') },
    restore: async () => { calls.push('restore') },
    verify: async (rollback, options) => { calls.push(`verify:${rollback}:${Boolean(options?.keepBroker)}`) },
    losesBroker: rollback => !rollback,
    drain: async () => { calls.push('drain') },
    ...overrides,
  }
}

test('broker removal stops writers and drains before the broker can be stopped', async () => {
  const calls = []
  await transitionMacRoleConfig(brokerTransition(calls))
  assert.deepEqual(calls, ['install', 'stop-writers', 'drain', 'stop-all', 'start-all', 'verify:false:false'])
})

test('a refused removal preserves the broker and restores prior writers without a full stop', async () => {
  const calls = []
  await assert.rejects(transitionMacRoleConfig(brokerTransition(calls, {
    drain: async () => { calls.push('drain'); throw new Error('UP has 3 pending records') },
  })), /Broker removal refused: UP has 3 pending records; previous role configuration restored and verified with brokers kept running/)
  assert.deepEqual(calls, ['install', 'stop-writers', 'drain', 'restore', 'start-writers', 'verify:true:true'])
})

test('a failed writer stop cannot reach a full broker stop without a drain', async () => {
  const calls = []
  await assert.rejects(transitionMacRoleConfig(brokerTransition(calls, {
    stop: async options => { calls.push(options?.keepBroker ? 'stop-writers' : 'stop-all'); throw new Error('writer still running') },
    start: async () => { calls.push('start-writers'); throw new Error('live writer pidfile retained') },
  })), /brokers kept running; previous configuration recovery failed: live writer pidfile retained/)
  assert.deepEqual(calls, ['install', 'stop-writers', 'restore', 'start-writers'])
})

test('rollback drains a newly added broker before restoring a configuration without it', async () => {
  const calls = []
  await assert.rejects(transitionMacRoleConfig(brokerTransition(calls, {
    losesBroker: rollback => rollback,
    verify: async (rollback, options) => {
      calls.push(`verify:${rollback}:${Boolean(options?.keepBroker)}`)
      if (!rollback) throw new Error('candidate failed')
    },
  })), /candidate failed; previous role configuration restored and verified/)
  assert.deepEqual(calls, ['install', 'stop-all', 'start-all', 'verify:false:false', 'stop-writers', 'drain', 'stop-all', 'restore', 'start-all', 'verify:true:false'])
})

test('a refused rollback retains the candidate configuration and resumes its writers with the broker kept', async () => {
  const calls = []
  await assert.rejects(transitionMacRoleConfig(brokerTransition(calls, {
    losesBroker: rollback => rollback,
    verify: async (rollback, options) => {
      calls.push(`verify:${rollback}:${Boolean(options?.keepBroker)}`)
      if (!options?.keepBroker) throw new Error('candidate failed')
    },
    drain: async () => { calls.push('drain'); throw new Error('urgent notice unacknowledged') },
  })), /candidate failed; role configuration rollback refused: urgent notice unacknowledged; candidate configuration retained, writers verified and brokers kept running/)
  assert.deepEqual(calls, ['install', 'stop-all', 'start-all', 'verify:false:false', 'stop-writers', 'drain', 'start-writers', 'verify:false:true'])
})

test('a drain refusal with failed writer recovery never claims restored or verified service', async () => {
  for (const rollbackRefusal of [false, true]) {
    const calls = []
    await assert.rejects(transitionMacRoleConfig(brokerTransition(calls, {
      losesBroker: rollback => rollback === rollbackRefusal,
      drain: async () => { throw new Error('pending work') },
      verify: async () => { throw new Error('writers unhealthy') },
    })), error => {
      assert.match(error.message, /pending work/)
      assert.match(error.message, rollbackRefusal ? /candidate writers could not be verified/ : /previous configuration recovery failed/)
      assert.doesNotMatch(error.message, /restored and verified|writers verified/)
      return true
    })
    assert.equal(calls.filter(call => call === 'stop-all').length, rollbackRefusal ? 1 : 0)
  }
})

// The broker section exactly as the role README documents it.
const documentedBroker = () => {
  const readme = readFileSync(new URL('../../scripts/imac-role/README.md', import.meta.url), 'utf8')
  const block = readme.match(/```yaml\n(broker:\n[\s\S]*?)```/)
  assert.ok(block, 'scripts/imac-role/README.md documents no broker section')
  return YAML.parse(block[1]).broker
}

test('broker-only apply admits the documented section, its removal and a limit change', () => {
  const broker = documentedBroker()
  const withBroker = { ...structuredClone(before), broker }
  for (const [old, next] of [
    [before, withBroker],
    [withBroker, { ...withBroker, broker: { ...broker, maxBytes: 536870912 } }],
    [withBroker, before],
  ]) assert.deepEqual(validateMacRoleConfigChange(old, next), { added: [], brokerChanged: true })
  assert.deepEqual(validateMacRoleConfigChange(withBroker, structuredClone(withBroker)), { added: [] })
})

test('broker-only apply rejects sections the schema rejects', () => {
  const broker = documentedBroker()
  for (const invalid of [null, [], { ...broker, maxAge: '7d' }, { ...broker, ackWait: undefined },
    { ...broker, url: 'nats://user:pw@127.0.0.1:4222' }, { ...broker, passwordEnv: undefined },
    { ...broker, clientWebsocketUrl: 'ws://broker.example:4223' }, { ...broker, password: 'inline' }]) {
    assert.throws(() => validateMacRoleConfigChange(before, { ...before, broker: invalid }), /broker/)
  }
})

test('broker changes cannot accompany any unrelated field, hosted change or migration stage', () => {
  const old = cloudDesired()
  for (const mutate of [
    c => { c.tokenGating = false },
    c => { c.diskHealth = { alertsEnabled: true } },
    c => { c.hostedEvents.bindings.push(binding('fleet:extra', 'session_extra')) },
    c => { delete c.cloudMachines },
  ]) {
    const next = { ...structuredClone(old), broker: documentedBroker() }
    mutate(next)
    assert.throws(() => validateMacRoleConfigChange(old, next), /preserve every unrelated/)
  }
})

// A value in the wrong place may be a credential: refusals and drift reports
// name fields and rules, never values.
test('broker refusals and drift reports never repeat a value', () => {
  const secret = 'SENTINEL-SECRET-4d1f9a'
  const broker = documentedBroker()
  const refusals = []
  for (const invalid of [
    { ...broker, url: `nats://tlda-server:${secret}@127.0.0.1:4222` },
    { ...broker, url: `nats://127.0.0.1:4222/?token=${secret}` },
    { ...broker, url: `nats://127.0.0.1:4222#${secret}` },
    { ...broker, url: `nats:${secret}` },
    { ...broker, url: `nats://127.0.0.1:4222/${secret}` },
    { ...broker, clientWebsocketUrl: `ws://user:${secret}@127.0.0.1:4223` },
    { ...broker, clientWebsocketUrl: `ws://127.0.0.1:4223/?t=${secret}` },
    { ...broker, maxAge: secret },
    { ...broker, ackWait: secret },
    { ...broker, [secret]: 'x' },
    { ...broker, password: secret },
  ]) {
    try { validateMacRoleConfigChange(before, { ...before, broker: invalid }); refusals.push(null) } catch (error) { refusals.push(error.message) }
  }
  assert.equal(refusals.filter(message => message === null).length, 0, 'every invalid section is refused')
  for (const message of refusals) assert.ok(!message.includes(secret), message)

  for (const [declared, installed] of [
    [broker, { ...broker, url: `nats://u:${secret}@127.0.0.1:4222` }],
    [broker, { ...broker, [secret]: secret }],
    [broker, null], [null, { password: secret }],
  ]) {
    const message = brokerSettingsDrift(declared, installed)
    assert.ok(message && !message.includes(secret), message)
  }
  assert.equal(brokerSettingsDrift(broker, structuredClone(broker)), null)
  assert.match(brokerSettingsDrift(broker, { ...broker, maxBytes: 1 }), /maxBytes/)
})

test('after an apply the testing server must have the broker its config names', () => {
  const broker = documentedBroker()
  assert.equal(brokerHealthProblem({ broker }, { broker: 'up' }), null)
  assert.equal(brokerHealthProblem({}, { broker: 'off' }), null)
  for (const health of [{ broker: 'connecting' }, { broker: 'off' }, {}, null]) assert.match(brokerHealthProblem({ broker }, health), /wanted "up"/)
  assert.match(brokerHealthProblem({}, { broker: 'up' }), /wanted "off"/)
})

const launchBlock = { routineId: 'trig_launchowner', tokenEnv: 'TLDA_LAUNCH_TOKEN' }
const withLaunch = (launch = launchBlock) => { const value = cloudDesired(); value.cloudMachines['claude-cloud-owner'].launch = structuredClone(launch); return value }

test('launch apply admits adding, changing and removing an existing machine\'s launch routine only', () => {
  assert.deepEqual(validateCloudLaunchChange(cloudDesired(), withLaunch()), { added: [], launchChanged: ['claude-cloud-owner'] })
  assert.deepEqual(validateCloudLaunchChange(withLaunch(), withLaunch({ routineId: 'trig_other', tokenEnv: 'TLDA_LAUNCH_TOKEN' })), { added: [], launchChanged: ['claude-cloud-owner'] })
  assert.deepEqual(validateCloudLaunchChange(withLaunch(), cloudDesired()), { added: [], launchChanged: ['claude-cloud-owner'] })
  assert.deepEqual(validateMacRoleConfigChange(cloudDesired(), withLaunch()), validateCloudLaunchChange(cloudDesired(), withLaunch()), 'the dispatcher routes a launch-only change here')
  assert.deepEqual(validateMacRoleConfigChange({ ...openaiDesired(), exposeHostedEndpoint: true }, cloudDesired()).addedMachines, ['claude-cloud-owner'], 'adding a machine is still the migration stage')
})

test('launch apply refuses any other change alongside it, and an invalid or role-reserved launch block', () => {
  for (const mutate of [
    value => { value.cloudMachines['claude-cloud-owner'].accountContext = '/srv/claude/other' },
    value => { value.cloudMachines.second = { provider: 'claude', accountContext: '/srv/claude/second' } },
    value => { value.hostedEvents.bindings.shift() },
    value => { value.tokenGating = false },
  ]) {
    const next = withLaunch(); mutate(next)
    assert.throws(() => validateCloudLaunchChange(cloudDesired(), next))
    assert.throws(() => validateMacRoleConfigChange(cloudDesired(), next))
  }
  assert.throws(() => validateCloudLaunchChange(cloudDesired(), withLaunch({ routineId: 'routine_x', tokenEnv: 'T' })), /routineId/)
  assert.throws(() => validateCloudLaunchChange(cloudDesired(), withLaunch({ routineId: 'trig_x', tokenEnv: 'sk-ant-oat01-raw' })), /tokenEnv/)
  for (const tokenEnv of ['IMAC_LAUNCH', 'OWNER_TOKEN', 'HOME', 'NODE_OPTIONS']) {
    assert.throws(() => validateCloudLaunchChange(cloudDesired(), withLaunch({ routineId: 'trig_x', tokenEnv })), /tokenEnv must be TLDA_LAUNCH_TOKEN/, tokenEnv)
  }
})

test('a launch token is accepted only as a plain fire token under a launch-token name, and a refusal never repeats it', () => {
  const token = 'sk-ant-oat01-' + 'x'.repeat(40)
  assert.equal(checkLaunchToken('TLDA_LAUNCH_TOKEN', token), token)
  assert.equal(checkLaunchToken('TLDA_LAUNCH_TOKEN_DAVID', token), token)
  for (const value of [undefined, '', 'not-a-token', 'sk-ant-oat01-short', `sk-ant-oat01-${'x'.repeat(30)}; rm -rf /`]) {
    assert.throws(() => checkLaunchToken('TLDA_LAUNCH_TOKEN', value), error => /is not a routine fire token/.test(error.message) && (!value || !error.message.includes(value)))
  }
  for (const name of ['IMAC_QUARTO_R', 'OWNER_TOKEN', 'HOME', 'NODE_OPTIONS', 'TLDA_LAUNCH_TOKENX']) assert.throws(() => checkLaunchToken(name, token), /is not a launch token variable/, name)
})

// The secret install and rollback against a scratch role directory on disk.
function scratchSecrets(t) {
  const role = mkdtempSync(join(tmpdir(), 'role-secrets-'))
  t.after(() => rmSync(role, { recursive: true, force: true }))
  mkdirSync(join(role, 'config'))
  return { role, dir: join(role, 'config/secrets') }
}
const TOKEN = 'sk-ant-oat01-' + 'n'.repeat(40), OLD = 'sk-ant-oat01-' + 'o'.repeat(40)
const mode = path => statSync(path).mode & 0o777

test('a launch token is installed mode 600 in a mode-700 directory and read back; an unchanged file still has its mode enforced', t => {
  const { dir } = scratchSecrets(t)
  const plan = planRoleSecrets(dir, [{ name: 'TLDA_LAUNCH_TOKEN', value: TOKEN }])
  assert.equal(plan[0].prior, null)
  installRoleSecrets(dir, plan)
  assert.equal(readFileSync(join(dir, 'TLDA_LAUNCH_TOKEN'), 'utf8'), TOKEN)
  assert.equal(mode(join(dir, 'TLDA_LAUNCH_TOKEN')), 0o600)
  assert.equal(mode(dir), 0o700)
  chmodSync(join(dir, 'TLDA_LAUNCH_TOKEN'), 0o644); chmodSync(dir, 0o755)
  installRoleSecrets(dir, planRoleSecrets(dir, [{ name: 'TLDA_LAUNCH_TOKEN', value: TOKEN }]))
  assert.equal(mode(join(dir, 'TLDA_LAUNCH_TOKEN')), 0o600, 'byte-identical, but the mode is enforced')
  assert.equal(mode(dir), 0o700)
})

test('the plan refuses a symlinked directory or file and a name imac.env already sets', t => {
  const { role, dir } = scratchSecrets(t)
  const elsewhere = join(role, 'elsewhere'); mkdirSync(elsewhere)
  symlinkSync(elsewhere, dir)
  assert.throws(() => planRoleSecrets(dir, [{ name: 'TLDA_LAUNCH_TOKEN', value: TOKEN }]), /must be a real directory, not a symlink/)
  rmSync(dir); mkdirSync(dir, { mode: 0o700 })
  symlinkSync(join(elsewhere, 'target'), join(dir, 'TLDA_LAUNCH_TOKEN'))
  assert.throws(() => planRoleSecrets(dir, [{ name: 'TLDA_LAUNCH_TOKEN', value: TOKEN }]), /must be a regular file, not a symlink/)
  assert.equal(existsSync(join(elsewhere, 'target')), false, 'nothing was written through the link')
  rmSync(join(dir, 'TLDA_LAUNCH_TOKEN'))
  assert.throws(() => planRoleSecrets(dir, [{ name: 'TLDA_LAUNCH_TOKEN', value: TOKEN }], 'IMAC_QUARTO_R=/r\nexport TLDA_LAUNCH_TOKEN=x\n'), /already set in the role environment/)
  assert.throws(() => planRoleSecrets(dir, [{ name: 'TLDA_LAUNCH_TOKEN', value: TOKEN }], '', 12345), /not owned by this user/)
})

test('a partial install restores what it wrote, and a failed configuration publish takes the secret back', t => {
  const { dir } = scratchSecrets(t)
  mkdirSync(dir, { mode: 0o700 })
  writeFileSync(join(dir, 'TLDA_LAUNCH_TOKEN'), OLD, { mode: 0o600 })
  // The second target cannot be written: a directory occupies its place after the plan.
  const plan = planRoleSecrets(dir, [{ name: 'TLDA_LAUNCH_TOKEN', value: TOKEN }, { name: 'TLDA_LAUNCH_TOKEN_B', value: TOKEN }])
  mkdirSync(join(dir, 'TLDA_LAUNCH_TOKEN_B'))
  assert.throws(() => installRoleSecrets(dir, plan))
  assert.equal(readFileSync(join(dir, 'TLDA_LAUNCH_TOKEN'), 'utf8'), OLD, 'the first secret was restored')
  rmSync(join(dir, 'TLDA_LAUNCH_TOKEN_B'), { recursive: true })
  assert.deepEqual(readdirSync(dir), ['TLDA_LAUNCH_TOKEN'], 'no pending file is left behind')

  // The apply's install step: secrets, then the configuration publish, which fails here.
  const next = planRoleSecrets(dir, [{ name: 'TLDA_LAUNCH_TOKEN', value: TOKEN }])
  assert.throws(() => installRoleConfiguration(dir, next, () => { throw new Error('server.yaml publish failed') }), /server.yaml publish failed/)
  assert.equal(readFileSync(join(dir, 'TLDA_LAUNCH_TOKEN'), 'utf8'), OLD)
  assert.equal(mode(join(dir, 'TLDA_LAUNCH_TOKEN')), 0o600)
})

test('rollback restores the prior file or removes a new one, and leaves a file changed since alone', t => {
  const { dir } = scratchSecrets(t)
  const fresh = planRoleSecrets(dir, [{ name: 'TLDA_LAUNCH_TOKEN', value: TOKEN }])
  installRoleSecrets(dir, fresh)
  restoreRoleSecrets(fresh)
  assert.equal(existsSync(join(dir, 'TLDA_LAUNCH_TOKEN')), false, 'a file the apply created is removed')
  writeFileSync(join(dir, 'TLDA_LAUNCH_TOKEN'), OLD, { mode: 0o600 })
  const replace = planRoleSecrets(dir, [{ name: 'TLDA_LAUNCH_TOKEN', value: TOKEN }])
  installRoleSecrets(dir, replace)
  restoreRoleSecrets(replace)
  assert.equal(readFileSync(join(dir, 'TLDA_LAUNCH_TOKEN'), 'utf8'), OLD)
  const again = planRoleSecrets(dir, [{ name: 'TLDA_LAUNCH_TOKEN', value: TOKEN }])
  installRoleSecrets(dir, again)
  const someoneElse = 'sk-ant-oat01-' + 's'.repeat(40)
  writeFileSync(join(dir, 'TLDA_LAUNCH_TOKEN'), someoneElse)
  assert.throws(() => restoreRoleSecrets(again), error => /not restored because they changed after this apply wrote them: TLDA_LAUNCH_TOKEN/.test(error.message) && !error.message.includes(someoneElse) && !error.message.includes(TOKEN))
  assert.equal(readFileSync(join(dir, 'TLDA_LAUNCH_TOKEN'), 'utf8'), someoneElse, 'an intervening change is not overwritten')
})

test('install checks the directory and file again, so a symlink swapped in after the plan redirects nothing', t => {
  const { role, dir } = scratchSecrets(t)
  mkdirSync(dir, { mode: 0o700 })
  const plan = planRoleSecrets(dir, [{ name: 'TLDA_LAUNCH_TOKEN', value: TOKEN }])
  const elsewhere = join(role, 'elsewhere'); mkdirSync(elsewhere, { mode: 0o755 })
  rmSync(dir, { recursive: true }); symlinkSync(elsewhere, dir)
  assert.throws(() => installRoleSecrets(dir, plan), /must be a real directory, not a symlink/)
  assert.deepEqual(readdirSync(elsewhere), [], 'nothing was written through the swapped directory')
  assert.equal(statSync(elsewhere).mode & 0o777, 0o755, 'and its mode was not changed')
  rmSync(dir); mkdirSync(dir, { mode: 0o700 })
  const filePlan = planRoleSecrets(dir, [{ name: 'TLDA_LAUNCH_TOKEN', value: TOKEN }])
  symlinkSync(join(elsewhere, 'target'), join(dir, 'TLDA_LAUNCH_TOKEN'))
  assert.throws(() => installRoleSecrets(dir, filePlan), /must be a regular file, not a symlink/)
  assert.equal(existsSync(join(elsewhere, 'target')), false)
})

test('the apply runs role scripts without any launch token from its own environment', async t => {
  const { role } = scratchSecrets(t)
  mkdirSync(join(role, 'bin'))
  const seenFile = join(role, 'env.txt')
  const seenArgs = join(role, 'args.txt')
  writeFileSync(join(role, 'bin/print-env.sh'), `env > '${seenFile}'\nprintf '%s' "$1" > '${seenArgs}'\n`)
  await runScript(role, 'print-env.sh', { PATH: process.env.PATH, KEEP: 'kept', TLDA_LAUNCH_TOKEN: TOKEN, TLDA_LAUNCH_TOKEN_B: TOKEN }, ['--keep-broker'])
  const seen = readFileSync(seenFile, 'utf8')
  assert.match(seen, /^KEEP=kept$/m)
  assert.doesNotMatch(seen, /TLDA_LAUNCH_TOKEN/)
  assert.equal(readFileSync(seenArgs, 'utf8'), '--keep-broker')
})

// 2026-11-11: dictation through the app server's relay was cut by every app
// restart. Setting the direct URL is allowed to the role's own /voice route only.
test('role voice apply can set the direct endpoint to its own /voice route and nothing else', () => {
  const current = { ...structuredClone(before), deepgramBridgeUrl: 'ws://127.0.0.1:8180' }
  delete current.deepgramDirectUrl
  const proposed = { ...structuredClone(current), deepgramDirectUrl: 'wss://tlda.example.test/voice' }
  assert.deepEqual(validateMacRoleConfigChange(current, proposed), { added: [], voiceDirectSet: true })
  for (const mutate of [
    config => { config.deepgramDirectUrl = 'wss://tlda.example.test/elsewhere' },
    config => { config.deepgramDirectUrl = 'ws://tlda.example.test/voice' },
    config => { config.deepgramBridgeUrl = 'ws://127.0.0.1:9999' },
    config => { config.tokenGating = false },
  ]) {
    const unsafe = structuredClone(proposed)
    mutate(unsafe)
    assert.throws(() => validateMacRoleConfigChange(current, unsafe))
  }
})

test('the voice route probe proves which bridge answers, and refuses anything else with what it answered', async t => {
  const { createServer } = await import('node:http')
  const { WebSocketServer } = await import('ws')
  const { voiceBridgeInstance, voiceRouteReachesBridge } = await import('./voice-route-probe.mjs')
  const listen = async server => { await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => server.close()); return server.address().port }

  // A bridge: hello first, with its instance.
  const bridgeHttp = createServer()
  const bridge = new WebSocketServer({ server: bridgeHttp })
  bridge.on('connection', socket => socket.send(JSON.stringify({ type: 'hello', implementation: 'sdk', instance: 'bridge-a', protocol: 2 })))
  t.after(() => bridge.close())
  const bridgePort = await listen(bridgeHttp)
  assert.equal(await voiceBridgeInstance(`ws://127.0.0.1:${bridgePort}/voice`), 'bridge-a')

  // The app's fallback: an upgrade gets HTML.
  const app = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end('<!doctype html>') })
  const appPort = await listen(app)
  await assert.rejects(voiceBridgeInstance(`ws://127.0.0.1:${appPort}/voice`), /does not reach the voice bridge: an upgrade got HTTP 200 \(text\/html/)

  // Something that upgrades but is not a bridge (or a bridge older than the hello).
  const silentHttp = createServer()
  const silent = new WebSocketServer({ server: silentHttp })
  t.after(() => silent.close())
  const silentPort = await listen(silentHttp)
  await assert.rejects(voiceBridgeInstance(`ws://127.0.0.1:${silentPort}/voice`, { timeoutMs: 200 }), /sent no voice bridge hello/)

  // Nothing listening.
  await assert.rejects(voiceBridgeInstance('ws://127.0.0.1:1/voice'), /could not be reached/)

  // A bridge behind a certificate a browser would not accept: refused as the direct
  // URL, naming the certificate; accepted only as the role's own loopback bridge URL.
  const { execFileSync } = await import('node:child_process')
  const { createServer: createHttpsServer } = await import('node:https')
  const certs = mkdtempSync(join(tmpdir(), 'voice-probe-cert-'))
  t.after(() => rmSync(certs, { recursive: true, force: true }))
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
    '-keyout', join(certs, 'key.pem'), '-out', join(certs, 'cert.pem')], { stdio: 'ignore' })
  const tlsHttp = createHttpsServer({ key: readFileSync(join(certs, 'key.pem')), cert: readFileSync(join(certs, 'cert.pem')) })
  const tlsBridge = new WebSocketServer({ server: tlsHttp })
  tlsBridge.on('connection', socket => socket.send(JSON.stringify({ type: 'hello', implementation: 'sdk', instance: 'bridge-tls', protocol: 2 })))
  t.after(() => tlsBridge.close())
  const tlsPort = await listen(tlsHttp)
  await assert.rejects(voiceBridgeInstance(`wss://127.0.0.1:${tlsPort}/voice`), /presents a TLS certificate that does not verify .*a browser would refuse this route/)
  assert.equal(await voiceBridgeInstance(`wss://127.0.0.1:${tlsPort}/voice`, { loopbackBridge: true }), 'bridge-tls')
  await assert.rejects(voiceRouteReachesBridge(`wss://127.0.0.1:${tlsPort}/voice`, `wss://127.0.0.1:${tlsPort}/voice`),
    /presents a TLS certificate that does not verify/)

  // Agent shells export NODE_TLS_REJECT_UNAUTHORIZED=0, and `tlda config apply` runs
  // from one. The probe must still refuse the certificate his browser would refuse.
  const previousTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
  try {
    await assert.rejects(voiceBridgeInstance(`wss://127.0.0.1:${tlsPort}/voice`), /presents a TLS certificate that does not verify .*a browser would refuse this route/)
  } finally {
    if (previousTls === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previousTls
  }

  // The direct URL must reach the SAME bridge as the role's own bridge URL.
  const instances = { 'ws://127.0.0.1:8180': 'bridge-a', 'wss://tlda.example.test/voice': 'bridge-a', 'wss://other.example.test/voice': 'bridge-b' }
  const probe = async (url, options = {}) => {
    assert.equal(!!options.loopbackBridge, url === 'ws://127.0.0.1:8180', 'only the bridge URL is probed as the loopback bridge')
    return instances[url]
  }
  assert.equal(await voiceRouteReachesBridge('wss://tlda.example.test/voice', 'ws://127.0.0.1:8180', probe), 'bridge-a')
  await assert.rejects(voiceRouteReachesBridge('wss://other.example.test/voice', 'ws://127.0.0.1:8180', probe), /reaches a voice bridge, but not this role's: it answered as instance bridge-b/)
})

// The publication of the serve route is awaited before the probe, a failed
// publication stops the apply, and every refusal says what had already happened.
test('setting the direct voice URL publishes the route, waits for it, proves the bridge, then applies', async t => {
  const role = mkdtempSync(join(tmpdir(), 'config-testing-voice-role-'))
  t.after(() => rmSync(role, { recursive: true, force: true }))
  for (const directory of ['config/deployments/imac-testing', 'bin', 'run']) mkdirSync(join(role, directory), { recursive: true })
  writeFileSync(join(role, 'config/imac.env'), "IMAC_ROLE_LISTENERS='testing voice'\n")
  for (const script of ['role-stop.sh', 'role-start.sh', 'role-ports.sh', 'role-serve.sh']) writeFileSync(join(role, 'bin', script), '#!/bin/sh\nexit 99\n')
  symlinkSync(fileURLToPath(new URL('../..', import.meta.url)), join(role, 'checkout'))
  const target = macRoleConfigTarget(role, 'testing')
  mkdirSync(dirname(target.source), { recursive: true }); mkdirSync(dirname(target.installed), { recursive: true })
  const config = { tokenGating: true, deepgramBridgeUrl: 'ws://127.0.0.1:8180' }
  writeFileSync(target.source, YAML.stringify(config)); writeFileSync(target.installed, YAML.stringify(config))
  const directory = join(role, 'config-apply'), file = join(role, 'requested.yaml')
  mkdirSync(directory, { mode: 0o700 })
  writeFileSync(file, YAML.stringify({ ...config, deepgramDirectUrl: 'wss://tlda.example.test/voice' }))
  let sequence = 0
  const run = async ({ serve, probe }) => {
    const calls = []
    let published = false
    const operations = {
      requireTeachingOperation: async () => { calls.push('guard') },
      verifyRole: async () => { calls.push('verify'); return { testing: 200 } },
      runScript: async (_role, script) => {
        calls.push(script)
        if (script === 'role-serve.sh') {
          await new Promise(resolve => setTimeout(resolve, 30))
          if (serve === 'fail') throw new Error('role-serve.sh exited 1')
          published = true
        }
        if (script === 'role-start.sh') writeFileSync(target.installed, readFileSync(target.source))
      },
      voiceRouteReachesBridge: async (directUrl, bridgeUrl) => {
        calls.push(`probe:${published}`)
        assert.equal(directUrl, 'wss://tlda.example.test/voice'); assert.equal(bridgeUrl, 'ws://127.0.0.1:8180')
        if (probe === 'other') throw new Error(`${directUrl} reaches a voice bridge, but not this role's`)
      },
    }
    const applyLog = { directory, id: String(++sequence) }
    try {
      await applyMacRoleConfig({ role, envName: 'testing', file, environment: {}, applyLog, operations,
        readGit: args => args[0] === 'symbolic-ref' ? 'main' : 'a'.repeat(40) })
      return { calls }
    } catch (error) {
      return { calls, error }
    }
  }
  const prior = readFileSync(target.source, 'utf8')

  const failedPublication = await run({ serve: 'fail' })
  assert.match(failedPublication.error?.message || '', /Publishing the role's serve routes \(role-serve.sh\) failed: role-serve.sh exited 1\. No configuration was changed\./)
  assert.ok(!failedPublication.calls.some(call => call.startsWith('probe')), 'no probe after a failed publication')
  assert.equal(readFileSync(target.source, 'utf8'), prior)

  const wrongBridge = await run({ serve: 'ok', probe: 'other' })
  assert.match(wrongBridge.error?.message || '', /not this role's\. role-serve.sh had already published the role's tailnet serve routes .* no configuration was changed\./)
  assert.ok(wrongBridge.calls.includes('probe:true'), 'the probe ran only after the publication finished')
  assert.equal(readFileSync(target.source, 'utf8'), prior)

  const applied = await run({ serve: 'ok', probe: 'ok' })
  assert.equal(applied.error, undefined, applied.error?.stack)
  assert.deepEqual(applied.calls.slice(0, 4), ['guard', 'verify', 'role-serve.sh', 'probe:true'])
  assert.equal(YAML.parse(readFileSync(target.source, 'utf8')).deepgramDirectUrl, 'wss://tlda.example.test/voice')
})

// The boot daemon. The role, its configuration files, the planner, the apply
// path, its lock and its receipts are real; only the Mac's privileged tools
// (sudo, launchctl, plutil, stat) and /Library/LaunchDaemons are replaced, by a
// directory and an exec seam that perform the same file effects there.
function bootRole(t, { config = { tokenGating: true }, listeners = 'testing static' } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'config-role-boot-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const role = join(home, 'apps', 'tlda')
  for (const directory of ['config/deployments/imac-testing', 'bin', 'run', 'data/tlda-config']) mkdirSync(join(role, directory), { recursive: true })
  writeFileSync(join(role, 'config/imac.env'), `IMAC_ROLE_LISTENERS='${listeners}'\n`)
  for (const script of ['role-stop.sh', 'role-start.sh', 'role-ports.sh']) writeFileSync(join(role, 'bin', script), '#!/bin/sh\nexit 99\n')
  symlinkSync(fileURLToPath(new URL('../..', import.meta.url)), join(role, 'checkout'))
  const target = macRoleConfigTarget(role, 'testing')
  writeFileSync(target.source, YAML.stringify(config)); writeFileSync(target.installed, YAML.stringify(config))
  const daemons = join(home, 'LaunchDaemons'), directory = join(home, 'config-apply'), file = join(home, 'requested.yaml')
  mkdirSync(daemons); mkdirSync(directory, { mode: 0o700 })
  const plist = join(daemons, 'com.tlda.role-boot.tlda.plist')
  const mac = { overrides: {}, owners: {}, fail: new Set(), calls: [], ignoreEnable: false, onVerify: () => {} }
  const exec = (command, args) => {
    const call = [command, ...args].join(' ')
    mac.calls.push(call)
    for (const step of mac.fail) if (call.includes(step)) throw new Error(`${command} exited 1`)
    if (command === 'launchctl' && args[0] === 'print-disabled') {
      return `disabled services = {\n${Object.entries(mac.overrides).map(([label, state]) => `\t"${label}" => ${state}\n`).join('')}}\n`
    }
    if (command === 'plutil') {
      const text = readFileSync(args[1], 'utf8')
      if (!text.startsWith('<?xml') || !text.trimEnd().endsWith('</plist>')) throw new Error(`${args[1]}: Encountered unexpected character`)
      return `${args[1]}: OK\n`
    }
    if (command === 'stat') return `${mac.owners[args.at(-1)] ?? '501:20:600'}\n`
    assert.equal(command, 'sudo', `unexpected unprivileged ${call}`)
    const [tool, ...rest] = args
    if (tool === 'install') { cpSync(rest.at(-2), rest.at(-1)); mac.owners[rest.at(-1)] = '0:0:644'; return '' }
    if (tool === 'mv') { cpSync(rest[1], rest[2]); rmSync(rest[1]); mac.owners[rest[2]] = mac.owners[rest[1]]; return '' }
    if (tool === 'rm') { rmSync(rest[1], { force: true }); return '' }
    if (tool === 'launchctl' && mac.ignoreEnable) return ''
    if (tool === 'launchctl') { mac.overrides[rest[1].replace('system/', '')] = rest[0] === 'enable' ? 'enabled' : 'disabled'; return '' }
    throw new Error(`unexpected ${call}`)
  }
  const calls = []
  const operations = {
    requireTeachingOperation: async () => { calls.push('guard') },
    verifyRole: async () => { calls.push('verify'); mac.onVerify(); return {} },
    runScript: async (_role, script) => {
      calls.push(script)
      if (mac.fail.has(script)) throw new Error(`${script} exited 1`)
      if (script === 'role-start.sh') writeFileSync(target.installed, readFileSync(target.source))
    },
  }
  let sequence = 0
  const apply = async (wanted, { dryRun = false, interactive = true } = {}) => {
    calls.length = 0; mac.calls.length = 0
    writeFileSync(file, YAML.stringify(wanted))
    const applyLog = { directory, id: String(++sequence) }
    const lines = [], log = console.log
    console.log = (...items) => lines.push(items.join(' '))
    try {
      await applyMacRoleConfig({ role, envName: 'testing', file, dryRun, environment: {}, applyLog, operations,
        readGit: args => args[0] === 'symbolic-ref' ? 'main' : 'a'.repeat(40),
        boot: { directory: daemons, exec, user: 'operator', home, interactive } })
      return { output: lines.join('\n'), applyLog }
    } catch (error) {
      return { output: lines.join('\n'), applyLog, error }
    } finally { console.log = log }
  }
  return { home, role, target, config, daemons, plist, directory, mac, calls, apply }
}

const sudoCalls = mac => mac.calls.filter(call => call.startsWith('sudo '))

test('a boot dry run from a non-interactive shell renders the plist into the apply log and changes nothing', async t => {
  const { home, role, target, config, daemons, plist, directory, mac, calls, apply } = bootRole(t)
  const prior = [target.source, target.installed].map(path => readFileSync(path, 'utf8'))
  const { output, error, applyLog } = await apply({ ...config, bootAtStartup: true }, { dryRun: true, interactive: false })
  assert.equal(error, undefined, error?.stack)
  assert.match(output, new RegExp(`Add boot daemon ${plist.replace(/[.]/g, '\\.')}; launchd override: none\\. It runs role-start\\.sh at the next boot; nothing is started now\\.`))
  assert.match(output, /Restart scope in .*: none\. No network changes\./)
  const rendered = readFileSync(join(directory, `${applyLog.id}-com.tlda.role-boot.tlda.plist`), 'utf8')
  assert.match(rendered, /<string>com\.tlda\.role-boot\.tlda<\/string>/)
  assert.match(rendered, /<key>UserName<\/key>\s*<string>operator<\/string>/)
  assert.match(rendered, /<key>AbandonProcessGroup<\/key>\s*<true\/>/)
  assert.ok(rendered.includes(`<string>${home}</string>`))
  assert.ok(rendered.includes(`<string>${role}/bin/role-start.sh</string>`))
  assert.ok(rendered.includes(`<string>${role}/log/role-boot.log</string>`))
  assert.doesNotMatch(rendered, /@[A-Z]+@/)
  assert.deepEqual(readdirSync(daemons), [])
  assert.deepEqual(sudoCalls(mac), [])
  assert.deepEqual(mac.calls, ['launchctl print-disabled system'], 'only the read-only enable state is read')
  assert.deepEqual(calls, [], 'no guard, verification or role script')
  assert.deepEqual([target.source, target.installed].map(path => readFileSync(path, 'utf8')), prior)
  assert.deepEqual(readdirSync(join(role, 'run')), [])

  // Update: an installed plist that differs, or one launchd reports disabled.
  writeFileSync(plist, '<?xml version="1.0"?><plist>old</plist>\n')
  const changed = await apply({ ...config, bootAtStartup: true }, { dryRun: true, interactive: false })
  assert.match(changed.output, /Update boot daemon .* \(installed plist differs from the rendered one\); launchd override: none\./)
  writeFileSync(plist, rendered); mac.overrides['com.tlda.role-boot.tlda'] = 'disabled'
  assert.match((await apply({ ...config, bootAtStartup: true }, { dryRun: true, interactive: false })).output, /Update boot daemon .* \(launchd reports it disabled\)/)
  mac.overrides['com.tlda.role-boot.tlda'] = 'enabled'
  assert.match((await apply({ ...config, bootAtStartup: true }, { dryRun: true, interactive: false })).output, /No change to boot daemon .*; launchd override: enabled\.[\s\S]*Restart scope in .*: none\. No launchd or network changes/)
  // Remove, and absent means unmanaged.
  const removal = await apply({ ...config, bootAtStartup: false }, { dryRun: true, interactive: false })
  assert.match(removal.output, /Remove boot daemon /)
  assert.ok(!existsSync(join(directory, `${removal.applyLog.id}-com.tlda.role-boot.tlda.plist`)), 'nothing to render for a removal')
  assert.match((await apply(config, { dryRun: true, interactive: false })).output, /not declared \(bootAtStartup absent\); installed copy left as it is/)
  assert.deepEqual(sudoCalls(mac), [])
  assert.equal(readFileSync(plist, 'utf8'), rendered)
})

test('a live boot change refuses a non-interactive process before verification, sudo or any write', async t => {
  const { target, config, daemons, mac, calls, apply, role } = bootRole(t)
  const prior = readFileSync(target.source, 'utf8')
  const { error } = await apply({ ...config, bootAtStartup: true }, { interactive: false })
  assert.match(error?.message || '', /needs sudo in the owner's interactive session; this process has no terminal on stdin and stdout.*nothing changed/)
  assert.deepEqual(calls, ['guard'])
  assert.deepEqual(sudoCalls(mac), [])
  assert.deepEqual(readdirSync(daemons), [])
  assert.equal(readFileSync(target.source, 'utf8'), prior)
  assert.deepEqual(readdirSync(join(role, 'run')), [], 'no lock taken')
})

test('a live boot-only apply installs, lints, enables and verifies the daemon without restarting any role loop', async t => {
  const { target, config, plist, directory, mac, calls, apply } = bootRole(t)
  const installedBefore = readFileSync(target.installed, 'utf8')
  const { error, output, applyLog } = await apply({ ...config, bootAtStartup: true })
  assert.equal(error, undefined, error?.stack)
  assert.deepEqual(calls, ['guard', 'verify'], 'no role-stop.sh or role-start.sh')
  const staged = `${plist}.apply-${process.pid}`
  assert.deepEqual(mac.calls, [
    'launchctl print-disabled system',
    `sudo install -o root -g wheel -m 0644 ${join(directory, 'com.tlda.role-boot.tlda.plist')} ${staged}`,
    `plutil -lint ${staged}`,
    `sudo mv -f ${staged} ${plist}`,
    'sudo launchctl enable system/com.tlda.role-boot.tlda',
    `stat -f %u:%g:%Lp ${plist}`,
    `plutil -lint ${plist}`,
    'launchctl print-disabled system',
  ])
  assert.ok(!mac.calls.some(call => /bootstrap|kickstart|load|start/.test(call)), 'the job is registered, never run')
  assert.match(readFileSync(plist, 'utf8'), /com\.tlda\.role-boot\.tlda/)
  assert.match(output, /Installed and enabled boot daemon .*; verified root:wheel 0644, lint clean, launchd enabled/)
  assert.equal(YAML.parse(readFileSync(target.source, 'utf8')).bootAtStartup, true)
  assert.equal(readFileSync(target.installed, 'utf8'), installedBefore, 'the installed copy waits for the next role start')
  assert.ok(existsSync(join(directory, `${applyLog.id}-role-prior.json`)))

  // Declared but missing on disk: an unchanged declaration reinstalls it.
  rmSync(plist)
  const again = await apply({ ...config, bootAtStartup: true })
  assert.equal(again.error, undefined, again.error?.stack)
  assert.deepEqual(calls, ['guard', 'verify'])
  assert.ok(existsSync(plist))
  // Removal, retaining the prior plist in the apply log.
  const prior = readFileSync(plist, 'utf8')
  const removal = await apply({ ...config, bootAtStartup: false })
  assert.equal(removal.error, undefined, removal.error?.stack)
  assert.ok(!existsSync(plist))
  assert.deepEqual(sudoCalls(mac), [`sudo rm -f ${plist}`])
  assert.equal(readFileSync(join(directory, `${removal.applyLog.id}-com.tlda.role-boot.tlda-prior.plist`), 'utf8'), prior)
  assert.equal(YAML.parse(readFileSync(target.source, 'utf8')).bootAtStartup, false)
})

test('a failed boot install or verification restores the prior plist, its disabled override and the configuration', async t => {
  const { target, config, plist, daemons, mac, calls, apply } = bootRole(t)
  const prior = readFileSync(target.source, 'utf8')
  // Lint refuses the staged plist: nothing replaces anything.
  mac.fail.add(`plutil -lint ${plist}.apply-`)
  let result = await apply({ ...config, bootAtStartup: true })
  assert.match(result.error?.message || '', /plutil -lint .* refused the rendered plist.*prior boot daemon state restored/)
  assert.deepEqual(readdirSync(daemons), [])
  assert.equal(readFileSync(target.source, 'utf8'), prior)
  mac.fail.clear()

  // Verification fails after the install (the counterfactual: a wrong owner
  // is caught), so the update's prior plist and disabled override come back.
  const old = '<?xml version="1.0"?>\n<plist>previous</plist>\n'
  writeFileSync(plist, old); mac.overrides['com.tlda.role-boot.tlda'] = 'disabled'
  const statOwner = mac.owners
  mac.owners = new Proxy(statOwner, { get: (owners, path) => path === plist ? '501:20:644' : owners[path], set: (owners, path, value) => { owners[path] = value; return true } })
  result = await apply({ ...config, bootAtStartup: true })
  assert.match(result.error?.message || '', /is 501:20:644 \(uid:gid:mode\); wanted root:wheel 0644; prior boot daemon state restored/)
  assert.equal(readFileSync(plist, 'utf8'), old)
  assert.equal(mac.overrides['com.tlda.role-boot.tlda'], 'disabled')
  assert.ok(sudoCalls(mac).includes('sudo launchctl disable system/com.tlda.role-boot.tlda'))
  assert.equal(readFileSync(target.source, 'utf8'), prior)
  mac.owners = statOwner

  // launchd does not take the enable: caught by print-disabled, rolled back.
  mac.fail.add('sudo launchctl enable')
  result = await apply({ ...config, bootAtStartup: true })
  assert.match(result.error?.message || '', /enable job \(sudo launchctl enable system\/com\.tlda\.role-boot\.tlda\) failed.*prior boot daemon state restored/)
  assert.equal(readFileSync(plist, 'utf8'), old)
  mac.fail.clear()

  // launchctl accepts the enable but the override stays disabled: the
  // print-disabled check, not the exit status, is what proves it.
  mac.ignoreEnable = true
  result = await apply({ ...config, bootAtStartup: true })
  assert.match(result.error?.message || '', /reports com\.tlda\.role-boot\.tlda as disabled; wanted enabled; prior boot daemon state restored/)
  assert.equal(readFileSync(plist, 'utf8'), old)
  mac.ignoreEnable = false

  // A plist changed after the plan was read is refused before any sudo.
  mac.onVerify = () => writeFileSync(plist, '<?xml version="1.0"?>\n<plist>someone else</plist>\n')
  result = await apply({ ...config, bootAtStartup: true })
  assert.match(result.error?.message || '', /changed after its plan was read; nothing changed/)
  assert.deepEqual(sudoCalls(mac), [])
  assert.match(readFileSync(plist, 'utf8'), /someone else/)
  assert.equal(readFileSync(target.source, 'utf8'), prior)
  mac.onVerify = () => {}

  result = await apply({ ...config, bootAtStartup: true })
  assert.equal(result.error, undefined, result.error?.stack)
  assert.equal(mac.overrides['com.tlda.role-boot.tlda'], 'enabled')
  assert.equal(YAML.parse(readFileSync(target.source, 'utf8')).bootAtStartup, true)
})

test('an unrelated role change that fails after the boot daemon was installed takes the boot daemon back', async t => {
  const config = { tokenGating: true, bootAtStartup: true }
  const { target, plist, mac, calls, apply } = bootRole(t, { config })
  mac.fail.add('role-start.sh')
  const { error } = await apply({ ...config, diskHealth: { alertsEnabled: true } })
  assert.match(error?.message || '', /role-start\.sh exited 1.*; boot daemon restored to its prior state/)
  assert.ok(calls.includes('role-stop.sh'))
  assert.ok(!existsSync(plist), 'the newly installed plist was removed again')
  assert.ok(sudoCalls(mac).includes(`sudo rm -f ${plist}`))
  assert.deepEqual(YAML.parse(readFileSync(target.source, 'utf8')), config)
})

test('bootAtStartup is a boolean, changes alone, and belongs to the server.yaml of the root\'s first listener', () => {
  const base = { tokenGating: true }
  assert.deepEqual(validateMacRoleConfigChange(base, { ...base, bootAtStartup: true }), { added: [], bootChanged: true })
  assert.deepEqual(validateMacRoleConfigChange({ ...base, bootAtStartup: true }, base), { added: [], bootChanged: true })
  assert.throws(() => validateMacRoleConfigChange(base, { ...base, bootAtStartup: 'yes' }), /bootAtStartup must be a boolean/)
  assert.throws(() => validateMacRoleConfigChange(base, { ...base, bootAtStartup: true, diskHealth: { alertsEnabled: true } }), /Boot daemon apply must preserve every unrelated role setting/)
  const role = '/Users/operator/apps/tlda'
  const preview = macRoleConfigTarget(role, 'preview-store')
  assert.throws(() => planRoleBoot({ role, target: preview, listeners: ['testing', 'preview'], config: { bootAtStartup: true }, user: 'operator', home: '/Users/operator', directory: '/nonexistent' }),
    /bootAtStartup belongs to this root's testing server\.yaml, not preview's; nothing changed/)
  assert.equal(planRoleBoot({ role: '/Users/operator/apps/tlda-preview', target: preview, listeners: ['preview'], config: { bootAtStartup: false }, user: 'operator', home: '/Users/operator', directory: '/nonexistent' }).action, 'none')
  assert.throws(() => roleBootLabel('/Users/operator/apps/role with space'), /no name usable as a launchd label/)
  assert.throws(() => renderRoleBootPlist({ role, user: 'root', home: '/var/root' }), /USER cannot be root; run tlda config apply as the role's user without sudo/)
  assert.ok(renderRoleBootPlist({ role: '/Users/a&b/apps/tlda', user: 'operator', home: '/Users/a&b' }).includes('/Users/a&amp;b/apps/tlda/bin/role-start.sh'))
})

test('launchd overrides parse both macOS spellings and refuse anything else with the line read', () => {
  const label = 'com.tlda.role-boot.tlda'
  assert.equal(launchdOverride(`disabled services = {\n\t"${label}" => enabled\n}`, label), 'enabled')
  assert.equal(launchdOverride(`disabled services = {\n\t"${label}" => disabled\n}`, label), 'disabled')
  assert.equal(launchdOverride(`disabled services = {\n\t"${label}" => false\n}`, label), 'enabled')
  assert.equal(launchdOverride(`disabled services = {\n\t"${label}" => true\n}`, label), 'disabled')
  assert.equal(launchdOverride(`disabled services = {\n\t"${label}.other" => disabled\n}`, label), 'none')
  assert.throws(() => launchdOverride(`\t"${label}" => maybe`, label), /reported "\\"com\.tlda\.role-boot\.tlda\\" => maybe"/)
})

test('applyMacRoleConfig and verifyRole fall back to config/imac.env for hostedEvents.bindings while explicit environment still wins', async t => {
  const envToken = 'imac-env-hosted-events-token-0123456789abcdef'
  const explicitToken = 'explicit-override-hosted-token-fedcba9876543210'
  assert.deepEqual(parseRoleEnv([
    '# role environment',
    "IMAC_ROLE_LISTENERS='testing'",
    `export TLDA_HOSTED_EVENTS_TOKEN="${envToken}"`,
    'PLAIN_VALUE=hello # trailing comment',
  ].join('\n')), {
    IMAC_ROLE_LISTENERS: 'testing',
    TLDA_HOSTED_EVENTS_TOKEN: envToken,
    PLAIN_VALUE: 'hello',
  })

  const hostedBinding = (id, session) => ({
    recipientId: id,
    hostedThreadId: session,
    tokenEnv: 'TLDA_HOSTED_EVENTS_TOKEN',
    claudeCloud: { mode: 'cli', accountContext: '/srv/claude/owner' },
    fleetChat: { mode: 'local' },
    documentRead: true,
    fleetRead: true,
  })
  const initialConfig = {
    tokenGating: true,
    hostedEvents: { namespace: 'role', callbackOrigins: [], bindings: [hostedBinding('fleet:old', 'session_old')] },
  }
  const candidateConfig = {
    ...structuredClone(initialConfig),
    hostedEvents: {
      ...structuredClone(initialConfig.hostedEvents),
      bindings: [hostedBinding('fleet:old', 'session_old'), hostedBinding('fleet:new', 'session_new')],
    },
  }

  const { home, role, target, daemons, directory } = bootRole(t, { config: initialConfig, listeners: 'testing' })
  writeFileSync(join(role, 'config/deploy.json'), JSON.stringify({ testingOrigin: 'https://testing.example.test' }))
  const candidateFile = join(home, 'candidate.yaml')
  writeFileSync(candidateFile, YAML.stringify(candidateConfig))
  const sha = 'a'.repeat(40)

  // 1. Absent from both environment and config/imac.env -> fails cleanly with absent credential error
  await assert.rejects(
    applyMacRoleConfig({
      role,
      envName: 'testing',
      file: candidateFile,
      dryRun: true,
      environment: {},
      readGit: args => (args[0] === 'symbolic-ref' ? 'main' : sha),
      boot: { directory: daemons, exec: () => 'disabled services = {\n}\n', user: 'operator', home, interactive: false },
    }),
    /Required role credential is absent: TLDA_HOSTED_EVENTS_TOKEN/,
  )

  // 2. Present in config/imac.env, omitted from environment -> dryRun and full apply + verifyRole succeed!
  writeFileSync(
    join(role, 'config/imac.env'),
    `IMAC_ROLE_LISTENERS='testing'\nexport TLDA_HOSTED_EVENTS_TOKEN='${envToken}'\n`,
  )
  assert.equal(resolveRoleEnvironment(role, {}).TLDA_HOSTED_EVENTS_TOKEN, envToken)
  assert.equal(
    resolveRoleEnvironment(role, { TLDA_HOSTED_EVENTS_TOKEN: explicitToken }).TLDA_HOSTED_EVENTS_TOKEN,
    explicitToken,
  )

  const seenAuthHeaders = []
  let pidEpoch = 300
  const makeVerifyRole = () => (selectedRole, expectedSha, configs, passedEnv, priorPids) => {
    const currentPid = ++pidEpoch
    return verifyRole(selectedRole, expectedSha, configs, passedEnv, priorPids, {
      readPids: () => ({ testing: currentPid, 'testing.child': currentPid + 1000 }),
      readProcess: () => '/srv/checkout/server/unified-server.mjs',
      requestJSON: async (url, options = {}) => {
        if (url.endsWith('/api/build-info')) return { gitSha: expectedSha, branch: 'main' }
        if (url.endsWith('/api/health')) return { ok: true, store: 'up', broker: 'off' }
        if (url.endsWith('/mcp/hosted')) {
          seenAuthHeaders.push(options.headers?.authorization)
          const threadId = options.headers?.['x-tlda-hosted-thread']
          const recipientId = threadId === 'session_new' ? 'fleet:new' : 'fleet:old'
          return {
            result: {
              structuredContent: {
                recipient_id: recipientId,
                hosted_thread_id: threadId,
              },
            },
          }
        }
        throw new Error(`unexpected url ${url}`)
      },
    })
  }

  // Explicit invalid environment value still overrides imac.env and gets rejected
  await assert.rejects(
    applyMacRoleConfig({
      role,
      envName: 'testing',
      file: candidateFile,
      dryRun: true,
      environment: { TLDA_HOSTED_EVENTS_TOKEN: 'too-short' },
      readGit: args => (args[0] === 'symbolic-ref' ? 'main' : sha),
      boot: { directory: daemons, exec: () => 'disabled services = {\n}\n', user: 'operator', home, interactive: false },
    }),
    /Required role credential is absent: TLDA_HOSTED_EVENTS_TOKEN/,
  )

  // Omitted environment falls back to config/imac.env across planning and verifyBindings
  await applyMacRoleConfig({
    role,
    envName: 'testing',
    file: candidateFile,
    environment: {},
    applyLog: { directory, id: 'imac-env-fallback' },
    operations: {
      requireTeachingOperation: async () => {},
      verifyRole: makeVerifyRole(),
      runScript: async (_role, script) => {
        if (script === 'role-start.sh') writeFileSync(target.installed, readFileSync(target.source))
      },
    },
    readGit: args => (args[0] === 'symbolic-ref' ? 'main' : sha),
    boot: { directory: daemons, exec: () => 'disabled services = {\n}\n', user: 'operator', home, interactive: true },
  })
  assert.ok(seenAuthHeaders.length >= 2)
  assert.ok(seenAuthHeaders.every(h => h === `Bearer ${envToken}`), `expected imac.env bearer token, got ${seenAuthHeaders.join(', ')}`)

  // Explicit valid environment value takes precedence over config/imac.env
  seenAuthHeaders.length = 0
  await verifyRole(role, sha, [[target.origin, candidateConfig]], { TLDA_HOSTED_EVENTS_TOKEN: explicitToken }, null, {
    readPids: () => ({ testing: 500, 'testing.child': 1500 }),
    readProcess: () => '/srv/checkout/server/unified-server.mjs',
    requestJSON: async (url, options = {}) => {
      if (url.endsWith('/api/build-info')) return { gitSha: sha, branch: 'main' }
      if (url.endsWith('/api/health')) return { ok: true, store: 'up', broker: 'off' }
      if (url.endsWith('/mcp/hosted')) {
        seenAuthHeaders.push(options.headers?.authorization)
        const threadId = options.headers?.['x-tlda-hosted-thread']
        return {
          result: {
            structuredContent: {
              recipient_id: threadId === 'session_new' ? 'fleet:new' : 'fleet:old',
              hosted_thread_id: threadId,
            },
          },
        }
      }
      throw new Error(`unexpected url ${url}`)
    },
  })
  assert.deepEqual(seenAuthHeaders, [`Bearer ${explicitToken}`, `Bearer ${explicitToken}`])
})
