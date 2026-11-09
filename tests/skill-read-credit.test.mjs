import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join, relative } from 'node:path'
import test from 'node:test'
import http from 'node:http'
import { createServer } from 'node:net'
import { spawn } from 'node:child_process'
import { skillKeyFromSkillMdPath } from '../shared/skill-paths.mjs'
import { parsePartialSkillReadCommand, recordPartialSkillReads, skillReadRanges } from '../shared/partial-skill-reads.mjs'
import { activityEventMessage } from '../agent-runtime/activity-send.mjs'
import { FleetStore } from '../server/lib/fleet-store.mjs'

function attachment(t, text = '---\nname: writer\n---\nRead the complete source.\nPreserve the requested scope.\n') {
  const root = mkdtempSync(join(tmpdir(), 'tlda-skill-read-'))
  const previous = process.env.TLDA_INBOX_REFS_DIR
  process.env.TLDA_INBOX_REFS_DIR = root
  const file = join(root, 'fleet-probe', '2026-11-09', 'event-123', 'SKILL.md')
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, text)
  t.after(() => {
    if (previous === undefined) delete process.env.TLDA_INBOX_REFS_DIR
    else process.env.TLDA_INBOX_REFS_DIR = previous
    rmSync(root, { recursive: true, force: true })
  })
  return file
}

test('attachment identity comes from YAML name, never the event directory', t => {
  const file = attachment(t, '---\nname: "storyboarding"\ndescription: A deck skill.\n---\nComplete instructions.\n')
  assert.equal(skillKeyFromSkillMdPath(file), 'skill:storyboarding')
  writeFileSync(file, '---\ndescription: No skill name.\n---\nBody.\n')
  assert.equal(skillKeyFromSkillMdPath(file), null)
  writeFileSync(file, '---\nname: [writer]\n---\nBody.\n')
  assert.equal(skillKeyFromSkillMdPath(file), null)
})

test('a random file named SKILL.md outside the attachment tree is not credited', t => {
  const file = attachment(t)
  const outside = join(file, '..', '..', 'SKILL.md')
  writeFileSync(outside, '---\nname: writer\n---\nBody.\n')
  assert.equal(skillKeyFromSkillMdPath(outside), null)
})

test('generated harness skill paths are recognized like native Read paths', () => {
  assert.equal(skillKeyFromSkillMdPath(join(homedir(), '.tlda/configs/app/codex/skills/builder/SKILL.md')), 'skill:builder')
  assert.equal(skillKeyFromSkillMdPath(join(homedir(), '.claude/skills/writer/SKILL.md')), 'skill:writer')
})

test('cat of an attachment completes its skill read; a partial read does not', t => {
  const file = attachment(t)
  const state = new Map()
  assert.deepEqual(recordPartialSkillReads(state, 'probe', `head -n 2 '${file}'`), [])
  const completed = recordPartialSkillReads(state, 'probe', `cat -- '${file}'`)
  assert.equal(completed.length, 1)
  assert.equal(completed[0].skillKey, 'skill:writer')
  assert.deepEqual(parsePartialSkillReadCommand(`cat '${file}'`)[0], {
    filePath: file, skillKey: 'skill:writer', start: 1, end: 5, totalLines: 5,
  })
})

test('cat parses multiple files, command boundaries and relative paths', t => {
  const file = attachment(t)
  const command = `echo ready\n/bin/cat -n 'SKILL.md'; cat '${file}'`
  const ranges = parsePartialSkillReadCommand(command, { cwd: join(file, '..') })
  assert.equal(ranges.length, 2)
  assert.ok(ranges.every(r => r.filePath === file && r.start === 1 && r.end === 5))
})

test('mentioning cat, help, redirected output and truncated pipelines do not claim a full read', t => {
  const file = attachment(t)
  for (const command of [
    `echo cat '${file}'`, `cat --help '${file}'`, `cat --version '${file}'`,
    `cat '${file}' > /dev/null`, `cat '${file}' 1>/dev/null`, `cat '${file}' | head -n 2`,
    `cat '$HOME/${relative(homedir(), file)}'`,
  ]) assert.deepEqual(parsePartialSkillReadCommand(command), [], command)
})

test('native Read and read_file resolve attachments and retain partial ranges', t => {
  const file = attachment(t)
  assert.equal(skillReadRanges('Read', { file_path: file })[0].skillKey, 'skill:writer')
  assert.equal(skillReadRanges('mcp__tlda__read_file', { path: file })[0].end, 5)
  const [partial] = skillReadRanges('Read', { file_path: file, offset: 2, limit: 1 })
  assert.deepEqual([partial.start, partial.end, partial.totalLines], [2, 2, 5])
})

test('daemon carries resolved ranges so the server does not need the agent filesystem', t => {
  const file = attachment(t)
  const evt = activityEventMessage('probe', { tool: 'Bash', input: { command: `cat '${file}'` } })
  assert.equal(evt.skill_reads[0].skillKey, 'skill:writer')
  rmSync(file)
  assert.deepEqual(parsePartialSkillReadCommand(evt.input.command), [])
  const state = new Map()
  const completed = recordPartialSkillReads(state, 'probe', evt.input.command, null, { ranges: evt.skill_reads })
  assert.equal(completed[0].skillKey, 'skill:writer')
  assert.equal(activityEventMessage('probe', { tool: 'Bash', input: evt.input, historical: true }).skill_reads, undefined)
})

test('server lifts the same edit gate after an attachment Read or complete cat, but not a partial cat pipeline', async t => {
  const file = attachment(t)
  const dir = join(file, '..')
  const db = join(dir, 'fleet.db')
  const store = new FleetStore(db, { taskDoc: false })
  for (const id of ['probe-cat', 'probe-read', 'probe-partial']) {
    await store.upsertAgent({ id, friendly_name: id, labels: [], registered_at: new Date().toISOString() })
  }
  store.close()
  const rules = join(dir, 'qualifications.json')
  writeFileSync(rules, JSON.stringify({ rules: [{ edit: '*.qmd', requires: ['writer'] }] }))
  const socket = createServer()
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve))
  const port = socket.address().port
  await new Promise(resolve => socket.close(resolve))
  const child = spawn(process.execPath, ['server/unified-server.mjs', '--i-am-tlda-cli'], {
    cwd: join(import.meta.dirname, '..'),
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), PROJECTS_DIR: join(dir, 'projects'),
      TLDA_FLEET_DB: db, TLDA_QUALIFICATIONS_FILE: rules, TLDA_DEV_SERVER: '1', TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  t.after(async () => {
    if (child.exitCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve))
      child.kill('SIGTERM')
      await exited
    }
  })
  const deadline = Date.now() + 90_000
  while (!output.includes('Unified server running')) {
    if (child.exitCode !== null || Date.now() >= deadline) throw new Error(`Server failed to start: ${output}`)
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  const get = (route, params = {}, expectedStatus = 200) => new Promise((resolve, reject) => {
    http.get({ hostname: '127.0.0.1', port, path: route + '?' + new URLSearchParams(params) }, res => {
      let body = ''
      res.on('data', chunk => { body += chunk })
      res.on('end', () => { try { assert.equal(res.statusCode, expectedStatus); resolve(JSON.parse(body)) } catch (e) { reject(e) } })
    }).on('error', reject)
  })
  assert.match((await get('/api/education/check/probe-cat', { skill_reads: 'invalid' }, 400)).error, /JSON array/)
  for (const [agent, tool, input] of [
    ['probe-cat', 'Bash', { command: `cat '${file}'` }],
    ['probe-read', 'Read', { file_path: file }],
    ['probe-partial', 'Bash', { command: `cat '${file}' | head -n 2` }],
  ]) {
    const route = `/api/education/check/${agent}`
    assert.deepEqual((await get(route, { tool: 'Edit', file: '/disposable/chapter.qmd' })).skills, ['writer'])
    const ranges = skillReadRanges(tool, input)
    await get(route, { tool, file, command: input.command || '', skill_reads: JSON.stringify(ranges) })
    const gate = await get(route, { tool: 'Edit', file: '/disposable/chapter.qmd' })
    if (agent === 'probe-partial') assert.deepEqual(gate.skills, ['writer'])
    else {
      assert.deepEqual(gate, {})
      assert.ok((await get(`/api/education/skills/${agent}`)).read.includes('writer'))
    }
  }
})
