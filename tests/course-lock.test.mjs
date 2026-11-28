import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { decideCourseLock, fileWriteTargets, readCourseLockForEnv } from '../shared/course-lock.mjs'
import { createCourseLockMirror, removeCourseLockFiles } from '../agent-launch/course-lock-file.mjs'
import { writeModeFile } from '../agent-launch/agent-mode-file.mjs'

const HOOK = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'agent-mode-hook.mjs')

function world() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-course-lock-')))
  const home = path.join(dir, 'home')
  const course = path.join(dir, 'course')
  fs.mkdirSync(path.join(course, '_projects', 'homework-07'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'elsewhere'), { recursive: true })
  fs.symlinkSync(course, path.join(dir, 'course-alias'))
  fs.symlinkSync(path.join(dir, 'elsewhere'), path.join(course, 'escape'))
  return { dir, course, env: { HOME: home } }
}

function runHook(payload, env) {
  const out = execFileSync(process.execPath, [HOOK], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { PATH: process.env.PATH, ...env },
    timeout: 5000,
  })
  const parsed = JSON.parse(out.trim())
  return parsed.hookSpecificOutput?.permissionDecision === 'deny'
    ? { allow: false, reason: parsed.hookSpecificOutput.permissionDecisionReason }
    : { allow: true }
}

test('the mirror writes both identities of a course agent and the reader finds either one', async () => {
  const { course, env } = world()
  const outcome = await createCourseLockMirror({ env }).sync({ courseProject: 'qtm285-book', courseRoot: course, rows: [
    { fleetId: 'fleet:teacher', localAgentId: 'local-teacher', course: true },
    { fleetId: 'fleet:app', course: false },
  ] })
  assert.deepEqual([outcome.course, outcome.written, outcome.failed.length], [2, 2, 0])
  const fresh = readCourseLockForEnv({ env: { ...env, FLEET_LOCAL_ID: 'local-teacher' } })
  assert.equal(fresh.course, true, 'a freshly minted agent carrying only its local id is locked')
  assert.equal(fresh.courseRoot, course)
  assert.equal(readCourseLockForEnv({ env: { ...env, FLEET_ID: 'fleet:app' } }).fault, 'missing', 'an agent outside the course gets no file')
  removeCourseLockFiles({ fleetId: 'fleet:teacher', localAgentId: 'local-teacher', env })
  assert.equal(readCourseLockForEnv({ env: { ...env, FLEET_ID: 'fleet:teacher' } }).fault, 'missing')
})

test('the mirror rewrites nothing unchanged, removes an agent that left, and clears files it does not want on its first sync', async () => {
  const { course, env } = world()
  const dir = path.join(env.HOME, '.config', 'tlda', 'course-lock')
  fs.mkdirSync(dir, { recursive: true })
  for (let i = 0; i < 50; i++) fs.writeFileSync(path.join(dir, `legacy-${i}.json`), '{"schema":1,"course":false}')
  const mirror = createCourseLockMirror({ env })
  const update = rows => mirror.sync({ courseProject: 'qtm285-book', courseRoot: course, rows })
  const first = await update([{ fleetId: 'fleet:a', course: true }, { fleetId: 'fleet:b', course: true }, { fleetId: 'fleet:c', course: false }])
  assert.deepEqual([first.written, first.removed], [2, 50])
  assert.deepEqual(fs.readdirSync(dir).sort(), [`${encodeURIComponent('fleet:a')}.json`, `${encodeURIComponent('fleet:b')}.json`])
  const again = await update([{ fleetId: 'fleet:a', course: true }, { fleetId: 'fleet:b', course: true }, { fleetId: 'fleet:c', course: false }])
  assert.deepEqual([again.written, again.removed], [0, 0], 'an unchanged membership touches no file')
  const left = await update([{ fleetId: 'fleet:a', course: true }, { fleetId: 'fleet:b', course: false }])
  assert.deepEqual([left.written, left.removed], [0, 1])
  assert.equal(readCourseLockForEnv({ env: { ...env, FLEET_ID: 'fleet:b' } }).fault, 'missing', 'an agent that left the course is no longer locked')
  const moved = await mirror.sync({ courseProject: 'qtm285-book', courseRoot: path.join(course, 'moved'), rows: [{ fleetId: 'fleet:a', course: true }] })
  assert.equal(moved.written, 1, 'a changed course root rewrites the file')
  assert.equal(readCourseLockForEnv({ env: { ...env, FLEET_ID: 'fleet:a' } }).courseRoot, path.join(course, 'moved'))
})

test('a course agent writes .qmd inside the course root and its item worktrees, and nowhere else', () => {
  const { dir, course } = world()
  const state = { course: true, courseProject: 'qtm285-book', courseRoot: course }
  const write = (file_path, cwd = dir) => decideCourseLock({ state, toolName: 'Write', toolInput: { file_path }, cwd })
  assert.equal(write(path.join(course, 'chapters', 'new.qmd')).allow, true, 'inside the course root, including a file not yet created')
  assert.equal(write(path.join(course, '_projects', 'homework-07', 'homework-07.qmd')).allow, true, 'an item worktree')
  assert.equal(write(path.join(dir, 'course-alias', 'index.qmd')).allow, true, 'an alias of the course resolves inside')
  assert.equal(write('homework-07.qmd', path.join(course, '_projects', 'homework-07')).allow, true, 'relative to an inside cwd')

  const refused = write(path.join(dir, 'elsewhere', 'deck.qmd'))
  assert.equal(refused.allow, false)
  assert.match(refused.reason, new RegExp(`inside the course checkout at ${course}`))
  assert.match(refused.reason, /tlda classroom new <deck\|chapter\|homework> <name>/)
  assert.equal(write(path.join(course, 'escape', 'deck.qmd')).allow, false, 'a link out of the course resolves outside')
  assert.equal(write('deck.qmd', path.join(dir, 'elsewhere')).allow, false, 'relative to an outside cwd')
  assert.equal(write(path.join(dir, 'elsewhere', 'notes.md')).allow, true, 'only .qmd is locked')
  assert.equal(decideCourseLock({ state, toolName: 'Read', toolInput: { file_path: path.join(dir, 'elsewhere', 'deck.qmd') } }).allow, true, 'reads are not writes')
  for (const [toolName, toolInput] of [
    ['Edit', { file_path: path.join(dir, 'elsewhere', 'deck.qmd') }],
    ['MultiEdit', { file_path: path.join(dir, 'elsewhere', 'deck.qmd') }],
    ['NotebookEdit', { notebook_path: path.join(dir, 'elsewhere', 'deck.qmd') }],
    ['write_to_file', { TargetFile: path.join(dir, 'elsewhere', 'deck.qmd') }],
    ['apply_patch', { patch: `*** Begin Patch\n*** Update File: ${path.join(course, 'ok.qmd')}\n*** Add File: ${path.join(dir, 'elsewhere', 'deck.qmd')}\n*** End Patch` }],
  ]) {
    assert.equal(decideCourseLock({ state, toolName, toolInput, cwd: dir }).allow, false, toolName)
  }
})

test('agents outside the course are unaffected, and a course with no checkout here refuses every .qmd', () => {
  const { dir, course } = world()
  const target = { file_path: path.join(dir, 'elsewhere', 'deck.qmd') }
  assert.equal(decideCourseLock({ state: { course: false, courseRoot: course }, toolName: 'Write', toolInput: target }).allow, true)
  const away = decideCourseLock({ state: { course: true, courseProject: 'qtm285-book', courseRoot: null }, toolName: 'Write', toolInput: { file_path: path.join(course, 'index.qmd') } })
  assert.equal(away.allow, false)
  assert.match(away.reason, /qtm285-book is not checked out on this machine/)
})

test('the hook: course agent refused outside, allowed inside; other agents untouched; a missing or broken mirror refuses nothing', async () => {
  const { dir, course, env } = world()
  for (const id of ['fleet:teacher', 'fleet:app', 'fleet:fresh']) writeModeFile({ id, mode: 'write', env })
  await createCourseLockMirror({ env }).sync({ courseProject: 'qtm285-book', courseRoot: course, rows: [
    { fleetId: 'fleet:teacher', course: true }, { fleetId: 'fleet:app', course: false },
  ] })
  // The course lock's own verdict. This test's world is under os.tmpdir(), so
  // a call the course lock lets through is then refused by the temp guard
  // (shared/temp-work-guard.mjs), which runs after it.
  const call = (id, file_path, tool_name = 'Write') => {
    const verdict = runHook({ tool_name, tool_input: { file_path, content: 'x' }, cwd: dir }, { ...env, FLEET_ID: id })
    return /^Temp guard: /.test(verdict.reason || '') ? { allow: true } : verdict
  }

  const refused = call('fleet:teacher', path.join(dir, 'elsewhere', 'deck.qmd'))
  assert.equal(refused.allow, false)
  assert.match(refused.reason, /Course lock: you belong to qtm285-book/)
  assert.equal(call('fleet:teacher', path.join(course, '_projects', 'homework-07', 'homework-07.qmd'), 'Edit').allow, true)
  assert.equal(call('fleet:app', path.join(dir, 'elsewhere', 'deck.qmd')).allow, true)

  // fleet:fresh has a mode file and no course-lock file: not positively a
  // course agent, so nothing is refused.
  assert.equal(call('fleet:fresh', path.join(dir, 'elsewhere', 'deck.qmd')).allow, true, 'a missing mirror wedges nothing')
  assert.equal(runHook({ tool_name: 'Bash', tool_input: { command: 'true' }, cwd: dir }, { ...env, FLEET_ID: 'fleet:fresh' }).allow, true)

  fs.writeFileSync(path.join(env.HOME, '.config', 'tlda', 'course-lock', `${encodeURIComponent('fleet:app')}.json`), '{')
  assert.equal(call('fleet:app', path.join(dir, 'elsewhere', 'deck.qmd')).allow, true, 'a malformed mirror wedges nothing')
})

test('fileWriteTargets names the targets of every file-writing tool and nothing else', () => {
  assert.deepEqual(fileWriteTargets('Write', { file_path: '/a.qmd' }), ['/a.qmd'])
  assert.deepEqual(fileWriteTargets('apply_patch', { patch: '*** Begin Patch\n*** Update File: a.qmd\n*** Move to: b.qmd\n*** End Patch' }), ['a.qmd', 'b.qmd'])
  assert.deepEqual(fileWriteTargets('Bash', { command: 'echo > a.qmd' }), [])
  assert.deepEqual(fileWriteTargets('Read', { file_path: '/a.qmd' }), [])
})
