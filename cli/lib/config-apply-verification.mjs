import {parseLaunchdJobState} from './daemon-supervision-transition.mjs'
import {parseDocument} from 'yaml'

export function restoredDaemonRuntimeText(text, {envName, proposedRoot, oldRoot}) {
  const doc = parseDocument(text)
  if (doc.errors.length) throw new Error(`cannot restore runtime declaration: ${doc.errors[0].message}`)
  const key = ['environments', 'values', envName, 'runtimeRoot']
  const declared = doc.getIn(key)
  if (declared !== proposedRoot) throw new Error(`rollback refused: ${envName} runtimeRoot changed concurrently to ${declared}`)
  doc.setIn(key, oldRoot)
  return doc.toString()
}

export function plistValue(content, key) {
  const raw = String(content).match(new RegExp(`<key>${key}</key>\\s*<string>([\\s\\S]*?)</string>`))?.[1]
  return raw?.replaceAll('&quot;', '"').replaceAll('&apos;', "'")
    .replaceAll('&gt;', '>').replaceAll('&lt;', '<').replaceAll('&amp;', '&')
}

// Only this PID's startup window can establish its welcome/project receipt.
export function daemonApplyReadiness(logText, pid) {
  const text = String(logText)
  const latest = [...text.matchAll(/fleet-daemon[^\n]*starting pid=(\d+)(?=\s|$)/g)].at(-1)
  if (!latest || latest[1] !== String(pid)) return {ready: false, reason: `no current startup line for pid ${pid}`}
  const current = text.slice(latest.index + latest[0].length)
  if (!current.includes('welcome-received')) return {ready: false, reason: `pid ${pid} has no daemon welcome`}
  const projects = current.match(/connected work received: (\d+) projects/)?.[1]
  if (projects === undefined) return {ready: false, reason: `pid ${pid} has not received its projects`}
  return {ready: true, projects: Number(projects)}
}

export function appliedJobState({printed, definitionMatches, alive, daemon = false, command = '', cwd, root, script, logText}) {
  const state = parseLaunchdJobState(printed)
  if (!state.loaded) return {ready: false, reason: 'job is not loaded'}
  if (definitionMatches !== true) return {ready: false, reason: 'loaded arguments, working directory or environment differ from the desired plist'}
  if (!state.running || !alive) return {ready: false, reason: `job is not running (state=${state.state}; pid=${state.pid})`}
  if (!daemon) return {ready: true, pid: state.pid}
  if (!command.includes(script) || !command.includes('--import tsx')) return {ready: false, reason: `pid ${state.pid} invokes ${command || '(no command)'}, expected ${script} with --import tsx`}
  if (cwd !== root) return {ready: false, reason: `pid ${state.pid} cwd=${cwd || '(unavailable)'}, expected ${root}`}
  const startup = daemonApplyReadiness(logText, state.pid)
  return {...startup, pid: state.pid}
}
