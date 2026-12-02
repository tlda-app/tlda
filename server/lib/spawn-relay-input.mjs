export function normalizeSpawnRelayInput(msg = {}) {
  if (Object.prototype.hasOwnProperty.call(msg, 'doc')) {
    throw new Error('spawn relay rejected legacy "doc"; use project')
  }
  if (Object.prototype.hasOwnProperty.call(msg, 'policy')) {
    throw new Error('spawn relay rejected legacy "policy"; use permissionRequest')
  }
  if (
    Object.prototype.hasOwnProperty.call(msg, 'session') ||
    Object.prototype.hasOwnProperty.call(msg, 'sessionId') ||
    Object.prototype.hasOwnProperty.call(msg, 'session_id')
  ) {
    throw new Error('spawn session selection belongs to the daemon')
  }
  const {
    name, agent, model, project, cwd, respawn, fresh, refresh, effort, mode,
    permissionRequest, enroll, routeAgent,
    iLikeToLiveDangerously, mailboxTarget, pretty_name, force, machine, claudeCenter,
  } = msg || {}
  const spawnReservedKeys = new Set([
    'type', 'name', 'agent', 'model', 'project', 'cwd', 'respawn', 'fresh', 'refresh',
    'effort', 'mode', 'permissionRequest',
    'enroll', 'routeAgent', 'iLikeToLiveDangerously', 'mailboxTarget',
    'pretty_name',
    // Mint onto an exhausted seat anyway; never a model option.
    'force',
    // The connected daemon a fresh mint launches on; routing, never a model option.
    'machine',
    // The Claude account (seat) a mint bills to; the daemon checks it is declared.
    'claudeCenter',
    // Transport/composition metadata belongs to the server operation, never to
    // the model option namespace validated by the daemon.
    'delegate', 'operation_id', 'fleet_operation', 'id',
    // Ignored, not accepted: prevent a stale mint caller from forwarding labels
    // to the daemon as model options.
    'labels',
    // Harness kind metadata from callers (such as Todd's successorSpawnSpec) is
    // never a daemon model option.
    'kind',
    'modelOptions',
  ])
  const modelOptions = {
    ...(msg?.modelOptions && typeof msg.modelOptions === 'object' && !Array.isArray(msg.modelOptions) ? msg.modelOptions : {}),
    ...(effort ? { effort } : {}),
  }
  for (const [key, value] of Object.entries(msg || {})) {
    if (!spawnReservedKeys.has(key) && value != null && value !== '') modelOptions[key] = value
  }
  return {
    name,
    agent,
    model,
    project,
    cwd,
    respawn,
    fresh,
    refresh,
    effort,
    mode,
    permissionRequest,
    enroll,
    routeAgent,
    iLikeToLiveDangerously,
    mailboxTarget,
    pretty_name,
    force: force === true,
    machine: machine == null || machine === '' ? undefined : machine,
    claudeCenter: typeof claudeCenter === 'string' && /^[A-Za-z0-9._-]+$/.test(claudeCenter) ? claudeCenter : undefined,
    modelOptions,
  }
}

/**
 * Where a fresh mint routed after an existing agent runs, when the caller named
 * neither a directory nor a project: the anchor's own. A successor minted to
 * take over a seat (`routeAgent`) belongs where its predecessor works, and a
 * mint with neither is refused by the daemon after the shell row and any
 * name hand-over already happened. An explicit `cwd` or `project` is kept.
 */
export function inheritedMintPlace(routeTarget, { cwd, project } = {}) {
  if (cwd || project || !routeTarget) return { cwd, project }
  const metadata = routeTarget.metadata || {}
  const label = (routeTarget.labels || []).map(String).find(entry => entry.startsWith('project:'))
  return {
    cwd: metadata.cwd || routeTarget.cwd || undefined,
    project: metadata.project || (label ? label.slice('project:'.length) : undefined),
  }
}
