import fs from 'fs'
import os from 'os'
import path from 'path'
import { createHash, randomUUID } from 'crypto'
import { execFileSync } from 'child_process'
import { fileURLToPath } from 'url'
import { harnessStateWriteRoots } from './harness-state-roots.mjs'
import { stripRunner } from './permissions.mjs'
import { SHIM_DIR } from './gh-shim.mjs'

const FENCE_TEMP_ROOTS = [
  '/tmp',
  '/tmp/**',
  '/private/tmp',
  '/private/tmp/**',
  '/var/folders/*/*/T',
  '/var/folders/*/*/T/**',
  '/private/var/folders/*/*/T',
  '/private/var/folders/*/*/T/**',
]

const FENCE_AGENT_WRITE_ROOTS = [
  ...FENCE_TEMP_ROOTS,
  '/tmp/tlda-fence-env',
  '/tmp/tlda-fence-env/**',
  '/tmp/tlda-pw-runtime',
  '/tmp/tlda-pw-runtime/**',
  '/private/tmp/tlda-pw-runtime',
  '/private/tmp/tlda-pw-runtime/**',
  '/tmp/tlda-pw-sockets',
  '/tmp/tlda-pw-sockets/**',
  '/private/tmp/tlda-pw-sockets',
  '/private/tmp/tlda-pw-sockets/**',
  '~/.config/tlda/dev-worktree',
  '~/.config/tlda/dev-worktree/**',
  '~/.config/tlda/dev-server',
  '~/.config/tlda/dev-server/**',
  // The MCP durable fleet outbox. login() enqueues into this SQLite file BEFORE
  // it can reach the server, so a fenced agent that cannot write it never claims
  // its shell: it sits at `status: shell` forever with a working MCP, and the
  // only place the failure appears is the login tool's own return string.
  // Prefix glob on purpose — fleetTransportOutboxPath() derives one file per
  // agent id, plus SQLite's -wal/-shm/-journal siblings. Naming one exact
  // filename is what rotted: the allowlist still said `mcp-fleet-transport.sqlite`
  // after 1ce0f003 (2026-07-24) split the outbox per agent.
  '~/.config/tlda/mcp-fleet-transport*',
  '~/Library/Application Support/Google/Chrome for Testing',
  '~/Library/Application Support/Google/Chrome for Testing/**',
  '~/Library/Caches/ms-playwright',
  '~/Library/Caches/ms-playwright/**',
  // Quarto's user cache. Its Sass stage opens `sass/sass.kv` for WRITE even on a
  // cache hit, so an unwritable path fails the whole render rather than degrading
  // to a recompile: measured 2026-10-02, `quarto render` on a themed deck died at
  // the Sass stage under the `wd` grant while the session cache under TMPDIR was
  // fine. The workaround an agent reaches for is a fake `HOME`, which silently
  // relocates every other HOME-derived path with it — R libraries, deno, git
  // config — so the cache is granted here instead of being routed around.
  '~/Library/Caches/quarto',
  '~/Library/Caches/quarto/**',
  '~/Library/Application Support/Chromium',
  '~/Library/Application Support/Chromium/**',
  '~/Library/Application Support/Crashpad',
  '~/Library/Application Support/Crashpad/**',
  '/private/var/folders/*/*/T/xcrun_db*',
  '/var/folders/*/*/T/xcrun_db*',
  '~/.cache/**',
  '~/.codex/**',
  '~/.claude*',
  '~/.claude/**',
  '~/work/dot-claude-memory',
  '~/work/dot-claude-memory/**',
  '~/.opencode/**',
  '~/.cursor/**',
  '~/.local/state/**',
  '~/.local/share/**',
  '~/.npm/_cacache',
  '~/.npm/_npx',
  '~/.zcompdump*',
]
// Skip's fleet policy is broad write with narrow denies: fleet event 811370
// says agents write everything except chat. Chat is SQLite, so the filesystem
// fence denies the DB and sidecar files directly while normal chat still goes
// through the server.
const FENCE_BROAD_WRITE_ROOTS = ['/']
const FENCE_AGENT_READ_ROOTS = [
  ...FENCE_TEMP_ROOTS,
  '/tmp/tlda-fence-env',
  '/tmp/tlda-fence-env/**',
  '/tmp/tlda-pw-runtime',
  '/tmp/tlda-pw-runtime/**',
  '/private/tmp/tlda-pw-runtime',
  '/private/tmp/tlda-pw-runtime/**',
  '/tmp/tlda-pw-sockets',
  '/tmp/tlda-pw-sockets/**',
  '/private/tmp/tlda-pw-sockets',
  '/private/tmp/tlda-pw-sockets/**',
  '~/.config/tlda/dev-worktree',
  '~/.config/tlda/dev-worktree/**',
  // Paired with the same entry in FENCE_AGENT_WRITE_ROOTS — SQLite reads the
  // outbox it writes, so granting only write would leave login broken.
  '~/.config/tlda/mcp-fleet-transport*',
  '~/Library/Application Support/Google/Chrome for Testing',
  '~/Library/Application Support/Google/Chrome for Testing/**',
  '~/Library/Caches/ms-playwright',
  '~/Library/Caches/ms-playwright/**',
  // Paired with the same entry in FENCE_AGENT_WRITE_ROOTS.
  '~/Library/Caches/quarto',
  '~/Library/Caches/quarto/**',
  '~/Library/Application Support/Chromium',
  '~/Library/Application Support/Chromium/**',
  '~/Library/Application Support/Crashpad',
  '~/Library/Application Support/Crashpad/**',
  '/private/var/folders/*/*/T/xcrun_db*',
  '/var/folders/*/*/T/xcrun_db*',
  '~/.codex',
  '~/.claude',
  '~/.claude/**',
  '~/.claude.json',
  '~/.config/tlda',
  '~/.config/tlda/**',
  '~/.config/fence',
  '~/Library/Preferences',
]
const FENCE_SECRET_PATTERNS = [
  '~/.ssh/id_*', '~/.ssh/*.key', '~/.ssh/*.pem', '~/.ssh/*.p12', '~/.ssh/*.pfx',
  '~/.gnupg/private-keys-v1.d/**', '~/.gnupg/secring.gpg',
  '~/.aws/credentials', '~/.aws/credentials.*', '~/.aws/sso/cache/*.json',
  '~/.config/gcloud/application_default_credentials.json',
  '~/.config/gcloud/credentials.db',
  '~/.config/gcloud/access_tokens.db',
  '~/.config/gcloud/legacy_credentials/**/adc.json',
  '~/.kube/config', '~/.docker/config.json',
  '~/.pypirc', '~/.netrc', '~/.git-credentials',
  '~/.cargo/credentials', '~/.cargo/credentials.toml',
  '**/.env',
  '**/.env.local',
  '**/.env.*.local',
  '**/.env.development',
  '**/.env.production',
  '**/.env.staging',
  '**/.env.test',
]
// Name-only secret patterns do not apply under the temp roots: agents create,
// read and delete `.env` there freely (tests write disposable
// `.env` files). Located secrets
// and the credentials tree are outside temp and stay denied everywhere.
function isNameOnlyPattern(pattern) {
  return String(pattern).startsWith('**/')
}
const FENCE_DENY_READ = [...FENCE_SECRET_PATTERNS]
const FENCE_DENY_WRITE = [
  ...FENCE_SECRET_PATTERNS,
]
// Deliberate removal, not tidy-up: bare `**/.git` was void by emitter bug
// (PCRE group in ERE output) and the ERE fix would silently start enforcing
// it — refusing `git worktree add`, `init` and `clone` at `.git` creation,
// measured on the Air walk 2026-09-27. That would ship one third of the git
// posture as a side effect of a secrets repair; the posture is one pending
// decision of Skip's (fence-p3-decision.md), so the bare rule stays out until
// he rules. `**/.git` is now void by removal rather than by emitter bug —
// identical from the outside, intended rather than accidental.
const FENCE_GIT_READONLY_DENY = ['**/.git/**', '**/.git/worktrees/**']
const FENCE_COMMAND_DENY = []
const FENCE_CODE_ALLOWED_DOMAINS = [
  'api.openai.com', 'chatgpt.com', '*.chatgpt.com', '*.anthropic.com',
  'api.githubcopilot.com', 'generativelanguage.googleapis.com', 'api.mistral.ai',
  'api.cohere.ai', 'api.together.xyz', 'openrouter.ai', 'api.morphllm.com',
  '*.amazonaws.com', 'opencode.ai', 'api.opencode.ai', 'ampcode.com',
  '*.ampcode.com', '*.factory.ai', 'api.workos.com', '*.cursor.sh',
  'data.charm.land', 'catwalk.charm.sh', '*.githubcopilot.com', 'github.com',
  'api.github.com', 'raw.githubusercontent.com', 'codeload.github.com',
  'objects.githubusercontent.com', 'release-assets.githubusercontent.com',
  'gitlab.com', 'registry.npmjs.org', '*.npmjs.org', 'registry.yarnpkg.com',
  'pypi.org', 'files.pythonhosted.org', 'crates.io', 'static.crates.io',
  'index.crates.io', 'proxy.golang.org', 'sum.golang.org', 'formulae.brew.sh',
  'models.dev',
]
const TLDA_PW_SOCKETS_ROOT = '/tmp/tlda-pw-sockets'
const TLDA_PW_RUNTIME_ROOT = '/tmp/tlda-pw-runtime'
const TLDA_PW_SOCKETS_REAL_ROOT = '/private/tmp/tlda-pw-sockets'
const TLDA_PW_RUNTIME_REAL_ROOT = '/private/tmp/tlda-pw-runtime'
const TLDA_FENCE_TMP_ROOT = '/tmp/tlda-fence-env'
const CHROME_FOR_TESTING_MACH_SERVICES = [
  'com.google.chrome.for.testing.MachPortRendezvousServer.*',
  'com.google.ChromeForTesting.MachPortRendezvousServer.*',
  'org.chromium.crashpad.child_port_handshake.*',
  'org.chromium.Chromium.MachPortRendezvousServer.*',
]

function sq(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

function expandUser(value) {
  const str = String(value || '')
  if (str === '~') return os.homedir()
  if (str.startsWith('~/')) return path.join(os.homedir(), str.slice(2))
  return str
}

function expandPathPattern(value) {
  const expanded = expandUser(value)
  return /[*?[\]]/.test(expanded) ? expanded : path.resolve(expanded)
}

function uniqueSorted(values) {
  return [...new Set(values.filter(Boolean))].sort()
}

function hasGitWriteRoot(policy) {
  return (policy.write_roots || []).some((root) => path.basename(path.normalize(String(root))) === '.git')
}

function apiHost(api) {
  try {
    return new URL(api).hostname
  } catch {
    return null
  }
}

function apiNeedsLocalOutbound(dnsAlias) {
  if (!dnsAlias?.address) return false
  const addr = dnsAlias.address
  return addr === 'localhost'
    || addr.startsWith('127.')
    || addr.startsWith('10.')
    || addr.startsWith('192.168.')
    || /^172\.(1[6-9]|2\d|3[0-1])\./.test(addr)
    || /^169\.254\./.test(addr)
    || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(addr)
}

export function fenceSettings(policy, { api, dnsAlias, env = process.env } = {}) {
  const emptyPermission = policy.empty === true
  // Match the reader's CONFIG_DIR, including a relative override in the
  // launched workspace. Only the reader's own state is infrastructure: its
  // capture caches, and the rehearse/attend state it keeps beside them.
  const configDir = path.resolve(policy.workspace || process.cwd(), env.TLDA_CONFIG_DIR || path.join(os.homedir(), '.config', 'tlda'))
  const deckArtifacts = path.join(configDir, 'deck-capture-artifacts')
  const docViewArtifacts = path.join(configDir, 'document-view-artifacts')
  const deckRehearsals = path.join(configDir, 'deck-rehearsals')
  const allowRead = uniqueSorted([...(policy.read_roots || []), ...(emptyPermission ? [] : FENCE_AGENT_READ_ROOTS)].map(expandPathPattern))
  const broadWriteRoots = []
  const allowWrite = uniqueSorted([
    ...(policy.write_roots || []),
    ...harnessStateWriteRoots(env),
    ...(emptyPermission ? [] : FENCE_AGENT_WRITE_ROOTS),
    ...(emptyPermission ? [] : [
      deckArtifacts,
      `${deckArtifacts}/**`,
      docViewArtifacts,
      `${docViewArtifacts}/**`,
      deckRehearsals,
      `${deckRehearsals}/**`,
      path.join(configDir, 'deck-capture.*.json'),
      path.join(configDir, 'document-view.*.json'),
    ]),
    ...(emptyPermission ? [] : broadWriteRoots),
  ].map(expandPathPattern))
  const denyRead = [...FENCE_DENY_READ, ...(policy.deny_read_roots || [])]
  const denyWrite = [...FENCE_DENY_WRITE, ...(policy.deny_write_roots || [])]
  // Grant-carried read exceptions ride through untouched: the seatbelt emitter
  // validates (exact absolute literal, globs refused) and renders them last.
  const readExceptions = uniqueSorted((policy.read_exceptions || []).map(expandPathPattern))
  if (String(policy.git || 'read') !== 'write' && !hasGitWriteRoot(policy)) denyWrite.push(...FENCE_GIT_READONLY_DENY)
  const allowedDomains = ['*']
  const localOutbound = apiNeedsLocalOutbound(dnsAlias)
  const allowUnixSockets = emptyPermission ? [] : [
    ...FENCE_TEMP_ROOTS,
    TLDA_PW_RUNTIME_ROOT,
    `${TLDA_PW_RUNTIME_ROOT}/**`,
    TLDA_PW_RUNTIME_REAL_ROOT,
    `${TLDA_PW_RUNTIME_REAL_ROOT}/**`,
    TLDA_PW_SOCKETS_ROOT,
    `${TLDA_PW_SOCKETS_ROOT}/**`,
    TLDA_PW_SOCKETS_REAL_ROOT,
    `${TLDA_PW_SOCKETS_REAL_ROOT}/**`,
  ]
  const machServices = emptyPermission ? [] : CHROME_FOR_TESTING_MACH_SERVICES
  return {
    allowPty: true,
    network: {
      allowedDomains,
      deniedDomains: [],
      allowLocalBinding: !!policy.network || localOutbound,
      allowLocalOutbound: !!policy.network || localOutbound,
      allowUnixSockets,
    },
    filesystem: {
      defaultDenyRead: emptyPermission,
      allowRead,
      denyRead,
      allowWrite,
      denyWrite,
      readExceptions,
      nameExempt: {
        roots: FENCE_TEMP_ROOTS,
        patterns: uniqueSorted([...FENCE_SECRET_PATTERNS, ...(policy.deny_read_roots || [])].filter(isNameOnlyPattern)),
      },
    },
    command: {
      deny: String(policy.git) === 'write' ? [] : FENCE_COMMAND_DENY,
      useDefaults: true,
    },
    macos: {
      mach: {
        lookup: machServices,
        register: machServices,
      },
    },
  }
}

export function writeFenceSettings(policy, opts = {}) {
  const settings = { ...fenceSettings(policy, opts), _tldaLease: stripRunner(policy) }
  const dir = path.join(os.tmpdir(), 'tlda-fence-leases')
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `${policy.harness}-permissions-${randomUUID().replace(/-/g, '')}.json`)
  fs.writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`)
  return file
}

export function writeFenceLease(policy) {
  const dir = path.join(os.tmpdir(), 'tlda-fence-leases')
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `${policy.harness}-permission-lease-${randomUUID().replace(/-/g, '')}.json`)
  fs.writeFileSync(file, `${JSON.stringify(stripRunner(policy), null, 2)}\n`)
  return file
}

function formatRunnerArg(arg, policy, cmd, files = {}) {
  const vals = {
    workspace: policy.workspace,
    permission_grant: JSON.stringify(policy.permission_grant),
    harness: policy.harness,
    model: policy.model || '',
    network: policy.network ? 'allow' : 'deny',
    git: String(policy.git),
    read_roots: (policy.read_roots || []).join(path.delimiter),
    write_roots: (policy.write_roots || []).join(path.delimiter),
    lease_file: files.leaseFile || '',
    settings_file: files.settingsFile || '',
    lease_json: files.leaseFile || '',
    cmd,
  }
  return String(arg).replace(/\{(\w+)\}/g, (_m, key) => vals[key] ?? '')
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// The global Git configuration of a fenced shell. It carries no personal
// settings, only the agent credential helpers: Overleaf from the machine's
// token file (fetch only; the helper withholds it from an unapproved push) and
// github.com from the agent App assigned to each repository owner. Helpers
// are named by absolute path into the launching release, like every other
// launch-time hook.
export function fenceGitConfig({ root = REPO_ROOT, node = 'node', home = os.homedir() } = {}) {
  const helper = (script, ...args) => {
    const command = `!${[node, path.join(root, 'bin', script), ...args].map(sq).join(' ')}`
    return `"${command.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
  }
  return [
    '[credential "https://git.overleaf.com"]',
    `\thelper = ${helper('git-credential-overleaf.mjs', '--token-file', path.join(home, '.config', 'tlda', 'credentials', 'overleaf', 'git-token'))}`,
    '\tusername = git',
    '[credential "https://github.com"]',
    `\thelper = ${helper('git-credential-github-app.mjs')}`,
    '\tuseHttpPath = true',
    '',
  ].join('\n')
}

// Content-addressed, so daemons launching from different releases never
// rewrite each other's file under a running agent.
function writeFenceGitConfig(content) {
  const file = path.join(TLDA_FENCE_TMP_ROOT, `gitconfig-${createHash('sha256').update(content).digest('hex').slice(0, 16)}`)
  try {
    if (fs.readFileSync(file, 'utf8') === content) return file
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const temporary = `${file}.${randomUUID()}`
  fs.writeFileSync(temporary, content, { mode: 0o644 })
  fs.renameSync(temporary, file)
  return file
}

export function fenceLaunchEnv({ env = process.env, existsSync = fs.existsSync, gitConfig = fenceGitConfig() } = {}) {
  const xdgConfig = path.join(TLDA_FENCE_TMP_ROOT, 'xdg')
  fs.mkdirSync(path.join(xdgConfig, 'git'), { recursive: true })
  fs.closeSync(fs.openSync(path.join(xdgConfig, 'git', 'ignore'), 'a'))
  const launchEnv = {
    TLDA_PERMISSION_GRANT: null,
    TLDA_PERMISSION_LEASE_FILE: null,
    TMPDIR: TLDA_FENCE_TMP_ROOT,
    GIT_CONFIG_GLOBAL: writeFenceGitConfig(gitConfig),
    GIT_CONFIG_NOSYSTEM: '1',
    XDG_CONFIG_HOME: xdgConfig,
    // Tells the gh shim it is in a fenced shell; elsewhere it runs gh untouched.
    TLDA_FENCED_SHELL: '1',
  }
  // The gh shim goes first so `gh` gets an agent App token.
  const homebrewGit = '/opt/homebrew/bin/git'
  launchEnv.PATH = [SHIM_DIR, ...(existsSync(homebrewGit) ? ['/opt/homebrew/bin'] : []), env.PATH || ''].join(':')
  return launchEnv
}

function fenceLogPath(policy) {
  const dir = path.join(os.tmpdir(), 'tlda-fence-logs')
  fs.mkdirSync(dir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const harness = String(policy.harness || 'agent').replace(/[^A-Za-z0-9_.-]/g, '_')
  return path.join(dir, `${stamp}-${harness}-permissions-${randomUUID().replace(/-/g, '')}.log`)
}

export function wrapSandboxCmd(cmd, policy, opts = {}) {
  // Fence stripped out (Skip's call, 2026-07-02): the sandbox wrapper
  // over-restricted every spawned agent — no `ps`, no `~/.fly`, no git
  // worktrees — and repeatedly blocked agents from doing real work, including
  // fixing the fence itself. Launch daemon-spawned agent commands UNWRAPPED by
  // default. SpawnDirect can opt into the real wrapper as the isolated testbed.
  if (!opts.enforce) return cmd
  if (!policy) return cmd
  const runner = policy.runner || {}
  const command = runner.command
  if (!command) throw new Error('sandbox runner command is required')
  const env = fenceLaunchEnv()
  env.TLDA_PERMISSION_GRANT = JSON.stringify(policy.permission_grant)
  const leaseFile = writeFenceLease(policy)
  env.TLDA_PERMISSION_LEASE_FILE = leaseFile
  const prefix = Object.entries(env).map(([k, v]) => `${k}=${sq(v)}`).join(' ')
  const innerCmd = `${prefix} ${cmd}`
  let wrapped
  if (path.basename(command) === 'fence' && !(runner.args || []).length) {
    const settings = writeFenceSettings(policy, opts)
    wrapped = [command, '--monitor', '--fence-log-file', fenceLogPath(policy), '--settings', settings, '--', runner.shell || 'zsh', '-lc', innerCmd].map(sq).join(' ')
  } else {
    const rawArgs = runner.args || []
    const settingsFile = rawArgs.some((arg) => String(arg).includes('{settings_file}'))
      ? writeFenceSettings(policy, opts)
      : ''
    const files = { leaseFile, settingsFile }
    const args = rawArgs.map((arg) => formatRunnerArg(arg, policy, innerCmd, files))
    const hasCmd = rawArgs.some((arg) => String(arg).includes('{cmd}'))
    const argv = [command, ...args]
    if (!hasCmd) argv.push('--', runner.shell || 'zsh', '-lc', innerCmd)
    wrapped = argv.map(sq).join(' ')
  }
  return `${prefix} /usr/bin/env -u xcrun_nocache ${wrapped}`
}

export function fenceAvailable(command = 'fence') {
  try {
    execFileSync('which', [command], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}
