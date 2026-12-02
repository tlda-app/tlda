import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

// The gate runs on every edit (dot-claude surface-manifest, matcher
// Edit|MultiEdit|Write), so what it imports is paid per edit. Loading the
// config to find the server, and the read-tracking helpers, each pulled in the
// yaml parser: an edit cost ~830 ms of CPU on the Mini (2026-12-02). Given the
// server's address in TLDA_FLEET_API, an edit loads neither, and still blocks
// on an owed skill.
test('an edit asks the server named by TLDA_FLEET_API, blocks on an owed skill, and loads no yaml', async t => {
  const root = mkdtempSync(join(tmpdir(), 'education-hook-edit-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const skillDir = join(root, 'skills', 'course-figures')
  mkdirSync(skillDir, { recursive: true })
  writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: course-figures\ndescription: How course figures are made\n---\nBody.\n')
  const requests = []
  const server = http.createServer((req, res) => {
    requests.push(Object.fromEntries(new URL(req.url, 'http://localhost').searchParams))
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ skills: ['course-figures'] }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  // Records every module the hook loads.
  const loaded = join(root, 'loaded.txt')
  const recorder = join(root, 'record-loads.mjs')
  writeFileSync(recorder, `import { registerHooks } from 'node:module'
import { appendFileSync } from 'node:fs'
registerHooks({ load(url, context, next) { appendFileSync(${JSON.stringify(loaded)}, url + '\\n'); return next(url, context) } })
`)
  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', recorder, join(import.meta.dirname, '../bin/education-hook.mjs')], {
      cwd: root,
      env: {
        ...process.env, FLEET_ID: 'fleet:hook-probe', FLEET_DAEMON_KEY: 'mini:no-such-env', FLEET_HARNESS: 'claude',
        TLDA_FLEET_API: `http://127.0.0.1:${server.address().port}/`, TLDA_AGENT_CONFIG_DIR: root, NODE_OPTIONS: '',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = '', stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('exit', code => resolve({ code, stdout, stderr }))
    child.stdin.end(JSON.stringify({ tool_name: 'Edit', cwd: root, tool_input: { file_path: join(root, 'chapter.qmd'), old_string: 'a', new_string: 'b' } }))
  })
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(requests.map(r => [r.tool, r.file]), [['Edit', join(root, 'chapter.qmd')]])
  const verdict = JSON.parse(result.stdout)
  assert.equal(verdict.decision, 'block')
  assert.match(verdict.reason, /course-figures/)
  const modules = readFileSync(loaded, 'utf8').split('\n').filter(Boolean)
  assert.ok(modules.some(url => url.endsWith('/bin/education-hook.mjs')), 'the recorder saw the hook load')
  assert.deepEqual(modules.filter(url => /\/node_modules\/yaml\/|\/shared\/config\.mjs$|\/shared\/partial-skill-reads\.mjs$/.test(url)), [])
})
