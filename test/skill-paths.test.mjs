import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { HARNESS } from '../shared/harness.ts'
import { skillKeyFromSkillMdPath, skillNameFromSkillMdPath } from '../shared/skill-paths.mjs'
import { VIEW_TOOL } from '../mcp-server/lib/document-tools.mjs'
import { resolveHarnessAgentConfigDir } from '../agent-launch/index.mjs'
import { buildCmd as buildMuseCmd, prepareFleetConfig as prepareMuseFleetConfig } from '../agent-launch/harness/muse.mjs'
import { resolveAgyModelSelection, resolveClaudeModelSelection, resolveLaunchModelSpec, resolveModelSpec } from '../agent-launch/models.mjs'

test('HARNESS.agy points skillsDir to ~/.gemini/config/skills', () => {
  assert.equal(HARNESS.agy.skillsDir, '~/.gemini/config/skills')
})

test('skillNameFromSkillMdPath resolves gemini config skills and both configs and configs-team lane trees', () => {
  const home = os.homedir()
  const cases = [
    [path.join(home, '.claude', 'skills', 'writing-core', 'SKILL.md'), 'writing-core'],
    [path.join(home, '.codex', 'skills', 'storyboarding', 'SKILL.md'), 'storyboarding'],
    [path.join(home, '.gemini', 'config', 'skills', 'staffing', 'SKILL.md'), 'staffing'],
    [path.join(home, '.gemini', 'antigravity-cli', 'skills', 'reviewer', 'SKILL.md'), 'reviewer'],
    [path.join(home, '.tlda', 'configs', 'class', 'agy', 'skills', 'storyboarding', 'SKILL.md'), 'storyboarding'],
    [path.join(home, '.tlda', 'configs', 'class', 'muse', 'skills', 'being-someones-hands', 'SKILL.md'), 'being-someones-hands'],
    [path.join(home, '.tlda', 'configs-team', 'app', 'claude', 'skills', 'builder', 'SKILL.md'), 'builder'],
  ]
  for (const [filePath, expected] of cases) {
    assert.equal(skillNameFromSkillMdPath(filePath), expected, filePath)
    assert.equal(skillKeyFromSkillMdPath(filePath), `skill:${expected}`, filePath)
  }
})

test('resolveHarnessAgentConfigDir prefers generated agy/muse lane dirs and falls back to codex before regeneration', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tlda-lane-resolve-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const lane = path.join(dir, 'class')
  mkdirSync(path.join(lane, 'codex'), { recursive: true })

  assert.equal(resolveHarnessAgentConfigDir(lane, 'agy'), path.join(lane, 'codex'))
  assert.equal(resolveHarnessAgentConfigDir(lane, 'muse'), path.join(lane, 'codex'))

  mkdirSync(path.join(lane, 'agy'), { recursive: true })
  mkdirSync(path.join(lane, 'muse'), { recursive: true })
  assert.equal(resolveHarnessAgentConfigDir(lane, 'agy'), path.join(lane, 'agy'))
  assert.equal(resolveHarnessAgentConfigDir(lane, 'muse'), path.join(lane, 'muse'))
})

test('Muse fleet launch forwards TLDA_AGENT_CONFIG_DIR into MCP env and injects lane AGENTS.md read into login prompt', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'muse-lane-cfg-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const cfg = path.join(dir, 'cfg')
  mkdirSync(path.join(cfg, 'muse'), { recursive: true })
  writeFileSync(path.join(cfg, 'muse', 'auth.json'), JSON.stringify({ providers: { meta: { storage: 's' } } }))
  const laneDir = '/opt/example/.tlda/configs/class/muse'

  const prepared = prepareMuseFleetConfig({
    fleetId: 'fleet:muse-seat',
    localAgentId: 'local-muse-seat',
    name: 'muse-writer',
    tmuxSession: 'fleet-muse',
    env: { TMPDIR: dir, XDG_CONFIG_HOME: cfg, TLDA_ENV: 'testing', TLDA_AGENT_CONFIG_DIR: laneDir },
  })
  assert.equal(prepared.TLDA_AGENT_CONFIG_DIR, laneDir)
  const settings = JSON.parse(readFileSync(path.join(prepared.XDG_CONFIG_HOME, 'muse', 'settings.json'), 'utf8'))
  assert.equal(settings.mcpServers.tlda.env.TLDA_AGENT_CONFIG_DIR, laneDir)

  const cmd = buildMuseCmd({
    model: 'muse-spark-1.3-contributor',
    cwd: '/workspace/project',
    fleetId: 'fleet:muse-seat',
    localAgentId: 'local-muse-seat',
    env: { TMPDIR: dir, XDG_CONFIG_HOME: cfg, TLDA_AGENT_CONFIG_DIR: laneDir },
  })
  assert.ok(cmd.includes(`After login, read ${path.join(laneDir, 'AGENTS.md')} before acting.`))
})

test('opus and opus-agy can share model id claude-opus-5-5 across claude and agy harnesses without ambiguity', () => {
  const config = {
    modelSpecs: {
      opus: {
        alias: 'opus',
        id: 'claude-opus-5-5',
        harness: 'claude',
        provider: 'anthropic',
        options: { effort: { default: 'medium', values: { low: {}, medium: {}, high: { warn: 'STOP' } } } },
      },
      'opus-agy': {
        alias: 'opus-agy',
        id: 'claude-opus-5-5',
        harness: 'agy',
        provider: 'google',
        options: { effort: { default: 'medium', values: { low: {}, medium: {}, high: { warn: 'STOP' } } } },
      },
    },
  }
  assert.equal(resolveLaunchModelSpec('opus', { config }).harness, 'claude')
  assert.equal(resolveLaunchModelSpec('opus-agy', { config }).harness, 'agy')
  assert.equal(resolveLaunchModelSpec('opus-agy', { config }).normalizedOptions.effort, 'medium')
  assert.equal(resolveClaudeModelSelection('claude-opus-5-5', { config }).alias, 'opus')
  assert.equal(resolveAgyModelSelection('claude-opus-5-5', { config }).alias, 'opus-agy')
  assert.throws(() => resolveClaudeModelSelection('opus-agy', { config }), /not "claude"/)
  assert.throws(() => resolveAgyModelSelection('opus', { config }), /not "agy"/)
  assert.throws(() => resolveModelSpec('claude-opus-5-5', { config }), /ambiguous daemon model/)
})

test('VIEW_TOOL description documents Reveal 1000px base height downward stretching', () => {
  assert.match(
    VIEW_TOOL.description,
    /Reveal slides have a 1000px base height and stretch downward as needed without vertical clipping\./,
  )
})
