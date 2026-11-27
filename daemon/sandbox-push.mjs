import { promises as fs } from 'node:fs'
import path from 'node:path'
import { homedir } from 'node:os'
import { createSign, randomUUID } from 'node:crypto'
import { execFile as execFileCb } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import lockfile from 'proper-lockfile'

const execFile = promisify(execFileCb)
const worker = fileURLToPath(import.meta.url)
const begin = '# BEGIN tlda sandbox branch push\n'
const end = '# END tlda sandbox branch push\n'
const git = async (cwd, args) => (await execFile('git', args, { cwd, encoding: 'utf8' })).stdout.trim()

async function gitValues(cwd, key) {
  try { return (await git(cwd, ['config', '--get-all', key])).split('\n') } catch (error) {
    if (error.code === 1) return []
    throw error
  }
}

// Match the actual push destination, never an owner substring or a fetch URL.
// SSH remotes use the same owner-matched App over HTTPS, without SSH-agent or
// personal credential-helper dependencies in a fenced commit process.
export function sandboxPushUrl(value) {
  const scp = /^git@github\.com:(.+)$/i.exec(value)
  let url
  try { url = new URL(scp ? `ssh://git@github.com/${scp[1]}` : value) } catch { return null }
  if (!['https:', 'ssh:'].includes(url.protocol) || url.hostname.toLowerCase() !== 'github.com'
    || url.port || url.search || url.hash || url.password
    || (url.username && (url.protocol !== 'ssh:' || url.username !== 'git'))) return null
  const match = /^\/tlda-sandbox\/([a-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(url.pathname)
  if (!match || ['.', '..'].includes(match[1])) return null
  return `https://github.com/tlda-sandbox/${match[1]}.git`
}

export async function sandboxPushRemotes(cwd) {
  const names = (await git(cwd, ['remote'])).split('\n').filter(Boolean)
  const remotes = []
  for (const name of names) {
    const urls = (await git(cwd, ['remote', 'get-url', '--push', '--all', name])).split('\n')
    const excludes = await gitValues(cwd, `remote.${name}.tldaSandboxPushExclude`)
    for (const url of new Set(urls.map(sandboxPushUrl).filter(Boolean))) remotes.push({ name, url, excludes })
  }
  return remotes
}

export function ownsBranch(ref, excludes) {
  return excludes.some(pattern => pattern.endsWith('*')
    ? ref.startsWith(pattern.slice(0, -1)) : ref === pattern)
}

const isBranchUpdate = ({ ref, commit }) => ref?.startsWith('refs/heads/')
  && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit) && !/^0+$/.test(commit)

export function branchUpdates(input) {
  return input.trim().split('\n').flatMap(line => {
    const [old, commit, ref] = line.trim().split(/\s+/)
    if (old === commit || !isBranchUpdate({ ref, commit })) return []
    return [{ ref, commit }]
  })
}

const quote = value => `'${value.replaceAll("'", "'\\''")}'`

export function hookBlock(event, workerPath = worker) {
  // Only native Git event capture stays in the foreground. Starting Node,
  // configuration discovery and all network work happen after detaching.
  // setsid also keeps an agent harness's process-group cleanup from reaping
  // the worker when its committing shell exits.
  const launch = `nohup python3 -c 'import os,sys; os.setsid(); os.execv(sys.argv[1], sys.argv[1:])' ${quote(process.execPath)} ${quote(workerPath)} push "$tlda_sandbox_common" >>"$tlda_sandbox_common/sandbox-push.log" 2>&1 &\n`
  const capture = `tlda_sandbox_common=$(git rev-parse --path-format=absolute --git-common-dir 2>&1) || {\n  printf '%s sandbox push could not resolve its Git directory in %s: %s\\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$PWD" "$tlda_sandbox_common" >&2\n  exit 0\n}\numask 077\n`
  const body = event === 'reference-transaction'
    ? `if [ "\${1:-}" = committed ]; then\n  tlda_sandbox_refs=$(cat)\n(\n${capture}printf '%s\\n' "$tlda_sandbox_refs" | ${launch}) || :\n  exec 0<<TLDA_SANDBOX_REFS\n$tlda_sandbox_refs\nTLDA_SANDBOX_REFS\n  unset tlda_sandbox_refs\nfi\n`
    : `(\n${capture}tlda_sandbox_ref=$(git symbolic-ref --quiet HEAD) || exit 0\ntlda_sandbox_commit=$(git rev-parse --verify "$tlda_sandbox_ref") || exit 0\nprintf '%040d %s %s\\n' 0 "$tlda_sandbox_commit" "$tlda_sandbox_ref" | ${launch}) || :\n`
  return begin + body + end
}

export function chainSandboxHook(source, event, workerPath = worker) {
  const start = source.indexOf(begin)
  if (start !== -1) {
    const finish = source.indexOf(end, start)
    if (finish === -1) throw new Error(`Incomplete sandbox push block in ${event}`)
    return source.slice(0, start) + hookBlock(event, workerPath) + source.slice(finish + end.length)
  }
  if (!/^#!\s*\/(?:bin\/(?:ba|da|k|z)?sh|usr\/bin\/env (?:ba|da|k|z)?sh)\s*\n/.test(source)) {
    throw new Error(`Cannot chain ${event}: existing hook is not a shell script; it was left unchanged`)
  }
  const newline = source.indexOf('\n') + 1
  return source.slice(0, newline) + hookBlock(event, workerPath) + source.slice(newline)
}

export async function installSandboxPush(cwd) {
  if (!(await sandboxPushRemotes(cwd)).length) return { installed: false }
  let [configured] = await gitValues(cwd, 'core.hooksPath')
  if (configured && !path.isAbsolute(configured)) {
    // A relative hooksPath resolves inside EACH worktree. Older guidance
    // branches lack these hooks entirely. Use its primary checkout's existing
    // hooks instead, so new worktrees inherit the same chain automatically.
    const worktrees = await git(cwd, ['worktree', 'list', '--porcelain'])
    const primary = worktrees.split('\n').find(line => line.startsWith('worktree '))?.slice(9)
    if (!primary) throw new Error(`Cannot resolve the primary checkout for ${cwd}`)
    configured = path.resolve(primary, configured)
    await git(cwd, ['config', '--local', 'core.hooksPath', configured])
  }
  const hooks = configured || await git(cwd, ['rev-parse', '--path-format=absolute', '--git-path', 'hooks'])
  await fs.mkdir(hooks, { recursive: true })
  for (const event of ['post-commit', 'reference-transaction']) {
    const file = path.join(hooks, event)
    let source = '#!/bin/sh\n'
    let mode = 0o755
    try {
      source = await fs.readFile(file, 'utf8')
      mode = (await fs.stat(file)).mode
      if (!(mode & 0o111)) throw new Error(`Cannot chain disabled hook ${file}; it was left unchanged`)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    const chained = chainSandboxHook(source, event)
    if (source === chained) continue
    const temporary = `${file}.${randomUUID()}`
    try {
      await fs.writeFile(temporary, chained, { mode })
      await fs.chmod(temporary, mode)
      await fs.rename(temporary, file)
    } finally { await fs.rm(temporary, { force: true }) }
  }
  return { installed: true, hooks }
}

async function installationToken() {
  const directory = process.env.TLDA_GITHUB_CREDENTIAL_DIR
    || path.join(homedir(), '.config/tlda/credentials/agents/github')
  const now = Math.floor(Date.now() / 1000)
  const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url')
  const appId = (await fs.readFile(path.join(directory, 'tlda-sandbox.app-id'), 'utf8')).trim()
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iat: now - 60, exp: now + 540, iss: appId })}`
  const key = await fs.readFile(path.join(directory, 'tlda-sandbox.pem'))
  const jwt = `${unsigned}.${createSign('RSA-SHA256').update(unsigned).sign(key).toString('base64url')}`
  const api = async (route, method = 'GET') => {
    const response = await fetch(`https://api.github.com${route}`, {
      method, signal: AbortSignal.timeout(30000),
      headers: { Authorization: `Bearer ${jwt}`, Accept: 'application/vnd.github+json' },
    })
    const data = await response.json()
    if (!response.ok) throw new Error(`GitHub ${method} ${route}: HTTP ${response.status}: ${data.message}`)
    return data
  }
  const installations = await api('/app/installations')
  const installation = installations.find(item => item.account?.login === 'tlda-sandbox')
  if (!installation) throw new Error('The sandbox App has no installation on tlda-sandbox')
  const result = await api(`/app/installations/${installation.id}/access_tokens`, 'POST')
  if (!result.token || result.permissions?.contents !== 'write') throw new Error('Sandbox App did not grant a token with contents:write')
  return result.token
}

function repositoryEnvironment() {
  const env = { ...process.env }
  // A hook inherits the committing command's repository/index overrides.
  // The detached worker uses the captured absolute common Git directory.
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_TRACE') || ['GIT_CURL_VERBOSE', 'GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE',
      'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_PREFIX'].includes(key)) delete env[key]
  }
  return env
}

function pushEnvironment(token) {
  const env = { ...repositoryEnvironment(), GIT_TERMINAL_PROMPT: '0' }
  let count = Number(env.GIT_CONFIG_COUNT || 0)
  if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid inherited Git configuration count')
  for (const [key, value] of [
    ['http.https://github.com/.extraHeader', `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`],
    ['http.https://github.com/.followRedirects', 'false'],
    ['credential.helper', ''],
  ]) {
    env[`GIT_CONFIG_KEY_${count}`] = key
    env[`GIT_CONFIG_VALUE_${count++}`] = value
  }
  env.GIT_CONFIG_COUNT = String(count)
  return env
}

async function pushBranches(common, updates) {
  let release
  while (!release) {
    try { release = await lockfile.lock(common, { lockfilePath: path.join(common, 'sandbox-push.lock') }) } catch (error) {
      // An active holder is the only reason to wait. A permanent filesystem
      // error must reach the failure log rather than retry forever.
      if (error.code !== 'ELOCKED') throw error
      await new Promise(resolve => setTimeout(resolve, 100))
    }
  }
  try { await pushLockedBranches(common, updates) } finally { await release() }
}

async function pushLockedBranches(common, updates) {
  const report = (state, target, detail = '') => console.log(JSON.stringify({
    observedAt: new Date().toISOString(), state, repository: common, ...target, detail,
  }))
  const targets = []
  // Remote discovery and exclusions happen after detaching, too. The commit
  // foreground captures only its immutable branch events, never configuration
  // discovery, credentials or network work.
  for (const remote of await sandboxPushRemotes(common)) {
    for (const update of new Map(updates.filter(isBranchUpdate).map(update => [update.ref, update])).values()) {
      const target = { remote: remote.name, url: remote.url, ...update }
      if (ownsBranch(update.ref, remote.excludes)) report('legacy-owned', target)
      else targets.push(target)
    }
  }
  if (!targets.length) return
  let env
  try { env = pushEnvironment(await installationToken()) } catch (error) {
    for (const target of targets) report('failed', target, `Authentication: ${error.message}`)
    return
  }
  for (let target of targets) {
    try {
      // Resolve after acquiring the repository lock and immediately before
      // pushing. A queued branch-creation or post-commit event may name an
      // older tip, or its branch may already have been removed.
      const current = await execFile('git', ['--git-dir', common, 'rev-parse', '--verify', '--quiet', target.ref], { encoding: 'utf8' })
      target = { ...target, commit: current.stdout.trim() }
    } catch (error) {
      if (error.code === 1) {
        report('skipped', target, 'The local branch was deleted before the queued push ran')
        continue
      }
      throw error
    }
    report('pushing', target)
    try {
      const result = await execFile('git', ['--git-dir', common, 'push', '--porcelain', target.url, `${target.commit}:${target.ref}`], {
        env, encoding: 'utf8', timeout: 60000,
      })
      report('pushed', target, result.stdout.trim())
    } catch (error) {
      const failure = `git push exited ${error.code ?? 'unknown'}; signal=${error.signal ?? 'none'}; stdout=${error.stdout?.trim() || '(none)'}; stderr=${error.stderr || error.message}`
      let observed
      try {
        const remote = await execFile('git', ['--git-dir', common, 'ls-remote', '--refs', target.url, target.ref], {
          env, encoding: 'utf8', timeout: 15000,
        })
        observed = remote.stdout.trim()
      } catch (confirmationError) {
        report('failed', target, `${failure}; remote-tip confirmation also failed: ${confirmationError.stderr || confirmationError.message}`)
        continue
      }
      if (observed === `${target.commit}\t${target.ref}`) {
        report('pushed', target, `Remote already at the requested commit, confirmed after rejection: ${failure}`)
      } else {
        report('failed', target, `${failure}; observed remote tip: ${observed || '(branch absent)'}`)
      }
    }
  }
}

// A project rename moves its work branch from `oldRef` to `newRef` locally
// (daemon/project-name-rename.mjs). Branch deletions are otherwise never
// pushed; this one is, because the rename made it. On each sandbox remote the
// new branch is pushed first, then the old one is deleted, but only when its
// remote tip is already in the new branch (so the deletion loses nothing),
// leased on that tip, and not excluded for another pusher.
async function followRename(common, oldRef, newRef) {
  const report = (state, target, detail = '') => console.log(JSON.stringify({
    observedAt: new Date().toISOString(), state, repository: common, operation: 'rename', ...target, detail,
  }))
  const local = async ref => {
    try { return (await execFile('git', ['--git-dir', common, 'rev-parse', '--verify', '--quiet', ref], { encoding: 'utf8' })).stdout.trim() }
    catch (error) { if (error.code === 1) return null; throw error }
  }
  const [oldLocal, newLocal] = [await local(oldRef), await local(newRef)]
  if (oldLocal || !newLocal) {
    report('skipped', { oldRef, newRef }, `The local rename is not finished: ${oldRef} is ${oldLocal || 'absent'} and ${newRef} is ${newLocal || 'absent'}`)
    return
  }
  const remotes = (await sandboxPushRemotes(common)).filter(remote => {
    if (!ownsBranch(oldRef, remote.excludes)) return true
    report('legacy-owned', { remote: remote.name, url: remote.url, oldRef, newRef })
    return false
  })
  if (!remotes.length) return
  await pushBranches(common, [{ ref: newRef, commit: newLocal }])
  let env
  try { env = pushEnvironment(await installationToken()) } catch (error) {
    for (const remote of remotes) report('failed', { remote: remote.name, url: remote.url, oldRef, newRef }, `Authentication: ${error.message}`)
    return
  }
  for (const remote of remotes) {
    const target = { remote: remote.name, url: remote.url, oldRef, newRef }
    try {
      const listed = (await execFile('git', ['--git-dir', common, 'ls-remote', '--refs', remote.url, oldRef], { env, encoding: 'utf8', timeout: 15000 })).stdout.trim()
      const remoteTip = listed.split('\t')[0] || null
      if (!remoteTip) { report('deleted', target, 'The remote has no old branch'); continue }
      const contained = await execFile('git', ['--git-dir', common, 'merge-base', '--is-ancestor', remoteTip, newRef], { encoding: 'utf8' })
        .then(() => true, () => false)
      if (!contained) {
        report('failed', target, `Kept: the remote's ${oldRef} is at ${remoteTip}, which ${newRef} (${newLocal}) does not contain`)
        continue
      }
      const result = await execFile('git', ['--git-dir', common, 'push', '--porcelain', `--force-with-lease=${oldRef}:${remoteTip}`, remote.url, `:${oldRef}`], { env, encoding: 'utf8', timeout: 60000 })
      report('deleted', target, result.stdout.trim())
    } catch (error) {
      report('failed', target, `git ${error.cmd?.includes(' push ') ? 'push' : 'command'} exited ${error.code ?? 'unknown'}; stdout=${error.stdout?.trim() || '(none)'}; stderr=${error.stderr || error.message}`)
    }
  }
}

// Start followRename detached, as the hooks start a push: the rename does
// not wait on GitHub. Its report lines go to the same sandbox-push.log.
export async function launchSandboxRename(cwd, oldRef, newRef, { spawnImpl = null } = {}) {
  if (!(await sandboxPushRemotes(cwd)).length) return { launched: false }
  const common = await git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  const { spawn } = await import('node:child_process')
  const log = await fs.open(path.join(common, 'sandbox-push.log'), 'a', 0o600)
  try {
    const child = (spawnImpl || spawn)(process.execPath, [worker, 'rename', common, oldRef, newRef], {
      detached: true, stdio: ['ignore', log.fd, log.fd], env: repositoryEnvironment(),
    })
    child.unref?.()
    return { launched: true, common, child }
  } finally { await log.close() }
}

if (process.argv[1] && path.resolve(process.argv[1]) === worker) {
  const [operation, ...args] = process.argv.slice(2)
  let updates = []
  try {
    if (operation === 'rename') {
      process.env = repositoryEnvironment()
      await followRename(...args)
    } else {
      if (operation !== 'push') throw new Error('Use install-sandbox-push.mjs to install the Git hooks')
      let input = ''
      for await (const part of process.stdin) input += part
      updates = branchUpdates(input)
      if (updates.length) {
        // Git exports worktree/index overrides to hooks. Repository discovery
        // below uses the captured common Git directory, even after a throwaway
        // worktree is removed, so those overrides must not redirect it.
        process.env = repositoryEnvironment()
        await pushBranches(args[0], updates)
      }
    }
  } catch (error) {
    console.error(JSON.stringify({ observedAt: new Date().toISOString(), state: 'failed', operation,
      repository: args[0], updates,
      detail: error.message }))
    process.exitCode = 1
  }
}
