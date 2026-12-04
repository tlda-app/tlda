import { parseDurationMs } from './inbox-attention.mjs'
import { isAbsoluteRoot } from './runtime-root.mjs'
import { validateHostedEventsConfig } from './hosted-events-config.mjs'
import { validateCloudMachinesConfig } from './cloud-session-identity.mjs'

function isRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export const DAEMON_CONFIG_TOP_LEVEL_KEYS = Object.freeze([
  'machineId',
  'regions',
  'profiles',
  'grants',
  'models',
  'default',
  'tmuxSocket',
  'taskDoc',
  'spawnMachineId',
  'environments',
  // Read by getStatusScanMs(). This list is a CLOSED allow-list: the daemon
  // refuses to start on an unknown key, so a new setting is not usable until it
  // is named here. Adding the key to daemon.yaml without this line took the live
  // daemon down for 25 minutes on 2026-07-25 — it died on its next restart, with
  // a zero-byte log, so nothing pointed at the cause.
  'statusScanSeconds',
  'jsonlTailIdleSeconds',
  // Omitted keeps normal harness/lane discovery. Explicit roots bound every
  // transcript watch and history read for an isolated deployment daemon.
  'jsonlTranscriptRoots',
  // Read by getMintRegistrationDeadlineMs().
  'mintRegistrationDeadlineSeconds',
  // Read by getSourceChangeSettleDeadlineMs().
  'sourceChangeSettleDeadlineSeconds',
  // Read by getOutboxInflightDeadlineMs().
  'outboxInflightDeadlineSeconds',
  // Read by getOutboxFlushByteBudget().
  'outboxFlushByteBudget',
  // Names (only names — never values) of operator-owned environment variables
  // `tlda config apply` renders into fleet-daemon launchd plists, with values
  // read from the applying process's own environment. Declared here so the
  // declaration is public and convergent while every value stays out of the
  // file (see config/environment-variables.md §2: secrets stay env vars).
  'launchdEnv',
  'notificationWakeMaxAge',
  // Read by getSuggestRestartCooldownMs(). Min interval between two
  // suggest-restart notices typed into one agent's pane.
  'suggestRestartCooldown',
  'agentCap',
  'terminalInputAllowed',
  // Named subscription sets, in the `{ default, values }` form `models:` and
  // `environments:` use. Added to the ordinary direct/group slots at mint by
  // shared/subscriptions.mjs. Delivery matches persisted subscription rows;
  // there is no enforced floor, and an agent may unsubscribe from any slot.
  'subscriptions',
  // The reread notice (docs/spec/reread-notice.md): `{ text, surfaces,
  // editExtensions }`, read by getRereadNotice(). Absent = Skip's test verbatim
  // on both surfaces; `text: ""` = off. Nested shape is validated by the getter
  // at the point of use, not here: a notice typo must degrade to a visible
  // reason, never to a daemon that refuses to start or a mint that fails.
  'rereadNotice',
  // The accounts a launch may bill to, per harness, in the `{ default, values }`
  // form: `accounts.claude.values.<name> = { configRoot, token }`. Read and
  // validated by claudeAccounts() in agent-launch/claude-center.mjs.
  'accounts',
])

// Like DAEMON_CONFIG_TOP_LEVEL_KEYS, a CLOSED allow-list: the server refuses to
// start on an unknown key, so a new setting is not usable until it is named here.
export const SERVER_CONFIG_TOP_LEVEL_KEYS = Object.freeze([
  'diskHealth',
  // What this deployment calls itself in the browser tab. Absent = "tlda", the
  // title baked into index.html at build time. It lives here rather than in the
  // built HTML because dist/ is one artifact every deployment serves, so a
  // deployment cannot have its own copy without that copy going stale on the
  // next build. The manifest's `name` is the same string for the installed web
  // app, and is a static file in that deployment's dist-overrides/ — two copies
  // of one name, which is worth knowing when you change either.
  'appName',
  // Explicit backend entry for a deployment; absence keeps the writing server.
  'serverEntry',
  // Omit public course files while retaining private classroom document reads.
  'serveCourseContent',
  // Retired: every app-served deck now defers R. Nothing reads this; it stays
  // accepted so a server.yaml that still names it is not refused at start.
  'deferLiveRProjects',
  'classroomCourseUrl',
  'requireFleetAuthentication',
  // The project the index pins first and opens by default as the deployment's book.
  // Absent means this deployment names none, and no project is guessed to be one.
  'primaryBook',
  // Explicit HTTPS reader bases for the opt-in classroom browser transport.
  'classroomReaderUrls',
  // Optional deployment-owned local publication authority for common rooms only.
  'classroomPublicationManifest',
  // A Mac role's boot-time LaunchDaemon, managed by `tlda config apply --only
  // imac-role`: true installs it, false removes it, absent leaves whatever is
  // on disk alone. The server never reads it. Ships BEFORE any server.yaml
  // names it: this list is closed.
  'bootAtStartup',
  'buildMaxConcurrency',
  'buildPriority',
  'buildStallTimeoutMs',
  'buildTimeBudgetMs',
  // How many search children this deployment runs. Absent means 4.
  //
  // One child meant a single slow query blocked every other search, so this is
  // the knob that decides how much of that isolation a box can afford. Cost is
  // ~61 MB Pss per child measured on the live box, not the ~326 MB an RSS
  // reading suggests — RSS counts shared pages again in every process.
  //
  // Ships BEFORE any server.yaml names it: this list is closed, so a config
  // carrying the key is a hard startup failure on a tree that predates it.
  'searchWorkers',
  // Which published projects are delivered, and to which environment:
  // `{ '<project>': '<environment>' }`. Absent -- the normal case -- means
  // nothing is delivered and publication behaves as it always has.
  //
  // Ships BEFORE any server.yaml names it: this list is closed, so a config
  // carrying the key is a hard startup failure on a tree that predates it.
  'previewDelivery',
  // Where this deployment's builds RUN. Absent — the normal case — means they
  // run here, forked by the server, which is what every deployment did before
  // this key existed. Present, it names a machine that renders instead:
  // `{ url, token, git: { url, daemonId, token } }`. The git credential is the
  // executor's own and should be a read-only one; it fetches revisions and must
  // not be able to move a head (see server/lib/git-http.mjs).
  //
  // It is a deployment setting rather than an environment variable because
  // which machine renders is a property of a deployment, and an unset
  // environment variable fails by silently building somewhere else — the
  // failure mode `deepgramBridgeUrl` is here to avoid.
  //
  // DEPLOYING THIS KEY IS COORDINATED, and the allowlist below is why. It is
  // CLOSED: an unknown top-level key throws, so a `server.yaml` carrying
  // `buildExecutor` is a HARD STARTUP FAILURE for anything running from a tree
  // that predates this line — not a degradation, not an ignored setting. And it
  // is not only the server: `cli/tlda.mjs` and `cli/lib/dev-worktree.mjs` also
  // call `loadServerConfig()`, so a CLI on the box from an older checkout dies
  // the same way.
  //
  // So the schema lands everywhere that reads `server.yaml` BEFORE the key
  // appears in one. This is the independent-deploy rule in `AGENTS.md` pointed
  // the additive way round; the three-stage recipe there covers removing a
  // field, and adding one has the opposite order.
  'buildExecutor',
  // The subscription slots every agent is minted with, and how loud each one
  // starts. Read by the server at mint. It belongs here rather than in
  // daemon.yaml because the server is not allowed to read daemon.yaml, and
  // minting happens on the server.
  'subscriptions',
  // Optional server-owned email notification transport. Contact bindings stay
  // private here; roster and chat APIs expose only delivery state.
  'email',
  // Optional MCP Events route; absent preserves ordinary harness delivery.
  'hostedEvents',
  // Expose the POST-only endpoint before a real hosted binding is configured.
  // This grants no worker access and is off unless explicitly true.
  'exposeHostedEndpoint',
  // Claude cloud accounts that join as ordinary agents over the tailnet:
  // `{ <machine>: { provider: claude, accountContext } }`. The machine name is
  // the daemon machine their routes carry; the account context is the Claude
  // config directory the server queues their turns under. Absent = none.
  //
  // Ships BEFORE any server.yaml names it: this list is closed, so a config
  // carrying the key is a hard startup failure on a tree that predates it.
  'cloudMachines',
  // The message broker (tlda#17): `{ url, maxBytes, maxAge, duplicateWindow,
  // ackWait }` required, `user` + `passwordEnv` and `clientWebsocketUrl`
  // optional. unified-server constructs the notification broker and daemon
  // broker link from this section. Without it, mail remains readable in the
  // inbox but agents receive no broker notifications and daemons cannot connect.
  'broker',
  // IANA zone name (e.g. "America/New_York") that human-readable times render
  // in. DISPLAY ONLY — stored timestamps stay UTC. Read by getDisplayTimeZone()
  // in shared/display-time.mjs. Absent = render in the host machine's own zone.
  'timezone',
  'telemetryUrl',
  // How THIS SERVER reaches the one Deepgram bridge (on testing, its loopback
  // `voice` listener, ws://127.0.0.1:8180). REQUIRED: when this was an
  // environment variable, leaving it unset did not fail — /api/voice/backends fell
  // through to "does this server hold a Deepgram key", so Deepgram silently
  // vanished from Skip's picker with no error anywhere.
  'deepgramBridgeUrl',
  // How THE BROWSER reaches that same bridge (a tailnet name such as
  // wss://voice.<tailnet>.ts.net), handed to the client so its audio socket
  // does not terminate on this machine and therefore does not die when this
  // machine is deployed. Absent means the browser uses the same-origin proxy on
  // this server, which is the route that ships today.
  'deepgramDirectUrl',
  // Byte cap for the same-origin voice proxy's raw PCM queue while it is holding
  // browser audio before the upstream bridge opens.
  'deepgramProxyPcmBacklogMaxBytes',
  // Where uploaded and copied chat attachments live. On Fly this must name the
  // persistent volume; the container wipes anything else on restart, which once
  // wiped markdown-chip files out from under their chips. Absent = this machine's
  // ~/.config/tlda/uploads, which is correct where nothing is ephemeral.
  'uploadDir',
  // True enables the configured shared bearer check; false disables it.
  // The network boundary is a separate deployment setting.
  'tokenGating',
  // Take the read/RW tokens ONLY from the environment (`fly secrets`), never from
  // this machine's tokens.json, and refuse to start if neither is present. True on
  // a hosted deployment, where a token file on the box would be the wrong
  // authority and an absent one must not quietly disable auth.
  'tokensFromEnvironmentOnly',
  // Pre-send chat linters (`{ outlineFileBacked: { enabled }, outlineDepth:
  // { enabled, maxProseLines } }`). Server-held config for the ingress gate in
  // unified-server.mjs; the executables live in shared/chat-linters.mjs and
  // ship with the deploy. Absent means every linter is off. See
  // docs/chat-linters.md.
  'chatLinters',
  // When source, build and configuration operations are refused unless
  // overridden: `{ timeZone, windows: [{ days, start, end }] }`. Read and
  // validated only by shared/teaching-guard.mjs, so a value that does not load
  // means no windows (with a warning) rather than a server.yaml that does not
  // load. Absent, or no windows, refuses nothing.
  'quietWindows',
  // Push URLs of the course sites where an agent's class-publish post waits
  // for the operator's approval; a post to any other URL goes straight
  // through. Read and validated only by shared/protected-sites.mjs. Absent, or
  // a value that does not load, holds every agent post: leaving it out never
  // makes a site unprotected. An empty list holds nothing.
  'protectedSites',
])

export const PROJECT_DAEMON_OVERRIDE_TOP_LEVEL_KEYS = Object.freeze([
  'regions',
  'profiles',
  'grants',
  'models',
  'default',
  'agentConfigDir',
  // Accepted here so a project carrying the key cannot break mints — and NOT
  // honored. getRereadNotice() resolves from base daemon.yaml only; a project
  // value is silently unused. Nobody asked for per-project notice text, so the
  // override buys nothing and the join is not paid for. If you set this
  // per-project and nothing changed, this comment is why.
  'rereadNotice',
])

export const STRICT_SERVER_FIELDS = Object.freeze([
  'database',
  'store',
  'licenseKey',
])

function validateTopLevelKeys(root, allowedKeys, label) {
  if (!isRecord(root)) {
    throw new Error(`${label} must be an object`)
  }
  const config = root
  const allowed = new Set(allowedKeys)
  const extra = Object.keys(config).filter(key => !allowed.has(key))
  if (extra.length) {
    throw new Error(`${label} supports only ${allowedKeys.join(', ')}; unknown key(s): ${extra.join(', ')}`)
  }
  return config
}

export function validateDaemonConfigTopLevel(root, label = 'daemon config') {
  const config = validateTopLevelKeys(root, DAEMON_CONFIG_TOP_LEVEL_KEYS, label)
  if (config.jsonlTranscriptRoots !== undefined &&
      (!Array.isArray(config.jsonlTranscriptRoots) || !config.jsonlTranscriptRoots.length ||
       config.jsonlTranscriptRoots.some(root => !isAbsoluteRoot(root)))) {
    throw new Error(`${label}: "jsonlTranscriptRoots" must be a nonempty list of absolute directory paths`)
  }
  if (config.terminalInputAllowed !== undefined && typeof config.terminalInputAllowed !== 'boolean') {
    throw new Error(`${label}: "terminalInputAllowed" must be a boolean`)
  }
  validateDaemonSubscriptions(config.subscriptions, label)
  validateLaunchdEnv(config.launchdEnv, label)
  return config
}

// Names-only declaration of operator-owned env vars for fleet-daemon launchd
// plists. Fail-loud like everything else in this file: a misspelled,
// duplicated, or non-string entry is a declaration nobody is applying, and
// this subsystem's whole failure mode is silence.
export function validateLaunchdEnv(block, label = 'daemon config') {
  if (block === undefined) return []
  if (!Array.isArray(block)) {
    throw new Error(`${label}: "launchdEnv" must be a list of environment variable names`)
  }
  const seen = new Set()
  for (const name of block) {
    if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new Error(`${label}: "launchdEnv" entries must look like ENV_VAR_NAMES (got ${JSON.stringify(name)})`)
    }
    if (seen.has(name)) {
      throw new Error(`${label}: "launchdEnv" declares "${name}" twice`)
    }
    seen.add(name)
  }
  return [...seen]
}

// Same `{ default, values }` contract `models:` is held to, and the same errors,
// because it is the same notation. A set named as default that does not exist is
// rejected rather than ignored: a silently-dropped default is a delivery rule
// nobody is applying, and this subsystem's whole failure mode is silence.
export function validateDaemonSubscriptions(block, label = 'daemon config') {
  if (block === undefined) return
  if (!isRecord(block)) throw new Error(`${label}: "subscriptions" must be an object`)
  const extra = Object.keys(block).filter(k => k !== 'default' && k !== 'values')
  if (extra.length) throw new Error(`${label}: daemon subscriptions must use { default, values }; unknown key(s): ${extra.join(', ')}`)
  if (block.values !== undefined && !isRecord(block.values)) {
    throw new Error(`${label}: "subscriptions.values" must be an object`)
  }
  for (const [name, entries] of Object.entries(block.values || {})) {
    if (!Array.isArray(entries)) throw new Error(`${label}: subscription set "${name}" must be a list`)
    for (const entry of entries) {
      const query = typeof entry === 'string' ? entry : entry?.query
      if (typeof query !== 'string' || !query.length) {
        throw new Error(`${label}: subscription set "${name}" has an entry with no query`)
      }
    }
  }
  if (block.default === undefined) {
    if (block.values !== undefined) throw new Error(`${label}: "subscriptions.default" is required when subscriptions.values is configured`)
    return
  }
  if (typeof block.default !== 'string' || !(block.default in (block.values || {}))) {
    throw new Error(`${label}: subscriptions.default "${block.default}" is not in subscriptions.values`)
  }
}

export function validateProjectDaemonOverrideTopLevel(root, label = 'project daemon override') {
  return validateTopLevelKeys(root, PROJECT_DAEMON_OVERRIDE_TOP_LEVEL_KEYS, label)
}

export function diskHealthConfig(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !['intervalMs', 'alertsEnabled'].includes(key))) {
    throw new Error('diskHealth accepts only intervalMs and alertsEnabled')
  }
  const intervalMs = value.intervalMs === undefined ? 60_000 : value.intervalMs
  if (!Number.isInteger(intervalMs) || intervalMs < 30_000 || intervalMs > 3_600_000) {
    throw new Error('diskHealth.intervalMs must be an integer from 30000 to 3600000 milliseconds')
  }
  if (value.alertsEnabled !== undefined && typeof value.alertsEnabled !== 'boolean') {
    throw new Error('diskHealth.alertsEnabled must be boolean')
  }
  return { intervalMs, alertsEnabled: value.alertsEnabled !== false }
}

export function validateServerConfigTopLevel(root, label = 'server config') {
  const config = validateTopLevelKeys(root, SERVER_CONFIG_TOP_LEVEL_KEYS, label)
  diskHealthConfig(config.diskHealth)
  if (config.serverEntry !== undefined && !['unified', 'classroom'].includes(config.serverEntry)) {
    throw new Error(`${label}: serverEntry must be unified or classroom`)
  }
  if (config.classroomPublicationManifest !== undefined && (typeof config.classroomPublicationManifest !== 'string'
    || !config.classroomPublicationManifest.startsWith('/') || /[\0\r\n]/.test(config.classroomPublicationManifest))) {
    throw new Error(`${label}: classroomPublicationManifest must be an explicit absolute local path`)
  }
  if (config.deferLiveRProjects !== undefined && (!Array.isArray(config.deferLiveRProjects)
    || config.deferLiveRProjects.some(name => typeof name !== 'string' || !name.trim()))) {
    throw new Error(`${label}: deferLiveRProjects must be an array of nonempty project names`)
  }
  if (config.bootAtStartup !== undefined && typeof config.bootAtStartup !== 'boolean') {
    throw new Error(`${label}: bootAtStartup must be a boolean`)
  }
  if (config.requireFleetAuthentication !== undefined && typeof config.requireFleetAuthentication !== 'boolean') {
    throw new Error(`${label}: requireFleetAuthentication must be a boolean`)
  }
  if (config.requireFleetAuthentication && config.tokenGating !== true) {
    throw new Error(`${label}: requireFleetAuthentication requires tokenGating`)
  }
  if (config.serveCourseContent !== undefined && typeof config.serveCourseContent !== 'boolean') {
    throw new Error(`${label}: serveCourseContent must be a boolean`)
  }
  if (config.classroomCourseUrl !== undefined || config.serveCourseContent === false) {
    let url
    try { url = new URL(config.classroomCourseUrl) } catch { throw new Error(`${label}: classroomCourseUrl must name the published HTTPS course when course content serving is off`) }
    if (typeof config.classroomCourseUrl !== 'string' || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
      throw new Error(`${label}: classroomCourseUrl must be an HTTPS URL without credentials, query or fragment`)
    }
  }
  validateHostedEventsConfig(config.hostedEvents)
  validateCloudMachinesConfig(config.cloudMachines, label)
  if (config.classroomReaderUrls !== undefined) {
    if (!Array.isArray(config.classroomReaderUrls)) throw new Error(`${label}: classroomReaderUrls must be an array`)
    for (const raw of config.classroomReaderUrls) {
      let url
      try { url = new URL(raw) } catch { throw new Error(`${label}: classroomReaderUrls contains an invalid URL`) }
      if (typeof raw !== 'string' || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || !url.pathname.endsWith('/')) {
        throw new Error(`${label}: classroomReaderUrls must contain HTTPS bases ending in / without credentials, query or fragment`)
      }
    }
  }
  if (config.appName !== undefined && (typeof config.appName !== 'string' || !config.appName.trim())) {
    throw new Error(`${label}: "appName" must be a nonempty string`)
  }
  if (config.primaryBook !== undefined && (typeof config.primaryBook !== 'string' || !config.primaryBook.trim())) {
    throw new Error(`${label}: "primaryBook" must be a nonempty string naming a project`)
  }
  if (config.timezone !== undefined) validateTimeZone(config.timezone, label)
  if (config.telemetryUrl !== undefined) validateTelemetryUrl(config.telemetryUrl, label)
  if (config.deepgramBridgeUrl !== undefined) validateWebSocketUrl(config.deepgramBridgeUrl, 'deepgramBridgeUrl', label)
  if (config.deepgramDirectUrl !== undefined) validateWebSocketUrl(config.deepgramDirectUrl, 'deepgramDirectUrl', label)
  if (config.deepgramProxyPcmBacklogMaxBytes !== undefined) validatePositiveInteger(config.deepgramProxyPcmBacklogMaxBytes, 'deepgramProxyPcmBacklogMaxBytes', label)
  if (config.uploadDir !== undefined && (typeof config.uploadDir !== 'string' || !config.uploadDir.trim())) {
    throw new Error(`${label}: "uploadDir" must be a nonempty path`)
  }
  for (const key of ['tokenGating', 'tokensFromEnvironmentOnly', 'exposeHostedEndpoint']) {
    if (config[key] !== undefined && typeof config[key] !== 'boolean') {
      throw new Error(`${label}: "${key}" must be a boolean`)
    }
  }
  if (config.broker !== undefined) validateBrokerConfig(config.broker, label)
  if (config.email !== undefined) {
    if (!isRecord(config.email)) throw new Error(`${label}: "email" must be an object`)
    const allowed = ['account', 'replyDomain', 'replySecretEnv', 'transport', 'inbound', 'identities']
    const extra = Object.keys(config.email).filter(key => !allowed.includes(key))
    if (extra.length) throw new Error(`${label}: email supports only ${allowed.join(', ')}; unknown key(s): ${extra.join(', ')}`)
    for (const key of ['account', 'replyDomain', 'replySecretEnv']) {
      if (typeof config.email[key] !== 'string' || !config.email[key].trim()) {
        throw new Error(`${label}: email.${key} must be a nonempty string`)
      }
    }
    if (!isRecord(config.email.transport)) throw new Error(`${label}: email.transport must be an object`)
    const transportAllowed = ['kind', 'host', 'port', 'secure', 'username', 'passwordEnv']
    const transportExtra = Object.keys(config.email.transport).filter(key => !transportAllowed.includes(key))
    if (transportExtra.length) throw new Error(`${label}: email.transport supports only ${transportAllowed.join(', ')}; unknown key(s): ${transportExtra.join(', ')}`)
    if (config.email.transport.kind !== 'smtp') throw new Error(`${label}: email.transport.kind must be "smtp"`)
    if (typeof config.email.transport.host !== 'string' || !config.email.transport.host.trim()) throw new Error(`${label}: email.transport.host must be a nonempty string`)
    validatePositiveInteger(config.email.transport.port, 'email.transport.port', label)
    if (config.email.transport.secure !== true) throw new Error(`${label}: email.transport.secure must be true`)
    for (const key of ['username', 'passwordEnv']) {
      if (typeof config.email.transport[key] !== 'string' || !config.email.transport[key].trim()) throw new Error(`${label}: email.transport.${key} must be a nonempty string`)
    }
    if (!isRecord(config.email.inbound)) throw new Error(`${label}: email.inbound must be an object`)
    const inboundAllowed = ['kind', 'host', 'port', 'secure', 'username', 'passwordEnv', 'pollInterval']
    const inboundExtra = Object.keys(config.email.inbound).filter(key => !inboundAllowed.includes(key))
    if (inboundExtra.length) throw new Error(`${label}: email.inbound supports only ${inboundAllowed.join(', ')}; unknown key(s): ${inboundExtra.join(', ')}`)
    if (config.email.inbound.kind !== 'imap') throw new Error(`${label}: email.inbound.kind must be "imap"`)
    if (typeof config.email.inbound.host !== 'string' || !config.email.inbound.host.trim()) throw new Error(`${label}: email.inbound.host must be a nonempty string`)
    validatePositiveInteger(config.email.inbound.port, 'email.inbound.port', label)
    if (config.email.inbound.secure !== true) throw new Error(`${label}: email.inbound.secure must be true`)
    for (const key of ['username', 'passwordEnv']) {
      if (typeof config.email.inbound[key] !== 'string' || !config.email.inbound[key].trim()) throw new Error(`${label}: email.inbound.${key} must be a nonempty string`)
    }
    if (!parseDurationMs(config.email.inbound.pollInterval)) throw new Error(`${label}: email.inbound.pollInterval must be a duration with a unit`)
    if (!isRecord(config.email.identities)) throw new Error(`${label}: email.identities must be a private identity-to-contact map`)
    for (const [identity, contact] of Object.entries(config.email.identities)) {
      if (!identity.startsWith('fleet:') || !isRecord(contact) || typeof contact.address !== 'string' || !contact.address.includes('@') || contact.verified !== true) {
        throw new Error(`${label}: email identity ${JSON.stringify(identity)} must be { address, verified: true }`)
      }
    }
  }
  // A malformed slot list is refused at load rather than at mint. An agent that
  // comes up with no subscriptions is silent — nothing wakes it and the sender
  // gets no receipt saying so — and that is the failure this key exists to
  // prevent, so it must not be reachable by a typo.
  if (config.subscriptions !== undefined) {
    if (!Array.isArray(config.subscriptions)) {
      throw new Error(`${label}: "subscriptions" must be a list of { query, policy }`)
    }
    for (const entry of config.subscriptions) {
      const query = typeof entry === 'string' ? entry : entry?.query
      if (typeof query !== 'string' || !query.trim()) {
        throw new Error(`${label}: every "subscriptions" entry needs a nonempty query`)
      }
    }
  }
  return config
}

function validateBrokerConfig(broker, label) {
  const required = ['url', 'maxBytes', 'maxAge', 'duplicateWindow', 'ackWait']
  const optional = ['user', 'passwordEnv', 'clientWebsocketUrl']
  const keys = [...required, ...optional]
  // Diagnostics here name the field and the rule, never the value: a value in
  // the wrong place may be a credential, and these messages reach CLI logs.
  if (!isRecord(broker)) throw new Error(`${label}: "broker" must be an object with ${required.join(', ')}`)
  const extra = Object.keys(broker).filter(key => !keys.includes(key))
  if (extra.length) throw new Error(`${label}: broker supports only ${keys.join(', ')}; ${extra.length} unknown key(s)`)
  // scheme://host:port and nothing else: no credentials, path, query or fragment.
  const endpoint = (value, protocols) => {
    if (typeof value !== 'string') return null
    let url
    try { url = new URL(value) } catch { return null }
    if (!protocols.includes(url.protocol) || !url.hostname || !url.port || url.username || url.password) return null
    if ((url.pathname && url.pathname !== '/') || url.search || url.hash || value.includes('?') || value.includes('#')) return null
    return url
  }
  if (!endpoint(broker.url, ['nats:', 'tls:'])) {
    throw new Error(`${label}: broker.url must be nats://host:port or tls://host:port, with no credentials, path, query or fragment`)
  }
  validatePositiveInteger(broker.maxBytes, 'broker.maxBytes', label)
  for (const key of ['maxAge', 'duplicateWindow', 'ackWait']) {
    if (!parseDurationMs(broker[key])) throw new Error(`${label}: broker.${key} must be a duration in ms, s, m or h (e.g. 2m, 336h)`)
  }
  // The server's own NATS login: both or neither. The password itself lives in
  // the named environment variable, never in this file.
  if ((broker.user === undefined) !== (broker.passwordEnv === undefined)) {
    throw new Error(`${label}: broker.user and broker.passwordEnv go together; got ${broker.user === undefined ? 'passwordEnv' : 'user'} alone`)
  }
  if (broker.user !== undefined && (typeof broker.user !== 'string' || !broker.user.trim())) throw new Error(`${label}: broker.user must be a nonempty string`)
  if (broker.passwordEnv !== undefined && (typeof broker.passwordEnv !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(broker.passwordEnv))) {
    throw new Error(`${label}: broker.passwordEnv must name an environment variable`)
  }
  // Where /nats is forwarded: the broker's WebSocket listener, on this machine.
  // Absent, /nats does not exist and only the server publishes.
  if (broker.clientWebsocketUrl !== undefined) {
    const url = endpoint(broker.clientWebsocketUrl, ['ws:'])
    if (!url || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
      throw new Error(`${label}: broker.clientWebsocketUrl must be ws://<loopback>:port on this machine (the tlda server is the only way in), with no credentials, path, query or fragment`)
    }
  }
}

function validatePositiveInteger(value, key, label = 'config') {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label}: "${key}" must be a positive integer`)
  }
}

/**
 * A bridge address that is a string but not a WebSocket URL fails at the first
 * connect attempt, which is mid-sentence for whoever is dictating. Ask at load.
 */
export function validateWebSocketUrl(value, key, label = 'server config') {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${label}: "${key}" must be a nonempty ws(s) URL`)
  }
  let url
  try {
    url = new URL(value)
  } catch {
    throw new Error(`${label}: "${key}" must be a valid ws(s) URL (got ${value})`)
  }
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    throw new Error(`${label}: "${key}" must use ws or wss (got ${value})`)
  }
  return url.toString()
}

export function validateTelemetryUrl(value, label = 'server config') {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${label}: "telemetryUrl" must be a nonempty http(s) URL`)
  }
  let url
  try {
    url = new URL(value)
  } catch {
    throw new Error(`${label}: "telemetryUrl" must be a valid http(s) URL`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${label}: "telemetryUrl" must use http or https`)
  }
  return url.toString()
}

/**
 * A bad zone name must fail at config load, not silently at the first render.
 * Intl is the authority on what names exist, so ask it rather than keeping a
 * list here that would rot.
 */
export function validateTimeZone(value, label = 'server config') {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${label}: "timezone" must be a nonempty IANA zone name, e.g. America/New_York`)
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value })
  } catch {
    throw new Error(`${label}: "timezone" is not a zone this system knows: ${value} (expected an IANA name like America/New_York)`)
  }
  return value
}

export function validateStrictEnvironments(environments, label = 'daemon.yaml environments') {
  if (!isRecord(environments)) {
    throw new Error(`${label} must be an object with default and values`)
  }
  const extraTop = Object.keys(environments).filter(key => key !== 'default' && key !== 'values')
  if (extraTop.length) {
    throw new Error(`${label} supports only default, values; unknown key(s): ${extraTop.join(', ')}`)
  }
  if (typeof environments.default !== 'string' || !environments.default.trim()) {
    throw new Error('tlda config: "environments.default" must be a nonempty string in daemon.yaml')
  }
  if (!isRecord(environments.values)) {
    throw new Error(`${label}.values must be an object of named environment entries`)
  }
  const allowed = new Set([...STRICT_SERVER_FIELDS, 'runtimeRoot', 'pages', 'basePath', 'publicationUrl', 'frontend', 'fleetDaemon'])
  for (const [name, raw] of Object.entries(environments.values)) {
    if (!isRecord(raw)) {
      throw new Error(`tlda environment "${name}" must be an object in ${label}.values`)
    }
    const extra = Object.keys(raw).filter(key => !allowed.has(key))
    if (extra.length) {
      throw new Error(`tlda environment "${name}" supports only ${[...allowed].join(', ')}; unknown key(s): ${extra.join(', ')}`)
    }
    for (const field of STRICT_SERVER_FIELDS) {
      if (typeof raw[field] !== 'string') {
        throw new Error(`tlda environment "${name}": "${field}" must be a string in ${label}.${name} — declare database, store, and licenseKey explicitly (no url/database-as-store/top-level-license fallback).`)
      }
    }
    // Optional: where this environment's local runtime lives. Absent means the
    // tree the process was loaded from (module location) — the standing
    // behavior non-developer boxes keep. When declared it must be absolute;
    // the daemon refuses to start from anywhere else.
    if (raw.runtimeRoot !== undefined && !isAbsoluteRoot(raw.runtimeRoot)) {
      throw new Error(`tlda environment "${name}": "runtimeRoot" must be an absolute path in ${label}.${name}, got ${JSON.stringify(raw.runtimeRoot)}`)
    }
    // Optional: where documents come from. Absent means `store` — a tlda server
    // serves the pages as well as the app, which is what every environment did
    // before this key existed. `files` means the pages are files sitting beside
    // the page asking for them, which is the case for a published or previewed
    // copy on a plain file server and is not inferable from anything else the
    // browser can see.
    if (raw.pages !== undefined && raw.pages !== 'store' && raw.pages !== 'files') {
      throw new Error(`tlda environment "${name}": "pages" must be "store" or "files" in ${label}.${name}, got ${JSON.stringify(raw.pages)}`)
    }
    if (raw.frontend !== undefined && !['tlda', 'classroom'].includes(raw.frontend)) {
      throw new Error(`tlda environment "${name}": "frontend" must be "tlda" or "classroom" in ${label}.${name}`)
    }
    // Optional: false declares an environment the CLI talks to but this machine
    // runs no fleet daemon for, such as a Classroom-only server with no fleet
    // routes. Absent means a daemon, which every environment had before.
    if (raw.fleetDaemon !== undefined && typeof raw.fleetDaemon !== 'boolean') {
      throw new Error(`tlda environment "${name}": "fleetDaemon" must be true or false in ${label}.${name}`)
    }
    if (raw.basePath !== undefined && typeof raw.basePath !== 'string') {
      throw new Error(`tlda environment "${name}": "basePath" must be a string in ${label}.${name}`)
    }
    if (raw.publicationUrl !== undefined) {
      let url
      try { url = new URL(raw.publicationUrl) } catch { throw new Error(`tlda environment "${name}": publicationUrl must be an absolute publication base`) }
      if (typeof raw.publicationUrl !== 'string' || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || !url.pathname.endsWith('/')) {
        throw new Error(`tlda environment "${name}": publicationUrl must be an HTTP(S) base ending in / without credentials, query or fragment`)
      }
    }
  }
  return environments.values
}

/** The environments this machine runs a fleet daemon for, sorted. */
export function fleetDaemonEnvironmentNames(values) {
  return Object.entries(values || {})
    .filter(([, raw]) => raw?.fleetDaemon !== false)
    .map(([name]) => name)
    .sort()
}

export function resolveStrictEnvironmentAuthority(root, envName = null) {
  const config = validateDaemonConfigTopLevel(root, 'daemon config')
  if (envName !== null && typeof envName !== 'string') {
    throw new TypeError('tlda config: environment name override must be a string')
  }
  const environments = validateStrictEnvironments(config.environments)
  const fallbackName = config.environments.default.trim()
  if (!environments[fallbackName]) {
    throw new Error(`tlda config: no environment named "${fallbackName}" in daemon.yaml environments — known: ${Object.keys(environments).join(', ') || '(none)'}`)
  }
  const name = envName || process.env.TLDA_ENV || fallbackName
  if (!name) throw new Error('tlda config: no active environment — set "environments.default" in daemon.yaml (or TLDA_ENV)')
  const raw = environments[name]
  if (!raw) throw new Error(`tlda config: no environment named "${name}" in daemon.yaml environments — known: ${Object.keys(environments).join(', ') || '(none)'}`)
  return { name, raw }
}
