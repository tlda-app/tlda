// Quiet windows are an ordinary server.yaml setting. No setting refuses
// nothing, on any machine; inside a configured window an operation is refused
// unless overridden; outside it is allowed. Run on a machine with no managed
// runtime and no role checkout, which is the case the old guard refused at all
// hours.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const configDir = mkdtempSync(join(tmpdir(), 'teaching-window-config-'))
process.env.TLDA_CONFIG_DIR = configDir
process.env.PROJECTS_DIR = join(configDir, 'projects')
writeFileSync(join(configDir, 'daemon.yaml'), 'environments:\n  default: local\n  values:\n    local:\n      database: http://127.0.0.1:1\n      store: http://127.0.0.1:1\n      licenseKey: ""\n')
const serverYaml = join(configDir, 'server.yaml')
const setServerYaml = text => text === null ? rmSync(serverYaml, { force: true }) : writeFileSync(serverYaml, text)
test.after(() => rmSync(configDir, { recursive: true, force: true }))

const { activeTeachingWindow, validateTeachingWindows } = await import('../shared/teaching-window.mjs')
const { requireTeachingOperation, requireSourceOperation } = await import('../shared/teaching-guard.mjs')

const SETTING = { timeZone: 'America/New_York', windows: [{ days: ['Tue', 'Thu'], start: '10:00', end: '11:15' }] }
// Tuesday 2026-12-01 in New York is UTC-5.
const at = (hhmm, day = '01') => new Date(`2026-12-${day}T${hhmm}:00-05:00`)
// Every day, all day bar the last minute: the window the route tests run inside.
const ALL_DAY = 'quietWindows:\n  timeZone: UTC\n  windows:\n    - { days: [Sun, Mon, Tue, Wed, Thu, Fri, Sat], start: "00:00", end: "23:59" }\n'
const quiet = async fn => { const warn = console.warn; console.warn = () => {}; try { return await fn() } finally { console.warn = warn } }

test('a window holds from its start up to its end, on its days, in its own time zone', () => {
  validateTeachingWindows(SETTING)
  assert.equal(activeTeachingWindow(SETTING, at('09:59')), null)
  assert.deepEqual(activeTeachingWindow(SETTING, at('10:00')), { ...SETTING.windows[0], timeZone: 'America/New_York' })
  assert.ok(activeTeachingWindow(SETTING, at('11:14')))
  assert.equal(activeTeachingWindow(SETTING, at('11:15')), null, 'the end is not inside')
  assert.equal(activeTeachingWindow(SETTING, at('10:30', '02')), null, 'Wednesday is not a window day')
  assert.equal(activeTeachingWindow({ ...SETTING, timeZone: 'UTC' }, at('10:30')), null, '10:30 in New York is 15:30 in UTC')
})

test('no setting refuses nothing, at every hour of a week, with or without a server.yaml', async () => {
  for (const text of [null, 'tokenGating: false\n', 'quietWindows:\n  windows: []\n']) {
    setServerYaml(text)
    for (let hour = 0; hour < 7 * 24; hour++) {
      const now = new Date(Date.UTC(2026, 10, 29, hour, 30))
      for (const operation of ['relink', 'rebuild', 'base-propagation', 'config-apply']) {
        assert.match(await quiet(() => requireTeachingOperation(operation, { now })), /^allowed: not inside a quiet window$/)
      }
    }
  }
})

test('a configured window refuses inside it, naming the window, and allows outside it', async () => {
  setServerYaml(`quietWindows:\n  timeZone: America/New_York\n  windows:\n    - { days: [Tue, Thu], start: "10:00", end: "11:15" }\n`)
  await assert.rejects(quiet(() => requireTeachingOperation('rebuild', { now: at('10:30'), target: 'deck' })), error =>
    error.status === 423 && error.code === 'ERR_TEACHING_WINDOW'
    && error.message.startsWith('Rebuilding deck was refused: at Tue 10:30 (America/New_York), evaluated 2026-12-01T15:30:00.000Z, it is inside the quiet window Tue, Thu 10:00-11:15 (America/New_York)')
    && error.message.includes(serverYaml) && /Nothing was changed/.test(error.message))
  assert.match(await quiet(() => requireTeachingOperation('rebuild', { now: at('11:15') })), /^allowed/)
  assert.match(await quiet(() => requireTeachingOperation('rebuild', { now: at('10:30', '02') })), /^allowed/)
})

test('the override admits an operation inside a window; a message ID from an older sender is ignored', async () => {
  setServerYaml(ALL_DAY)
  const now = new Date(Date.UTC(2026, 11, 1, 12))
  assert.match(await quiet(() => requireTeachingOperation('relink', { now, override: true })), /^allowed by the quiet-window override, at Tue 12:00 \(UTC\), evaluated 2026-12-01T12:00:00\.000Z, inside the quiet window/)
  assert.match(await quiet(() => requireTeachingOperation('relink', { now, override: true, messageId: 'not-a-number' })), /^allowed by the quiet-window override/)
  await assert.rejects(quiet(() => requireTeachingOperation('relink', { now, messageId: '12345' })), /was refused/, 'a message ID alone is no override')
})

test('only quietWindows decides: an error elsewhere refuses nothing, and a quietWindows that does not load is no windows, with a warning', async () => {
  const warnings = []
  const capture = async fn => { const warn = console.warn; console.warn = message => warnings.push(String(message)); try { return await fn() } finally { console.warn = warn } }
  for (const [label, text] of [
    ['an unrelated unknown key', 'bogusUnrelatedKey: 1\n'],
    ['an unrelated bad value', 'timezone: Not/AZone\n'],
    ['YAML that does not parse', 'tokenGating: [\n'],
  ]) {
    setServerYaml(text)
    for (const override of [false, true]) {
      assert.match(await quiet(() => requireTeachingOperation('config-apply', { override })), /^allowed/, `${label}, override ${override}`)
    }
  }
  setServerYaml('tokenGating: false\nquietWindows:\n  timeZone: Nowhere/Never\n  windows:\n    - { days: [Tue], start: "10:00", end: "11:15" }\n')
  for (const override of [false, true]) {
    warnings.length = 0
    const receipt = await capture(() => requireTeachingOperation('rebuild', { override, now: at('10:30') }))
    assert.match(receipt, /^allowed: quiet windows are off: key quietWindows in .*server\.yaml does not load \(.*Nowhere\/Never.*\); nothing is refused until it does$/)
    assert.ok(receipt.includes(serverYaml), 'the warning names the file')
    assert.ok(warnings.some(line => line.includes(receipt)), 'the warning is logged')
  }
  const { quietWindowState } = await import('../shared/teaching-guard.mjs')
  const state = quietWindowState(at('10:30'))
  assert.equal(state.active, null)
  assert.match(state.warning, /key quietWindows in .*server\.yaml does not load/)
  assert.equal(state.error, undefined, 'never reported as an error that clients refuse on')
  // A file that does not parse: the warning names the whole file, not the key.
  setServerYaml('tokenGating: [\n')
  const unparsed = await quiet(() => requireTeachingOperation('config-apply', { now: at('10:30') }))
  assert.match(unparsed, /^allowed: quiet windows are off: .*server\.yaml does not parse as YAML \(.+\), so its quietWindows key cannot be read; nothing is refused until it parses$/)
  assert.ok(unparsed.includes(serverYaml), 'the warning names the file')
  assert.doesNotMatch(unparsed, /key quietWindows in /)
  assert.match(quietWindowState(at('10:30')).warning, /server\.yaml does not parse as YAML/)
})

test('a refusal names the operation as the person asked for it', async () => {
  setServerYaml('quietWindows:\n  timeZone: America/New_York\n  windows:\n    - { days: [Tue], start: "10:00", end: "11:15" }\n')
  const refusal = (operation, target) => quiet(() => requireTeachingOperation(operation, { target, now: at('10:30') })).then(() => null, error => error.message)
  assert.match(await refusal('relink', 'owned'), /^Linking owned to its source was refused: at Tue 10:30/)
  assert.match(await refusal('rebuild', 'deck'), /^Rebuilding deck was refused: /)
  assert.match(await refusal('config-apply'), /^tlda config apply was refused: /)
  assert.match(await refusal('unknown', 'deck'), /^A source change to deck that names no operation was refused: /)
  assert.match(await refusal('publish', 'deck'), /^publish of deck was refused: /, 'an operation with no phrase keeps its own name')
})

test('edits are never refused; every other source push, including an unlabelled one, is a teaching operation', async () => {
  setServerYaml(ALL_DAY)
  assert.equal(await quiet(() => requireSourceOperation('edit')), undefined)
  for (const operation of [undefined, '', 'unknown', 'rebuild']) {
    await assert.rejects(quiet(() => requireSourceOperation(operation)), /was refused/)
    assert.match(await quiet(() => requireSourceOperation(operation, { override: true })), /^allowed by the quiet-window override/)
  }
  setServerYaml(null)
  for (const operation of [undefined, 'unknown', 'relink']) assert.match(await quiet(() => requireSourceOperation(operation)), /^allowed/)
})

test('a guarded route on the running router: refused inside a window, allowed with no windows or with the override', async t => {
  setServerYaml('tokenGating: false\n')
  const { default: express } = await import('express')
  const { default: projectRoutes } = await import('../server/routes/projects.mjs')
  const { initProjectStore, closeProjectStore } = await import('../server/lib/project-store.mjs')
  await initProjectStore(process.env.PROJECTS_DIR)
  t.after(() => closeProjectStore())
  const app = express()
  app.use(express.json())
  app.use('/api/projects', projectRoutes)
  const server = app.listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const post = headers => quiet(() => fetch(`http://127.0.0.1:${server.address().port}/api/projects/no-such-project/build/accepted-revision`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}',
  }).then(async reply => ({ status: reply.status, body: await reply.json() })))

  // The guard runs before the project lookup, so a 404 means it let the request through.
  assert.equal((await post()).status, 404, 'no windows configured: the guard admits it')
  setServerYaml(`tokenGating: false\n${ALL_DAY}`)
  assert.ok(activeTeachingWindow({ timeZone: 'UTC', windows: [{ days: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], start: '00:00', end: '23:59' }] }), 'the test runs inside its window')
  const refused = await post()
  assert.equal(refused.status, 423)
  assert.match(refused.body.error, /^Rebuilding no-such-project was refused: at \w{3} \d\d:\d\d \(UTC\), evaluated \d{4}-\d\d-\d\dT[\d:.]+Z, it is inside the quiet window/)
  assert.equal((await post({ 'x-tlda-quiet-window-override': 'true' })).status, 404, 'the override admits it')
  assert.equal((await post({ 'x-tlda-teaching-override': 'true' })).status, 404, 'an older sender\'s override header still counts')
  assert.equal((await post({ 'x-tlda-teaching-override': 'true', 'x-tlda-teaching-message-id': '42' })).status, 404, 'an older sender\'s message-ID header is accepted')
  assert.equal((await post({ 'x-tlda-quiet-window-override': 'yes' })).status, 400, 'an override header must say true')
})
