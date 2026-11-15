/**
 * The course lock: an agent that belongs to the course writes `.qmd` only
 * inside the course checkout.
 *
 * Skip, 2026-11-15: "lock QTM 285 agents in QTM 285, not whitelist things
 * elsewhere". An agent whose project is the configured primary book or one of
 * its items (the Agents filter's book hierarchy) may not Edit or Write a
 * `.qmd` file outside the course root, which holds the course's own
 * `_projects/<item>` worktrees. Agents outside the course are unaffected.
 *
 * The server decides membership; the daemon mirrors one file per local agent
 * identity (agent-launch/course-lock-file.mjs); the interaction-mode hook reads
 * it on every tool call (bin/agent-mode-hook.mjs). Pure and synchronous: no
 * network, nothing that boots a server.
 *
 * Shell writes are not covered: what a shell string writes is not decidable
 * from the string.
 *
 * A missing or unreadable mirror denies `.qmd` writes only, naming the fault
 * and the repair, so a dead daemon cannot open the lock and cannot wedge an
 * agent's other work either.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { modeIdentityCandidates } from './agent-mode.mjs'

export function courseLockDir(env = process.env) {
  return path.join(env.HOME || os.homedir(), '.config', 'tlda', 'course-lock')
}

export function courseLockFilePath(id, env = process.env) {
  const value = String(id || '')
  if (!value || value.includes('/') || value.includes('\\') || value === '.' || value === '..') return null
  return path.join(courseLockDir(env), `${encodeURIComponent(value)}.json`)
}

function readOne(id, { env, readFileSync }) {
  const file = courseLockFilePath(id, env)
  if (!file) return { fault: 'bad-identity', detail: `unusable agent id ${JSON.stringify(String(id || ''))}` }
  let parsed
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch (e) {
    const fault = e.code === 'ENOENT' ? 'missing' : e instanceof SyntaxError ? 'malformed' : 'unreadable'
    return { fault, detail: `${file}: ${e.message}`, file }
  }
  if (!parsed || typeof parsed !== 'object' || typeof parsed.course !== 'boolean') {
    return { fault: 'malformed', detail: `${file}: expected an object with a boolean "course"`, file }
  }
  return { course: parsed.course, courseProject: parsed.courseProject || null, courseRoot: parsed.courseRoot || null, file }
}

/**
 * This process's course membership, from whichever identities have a file.
 * Any identity marked course makes the agent a course agent: two files that
 * disagree are resolved toward the lock, never away from it.
 */
export function readCourseLockForEnv({ env = process.env, readFileSync = fs.readFileSync } = {}) {
  const candidates = modeIdentityCandidates(env)
  if (!candidates.length) {
    return { fault: 'no-identity', detail: 'none of FLEET_ID, FLEET_LOCAL_ID or FLEET_MINT_ID is set in this process' }
  }
  const seen = []
  const faults = []
  for (const id of candidates) {
    const row = readOne(id, { env, readFileSync })
    if (row.fault) {
      if (row.fault !== 'missing') return row
      faults.push(`${id}: ${row.fault}`)
    } else {
      seen.push(row)
    }
  }
  if (!seen.length) return { fault: 'missing', detail: `no course-lock file for any identity of this process (${faults.join('; ')}) in ${courseLockDir(env)}` }
  return seen.find(row => row.course) || seen[0]
}

// File-writing tools across the four enforced harnesses, and where each names
// its target.
const FILE_WRITE_TOOLS = Object.freeze([
  'Edit', 'MultiEdit', 'Write', 'NotebookEdit',
  'write_file', 'edit_file', 'write', 'patch',
  'write_to_file', 'replace_file_content', 'multi_replace_file_content',
  'apply_patch',
])

function patchTargets(text) {
  return [...String(text || '').matchAll(/^\*\*\*\s+(?:Add File|Update File|Delete File|Move to):\s+(.+?)\s*$/gm)]
    .map(match => match[1])
}

/** The paths a file-writing tool call writes, or [] for any other tool. */
export function fileWriteTargets(toolName, toolInput = {}) {
  if (!FILE_WRITE_TOOLS.includes(toolName)) return []
  const input = toolInput && typeof toolInput === 'object' ? toolInput : {}
  if (toolName === 'apply_patch' || toolName === 'patch') {
    const text = typeof toolInput === 'string' ? toolInput : input.patch ?? input.input ?? input.raw ?? input.command ?? ''
    const found = patchTargets(text)
    if (found.length) return found
  }
  return [input.file_path, input.notebook_path, input.path, input.Path, input.TargetFile, input.AbsolutePath, input.filePath]
    .filter(value => typeof value === 'string' && value.trim())
    .map(value => value.trim())
}

// The real location of a path that may not exist yet: the nearest existing
// ancestor resolved through its links, with the rest appended.
function realLocation(target) {
  let at = path.resolve(target)
  const rest = []
  for (;;) {
    try {
      return path.join(fs.realpathSync(at), ...rest.reverse())
    } catch {
      const parent = path.dirname(at)
      if (parent === at) return path.resolve(target)
      rest.push(path.basename(at))
      at = parent
    }
  }
}

function inside(root, target) {
  const child = path.relative(root, target)
  return child === '' || (!path.isAbsolute(child) && child !== '..' && !child.startsWith(`..${path.sep}`))
}

const CREATE = 'tlda classroom new <deck|chapter|homework> <name>'

/**
 * The verdict for one tool call: `{ allow: true }` or `{ allow: false, reason }`.
 * `state` is readCourseLockForEnv's result.
 */
export function decideCourseLock({ state, toolName, toolInput = {}, cwd = process.cwd() }) {
  const qmd = fileWriteTargets(toolName, toolInput).filter(target => /\.qmd$/i.test(target))
  if (!qmd.length) return { allow: true }
  if (state?.fault) {
    return {
      allow: false,
      reason: `Course lock: this agent's course-lock file could not be read (${state.fault}: ${state.detail}), so the hook cannot tell whether this agent belongs to the course and refuses \`.qmd\` writes. Nothing else is refused.\n\n`
        + 'This is an infrastructure fault. The daemon writes these files when it connects to the server and when an agent is minted, logs in or changes project; '
        + 'restarting the fleet daemon on this machine makes the server send them again.',
    }
  }
  if (!state?.course) return { allow: true }
  const course = state.courseProject || 'the course'
  if (!state.courseRoot) {
    return {
      allow: false,
      reason: `Course lock: you belong to ${course}, and ${course} is not checked out on this machine, so no \`.qmd\` path here is inside the course. Refused: ${qmd.join(', ')}. `
        + `Work on course material in the course checkout; a new course item starts with: ${CREATE}.`,
    }
  }
  const root = realLocation(state.courseRoot)
  const outside = qmd.filter(target => !inside(root, realLocation(path.resolve(cwd || '/', target))))
  if (!outside.length) return { allow: true }
  return {
    allow: false,
    reason: `Course lock: you belong to ${course}, and course \`.qmd\` files are written only inside the course checkout at ${state.courseRoot} (its items live in ${path.join(state.courseRoot, '_projects')}/<item>). `
      + `Refused, outside it: ${outside.join(', ')}. A new course item starts with: ${CREATE}.`,
  }
}
