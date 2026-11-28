/**
 * Work never lives in a temp directory: no worktree, and no work file.
 *
 * A temp directory is reclaimed by the system on its own schedule, so work
 * written there is lost without anyone deciding to lose it. A temporary
 * worktree belongs in ~/work/.worktrees/<name>, and a paper's verification
 * work in the repository's own verification/ directory.
 *
 * The rules, which bin/agent-mode-hook.mjs applies to every tool call:
 *
 * Temp is any path under /tmp, /private/tmp, /var/folders/<a>/<b>/T, or the
 * process's $TMPDIR. A command's `$(mktemp …)` is temp too.
 *
 * Refused:
 * 1. `git worktree add <path>` with the path in temp, in a shell command.
 * 2. A work file in temp, written by a file-writing tool, by a shell
 *    redirection (`>`, `>>`), by `tee`, or as the destination of `cp`, `mv`,
 *    `install` or `rsync`:
 *    - a `.lean`, `.tex` or `.qmd` file;
 *    - a `.md` file inside a git working tree;
 *    - a work receipt: a file whose name contains "receipt".
 *    A directory destination counts when a source is such a file.
 *
 * Allowed, because they are not work files or not in temp:
 * - every other file in temp: logs, JSON, scratch notes outside a git tree,
 *   sockets, build output;
 * - the runtime paths /tmp/cc-socks, /tmp/tlda-fence-env and /tmp/tlda-pw-*,
 *   whatever is written there;
 * - anything a program writes on its own: a test that calls os.tmpdir() under
 *   `node --test`, a compiler's own temp files. Only what a tool call itself
 *   names is read; a command that only runs a program names no temp path.
 *
 * Claude's scratchpad (/tmp/claude-<uid>/…/scratchpad, /private/tmp/… on
 * macOS) is temp like any other: notes and output are allowed there, work
 * files and worktrees are not.
 */
import path from 'node:path'
import { fileWriteTargets } from './course-lock.mjs'

export const TEMP_GUARD_ROUTE = 'Put a temporary worktree in ~/work/.worktrees/<name>, and verification work in the repository\'s verification/ directory.'

const RUNTIME_PATHS = [/^\/(?:private\/)?tmp\/cc-socks(?:\/|$)/, /^\/(?:private\/)?tmp\/tlda-fence-env(?:\/|$)/, /^\/(?:private\/)?tmp\/tlda-pw-[^/]*(?:\/|$)/]

/** The temp root a path is under, or null. `tmpdir` is the process's $TMPDIR. */
export function tempRootOf(file, { tmpdir = '' } = {}) {
  const at = path.resolve(file)
  for (const root of ['/tmp', '/private/tmp']) if (at === root || at.startsWith(`${root}/`)) return root
  const folders = /^\/(?:private\/)?var\/folders\/[^/]+\/[^/]+\/T(?:\/|$)/.exec(at)
  if (folders) return folders[0].replace(/\/$/, '')
  const own = tmpdir ? path.resolve(tmpdir) : ''
  if (own && own !== '/' && (at === own || at.startsWith(`${own}/`))) return own
  return null
}

function isRuntimePath(file) {
  return RUNTIME_PATHS.some(pattern => pattern.test(path.resolve(file)))
}

/** Why a path is a work file, or null. `repoRootOf(path)` names the git working tree holding it. */
export function workFileKind(file, { repoRootOf = () => null } = {}) {
  const name = path.basename(file)
  if (/\.(?:lean|tex|qmd)$/i.test(name)) return `a .${name.split('.').pop().toLowerCase()} file`
  if (/receipt/i.test(name)) return 'a work receipt'
  if (/\.md$/i.test(name) && repoRootOf(file)) return `a .md file in the git working tree ${repoRootOf(file)}`
  return null
}

// ---- Shell commands -------------------------------------------------------

// Words of one command line, with quotes removed and the separators
// (; && || | newline) and redirections kept as their own words. A rough
// reading: enough to find the paths a command names, not a shell.
function words(command) {
  const out = []
  let word = '', quoted = false
  const push = () => { if (word || quoted) out.push(word); word = ''; quoted = false }
  for (let i = 0; i < command.length; i++) {
    const c = command[i]
    if (c === "'") { const end = command.indexOf("'", i + 1); word += command.slice(i + 1, end < 0 ? undefined : end); quoted = true; i = end < 0 ? command.length : end; continue }
    if (c === '"') {
      let j = i + 1
      for (; j < command.length && command[j] !== '"'; j++) { if (command[j] === '\\') j++; word += command[j] ?? '' }
      quoted = true; i = j; continue
    }
    if (c === '$' && command[i + 1] === '(') {
      let depth = 0, j = i + 1
      for (; j < command.length; j++) { if (command[j] === '(') depth++; else if (command[j] === ')' && --depth === 0) break }
      word += command.slice(i, j + 1); i = j; continue
    }
    if (c === '\\' && i + 1 < command.length) { word += command[++i]; continue }
    if (/\s/.test(c)) { if (c === '\n') { push(); out.push(';') } else push(); continue }
    if (c === ';' || c === '|' || c === '&') {
      push()
      if ((c === '&' || c === '|') && command[i + 1] === c) i++
      else if (c === '&' && command[i + 1] === '>') { out.push('>'); i++; if (command[i + 1] === '>') i++; continue }
      out.push(';'); continue
    }
    if (c === '>' || (c === '<' && command[i + 1] !== '(')) {
      if (c === '>' && /^\d$/.test(word)) word = ''
      push()
      if (command[i + 1] === '>') i++
      if (command[i + 1] === '&') { i++; continue }
      out.push(c === '>' ? '>' : '<'); continue
    }
    word += c
  }
  push()
  return out
}

// Values of plain `NAME=value` and `export NAME=value` words, and `$NAME`,
// `${NAME}`, `~` and `$(mktemp …)` in a word. A command substitution other than
// mktemp is left as it is, so it names no temp path.
function expand(word, vars, home) {
  return word
    .replace(/\$\(\s*mktemp\b[^)]*\)|`\s*mktemp\b[^`]*`/g, '/tmp/mktemp')
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (all, a, b) => vars[a || b] ?? all)
    .replace(/^~(?=\/|$)/, home || '~')
}

function commands(command, env) {
  const vars = { TMPDIR: env.TMPDIR || '/tmp', HOME: env.HOME || '' }
  const list = [[]]
  for (const word of words(command)) {
    if (word === ';') { list.push([]); continue }
    const current = list.at(-1)
    const assign = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(word)
    if (assign && (current.length === 0 || (current.length === 1 && current[0] === 'export'))) {
      vars[assign[1]] = expand(assign[2], vars, vars.HOME)
      if (current[0] === 'export') current.length = 0
      continue
    }
    current.push(expand(word, vars, vars.HOME))
  }
  return list.filter(words => words.length)
}

const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path'])
const WORKTREE_ADD_VALUE_OPTIONS = new Set(['-b', '-B', '--reason'])

/** The path `git worktree add` creates in one command's words, resolved, or null. */
function worktreeAddPath(argv, cwd) {
  let i = 0
  if (path.basename(argv[0] || '') !== 'git') return null
  let dir = cwd
  for (i++; i < argv.length && argv[i].startsWith('-'); i++) {
    if (argv[i] === '-C') dir = path.resolve(dir, argv[i + 1] || '.')
    if (GIT_VALUE_OPTIONS.has(argv[i])) i++
  }
  if (argv[i] !== 'worktree' || argv[i + 1] !== 'add') return null
  for (i += 2; i < argv.length; i++) {
    if (argv[i] === '--') { i++; break }
    if (!argv[i].startsWith('-')) break
    if (WORKTREE_ADD_VALUE_OPTIONS.has(argv[i])) i++
  }
  return argv[i] ? path.resolve(dir, argv[i]) : null
}

/** What one command's words write: `{ file, sources }` for each target. */
function shellWrites(argv, cwd) {
  const writes = []
  for (let i = 0; i < argv.length - 1; i++) if (argv[i] === '>') writes.push({ file: path.resolve(cwd, argv[i + 1]), sources: [] })
  const plain = argv.filter((word, i) => word !== '>' && word !== '<' && argv[i - 1] !== '>' && argv[i - 1] !== '<')
  const program = path.basename(plain[0] || '')
  const args = plain.slice(1).filter(word => !word.startsWith('-'))
  if (program === 'tee') for (const file of args) writes.push({ file: path.resolve(cwd, file), sources: [] })
  if (['cp', 'mv', 'install', 'rsync'].includes(program) && args.length >= 2) {
    const destination = path.resolve(cwd, args.at(-1))
    writes.push({ file: destination, sources: args.slice(0, -1).map(source => path.resolve(cwd, source)) })
  }
  return writes
}

// ---- The decision ---------------------------------------------------------

function refusal(what, file, root) {
  return `Temp guard: work is never written in a temp directory, where the system deletes it on its own schedule. `
    + `Refused: ${what} at ${file}, which is under ${root}. ${TEMP_GUARD_ROUTE}`
}

/**
 * The verdict for one tool call: `{ allow: true }` or `{ allow: false, reason }`.
 * `shellTools` names the harnesses' shell tools; `repoRootOf(path)` names the
 * git working tree holding a path, or null.
 */
export function decideTempWork({ toolName, toolInput = {}, cwd = process.cwd(), env = process.env, shellTools = [], repoRootOf = () => null }) {
  const tmpdir = env.TMPDIR || ''
  const checkFile = (file, sources = []) => {
    const root = tempRootOf(file, { tmpdir })
    if (!root || isRuntimePath(file)) return null
    const own = workFileKind(file, { repoRootOf })
    if (own) return refusal(own, file, root)
    for (const source of sources) {
      const kind = workFileKind(source, { repoRootOf })
      if (kind) return refusal(`${kind.replace(/ in the git working tree .*$/, '')} copied from ${source}`, file, root)
    }
    return null
  }
  for (const target of fileWriteTargets(toolName, toolInput)) {
    const reason = checkFile(path.resolve(cwd || '/', target))
    if (reason) return { allow: false, reason }
  }
  if (shellTools.includes(toolName)) {
    const raw = toolInput?.command ?? toolInput?.CommandLine ?? toolInput?.cmd ?? ''
    const command = Array.isArray(raw) ? raw.join(' ') : typeof raw === 'string' ? raw : ''
    const dir = toolInput?.workdir || toolInput?.Cwd || cwd || '/'
    for (const argv of commands(command, env)) {
      const worktree = worktreeAddPath(argv, dir)
      const root = worktree && tempRootOf(worktree, { tmpdir })
      if (root) return { allow: false, reason: refusal('a git worktree', worktree, root) }
      for (const write of shellWrites(argv, dir)) {
        const reason = checkFile(write.file, write.sources)
        if (reason) return { allow: false, reason }
      }
    }
  }
  return { allow: true }
}
