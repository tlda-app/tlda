import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  extractEditedTargets,
  extractPatchTargets,
  skillCandidatePaths,
} from '../bin/education-hook.mjs'
import { isMcpEducationGatedTool, normalizeMcpToolName } from '../mcp-server/lib/education-gate.mjs'
import { kickoffPrompt as codexKickoffPrompt } from '../agent-launch/harness/codex.mjs'
import { kickoffPrompt as agyKickoffPrompt, standbyKickoffPrompt } from '../agent-launch/harness/agy.mjs'
import { skillKeyFromSkillMdPath } from '../shared/skill-paths.mjs'
import {
  partialSkillReadSummaries,
  recordPartialSkillReads,
  skillReadRanges,
} from '../shared/partial-skill-reads.mjs'

test('extractEditedTargets covers Claude, Codex apply_patch headers + unified diffs, and Agy/Muse tools', () => {
  // Claude Edit / Write
  assert.deepEqual(
    extractEditedTargets({ tool_name: 'Edit', tool_input: { file_path: '/repo/decks/lec1.qmd' } }),
    [{ tool: 'Edit', filePath: '/repo/decks/lec1.qmd' }],
  )
  assert.deepEqual(
    extractEditedTargets({ tool_name: 'Write', tool_input: { path: 'chapters/ch1.qmd' }, cwd: '/repo' }),
    [{ tool: 'Write', filePath: '/repo/chapters/ch1.qmd' }],
  )

  // Codex apply_patch: *** Update File / *** Add File / *** Move to
  const codexPatch = [
    '*** Begin Patch',
    '*** Update File: decks/lec1.qmd',
    '@@ -1 +1 @@',
    '-old',
    '+new',
    '*** Add File: homework/hw1.qmd',
    '+new homework',
    '*** End Patch',
  ].join('\n')
  assert.deepEqual(
    extractEditedTargets({ tool_name: 'apply_patch', tool_input: { command: codexPatch }, cwd: '/course' }),
    [
      { tool: 'Edit', filePath: '/course/decks/lec1.qmd' },
      { tool: 'Write', filePath: '/course/homework/hw1.qmd' },
    ],
  )
  // Freeform string apply_patch input + unified diff +++ b/... headers
  const unifiedDiff = [
    '--- /dev/null',
    '+++ b/decks/unified.qmd',
    '@@ -0,0 +1,2 @@',
    '+# Slide',
    '--- a/removed.qmd',
    '+++ /dev/null',
  ].join('\n')
  assert.deepEqual(
    extractPatchTargets(unifiedDiff, '/course'),
    [{ tool: 'Edit', filePath: '/course/decks/unified.qmd' }],
  )
  assert.deepEqual(
    extractEditedTargets({ tool_name: 'apply_patch', tool_input: unifiedDiff, cwd: '/course' }),
    [{ tool: 'Edit', filePath: '/course/decks/unified.qmd' }],
  )

  // Antigravity & Muse tools (`Path`, `TargetFile`, `file_path`, `toolCall.args.Path`)
  assert.deepEqual(
    extractEditedTargets({ toolCall: { name: 'edit_file', args: { Path: '/course/lec2.qmd' } } }),
    [{ tool: 'Edit', filePath: '/course/lec2.qmd' }],
  )
  assert.deepEqual(
    extractEditedTargets({ tool_name: 'replace_file_content', tool_input: { TargetFile: 'lec3.qmd' }, cwd: '/course' }),
    [{ tool: 'Edit', filePath: '/course/lec3.qmd' }],
  )
  assert.deepEqual(
    extractEditedTargets({ tool_name: 'write_file', tool_input: { Path: '/course/lec4.qmd' } }),
    [{ tool: 'Write', filePath: '/course/lec4.qmd' }],
  )
  assert.deepEqual(
    extractEditedTargets({ tool_name: 'edit_file', tool_input: { path: '/course/lec5.qmd' } }),
    [{ tool: 'Edit', filePath: '/course/lec5.qmd' }],
  )
})

test('TLDA_AGENT_CONFIG_DIR/skills resolves first in skillCandidatePaths and credits skillReadRanges across harnesses', t => {
  const root = mkdtempSync(join(tmpdir(), 'edu-skill-cfg-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const agentCfg = join(root, 'custom-lane-config')
  const skillFile = join(agentCfg, 'skills', 'class-writer', 'SKILL.md')
  mkdirSync(join(skillFile, '..'), { recursive: true })
  writeFileSync(skillFile, '---\nname: class-writer\ndescription: Class writing rules\n---\nLine 5\nLine 6\n')

  const prev = process.env.TLDA_AGENT_CONFIG_DIR
  process.env.TLDA_AGENT_CONFIG_DIR = agentCfg
  t.after(() => {
    if (prev === undefined) delete process.env.TLDA_AGENT_CONFIG_DIR
    else process.env.TLDA_AGENT_CONFIG_DIR = prev
  })

  const candidates = skillCandidatePaths('class-writer', process.env, join(root, 'empty-home'))
  assert.equal(candidates[0], skillFile)
  assert.equal(skillKeyFromSkillMdPath(skillFile), 'skill:class-writer')

  // Antigravity read_file with Path + StartLine/EndLine
  const agyPartial = skillReadRanges('read_file', { Path: skillFile, StartLine: 1, EndLine: 3 })
  assert.equal(agyPartial.length, 1)
  assert.deepEqual([agyPartial[0].start, agyPartial[0].end, agyPartial[0].totalLines], [1, 3, 6])

  const agyFull = skillReadRanges('read_file', { toolCall: { args: { Path: skillFile } } })
  assert.deepEqual([agyFull[0].start, agyFull[0].end, agyFull[0].totalLines], [1, 6, 6])

  // Codex exec_command (`cmd`) & shell (`["bash", "-lc", ...]`) & Agy `run_command` (`CommandLine`)
  for (const [tool, input] of [
    ['exec_command', { cmd: `cat '${skillFile}'` }],
    ['shell', { command: ['bash', '-lc', `cat '${skillFile}'`] }],
    ['shell_command', { command: `zsh -lc "cat '${skillFile}'"` }],
    ['run_command', { CommandLine: `cat '${skillFile}'` }],
  ]) {
    const ranges = skillReadRanges(tool, input)
    assert.equal(ranges.length, 1, `${tool} should record skill read`)
    assert.equal(ranges[0].skillKey, 'skill:class-writer')
    assert.deepEqual([ranges[0].start, ranges[0].end], [1, 6])
  }
})

test('education-hook gates native spawns and class edits until their respective skills are read', async t => {
  const root = mkdtempSync(join(tmpdir(), 'edu-hook-parity-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const emptyHome = join(root, 'home')
  mkdirSync(emptyHome, { recursive: true })
  const agentCfg = join(root, 'lane-class-codex')
  const skillFile = join(agentCfg, 'skills', 'class-writer', 'SKILL.md')
  mkdirSync(join(skillFile, '..'), { recursive: true })
  writeFileSync(join(agentCfg, '.guidance-manifest.json'), JSON.stringify({ surface: 'class' }))
  writeFileSync(skillFile, [
    '---',
    'name: class-writer',
    'description: Class writing rules',
    '---',
    'Rule 1: keep equations faithful.',
    'Rule 2: read source to the end.',
    '',
  ].join('\n'))

  // Stateful mock education server mirroring unified-server.mjs's Edit/Read/Bash contract.
  const fullReadsByAgent = new Map()
  const partialState = new Map()
  const requests = []

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost')
    const agentId = decodeURIComponent(u.pathname.split('/').pop())
    const q = Object.fromEntries(u.searchParams)
    requests.push({ agentId, ...q })
    const reads = fullReadsByAgent.get(agentId) || new Set()
    fullReadsByAgent.set(agentId, reads)

    if (q.skill_reads) {
      const ranges = JSON.parse(q.skill_reads)
      recordPartialSkillReads(partialState, agentId, q.command || q.tool, (_id, skillKey) => {
        reads.add(skillKey)
      }, { ranges })
    }
    if ((q.tool === 'Read' || q.tool === 'read_file') && q.file) {
      const m = q.file.match(/[/\\]skills[/\\]([^/\\]+)[/\\]SKILL\.md$/)
      if (m) reads.add(`skill:${m[1]}`)
    }
    if (q.tool === 'Skill' && q.skill) {
      reads.add(`skill:${q.skill}`)
    }

    res.setHeader('content-type', 'application/json')
    if (q.tool === 'tlda/delegate' && !reads.has('skill:staffing')) {
      return res.end(JSON.stringify({ skills: ['staffing'] }))
    }
    if (
      (q.tool === 'Edit' || q.tool === 'Write')
      && q.surface === 'class'
      && /\.qmd$/.test(q.file || '')
      && !reads.has('skill:class-writer')
    ) {
      const partial = partialSkillReadSummaries(partialState, agentId)
      res.end(JSON.stringify({ skill: 'class-writer', skills: ['class-writer'], partial }))
      return
    }
    res.end('{}')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const base = `http://127.0.0.1:${server.address().port}`
  writeFileSync(join(root, 'daemon.yaml'), `environments:\n  default: parity\n  values:\n    parity:\n      database: ${base}\n      store: ${base}\n      licenseKey: ""\n`)

  const runHook = ({ agentId, harness, payload, nativeSpawn = false }) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(import.meta.dirname, '../bin/education-hook.mjs'), ...(nativeSpawn ? ['--native-spawn'] : [])], {
      cwd: root,
      env: {
        ...process.env,
        HOME: emptyHome,
        FLEET_ID: agentId,
        FLEET_DAEMON_KEY: 'mini:parity',
        FLEET_HARNESS: harness,
        TLDA_ENV: 'parity',
        TLDA_FLEET_API: base,
        TLDA_CONFIG_DIR: root,
        TLDA_AGENT_CONFIG_DIR: agentCfg,
        CLAUDE_CONFIG_DIR: '',
        CODEX_HOME: '',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = '', stderr = ''
    child.stdout.on('data', c => { stdout += c })
    child.stderr.on('data', c => { stderr += c })
    child.on('error', reject)
    child.on('exit', code => resolve({ code, stdout, stderr }))
    child.stdin.end(JSON.stringify(payload))
  })

  const staffing = join(agentCfg, 'skills', 'staffing', 'SKILL.md')
  mkdirSync(join(staffing, '..'), { recursive: true })
  writeFileSync(staffing, '---\nname: staffing\ndescription: Staffing rules\n---\nRead before delegating.')
  for (const [harness, payload, exempt] of [
    ['claude', { tool_name: 'Agent', tool_input: { subagent_type: 'critic' } }, { tool_name: 'Task', tool_input: { subagent_type: 'Explore' } }],
    ['codex', { tool_name: 'spawn_agent', tool_input: { agent_type: 'worker' } }, { tool_name: 'spawn_agent', tool_input: { agent_type: 'explorer' } }],
    ['agy', { toolCall: { name: 'invoke_subagent', args: { TypeName: 'research', Role: 'critic' } } }, { toolCall: { name: 'send_message', args: {} } }],
  ]) {
    const agentId = `fleet:spawn-${harness}`
    const gate = async payload => JSON.parse((await runHook({ agentId, harness, payload, nativeSpawn: true })).stdout)
    const blocked = await gate(payload)
    assert.equal(blocked.decision || blocked.hookSpecificOutput.permissionDecision, 'deny')
    assert.ok((blocked.reason || blocked.hookSpecificOutput.permissionDecisionReason).includes(staffing))
    const requestCount = requests.length
    assert.deepEqual(await gate(exempt), harness === 'agy' ? { decision: 'allow' } : {})
    assert.equal(requests.length, requestCount)
    await runHook({ agentId, harness, payload: { tool_name: 'Read', tool_input: { file_path: staffing } } })
    assert.deepEqual(await gate(payload), harness === 'agy' ? { decision: 'allow' } : {})
  }

  // 1. Negative control (Codex apply_patch on unread *.qmd -> BLOCKED, resolves TLDA_AGENT_CONFIG_DIR/skills)
  const codexBlocked = await runHook({
    agentId: 'fleet:codex-writer',
    harness: 'codex',
    payload: {
      tool_name: 'apply_patch',
      tool_input: { command: '*** Begin Patch\n*** Update File: decks/lec1.qmd\n@@ -1 +1 @@\n-a\n+b\n*** End Patch' },
      cwd: root,
    },
  })
  assert.equal(codexBlocked.code, 0, codexBlocked.stderr)
  const codexDecision = JSON.parse(codexBlocked.stdout)
  assert.equal(codexDecision.decision, 'block')
  assert.match(codexDecision.reason, /`class-writer` - Class writing rules/)
  assert.ok(codexDecision.reason.includes(skillFile), `expected ${skillFile} in block reason`)
  assert.match(codexDecision.reason, /using your native file-reading tools/)
  assert.doesNotMatch(codexDecision.reason, /Claude's Skill tool|skill\("/)

  // Counterfactual: editing a non-gated file (`notes.txt`) via apply_patch is NOT blocked
  const nonQmdAllowed = await runHook({
    agentId: 'fleet:codex-writer',
    harness: 'codex',
    payload: {
      tool_name: 'apply_patch',
      tool_input: { command: '*** Begin Patch\n*** Update File: notes.txt\n@@ -1 +1 @@\n-a\n+b\n*** End Patch' },
      cwd: root,
    },
  })
  assert.equal(nonQmdAllowed.stdout, '')

  // 2. Partial read via Codex `exec_command` (`head -n 2`) does NOT lift gate, and surfaces remaining lines
  const codexHead = await runHook({
    agentId: 'fleet:codex-writer',
    harness: 'codex',
    payload: { tool_name: 'exec_command', tool_input: { cmd: `head -n 2 '${skillFile}'` }, cwd: root },
  })
  assert.equal(codexHead.stdout, '', 'shell tracking never blocks')
  const stillBlocked = JSON.parse((await runHook({
    agentId: 'fleet:codex-writer',
    harness: 'codex',
    payload: { tool_name: 'apply_patch', tool_input: { command: '--- a/lec1.qmd\n+++ b/lec1.qmd\n@@ -1 +1 @@\n-a\n+b' }, cwd: root },
  })).stdout)
  assert.equal(stillBlocked.decision, 'block')
  assert.match(stillBlocked.reason, /You read lines 1-2, but you need the whole thing\. Remaining lines: 3-6\./)

  // 3. Full read via Codex `exec_command` (`cat`) lifts the gate!
  await runHook({
    agentId: 'fleet:codex-writer',
    harness: 'codex',
    payload: { tool_name: 'exec_command', tool_input: { cmd: `cat '${skillFile}'` }, cwd: root },
  })
  const codexUnblocked = await runHook({
    agentId: 'fleet:codex-writer',
    harness: 'codex',
    payload: { tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch\n*** Add File: hw1.qmd\n+# HW 1\n*** End Patch' }, cwd: root },
  })
  assert.equal(codexUnblocked.stdout, '', 'apply_patch succeeds after reading SKILL.md')

  // 4. Antigravity `edit_file` blocked before read, partial `read_file` keeps block, remaining `read_file` lifts gate!
  const agyBlocked = JSON.parse((await runHook({
    agentId: 'fleet:agy-writer',
    harness: 'agy',
    payload: { toolCall: { name: 'edit_file', args: { Path: join(root, 'chapter.qmd') } }, cwd: root },
  })).stdout)
  assert.equal(agyBlocked.decision, 'block')
  assert.ok(agyBlocked.reason.includes(skillFile))

  // Partial Agy read_file (lines 1-3 of 6)
  const agyPartialRead = await runHook({
    agentId: 'fleet:agy-writer',
    harness: 'agy',
    payload: { tool_name: 'read_file', tool_input: { Path: skillFile, StartLine: 1, EndLine: 3 }, cwd: root },
  })
  assert.equal(agyPartialRead.stdout, '')
  const agyStillBlocked = JSON.parse((await runHook({
    agentId: 'fleet:agy-writer',
    harness: 'agy',
    payload: { tool_name: 'edit_file', tool_input: { Path: join(root, 'chapter.qmd') }, cwd: root },
  })).stdout)
  assert.equal(agyStillBlocked.decision, 'block')
  assert.match(agyStillBlocked.reason, /You read lines 1-3, but you need the whole thing\. Remaining lines: 4-6\./)

  // Remaining Agy read_file (lines 4-6) completes the file and lifts the gate
  await runHook({
    agentId: 'fleet:agy-writer',
    harness: 'agy',
    payload: { tool_name: 'read_file', tool_input: { Path: skillFile, StartLine: 4, EndLine: 6 }, cwd: root },
  })
  const agyUnblocked = await runHook({
    agentId: 'fleet:agy-writer',
    harness: 'agy',
    payload: { tool_name: 'edit_file', tool_input: { Path: join(root, 'chapter.qmd') }, cwd: root },
  })
  assert.equal(agyUnblocked.stdout, '', 'Agy edit_file succeeds once SKILL.md is read')
})

test('education-hook never double-gates GATED_MCP_TOOLS on codex/agy/muse, while still gating them on claude', async t => {
  assert.equal(normalizeMcpToolName('mcp__tlda__chat'), 'tlda/chat')
  assert.equal(normalizeMcpToolName('mcp_tlda_delegate'), 'tlda/delegate')
  assert.equal(isMcpEducationGatedTool('mcp__tlda__report'), true)
  assert.equal(isMcpEducationGatedTool('mcp__tlda__dismiss'), true)
  assert.equal(isMcpEducationGatedTool('call_mcp_tool', { ServerName: 'tlda', ToolName: 'chat' }), true)
  assert.equal(isMcpEducationGatedTool('mcp__tlda__spawn'), false)

  const root = mkdtempSync(join(tmpdir(), 'edu-no-double-gate-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const agentCfg = join(root, 'cfg')
  const skillFile = join(agentCfg, 'skills', 'talking-to-people', 'SKILL.md')
  mkdirSync(join(skillFile, '..'), { recursive: true })
  writeFileSync(skillFile, '---\nname: talking-to-people\n---\nRead me.\n')

  const seenTools = []
  const server = http.createServer((req, res) => {
    const q = Object.fromEntries(new URL(req.url, 'http://localhost').searchParams)
    seenTools.push(q.tool)
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ skill: 'talking-to-people', skills: ['talking-to-people'] }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const base = `http://127.0.0.1:${server.address().port}`
  writeFileSync(join(root, 'daemon.yaml'), `environments:\n  default: dg\n  values:\n    dg:\n      database: ${base}\n      store: ${base}\n      licenseKey: ""\n`)

  const invoke = (harness, payload) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(import.meta.dirname, '../bin/education-hook.mjs')], {
      cwd: root,
      env: {
        ...process.env,
        FLEET_ID: 'fleet:dg-probe',
        FLEET_DAEMON_KEY: 'mini:dg',
        FLEET_HARNESS: harness,
        TLDA_ENV: 'dg',
        TLDA_FLEET_API: base,
        TLDA_CONFIG_DIR: root,
        TLDA_AGENT_CONFIG_DIR: agentCfg,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    child.stdout.on('data', c => { stdout += c })
    child.on('error', reject)
    child.on('exit', code => resolve({ code, stdout }))
    child.stdin.end(JSON.stringify(payload))
  })

  for (const harness of ['codex', 'agy', 'muse']) {
    for (const payload of [
      { tool_name: 'mcp__tlda__chat', tool_input: { to: 'fleet:skip', message: 'hi' } },
      { tool_name: 'mcp__tlda__report', tool_input: {} },
      { tool_name: 'mcp__tlda__delegate', tool_input: { task: 'work' } },
      { tool_name: 'mcp__tlda__dismiss', tool_input: { reason: 'n/a' } },
      { tool_name: 'call_mcp_tool', tool_input: { ServerName: 'tlda', ToolName: 'chat', Arguments: { to: 'skip' } } },
    ]) {
      const res = await invoke(harness, payload)
      assert.equal(res.stdout, '', `${harness} ${payload.tool_name} must defer to MCP education-gate`)
    }
  }
  assert.equal(seenTools.length, 0, 'MCP-gated harnesses must make zero hook HTTP requests on GATED_MCP_TOOLS')

  // Non-GATED_MCP_TOOLS (`mcp__tlda__spawn`) ARE still checked by the hook on codex!
  const codexSpawn = await invoke('codex', { tool_name: 'mcp__tlda__spawn', tool_input: {} })
  assert.equal(JSON.parse(codexSpawn.stdout).decision, 'block')
  assert.deepEqual(seenTools, ['mcp__tlda__spawn'])

  // Counterfactual: Claude (where MCP educationGate is false) DOES gate mcp__tlda__chat in education-hook.mjs!
  const claudeChat = await invoke('claude', { tool_name: 'mcp__tlda__chat', tool_input: { to: 'fleet:skip', message: 'hi' } })
  assert.equal(JSON.parse(claudeChat.stdout).decision, 'block')
  assert.deepEqual(seenTools, ['mcp__tlda__spawn', 'mcp__tlda__chat'])
})

test('codex and agy kickoff prompts instruct reading SKILL.md natively rather than nonexistent skill("<name>") and drop vestigial non-Claude contract wording', () => {
  for (const prompt of [
    codexKickoffPrompt('worker-1'),
    agyKickoffPrompt('worker-1'),
    standbyKickoffPrompt('worker-1'),
  ]) {
    assert.doesNotMatch(prompt, /\bskill\(["']/)
    assert.doesNotMatch(prompt, /non-claude/i)
    assert.doesNotMatch(prompt, /Non-Claude guidance contract/)
    assert.match(prompt, /read each required SKILL\.md path named in the block in full with your native file-reading tool/i)
    assert.match(prompt, /dismiss/)
  }
})
