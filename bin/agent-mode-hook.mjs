#!/usr/bin/env node
/**
 * PreToolUse hook: interaction-mode enforcement.
 *
 * FAILS CLOSED. This is the opposite of bin/education-hook.mjs, which exits 0
 * on every unexpected condition so a broken education system never blocks work.
 * A mode that fails open silently becomes Write, which is the one outcome the
 * feature exists to prevent — so every fault here denies the call and says what
 * the fault was.
 *
 * It reads one local file and nothing else: no network, no server, nothing to
 * time out. A server round trip per tool call was rejected for exactly that
 * reason.
 *
 * Fail-closed is NOT a silent downgrade to Talk. A missing or broken file is an
 * infrastructure fault and the message says so, names the path and the error,
 * and gives the one command that re-establishes the file — so a dead daemon
 * cannot wedge an agent with no route out. The Write-at-mint default exists so
 * an agent is never incapacitated in an emergency; a fault that presented
 * itself as Talk would reintroduce exactly that.
 */

import fs from 'node:fs'
import path from 'node:path'
import { decide, readModeForEnv, modeIdentityCandidates, normalizeHookToolCall, MODE_LABELS, SHELL_TOOLS } from '../shared/agent-mode.mjs'
import { decideCourseLock, readCourseLockForEnv } from '../shared/course-lock.mjs'
import { decideDeckSlideEdit } from '../shared/deck-slide-hook.mjs'
import { decideTempWork } from '../shared/temp-work-guard.mjs'

let parsedInput = null

function usesAgyHookProtocol(env = process.env, input = parsedInput) {
  if (String(env.FLEET_HARNESS || '').trim().toLowerCase() === 'agy') return true
  return Boolean(input && typeof input === 'object' && input.toolCall && !input.tool_name)
}

// Even the watchdog denies. A hook that exits 0 on timeout is a hook that opens
// the gate whenever the box is slow.
const watchdog = setTimeout(() => {
  deny('The interaction-mode hook did not finish within 5 seconds, so the mode could not be established. The gate denies rather than assuming a mode.')
}, 5000)
watchdog.unref?.()

function emit(payload) {
  process.stdout.write(JSON.stringify(payload))
  process.exit(0)
}

function allow() {
  clearTimeout(watchdog)
  // Pass-through allow per harness wire contract:
  // - Agy requires `{ decision: "allow" }`.
  // - Claude, Codex, and Muse accept `{}` (Codex rejects `suppressOutput` on
  //   PreToolUse; Muse rejects bare `permissionDecision: "allow"` without
  //   `updatedInput`; `{}` lets subsequent PreToolUse gates run).
  if (usesAgyHookProtocol()) return emit({ decision: 'allow' })
  emit({})
}

function deny(reason) {
  clearTimeout(watchdog)
  if (usesAgyHookProtocol()) {
    return emit({ decision: 'deny', reason })
  }
  emit({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  })
}

function faultMessage(fault, detail, identity) {
  // `tlda agent mode` resolves a fleet id or a friendly name; a local or mint id does not resolve.
  const repair = `Set it with: tlda agent mode ${/^fleet:/.test(identity || '') ? identity : '<agent>'} write`
  const head = {
    missing: 'no interaction-mode file exists for this agent',
    unreadable: 'this agent\'s interaction-mode file could not be read',
    malformed: 'this agent\'s interaction-mode file is not valid JSON',
    'unknown-mode': 'this agent\'s interaction-mode file names a mode the gate does not recognise',
    'bad-identity': 'this agent\'s fleet id cannot name a mode file',
    'no-identity': 'this process carries none of FLEET_ID, FLEET_LOCAL_ID or FLEET_MINT_ID, so the gate cannot tell which agent it is gating',
  }[fault] || 'the interaction mode could not be established'
  return `Interaction-mode gate: ${head}, so the gate cannot tell which mode you are in and denies the call.\n\n`
    + `Fault: ${fault}\nDetail: ${detail}\n\n`
    + `This is an infrastructure fault, NOT ${MODE_LABELS.talk} mode — nothing has decided you may not work. `
    + `The daemon writes this file at mint and rewrites it on change; its absence usually means the daemon has not written it yet.\n`
    + `${repair}`
}

// The git working tree holding a path: the nearest ancestor with a .git entry.
function gitWorkingTree(file) {
  for (let dir = path.dirname(path.resolve(file)); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir
    if (dir === path.dirname(dir)) return null
  }
}

async function main() {
  let input = {}
  try {
    const chunks = []
    for await (const chunk of process.stdin) chunks.push(chunk)
    input = JSON.parse(Buffer.concat(chunks).toString())
    parsedInput = input
  } catch (e) {
    // Unparseable input means the hook cannot know what it is being asked
    // about. education-hook exits 0 here; this one cannot.
    return deny(`Interaction-mode gate: the hook could not read its own input (${e.message}), so it cannot tell which tool is being called. The gate denies rather than guessing.`)
  }

  const { toolName, toolInput } = normalizeHookToolCall(input)

  // Any of FLEET_ID / FLEET_LOCAL_ID / FLEET_MINT_ID identifies the agent.
  // FLEET_ID alone is not enough: it is absent for a freshly minted agent
  // whose server registration has not landed, and keying on it alone would
  // deny that agent every tool call from birth.
  const identities = modeIdentityCandidates()
  const state = readModeForEnv()
  if (state.fault) return deny(faultMessage(state.fault, state.detail, state.identity || identities[0]))

  let verdict
  try {
    verdict = decide({ mode: state.mode, toolName, toolInput })
  } catch (e) {
    return deny(`Interaction-mode gate: the policy threw while deciding about \`${toolName}\` (${e.message}). The gate denies rather than allowing a call it failed to evaluate.`)
  }
  if (!verdict.allow) return deny(verdict.reason)

  // Freeform Codex patches are strings, while mode normalization consumes
  // object arguments. Preserve the actual patch for the file-content check.
  const slideInput = typeof input.tool_input === 'string' ? input.tool_input : toolInput
  const slides = decideDeckSlideEdit({ toolName, toolInput: slideInput, cwd: input.cwd || input.workspacePaths?.[0] || process.cwd() })
  if (!slides.allow) return deny(slides.reason)

  // The course lock rides the same local-file gate (shared/course-lock.mjs):
  // a course agent writes `.qmd` only inside the course checkout.
  let lock
  try {
    lock = decideCourseLock({
      state: readCourseLockForEnv(),
      toolName,
      toolInput,
      cwd: input.cwd || (Array.isArray(input.workspacePaths) ? input.workspacePaths[0] : null) || process.cwd(),
    })
  } catch (e) {
    // The lock refuses only on a positive course record; a failure of the
    // check itself must not wedge every tool call of every agent. It is
    // reported on stderr, which each harness records with the hook run.
    process.stderr.write(`Course lock: the check threw while deciding about ${toolName} (${e.message}); the call was allowed.\n`)
    lock = { allow: true }
  }
  if (!lock.allow) return deny(lock.reason)

  // Work never lives in temp (shared/temp-work-guard.mjs). A fault in the
  // check itself is reported and allows, like the course lock above.
  let temp
  try {
    temp = decideTempWork({ toolName, toolInput: slideInput, cwd: input.cwd || input.workspacePaths?.[0] || process.cwd(), shellTools: SHELL_TOOLS, repoRootOf: gitWorkingTree })
  } catch (e) {
    process.stderr.write(`Temp guard: the check threw while deciding about ${toolName} (${e.message}); the call was allowed.\n`)
    temp = { allow: true }
  }
  if (!temp.allow) return deny(temp.reason)
  return allow()
}

main().catch((e) => {
  deny(`Interaction-mode gate: the hook failed unexpectedly (${e?.message || e}). The gate denies rather than allowing a call it could not evaluate.`)
})
