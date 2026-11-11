import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { findClaudeSession, resolveClaudeSessionBase } from './resume.mjs'

function makeBase() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-base-resolve-'))
  const projects = path.join(root, 'projects')
  fs.mkdirSync(path.join(projects, '-Users-skip-work-tlda'), { recursive: true })
  return { root, projects }
}

function writeSession(projects, sessionId) {
  const fpath = path.join(projects, '-Users-skip-work-tlda', `${sessionId}.jsonl`)
  fs.writeFileSync(fpath, '{"type":"session","sessionId":"x"}\n')
  return fpath
}

const SID = '4477355f-52da-4342-9dca-e345fec801db'

test('configured base wins when it holds the session', () => {
  const configured = makeBase()
  const fallback = makeBase()
  writeSession(configured.projects, SID)
  writeSession(fallback.projects, SID)
  const bundleRoot = path.join(configured.root, 'bundle-parent')
  const agentConfigDir = path.join(bundleRoot, 'app')
  fs.mkdirSync(path.join(agentConfigDir, 'claude', 'projects', '-Users-skip-work-tlda'), { recursive: true })
  writeSession(path.join(agentConfigDir, 'claude', 'projects'), SID)
  const { found } = resolveClaudeSessionBase(SID, {
    configuredAgentConfigDir: agentConfigDir,
    defaultBase: fallback.projects,
  })
  assert.ok(found)
  assert.equal(found.kind, 'bundle')
  assert.equal(found.name, 'app')
  assert.equal(found.agentConfigDir, agentConfigDir)
})

test('falls back to the default base when the configured base lacks the session', () => {
  const agentConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-base-empty-'))
  fs.mkdirSync(path.join(agentConfigDir, 'claude', 'projects'), { recursive: true })
  const fallback = makeBase()
  const sessionPath = writeSession(fallback.projects, SID)
  const { found, searched } = resolveClaudeSessionBase(SID, {
    configuredAgentConfigDir: agentConfigDir,
    defaultBase: fallback.projects,
  })
  assert.ok(found)
  assert.equal(found.kind, 'default')
  assert.equal(found.agentConfigDir, null)
  assert.equal(found.sessionPath, sessionPath)
  assert.equal(searched.length, 2)
})

test('nowhere-found reports every base searched', () => {
  const agentConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-base-empty-'))
  const fallback = makeBase()
  const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-no-lanes-'))
  const { found, searched } = resolveClaudeSessionBase(SID, {
    configuredAgentConfigDir: agentConfigDir,
    defaultBase: fallback.projects,
    laneSweepHome: emptyHome,
  })
  assert.equal(found, null)
  assert.equal(searched.length, 2)
  assert.ok(searched[0].endsWith(path.join('claude', 'projects')))
  assert.equal(searched[1], fallback.projects)
})

// A launch in a project that declares no `agentConfigDir` inherits its
// launcher's CLAUDE_CONFIG_DIR (the daemon process's own env), so its
// transcript lands in a lane the project never names while the resume
// searched only the default base — a false `cannot resume <agent>: session
// <id> is in no config base`. The transcript existed the whole time; only the
// search was too narrow.
test('a session in an undeclared lane is found by the lane sweep', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-lane-sweep-'))
  const lane = path.join(home, '.tlda', 'configs', 'app')
  const laneProjects = path.join(lane, 'claude', 'projects', '-workspace-project')
  fs.mkdirSync(laneProjects, { recursive: true })
  const sessionPath = path.join(laneProjects, `${SID}.jsonl`)
  fs.writeFileSync(sessionPath, '{"type":"session","sessionId":"x"}\n')
  const fallback = makeBase()
  const { found, searched } = resolveClaudeSessionBase(SID, {
    defaultBase: fallback.projects,
    laneSweepHome: home,
  })
  assert.ok(found, 'the session is present on disk and must be found')
  assert.equal(found.kind, 'bundle')
  assert.equal(found.name, 'app')
  assert.equal(found.agentConfigDir, lane)
  assert.equal(found.sessionPath, sessionPath)
  assert.equal(searched[0], fallback.projects)
})

test('the lane sweep never outranks the default base', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-lane-sweep-order-'))
  const laneProjects = path.join(home, '.tlda', 'configs', 'app', 'claude', 'projects', '-workspace-project')
  fs.mkdirSync(laneProjects, { recursive: true })
  fs.writeFileSync(path.join(laneProjects, `${SID}.jsonl`), '{"type":"session","sessionId":"x"}\n')
  const fallback = makeBase()
  const sessionPath = writeSession(fallback.projects, SID)
  const { found } = resolveClaudeSessionBase(SID, { defaultBase: fallback.projects, laneSweepHome: home })
  assert.ok(found)
  assert.equal(found.kind, 'default')
  assert.equal(found.sessionPath, sessionPath)
})

function centerTrees() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-center-trees-'))
  const maxLane = path.join(home, '.tlda', 'configs', 'app')
  const teamLane = path.join(home, '.tlda', 'configs-team', 'app')
  for (const lane of [maxLane, teamLane]) fs.mkdirSync(path.join(lane, 'claude', 'projects', '-workspace-project'), { recursive: true })
  // The two accounts as daemon.yaml declares them, rooted in this home.
  const accounts = { claude: { default: 'max', values: {
    max: { configRoot: path.join(home, '.tlda', 'configs'), token: path.join(home, 'max-token') },
    team: { configRoot: path.join(home, '.tlda', 'configs-team'), token: path.join(home, 'team-token') },
  } } }
  return { home, maxLane, teamLane, accounts }
}

function writeCenterSession(lane, sessionId) {
  const fpath = path.join(lane, 'claude', 'projects', '-workspace-project', `${sessionId}.jsonl`)
  fs.writeFileSync(fpath, '{"type":"session","sessionId":"x"}\n')
  return fpath
}

test('a session in the team counterpart tree is found from the max lane config', () => {
  const { maxLane, teamLane, accounts } = centerTrees()
  const sessionPath = writeCenterSession(teamLane, SID)
  const { found, searched } = resolveClaudeSessionBase(SID, { configuredAgentConfigDir: maxLane, defaultBase: makeBase().projects, accounts })
  assert.ok(found)
  assert.equal(found.kind, 'bundle')
  assert.equal(found.agentConfigDir, teamLane)
  assert.equal(found.sessionPath, sessionPath)
  assert.ok(searched.includes(path.join(teamLane, 'claude', 'projects')))
})

test('findClaudeSession finds a team-tree session from the max projects base', () => {
  const { maxLane, teamLane, accounts } = centerTrees()
  writeCenterSession(teamLane, SID)
  const found = findClaudeSession(
    { id: 'fleet:example', session_id: SID },
    { projectsBase: path.join(maxLane, 'claude', 'projects'), accounts },
  )
  assert.ok(found)
  assert.equal(found.sessionId, SID)
  assert.ok(found.jsonlPath.startsWith(path.join(teamLane, 'claude', 'projects')))
})

test('findClaudeSession finds a default-tree session when projectsBase is omitted', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-default-session-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  t.mock.method(os, 'homedir', () => home)
  const projectsBase = path.join(home, '.claude', 'projects')
  fs.mkdirSync(path.join(projectsBase, '-workspace-project'), { recursive: true })
  const sessionPath = path.join(projectsBase, '-workspace-project', `${SID}.jsonl`)
  fs.writeFileSync(sessionPath, JSON.stringify({ type: 'session', sessionId: SID }) + '\n')
  const found = findClaudeSession({ id: 'fleet:example', session_id: SID })
  assert.ok(found)
  assert.equal(found.sessionId, SID)
  assert.equal(found.jsonlPath, sessionPath)
})

test('no configured dir searches the default base first', () => {
  const fallback = makeBase()
  writeSession(fallback.projects, SID)
  const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-no-lanes-'))
  const { found, searched } = resolveClaudeSessionBase(SID, { defaultBase: fallback.projects, laneSweepHome: emptyHome })
  assert.ok(found)
  assert.equal(found.kind, 'default')
  assert.equal(searched.length, 1)
})
