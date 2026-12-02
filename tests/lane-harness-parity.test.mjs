import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { resolveLaneArtifacts } from '../agent-launch/harness/lane-hooks.mjs'
import { prepareFleetConfig as prepareMuseFleetConfig, loginPrompt as museLoginPrompt } from '../agent-launch/harness/muse.mjs'
import { prepareAgyFleetBundle, buildCmd as buildAgyCmd } from '../agent-launch/harness/agy.mjs'
import { buildCmd as buildCodexCmd } from '../agent-launch/harness/codex.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BRIDGE_PATH = path.join(REPO_ROOT, 'bin', 'lane-hook-bridge.mjs')
const EDUCATION_HOOK = path.join(REPO_ROOT, 'bin', 'education-hook.mjs')

function createClassLaneFixture(rootDir) {
  const laneDir = path.join(rootDir, 'configs', 'class')
  const claudeDir = path.join(laneDir, 'claude')
  const codexDir = path.join(laneDir, 'codex')
  const skillsDir = path.join(claudeDir, 'skills')
  const skillFolder = path.join(skillsDir, 'class-story-skill')
  const hooksDir = path.join(rootDir, 'mock-hooks')

  fs.mkdirSync(skillFolder, { recursive: true })
  fs.mkdirSync(codexDir, { recursive: true })
  fs.mkdirSync(hooksDir, { recursive: true })

  // 80-line skill so partial read_file (lines 1..15) triggers education-hook
  const skillLines = ['---', 'name: class-story-skill', 'description: Test class skill', '---', '# Class Skill']
  for (let i = 1; i <= 75; i++) skillLines.push(`Rule line ${i}: load whole before acting.`)
  const skillFile = path.join(skillFolder, 'SKILL.md')
  fs.writeFileSync(skillFile, skillLines.join('\n') + '\n')

  fs.writeFileSync(path.join(claudeDir, 'AGENTS.md'), '# Class Lane Guidance\nUse class skills.\n')
  fs.writeFileSync(path.join(claudeDir, 'qualifications.json'), JSON.stringify({
    rules: [{ trigger: { kind: 'tool', tools: ['Edit', 'Write'] }, require: [] }],
  }))

  // Mock lane guard hooks mirroring class lane (`locked-guard`, `homework-one-file-guard`, `bash-guard`, `tlda-outbound-guard`, `tex-lint-hook`)
  const lockedGuard = path.join(hooksDir, 'locked-guard.mjs')
  fs.writeFileSync(lockedGuard, [
    "let raw = ''; process.stdin.on('data', c => raw += c); process.stdin.on('end', () => {",
    '  const d = JSON.parse(raw || "{}");',
    '  const p = d.tool_input?.file_path || d.tool_input?.patch || "";',
    '  if (String(p).includes("locked-chapter.qmd")) {',
    '    process.stdout.write(JSON.stringify({ decision: "block", reason: "locked-guard: file is locked" }));',
    '    return;',
    '  }',
    '  process.stdout.write("{}");',
    '});',
  ].join('\n'))

  const bashGuard = path.join(hooksDir, 'bash-guard.mjs')
  fs.writeFileSync(bashGuard, [
    "let raw = ''; process.stdin.on('data', c => raw += c); process.stdin.on('end', () => {",
    '  const d = JSON.parse(raw || "{}");',
    '  const cmd = d.tool_input?.command || "";',
    '  if (cmd.includes("quarto render")) {',
    '    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "bash-guard: never run quarto render from CLI" } }));',
    '    return;',
    '  }',
    '  process.stdout.write("{}");',
    '});',
  ].join('\n'))

  const outboundGuard = path.join(hooksDir, 'tlda-outbound-guard.mjs')
  fs.writeFileSync(outboundGuard, [
    "let raw = ''; process.stdin.on('data', c => raw += c); process.stdin.on('end', () => {",
    '  const d = JSON.parse(raw || "{}");',
    '  if (d.tool_name === "mcp__tlda__chat" && d.tool_input?.message?.includes("FORBIDDEN_OUTBOUND")) {',
    '    process.stdout.write(JSON.stringify({ decision: "block", reason: "tlda-outbound-guard: blocked message" }));',
    '    return;',
    '  }',
    '  process.stdout.write("{}");',
    '});',
  ].join('\n'))

  const texLintHook = path.join(hooksDir, 'tex-lint-hook.mjs')
  fs.writeFileSync(texLintHook, [
    "let raw = ''; process.stdin.on('data', c => raw += c); process.stdin.on('end', () => {",
    '  const d = JSON.parse(raw || "{}");',
    '  const p = d.tool_input?.file_path || "";',
    '  if (p.endsWith(".tex")) {',
    '    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "tex-lint: check display math spacing" } }));',
    '    return;',
    '  }',
    '  process.stdout.write("{}");',
    '});',
  ].join('\n'))

  fs.writeFileSync(path.join(claudeDir, 'settings.json'), JSON.stringify({
    hooks: {
      PreToolUse: [
        { matcher: 'Read|Edit|Write|Bash|Skill|Agent', hooks: [{ type: 'command', command: `${process.execPath} ${EDUCATION_HOOK}` }] },
        { matcher: 'Edit|Write', hooks: [{ type: 'command', command: `${process.execPath} ${lockedGuard}` }] },
        { matcher: 'Bash', hooks: [{ type: 'command', command: `${process.execPath} ${bashGuard}` }] },
        { matcher: 'mcp__tlda__chat', hooks: [{ type: 'command', command: `${process.execPath} ${outboundGuard}` }] },
      ],
      PostToolUse: [
        { matcher: 'Read|Skill', hooks: [{ type: 'command', command: `${process.execPath} ${EDUCATION_HOOK}` }] },
        { matcher: 'Edit|Write', hooks: [{ type: 'command', command: `${process.execPath} ${texLintHook}` }] },
      ],
    },
  }, null, 2))

  fs.writeFileSync(path.join(codexDir, 'AGENTS.md'), '# Class Lane Guidance (Codex)\n')
  fs.writeFileSync(path.join(codexDir, 'hooks.json'), JSON.stringify({
    hooks: {
      PreToolUse: [
        { matcher: 'Edit|Write|apply_patch', hooks: [{ type: 'command', command: `${process.execPath} ${lockedGuard}` }] },
        { matcher: 'Bash', hooks: [{ type: 'command', command: `${process.execPath} ${bashGuard}` }] },
      ],
      PostToolUse: [
        { matcher: 'Edit|Write|apply_patch', hooks: [{ type: 'command', command: `${process.execPath} ${texLintHook}` }] },
      ],
    },
  }, null, 2))

  return { claudeDir, codexDir, laneDir, skillFile }
}

function runBridge({ event, harness, agentConfigDir, codexComplement = false, payload, env = {} }) {
  const args = [
    BRIDGE_PATH,
    event,
    harness,
    ...(codexComplement ? ['--codex-complement'] : []),
    ...(agentConfigDir ? [agentConfigDir] : []),
  ]
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8') })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`lane-hook-bridge exited ${code}: ${stderr || stdout}`))
        return
      }
      resolve(stdout.trim() ? JSON.parse(stdout.trim()) : {})
    })
    child.stdin.end(JSON.stringify(payload))
  })
}

test('resolveLaneArtifacts discovers class lane AGENTS.md, skills/, qualifications.json, and merged PreToolUse/PostToolUse hooks', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-parity-resolve-'))
  try {
    const { claudeDir, codexDir } = createClassLaneFixture(tmp)
    for (const inputDir of [claudeDir, codexDir]) {
      const resolved = resolveLaneArtifacts(inputDir)
      assert.ok(resolved.agentsMdPath?.endsWith('AGENTS.md'))
      assert.ok(resolved.skillsDir?.endsWith('skills'))
      assert.ok(resolved.qualificationsPath?.endsWith('qualifications.json'))
      assert.ok(resolved.hooks.PreToolUse.length >= 4, 'merges claude + codex PreToolUse entries without duplicates')
      assert.ok(resolved.hooks.PostToolUse.length >= 2, 'merges claude + codex PostToolUse entries')
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('Muse prepareFleetConfig loads lane AGENTS.md, skills/, qualifications.json, disables foreign personal base leakage, and wires mode + lane hooks', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-parity-muse-'))
  try {
    const { claudeDir } = createClassLaneFixture(tmp)
    const fakeConfigDir = path.join(tmp, 'tlda-cfg')
    fs.mkdirSync(fakeConfigDir, { recursive: true })
    fs.writeFileSync(path.join(fakeConfigDir, 'daemon.yaml'), [
      'environments:',
      '  default: testing',
      '  values:',
      '    testing:',
      '      database: http://127.0.0.1:1',
      '      store: http://127.0.0.1:1',
      '      licenseKey: ""',
      '',
    ].join('\n'))

    const launchEnv = prepareMuseFleetConfig({
      fleetId: 'fleet:muse-class-1',
      localAgentId: 'local-muse-class-1',
      tmuxSession: 'muse-class-sess',
      name: 'muse-class-writer',
      env: {
        ...process.env,
        TMPDIR: tmp,
        XDG_CONFIG_HOME: path.join(tmp, 'xdg-src'),
        META_API_KEY: 'test-key-not-real',
        TLDA_CONFIG_DIR: fakeConfigDir,
        TLDA_AGENT_CONFIG_DIR: claudeDir,
        TLDA_ENV: 'testing',
        TLDA_INTERNAL_MCP_FROM_SOURCE: '1',
      },
    })

    const museDir = path.join(launchEnv.XDG_CONFIG_HOME, 'muse')
    assert.equal(fs.readFileSync(path.join(museDir, 'AGENTS.md'), 'utf8'), '# Class Lane Guidance\nUse class skills.\n')
    assert.ok(fs.existsSync(path.join(museDir, 'skills', 'class-story-skill', 'SKILL.md')))
    assert.ok(fs.existsSync(path.join(museDir, 'qualifications.json')))

    const settings = JSON.parse(fs.readFileSync(path.join(museDir, 'settings.json'), 'utf8'))
    assert.equal(settings.context?.foreign_personal_rules, false)
    assert.equal(settings.context?.foreign_personal_skills, false)
    assert.equal(settings.hooks?.PreToolUse?.length, 2)
    assert.match(settings.hooks.PreToolUse[0].hooks[0].command, /agent-mode-hook\.mjs/)
    assert.match(settings.hooks.PreToolUse[1].hooks[0].command, /lane-hook-bridge\.mjs['"]?\s+PreToolUse\s+muse/)
    assert.equal(settings.hooks?.PostToolUse?.length, 1)
    assert.match(settings.hooks.PostToolUse[0].hooks[0].command, /lane-hook-bridge\.mjs['"]?\s+PostToolUse\s+muse/)

    const kickoff = museLoginPrompt({ name: 'muse-class-writer', agentConfigDir: claudeDir })
    assert.match(kickoff, /AGENTS\.md/)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('Agy prepareAgyFleetBundle + buildCmd mount lane AGENTS.md, .agents/skills, and .agents/hooks.json while keeping HOME OAuth intact', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-parity-agy-'))
  try {
    const { claudeDir } = createClassLaneFixture(tmp)
    const fakeHome = path.join(tmp, 'home')
    const agyHome = path.join(fakeHome, '.gemini', 'antigravity-cli')
    const binDir = path.join(tmp, 'bin')
    const workCwd = path.join(tmp, 'workspace')
    fs.mkdirSync(agyHome, { recursive: true })
    fs.mkdirSync(binDir, { recursive: true })
    fs.mkdirSync(workCwd, { recursive: true })

    // Pre-existing Agy OAuth/settings state in HOME that must remain intact
    fs.writeFileSync(path.join(agyHome, 'oauth_creds.json'), JSON.stringify({ refresh_token: 'keep-me-intact' }))
    fs.writeFileSync(path.join(agyHome, 'settings.json'), JSON.stringify({
      showFeedbackSurvey: false,
      trustedWorkspaces: ['/existing/trusted/repo'],
    }))
    const fakeAgyBin = path.join(binDir, 'agy')
    fs.writeFileSync(fakeAgyBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 })

    const bundle = prepareAgyFleetBundle({
      fleetId: 'fleet:agy-class-1',
      localAgentId: 'local-agy-class-1',
      name: 'agy-class-writer',
      cwd: workCwd,
      agentConfigDir: claudeDir,
      env: { HOME: fakeHome, TMPDIR: tmp },
    })

    assert.ok(fs.existsSync(path.join(bundle.bundleDir, '.git')))
    assert.equal(fs.lstatSync(path.join(bundle.bundleDir, 'AGENTS.md')).isSymbolicLink(), false)
    assert.equal(fs.readFileSync(path.join(bundle.bundleDir, 'AGENTS.md'), 'utf8'), '# Class Lane Guidance\nUse class skills.\n')
    assert.equal(fs.lstatSync(path.join(bundle.bundleDir, '.agents', 'skills')).isSymbolicLink(), false)
    assert.equal(fs.lstatSync(path.join(bundle.bundleDir, '.agents', 'skills', 'class-story-skill')).isSymbolicLink(), false)
    assert.equal(fs.lstatSync(path.join(bundle.bundleDir, '.agents', 'skills', 'class-story-skill', 'SKILL.md')).isSymbolicLink(), false)
    assert.ok(fs.existsSync(path.join(bundle.bundleDir, '.agents', 'skills', 'class-story-skill', 'SKILL.md')))
    assert.equal(fs.lstatSync(path.join(bundle.bundleDir, 'qualifications.json')).isSymbolicLink(), false)
    assert.ok(fs.existsSync(path.join(bundle.bundleDir, 'qualifications.json')))

    const hooksJson = JSON.parse(fs.readFileSync(path.join(bundle.bundleDir, '.agents', 'hooks.json'), 'utf8'))
    const spawnHook = hooksJson['tlda-interaction-mode'].PreToolUse.find(group => group.matcher === 'invoke_subagent')
    assert.match(spawnHook.hooks[0].command, /education-hook\.mjs.* --native-spawn$/)
    assert.ok(hooksJson['tlda-lane-hooks']?.PreToolUse)
    assert.ok(hooksJson['tlda-lane-hooks']?.PostToolUse)
    assert.ok(hooksJson['tlda-lane-hooks']?.PostInvocation)

    const sessionSettings = bundle.sessionSettings
    assert.ok(sessionSettings.trustedWorkspaces.includes('/existing/trusted/repo'))
    assert.ok(sessionSettings.trustedWorkspaces.includes(fs.realpathSync(workCwd)))
    assert.ok(sessionSettings.trustedWorkspaces.includes(bundle.realBundleDir))

    // OAuth credentials in HOME were never overwritten or moved
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(agyHome, 'oauth_creds.json'), 'utf8')),
      { refresh_token: 'keep-me-intact' },
    )

    const mcpCfgDir = path.join(fakeHome, '.gemini', 'config')
    fs.mkdirSync(mcpCfgDir, { recursive: true })
    const mcpCfg = path.join(mcpCfgDir, 'mcp_config.json')
    fs.writeFileSync(mcpCfg, JSON.stringify({
      mcpServers: { tlda: { command: process.execPath, args: ['/Users/skip/work/deploy/testing-current/mcp-server/index.mjs'] } },
    }))
    const cmd = buildAgyCmd({
      model: 'gemini-3.1-pro-high',
      fleetId: 'fleet:agy-class-1',
      localAgentId: 'local-agy-class-1',
      name: 'agy-class-writer',
      cwd: workCwd,
      agentConfigDir: claudeDir,
      mcpConfigPath: mcpCfg,
      harnessOptions: {
        env: {
          HOME: fakeHome,
          TMPDIR: tmp,
          PATH: `${binDir}${path.delimiter}${process.env.PATH || ''}`,
          TLDA_ENV: 'testing',
        },
      },
    })
    assert.match(cmd, /--add-dir/)
    assert.match(cmd, /--settings/)
    assert.ok(cmd.includes(`HOME='${fakeHome}'`), 'HOME stays pointed at ~/.gemini/antigravity-cli home')
    assert.ok(!cmd.includes(`HOME='${bundle.bundleDir}'`), 'HOME is never redirected to the temporary bundle dir')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('Agy prepareAgyFleetBundle dereferences skills + resources, upgrades older symlink bundles safely, prefers lane/agy, and leaves unbound base clean', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-parity-agy-skills-'))
  try {
    const fakeHome = path.join(tmp, 'home')
    fs.mkdirSync(path.join(fakeHome, '.gemini', 'antigravity-cli'), { recursive: true })
    const workCwd = path.join(tmp, 'paper')
    fs.mkdirSync(workCwd, { recursive: true })

    // External skill source linked via directory symlink and SKILL.md symlink
    const sharedSkills = path.join(tmp, 'shared-skills')
    const linkedSkillSrc = path.join(sharedSkills, 'constructing-arguments')
    fs.mkdirSync(path.join(linkedSkillSrc, 'references'), { recursive: true })
    fs.mkdirSync(path.join(linkedSkillSrc, 'scripts'), { recursive: true })
    fs.writeFileSync(path.join(linkedSkillSrc, 'SKILL.md'), '---\nname: constructing-arguments\ndescription: Math arguments.\n---\n# Constructing Arguments\n')
    fs.writeFileSync(path.join(linkedSkillSrc, 'references', 'checklist.md'), '# Checklist\nVerify assumptions.\n')
    fs.writeFileSync(path.join(linkedSkillSrc, 'scripts', 'check.sh'), '#!/bin/sh\necho ok\n', { mode: 0o755 })

    const sharedLiveSkillFile = path.join(sharedSkills, 'live-writing-SKILL.md')
    fs.writeFileSync(sharedLiveSkillFile, '---\nname: live-writing\ndescription: Live writing.\n---\n# Live Writing\n')

    // Lane root containing both agy/ and codex/ (agy must win over codex fallback)
    const mathLane = path.join(tmp, 'configs', 'math')
    const agyDir = path.join(mathLane, 'agy')
    const codexDir = path.join(mathLane, 'codex')
    fs.mkdirSync(path.join(agyDir, 'skills', 'live-writing'), { recursive: true })
    fs.mkdirSync(path.join(agyDir, 'skills', 'transient-skill'), { recursive: true })
    fs.mkdirSync(path.join(codexDir, 'skills', 'codex-only-skill'), { recursive: true })

    fs.writeFileSync(path.join(agyDir, 'AGENTS.md'), '# Math AGY Guidance\n')
    fs.writeFileSync(path.join(agyDir, 'qualifications.json'), JSON.stringify({ math: true }))
    fs.symlinkSync(linkedSkillSrc, path.join(agyDir, 'skills', 'constructing-arguments'))
    fs.symlinkSync(sharedLiveSkillFile, path.join(agyDir, 'skills', 'live-writing', 'SKILL.md'))
    fs.writeFileSync(path.join(agyDir, 'skills', 'live-writing', 'critic-gate.md'), '# Critic Gate\n')
    fs.writeFileSync(path.join(agyDir, 'skills', 'transient-skill', 'SKILL.md'), '---\nname: transient-skill\ndescription: Temporary.\n---\n')
    fs.writeFileSync(path.join(codexDir, 'AGENTS.md'), '# Math Codex Guidance\n')
    fs.writeFileSync(path.join(codexDir, 'skills', 'codex-only-skill', 'SKILL.md'), '---\nname: codex-only-skill\ndescription: Codex only.\n---\n')

    // Pre-populate an older symlink-style bundle for the same identity; upgrading
    // must unlink the symlinks without touching files inside agyDir/skills.
    const legacyBundle = path.join(tmp, 'tlda-agy-launch', 'legacy-paper-seat')
    fs.mkdirSync(path.join(legacyBundle, '.agents'), { recursive: true })
    fs.symlinkSync(path.join(agyDir, 'AGENTS.md'), path.join(legacyBundle, 'AGENTS.md'))
    fs.symlinkSync(path.join(agyDir, 'skills'), path.join(legacyBundle, '.agents', 'skills'))
    fs.symlinkSync(path.join(agyDir, 'qualifications.json'), path.join(legacyBundle, 'qualifications.json'))

    const upgraded = prepareAgyFleetBundle({
      localAgentId: 'legacy-paper-seat',
      cwd: workCwd,
      agentConfigDir: mathLane,
      env: { HOME: fakeHome, TMPDIR: tmp },
    })

    // Source lane tree remains intact after replacing legacy bundle symlinks
    assert.ok(fs.existsSync(path.join(agyDir, 'skills', 'live-writing', 'critic-gate.md')))
    assert.ok(fs.lstatSync(path.join(agyDir, 'skills', 'constructing-arguments')).isSymbolicLink())

    // Bundle contains only agy-scoped skills (not codex-only-skill), all as real dirs/files
    const bundleSkills = path.join(upgraded.bundleDir, '.agents', 'skills')
    assert.equal(fs.lstatSync(bundleSkills).isSymbolicLink(), false)
    assert.equal(fs.existsSync(path.join(bundleSkills, 'codex-only-skill')), false)
    for (const rel of [
      ['constructing-arguments'],
      ['constructing-arguments', 'SKILL.md'],
      ['constructing-arguments', 'references', 'checklist.md'],
      ['constructing-arguments', 'scripts', 'check.sh'],
      ['live-writing'],
      ['live-writing', 'SKILL.md'],
      ['live-writing', 'critic-gate.md'],
    ]) {
      const p = path.join(bundleSkills, ...rel)
      assert.ok(fs.existsSync(p), `missing ${rel.join('/')}`)
      assert.equal(fs.lstatSync(p).isSymbolicLink(), false, `${rel.join('/')} must not be a symlink`)
    }
    const scriptMode = fs.statSync(path.join(bundleSkills, 'constructing-arguments', 'scripts', 'check.sh')).mode & 0o111
    assert.notEqual(scriptMode, 0, 'executable script mode is preserved')
    assert.equal(fs.readFileSync(path.join(upgraded.bundleDir, 'AGENTS.md'), 'utf8'), '# Math AGY Guidance\n')

    // Repeat launch after removing transient-skill from source lane prunes it from bundle
    fs.rmSync(path.join(agyDir, 'skills', 'transient-skill'), { recursive: true, force: true })
    prepareAgyFleetBundle({
      localAgentId: 'legacy-paper-seat',
      cwd: workCwd,
      agentConfigDir: agyDir,
      env: { HOME: fakeHome, TMPDIR: tmp },
    })
    assert.equal(fs.existsSync(path.join(bundleSkills, 'transient-skill')), false)
    assert.ok(fs.existsSync(path.join(bundleSkills, 'constructing-arguments', 'SKILL.md')))

    // Unbound base launch clears any stale lane artifacts so base stays base
    const unbound = prepareAgyFleetBundle({
      localAgentId: 'legacy-paper-seat',
      cwd: workCwd,
      agentConfigDir: null,
      env: { HOME: fakeHome, TMPDIR: tmp },
    })
    assert.equal(fs.existsSync(path.join(unbound.bundleDir, 'AGENTS.md')), false)
    assert.equal(fs.existsSync(path.join(unbound.bundleDir, 'qualifications.json')), false)
    assert.equal(fs.existsSync(path.join(unbound.bundleDir, '.agents', 'skills')), false)
    assert.equal(unbound.hooksSpec['tlda-lane-hooks'], undefined)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('Codex buildCmd enables hooks and installs agent-mode-hook + lane-hook-bridge --codex-complement', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-parity-codex-'))
  try {
    const { codexDir } = createClassLaneFixture(tmp)
    const fakeHome = path.join(tmp, 'home')
    fs.mkdirSync(path.join(fakeHome, '.codex'), { recursive: true })
    const cmd = buildCodexCmd({
      model: 'gpt-5.4',
      fleetId: 'fleet:codex-class-1',
      localAgentId: 'local-codex-class-1',
      name: 'codex-class-writer',
      cwd: tmp,
      env: { HOME: fakeHome, TMPDIR: tmp, TLDA_AGENT_CONFIG_DIR: codexDir },
      harnessOptions: { env: { HOME: fakeHome, TMPDIR: tmp, TLDA_AGENT_CONFIG_DIR: codexDir } },
    })
    assert.match(cmd, /--dangerously-bypass-hook-trust/)
    assert.match(cmd, /features\.hooks=true/)
    assert.match(cmd, /hooks\.PreToolUse=\[.*agent-mode-hook\.mjs.*lane-hook-bridge\.mjs.*PreToolUse codex --codex-complement/)
    assert.match(cmd, /hooks\.PostToolUse=\[.*lane-hook-bridge\.mjs.*PostToolUse codex --codex-complement/)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('bin/lane-hook-bridge.mjs enforces locked-guard, bash-guard, tlda-outbound-guard, tex-lint-hook, and real education-hook across agy, muse, and codex', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-bridge-e2e-'))
  const eduChecks = []
  let owedSkill = null
  const eduServer = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    const skillReads = u.searchParams.get('skill_reads')
    const parsedReads = skillReads ? JSON.parse(skillReads) : []
    eduChecks.push({
      tool: u.searchParams.get('tool'),
      file: u.searchParams.get('file'),
      skillReads: parsedReads,
    })
    if (parsedReads.some(r => r.skillKey === 'skill:class-story-skill' && (r.start > 1 || r.end < r.totalLines))) {
      owedSkill = {
        skill: 'class-story-skill',
        partial: [{
          skill: 'class-story-skill',
          ranges: [{ start: 1, end: 10 }],
          missing: [{ start: 11, end: 80 }],
          totalLines: 80,
        }],
      }
    } else if (u.searchParams.get('tool') === 'Read' && String(u.searchParams.get('file') || '').endsWith('class-story-skill/SKILL.md') && parsedReads.some(r => r.skillKey === 'skill:class-story-skill' && r.start === 1 && r.end >= r.totalLines)) {
      owedSkill = null
    }
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify(owedSkill || {}))
  })
  await new Promise(resolve => eduServer.listen(0, '127.0.0.1', resolve))
  const eduPort = eduServer.address().port

  try {
    const { claudeDir, codexDir } = createClassLaneFixture(tmp)
    const eduHome = path.join(tmp, 'edu-home')
    fs.mkdirSync(path.join(eduHome, '.agents'), { recursive: true })
    fs.symlinkSync(path.join(claudeDir, 'skills'), path.join(eduHome, '.agents', 'skills'))
    const mountedSkillFile = path.join(eduHome, '.agents', 'skills', 'class-story-skill', 'SKILL.md')
    const tldaCfg = path.join(tmp, 'tlda-cfg')
    fs.mkdirSync(tldaCfg, { recursive: true })
    fs.writeFileSync(path.join(tldaCfg, 'daemon.yaml'), [
      'environments:',
      '  default: bridge-test',
      '  values:',
      '    bridge-test:',
      `      database: http://127.0.0.1:${eduPort}`,
      `      store: http://127.0.0.1:${eduPort}`,
      '      licenseKey: ""',
      '',
    ].join('\n'))
    const bridgeEnv = {
      HOME: eduHome,
      FLEET_ID: 'fleet:agy-edu-1',
      FLEET_DAEMON_KEY: 'mini:bridge-test',
      TLDA_CONFIG_DIR: tldaCfg,
      TLDA_ENV: 'bridge-test',
      TLDA_AGENT_CONFIG_DIR: claudeDir,
    }

    // 1. Agy edit_file on locked file -> { decision: 'deny' }
    const agyLocked = await runBridge({
      event: 'PreToolUse',
      harness: 'agy',
      agentConfigDir: claudeDir,
      payload: {
        conversationId: 'agy-sess-1',
        toolCall: { name: 'edit_file', args: { Path: '/work/chapters/locked-chapter.qmd', Target: 'a', Replacement: 'b' } },
      },
      env: bridgeEnv,
    })
    assert.equal(agyLocked.decision, 'deny')
    assert.match(agyLocked.reason, /locked-guard/)

    // 2. Muse apply_patch on locked file -> permissionDecision: 'deny'
    const museLocked = await runBridge({
      event: 'PreToolUse',
      harness: 'muse',
      agentConfigDir: claudeDir,
      payload: {
        session_id: 'muse-sess-1',
        tool_name: 'apply_patch',
        tool_input: { patch: '*** Begin Patch\n*** Update File: chapters/locked-chapter.qmd\n@@\n-a\n+b\n*** End Patch' },
      },
      env: bridgeEnv,
    })
    assert.equal(museLocked?.hookSpecificOutput?.permissionDecision, 'deny')
    assert.match(museLocked?.hookSpecificOutput?.permissionDecisionReason, /locked-guard/)

    // 3. Agy run_command + Codex exec_command blocked by bash-guard (`quarto render`)
    const agyBash = await runBridge({
      event: 'PreToolUse',
      harness: 'agy',
      agentConfigDir: claudeDir,
      payload: {
        conversationId: 'agy-sess-1',
        toolCall: { name: 'run_command', args: { CommandLine: 'quarto render chapters/ch1.qmd' } },
      },
      env: bridgeEnv,
    })
    assert.equal(agyBash.decision, 'deny')
    assert.match(agyBash.reason, /bash-guard/)

    const codexExec = await runBridge({
      event: 'PreToolUse',
      harness: 'codex',
      agentConfigDir: codexDir,
      codexComplement: true,
      payload: {
        session_id: 'codex-sess-1',
        tool_name: 'exec_command',
        tool_input: { cmd: 'quarto render chapters/ch1.qmd' },
      },
      env: bridgeEnv,
    })
    assert.equal(codexExec?.hookSpecificOutput?.permissionDecision, 'deny')
    assert.match(codexExec?.hookSpecificOutput?.permissionDecisionReason, /bash-guard/)

    // 4. Agy call_mcp_tool unpacked for tlda-outbound-guard (`mcp__tlda__chat`)
    const agyOutbound = await runBridge({
      event: 'PreToolUse',
      harness: 'agy',
      agentConfigDir: claudeDir,
      payload: {
        conversationId: 'agy-sess-1',
        toolCall: {
          name: 'call_mcp_tool',
          args: { ServerName: 'tlda', ToolName: 'chat', Arguments: { to: 'fleet:skip', message: 'FORBIDDEN_OUTBOUND' } },
        },
      },
      env: bridgeEnv,
    })
    assert.equal(agyOutbound.decision, 'deny')
    assert.match(agyOutbound.reason, /tlda-outbound-guard/)

    // 5. Real `bin/education-hook.mjs` partial skill read via Agy `read_file({ Path, StartLine: 1, EndLine: 10 })`:
    //    records partial read on PreToolUse ({ decision: 'allow' }), then blocks subsequent `edit_file` until full skill is read!
    const partialRead = await runBridge({
      event: 'PreToolUse',
      harness: 'agy',
      agentConfigDir: claudeDir,
      payload: {
        conversationId: 'agy-edu-sess',
        toolCall: { name: 'read_file', args: { Path: mountedSkillFile, StartLine: 1, EndLine: 10 } },
      },
      env: bridgeEnv,
    })
    assert.deepEqual(partialRead, { decision: 'allow' })
    assert.equal(eduChecks.some(c => c.tool === 'Read' && c.skillReads.some(r => r.skillKey === 'skill:class-story-skill' && r.start === 1 && r.end === 10 && r.totalLines === 80)), true)

    const blockedByPartialDebt = await runBridge({
      event: 'PreToolUse',
      harness: 'agy',
      agentConfigDir: claudeDir,
      payload: {
        conversationId: 'agy-edu-sess',
        toolCall: { name: 'edit_file', args: { Path: '/work/chapters/unlocked.qmd', Target: 'x', Replacement: 'y' } },
      },
      env: bridgeEnv,
    })
    assert.equal(blockedByPartialDebt.decision, 'deny')
    assert.match(blockedByPartialDebt.reason, /class-story-skill/)
    assert.match(blockedByPartialDebt.reason, /Remaining lines: 11-80/)

    // Reading the whole skill clears the debt so edit_file succeeds!
    await runBridge({
      event: 'PreToolUse',
      harness: 'agy',
      agentConfigDir: claudeDir,
      payload: {
        conversationId: 'agy-edu-sess',
        toolCall: { name: 'read_file', args: { Path: mountedSkillFile } },
      },
      env: bridgeEnv,
    })
    const allowedAfterWholeRead = await runBridge({
      event: 'PreToolUse',
      harness: 'agy',
      agentConfigDir: claudeDir,
      payload: {
        conversationId: 'agy-edu-sess',
        toolCall: { name: 'edit_file', args: { Path: '/work/chapters/unlocked.qmd', Target: 'x', Replacement: 'y' } },
      },
      env: bridgeEnv,
    })
    assert.deepEqual(allowedAfterWholeRead, { decision: 'allow' })

    // 6. PostToolUse tex-lint-hook context surfaces directly on Muse and via PostInvocation injectSteps on Agy!
    const museTexPost = await runBridge({
      event: 'PostToolUse',
      harness: 'muse',
      agentConfigDir: claudeDir,
      payload: {
        session_id: 'muse-tex-1',
        tool_name: 'Write',
        tool_input: { file_path: '/work/hw1.tex', content: '$$x$$' },
      },
      env: bridgeEnv,
    })
    assert.match(museTexPost?.hookSpecificOutput?.additionalContext || '', /tex-lint/)

    const agyTexPost = await runBridge({
      event: 'PostToolUse',
      harness: 'agy',
      agentConfigDir: claudeDir,
      payload: {
        conversationId: 'agy-tex-1',
        toolCall: { name: 'write_file', args: { Path: '/work/hw1.tex', Content: '$$x$$' } },
      },
      env: bridgeEnv,
    })
    assert.deepEqual(agyTexPost, {}, 'Agy PostToolUse returns {} while queueing notice for PostInvocation')

    const agyPostInvoke = await runBridge({
      event: 'PostInvocation',
      harness: 'agy',
      agentConfigDir: claudeDir,
      payload: { conversationId: 'agy-tex-1' },
      env: bridgeEnv,
    })
    assert.equal(Array.isArray(agyPostInvoke.injectSteps), true)
    assert.match(agyPostInvoke.injectSteps[0]?.systemMessage?.systemMessage || '', /tex-lint/)
  } finally {
    eduServer.close()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
