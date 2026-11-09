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
