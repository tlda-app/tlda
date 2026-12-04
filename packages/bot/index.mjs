// @tlda/bot — the lifecycle harness for a tlda-compatible bot.
//
// A standing bot (todd, teacher) is a long-lived fleet participant: it uses the
// fleet id supplied by the harness, keeps a WebSocket alive with
// reconnect/backoff, owns a pidfile, and dispatches chat messages addressed to
// it only when the allocator assigned that canonical name.
//
//   import { runBot } from '@tlda/bot'
//   const bot = runBot({ name: 'teacher', labels: ['bot'] })
//   bot.onCommand(({ text, from, reply }) => {
//     if (text === 'ping') reply('pong')
//   })
//
// Identity is config-driven: TLDA_BOT_NAME and TLDA_BOT_PIDFILE override
// `name`/pidfile, FLEET_ID is supplied by the harness, and TLDA_BOT_MACHINE_ID /
// TLDA_BOT_TMUX_SESSION wire it into normal fleet lifecycle machinery.

import WebSocket from 'ws';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { getServerUrl, getRwToken } from '../../shared/config.mjs';
import { ResilientWS } from '../../shared/resilient-ws.mjs';
import { createCommandRegistry } from './commands.mjs';
import { createMuteState } from './mute.mjs';

export const HEARTBEAT_MAX_BYTES = 256 * 1024;
export const HEARTBEAT_RETAIN_BYTES = 128 * 1024;

export function trimHeartbeatFile(file, {
  maxBytes = HEARTBEAT_MAX_BYTES,
  retainBytes = HEARTBEAT_RETAIN_BYTES,
  preserveMtime = false,
} = {}) {
  if (!file || !existsSync(file)) return false;
  const st = statSync(file);
  if (st.size <= maxBytes) return false;
  const keepTarget = Math.max(1, Math.min(maxBytes, retainBytes));
  const readStart = Math.max(0, st.size - keepTarget);
  const fd = openSync(file, 'r');
  let tail;
  try {
    const buf = Buffer.alloc(st.size - readStart);
    const bytesRead = readSync(fd, buf, 0, buf.length, readStart);
    tail = buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    closeSync(fd);
  }
  if (readStart > 0) {
    const firstNewline = tail.indexOf('\n');
    if (firstNewline >= 0 && firstNewline + 1 < tail.length) {
      tail = tail.slice(firstNewline + 1);
    }
  }
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, tail);
  if (preserveMtime) {
    utimesSync(tmp, st.atime, st.mtime);
  }
  renameSync(tmp, file);
  return true;
}

export function appendBoundedHeartbeatLine(file, line, {
  maxBytes = HEARTBEAT_MAX_BYTES,
  retainBytes = HEARTBEAT_RETAIN_BYTES,
  requireExisting = false,
} = {}) {
  if (!file) return false;
  if (requireExisting && !existsSync(file)) return false;
  const payload = String(line).endsWith('\n') ? String(line) : `${line}\n`;
  appendFileSync(file, payload);
  trimHeartbeatFile(file, { maxBytes, retainBytes, preserveMtime: false });
  return true;
}

// A bot carries `bot`, and it is not the caller's to leave off. Skip, 2026-08-13:
// "I think all bots should probably carry the bot label … obviously it's the
// implementer's choice, but that's my choice."
//
// It is load-bearing rather than descriptive: todd's don't-nudge-a-bot guard tests
// this exact string (`bots/todd/lib/kicks.mjs`), so a bot without it gets kicked
// like a person. Adding it here rather than at each call site means the assertion
// rides every login — the payload is rebuilt on each connect — so a row that loses
// the label recovers on the next reconnect instead of staying wrong until somebody
// reads the roster.
//
// Humans are untouched: a `human` participant is not a bot and does not get it.
function registrationLabels(labels, key, { human = false } = {}) {
  const out = human ? [] : ['bot'];
  for (const label of Array.isArray(labels) ? labels : []) {
    if (!label || label === key || out.includes(label)) continue;
    out.push(label);
  }
  return out;
}

async function confirmRegisteredFromRoster(server, id, timeoutMs = 10_000) {
  const url = new URL('/api/agents/lookup', server);
  url.searchParams.set('ids', id);
  const res = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`agent lookup failed: HTTP ${res.status}`);
  const data = await res.json();
  const agents = data?.agents || [];
  return agents.find(a => a?.id === id && !a?.dead) || null;
}

export function createBot({
  name = 'bot', pretty_name = null, labels = ['bot'], human = false, allow = null, server,
  commands = [], cwd = process.cwd(), metadata = {}, fleetId = null,
  pidFile = null, WebSocketClass = WebSocket, handshakeTimeoutMs = 10_000,
  reconnectInitialMs = 500, reconnectMaxMs = 5000, subscriptionFilter = undefined,
  livenessProbeIntervalMs = 30_000, livenessProbeTimeoutMs = 10_000,
  canonicalRefreshIntervalMs = 30_000, canonicalRefreshTimeoutMs = 10_000,
  heartbeatFile = null,
  heartbeatMaxBytes = HEARTBEAT_MAX_BYTES,
  heartbeatRetainBytes = HEARTBEAT_RETAIN_BYTES,
} = {}) {
  const key = (process.env.TLDA_BOT_NAME || name).toLowerCase();
  const SERVER = server || process.env.TLDA_SERVER || getServerUrl();
  const WS_URL = SERVER.replace(/^http/, 'ws') + '/ws/fleet';
  const PID_FILE = process.env.TLDA_BOT_PIDFILE || pidFile || join(homedir(), '.config', 'tlda', `${key}.pid`);
  // Option first, unlike PID_FILE: tests pass an explicit file and must not
  // inherit an ambient supervisor path.
  const HEARTBEAT_FILE = heartbeatFile || process.env.TLDA_BOT_HEARTBEAT || null;
  const MACHINE_ID = process.env.TLDA_BOT_MACHINE_ID || null;
  const ENV_NAME = process.env.TLDA_ENV || null;
  const DAEMON_KEY = process.env.FLEET_DAEMON_KEY || null;
  const TMUX_SESSION = process.env.TLDA_BOT_TMUX_SESSION || null;
  const id = fleetId || process.env.FLEET_ID;
  if (!/^fleet:[a-zA-Z0-9_-]+$/.test(id || '')) throw new Error('bot harness requires FLEET_ID');
  const explicitLabels = registrationLabels(labels, key, { human });
  const allowSet = allow ? new Set(allow) : null;
  const registry = createCommandRegistry(commands);

  let msgId = 1, stopped = false;
  let assignedName = null;
  const pending = new Map();
  const waiters = new Set();
  const cbs = { command: [], message: [], open: [], close: [] };

  const log = (...a) => console.log(`[${key}]`, ...a);
  // Per-recipient `shut-up-<key>` suppression state. Fed by every roster input
  // below (login, agents-delta, canonical refresh) plus background warming of
  // cache misses — the filter itself is sync, so `chat()` keeps its same-tick
  // write and the send-state suite keeps passing.
  const mute = createMuteState({ botKey: key, server: SERVER, log });
  const fire = (ev, data) => {
    for (const cb of cbs[ev]) {
      try {
        cb(data);
      } catch (e) {
        // Callback failure should not break the bot websocket loop.
        log('handler error:', e.message);
      }
    }
  };

  function updateAssignedNameFromAgent(agent) {
    if (!agent || agent.id !== id) return;
    const next = agent.friendly_name || null;
    if (next !== assignedName) {
      assignedName = next;
      log(`assigned_name=${assignedName || '(none)'} canonical=${isCanonical()}`);
    }
  }

  function isCanonical() {
    return assignedName === key;
  }

  // A rename is the sanctioned bot stop: rename a bot off its canonical name and
  // it goes inert, rename it back and it resumes. Both directions have to work
  // with no lifecycle call — AGENTS.md §"DEATH IS A FLAG IN THE DATABASE", and
  // Skip on being told otherwise: "that means renaming the agent doesn't do
  // anything. You need to rename them and kill them? That's fucking insane."
  //
  // Resuming is the direction that was broken here. `loginFleet` reads the
  // assigned name once and skips `subscribe-filter` when the bot is inert, and
  // `open` — where dev arms its sweep and nobody its poll — fires only for a
  // canonical bot. So a bot that logged in under a rotated name stayed deaf and
  // unarmed for the life of the process, and renaming it back moved a cached
  // string and nothing else. dev and todd sat in that state from 2026-08-26
  // until they were cycled, six days later, at load 61.
  //
  // So the assignment is a live input, not a login snapshot: every path that
  // learns a new name routes through here, and a flip to canonical redoes the
  // work login would have done. The stop direction needs nothing added — it was
  // already gated everywhere by `isCanonical()`.
  async function noteAssignment(agent) {
    const was = isCanonical();
    updateAssignedNameFromAgent(agent);
    if (!isCanonical() || was || !rws.connected) return;
    try {
      await subscribeCanonical();
      log('canonical again — resubscribed and re-firing open');
      fire('open', { ok: true, agent: { id, friendly_name: assignedName } });
    } catch (e) {
      // reconnect(), not close(): a failed resume must leave the retry loop
      // armed, or the rename-back needs the restart this exists to remove.
      log(`resume after rename failed: ${e.message}`);
      rws.reconnect();
    }
  }

  // Read the authoritative roster rather than waiting for an `agents-delta`
  // event, which can sit behind already-running request work on a loaded bot —
  // the rule todd states at its own scheduling boundary (`bots/todd/todd.mjs`,
  // `hibernationSweep`). Over HTTP on purpose: the socket is exactly what is not
  // trustworthy in the state this recovers from.
  //
  // A lookup that answers nothing leaves the cached name alone. Silence must not
  // grant canonicality to an inert bot, and must not revoke it from a working
  // one; only an answer moves the flag.
  async function refreshAssignedName() {
    const agent = await confirmRegisteredFromRoster(SERVER, id, canonicalRefreshTimeoutMs);
    if (agent) {
      mute.noteAgents([agent]);
      await noteAssignment(agent);
    }
    return isCanonical();
  }

  // Armed in `start()`, never in `open`. A watch that only runs while the bot is
  // canonical cannot notice that it has become canonical again — that is the
  // same defect one level up, and it is why an inert bot must keep asking.
  let canonicalTimer = null;
  function disarmCanonicalWatch() {
    if (!canonicalTimer) return;
    clearInterval(canonicalTimer);
    canonicalTimer = null;
  }
  function armCanonicalWatch() {
    disarmCanonicalWatch();
    if (!canonicalRefreshIntervalMs) return;
    canonicalTimer = setInterval(() => {
      refreshAssignedName().catch(e => log(`assigned-name refresh failed: ${e.message}`));
    }, canonicalRefreshIntervalMs);
    canonicalTimer.unref?.();
  }

  // Every bot connected to this package used to get a second implementation of
  // reconnect/backoff, hand-rolled here beside the one in shared/resilient-ws.
  // The two disagreed on the rule that matters: this one reset the delay inside
  // ws.on('open'), one line before the login that can throw, so a server that was
  // UP and REJECTING logins was retried at the floor delay forever — testing Todd
  // did that twice a second for 3.5 hours against the daemon-route gate. The
  // shared client resets only after a connection has stayed up (stableConnectionMs),
  // which is the same rule its own comment states, and it covers the
  // server-is-down case identically. Reply correlation and canonical-name gating
  // stay here; they sit above the socket, not in it.
  //
  // TLS: the hand-rolled socket passed `rejectUnauthorized: false` for every URL,
  // not just local dev. That is preserved verbatim below rather than tightened as
  // a side effect of a refactor — changing who a bot will trust is a separate
  // decision from where its backoff resets.
  class BotSocket extends WebSocketClass {
    constructor(url, options) {
      super(url, { rejectUnauthorized: false, ...(options || {}) });
    }
  }

  const rws = new ResilientWS({
    headers: () => { const token = getRwToken(); return token ? { Authorization: `Bearer ${token}` } : {}; },
    url: () => WS_URL,
    label: key,
    initialBackoffMs: reconnectInitialMs,
    maxBackoffMs: reconnectMaxMs,
    // Bounded handshake: a peer that accepts the TCP connection and never answers
    // the upgrade would otherwise leave the socket in CONNECTING forever with no
    // event to reconnect on. Previously `handshakeTimeout` on the ws constructor;
    // the shared client does this with its own timer and defaults it OFF, so it
    // has to be passed explicitly to keep the behaviour.
    connectAttemptTimeoutMs: handshakeTimeoutMs,
    WebSocketImpl: BotSocket,
    onOpen: async () => {
      log(`connected to ${WS_URL}`);
      armLivenessProbe();
      try {
        const result = await loginFleet();
        // Inertness gates the whole bot, not just its mouth. Skip, 2026-08-13:
        // "Inertness should gate the entirety of bot behavior … if a bot is
        // fucking up, you make them inert by changing their name."
        //
        // `onOpen` is where a bot starts its periodic work — dev arms its preview
        // sweep here, nobody its poll — so a renamed bot that still ran this hook
        // was silenced at the fleet surface and carried on working locally. That
        // is the state `quiet-dev` was in: unreachable and still sweeping.
        //
        // Placed here rather than in each bot's callback because the next bot
        // written would not know to add the check. `nobody` already opens with
        // `if (!bot.isCanonical()) return`, which is this rule discovered once and
        // not shared; that line becomes redundant rather than wrong.
        //
        // Safe at this point specifically: `loginFleet` has resolved, so the
        // assigned name — and therefore canonicality — is known. Earlier in the
        // socket's life it is not.
        if (isCanonical()) fire('open', result);
      } catch (e) {
        log(`login failed: ${e.message}`);
        // reconnect(), not close(): close() disarms the retry loop entirely.
        rws.reconnect();
      }
    },
    onMessage: (msg) => {
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject, timer } = pending.get(msg.id);
        pending.delete(msg.id); clearTimeout(timer);
        if (msg.error) reject(new Error(typeof msg.error === 'string' ? msg.error : (msg.error.message || JSON.stringify(msg.error))));
        else resolve(msg.result);
        return;
      }
      dispatch(msg);
    },
    onClose: () => { disarmLivenessProbe(); fire('close'); },
  });

  // Why a probe rather than a silence timer. `58cc604a6` ("Stop timeout-only
  // destructive recovery") removed exactly that: a timer that closes an
  // established socket because nothing arrived is destroying something that may
  // be working, and it stays removed. What the reconnect path recognises instead
  // is a close, an error, or a *send failure* — and that is the gap, because a
  // bot which only ever receives never sends, so it never produces the evidence
  // its own recovery depends on.
  //
  // So this does not infer death from silence; it asks a question and reconnects
  // only when the socket demonstrably cannot carry a round trip. `heartbeat` is
  // the cheapest handled type on the server — it touches last_seen and replies
  // `{ok:true}` (`server/unified-server.mjs:7532`) — so the probe doubles as the
  // liveness write it is named for.
  //
  // Deliberately NOT gated on canonicality, unlike `send`. A bot whose login
  // failed has no assigned name and is therefore not canonical, and that is
  // precisely the state that gets stuck: chat-lint sat in it for six days with an
  // open socket, one failed login, and nothing to make it try again. Gating here
  // would exclude the only case that needs rescuing.
  let livenessTimer = null;
  function disarmLivenessProbe() {
    if (!livenessTimer) return;
    clearInterval(livenessTimer);
    livenessTimer = null;
  }
  function armLivenessProbe() {
    disarmLivenessProbe();
    if (!livenessProbeIntervalMs) return;
    livenessTimer = setInterval(async () => {
      if (!rws.connected) return;
      try {
        await requestRaw({ type: 'heartbeat', agent: id }, livenessProbeTimeoutMs);
      } catch (e) {
        log(`liveness probe failed (${e.message}) — reconnecting`);
        disarmLivenessProbe();
        rws.reconnect();
      }
    }, livenessProbeIntervalMs);
    livenessTimer.unref?.();
  }

  function connect() { rws.connect(); }
  // Send-path state edges. The fire-and-forget send drops silently when the
  // socket is down, so the transition — and only the transition — is logged
  // and appended to the heartbeat file the supervisor already watches. The
  // edge rides an existing heartbeat instrument and never creates one: a bot
  // with no heartbeat file surveys as unmonitored, and a file holding only
  // ancient edges would later read as a stopped bot. Both call sites are
  // canonical-gated upstream, so a non-canonical instance stays silent.
  let sendUp = true;
  function sendStateEdge(up) {
    if (!HEARTBEAT_FILE) return;
    try {
      appendBoundedHeartbeatLine(
        HEARTBEAT_FILE,
        JSON.stringify({ ts: Date.now(), reason: up ? 'send-up' : 'send-down', sendUp: up }),
        { maxBytes: heartbeatMaxBytes, retainBytes: heartbeatRetainBytes, requireExisting: true },
      );
    } catch { /* telemetry — never crash the bot */ }
  }
  function sendRaw(msg) {
    const ok = rws.connected;
    if (!ok && sendUp) {
      sendUp = false;
      log('send path down: dropping message, socket not connected');
      sendStateEdge(false);
      return;
    }
    if (ok && !sendUp) {
      sendUp = true;
      log('send path recovered');
      sendStateEdge(true);
    }
    if (ok) rws.send({ id: msgId++, ...msg });
  }
  function send(msg) { if (isCanonical()) sendRaw(msg); }
  function requestRaw(msg, timeoutMs = 10_000) {
    return new Promise((resolve, reject) => {
      if (!rws.connected) return reject(new Error('WS not connected'));
      const rid = msgId++;
      const timer = setTimeout(() => {
        pending.delete(rid);
        reject(new Error(`${msg?.type || 'ws request'} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      pending.set(rid, { resolve, reject, timer });
      rws.send({ id: rid, ...msg });
    });
  }
  function request(msg, timeoutMs = 10_000) {
    if (!isCanonical()) return Promise.reject(new Error(`bot "${key}" is not canonical (assigned ${assignedName || 'none'})`));
    return requestRaw(msg, timeoutMs);
  }
  async function loginFleet() {
    const basePayload = {
      agent_id: id,
      name: key,
      pretty_name,
      cwd,
      labels: explicitLabels,
      human,
      kind: human ? undefined : 'bot',
      machine_id: MACHINE_ID || undefined,
      env_name: ENV_NAME || undefined,
      daemon_key: DAEMON_KEY || undefined,
      tmux_session: TMUX_SESSION || undefined,
      metadata: { bot: key, model: key, pid: process.pid, ...metadata },
    };
    let result;
    try {
      if (human) {
        result = await requestRaw({ ...basePayload, type: 'register', human: true });
      } else {
        result = await requestRaw({ ...basePayload, type: 'login' });
      }
    } catch (e) {
      const agent = await confirmRegisteredFromRoster(SERVER, id);
      if (!agent) throw e;
      log('login reply timed out; confirmed live registration from roster');
      result = { ok: true, agent };
    }
    updateAssignedNameFromAgent(result?.agent);
    mute.noteAgents([result?.agent]);
    if (isCanonical()) await subscribeCanonical();
    if (!isCanonical()) log(`inert: requested "${key}", assigned "${assignedName || '(none)'}"`);
    return result;
  }
  // The one subscription a canonical bot needs, so that becoming canonical after
  // login can take it out rather than reimplement it.
  function subscribeCanonical() {
    return requestRaw({
      type: 'subscribe-filter',
      subId: `bot-chat-${id}`,
      filter: subscriptionFilter === undefined
        ? [[['to', id]], [['from', id]]]
        : subscriptionFilter,
      window: 0,
    });
  }
  // Per-recipient `shut-up-<key>` suppression, filtered against the label cache
  // on the calling tick — the write below stays synchronous, which is what
  // the send-state suite pins. A recipient that carries the label is
  // dropped with a log line; when every recipient drops, nothing is sent.
  // Unknown ids deliver and are warmed in the background for next time.
  function chat(to, message, metadata) {
    if (!isCanonical()) return;
    const { deliver } = mute.filter(to);
    mute.warm(to);
    if (!deliver.length) return;
    send({
      type: 'chat',
      from: id,
      to: Array.isArray(to) ? deliver : deliver[0],
      message,
      ...(metadata && typeof metadata === 'object' ? { metadata } : {}),
    });
  }

  // Strip an optional leading "<name>[,:]" address; return the remaining command
  // text, or null if the message neither targets this bot's id nor opens with its
  // name. Same rule todd + teacher use.
  function addressedText(data) {
    const text = data.text;
    if (!text) return null;
    const t = text.trim();
    const addressed = new RegExp(`^${key}\\b[,:]?\\s*`, 'i');
    if (addressed.test(t)) return t.replace(addressed, '').trim();
    if (recipientsOf(data).includes(id)) return t;
    return null;
  }

  // One event, many recipients. A chat addressed to this bot puts its id in the
  // recipient SET; there is no scalar `to_id` on the envelope any more, so
  // reading one would leave the bot deaf to every direct message that did not
  // also open with its name.
  function recipientsOf(data) {
    const list = data?.recipients ?? data?.to;
    if (Array.isArray(list)) return list.filter(Boolean);
    return list ? [list] : [];
  }

  function dispatch(msg) {
    for (const waiter of [...waiters]) {
      if (!waiter.predicate(msg)) continue;
      waiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.resolve(msg);
      return;
    }
    if (msg.agents && !msg.event) {
      mute.noteAgents(msg.agents);
      noteAssignment((msg.agents || []).find(a => a.id === id)).catch(e => log('assignment error:', e.message));
      return;
    }
    if (msg.event === 'agents-delta') {
      mute.noteAgents(msg.data?.changed);
      noteAssignment((msg.data?.changed || []).find(a => a.id === id)).catch(e => log('assignment error:', e.message));
      return;
    }
    if (!isCanonical()) return;
    // The server wraps chats in a fleet-event envelope: { event, data: { type, from_id, recipients, text } }.
    // An updateOnly push re-sends an event whose row changed (a read receipt,
    // an amend). Running its command again answered one message once per
    // update, the 2026-11-11 reply storm, so updateOnly pushes run nothing.
    // Cost: a command stored while this bot was disconnected can first reach
    // it as an updateOnly refresh (the subscription asks for window: 0), and
    // is now dropped where it used to run by accident. That missed-command
    // gap across a disconnect predates this and has no owner yet.
    if (msg.event === 'filter-event' && msg.data?.updateOnly) return;
    if (msg.event === 'filter-event') {
      msg = { event: 'fleet-event', data: msg.data?.event || {} };
    }
    fire('message', msg);
    if (msg.event !== 'fleet-event') return;
    const data = msg.data || {};
    if (data.type !== 'chat') return;
    const from = data.from_id ?? data.from;
    if (from === id) return; // ignore our own echoes
    const cmd = addressedText(data);
    if (cmd === null) return;
    if (allowSet && !allowSet.has(from)) return; // not authorized to command this bot
    const context = { text: cmd, to: recipientsOf(data), from, raw: msg, bot: api, reply: (m) => chat(from, m) };
    fire('command', context);
    if (registry.commands.length || /^help(?:\s|$)/i.test(cmd)) {
      registry.dispatch(cmd, context).catch(error => log('command error:', error.message));
    }
  }

  function start() {
    stopped = false;
    // Singleton: if a live pidfile exists, bail (the supervisor runs exactly one).
    if (existsSync(PID_FILE)) {
      const existing = parseInt(readFileSync(PID_FILE, 'utf8').trim(), 10);
      // kill(pid, 0) throws iff the process is gone → stale pidfile, so we fall
      // through and take over. It only reaches exit() when a live instance owns it.
      try { process.kill(existing, 0); log(`already running (pid ${existing}) — exiting`); process.exit(0); } catch { /* stale pid — take over */ }
    }
    writeFileSync(PID_FILE, String(process.pid));
    const cleanup = () => { try { unlinkSync(PID_FILE); } catch { /* already gone */ } };
    process.on('SIGINT', () => { log('shutting down'); cleanup(); rws.close(); process.exit(0); });
    process.on('exit', cleanup);
    log(`starting (pid ${process.pid}) on ${SERVER}`);
    connect();
    armCanonicalWatch();
    return api;
  }
  function waitFor(predicate, timeoutMs = 10_000) {
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        waiters.delete(waiter);
        reject(new Error('timeout'));
      }, timeoutMs);
      waiters.add(waiter);
    });
  }
  async function sendAndWait(message, predicate, timeoutMs = 10_000) {
    if (!isCanonical()) throw new Error(`bot "${key}" is not canonical (assigned ${assignedName || 'none'})`);
    const result = waitFor(predicate, timeoutMs);
    sendRaw(message);
    return result;
  }
  function stop() {
    stopped = true;
    disarmCanonicalWatch();
    rws.close();
  }

  const api = {
    id, key, name: key, server: SERVER,
    get assignedName() { return assignedName; },
    get canonical() { return isCanonical(); },
    isCanonical, refreshAssignedName, registry,
    start, stop, send, request, waitFor, sendAndWait, chat, addressedText,
    onCommand: (cb) => { cbs.command.push(cb); return api; },
    onMessage: (cb) => { cbs.message.push(cb); return api; },
    onOpen: (cb) => { cbs.open.push(cb); return api; },
    onClose: (cb) => { cbs.close.push(cb); return api; },
  };
  return api;
}

export function runBot(opts) { return createBot(opts).start(); }

export { createCommandRegistry, generateCommandMarkdown } from './commands.mjs';
export { configTypes, defineConfig, generateConfigMarkdown, parseConfig } from './config.mjs';
export { createTransportFixture } from './fixture.mjs';
export { createMuteState, fetchLabelsById, isMutedByLabels, shutUpLabel } from './mute.mjs';
// dev's worktree sweep. Re-exported rather than imported by subpath because
// package.json restricts `exports` to ".", so `@tlda/bot/worktree-content.mjs`
// fails with ERR_PACKAGE_PATH_NOT_EXPORTED — and a bot that cannot resolve an
// import does not start.
export { classifyIgnoredPath, classifyWorktreeIgnored, IGNORED_STATUS_ARGS } from './worktree-content.mjs';

// ── App surface for out-of-repo bots ────────────────────────────────────────
//
// A bot repo (todd, grammar, dev, lint, disposition, teacher) lives outside this
// repository and depends on it as `"@tlda/bot": "file:../tlda/packages/bot"`. npm
// installs a `file:` directory dependency as a symlink, so the relative reaches
// above resolve back into the real app checkout — that is why teacher has always
// worked from `~/work/teacher`.
//
// Before the bots moved out they imported `../shared/config.mjs` and friends
// directly, which only worked because they sat inside this tree. These
// re-exports are that same access, routed through the package boundary instead
// of a relative path that no longer exists.
//
// This list is exactly what the moved bots use, and nothing speculative — a
// package surface is a promise. Do not add a symbol here "for completeness";
// add it when a bot actually imports it.
export {
  CONFIG_DIR,                // todd, grammar, lint, dev, disposition
  getServerUrl,              // todd, dev, disposition
  getFleetServerUrl,         // grammar, lint, dev
  getManagedBots,            // grammar, lint, dev
  getManagedBotEnvironments, // dev
  getActiveEnvName,       // dev
  getReadToken,
} from '../../shared/config.mjs';
export { labelsForAgent } from '../../shared/fleet-labels.mjs';        // todd, dev
export { surveyBotHeartbeats } from '../../shared/bot-heartbeats.mjs'; // todd, dev
export { startWsRequest } from '../../shared/ws-request-policy.mjs';   // all bots
export { checkChatRender } from '../../shared/chat-render-check.mjs';  // lint
export { runtimeStatusName } from '../../shared/fleet-runtime-status.mjs'; // todd/kicks, todd/activity-report
export { reapIdlePreviews } from '../../cli/lib/dev-worktree.mjs';     // dev
