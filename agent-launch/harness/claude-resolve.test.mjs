import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import path from 'node:path'
import { resolveLiveSessionIdentity } from './claude.mjs'
import { claudeProjectsBaseForConfig } from '../resume.mjs'

// A claude mint under an isolated agent config (CLAUDE_CONFIG_DIR set from the
// project's agentConfigDir) writes its transcript under that config's
// projects/ dir, not under ~/.claude/projects. Session binding must resolve
// the transcript where the runtime actually wrote it: by exact session id,
// never by launch-window guess.

const SESSION = 'b6063ad2-07f1-4d4f-bd19-5bb44b63f074'
const CLAUDE_ARGS = 'claude --session-id b6063ad2-07f1-4d4f-bd19-5bb44b63f074 --model opus'

function stubExec({ panePids = '4242', ps = null } = {}) {
  return async (command) => {
    if (command === 'tmux') return { stdout: `${panePids}\n` }
    if (command === 'ps') return { stdout: ps ?? `  4242     1 ${CLAUDE_ARGS}\n` }
    throw new Error(`unexpected command ${command}`)
  }
}

function writeIsolatedTranscript(projectsBase) {
  const dir = path.join(projectsBase, '-Users-x-work-book')
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `${SESSION}.jsonl`)
  writeFileSync(file, [
    JSON.stringify({ type: 'mode', mode: 'normal', sessionId: SESSION }),
    JSON.stringify({ type: 'assistant', message: { model: 'opus', content: [{ type: 'text', text: 'hi' }] }, cwd: '/Users/x/work/book' }),
    '',
  ].join('\n'))
  return file
}

test('an isolated agent config resolves its projects base under that config', () => {
  assert.equal(
    claudeProjectsBaseForConfig({ agentConfigDir: '/Users/x/.tlda/configs/math' }),
    path.join('/Users/x/.tlda/configs/math', 'claude', 'projects'),
  )
})

test('a config without an agent config dir resolves the default projects base', () => {
  const expected = path.join(homedir(), '.claude', 'projects')
  assert.equal(claudeProjectsBaseForConfig({}), expected)
  assert.equal(claudeProjectsBaseForConfig(), expected)
  assert.equal(claudeProjectsBaseForConfig({ agentConfigDir: '   ' }), expected)
})

test('a known session id binds its exact transcript under an isolated base', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'claude-isolated-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const projectsBase = path.join(root, 'agent-cfg', 'claude', 'projects')
  const file = writeIsolatedTranscript(projectsBase)
  const identity = await resolveLiveSessionIdentity({
    agent: { id: 'fleet:test', session_id: SESSION, cwd: '/Users/x/work/book', registered_at: new Date().toISOString() },
    tmuxSession: 'fleet-test',
    projectsBase,
    _deps: {
      execFile: stubExec(),
      resolveTranscript: () => { throw new Error('exact session file must not fall through to transcript search') },
    },
  })
  assert.equal(identity.sessionId, SESSION)
  assert.equal(identity.jsonlPath, file)
  assert.equal(identity.model, 'opus')
  assert.equal(identity.cwd, '/Users/x/work/book')
})

test('a known session id with no transcript file stays missing rather than guessed', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'claude-isolated-miss-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const projectsBase = path.join(root, 'agent-cfg', 'claude', 'projects')
  mkdirSync(projectsBase, { recursive: true })
  let searched = null
  const identity = await resolveLiveSessionIdentity({
    agent: { id: 'fleet:test', session_id: SESSION, cwd: '/Users/x/work/book', registered_at: new Date().toISOString() },
    tmuxSession: 'fleet-test',
    projectsBase,
    _deps: {
      execFile: stubExec(),
      resolveTranscript: async options => { searched = options; return null },
    },
  })
  assert.equal(identity, null)
  assert.equal(searched?.kind, 'claude')
})

test('an existing but recordless transcript stays missing — existence is not observation', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'claude-isolated-empty-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const projectsBase = path.join(root, 'agent-cfg', 'claude', 'projects')
  const dir = path.join(projectsBase, '-Users-x-work-book')
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, `${SESSION}.jsonl`), '\n\n')
  const identity = await resolveLiveSessionIdentity({
    agent: { id: 'fleet:test', session_id: SESSION, cwd: '/Users/x/work/book', registered_at: new Date().toISOString() },
    tmuxSession: 'fleet-test',
    projectsBase,
    _deps: { execFile: stubExec() },
  })
  assert.equal(identity, null)
})

test('a transcript of unparseable lines stays missing', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'claude-isolated-garbage-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const projectsBase = path.join(root, 'agent-cfg', 'claude', 'projects')
  const dir = path.join(projectsBase, '-Users-x-work-book')
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, `${SESSION}.jsonl`), 'not json\n{{{oops\n')
  const identity = await resolveLiveSessionIdentity({
    agent: { id: 'fleet:test', session_id: SESSION, cwd: '/Users/x/work/book', registered_at: new Date().toISOString() },
    tmuxSession: 'fleet-test',
    projectsBase,
    _deps: { execFile: stubExec() },
  })
  assert.equal(identity, null)
})

test('an unreadable transcript stays missing rather than resolving on the path', async () => {
  const identity = await resolveLiveSessionIdentity({
    agent: { id: 'fleet:test', session_id: SESSION, cwd: '/Users/x/work/book', registered_at: new Date().toISOString() },
    tmuxSession: 'fleet-test',
    _deps: {
      execFile: stubExec(),
      resolveTranscript: async () => '/nonexistent/sess.jsonl',
      readFileSync: () => { throw new Error('EACCES') },
    },
  })
  assert.equal(identity, null)
})

test('resolution without a known session id keeps the generic transcript search', async () => {
  let searched = null
  const identity = await resolveLiveSessionIdentity({
    agent: { id: 'fleet:test', cwd: '/Users/x/work/book', registered_at: new Date().toISOString() },
    tmuxSession: 'fleet-test',
    _deps: {
      execFile: stubExec(),
      resolveTranscript: async options => { searched = options; return null },
    },
  })
  assert.equal(identity, null)
  assert.equal(searched?.kind, 'claude')
  assert.ok(!('acceptTranscript' in (searched || {})), 'no session filter without a known session id')
})

// A runtime launched under the Max tree can switch to the Team account center
// after its launch recipe was recorded: its CLAUDE_CONFIG_DIR is then the
// counterpart lane, and its transcript exists only there. Discovery is given
// the recipe's base and must still find the exact session file in the
// counterpart base, by presence of that file, never by copying it.
function laneBases(root, lane = 'app') {
  return {
    max: path.join(root, '.tlda', 'configs', lane, 'claude', 'projects'),
    team: path.join(root, '.tlda', 'configs-team', lane, 'claude', 'projects'),
  }
}

async function discover(projectsBase) {
  return resolveLiveSessionIdentity({
    agent: { id: 'fleet:test', session_id: SESSION, cwd: '/Users/x/work/book', registered_at: new Date().toISOString() },
    tmuxSession: 'fleet-test',
    projectsBase,
    _deps: {
      execFile: stubExec(),
      resolveTranscript: () => { throw new Error('exact session file must not fall through to transcript search') },
    },
  })
}

test('a recipe recording the Max tree finds the exact session under the Team tree', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'claude-center-switch-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { max, team } = laneBases(root)
  const file = writeIsolatedTranscript(team)
  const identity = await discover(max)
  assert.equal(identity?.sessionId, SESSION)
  assert.equal(identity?.jsonlPath, file)
  assert.equal(identity?.model, 'opus')
})

test('a recipe recording the Team tree finds the exact session under the Max tree', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'claude-center-switch-back-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { max, team } = laneBases(root)
  const file = writeIsolatedTranscript(max)
  const identity = await discover(team)
  assert.equal(identity?.jsonlPath, file)
})

test('when recipe and runtime agree the recorded base is used, even if the counterpart holds the same id', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'claude-center-agree-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { max, team } = laneBases(root)
  const recorded = writeIsolatedTranscript(max)
  writeIsolatedTranscript(team)
  const identity = await discover(max)
  assert.equal(identity?.jsonlPath, recorded)
})

test('a base outside the lane trees gets no counterpart search', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'claude-center-none-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { team } = laneBases(root)
  writeIsolatedTranscript(team)
  const projectsBase = path.join(root, 'agent-cfg', 'claude', 'projects')
  mkdirSync(projectsBase, { recursive: true })
  assert.equal(await discover(projectsBase).catch(error => error.message), 'exact session file must not fall through to transcript search')
})
