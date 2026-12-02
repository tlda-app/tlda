#!/usr/bin/env node
/**
 * One hook process per tool call instead of one per guard.
 *
 * The guidance generator (dot-claude generate-guidance-configs.mjs) emits a
 * single entry per event, matching the union of its hooks' matchers:
 *
 *   hook-node ~/work/tlda/bin/policy-hook.mjs <event> '<policy JSON>'
 *
 * where the policy is that event's manifest hooks, in manifest order, as
 * [{ id, matcher?, run }]. This reads the call once, selects the hooks whose
 * own matcher names the tool, and runs each one. A guard written with
 * defineHook (dot-claude hook-lib) exports `evaluate(input, args)`, which is
 * called here in-process; any other hook is spawned with its `run` command, as
 * it was before, so guards convert one at a time.
 *
 * Each guard keeps the behaviour it had as its own process: it fails open (an
 * error or a timeout is no verdict), and its verdict is the object it would
 * have printed. One verdict is printed unchanged. Several are combined the way
 * the harness combines separate hooks: any block blocks, with every reason;
 * otherwise the first permission decision stands and added context and system
 * messages are joined.
 *
 * Measured motive (2026-12-02, the Mini): hook CPU was ~670 ms per tool call,
 * mostly Node starting once per guard; an edit started up to six.
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import { pathToFileURL } from 'node:url'

// How long each guard may take. The times are the ones the guards imposed on
// themselves as processes: hook-lib's input timer, the chief challenge's and
// the education gate's own exit timers.
const TIMEOUT_MS = { 'education-gate': 12000, 'chief-code-edit-challenge': 3000 }
const DEFAULT_TIMEOUT_MS = 5000

const expandHome = text => text.replace(/(^|\s)~(?=\/)/g, `$1${os.homedir()}`)

// Claude Code's rule for a hook matcher: empty or `*` matches every tool; a
// plain list of names (letters, digits, _ and |) matches one of them exactly;
// anything else is a regular expression tested against the tool name.
export function matcherMatches(matcher, toolName) {
  const m = String(matcher ?? '').trim()
  if (!m || m === '*') return true
  if (/^[A-Za-z0-9_|]+$/.test(m)) return m.split('|').includes(toolName)
  try { return new RegExp(m).test(toolName) } catch { return false }
}

// `run` is `<hook-node> <module> [args…]`, the shape every manifest hook has.
// A command with shell syntax in it is not split here; it is spawned whole.
export function parseRun(run) {
  if (/['"`$\\;&|<>(){}]/.test(run)) return null
  const [node, module, ...args] = expandHome(run).trim().split(/\s+/)
  if (!node || !module?.endsWith('.mjs')) return null
  return { module, args }
}

// Whether a hook module can be called in-process: it exports `evaluate`. Read
// from its source, not by importing it, because importing a hook written as a
// script runs it: it reads stdin and exits, which would end this process.
export function callableInProcess(module) {
  try { return /^export\s+(?:const|(?:async\s+)?function)\s+evaluate\b/m.test(fs.readFileSync(module, 'utf8')) } catch { return false }
}

function withTimeout(promise, ms) {
  let timer
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise(resolve => { timer = setTimeout(() => resolve(null), ms) }),
  ])
}

function spawnHook(run, rawInput, ms) {
  return new Promise(resolve => {
    const child = spawn('/bin/sh', ['-c', expandHome(run)], { stdio: ['pipe', 'pipe', 'inherit'] })
    let out = ''
    const timer = setTimeout(() => { child.kill(); resolve(null) }, ms)
    child.stdout.on('data', chunk => { out += chunk })
    child.on('error', () => { clearTimeout(timer); resolve(null) })
    child.on('close', () => {
      clearTimeout(timer)
      const text = out.trim()
      if (!text) return resolve(null)
      try { resolve(JSON.parse(text)) } catch { resolve(text) }
    })
    child.stdin.end(rawInput)
  })
}

// One hook's verdict for this call: an object, a plain-text output, or null.
export async function runHook(hook, input, rawInput) {
  const ms = TIMEOUT_MS[hook.id] ?? DEFAULT_TIMEOUT_MS
  const parsed = parseRun(hook.run)
  if (parsed && callableInProcess(parsed.module)) {
    let evaluate
    try { ({ evaluate } = await import(pathToFileURL(parsed.module).href)) } catch (error) {
      process.stderr.write(`policy-hook: ${hook.id}: cannot load ${parsed.module}: ${error?.message || error}\n`)
      return null
    }
    if (typeof evaluate === 'function') {
      try { return await withTimeout(Promise.resolve(evaluate(input, parsed.args)), ms) } catch (error) {
        process.stderr.write(`policy-hook: ${hook.id}: ${error?.stack || error}\n`)
        return null
      }
    }
  }
  return spawnHook(hook.run, rawInput, ms)
}

export function combineVerdicts(event, verdicts) {
  const found = verdicts.filter(v => v != null && v !== '')
  if (found.length <= 1) return found[0] ?? null
  const objects = found.map(v => (typeof v === 'string' ? { hookSpecificOutput: { hookEventName: event, additionalContext: v } } : v))
  const blocks = objects.filter(v => v.decision === 'block')
  if (blocks.length) return { decision: 'block', reason: blocks.map(v => v.reason).join('\n\n') }
  const decided = objects.find(v => v.hookSpecificOutput?.permissionDecision)
  const out = { hookSpecificOutput: { ...(decided?.hookSpecificOutput || { hookEventName: event }) } }
  const contexts = objects.map(v => v.hookSpecificOutput?.additionalContext).filter(Boolean)
  if (contexts.length) out.hookSpecificOutput.additionalContext = contexts.join('\n\n')
  const messages = objects.map(v => v.systemMessage).filter(Boolean)
  if (messages.length) out.systemMessage = messages.join('\n\n')
  return out
}

export async function runPolicy(event, policy, rawInput) {
  let input
  try { input = JSON.parse(rawInput) } catch { return null }
  const toolName = input.tool_name || input.toolCall?.name || ''
  const verdicts = []
  for (const hook of policy) {
    if (hook.matcher !== undefined && !matcherMatches(hook.matcher, toolName)) continue
    verdicts.push(await runHook(hook, input, rawInput))
  }
  return combineVerdicts(event, verdicts)
}

async function main() {
  const [event, policyJson] = process.argv.slice(2)
  let policy
  try { policy = JSON.parse(policyJson) } catch {
    process.stderr.write(`policy-hook: the ${event} policy argument is not JSON: ${String(policyJson).slice(0, 200)}\n`)
    return null
  }
  const rawInput = fs.readFileSync(0, 'utf8')
  return runPolicy(event, policy, rawInput)
}

const isMain = (() => {
  try { return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1] || '')).href } catch { return false }
})()

if (isMain) {
  const verdict = await main()
  if (verdict != null) process.stdout.write(typeof verdict === 'string' ? verdict : JSON.stringify(verdict))
  process.exit(0)
}
