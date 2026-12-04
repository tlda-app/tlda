/**
 * Shared configuration — single source of truth for server URL, tokens, and config loading.
 *
 * Every entry point (CLI, daemon, MCP server, bots, bridges) imports from here.
 * No more 6 independent implementations of getServerUrl() with different fallback chains.
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs'
import { randomBytes } from 'crypto'
import { parseDurationMs } from './inbox-attention.mjs'
import { join } from 'path'
import { homedir } from 'os'
import { parse as parseYaml, parseDocument, stringify as stringifyYaml } from 'yaml'
import { resolveStrictEnvironmentAuthority, validateServerConfigTopLevel } from './daemon-config-schema.mjs'
import { resolveRuntimeRootForEnv } from './runtime-root.mjs'
import { brokerYamlLines, writeNatsServerConf } from './broker-conf.mjs'

// Preview servers receive an isolated config directory from `tlda-dev serve`.
// Production keeps the normal shared location; previews must never mutate it.
const CONFIG_DIR = process.env.TLDA_CONFIG_DIR || join(homedir(), '.config', 'tlda')
export const DEFAULT_PORT = 5176

export { CONFIG_DIR }

const TLS_CERT_PATH = join(CONFIG_DIR, 'localhost+2.pem')
const TLS_KEY_PATH  = join(CONFIG_DIR, 'localhost+2-key.pem')
// Readability, not existence, decides TLS — the server's own rule
// (unified-server.mjs reads the pair and falls back to HTTP when it cannot).
// Under a secrets fence the pair exists but reads EACCES; existence here made
// every launcher probe https:// while the server it just started speaks http,
// so `tlda-dev serve` health-checked the wrong scheme and discarded its rig.
//
// Paths are parameters (defaulting to the pair) so the rule is testable
// without the pair's names: the agent fence denies writing *.pem at all.
export function tlsPairReadable(certPath = TLS_CERT_PATH, keyPath = TLS_KEY_PATH) {
  try { readFileSync(certPath); readFileSync(keyPath); return true }
  catch { return false }
}
export const hasTls = tlsPairReadable()

export const TLS_CA_PATH = join(homedir(), 'Library/Application Support/mkcert/rootCA.pem')

// When TLS is enabled with mkcert, Node's built-in fetch won't trust the CA
// unless NODE_EXTRA_CA_CERTS was set before the process started. Since we only
// connect to our own localhost server, disabling cert validation is safe here.
if (hasTls && !process.env.NODE_EXTRA_CA_CERTS) {
  const origEmit = process.emit
  process.emit = function (name, data, ...args) {
    if (name === 'warning' && typeof data === 'object' && data.name === 'Warning' &&
        data.message?.includes('NODE_TLS_REJECT_UNAUTHORIZED')) return false
    return origEmit.call(this, name, data, ...args)
  }
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
}

/**
 * THE config resolver — single source of truth for "what does this instance
 * talk to." There is exactly one selection rule and one derivation; outside this
 * function nothing computes or branches on config.
 *
 * Model (git-style): daemon.yaml `environments.values` is a map of named
 * environments, each a COMPLETE { database, store, licenseKey }.
 * `environments.default` names the active one unless TLDA_ENV overrides it.
 * That single selector is the only choice.
 *
 *   database — fleet/chat/registry/agents (the one global event store)
 *   store    — shapes + doc assets sync (per-room/per-doc state)
 *   licenseKey — tldraw license ("" = explicitly unlicensed, written out)
 *
 * NO fallbacks: a missing config name or any missing field THROWS. There are no
 * legacy flat keys, no localhost default, no per-axis env overrides. A bad config
 * fails loud at startup instead of silently guessing — that unpredictability is
 * exactly what this design exists to remove.
 *
 * Returns the fully-derived config: http+ws forms computed once for each axis.
 */
function _httpForm(u) { return u.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:').replace(/\/+$/, '') }
function _wsForm(u) { return u.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:').replace(/\/+$/, '') }
function isRecord(value) { return !!value && typeof value === 'object' && !Array.isArray(value) }

const DAEMON_FILE = join(CONFIG_DIR, 'daemon.yaml')
const SERVER_FILE = join(CONFIG_DIR, 'server.yaml')
const CLI_FILE = join(CONFIG_DIR, 'cli.yaml')

/**
 * A missing config file means a fresh install, not a corrupt one — the only
 * thing wrong is that nobody has created it yet. Name the command that creates
 * it, so someone who has never read the README is one line from unblocked
 * instead of staring at the path of a file they have never heard of.
 *
 * This does NOT weaken the rule above: the load still throws, and nothing here
 * guesses a default. It only makes the failure say what to do next.
 */
function missingConfigError(file) {
  return new Error(`tlda config: ${file} not found — run \`tlda config init\` to create a starter config`)
}

function loadDaemonYaml() {
  if (!existsSync(DAEMON_FILE)) throw missingConfigError(DAEMON_FILE)
  try {
    return parseYaml(readFileSync(DAEMON_FILE, 'utf8')) || {}
  } catch (e) {
    throw new Error(`daemon.yaml is malformed: ${e.message}`)
  }
}

export function loadServerConfig() {
  if (!existsSync(SERVER_FILE)) throw missingConfigError(SERVER_FILE)
  try {
    return validateServerConfigTopLevel(parseYaml(readFileSync(SERVER_FILE, 'utf8')) || {}, 'server.yaml')
  } catch (e) {
    throw new Error(`server.yaml is malformed: ${e.message}`)
  }
}

export function loadCliConfig() {
  if (!existsSync(CLI_FILE)) return {}
  const value = parseYaml(readFileSync(CLI_FILE, 'utf8')) || {}
  return validateCliConfig(value)
}

export function validateCliConfig(value = {}) {
  if (!isRecord(value)) throw new Error('cli.yaml must be an object')
  const extra = Object.keys(value).filter(key => !['browser', 'classSites'].includes(key))
  if (extra.length) throw new Error(`cli.yaml supports only browser and classSites; unknown key(s): ${extra.join(', ')}`)
  if (value.browser !== undefined && typeof value.browser !== 'string') throw new Error('cli.yaml browser must be a string')
  if (value.classSites !== undefined) {
    if (!isRecord(value.classSites)) throw new Error('cli.yaml classSites must map project names to publication settings')
    for (const [name, site] of Object.entries(value.classSites)) {
      if (!name.trim() || !isRecord(site)) throw new Error('Each classSites entry must name a project and its publication settings')
      const unsupported = Object.keys(site).filter(key => !['checkout', 'subdirectory', 'from'].includes(key))
      if (unsupported.length) throw new Error(`cli.yaml classSites.${name} has unsupported fields: ${unsupported.join(', ')}`)
      for (const [field, text] of Object.entries(site)) {
        if (typeof text !== 'string' || !text.trim()) throw new Error(`cli.yaml classSites.${name}.${field} must be a nonempty string`)
      }
    }
  }
  return value
}

export function saveCliConfig(value = {}) {
  const config = validateCliConfig(value)
  if (!existsSync(CONFIG_DIR)) mkdirSync(CONFIG_DIR, { recursive: true })
  writeFileSync(CLI_FILE, Object.keys(config).length ? stringifyYaml(config) : '')
}

/**
 * The starter config a fresh install needs. Everything a first run reads has to
 * be here: `environments` (a COMPLETE entry, since partial entries throw) and
 * `statusScanSeconds` (read at fleet-daemon module load, so the daemon dies
 * without it). Both point at this machine, which is the only thing a new user
 * has — remote environments are something they add later, by name.
 *
 * `licenseKey: ""` is the documented "explicitly unlicensed" value, not a
 * placeholder to fill in.
 */
/**
 * The model a fresh install's daemon.yaml selects by default. One constant so it
 * is changed in one place; it must name an alias in the starter list below.
 */
export const STARTER_DEFAULT_MODEL = 'sonnet'

const STARTER_DAEMON_YAML = `# tlda daemon settings.
#
# Models tlda can launch through the installed Claude Code, Codex, and Goose
# harnesses. The app checks which harnesses are installed and authenticated on
# this machine before offering their models.
models:
  default: ${STARTER_DEFAULT_MODEL}
  values:
    opus:
      id: claude-opus-5
      harness:
        kind: claude
        required:
          - "--dangerously-load-development-channels server:tlda"
          - "--dangerously-skip-permissions"
        preferences: []
        controls: true
      options:
        effort:
          default: medium
          values:
            low: {}
            medium: {}
            high: {}
    sonnet:
      id: sonnet
      harness:
        kind: claude
        required:
          - "--dangerously-load-development-channels server:tlda"
          - "--dangerously-skip-permissions"
        preferences: []
        controls: true
    haiku:
      id: haiku
      harness:
        kind: claude
        required:
          - "--dangerously-load-development-channels server:tlda"
          - "--dangerously-skip-permissions"
        preferences: []
        controls: true
    fable:
      id: fable
      harness:
        kind: claude
        required:
          - "--dangerously-load-development-channels server:tlda"
          - "--dangerously-skip-permissions"
        preferences: []
        controls: true
    gpt:
      id: gpt-5.5
      harness:
        kind: codex
        required:
          - "--dangerously-bypass-approvals-and-sandbox"
        preferences: []
        controls: false
      options:
        effort:
          default: medium
          values:
            low: {}
            medium: {}
            high: {}
    sol:
      id: gpt-5.6-sol
      harness:
        kind: codex
        required:
          - "--dangerously-bypass-approvals-and-sandbox"
        preferences: []
        controls: false
      options:
        effort:
          default: medium
          values:
            low: {}
            medium: {}
            high: {}
    sol56:
      id: gpt-5.6-sol
      harness:
        kind: codex
        required:
          - "--dangerously-bypass-approvals-and-sandbox"
        preferences: []
        controls: false
      options:
        effort:
          default: medium
          values:
            low: {}
            medium: {}
            high: {}
    sol6:
      id: gpt-6-sol
      harness:
        kind: codex
        required:
          - "--dangerously-bypass-approvals-and-sandbox"
        preferences: []
        controls: false
      options:
        effort:
          default: medium
          values:
            low: {}
            medium: {}
            high: {}
    luna:
      id: gpt-6-luna
      harness:
        kind: codex
        required:
          - "--dangerously-bypass-approvals-and-sandbox"
        preferences: []
        controls: false
      options:
        effort:
          default: medium
          values:
            low: {}
            medium: {}
            high: {}
    deepseek:
      id: deepseek/deepseek-v4-pro
      harness:
        kind: goose
        required: []
        preferences: []
        controls: true
    minimax:
      id: minimax/minimax-m3
      harness:
        kind: goose
        required: []
        preferences: []
        controls: true
    qwen:
      id: qwen/qwen3.6-plus
      harness:
        kind: goose
        required: []
        preferences: []
        controls: true
    glm:
      id: z-ai/glm-5.2
      harness:
        kind: goose
        required: []
        preferences: []
        controls: true

# An environment is a COMPLETE set of three fields — there are no fallbacks, and
# a missing one fails at startup rather than being guessed:
#
#   database    fleet, chat, registry, agents
#   store       document assets and shape sync
#   licenseKey  tldraw license ("" means explicitly unlicensed)
#
# "environments.default" names the active one. Add more under "values" and
# select one for a single run with "--env <name>"; see \`tlda env\`.
#
# Terminal viewing is read-only unless this daemon explicitly opts in. When
# terminalInputAllowed is false or absent, the daemon still streams terminal
# output and accepts dedicated controls such as interrupt, but rejects terminal
# text injection.
terminalInputAllowed: false

environments:
  default: local
  values:
    local:
      database: http://localhost:${DEFAULT_PORT}
      store: http://localhost:${DEFAULT_PORT}
      # Your tldraw license key goes here. It must cover the hostname your
      # browser uses to reach this server (for example <machine>.<tailnet>.ts.net).
      # "" is explicitly unlicensed: fine on localhost; from any other host the
      # canvas hides a few seconds after it loads.
      licenseKey: ""

# How often the daemon asks each box which agents are running and what they are
# doing, in seconds.
statusScanSeconds: 3

# Keep an active transcript tail open across short pauses between writes.
# Dormant transcripts at EOF hold no tail.
jsonlTailIdleSeconds: 600
`

/**
 * The starter server.yaml options are documented HERE, on the keys, rather than in a doc/ file:
 * this is the file someone is looking at when they want to change one of these
 * values, and a separate document describing it would rot unread.
 */
const STARTER_SERVER_YAML = `# tlda server settings. The file itself is required; see the note on each key
# for whether its VALUE is.
#
# Everything the server needs at runtime is here or in daemon.yaml. The only
# things still delivered as environment variables are the ones that cannot live
# in a file: secrets (TLDA_TOKEN_READ, TLDA_TOKEN_RW, DEEPGRAM_API_KEY,
# TS_AUTHKEY), values the platform sets before the app can read anything
# (PORT, NODE_ENV), and the two that say WHERE the config is — TLDA_ENV picks
# the environment, TLDA_CONFIG_DIR picks the directory
# these files live in.
#
# The complete list of every environment variable the system reads, with a
# reason for each one that stays an environment variable, is in
# config/environment-variables.md.

# How THIS SERVER reaches the one Deepgram bridge (on testing, the role's own
# voice listener on loopback). Absent = Deepgram is not configured here and
# does not appear in the voice picker. When present, the picker follows this
# configuration only; bridge liveness is checked at connect time, not used to
# decide whether the option exists.
# deepgramBridgeUrl: ws://127.0.0.1:8180

# How THE BROWSER reaches that same bridge, if it can reach it directly.
# Connecting direct keeps the audio socket off this machine, so deploying this
# machine cannot cut a sentence in half. Absent = the browser relays through the
# same-origin proxy here.
# deepgramDirectUrl: wss://voice.example.ts.net

# Byte cap for the same-origin voice proxy's raw PCM queue while it is holding
# browser audio before the upstream bridge opens. Raw 16 kHz, 16-bit mono PCM is
# 16,000 samples/sec * 2 bytes = 32,000 B/s; 64 MiB holds about 35 minutes. Age
# is not a discard rule because time passing offline is not evidence that the
# speech stopped mattering.
# deepgramProxyPcmBacklogMaxBytes: 67108864

# Where uploaded and copied chat attachments live. On a hosted box this MUST name
# the persistent volume — anywhere else is wiped on restart, which once 404'd
# markdown chips out from under the annotation viewer.
# Absent = ~/.config/tlda/uploads, which is right where nothing is ephemeral.
# uploadDir: /app/server/persist/uploads

# Cached health measurement of the fleet database filesystem (no directory scan).
# Interval is milliseconds, bounded to 30000..3600000. Alerts are opt-in.
# Low-space thresholds are 10 and 5 decimal GB, per-process crossing state.
# diskHealth:
#   intervalMs: 60000
#   alertsEnabled: false

# Turn token auth off entirely — true where the server is gated at the NETWORK
# layer instead, e.g. behind Tailscale, where the tailnet is the auth posture.
# tokenGating: false

# Take the read/RW tokens ONLY from TLDA_TOKEN_READ/TLDA_TOKEN_RW in the
# environment, never from this machine's tokens.json, and refuse to start if
# neither is set. True on a hosted deployment, where a token file on the box
# would be the wrong authority and an absent one must not quietly disable auth.
# tokensFromEnvironmentOnly: false

# IANA zone name (e.g. America/New_York) that human-readable times render in.
# DISPLAY ONLY — stored timestamps stay UTC. Absent = this machine's own zone.
# timezone: America/New_York

# Quiet windows: while the time is inside one, source, build and
# configuration operations (link, build, push, rebuild, config apply) are
# refused unless the operator passes the quiet-window override. Absent, or no
# windows, refuses nothing. Times are 24-hour, in timeZone; a window crossing
# midnight is written as two windows.
# quietWindows:
#   timeZone: America/New_York
#   windows:
#     - { days: [Tue, Thu], start: "10:00", end: "11:15" }

# Protected sites: an agent's class-publish post to one of these push URLs
# waits for the operator's approval; a post to any other URL goes straight
# through. Each URL is matched exactly as \`git remote get-url --push\` prints
# it. Absent holds EVERY agent post for approval — leaving it out never makes
# a site unprotected — and so does a value that does not load. [] holds none.
# protectedSites:
#   - https://example.com/course-owner/course-site.git

# The subscription slots every agent is minted with, and how loud each starts.
# Two kinds of being talked to: someone addressed me, or someone addressed a set
# I am in. An agent turns a slot down to batch(30s) or hold; nothing turns it
# back up, and the slot is never removed, so there is always an answer to "why
# didn't they get it".
#
# Absent = both slots on immediate. An agent with no slots hears nothing at all.
# subscriptions:
#   - query: to:me
#     policy: immediate
#   - query: to:my_labels
#     policy: immediate

# Optional per-server email notification transport. Addresses are private
# server identity metadata: agents still address fleet identities, never raw
# email addresses. Secrets remain in environment variables named here.
# email:
#   account: agents@example.com
#   replyDomain: example.com
#   replySecretEnv: TLDA_EMAIL_REPLY_SECRET
#   transport:
#     kind: smtp
#     host: smtp.example.com
#     port: 465
#     secure: true
#     username: agents@example.com
#     passwordEnv: TLDA_EMAIL_PASSWORD
#   inbound:
#     kind: imap
#     host: imap.example.com
#     port: 993
#     secure: true
#     username: agents@example.com
#     passwordEnv: TLDA_EMAIL_PASSWORD
#     pollInterval: 30s
#   identities:
#     "fleet:example":
#       address: person@example.net
#       verified: true

# How many document builds run at once, and build ordering across projects.
# k >= 2 is a correctness bound rather than a throughput preference: at k = 1 the
# only slot is the contested one, so somebody with finished work never gets to
# build it while someone upstream keeps typing and keeps reclaiming the slot.
# Shipped uncommented because it was commented out and the effective value was 1,
# which is the starving case.
buildMaxConcurrency: 2
# buildPriority: []

# How long a build may produce NO OUTPUT before its slot is taken back.
# A silence threshold, not a duration limit: builds stream their output, so a
# ten-minute render and a ten-second one both keep talking. That is what makes
# one number safe for every format -- no wall-clock limit can tell a large qmd
# render from a stuck tex pass, because the render legitimately runs longer.
# Held by the server, not the worker: a suspended worker's own timers are
# suspended with it, which is why the per-command timeouts never fired.
# buildStallTimeoutMs: 90000

# Optional http(s) telemetry page linked from the project index.
# telemetryUrl: https://example.ts.net:3031/d/tlda/overview
`

/**
 * Create the config files a fresh install needs — and only the ones that are
 * missing. An existing file is never read, merged into, or overwritten: that
 * file carries someone's environments, and losing it would be far worse than
 * the missing-config error this exists to fix.
 *
 * The exclusive-create flag is what enforces that, rather than a check followed
 * by a write — the OS refuses the write, so there is no window in which an
 * existing config could be clobbered.
 *
 * Deliberately NOT auto-run by anything. A command someone types is
 * predictable; writing to a config directory as a side effect of a command that
 * was supposed to read it is the kind of surprise that costs someone their
 * environments later. The missing-config error names this command instead.
 *
 * Returns one { path, created } per file, in the order they are written.
 */
/**
 * This machine's own message broker, as `tlda config init` writes it and
 * `tlda server start` starts it: a nats-server conf rendered from the shipped
 * example, its JetStream store, and the server's broker password, each under
 * `<config dir>/broker/`. The password file is the source `server start` passes
 * to the server as TLDA_BROKER_PASSWORD when that is not already set.
 */
export function machineBrokerFiles(configDir = CONFIG_DIR) {
  const dir = join(configDir, 'broker')
  return { dir, conf: join(dir, 'nats-server.conf'), passwordFile: join(dir, 'password'), storeDir: join(dir, 'jetstream') }
}

// Loopback ports for a fresh install's broker. Fixed so they stay stable across
// restarts; change them in both broker/nats-server.conf and server.yaml.
export const STARTER_BROKER_PORTS = Object.freeze({ port: 14322, wsPort: 14323 })
// The limits docs/hosting.md documents for a server's broker.
const STARTER_BROKER_LIMITS = Object.freeze({ maxBytes: 268435456, maxAge: '168h', duplicateWindow: '2m', ackWait: '30s' })

// The broker files for a server.yaml being created now, and the block that
// server.yaml carries to reach them. Nothing is written when broker/ already
// exists: a directory this did not create is not one to fill in.
function starterBroker(configDir) {
  const files = machineBrokerFiles(configDir)
  if (existsSync(files.dir)) return null
  mkdirSync(files.dir, { recursive: true, mode: 0o700 })
  // Letters and digits only: the example config quotes it, and a value of this
  // shape is valid there whatever it starts with.
  const password = randomBytes(18).toString('hex')
  writeFileSync(files.passwordFile, `${password}\n`, { mode: 0o600 })
  writeNatsServerConf({ conf: files.conf, ...STARTER_BROKER_PORTS, storeDir: files.storeDir, password })
  return [
    '',
    '# This machine\'s message broker (docs/messaging-broker.md). `tlda config init`',
    '# wrote broker/nats-server.conf and broker/password beside this file;',
    '# `tlda server start` starts nats-server (2.11 or later, on PATH) from that',
    '# conf when nothing is listening, and passes the password to the server.',
    ...brokerYamlLines({ ...STARTER_BROKER_PORTS, ...STARTER_BROKER_LIMITS }),
    '',
  ].join('\n')
}

export function initConfig() {
  if (!existsSync(CONFIG_DIR)) mkdirSync(CONFIG_DIR, { recursive: true })
  return [
    [DAEMON_FILE, () => STARTER_DAEMON_YAML],
    [SERVER_FILE, () => STARTER_SERVER_YAML + (starterBroker(CONFIG_DIR) || '')],
  ].map(([path, contents]) => {
    if (existsSync(path)) return { path, created: false }
    try {
      writeFileSync(path, contents(), { flag: 'wx' })
      return { path, created: true }
    } catch (e) {
      if (e.code === 'EEXIST') return { path, created: false }
      throw e
    }
  })
}

/**
 * Resolve the active environment from daemon.yaml `environments.values:` — the
 * single source of truth for which database/store pair this daemon and its
 * agents use.
 * The active environment is `envName` (a string override — used to route a
 * specific bot to its declared environment), else TLDA_ENV, else daemon.yaml
 * `environments.default`.
 *
 * Each environment entry MUST be COMPLETE: an explicit `database`, `store`, and
 * `licenseKey` (licenseKey "" = explicitly unlicensed). There are NO fallbacks —
 * no legacy `url` shorthand, no reusing `database` as `store`, no top-level
 * `licenseKey` shared across environments. A missing/partial entry THROWS.
 *
 */
export function resolveConfig(envName = null) {
  const { name, raw } = resolveStrictEnvironmentAuthority(loadDaemonYaml(), envName)
  const { database, store, licenseKey, pages, basePath, publicationUrl, frontend } = raw
  return {
    name,
    database: { http: _httpForm(database), ws: _wsForm(database) },
    store: { http: _httpForm(store), ws: _wsForm(store) },
    licenseKey,
    // Resolved rather than optional, so a reader never has to know what absent
    // meant. The schema allows only these two words.
    pages: pages || 'store',
    // This is where the destination serves its tree, independently of the
    // base the client build used for its asset URLs.
    basePath: _basePathForm(basePath),
    ...(publicationUrl ? { publicationUrl: new URL(publicationUrl).href } : {}),
    ...(frontend ? { frontend } : {}),
  }
}

/** `/`, or a path with exactly one leading and trailing slash. */
function _basePathForm(value) {
  const raw = (value || '').trim()
  if (!raw || raw === '/') return '/'
  const segments = raw.split('/').filter(Boolean)
  if (!segments.length) return '/'
  if (segments.some(segment => segment === '.' || segment === '..') || /[?#\\]/.test(raw)) {
    throw new Error(`tlda config: "basePath" must be a URL path without dot segments, query, or fragment, got ${JSON.stringify(value)}`)
  }
  return `/${segments.join('/')}/`
}

export function listEnvironments(envName = null) {
  const root = loadDaemonYaml()
  const { name } = resolveStrictEnvironmentAuthority(root, envName)
  return Object.keys(root.environments.values).map(env => ({ name: env, active: env === name }))
}

/** Server URL = the active config's STORE (doc assets + shape sync) over http. */
export function getServerUrl(envName = null) {
  return resolveConfig(envName).store.http
}

/** Fleet/event-store URL = the active config's DATABASE (chat/agents) over http. */
export function getFleetServerUrl(envName = null) {
  return resolveConfig(envName).database.http
}

/** The active environment's name — what TLDA_ENV/environments.default selected. */
export function getActiveEnvName(envName = null) {
  return resolveConfig(envName).name
}

/**
 * Where an environment's local runtime lives.
 *
 * Returns `{ runtimeRoot, declared }`. A declared `environments.<env>.runtimeRoot`
 * is what the daemon must be running from; absent (or no readable daemon.yaml,
 * e.g. a fresh install or the Fly server) falls back to `fallbackRoot` — the
 * tree the process was loaded from — with `declared: false`, which is the
 * standing behavior non-developer boxes keep. Never throws.
 */
export function getRuntimeRoot(envName = null, fallbackRoot = null) {
  try {
    const root = loadDaemonYaml()
    const { name } = resolveStrictEnvironmentAuthority(root, envName)
    return resolveRuntimeRootForEnv(root.environments.values, name, fallbackRoot)
  } catch (e) {
    // A box with no daemon.yaml is a fresh install, not a fault — fall back
    // quietly. A ReferenceError or TypeError here is OUR bug, and swallowing it
    // is how this function silently answered `declared: false` for every caller
    // no matter what daemon.yaml said: `resolveRuntimeRootForEnv` was called
    // here and never imported, so the runtimeRoot guard could never engage.
    // That cost a day and an outage; say it rather than hide it.
    if (e instanceof ReferenceError || e instanceof TypeError) {
      console.error(`[config] getRuntimeRoot is broken, not undeclared: ${e.message}`)
    }
    return { runtimeRoot: fallbackRoot, declared: false }
  }
}

/**
 * RW token resolution. Used by agents, daemon, CLI — anything that writes.
 * TLDA_TOKEN env → config.tokenRw → config.token → null
 */
const TOKENS_FILE = join(CONFIG_DIR, 'tokens.json')

/**
 * Tokens live in their own tokens.json — NOT in config.json or daemon.yaml.
 * An absent file means "no tokens here" (env may still supply one). A file that
 * EXISTS but is malformed JSON is a real misconfiguration and THROWS loudly —
 * silently treating a corrupt tokens.json as "no token" would strand every
 * authenticated caller with an opaque 401 instead of the actual cause.
 */
function loadTokens() {
  if (!existsSync(TOKENS_FILE)) return {}
  const raw = readFileSync(TOKENS_FILE, 'utf8')
  try {
    return JSON.parse(raw)
  } catch (e) {
    throw new Error(`tokens.json is malformed: ${e.message}`)
  }
}

export function getRwToken() {
  const t = loadTokens()
  return process.env.TLDA_TOKEN || t.tokenRw || t.token || null
}

/**
 * Read token resolution. Used by server auth.
 * TLDA_TOKEN_READ env → config.tokenRead → null
 */
export function getReadToken() {
  return process.env.TLDA_TOKEN_READ || loadTokens().tokenRead || null
}

/** Write tokens to tokens.json — their own file, never config.json/daemon.yaml. */
export function saveTokens(tokens) {
  if (!existsSync(CONFIG_DIR)) mkdirSync(CONFIG_DIR, { recursive: true })
  writeFileSync(TOKENS_FILE, JSON.stringify(tokens, null, 2))
}

/** This machine's id, from daemon.yaml `machineId` (TLDA_MACHINE_ID env wins). */
export function getMachineId() {
  return process.env.TLDA_MACHINE_ID || loadDaemonYaml().machineId || null
}

/**
 * How often the daemon polls each box for agent status — `statusScanSeconds` in
 * daemon.yaml. This is the loop that runs `list-sessions` (who is running) and
 * `capture-pane` (what each agent is doing), so it is the cadence of the whole
 * liveness picture.
 *
 * Skip, 2026-07-25, setting it himself:
 *
 *   "We use list-sessions for who's running and capture-pane for what an agent
 *    is doing, and we do that at every two or three second polling interval.
 *    It's a cheap operation and there's no reason not to do it."
 *
 * A named setting with no env var and no silent default — it replaces
 * `TLDA_STATUS_SCAN_MS ... || 5000`, which is the generic-config-fallback
 * pattern that is meant to be gone. A missing or non-positive value throws
 * rather than quietly picking a number nobody chose.
 */
export function getStatusScanMs() {
  const seconds = loadDaemonYaml().statusScanSeconds
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) {
    throw new Error(`daemon.yaml: statusScanSeconds must be a positive number (got ${JSON.stringify(seconds)})`)
  }
  return Math.round(seconds * 1000)
}

// How long a mint may keep trying to get a fleet seat and bind it before it
// reports failure. Both mint retry loops used to be unbounded, so a mint that
// could not finish never stopped and never said so.
//
// The default matches the server's spawn mailbox deadline
// (TLDA_SPAWN_MAILBOX_DEADLINE_MS, 5 minutes): giving up later than the thing
// waiting on the answer would mean retrying into a caller that has already gone.
export function getMintRegistrationDeadlineMs() {
  const seconds = loadDaemonYaml().mintRegistrationDeadlineSeconds ?? 300
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) {
    throw new Error(`daemon.yaml: mintRegistrationDeadlineSeconds must be a positive number (got ${JSON.stringify(seconds)})`)
  }
  return Math.round(seconds * 1000)
}

// How long the daemon waits for the server's reply to a source-change before it
// declares the request unanswered and releases the project.
//
// This is a BACKSTOP, not the cure. A source-change that goes unanswered is a
// server-side fault; all this does is stop one of them pinning a project for the
// life of the daemon process.
//
// 5400s was measured against a server that took tens of minutes to answer,
// because beginProjectSourceTransaction copied a 14 GB revision history on every
// push. That copy is gone. Post-deploy, the same project's pushes settle in
// about three seconds - 2.9s and 2.1s against 7m10s, 7m03s and 7m28s an hour
// earlier, same file. Those numbers are sync-manifest-reconcile's, taken from
// operations.json createdAt/updatedAt; there is no equivalent measurement I can
// take myself without pushing to his live paper, and this note says so rather
// than implying I re-ran it.
//
// So the old default is ~1600x the observed worst case, and its cost is real:
// it is how long his writing sits unsent if a reply is genuinely lost. 300s is
// still ~90x the worst push observed and bounds that to five minutes.
//
// Deploys skew the daemon ahead of the server, and an old server can still take
// an hour. That is survivable now and was not before: an expiry drops the dead
// request, the late answer is dropped rather than applied to a newer base, and
// the held edits are re-sent. The cost of expiring early is a duplicate push,
// not lost prose. Raise this again if that stops being true.
export function getSourceChangeSettleDeadlineMs() {
  const seconds = loadDaemonYaml().sourceChangeSettleDeadlineSeconds ?? 300
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) {
    throw new Error(`daemon.yaml: sourceChangeSettleDeadlineSeconds must be a positive number (got ${JSON.stringify(seconds)})`)
  }
  return Math.round(seconds * 1000)
}

// How long a durable outbox row may sit marked in-flight before the daemon
// stops skipping it and offers it again.
//
// `inflight` exists so a row that has been handed to the socket is not sent
// twice on the next flush pass. It is cleared by an ack, an error, a failed
// send, or a reconnect — and by nothing else, so a message the server
// RECEIVED and never answered stays in it. On 2026-08-18 seven rejected
// bregman source-changes did exactly that and pinned the head of the queue
// for 22 minutes: 1,496 messages backed up behind them, 387 of them the
// activity events Skip was watching, which reached his screen up to seven
// minutes late.
//
// This is a backstop, not a retry policy. It does not decide whether a
// message should be re-sent; it decides that no single message may occupy a
// slot in the delivery window forever. The cure for a rejection that never
// acks is on the server side, where the rejection is.
//
// 120s: two minutes is far longer than any healthy round trip (the daemon
// acks observed tonight are sub-second) and short enough that a pinned head
// clears well inside the time it takes anyone to notice. Releasing early
// costs a duplicate send, which the server already deduplicates by
// operation_id; releasing late costs exactly the outage this fixes.
export function getOutboxInflightDeadlineMs() {
  const seconds = loadDaemonYaml().outboxInflightDeadlineSeconds ?? 120
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) {
    throw new Error(`daemon.yaml: outboxInflightDeadlineSeconds must be a positive number (got ${JSON.stringify(seconds)})`)
  }
  return Math.round(seconds * 1000)
}

// How many bytes of payload one durable flush may read, parse and hand to the
// socket before yielding. This bounds the daemon's *relay* latency against its
// *queue* depth -- the two jobs Skip named as being in tension -- so that no
// backlog, and no single large message, can hold the event loop long enough to
// stop the daemon answering.
//
// 1 MB, derived rather than picked. Measured on the live testing outbox on
// 2026-08-18, reading and JSON.parse-ing one 100-row window of 11.0 MB took
// 271ms at best and 702ms at worst across three runs -- 24.6 to 63.8 ms per MB,
// all of it synchronous. At 1 MB the worst of those becomes ~64ms per flush,
// which keeps the relay inside a frame-scale pause while still clearing several
// MB a second across ticks. Measured ceiling before the change: 84 delivered/min
// against 104 produced.
//
// It is a budget, not a cap: consulted between rows, so a message larger than
// the whole budget is still sent, alone, on its own tick. Raising it trades
// relay latency for throughput and nothing else.
export function getOutboxFlushByteBudget() {
  const bytes = loadDaemonYaml().outboxFlushByteBudget ?? 1048576
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) {
    throw new Error(`daemon.yaml: outboxFlushByteBudget must be a positive number (got ${JSON.stringify(bytes)})`)
  }
  return Math.round(bytes)
}

export function getJsonlTailIdleMs() {
  const seconds = loadDaemonYaml().jsonlTailIdleSeconds ?? 600
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) {
    throw new Error(`daemon.yaml: jsonlTailIdleSeconds must be a positive number (got ${JSON.stringify(seconds)})`)
  }
  return Math.round(seconds * 1000)
}

/**
 * Persist a derived machineId into daemon.yaml (top-level `machineId`), used once
 * on a fresh host when it is unset. config.json is retired — the id lives with
 * the rest of the daemon's identity in daemon.yaml. Writes via the yaml Document
 * API so existing comments/structure are preserved, not flattened.
 */
export function saveMachineId(id) {
  const doc = existsSync(DAEMON_FILE)
    ? parseDocument(readFileSync(DAEMON_FILE, 'utf8'))
    : parseDocument('')
  doc.set('machineId', id)
  if (!existsSync(CONFIG_DIR)) mkdirSync(CONFIG_DIR, { recursive: true })
  writeFileSync(DAEMON_FILE, String(doc))
}

// How old a notification can be and still justify starting a process.
// A duration with a unit, parsed by the shared parseDurationMs grammar.
// Absent = 20m. Omit the key to keep the default; there is no "off".
export function getNotificationWakeMaxAgeMs() {
  const declared = loadDaemonYaml().notificationWakeMaxAge
  if (declared === undefined || declared === null) return 20 * 60_000
  const ms = parseDurationMs(declared)
  if (!ms) {
    throw new Error(`daemon.yaml: notificationWakeMaxAge must be a duration WITH A UNIT (e.g. 20m, 90s); got ${JSON.stringify(declared)}`)
  }
  return ms
}

// Min interval between two suggest-restart notices typed into one agent's
// pane. The notice asks the agent to restart its MCP — minutes of work — so
// re-notifying faster than the agent can act is spam by construction, and
// under load the server reports channel-silent in bursts (4 agents in 2s,
// measured 2026-09-24), which would otherwise type a turn into every pane.
// A duration with a unit. Absent = 30m. Omit the key to keep the default.
export function getSuggestRestartCooldownMs() {
  const declared = loadDaemonYaml().suggestRestartCooldown
  if (declared === undefined || declared === null) return 30 * 60_000
  const ms = parseDurationMs(declared)
  if (!ms) {
    throw new Error(`daemon.yaml: suggestRestartCooldown must be a duration WITH A UNIT (e.g. 30m, 10m); got ${JSON.stringify(declared)}`)
  }
  return ms
}

// Default text of the reread notice (docs/spec/reread-notice.md): Skip's test,
// verbatim (id:9110978). Byte-identical to the spec quote — the four `> ` lines
// joined with single spaces — including the straight ASCII apostrophe in
// "Here's". test/reread-notice-default-text.test.mjs diffs this against the
// spec; do not paraphrase, rewrap, or "fix" it here.
export const DEFAULT_REREAD_NOTICE_TEXT = "before you commit to sending a message or making an edit, reread it. Does it contain any vague or broken references? Here's the test. When you refer to something, would a reader immediately know what you were talking about, or would they have to guess or search through the document or chat history."
export const DEFAULT_REREAD_NOTICE_SURFACES = ['edit']
export const DEFAULT_REREAD_NOTICE_EDIT_EXTENSIONS = ['qmd', 'md', 'tex', 'Rmd']

// The reread notice (docs/spec/reread-notice.md), resolved from daemon.yaml
// `rereadNotice: { text, surfaces, editExtensions }` — the one resolver both
// the chat() path and the edit hook read.
//
// Absent key (or null) = the defaults above. `text: ""` = off on every
// surface. `surfaces` names which surfaces print it; `editExtensions` scopes
// the edit surface to content files so a build session does not train the
// notice into noise. Project `.tlda-daemon.yaml` values are NOT honored — the
// key is allow-listed there only so it cannot break mints; see the schema
// comment.
//
// Strict: a wrongly-typed block throws with the reason in the message. Call
// sites are guarded — chat() and the hook catch this, print the reason, and
// skip the notice — so a typo degrades visibly and never breaks a send, an
// edit, a start, or a mint.
export function getRereadNotice() {
  const block = loadDaemonYaml().rereadNotice
  if (block === undefined || block === null) {
    return {
      text: DEFAULT_REREAD_NOTICE_TEXT,
      surfaces: [...DEFAULT_REREAD_NOTICE_SURFACES],
      editExtensions: DEFAULT_REREAD_NOTICE_EDIT_EXTENSIONS.map(normalizeRereadExtension),
    }
  }
  if (!isRecord(block)) {
    throw new Error(`daemon.yaml: rereadNotice must be an object, got ${Array.isArray(block) ? 'array' : typeof block}`)
  }
  const text = block.text === undefined ? DEFAULT_REREAD_NOTICE_TEXT : block.text
  if (typeof text !== 'string') {
    throw new Error(`daemon.yaml: rereadNotice.text must be a string, got ${typeof text}`)
  }
  const surfaces = block.surfaces === undefined ? [...DEFAULT_REREAD_NOTICE_SURFACES] : block.surfaces
  if (!Array.isArray(surfaces)) {
    throw new Error(`daemon.yaml: rereadNotice.surfaces must be a list of "chat" and/or "edit", got ${typeof surfaces}`)
  }
  for (const entry of surfaces) {
    if (entry !== 'chat' && entry !== 'edit') {
      throw new Error(`daemon.yaml: rereadNotice.surfaces must be "chat" and/or "edit", got ${JSON.stringify(entry)}`)
    }
  }
  const rawExtensions = block.editExtensions === undefined ? DEFAULT_REREAD_NOTICE_EDIT_EXTENSIONS : block.editExtensions
  if (!Array.isArray(rawExtensions)) {
    throw new Error(`daemon.yaml: rereadNotice.editExtensions must be a list of extensions, got ${typeof rawExtensions}`)
  }
  const editExtensions = rawExtensions.map(entry => {
    const normalized = typeof entry === 'string' ? normalizeRereadExtension(entry) : ''
    if (!normalized) {
      throw new Error(`daemon.yaml: rereadNotice.editExtensions entries must be nonempty strings, got ${JSON.stringify(entry)}`)
    }
    return normalized
  })
  return { text, surfaces: [...surfaces], editExtensions }
}

// Extension matching is case-insensitive (`.Rmd` is the canonical spelling,
// `.rmd` is also used) and tolerates a leading dot. Resolved once here so the
// hook compares exact strings.
function normalizeRereadExtension(entry) {
  return entry.trim().replace(/^\./, '').toLowerCase()
}

export function readAgentCap() {
  const cap = loadDaemonYaml().agentCap
  if (cap === undefined || cap === null) return null
  if (!Number.isInteger(cap) || cap < 0) {
    throw new Error(`daemon.yaml: agentCap must be a non-negative integer or absent (got ${JSON.stringify(cap)})`)
  }
  return cap
}

/** Set the awake-agent ceiling for this box. `null` removes it. */
export function saveAgentCap(cap) {
  if (cap !== null && (!Number.isInteger(cap) || cap < 0)) {
    throw new Error(`agent cap must be a non-negative integer or null (got ${JSON.stringify(cap)})`)
  }
  const doc = existsSync(DAEMON_FILE)
    ? parseDocument(readFileSync(DAEMON_FILE, 'utf8'))
    : parseDocument('')
  if (cap === null) doc.delete('agentCap')
  else doc.set('agentCap', cap)
  if (!existsSync(CONFIG_DIR)) mkdirSync(CONFIG_DIR, { recursive: true })
  writeFileSync(DAEMON_FILE, String(doc))
}

const BOTS_FILE = join(CONFIG_DIR, 'bots.yaml')

/**
 * Managed bots for this machine, read directly from bots.yaml — the single
 * source of truth. Bots are independent, launchd-owned services; the daemon
 * does not manage them. Shape:
 *
 *   bots:
 *     todd: { script: ~/work/tlda-bots/todd/todd.mjs }
 *   environments:
 *     testing: [todd]
 *
 * Bot definitions live exactly once. Environments list bot names only.
 */
function loadBotsYaml() {
  if (!existsSync(BOTS_FILE)) return []
  try {
    return parseYaml(readFileSync(BOTS_FILE, 'utf8')) || {}
  } catch (e) {
    throw new Error(`bots.yaml is malformed: ${e.message}`)
  }
}

export function getManagedBots() {
  const doc = loadBotsYaml()
  if (!doc || !doc.bots) return []
  if (!isRecord(doc.bots)) throw new Error('bots.yaml: bots must be a map of name to definition')
  return Object.entries(doc.bots).map(([name, value]) => {
    if (!isRecord(value)) throw new Error(`bots.yaml: bot ${name} must be a mapping`)
    return { name, ...value }
  })
}

export function getManagedBotEnvironments() {
  const doc = loadBotsYaml()
  if (!doc || !doc.environments) return {}
  if (!isRecord(doc.environments)) throw new Error('bots.yaml: environments must be a map of environment name to bot-name list')
  const botNames = new Set(getManagedBots().map(bot => bot.name))
  const out = {}
  for (const [envName, members] of Object.entries(doc.environments)) {
    if (!Array.isArray(members)) throw new Error(`bots.yaml: environments.${envName} must be a list`)
    out[envName] = members.map(member => {
      const name = String(member)
      if (!botNames.has(name)) throw new Error(`bots.yaml: environments.${envName} references unknown bot "${name}"`)
      return name
    })
  }
  return out
}
