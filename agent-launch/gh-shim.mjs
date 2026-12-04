// gh for fenced agent shells, run by agent-launch/fence-bin/gh when
// TLDA_FENCED_SHELL=1: resolves the repository owner the command acts on,
// mints a short-lived installation token of the agent App assigned to that
// owner (shared/github-app.mjs), and runs the real gh with it in GH_TOKEN.
// The token travels only in the child's environment, never in argv or output.
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { constants as osConstants } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { appForOwner, githubOwner, installationToken, OWNER_APPS } from '../shared/github-app.mjs'

export const SHIM_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fence-bin')
const SHIM = path.join(SHIM_DIR, 'gh')

function repoOwner(value) {
  // gh accepts OWNER/REPO, HOST/OWNER/REPO and URLs.
  return githubOwner(String(value || '').replace(/^github\.com\//i, ''))
}

function flagValue(args, short, long) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') break
    if (arg === short || arg === long) return args[i + 1]
    if (arg.startsWith(`${long}=`)) return arg.slice(long.length + 1)
    if (short && arg.startsWith(short) && arg.length > short.length) return arg.slice(short.length)
  }
  return null
}

const API_VALUE_FLAGS = new Set([
  '-X', '--method', '-H', '--header', '-f', '--raw-field', '-F', '--field',
  '-q', '--jq', '-t', '--template', '--input', '--cache', '-p', '--preview',
  '--hostname', '-R', '--repo',
])

// `gh repo <subcommand>` value-taking flags, scoped per subcommand because
// flags like `--source` take a path on `create`/`sync` and are boolean on `list`.
const REPO_SUBCOMMAND_VALUE_FLAGS = {
  archive: new Set(),
  clone: new Set(),
  create: new Set([
    '-d', '--description', '-g', '--gitignore', '-h', '--homepage',
    '-l', '--license', '-p', '--template', '-r', '--remote', '-s', '--source', '-t', '--team',
  ]),
  delete: new Set(),
  edit: new Set([
    '-d', '--description', '-h', '--homepage', '--default-branch',
    '--add-topic', '--remove-topic', '--visibility',
  ]),
  fork: new Set(['--fork-name', '--org', '--remote-name']),
  list: new Set([
    '-L', '--limit', '-l', '--language', '--topic', '--visibility',
    '--json', '-q', '--jq', '-t', '--template',
  ]),
  'set-default': new Set(),
  sync: new Set(['-b', '--branch', '-s', '--source']),
  unarchive: new Set(),
  view: new Set(['-b', '--branch', '-q', '--jq', '-t', '--template', '--json']),
}

function firstPositional(tokens, valueFlags, { afterDoubleDash = true } = {}) {
  for (let i = 0; i < tokens.length; i++) {
    const arg = tokens[i]
    if (arg === '--') return afterDoubleDash ? (tokens[i + 1] ?? null) : null
    if (arg.startsWith('-')) {
      if (!arg.includes('=') && valueFlags.has(arg)) i++
      continue
    }
    return arg
  }
  return null
}

function apiOwner(args) {
  const at = args.indexOf('api')
  if (at < 0) return null
  const endpoint = firstPositional(args.slice(at + 1), API_VALUE_FLAGS)
  const match = String(endpoint || '').match(/^\/?(?:repos|orgs|users)\/([^/{}?]+)/)
  return match ? match[1] : null
}

function repoSubcommandOwner(args) {
  const at = args.indexOf('repo')
  if (at < 0) return null
  const sub = args[at + 1]
  if (!sub || !Object.hasOwn(REPO_SUBCOMMAND_VALUE_FLAGS, sub)) return null
  const rest = args.slice(at + 2)
  const flags = REPO_SUBCOMMAND_VALUE_FLAGS[sub]
  if (sub === 'fork') {
    const org = flagValue(rest, null, '--org')
    if (org) return githubOwner(org)
  }
  const target = firstPositional(rest, flags, { afterDoubleDash: sub !== 'clone' })
  if (!target) return null
  if (sub === 'list') return target.includes('/') ? null : githubOwner(target)
  // Bare repo names (e.g. `gh repo create my-repo`) carry no owner.
  if (!/[/:]/.test(target)) return null
  return repoOwner(target)
}

// The remote gh itself would pick: one marked by `gh repo set-default`, else
// upstream, github, origin, then any other remote on github.com.
function remoteOwner(cwd, run) {
  const git = (...args) => {
    const result = run('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    return result.status === 0 ? String(result.stdout) : ''
  }
  const urls = new Map()
  for (const line of git('config', '--get-regexp', '^remote\\..*\\.url$').split('\n')) {
    const match = line.match(/^remote\.(.+)\.url (.+)$/)
    if (match) urls.set(match[1], match[2])
  }
  const resolved = git('config', '--get-regexp', '^remote\\..*\\.gh-resolved$').split('\n')
    .map(line => line.match(/^remote\.(.+)\.gh-resolved (.+)$/)).find(Boolean)
  const order = [
    ...(resolved ? [resolved[1]] : []),
    'upstream', 'github', 'origin', ...urls.keys(),
  ]
  for (const name of order) {
    const owner = urls.has(name) ? githubOwner(urls.get(name)) : null
    if (owner) return owner
  }
  return null
}

export function commandOwner(args, { env = process.env, cwd = process.cwd(), run = spawnSync } = {}) {
  const explicit = flagValue(args, '-R', '--repo') ?? env.GH_REPO
  if (explicit) return repoOwner(explicit)
  return apiOwner(args) || repoSubcommandOwner(args) || remoteOwner(cwd, run)
}

// The first gh on PATH that is not this shim, by file identity, so a symlink
// to the shim (~/.claude/bin/gh) is skipped too.
export function realGh(env = process.env) {
  const shim = fs.realpathSync(SHIM)
  for (const dir of String(env.PATH || '').split(path.delimiter)) {
    if (!dir) continue
    const candidate = path.join(dir, 'gh')
    try {
      if (fs.realpathSync(candidate) === shim) continue
      fs.accessSync(candidate, fs.constants.X_OK)
      return candidate
    } catch (error) {
      // A PATH entry without an executable gh is the ordinary case; keep looking.
      if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes(error.code)) throw error
    }
  }
  return null
}

export async function main(args, { env = process.env, cwd = process.cwd(), run = spawnSync, mint = installationToken, stderr = process.stderr } = {}) {
  const gh = realGh(env)
  if (!gh) {
    stderr.write(`gh shim: no gh executable on PATH besides this shim (${SHIM_DIR}). PATH=${env.PATH || ''}\n`)
    return 127
  }
  const childEnv = { ...env }
  if (env.TLDA_FENCED_SHELL === '1' && !env.GH_TOKEN && !env.GITHUB_TOKEN) {
    const owner = commandOwner(args, { env, cwd, run })
    if (owner && appForOwner(owner)) {
      try {
        childEnv.GH_TOKEN = (await mint(owner)).token
      } catch (error) {
        stderr.write(`gh shim: no token for owner ${owner}: ${error.message}\n`)
        return 1
      }
    } else if (owner) {
      stderr.write(`gh shim: owner ${owner} has no agent GitHub App (assigned owners: ${Object.keys(OWNER_APPS).join(', ')}); running gh without a token.\n`)
    }
  }
  const result = run(gh, args, { stdio: 'inherit', env: childEnv })
  if (result.error) {
    stderr.write(`gh shim: could not run ${gh}: ${result.error.message}\n`)
    return 127
  }
  if (result.signal) return 128 + (osConstants.signals[result.signal] || 0)
  return result.status ?? 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2))
}
