import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

test('Bash hook contacts the server only for tracked reads and never blocks the shell', async () => {
  const root = mkdtempSync(join(tmpdir(), 'education-hook-tracking-'))
  const refs = join(root, 'inbox-refs')
  const file = join(refs, 'fleet-probe', '2026-11-09', 'event-123', 'SKILL.md')
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, '---\nname: writer\n---\nRead all instructions.\n')
  const requests = []
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost')
    requests.push(Object.fromEntries(url.searchParams))
    // A stale pending notice must not turn a tracking-only shell call into a block.
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ skill: 'writer', skills: ['writer'] }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  writeFileSync(join(root, 'daemon.yaml'), `environments:\n  default: hooktest\n  values:\n    hooktest:\n      database: ${base}\n      store: ${base}\n      licenseKey: ""\n`)
  const run = command => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(import.meta.dirname, '../bin/education-hook.mjs')], {
      cwd: root,
      env: { ...process.env, FLEET_ID: 'fleet:hook-probe', FLEET_DAEMON_KEY: 'mini:hooktest',
        FLEET_HARNESS: 'claude', TLDA_ENV: 'hooktest', TLDA_CONFIG_DIR: root, TLDA_INBOX_REFS_DIR: refs },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = '', stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('exit', code => resolve({ code, stdout, stderr }))
    child.stdin.end(JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: root }))
  })
  try {
    for (const command of ['echo ready', `cat '${file}' | head -n 1`]) {
      const result = await run(command)
      assert.equal(result.code, 0, result.stderr)
      assert.equal(result.stdout, '')
      assert.equal(requests.length, 0, 'untracked shell commands must make no gate request')
    }
    const partial = await run(`head -n 2 '${file}'`)
    assert.equal(partial.code, 0, partial.stderr)
    assert.equal(partial.stdout, '', 'partial-read tracking must not block Bash')
    assert.equal(requests.length, 1)
    assert.equal(JSON.parse(requests[0].skill_reads)[0].end, 2)

    const complete = await run(`cat '${file}'`)
    assert.equal(complete.code, 0, complete.stderr)
    assert.equal(complete.stdout, '', 'complete-read tracking must not block Bash')
    assert.equal(requests.length, 2)
    assert.equal(requests[1].tool, 'Bash')
    assert.equal(requests[1].command, `cat '${file}'`)
    assert.deepEqual(JSON.parse(requests[1].skill_reads), [
      { filePath: file, start: 1, end: 4, skillKey: 'skill:writer', totalLines: 4 },
    ])
  } finally {
    await new Promise(resolve => server.close(resolve))
    rmSync(root, { recursive: true, force: true })
  }
})

test('Codex apply_patch flushes a completed SKILL.md shell read from the local rollout before blocking', async () => {
  const root = mkdtempSync(join(tmpdir(), 'education-hook-codex-race-'))
  const agentCfg = join(root, 'lane-cfg')
  const skillFile = join(agentCfg, 'skills', 'slide-design', 'SKILL.md')
  mkdirSync(join(skillFile, '..'), { recursive: true })
  writeFileSync(skillFile, '---\nname: slide-design\ndescription: Slide design rules\n---\nLine 5\nLine 6\n')

  const transcriptPath = join(root, 'rollout-codex.jsonl')
  writeFileSync(transcriptPath, [
    JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-04T12:00:00.000Z',
      payload: {
        type: 'function_call',
        name: 'exec_command',
        call_id: 'call_read_skill',
        arguments: JSON.stringify({ cmd: `cat '${skillFile}'`, workdir: root }),
      },
    }),
    JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-04T12:00:00.200Z',
      payload: {
        type: 'function_call_output',
        call_id: 'call_read_skill',
        output: 'Exit code: 0\nOutput:\n---\nname: slide-design\n',
      },
    }),
  ].join('\n') + '\n')

  let cleared = false
  const requests = []
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost')
    const params = Object.fromEntries(url.searchParams)
    requests.push(params)
    if (params.skill_reads) {
      const reads = JSON.parse(params.skill_reads)
      if (reads.some(r => r.skillKey === 'skill:slide-design' && r.start === 1 && r.end === r.totalLines)) {
        cleared = true
      }
    }
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(cleared ? { skills: [] } : { skill: 'slide-design', skills: ['slide-design'] }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  const patch = '*** Begin Patch\n*** Update File: decks/lec.qmd\n@@ -1 +1 @@\n-a\n+b\n*** End Patch\n'

  const runPatch = (extraInput = {}) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(import.meta.dirname, '../bin/education-hook.mjs')], {
      cwd: root,
      env: {
        ...process.env,
        FLEET_ID: 'fleet:codex-race-probe',
        FLEET_HARNESS: 'codex',
        TLDA_FLEET_API: base,
        TLDA_AGENT_CONFIG_DIR: agentCfg,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = '', stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('exit', code => resolve({ code, stdout, stderr }))
    child.stdin.end(JSON.stringify({
      tool_name: 'apply_patch',
      tool_input: { command: patch },
      cwd: root,
      ...extraInput,
    }))
  })

  try {
    // Control: without a transcript read, the gate still blocks.
    const blocked = await runPatch()
    assert.equal(blocked.code, 0, blocked.stderr)
    assert.equal(JSON.parse(blocked.stdout).decision, 'block')

    // With the completed rollout read present locally, the gate flushes it and unblocks.
    const allowed = await runPatch({ transcript_path: transcriptPath })
    assert.equal(allowed.code, 0, allowed.stderr)
    assert.equal(allowed.stdout, '', 'completed rollout SKILL.md read should clear the edit without blocking')
    assert.equal(cleared, true)
    assert.ok(requests.some(r => r.skill_reads && JSON.parse(r.skill_reads)[0].skillKey === 'skill:slide-design'))
  } finally {
    await new Promise(resolve => server.close(resolve))
    rmSync(root, { recursive: true, force: true })
  }
})

test('an edit counts a skill its subagent loaded with the Skill tool, from the subagent transcript beside the session', async () => {
  const root = mkdtempSync(join(tmpdir(), 'education-hook-subagent-'))
  const agentCfg = join(root, 'lane-cfg')
  for (const skill of ['revising-a-passage', 'writing-exposition']) {
    mkdirSync(join(agentCfg, 'skills', skill), { recursive: true })
    writeFileSync(join(agentCfg, 'skills', skill, 'SKILL.md'), `---\nname: ${skill}\ndescription: ${skill}\n---\nBody.\n`)
  }
  // A Claude session as it lies on disk: the session transcript, and each
  // native subagent's transcript in <session>/subagents/. The subagent loaded
  // both skills with the Skill tool; the session itself loaded neither.
  const session = 'c0ffee00-0000-4000-8000-000000000001'
  const sessionTranscript = join(root, 'projects', `${session}.jsonl`)
  const subagentTranscript = join(root, 'projects', session, 'subagents', 'agent-a9a70e9d666c9768d.jsonl')
  mkdirSync(join(subagentTranscript, '..'), { recursive: true })
  writeFileSync(sessionTranscript, JSON.stringify({ type: 'user', sessionId: session, message: { role: 'user', content: 'Revise the paper.' } }) + '\n')
  const sidechain = { isSidechain: true, agentId: 'a9a70e9d666c9768d', sessionId: session }
  writeFileSync(subagentTranscript, ['revising-a-passage', 'writing-exposition'].flatMap((skill, i) => [
    JSON.stringify({ ...sidechain, type: 'assistant', message: { role: 'assistant', content: [
      { type: 'tool_use', id: `toolu_skill_${i}`, name: 'Skill', input: { skill }, caller: { type: 'direct' } },
    ] } }),
    JSON.stringify({ ...sidechain, type: 'user', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: `toolu_skill_${i}`, content: `Launching skill: ${skill}` },
    ] } }),
  ]).join('\n') + '\n')

  const loaded = new Set()
  const requests = []
  const server = http.createServer((req, res) => {
    const params = Object.fromEntries(new URL(req.url, 'http://localhost').searchParams)
    requests.push(params)
    if (params.tool === 'Skill' && params.skill) loaded.add(params.skill)
    const owed = ['revising-a-passage', 'writing-exposition'].filter(skill => !loaded.has(skill))
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(owed.length ? { skill: owed[0], skills: owed } : {}))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  const edit = transcriptPath => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(import.meta.dirname, '../bin/education-hook.mjs')], {
      cwd: root,
      env: { ...process.env, FLEET_ID: 'fleet:writer-parent', FLEET_HARNESS: 'claude', TLDA_FLEET_API: base, TLDA_AGENT_CONFIG_DIR: agentCfg },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = '', stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('exit', code => resolve({ code, stdout, stderr }))
    child.stdin.end(JSON.stringify({
      tool_name: 'Edit',
      tool_input: { file_path: join(root, 'paper.tex'), old_string: 'a', new_string: 'b' },
      cwd: root,
      transcript_path: transcriptPath,
    }))
  })

  try {
    // Control: with no transcript at all the edit is still blocked.
    const blocked = await edit(undefined)
    assert.equal(blocked.code, 0, blocked.stderr)
    assert.equal(JSON.parse(blocked.stdout).decision, 'block')
    // The hook may name the session's transcript or the subagent's own; both
    // reach the subagent's Skill loads, which clear the edit.
    for (const transcriptPath of [sessionTranscript, subagentTranscript]) {
      loaded.clear()
      const allowed = await edit(transcriptPath)
      assert.equal(allowed.code, 0, allowed.stderr)
      assert.equal(allowed.stdout, '', `skills loaded by the subagent should clear the edit (transcript ${transcriptPath})`)
      assert.deepEqual([...loaded].sort(), ['revising-a-passage', 'writing-exposition'])
    }
    assert.ok(requests.every(r => !r.skill || r.tool === 'Skill'))
  } finally {
    await new Promise(resolve => server.close(resolve))
    rmSync(root, { recursive: true, force: true })
  }
})
