import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

// Claude's PreToolUse hook: a blocked chat to Skip offers no dismiss, and the
// hook passes the caller's surface on the check.
test('(d) the hook gives no dismiss for a chat to Skip, and sends the surface', async t => {
  const root = mkdtempSync(join(tmpdir(), 'education-hook-chat-skip-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  mkdirSync(join(home, 'work', 'dot-claude', 'skills', 'talking-to-people'), { recursive: true })
  writeFileSync(join(home, 'work', 'dot-claude', 'skills', 'talking-to-people', 'SKILL.md'), '---\nname: talking-to-people\ndescription: how to talk to people\n---\n')
  const configDir = join(home, '.tlda', 'configs', 'class', 'claude')
  mkdirSync(configDir, { recursive: true })
  const requests = []
  const server = http.createServer((req, res) => {
    requests.push(Object.fromEntries(new URL(req.url, 'http://localhost').searchParams))
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ skill: 'talking-to-people', skills: ['talking-to-people'] }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const base = `http://127.0.0.1:${server.address().port}`
  writeFileSync(join(root, 'daemon.yaml'), `environments:\n  default: hooktest\n  values:\n    hooktest:\n      database: ${base}\n      store: ${base}\n      licenseKey: ""\n`)
  const run = to => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(import.meta.dirname, '../bin/education-hook.mjs')], {
      cwd: root,
      env: { ...process.env, HOME: home, FLEET_ID: 'fleet:hook-probe', FLEET_DAEMON_KEY: 'mini:hooktest', FLEET_HARNESS: 'claude',
        TLDA_ENV: 'hooktest', TLDA_CONFIG_DIR: root, CLAUDE_CONFIG_DIR: configDir,
        TLDA_AGENT_CONFIG_DIR: '', CODEX_HOME: '' },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = '', stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('exit', code => resolve({ code, stdout, stderr }))
    child.stdin.end(JSON.stringify({ tool_name: 'mcp__tlda__chat', tool_input: { to, message: 'hello' }, cwd: root }))
  })

  const toSkip = await run('fleet:skip')
  assert.equal(toSkip.code, 0, toSkip.stderr)
  const skipBlock = JSON.parse(toSkip.stdout)
  assert.equal(skipBlock.decision, 'block')
  assert.doesNotMatch(skipBlock.reason, /dismiss`? tool|`dismiss`/)
  assert.match(skipBlock.reason, /This message is to Skip, so it cannot be dismissed past/)
  assert.equal(requests[0].surface, 'class')
  assert.equal(requests[0].tool, 'mcp__tlda__chat')

  const toOther = await run('claude-cloud-pm')
  const otherBlock = JSON.parse(toOther.stdout)
  assert.equal(otherBlock.decision, 'block')
  assert.match(otherBlock.reason, /call the tlda `dismiss` tool with `skills: \["talking-to-people"\]`/)
})
