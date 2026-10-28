// Exercise actual CLI commands, HTTP routes and source proposal admission.
// The source object database is read from a real project checkout supplied by
// the operator; only disposable repositories/configuration are changed here.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const [helper, sourceCheckout, sourceRoot, evidence, oldHelper] = process.argv.slice(2)
assert(helper && sourceCheckout && sourceRoot && evidence, 'arguments: evaluator real-project-checkout real-document-root evidence-dir')
const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const root = mkdtempSync(join(tmpdir(), 'teaching-explicit-'))
mkdirSync(evidence, { recursive: true })
const cfgDir = join(root, 'config'), projects = join(root, 'projects'), deploy = join(root, 'deploy')
const schedulePath = join(deploy, 'config/teaching-windows.json'), helperPath = join(deploy, '_utils/teaching-window.mjs')
mkdirSync(cfgDir)
mkdirSync(dirname(schedulePath), { recursive: true })
mkdirSync(dirname(helperPath), { recursive: true })
mkdirSync(join(deploy, 'releases/source-copy'), { recursive: true })
symlinkSync(join(deploy, 'releases/source-copy'), join(deploy, 'testing-current'))
writeFileSync(helperPath, readFileSync(helper))
writeFileSync(join(cfgDir, 'daemon.yaml'), JSON.stringify({ environments: { default: 'testing', values: { testing: { runtimeRoot: join(deploy, 'testing-current'), database: 'http://127.0.0.1', store: 'http://127.0.0.1', licenseKey: '' } } } }))
writeFileSync(join(cfgDir, 'server.yaml'), 'tokenGating: false\n')
process.env.TLDA_CONFIG_DIR = cfgDir
process.env.PROJECTS_DIR = projects
for (const name of ['TLDA_TEACHING_GUARD_HELPER', 'TLDA_TEACHING_SCHEDULE', 'TLDA_TEACHING_HELPER_SHA256']) delete process.env[name]
const expectedSeconds = { deploy: 900, relink: 900, 'base-propagation': 900, rebuild: 600, 'config-apply': 300 }
const measurements = Object.fromEntries(Object.keys(expectedSeconds).map(kind => [kind, { longestSeconds: 1, source: 'SYNTHETIC TEST measurement only; no production timing claim' }]))
const local = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: '2-digit', hourCycle: 'h23' }).formatToParts(new Date()).map(x => [x.type, x.value]))
assert.notEqual(local.hour, '23', 'run integration before final local hour')
const config = { timeZone: 'America/New_York', leadMinutes: 0, windows: [{ days: [local.weekday], start: `${local.hour}:00`, end: `${String(Number(local.hour) + 1).padStart(2, '0')}:59` }], expectedSeconds, measurements }
const put = value => writeFileSync(schedulePath, JSON.stringify(value))
put(config)
const output = []
const record = text => { output.push(text); console.log(text) }
const { default: express } = await import('express')
const { default: projectRoutes } = await import('../server/routes/projects.mjs')
const store = await import('../server/lib/project-store.mjs')
const builds = await import('../server/lib/build-dispatch.mjs')
const { createSourceProposalAdmissionHandler } = await import('../server/lib/source-proposal-admission.mjs')
const { parseDaemonProposalRef, proposalRef, listProposalRefs } = await import('../server/lib/git-proposals.mjs')
const { createGitHttpHandler } = await import('../server/lib/git-http.mjs')
const { resolveIdentity } = await import('../server/lib/auth.mjs')
const { gitHttpInvocation, sourceOperationGitOptions } = await import('../shared/git-http-credentials.mjs')
const { deploymentTeachingInputs } = await import('../shared/teaching-guard.mjs')
assert.deepEqual(await deploymentTeachingInputs(), { helper: helperPath, schedule: schedulePath })
record('PASS Mini authority derives from declared current-link path, not its resolved release directory')
const role = join(root, 'role'), roleHelper = join(role, 'bin/teaching-window.mjs'), roleSchedule = join(role, 'config/teaching-windows.json'), roleConfig = join(role, 'config/deploy.json')
mkdirSync(dirname(roleHelper), { recursive: true }); mkdirSync(dirname(roleSchedule), { recursive: true })
writeFileSync(roleHelper, readFileSync(helper)); writeFileSync(roleSchedule, JSON.stringify(config))
const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex')
const pins = { helperSha256: hash(roleHelper), scheduleSha256: hash(roleSchedule) }
writeFileSync(roleConfig, JSON.stringify({ teachingGuard: pins }))
const roleInputs = () => deploymentTeachingInputs({ moduleRoot: join(role, 'checkout'), runtime: { declared: false, runtimeRoot: null } })
assert.deepEqual(await roleInputs(), { helper: roleHelper, schedule: roleSchedule })
writeFileSync(roleSchedule, '{}')
await assert.rejects(roleInputs(), error => error.message.includes(roleSchedule) && error.message.includes(roleConfig) && /differs/.test(error.message))
writeFileSync(roleSchedule, JSON.stringify(config)); writeFileSync(roleConfig, '{')
await assert.rejects(roleInputs(), error => error.message.includes(roleConfig) && /valid deployment JSON/.test(error.message))
rmSync(roleConfig)
await assert.rejects(roleInputs(), error => error.message.includes(roleConfig))
record('PASS iMac resolver uses canonical role files and existing pins; changed bytes, malformed or missing deployment config refuse with exact paths')
const app = express()
app.use(express.json())
app.use(createGitHttpHandler({ resolveIdentity, repositoryForProject: async project => (await store.sourceLifecycleStore(project)).gitRepository(), admitProposal: builds.admitProposal }))
app.use('/api/projects', projectRoutes)
const server = createServer(app)
let queue
try {
  await store.initProjectStore(projects)
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  const origin = `http://127.0.0.1:${server.address().port}`
  const request = async (path, headers = {}, method = 'POST') => {
    const response = await fetch(origin + path, { method, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ revision: 'a'.repeat(40), sourceOwner: null }) })
    return { status: response.status, body: await response.json() }
  }
  for (const [path, method] of [['/api/projects/absent/build/accepted-revision', 'POST'], ['/api/projects/absent/build/missing-artifacts', 'POST'], ['/api/projects/absent/source-owner', 'PATCH']]) {
    const r = await request(path, {}, method)
    assert.equal(r.status, 423, JSON.stringify(r))
    assert.match(r.body.error, /Skip is teaching/)
    record(`PASS actual HTTP ${method} ${path}: 423 before project/source/queue mutation`)
  }
  const overrideHeaders = { 'X-Tlda-Teaching-Override': 'true', 'X-Tlda-Teaching-Message-Id': '12345' }
  assert.equal((await request('/api/projects/absent/build/accepted-revision', overrideHeaders)).status, 404)
  record('PASS actual HTTP valid override reaches ordinary missing-project preflight; synthetic message ID recorded')
  assert.equal((await request('/api/projects/absent/build/accepted-revision', { 'X-Tlda-Teaching-Override': 'true' })).status, 423)

  const cli = async args => {
    const r = await new Promise((accept, reject) => {
      const child = spawn(process.execPath, [join(appRoot, 'cli/tlda.mjs'), ...args, '--server', origin], { cwd: root, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] })
      let text = ''
      child.stdout.on('data', b => { text += b }); child.stderr.on('data', b => { text += b })
      child.once('error', reject); child.once('close', code => accept({ code, text }))
    })
    writeFileSync(join(evidence, `cli-${args[0]}-${args[1] || 'default'}-${Date.now()}.txt`), JSON.stringify({ args, ...r }, null, 2))
    return r
  }
  for (const args of [['build', 'absent'], ['project', 'link', 'absent', 'main.md'], ['config', 'apply', '--only', 'mcp'], ['book', 'link', '.']]) {
    const r = await cli(args)
    assert.equal(r.code, 1, r.text)
    assert.match(r.text, /Skip is teaching/, r.text)
    record(`PASS actual CLI ${args.slice(0, 3).join(' ')}: exit=1, teaching refusal before normal command work`)
  }
  const overrideCli = await cli(['project', 'link', 'absent', 'main.md', '--teaching-override', '--teaching-message-id', '12345'])
  assert.match(overrideCli.text, /OVERRIDE Skip-message-id=12345/)
  assert.doesNotMatch(overrideCli.text, /Skip is teaching/)
  record('PASS actual CLI valid override reaches ordinary not-a-Git-checkout refusal; synthetic ID receipt present')
  process.env.TLDA_TEACHING_GUARD_HELPER = '/missing/untrusted-helper.mjs'
  process.env.TLDA_TEACHING_SCHEDULE = '/missing/untrusted-schedule.json'
  process.env.TLDA_TEACHING_HELPER_SHA256 = '0'.repeat(64)
  const ignoredEnv = await cli(['project', 'link', 'absent', 'main.md'])
  assert.match(ignoredEnv.text, /Skip is teaching/)
  assert(ignoredEnv.text.includes(schedulePath))
  assert.doesNotMatch(ignoredEnv.text, /untrusted/)
  for (const name of ['TLDA_TEACHING_GUARD_HELPER', 'TLDA_TEACHING_SCHEDULE', 'TLDA_TEACHING_HELPER_SHA256']) delete process.env[name]
  record('PASS actual CLI uses declared current-link deployment authority with no teaching env; hostile legacy teaching env cannot redirect it')
  rmSync(schedulePath)
  const missingSchedule = await cli(['project', 'link', 'absent', 'main.md'])
  assert.equal(missingSchedule.code, 1)
  assert(missingSchedule.text.includes(schedulePath))
  assert.match(missingSchedule.text, /missing or unreadable/)
  put(config)
  record('PASS actual CLI missing authoritative schedule refuses inline with its exact canonical expected path')
  put({ ...config, windows: [{ days: ['bad'], start: '01:00', end: '02:00' }] })
  const malformedSchedule = await cli(['project', 'link', 'absent', 'main.md'])
  assert.equal(malformedSchedule.code, 1)
  assert(malformedSchedule.text.includes(schedulePath))
  assert.match(malformedSchedule.text, /invalid teaching window days/)
  put(config)
  record('PASS actual CLI invalid authoritative schedule refuses inline with its exact canonical expected path')
  for (const flags of [['--teaching-message-id'], ['--teaching-override'], ['--teaching-override', '--teaching-message-id']]) {
    const r = await cli(['project', 'link', 'absent', 'main.md', ...flags])
    assert.match(r.text, /override requires/)
  }
  const future = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: config.timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(Date.now() + 120000)).map(x => [x.type, x.value]))
  assert(Number(future.hour) < 23)
  put({ ...config, windows: [{ days: [future.weekday], start: `${future.hour}:${future.minute}`, end: '23:59' }] })
  const crossing = await cli(['config', 'apply', '--only', 'mcp'])
  assert.match(crossing.text, /expected duration reaches protected time/)
  const crossingApi = await request('/api/projects/absent/build/accepted-revision')
  assert.equal(crossingApi.status, 423)
  assert.match(crossingApi.body.error, /expected duration reaches protected time/)
  record('PASS actual CLI/API before window refuse an operation whose configured expected completion reaches protected start')
  if (oldHelper) {
    writeFileSync(helperPath, readFileSync(oldHelper))
    const r = await cli(['project', 'link', 'absent', 'main.md'])
    assert.match(r.text, /protocol version 2/)
    writeFileSync(helperPath, readFileSync(helper))
    record('PASS duration-unaware real initial evaluator at the canonical deployment location is refused before mutation')
  }
  put({ ...config, windows: [{ ...config.windows[0], days: [local.weekday === 'Mon' ? 'Tue' : 'Mon'] }] })
  assert.equal((await request('/api/projects/absent/build/accepted-revision')).status, 404)
  const outsideCli = await cli(['project', 'link', 'absent', 'main.md'])
  assert.match(outsideCli.text, /outside protected window/)
  assert.doesNotMatch(outsideCli.text, /Skip is teaching/)
  record('PASS outside-window actual CLI/API reach normal preflight, without an override')

  // Seed only through the app's real project creation and source Git repository,
  // fetching actual immutable source from the supplied course checkout. No
  // authored text or fake rendered page is assembled by this test.
  const created = await fetch(origin + '/api/projects', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'teaching-admission-copy', mainFile: sourceRoot, format: 'qmd' }) })
  assert.equal(created.status, 201, await created.text())
  const project = 'teaching-admission-copy', daemon = 'teaching-isolated'
  const lifecycle = await store.sourceLifecycleStore(project), git = await lifecycle.gitRepository()
  const revision = execFileSync('git', ['-C', sourceCheckout, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const ref = proposalRef({ daemonId: daemon, branch: 'main', revision })
  execFileSync('git', ['--git-dir', git.gitDir, 'fetch', '--no-tags', sourceCheckout, `${revision}:${ref}`], { stdio: 'pipe' })
  const replies = []
  const handler = createSourceProposalAdmissionHandler({ parseDaemonProposalRef, sourceLifecycleStore: store.sourceLifecycleStore, listProposalRefs,
    admitProposal: builds.admitProposal, updateProject: store.updateProject, recordServerPerfEvent: () => {}, log: text => record(text) })
  const ws = { _daemonKey: daemon, send: text => replies.push(JSON.parse(text)) }
  put(config)
  for (const explicitOperation of ['rebuild', 'relink', 'base-propagation']) {
    await handler(ws, { id: replies.length + 1, project, revision, ref, explicitOperation })
    assert.match(replies.at(-1).error, /Skip is teaching/)
  }
  record('PASS actual source admission refuses all three explicit operation kinds before queue admission')
  await handler(ws, { id: replies.length + 1, project, revision, ref, explicitOperation: 'edit' })
  assert.equal(replies.at(-1).result?.ok, true, JSON.stringify(replies.at(-1)))
  record('PASS SAME WINDOW ordinary edit proposal reaches actual build queue admission using unchanged real course source; no actor exception')
  queue = builds.initBuildDispatcher()
  assert(queue.store.get(project, revision))
  writeFileSync(join(evidence, 'source-admission-replies.json'), JSON.stringify({ sourceCheckout, sourceRoot, revision, replies }, null, 2))
  await queue.killAllDispatchedBuilds()

  const httpProject = 'teaching-http-copy'
  const made = await fetch(origin + '/api/projects', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: httpProject, mainFile: sourceRoot, format: 'qmd' }) })
  assert.equal(made.status, 201)
  const receiver = await (await store.sourceLifecycleStore(httpProject)).gitRepository()
  // Retained immutable bytes from an earlier explicit operation with no queue
  // admission. A later edit must not lend its operation label to this ref.
  const retainedRevision = execFileSync('git', ['-C', sourceCheckout, 'rev-parse', `${revision}^`], { encoding: 'utf8' }).trim()
  const retainedRef = proposalRef({ daemonId: daemon, branch: 'retained-explicit', revision: retainedRevision })
  execFileSync('git', ['--git-dir', receiver.gitDir, 'fetch', '--no-tags', sourceCheckout, `${retainedRevision}:${retainedRef}`], { stdio: 'pipe' })
  const httpRef = proposalRef({ daemonId: daemon, branch: 'main', revision })
  const gitPush = async (operation, teaching = {}, destination = httpProject) => {
    const remote = new URL(`/git/${destination}`, origin)
    remote.username = daemon; remote.password = 'synthetic-isolated-test-token'
    const opts = operation === undefined ? {} : sourceOperationGitOptions(remote.href, operation, teaching)
    const invocation = gitHttpInvocation(['--git-dir', git.gitDir, 'push', '--porcelain', remote.href, `${revision}:${httpRef}`], opts)
    const r = await new Promise((accept, reject) => {
      const child = spawn('git', invocation.args, { ...invocation.options, stdio: ['ignore', 'pipe', 'pipe'] })
      let text = ''
      child.stdout.on('data', b => { text += b }); child.stderr.on('data', b => { text += b })
      child.once('error', reject); child.once('close', code => accept({ code, text }))
    })
    writeFileSync(join(evidence, `git-http-${destination}-${operation || 'legacy'}-${teaching.override ? 'override' : 'ordinary'}.txt`), JSON.stringify({ operation: operation ?? null, destination, teaching, command: ['git', '--git-dir', '<disposable-source.git>', 'push', '--porcelain', `${origin}/git/${destination}`, `${revision}:${httpRef}`], ...r }, null, 2))
    return r
  }
  for (const operation of ['rebuild', 'relink', 'base-propagation']) {
    const r = await gitPush(operation)
    assert.notEqual(r.code, 0, r.text)
    assert.match(r.text, /Skip is teaching/)
    assert.deepEqual((await listProposalRefs(receiver.gitDir)).map(x => x.ref), [retainedRef])
    assert.equal(queue.store.get(httpProject, revision), null)
    record(`PASS REAL Git HTTP ${operation}: refused before receive/ref publication/first automatic queue admission`)
  }
  const legacy = await gitPush(undefined)
  assert.notEqual(legacy.code, 0)
  assert.match(legacy.text, /missing or unknown operation metadata/)
  record('PASS REAL Git HTTP old sender without operation metadata refuses explicitly; no edit exemption inferred')
  const edit = await gitPush('edit')
  assert.equal(edit.code, 0, edit.text)
  assert(queue.store.get(httpProject, revision))
  assert.equal(queue.store.get(httpProject, retainedRevision), null)
  record('PASS REAL Git HTTP ordinary edit in SAME protected window reaches first automatic build admission from actual receive route')
  record('PASS retained explicit proposal stays unadmitted when a DIFFERENT ordinary edit push is admitted in the same protected window')
  await queue.killAllDispatchedBuilds()
  const admittedId = queue.store.get(httpProject, revision).id
  const recoveryOutcomes = []
  builds.setAdmissionOutcomeNotifier(detail => recoveryOutcomes.push({ ...detail, error: detail.error?.message || null }))
  await builds.recoverProposalBuilds()
  assert.equal(queue.store.get(httpProject, retainedRevision), null)
  assert.equal(queue.store.get(httpProject, revision).id, admittedId)
  assert(recoveryOutcomes.some(x => x.project === httpProject && x.revision === retainedRevision && /missing or unknown operation/.test(x.error || '')))
  assert(recoveryOutcomes.some(x => x.project === httpProject && x.revision === revision && !x.error))
  writeFileSync(join(evidence, 'startup-recovery-outcomes.json'), JSON.stringify({ retainedRevision, retainedRef, editRevision: revision, admittedId, outcomes: recoveryOutcomes }, null, 2))
  record('PASS actual startup recovery refuses unknown first admission, retaining its ref; already-admitted queue row recovers with its original ID')
  builds.setAdmissionOutcomeNotifier(null)
  await queue.killAllDispatchedBuilds()
  for (const [name, teaching, outside] of [['teaching-override-copy', { override: true, messageId: '12345' }, false], ['teaching-outside-copy', {}, true]]) {
    if (outside) put({ ...config, windows: [{ ...config.windows[0], days: [local.weekday === 'Mon' ? 'Tue' : 'Mon'] }] })
    const made = await fetch(origin + '/api/projects', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, mainFile: sourceRoot, format: 'qmd' }) })
    assert.equal(made.status, 201)
    const pushed = await gitPush('relink', teaching, name)
    assert.equal(pushed.code, 0, pushed.text)
    assert(queue.store.get(name, revision))
    record(`PASS REAL Git HTTP ${outside ? 'outside-window' : 'valid override'} explicit relink reaches first automatic build admission`)
    await queue.killAllDispatchedBuilds()
  }
} finally {
  if (queue) await queue.killAllDispatchedBuilds()
  if (server.listening) await new Promise(done => server.close(done))
  await store.closeProjectStore()
  writeFileSync(join(evidence, 'explicit-summary.txt'), output.join('\n') + '\n')
  rmSync(root, { recursive: true, force: true })
}
