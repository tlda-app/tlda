#!/usr/bin/env node
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const DEV_NULL = '/dev/null'
const TERMINAL_DEVICES = '(literal "/dev/ptmx") (literal "/dev/tty") (regex #"^/dev/ttys[0-9]+$")'
const PS_EXEC_RULE = '(allow process-exec (literal "/bin/ps") (with no-sandbox))'
const FLEET_DB_DENY = path.join(os.homedir(), '.config', 'tlda', 'fleet.db*')
// Public CA bundles live under secret-shaped names (`**/*.pem` matches
// /etc/ssl/cert.pem), so every enforcing profile must re-allow reads of the
// system CA directories after the secrets denies. This list lives in the
// emitter rather than in settings on purpose: on 2026-09-27 the emitter fix
// shipped without the exception and three agents lost TLS, so the two must
// not be separable again — any profile built here carries both.
// Both spellings of each symlinked directory are listed so the open is
// allowed whether the sandbox evaluates the unresolved or resolved path.
// Directory granularity: a renamed or added bundle inside a known directory
// keeps working; a bundle in a NEW directory is not covered (stated residual).
// Reads only — writes of secret-shaped names under these directories stay
// denied, so planting a readable secret here needs an unfenced writer.
const FENCE_CA_READ_ROOTS = [
  '/etc/ssl',
  '/private/etc/ssl',
  '/opt/homebrew/etc/ca-certificates',
  '/opt/homebrew/etc/openssl@3',
  '/opt/homebrew/etc/gnutls',
]

function usage() {
  return 'usage: node bin/fence-seatbelt.mjs --settings <file.json> -- <command> [args...]'
}

function parseArgs(argv) {
  let settings = null
  let commandStart = -1
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--settings') {
      settings = argv[++i]
      if (!settings) throw new Error('--settings requires a file path')
    } else if (arg === '--') {
      commandStart = i + 1
      break
    } else {
      throw new Error(`unknown argument: ${arg}`)
    }
  }
  if (!settings) throw new Error('--settings is required')
  if (commandStart < 0 || commandStart >= argv.length) throw new Error('command after -- is required')
  return { settings, command: argv.slice(commandStart) }
}

function expandHome(value) {
  const str = String(value || '')
  if (str === '~') return os.homedir()
  if (str.startsWith('~/')) return path.join(os.homedir(), str.slice(2))
  return str
}

function unique(values) {
  return [...new Set(values.filter(Boolean))]
}

function escapeRegex(value) {
  return String(value).replace(/[|\\{}()[\]^$+?.]/g, '\\$&')
}

function sbplString(value) {
  return JSON.stringify(String(value))
}

function sbplRegexString(value) {
  return `"${String(value).replace(/"/g, '\\"')}"`
}

function stripGlobSuffix(value) {
  let str = expandHome(value)
  while (str.endsWith('/**')) str = str.slice(0, -3)
  while (str.endsWith('/*')) str = str.slice(0, -2)
  return str || '/'
}

function writeRootMatcher(root) {
  const expanded = expandHome(root)
  if (expanded.endsWith('/**')) {
    const base = expanded.slice(0, -3)
    if (!/[*?[\]]/.test(base)) return `(subpath ${sbplString(base)})`
  }
  if (!/[*?[\]]/.test(expanded)) return `(subpath ${sbplString(path.resolve(expanded))})`
  return `(regex #${sbplRegexString(globToRegex(expanded))})`
}

function globToRegex(glob) {
  const input = expandHome(glob)
  let out = '^'
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]
    if (ch === '*') {
      if (input[i + 1] === '*') {
        if (input[i + 2] === '/') {
          // SBPL regex is ERE: `(?:...)` is literal text there, not a group,
          // so the PCRE spelling voids every rule built from a leading `**/`.
          out += '(.*/)?'
          i += 2
        } else {
          out += '.*'
          i += 1
        }
      } else {
        out += '[^/]*'
      }
    } else if (ch === '?') {
      out += '[^/]'
    } else {
      out += escapeRegex(ch)
    }
  }
  return `${out}$`
}

export function pathPatternMatcher(pattern) {
  const expanded = expandHome(pattern)
  if (expanded.endsWith('/**')) return `(subpath ${sbplString(expanded.slice(0, -3))})`
  if (!/[*?[\]]/.test(expanded)) return `(literal ${sbplString(path.resolve(expanded))})`
  return `(regex #${sbplRegexString(globToRegex(expanded))})`
}

function hasBroadWriteRoot(writeRoots) {
  return (writeRoots || []).some((root) => {
    const value = String(root)
    return value === '/' || value === '/**' || value === '**' || value === '*'
  })
}

function isFleetDbPattern(pattern) {
  return stripGlobSuffix(pattern).includes('/.config/tlda/fleet.db')
}

// A root as a location filter: the root itself and everything below it.
// Literal roots become subpaths; globbed ones (/var/folders/*/*/T) a regex.
function rootMatcher(root) {
  const base = stripGlobSuffix(root)
  if (!/[*?[\]]/.test(base)) return `(subpath ${sbplString(path.resolve(base))})`
  return `(regex #${sbplRegexString(`${globToRegex(base).slice(0, -1)}(/.*)?$`)})`
}

// Name-only secret patterns (`**/*.pem`, `**/.env`) say nothing about where a
// secret lives, so under the temp roots they refused pip's own CA bundle and
// every disposable test `.env`. A pattern listed in nameExempt.patterns is
// rendered as "matches, and is not under any nameExempt.roots"; located
// denies (~/.ssh/id_*, the credentials tree) are untouched and hold
// everywhere.
function denyMatcher(pattern, exempt) {
  const matcher = pathPatternMatcher(pattern)
  if (!exempt.patterns.has(pattern) || !exempt.roots.length) return matcher
  return `(require-all ${matcher} ${exempt.roots.map((root) => `(require-not ${root})`).join(' ')})`
}

function nameExemption(filesystem) {
  const spec = filesystem.nameExempt || {}
  return { roots: unique((spec.roots || []).map(rootMatcher)), patterns: new Set(spec.patterns || []) }
}

function denyBlock(operation, roots, exempt = nameExemption({})) {
  const patterns = unique(roots || []).filter((pattern) => !isFleetDbPattern(pattern))
  if (!patterns.length) return ''
  return [
    `(deny ${operation}`,
    ...patterns.map((pattern) => `  ${denyMatcher(pattern, exempt)}`),
    ')',
  ].join('\n')
}

function caReadAllow() {
  return `(allow file-read* ${FENCE_CA_READ_ROOTS.map((root) => `(subpath ${sbplString(root)})`).join(' ')})`
}

// Grant-carried read exceptions: exact file literals a seat's own grant names
// (e.g. one agent credential) re-allowed after every deny, SBPL last-match-wins
// like the CA re-allow above. Grant-driven only — the emitter renders exactly
// what settings.filesystem.readExceptions carries, and resolution only puts it
// there when every intersected operand (requested ∩ model ∩ spawner) names it,
// so a seat can never self-grant by asking. Globs refused: an exception that
// is not one exact absolute path throws instead of emitting a widened rule.
function readExceptionAllow(entries) {
  const literals = unique(entries || []).map((entry) => {
    const expanded = expandHome(entry)
    if (/[*?[\]]/.test(expanded)) throw new Error(`read exception must be an exact path, not a pattern: ${entry}`)
    if (!expanded.startsWith('/')) throw new Error(`read exception must be absolute: ${entry}`)
    return `(literal ${sbplString(path.resolve(expanded))})`
  })
  if (!literals.length) return ''
  return `(allow file-read* ${literals.join(' ')})`
}

export function buildSeatbeltProfile(settings) {
  if (!settings || typeof settings !== 'object') throw new Error('settings file must contain an object')
  const filesystem = settings.filesystem
  if (!filesystem || typeof filesystem !== 'object') throw new Error('settings file must contain filesystem settings')

  const lines = ['(version 1)', '(allow default)', PS_EXEC_RULE]
  const allowWrite = unique(filesystem.allowWrite || [])
  if (!hasBroadWriteRoot(allowWrite)) {
    lines.push('(deny file-write* (subpath "/"))')
    // A shell needs a terminal: openpty opens /dev/ptmx and the slave
    // /dev/ttysN for writing, and a program may reopen /dev/tty. Without
    // these, a fenced harness that runs commands in a PTY (AGY) gets
    // "failed to create PTY: operation not permitted" on every command.
    lines.push(`(allow file-write* ${allowWrite.map(writeRootMatcher).join(' ')} (literal ${sbplString(DEV_NULL)}) ${TERMINAL_DEVICES})`)
  }

  const exempt = nameExemption(filesystem)
  const denyRead = denyBlock('file-read* file-write*', filesystem.denyRead || [], exempt)
  if (denyRead) lines.push(denyRead)
  const denyWrite = denyBlock('file-write*', filesystem.denyWrite || [], exempt)
  if (denyWrite) lines.push(denyWrite)
  lines.push(`(deny file-write* ${pathPatternMatcher(FLEET_DB_DENY)})`)
  // Last match wins in SBPL, so the CA re-allow goes last: reads of the
  // public bundles succeed while every secrets deny above still holds.
  lines.push(caReadAllow())
  // Grant-carried exceptions sort after that: the seat's own named literals
  // re-allowed while every deny above still holds for everything else.
  const readExceptions = readExceptionAllow(filesystem.readExceptions)
  if (readExceptions) lines.push(readExceptions)
  return `${lines.join('\n')}\n`
}

export function loadSettings(settingsFile) {
  const raw = fs.readFileSync(settingsFile, 'utf8')
  const settings = JSON.parse(raw)
  if (!settings?.filesystem || typeof settings.filesystem !== 'object') {
    throw new Error(`${settingsFile} does not contain filesystem settings`)
  }
  return settings
}

function execSandbox(profile, command) {
  const sandboxExec = '/usr/bin/sandbox-exec'
  const argv = [sandboxExec, '-p', profile, '--', ...command]
  process.execve(sandboxExec, argv, process.env)
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const settings = loadSettings(args.settings)
  const profile = buildSeatbeltProfile(settings)
  execSandbox(profile, args.command)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((err) => {
    console.error(err?.message || err)
    console.error(usage())
    process.exit(2)
  })
}
