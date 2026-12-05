/**
 * Fleet tools module — imported by the unified MCP server (index.mjs).
 * Exports: getFleetTools(), handleFleetTool(), initFleet()
 */
import { wakeStartedLine } from '../shared/wake-started.mjs';
import { describeFetchError } from '../shared/fetch-error.mjs';
import { execSync, execFileSync, exec, execFile } from 'child_process';
import { CHAT_MARK_COLORS, formatChatMarks, formatChatPlan, slideLabel } from '../shared/chat-marks.mjs';
import crypto from 'node:crypto';
import { CHAT_TEXT_PROPERTIES, ROSTER_PROPERTIES } from '../shared/fleet-messaging-schema.mjs';
import { authoredChatRequestHash, retainedChatRetryParams } from '../shared/fleet-chat-request.mjs';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { AsyncLocalStorage } from 'node:async_hooks';
import Database from 'better-sqlite3';
import { fileURLToPath } from 'url';
// SearchIndex (search-index.sqlite) replaced by server-side fleet-search WS operation.
// FleetStore import removed — MCP server is a REST client, no direct DB access
import { SessionExtractor, EventExtractor, TldaExtractor } from './playback/extractors.mjs';
import { createPlayback, getPlayback, listPlaybacks, editPlayback, playbackTranscript } from './playback/storage.mjs';
import { ledger } from './identity.mjs';
import { formatMessage, formatActivity, formatAnnotationRef } from './format-annotation.mjs';
import { displayZoneOptions } from '../shared/display-time.mjs';
import { loadServerConfig } from '../shared/config.mjs';
import { formatViewingHint } from './viewing-hint.mjs';
import { parseTimestamp } from './lib/parse-timestamp.mjs';
import { missingLocalReferences, missingLocalReferencesRefusal, processMessageText } from '../shared/message-processing.mjs';
import { announcePageTop, announcePageBottom } from '../shared/pagination-announce.mjs';
import { compactPrettyResult, indentPrettyResult } from '../shared/activity-pretty-result.mjs';
import { observedTerminalReport } from '../shared/observed-terminal.mjs';
import { canonicalEventReference, parseCanonicalEventReference } from '../shared/canonical-references.mjs';
import { chatCardMarkdown } from '../src/fleet/chat-card-markdown.mjs';
import { eventBodyMarkdown } from '../src/fleet/thread-markdown.mjs';
import { formatTaskThreadPage, normalizeTaskThreadCursor } from '../shared/task-thread-page.mjs';
import { MAX_THREAD_PAGE_SIZE } from '../shared/fleet-search-limits.mjs';

// What a thread read is FOR, when the caller did not say otherwise.
//
// Skip, on the MCP default: "but yes i think chat should be the mcp's default",
// then "idk if like terminal messages are called chat" / "thoes too" -- so the
// conversation plus what agents say in their own terminal, with tool calls and
// results opt-in.
//
// `activity` is in the list because terminal prose IS an activity row; the tool
// traffic is then removed by `excludeToolActivity`, because prose and tool calls
// share that one type and no type list can separate them. `amend` is in because
// it carries corrected chat text. `login`, `register` and `lifecycle` are out:
// they are not conversation.
const THREAD_CONVERSATION_TYPES = ['chat', 'amend', 'delegate', 'report', 'task_update', 'task_done', 'activity'];

// An explicit `types` from the caller overrides the default completely and
// brings tool activity back; that is the opt-in.
//
// Presence decides that, not length. An explicitly empty array has always meant
// every type -- neither of the length tests below matched it, so no filter was
// sent -- and reading it as "the caller said nothing" would quietly convert that
// into the conversation default. Only an ABSENT `types` takes the default.
function applyThreadTypeFilter(params, types) {
  if (types !== undefined) {
    if (types.length === 1) params.eventType = types[0];
    else if (types.length > 1) params.eventTypes = types;
    return;
  }
  params.eventTypes = THREAD_CONVERSATION_TYPES;
  params.excludeToolActivity = true;
}
import { resolveFilePath, uploadFileToServer } from '../shared/chat-file-processing.mjs';
import { rewriteMarkdownDepsToUrls } from '../shared/markdown-deps.mjs';
import { listMarkdownSectionIds, selectMarkdown } from '../shared/markdown-selector.mjs';
import { checkChatRender as checkSharedChatRender } from '../shared/chat-render-check.mjs';
import { formatSpawnModelSummary, validateSpawnModelSelection } from '../shared/spawn-model-validation.mjs';
import { buildFleetSearchFilters, looksLikeMistypedFilterKey, parseSearchQuery } from '../shared/fleet-search-query.mjs';
import { formatActivityHealthStatus } from '../shared/activity-health.mjs';
import {
  INBOX_STATUSES,
  INBOX_VIEWS,
  DELIVERY_CHANNELS,
  formatAttentionReceipt,
  normalizeInboxStatus,
  normalizeInboxView,
  parsePriorityPhrase,
  validateInboxStatus,
  validateDeliveryChannel,
} from '../shared/inbox-attention.mjs';
import { createOperationMailbox, operationMailboxStartedResult, operationMailboxCompletion } from '../shared/operation-mailbox.mjs';
import {
  PENDING_ATTACHMENT_FOOTNOTE,
  formatRecipientAttachmentRef,
  hasPendingAttachmentPlaceholders,
  pendingAttachmentPlaceholder,
  readerFetchAttachment,
  recipientAttachmentRef,
} from '../shared/inbox-reference-materialization.mjs';
import {
  THREAD_HYDRATE_MAX_IMAGES,
  describeImageAttachment,
  extractImageRefAlts,
  isImageAttachment,
  resolveEventImages,
  substituteImageRefs,
} from '../shared/image-attachments.mjs';
import { getActiveEnvName, getRereadNotice } from '../shared/config.mjs';
import { formatModelOptionWarnings, listModels as listSpawnModels, normalizeSpawnModelKwargs } from '../agent-launch/models.mjs';
import {
  defaultDaemonConfigPath,
  readDaemonConfig,
  withDaemonModelAliases,
} from '../agent-launch/permission-ledger.mjs';
import { classifyLaunder } from '../agent-runtime/launder-classifier.mjs';
import { applyNonClaudeRolePack } from '../shared/task-role-routing.mjs';
import { PSEUDO_LABELS, parseFilter, evalExpr } from '../shared/fleet-labels.mjs';
import { runtimeStatusName } from '../shared/fleet-runtime-status.mjs';
import { normalizeRefNumber as _normalizeRefNumber, refTypeForName as _refTypeForName, buildTheoremRefRegex as _buildTheoremRefRegex } from '../shared/doc-refs.mjs';
import { harnessFromEnv, harnessHydratesMcpImages, harnessKindFromEnv } from './lib/harness-adapters.mjs';
import { acquirePaneInputLock, readParkedWake, writeParkedWake, clearParkedWake } from '../shared/pane-input-lock.mjs';
import { agyComposerRegion } from '../shared/agy-composer.mjs';
import { seatUsageLinesFromSeats } from '../shared/spawn-model-options.mjs';
import { timerSetEventIdFromAck, timerSetMessage } from './lib/timer-protocol.mjs';
import WebSocket from 'ws';
import {
  FleetTransportOutbox,
  isRetryableTransportError,
  rejectWsRequests,
  resetWsRequestIdleTimers,
  ResilientWS,
  startWsRequest,
  WsReconnectBuffer,
} from '../shared/fleet-transport.mjs';
import { createFleetOperationTransport } from '../shared/fleet-operation-transport.mjs';
import { formatLoginMarker } from '../agent-runtime/daemon-jsonl-hot-path.mjs';
import { codexAwaitingInputAfterInterrupt, codexFooterContent, codexIdleFooter, dialogAwaitingKeypress, stripGhostSpans } from '../agent-runtime/status-classifier.mjs';
import { resolveMintFacts } from '../daemon/mint-store.mjs';
import { matchesLocalParentThread, parentTranscriptContainsToolUse, sessionMayHaveNativeChildren, subagentForToolUse } from './lib/native-parent-thread.mjs';
import { normalizeThreadFilterExpression } from './lib/thread-filter-normalize.mjs';
import { regionTransferDiff, transferRegion } from './lib/region-transfer.mjs';
import { brokerSocketUrl, createBrokerInbox } from './lib/broker-inbox.mjs';
import { createChannelDiagnostics } from './lib/channel-diagnostics.mjs';
import { createTerminalNoticeGate, isInboxNoticeText, isOrdinaryAgyMail } from './lib/terminal-notice-gate.mjs';
import { enqueueCodexInboxNotice, findPendingCodexInboxDoorbell, isOrdinaryCodexInboxNotice } from './lib/codex-inbox-queue.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(__dirname, 'bin');

// Get the Claude Code process's working directory (the agent's project root).
// process.env.PWD reflects the MCP's own cwd (set to /work/tlda for module
// resolution), NOT the agent's project directory. Instead, read the parent
// process's cwd via lsof — that's the claude process that spawned this MCP.
let _agentCwdCache = null;
function getAgentCwd() {
  if (_agentCwdCache !== null) return _agentCwdCache;
  try {
    const out = execSync(`lsof -a -d cwd -p ${process.ppid} 2>/dev/null`, { encoding: 'utf8', timeout: 3000 });
    const line = out.trim().split('\n').find(l => /\s+cwd\s+/.test(l));
    if (line) {
      const cwd = line.trim().split(/\s+/).pop();
      if (cwd && cwd.startsWith('/')) {
        _agentCwdCache = cwd;
        return cwd;
      }
    }
  } catch (e) { process.stderr.write(`[fleet] agent cwd detection failed: ${e.message}\n`); }
  _agentCwdCache = process.env.PWD || null;
  return _agentCwdCache;
}

function loginRouteFields() {
  const cwd = getAgentCwd() || process.env.PWD || null;
  const machineId = process.env.TLDA_MACHINE_ID || os.hostname().split('.')[0];
  const envName = getActiveEnvName();
  const daemonKey = process.env.FLEET_DAEMON_KEY || (machineId && envName ? `${machineId}:${envName}` : null);
  let detectedTmux = process.env.FLEET_TMUX_SESSION || null;
  if (!detectedTmux && process.env.TMUX) {
    try {
      const tmuxSession = execSync('tmux display-message -p "#{session_name}"', { encoding: 'utf8', timeout: 3000 }).trim();
      if (tmuxSession.startsWith('fleet-')) detectedTmux = tmuxSession;
    } catch {
      // Tmux auto-detection is optional; login still proceeds without a tmux name.
    }
  }
  return {
    cwd,
    machineId,
    envName,
    daemonKey,
    detectedTmux,
    project: projectForCwd(cwd, { configDir: CONFIG_DIR, envName }) || undefined,
  };
}

// The coalesce key for a channel login, and the payload is part of it.
//
// A keyed durable operation retains ONE identity per key and reuses it on
// retry, so the transport refuses a changed payload under that identity —
// correctly, because the server dedupes on operation_id and a second payload
// under the first one's id is a lie about what was queued.
//
// `loginRouteFields()` is not constant across calls. `cwd` and `project` follow
// the agent's working directory, and `detectedTmux` comes from an `execSync`
// with a 3s timeout that answers `null` when it loses the race. So keying only
// on the agent id promises a stable payload that this call site cannot deliver:
// once a login returns `{queued: true}` — which is what a login that missed its
// deadline returns, i.e. exactly the reconnect this runs on — the entry is
// retained pinned to those facts, and the NEXT reconnect throws
// "payload changed" synchronously out of `onOpen`.
//
// Nothing catches it there. The socket stays OPEN, the server receives zero
// login frames, so it never sets `_tldaAgentId` and `openMcpSocketsForAgent`
// finds nothing: a live process holding an open socket, reported as
// `no-open-mcp-socket` → `no-channel`, forever, until someone calls `login()`
// by hand. Measured on 2026-08-27: 42 `no-channel` symptoms for one agent in a
// day, with no wake in the daemon log against any of them.
//
// Including the facts in the key makes changed facts a DIFFERENT operation with
// its own id, which is what they are. Identical facts still coalesce, so the
// "resume the queued login rather than duplicate it" property this key was
// added for is unchanged; only the unrepresentable case stops being an
// exception thrown into an event handler.
export function channelLoginCoalesceKey(agentId, loginBody) {
  const facts = crypto.createHash('sha256').update(JSON.stringify(loginBody)).digest('hex').slice(0, 12);
  return `channel-login:${agentId}:${facts}`;
}

// A task's headline when the caller gave none: its opening sentence, else its
// opening line. A task row is ONE line -- `[id] agent | status | description |
// age` in tasks(), and the same shape in inbox() -- so this must never return a
// newline. Slicing the raw message did, and a message opening with a heading
// broke the row across two lines with the id on one and the title on the other.
export function deriveTaskDescription(message) {
  const text = typeof message === 'string' ? message : '';
  const firstSentence = text.match(/^[^.!?\n]{5,60}[.!?]/);
  if (firstSentence) return firstSentence[0];
  const firstLine = text.split('\n').find(line => line.trim()) || '';
  return firstLine.trim().slice(0, 60).trimEnd();
}

// Resolve a chat-like message body from the tool args. Two forms:
//   - { [bodyField] } : an inline string → body = value, no source provenance.
//   - { file, selector } : read the markdown file (agent-side — the file is on
//     the agent's machine, not the server's), select markdown structurally using
//     the CSS selector engine, and bake its markdown as the body. Bare words are
//     treated as the common heading-id shorthand.
// Returns { body, source } on success or { error } with a human-readable message.
function resolveChatBody(args, agentCwd, { bodyField = 'message', bodyLabel = 'message' } = {}) {
  const hasFile = typeof args.file === 'string' && args.file.trim();
  const inlineBody = args[bodyField];
  const hasMessage = typeof inlineBody === 'string' && inlineBody.length > 0;
  if (hasFile) {
    if (hasMessage) return { error: `Provide either \`${bodyField}\` or \`file\`+\`selector\`, not both.` };
    const selectorArg = typeof args.selector === 'string' ? args.selector.trim() : '';
    if (!selectorArg) return { error: 'The `file` form needs a `selector`, e.g. "#the-plan", ".app", or "h2".' };
    const abs = resolveFilePath(args.file, agentCwd);
    if (!fs.existsSync(abs)) return { error: `File not found: ${abs}` };
    let content;
    try { content = fs.readFileSync(abs, 'utf8'); }
    catch (e) { return { error: `Could not read ${abs}: ${e.message}` }; }
    const selector = markdownSelectionSelector(selectorArg);
    const result = selectMarkdown(content, selector);
    if (result.error) {
      const ids = listMarkdownSectionIds(content);
      const avail = ids.length ? `\nSections in this file: ${ids.join(', ')}` : '\n(no headings found in this file)';
      return { error: `${result.error}${avail}` };
    }
    return { body: result.body, source: { file: abs, selector: selectorArg } };
  }
  if (hasMessage) return { body: inlineBody, source: null };
  return { error: `Missing ${bodyLabel}: provide \`${bodyField}\`, or \`file\`+\`selector\`.` };
}

function markdownSelectionSelector(selector) {
  const value = String(selector ?? '').trim();
  if (!value) return value;
  if (/^[A-Za-z][\w:-]*$/.test(value)) return `#${value}`;
  return value;
}

function isInInlineCode(line, index) {
  let ticks = 0;
  for (let i = 0; i < index; i++) {
    if (line[i] === '`') ticks++;
  }
  return ticks % 2 === 1;
}

function containsLegacySuggestionsBlock(body) {
  const lines = String(body || '').split('\n');
  let inFence = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^(```|~~~)/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const openIdx = line.indexOf('<suggestions>');
    if (openIdx >= 0 && !isInInlineCode(line, openIdx)) return true;
    const closeIdx = line.indexOf('</suggestions>');
    if (closeIdx >= 0 && !isInInlineCode(line, closeIdx)) return true;
  }
  return false;
}

// Inline suggestion section — the forget-proof, markdown-native authoring surface
// for chat-authored chips. Written ANYWHERE in a message, a recognized section
// does two things at once:
//   (a) RENDERS AS NORMAL MARKDOWN (bold name + description), left in the body, and
//   (b) is HARVESTED into suggestion chips at the bottom of chat.
// One construct, two effects.
//
// Marker — a `.suggest` class on a section heading (pandoc heading-attribute
// style, the form Skip pictured). The heading TEXT is free; the `.suggest` class
// is the trigger, so a plain "## Suggestions" heading is NEVER harvested by
// accident — only an explicit opt-in fires:
//
//   ## Pick one {.suggest}
//   - **ship it** — proceed with the reviewed change
//   - **hold** — wait for the test rig *​/hold*
//
// Item grammar is PURE MARKDOWN — no pipes:
//   - `**name**`  = the chip label AND the default sent-payload.
//   - anything between the bold name and the command = optional description (chip
//     hover) — the separator is forgiving: a dash, a period, or nothing all work
//     (`**x** — d`, `**x**. d`, `**x** d`, `**x**` all parse).
//   - `*command*` = OPTIONAL explicit command, only when the sent-payload differs
//                   from the name. No italic → clicking sends the name.
//   - no `**bold**` → the FIRST WORD is the name (graceful degrade, never errors).
// NO group field: the GROUP is implicit — **each `.suggest` section is one group**,
// and multiple `.suggest` sections anywhere in the message give multiple groups.
// (This is why inline does NOT share the end-block's `parseSuggestionFields`
// helper — the end-block keeps explicit `label|hover|command|group|target` pipes;
// inline is a different, pure-markdown grammar.)
//
// The pre-pass strips ONLY the `{.suggest}` attribute from the heading — the
// items are already clean markdown and stay as the author wrote them (bold name +
// description). The optional italic `*command*` is stripped from the rendered body
// when INLINE_STRIP_RENDERED_COMMAND is true (kept verbatim otherwise); either way
// it is harvested as the chip's command. A section is the `.suggest` heading plus
// the contiguous list under it (one blank-line gap allowed); it ends at the first
// blank line, non-list line, next heading, or code fence.
const INLINE_SUGGEST_HEADING = /^(#{1,6})\s+(.*?)\s*\{([^}]*)\}\s*$/;
const attrHasSuggest = (attrBlob) => /(?:^|\s)\.suggest(?:\s|$)/.test(attrBlob);
// A single-`*` italic run that is NOT part of a `**bold**` marker.
const INLINE_ITALIC_COMMAND = /(?<!\*)\*(?!\*)([^*\n]+?)\*(?!\*)/;
const INLINE_BOLD_NAME = /\*\*([^*\n]+?)\*\*/;
// Whether to drop the italic `*command*` from the RENDERED message body (it is
// always harvested into the chip regardless). Skip's eyeball call — flip in one place.
const INLINE_STRIP_RENDERED_COMMAND = false;

// Parse one item's markdown (the text after its `- `) into a chip + the cleaned
// line to render. Returns { suggestion, rendered } or { error }.
function parseInlineItem(content) {
  let work = content;
  // 1. optional explicit command = an italic run (not part of a bold marker).
  let command = null;
  const im = work.match(INLINE_ITALIC_COMMAND);
  if (im) command = im[1].trim();
  // The body either keeps the italic verbatim or drops it (Skip's render call).
  const renderedInner = (INLINE_STRIP_RENDERED_COMMAND && im)
    ? (content.slice(0, im.index) + content.slice(im.index + im[0].length)).replace(/[\s—–-]+$/, '').trimEnd()
    : content.trimEnd();
  // For NAME/description parsing, work off the command-stripped text.
  if (im) work = work.slice(0, im.index) + work.slice(im.index + im[0].length);

  // 2. name = the first **bold** run; else graceful-degrade to the first word.
  let name, rest;
  const bm = work.match(INLINE_BOLD_NAME);
  if (bm) {
    name = bm[1].trim();
    rest = (work.slice(0, bm.index) + work.slice(bm.index + bm[0].length));
  } else {
    const w = work.trim();
    const firstWord = w.split(/\s+/)[0] || '';
    name = firstWord.replace(/[*_`]/g, '').trim();
    rest = w.slice(firstWord.length);
  }
  if (!name) return { error: 'missing a name' };

  // 3. description = whatever's left between name and command, minus a leading
  // separator — a dash, a period, or nothing (Skip: the separator is forgiving).
  const description = rest.replace(/^[\s.—–-]+/, '').replace(/[\s—–-]+$/, '').replace(/\s{2,}/g, ' ').trim();

  const suggestion = { label: name, command: command || name };
  if (description) suggestion.text = description;
  return { suggestion, rendered: renderedInner };
}

export function parseInlineSuggestions(body) {
  const text = String(body || '');
  const lines = text.split('\n');
  const out = [];
  const suggestions = [];
  let inFence = false;
  let sectionN = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (/^(```|~~~)/.test(trimmed)) { inFence = !inFence; out.push(line); continue; }
    if (inFence) { out.push(line); continue; }

    const hm = trimmed.match(INLINE_SUGGEST_HEADING);
    if (!hm || !attrHasSuggest(hm[3])) { out.push(line); continue; }

    // A `.suggest` section. The section IS one implicit group — its items form one
    // disjunctive chip group, distinct from every other section in the message
    // (the `#n` suffix guarantees distinctness even if two sections share a title).
    const headingText = hm[2].trim();
    sectionN += 1;
    const group = `${headingText || 'suggest'}#${sectionN}`;
    out.push(`${hm[1]} ${headingText}`);   // strip the {.suggest} attribute

    // Consume the list under it (allowing one blank-line gap after the heading).
    let j = i + 1;
    while (j < lines.length && lines[j].trim() === '') { out.push(lines[j]); j++; }
    for (; j < lines.length; j++) {
      const t = lines[j].trim();
      if (t === '' || /^(```|~~~)/.test(t) || /^#{1,6}\s/.test(t)) break;
      const itm = t.match(/^[-*]\s+(.+)$/);
      if (!itm) break;
      const parsed = parseInlineItem(itm[1]);
      if (parsed.error) return { error: `Inline suggestion at line ${j + 1} is ${parsed.error}.` };
      suggestions.push({ ...parsed.suggestion, group });
      const indent = lines[j].slice(0, lines[j].length - lines[j].trimStart().length);
      out.push(`${indent}- ${parsed.rendered}`);
    }
    i = j - 1;
  }

  return { body: out.join('\n'), suggestions };
}

async function postChatAuthoredSuggestions(suggestions, messageId) {
  const ts = Date.now();
  const stamped = suggestions.map((s, i) => ({
    id: `${activeAgentId()}:chat:${messageId || ts}:${i}`,
    label: s.label,
    text: s.text || '',
    command: s.command || null,
    kind: s.command ? 'action' : 'info',
    group: s.group || undefined,
    messageId,
    ts,
  }));
  const prev = await fleetFetch(`${TLDA_FLEET_SERVER}/api/suggestions`, { signal: AbortSignal.timeout(3000) });
  const prevData = await prev.json().catch(() => ({}));
  const retained = (prevData.suggestions || []).filter(s => s.from === activeAgentId() && String(s.messageId || '') !== String(messageId || ''));
  const res = await fleetFetch(`${TLDA_FLEET_SERVER}/api/suggestions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ agentId: activeAgentId(), suggestions: [...retained, ...stamped] }),
    signal: AbortSignal.timeout(3000),
  });
  const postData = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(postData.error || res.statusText);
  return stamped.length;
}

// A shared markdown file's images are includes that travel WITH it. They don't
// otherwise exist on the (possibly remote) server, so the renderer 404s them.
// Upload each locally-referenced image to the fleet server (where chat is
// viewed — NOT the doc server, which may be a different machine) and rewrite the
// body's refs to the served URL so they render inline. Resolution is relative to
// the FILE's own directory (its includes are written relative to it), via the
// shared scanMarkdownDeps detector. Returns { body, uploaded, missing }.
// Give a shared file's provenance chip a URL the reader can actually fetch.
//
// `source.file` is an absolute path on the SENDING agent's machine. The reader's
// browser talks to the fleet server, where that path does not exist, so a chip
// carrying only the path is unopenable by construction — which is why clicking a
// shared markdown file did nothing. Uploading the file here gives the chip a URL
// that resolves from anywhere.
//
// Never throws: the body is already baked into the message, so a failed upload
// costs the click-to-open affordance, not the content. The caller warns.
async function withUploadedSourceFile(source, fleetServerUrl) {
  if (!source?.file) return { source, error: null };
  try {
    const { url } = await uploadFileToServer(source.file, fleetServerUrl);
    return { source: { ...source, url }, error: null };
  } catch (e) {
    return { source, error: e.message };
  }
}

async function bundleSharedMarkdownImages(body, sourceFile, fleetServerUrl) {
  // The rewrite itself now lives in shared/markdown-deps.mjs, because a markdown
  // file shared as an ATTACHMENT needs the identical treatment on its own bytes
  // (see uploadAttachments in shared/message-processing.mjs). Two copies of this
  // loop would drift, and the two paths must agree about what a shared markdown
  // file's refs point at.
  return rewriteMarkdownDepsToUrls(body, path.dirname(sourceFile), async (abs) => {
    let { url } = await uploadFileToServer(abs, fleetServerUrl);
    // /api/upload returns a server-relative url; make it absolute against the
    // fleet origin so it resolves the same from any viewer (iPad, phone, laptop).
    if (url && !/^https?:/i.test(url)) url = `${fleetServerUrl.replace(/\/$/, '')}${url}`;
    return { url };
  });
}

function isMarkdownFileName(name = '') {
  const lower = String(name || '').toLowerCase();
  return lower.endsWith('.md') || lower.endsWith('.markdown');
}

// `macros` may be null (could not be loaded) — passed straight through to
// checkChatRender, which is what distinguishes that from an empty preamble.
function checkSharedMarkdownAttachments(inlineAttachments = [], macros = null) {
  const warnings = [];
  for (const att of inlineAttachments || []) {
    if (att?.broken || !att?.path || !isMarkdownFileName(att.name || att.path)) continue;
    let body = '';
    try {
      body = fs.readFileSync(att.path, 'utf8');
    } catch (e) {
      warnings.push({
        file: att.path,
        name: att.name || path.basename(att.path),
        issues: [`Could not read markdown file for render check: ${e.message}`],
      });
      continue;
    }
    const { validity } = checkChatRender(body, macros);
    if (validity.length) {
      warnings.push({
        file: att.path,
        name: att.name || path.basename(att.path),
        issues: validity,
      });
    }
  }
  return warnings;
}

// State file eliminated — all data through server REST API
const LOG_FILE = `${os.homedir()}/.claude/agent-messages.jsonl`;

// --- tlda integration ---
import { CONFIG_DIR, getRwToken, getServerUrl, getFleetServerUrl } from '../shared/config.mjs';
import { projectForCwd } from '../shared/project-for-cwd.mjs';
const TLDA_SERVER = getServerUrl();
const TLDA_WS_SERVER = TLDA_SERVER.replace(/^http/, 'ws');
// Fleet/event ops (chat, register, my-task, store-agents, roll-call,
// viewing, terminal-card, suggestions, education) target the GLOBAL event store.
// Doc/source ops (/api/projects/*) stay on TLDA_SERVER (per-resource, local via
// the daemon on the owning machine). When TLDA_FLEET_SERVER is unset this is
// identical to the single-endpoint behavior — set it to the Fly backend to put an
// agent's fleet presence on the shared store while doc work stays local.
const TLDA_FLEET_SERVER = getFleetServerUrl();
const TLDA_FLEET_WS_SERVER = TLDA_FLEET_SERVER.replace(/^http/, 'ws');
const _tldaToken = getRwToken();
let _activeToolEnv = null;
const _fleetTransportDbs = new Map();
const _fleetTransportOutboxes = new Map();
const _fleetTransportFlushTimers = new Map();
const _fleetTransportFlushesInFlight = new Map();
const _fleetTransportRecoveredAgents = new Set();
const WS_REQUEST_IDLE_MS = 45_000;

const ENV_SCOPED_TOOL_NAMES = new Set([
  'delegate', 'chat',
  'tasks', 'terminal', 'inbox', 'configuration',
  'label', 'lifecycle',
  'search', 'thread', 'interrupt', 'roster', 'viewer',
  'timer', 'subscription',
  'report',
  'propose_lecture_interval',
]);

function normalizeEnvArg(args = {}) {
  const env = typeof args?.env === 'string' ? args.env.trim() : '';
  return env || null;
}

function activeEnvName() {
  return getActiveEnvName(_activeToolEnv);
}

function activeFleetServerUrl() {
  return _activeToolEnv ? getFleetServerUrl(_activeToolEnv) : TLDA_FLEET_SERVER;
}

function activeStoreServerUrl() {
  return _activeToolEnv ? getServerUrl(_activeToolEnv) : TLDA_SERVER;
}

function rewriteActiveServerUrl(url) {
  if (!_activeToolEnv || typeof url !== 'string') return url;
  if (url.startsWith(TLDA_FLEET_SERVER)) return `${activeFleetServerUrl()}${url.slice(TLDA_FLEET_SERVER.length)}`;
  if (url.startsWith(TLDA_SERVER)) return `${activeStoreServerUrl()}${url.slice(TLDA_SERVER.length)}`;
  return url;
}

function annotateEnvResult(result, envName) {
  if (!result?.content?.length || result.content[0]?.type !== 'text') return result;
  const text = result.content[0].text || '';
  if (text.startsWith('Environment: ')) return result;
  return {
    ...result,
    content: [{ ...result.content[0], text: `Environment: ${envName}\n${text}` }, ...result.content.slice(1)],
  };
}

function sendOneShotWS(envName, type, params = {}, opts = {}) {
  const id = crypto.randomUUID();
  const loginId = opts.authenticateAgentId && type !== 'login' ? crypto.randomUUID() : null;
  const deadlineMs = opts.deadlineMs ?? opts.idleTimeoutMs ?? WS_REQUEST_IDLE_MS;
  const wsUrl = `${getFleetServerUrl(envName).replace(/^http/, 'ws')}/ws/fleet?agent=${encodeURIComponent(activeAgentId() || '')}`;
  return new Promise((resolve, reject) => {
    let settled = false;
    const ws = new WebSocket(wsUrl, { headers: _tldaToken ? { Authorization: `Bearer ${_tldaToken}` } : {} });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { ws.close(); } catch { /* best-effort cleanup; timeout is already reported */ }
      // Same read, same caller, same remedy -- this branch is only taken because
      // the tool named an env. A caller's deadline message must not depend on
      // which of the two sockets carried its query.
      reject(typeof opts.makeDeadlineError === 'function'
        ? opts.makeDeadlineError({ type, deadlineMs })
        : new Error(`fleet WS request timed out after ${deadlineMs}ms (env=${envName}, type=${type})`));
    }, deadlineMs);
    function finish(fn, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch { /* best-effort cleanup; original WS result wins */ }
      fn(value);
    }
    const sendRequest = () => ws.send(JSON.stringify({
      type,
      ...params,
      id,
      ...(opts.envelope ? {
        operation_id: params.operation_id || opts.envelope.operation_id,
        fleet_operation: opts.envelope,
      } : {}),
    }));
    ws.on('open', () => {
      if (loginId) {
        const route = loginRouteFields();
        ws.send(JSON.stringify({
          type: 'login',
          agent_id: opts.authenticateAgentId,
          id: loginId,
          tmux_session: route.detectedTmux || undefined,
          cwd: route.cwd || undefined,
          project: route.project,
          machine_id: route.machineId,
          env_name: route.envName,
          daemon_key: route.daemonKey || undefined,
          metadata: { kind: harnessFromEnv().kind },
        }));
      } else {
        sendRequest();
      }
    });
    ws.on('message', data => {
      let msg;
      try { msg = JSON.parse(String(data)); } catch { return; }
      if (loginId && msg.id === loginId) {
        if (msg.error) {
          const detail = typeof msg.error === 'object' && msg.error !== null ? msg.error : { message: msg.error };
          const err = new Error(detail.message || String(msg.error));
          Object.assign(err, detail);
          err.serverRejected = true;
          finish(reject, err);
          return;
        }
        sendRequest();
        return;
      }
      if (msg.id !== id) return;
      if (msg.error) {
        const detail = typeof msg.error === 'object' && msg.error !== null ? msg.error : { message: msg.error };
        const err = new Error(detail.message || String(msg.error));
        Object.assign(err, detail);
        // Server verdict, same as the channel path above -- see fleet-tools
        // onMessage and isRetryableTransportError.
        err.serverRejected = true;
        finish(reject, err);
      } else {
        finish(resolve, msg.result);
      }
    });
    ws.on('error', err => finish(reject, new Error(`fleet WS ${envName} not reachable: ${err.message}`)));
    ws.on('close', () => {
      if (!settled) finish(reject, new Error(`fleet WS ${envName} closed before ACK (type=${type})`));
    });
  });
}

function fleetTransportOutboxPath(agentId) {
  const digest = crypto.createHash('sha256').update(agentId).digest('hex').slice(0, 20);
  return path.join(CONFIG_DIR, `mcp-fleet-transport-${digest}.sqlite`);
}

function getFleetTransportOutbox(agentId) {
  if (!agentId) throw new Error('fleet transport outbox requires agent identity');
  const existing = _fleetTransportOutboxes.get(agentId);
  if (existing) return existing;
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  const db = new Database(fleetTransportOutboxPath(agentId));
  const outbox = new FleetTransportOutbox(db);
  _fleetTransportDbs.set(agentId, db);
  _fleetTransportOutboxes.set(agentId, outbox);
  return outbox;
}

// Fleet store — REMOVED. MCP server is a REST client; all reads/writes go through the dashboard server.
// All server fetches go through fleetFetch — adds a timeout so tool handlers
// never hang when the server is down. Without this, Claude Code kills the
// MCP process (SIGKILL) after its own internal timeout.
function fleetFetch(url, opts = {}) {
  const timeoutMs = 10_000;
  if (!opts.signal) opts.signal = AbortSignal.timeout(timeoutMs);
  return fetch(rewriteActiveServerUrl(url), opts);
}

let _spawnModelCatalog = null;
let _spawnModelCatalogAt = 0;
async function getSpawnModelCatalog({ maxAgeMs = 60_000 } = {}) {
  if (_spawnModelCatalog && Date.now() - _spawnModelCatalogAt < maxAgeMs) return _spawnModelCatalog;
  const daemonConfig = readDaemonConfig(defaultDaemonConfigPath(CONFIG_DIR));
  const data = listSpawnModels(withDaemonModelAliases({}, daemonConfig));
  _spawnModelCatalog = data;
  _spawnModelCatalogAt = Date.now();
  return data;
}

// Each seat a mint from this agent can land on, with what is left and when it
// resets: the same daemon probe the Mint UI reads. Null when it cannot be read;
// a mint never waits on or fails for it.
// How long a mint will wait for the seat reading. It is the daemon's held
// reading, answered from memory, so this bounds only the round trip; a slow
// or absent reply means no warning, never a held-up mint.
const MINT_SEAT_USAGE_TIMEOUT_MS = 2000;

// Each seat a mint from this agent can land on, as the mint daemon holds it.
// Given the mint's model, the reply also carries what the daemon's mint will do
// with that seat (`mint.verdict`: refuse, warn, or nothing).
async function mintSeatUsage({ timeoutMs = MINT_SEAT_USAGE_TIMEOUT_MS, model = null, cwd = null, force = false, machine = null, permissionRequest = null } = {}) {
  try {
    const params = new URLSearchParams({ target: 'fresh-spawn-current', user: activeAgentId() || '', cwd: cwd || getAgentCwd() || '' });
    if (model) params.set('model', model);
    if (machine) params.set('machine', machine);
    if (force) params.set('force', '1');
    if (permissionRequest) params.set('permission', permissionRequest);
    const res = await fleetFetch(`${TLDA_FLEET_SERVER}/api/fleet/seat-usage?${params}`, { signal: AbortSignal.timeout(timeoutMs) });
    const data = await res.json();
    if (!data?.ok) return { error: data?.error || `HTTP ${res.status}` };
    return { seats: data.seats, machine: data.machine_id || null, mint: data.mint || null };
  } catch (e) {
    return { error: e?.name === 'TimeoutError' ? `no reply within ${timeoutMs}ms` : (e.message || String(e)) };
  }
}

function formatMintSeats(reading) {
  if (!reading || reading.error) return `Seats: usage could not be read (${reading?.error || 'no reply'})`;
  if (!reading.seats) return 'Seats: no usage read yet on the mint machine; it is being read now';
  const lines = seatUsageLinesFromSeats(reading.seats);
  return lines.length ? [`Seats on ${reading.machine || 'the mint machine'}:`, ...lines].join('\n') : 'Seats: no usage reported';
}

// What the mint daemon says a mint onto this seat does: refuse (exhausted, no
// force), warn (low, or exhausted and forced), or nothing. It is the verdict the
// daemon's mint enforces, read before anything is reserved. No reading, or no
// reply in time, is no verdict: the daemon still enforces at mint.
function mintSeatNotice(reading) {
  return reading?.mint?.verdict || null;
}

async function spawnMachineChoices() {
  try {
    const res = await fleetFetch(`${TLDA_FLEET_SERVER}/api/health`);
    const data = await res.json();
    if (!Array.isArray(data?.machines)) return { unknown: 'unreported' };
    return { machines: data.machines };
  } catch {
    return { unknown: 'unreachable' };
  }
}

export function formatSpawnMachinesSummary(result) {
  if (result?.unknown === 'unreachable') return 'Machines: (unknown — server unreachable)'
  if (result?.unknown === 'unreported') return 'Machines: (connected daemons not reported by this server build)'
  const machines = result?.machines || []
  if (!machines.length) return 'Machines: (none connected)'
  return `Machines: ${machines.join(', ')}`
}

function configuredSpawnProfileNames() {
  try {
    const daemonConfig = readDaemonConfig(defaultDaemonConfigPath(CONFIG_DIR));
    const profiles = daemonConfig?.profiles && typeof daemonConfig.profiles === 'object' && !Array.isArray(daemonConfig.profiles)
      ? daemonConfig.profiles
      : {};
    return Object.keys(profiles).sort();
  } catch (e) {
    process.stderr.write(`[fleet] could not read daemon profiles for tool schema: ${e.message}\n`);
    return [];
  }
}

function spawnPermissionDescriptions() {
  const profiles = configuredSpawnProfileNames();
  const profileText = profiles.length
    ? `Configured daemon profiles now: ${profiles.join(', ')}.`
    : 'No daemon profiles are currently configured.';
  return {
    profileNames: profiles,
    permissionRequest: `Configured daemon permission profile/spec. ${profileText} The daemon clamps it to the spawner, project, model, and local box policy.`,
  };
}

async function validateSpawnRequest(opts = {}) {
  const model = opts.model;
  const kind = opts.kind;
  if (!model && !kind) return { error: null, warnings: [] };
  const catalog = await getSpawnModelCatalog();
  const result = validateSpawnModelSelection({ model, kind }, catalog);
  if (!result.ok) return { error: result.error, warnings: [] };
  const daemonConfig = readDaemonConfig();
  const config = withDaemonModelAliases({}, daemonConfig);
  const reserved = new Set([
    'agent', 'fresh', 'refresh', 'respawn', 'name', 'model', 'cwd', 'permission',
    'permissions', 'policy', 'permissionRequest', 'iLikeToLiveDangerously', 'mode', 'kind', 'force', 'machine',
  ]);
  const kwargs = { ...(opts.modelOptions && typeof opts.modelOptions === 'object' && !Array.isArray(opts.modelOptions) ? opts.modelOptions : {}) };
  for (const [key, value] of Object.entries(opts)) {
    if (!reserved.has(key) && value != null && value !== '') kwargs[key] = value;
  }
  try {
    const normalized = normalizeSpawnModelKwargs({ model, ...kwargs }, { config });
    // A warned value is still a legal choice. It launches, and it says so.
    return { error: null, warnings: normalized.warnings };
  } catch (e) {
    return { error: e.message || String(e), warnings: [] };
  }
}

function spawnModelOptionsFromArgs(opts = {}) {
  const reserved = new Set([
    'agent', 'fresh', 'refresh', 'respawn', 'name', 'model', 'cwd', 'permission',
    'permissions', 'policy', 'permissionRequest', 'iLikeToLiveDangerously', 'mode', 'kind', 'force', 'machine',
  ]);
  const out = { ...(opts.modelOptions && typeof opts.modelOptions === 'object' && !Array.isArray(opts.modelOptions) ? opts.modelOptions : {}) };
  for (const [key, value] of Object.entries(opts)) {
    if (!reserved.has(key) && value != null && value !== '') out[key] = value;
  }
  return out;
}

// A bare token is an agent name — names are opaque atoms, so `chief:day` is one
// whole name and no syntax rule can tell it from a mistyped `sinse:`. When such
// a token matches nobody, say which reading it got and what the real keys are.
function mistypedKeyHint(names) {
  const suspects = (names || []).filter(looksLikeMistypedFilterKey);
  if (!suspects.length) return '';
  return ` Read as ${suspects.length > 1 ? 'agent names' : 'an agent name'} — filter keys are from:, to:, involving:, agent:, type:, role:, since:, before:.`;
}

function logEvent(event) {
  const entry = { ...event, timestamp: new Date().toISOString() };
  try {
    fs.appendFileSync(LOG_FILE, JSON.stringify(entry) + '\n');
  } catch (e) {
    process.stderr.write(`[fleet] logEvent JSONL write failed: ${e.message}\n`);
  }
}

// --- Identity ---
// Simple: $FLEET_ID env var = your identity. Spawned agents claim it with login().
// No JSONL scanning, no state file reading, no guessing.
const ALIVE_THRESHOLD_MS = 10 * 60 * 1000;
let BASE_AGENT_ID = process.env.FLEET_ID || null;
const PARENT_AGENT_ID = process.env.FLEET_ID || null;
const TOOL_IDENTITY = new AsyncLocalStorage();
export function activeAgentId() {
  return TOOL_IDENTITY.getStore()?.agentId || BASE_AGENT_ID;
}
function activeNativeBinding() {
  return TOOL_IDENTITY.getStore()?.nativeBinding || null;
}
// Ref tokens created by tlda_highlight — keyed by «annotation:label» token
const _refTokens = new Map();

// Most recent tlda project this agent is working with — set by monitor_add and
// used by chat() to stamp outgoing messages with { doc, version } so the
// recipient knows which document state the sender was reasoning about.
let _currentDoc = null;
// Task id -> the brief text this process has already rendered for it, so a
// second inbox() read shows what changed rather than the whole brief again.
// See inboxTaskBlocks. Per process, so a fresh wake reads its brief in full.
const _inboxBriefSeen = new Map();
let _docVersionCache = { doc: null, version: null, ts: 0 };
const DOC_VERSION_CACHE_MS = 5000;

// Per-doc macro cache. Paper-defined macros (e.g. \E, \chis) must be passed
// to katex.renderToString so the chat linter doesn't false-positive on them.
const _macrosCache = new Map(); // doc → { macros, ts }
const MACROS_CACHE_MS = 5 * 60_000; // 5 min
// Returns the macro map, or NULL when it could not be determined.
//
// The distinction is the whole point. Every failure here used to return `{}`,
// which is indistinguishable from a document whose preamble defines nothing --
// so a 2-second timeout against a busy server arrived at the chat lint as the
// fact "this agent has no preamble", and the lint told an agent to go set one.
// Skip set his twice because of that sentence.
//
// Null means "I don't know". Callers must not turn it back into {}: an empty
// object is a measurement and null is the absence of one.
async function getMacrosForDoc(doc) {
  if (!doc) return null;   // no project resolved — nothing was asked, so nothing is known
  const cached = _macrosCache.get(doc);
  if (cached && Date.now() - cached.ts < MACROS_CACHE_MS) return cached.macros;
  const url = `${TLDA_SERVER}/api/projects/${encodeURIComponent(doc)}/macros`;
  try {
    const headers = _tldaToken ? { Authorization: `Bearer ${_tldaToken}` } : {};
    const res = await fleetFetch(url, { headers, signal: AbortSignal.timeout(2000) });
    if (!res.ok) {
      process.stderr.write(`[fleet] macros for "${doc}": HTTP ${res.status}\n`);
      return null;
    }
    const body = await res.json();
    const macros = body?.macros || {};
    _macrosCache.set(doc, { macros, ts: Date.now() });
    return macros;
  } catch (e) {
    // Reported, not swallowed: a timeout here is the single most likely cause
    // of the lint firing, and it left no trace anywhere before this line. Do
    // not lengthen the 2s budget to make it rarer -- that hides it again. The
    // fix is that the caller can tell a timeout from an empty preamble.
    process.stderr.write(`[fleet] macros for "${doc}" did not load: ${e.name === 'TimeoutError' ? 'timed out after 2s' : e.message}\n`);
    return null;
  }
}

// Resolve which project an agent "is on" from its working folder. This is the
// document whose macros render/lint the agent's chat — an agent working in
// ~/work/bregman-lower-bound uses bregman's \E, \chis, etc. No tool call or
// human-viewport guessing required; the folder is the source of truth.
//
// The answer comes from `projectForCwd` — the daemon's source-bindings, which
// `project link` owns and which login already uses to report the agent's
// project. That is the one place the project↔checkout map lives, and it is
// machine-local: the event store is shared across machines and cannot know
// where a checkout sits, so asking it is asking the wrong process.
let _agentDocCache = { doc: null, ts: 0 };
async function getAgentDoc() {
  if (_agentDocCache.ts && Date.now() - _agentDocCache.ts < MACROS_CACHE_MS) return _agentDocCache.doc;
  const cwd = getAgentCwd();
  if (!cwd) return null;
  const doc = projectForCwd(cwd, { configDir: CONFIG_DIR, envName: activeEnvName() }) || null;
  _agentDocCache = { doc, ts: Date.now() };
  return doc;
}

// An agent's preamble is a *document reference*: by default the project in its
// working folder, but it can point at any document via `set_preamble`. This MCP
// process is per-agent, so a module-level override is per-agent state. (A shadow
// version can be set too; we store it but ignore it on resolution for now — the
// "really fancy" upgrade is to resolve macros from that shadow version with a
// cache. See setAgentPreambleDoc.)
let _agentPreambleDoc = null;        // { doc, version } | null
let _agentPreambleLoaded = false;

function normalizeAgentPreamble(value) {
  if (!value || typeof value !== 'object') return null;
  const doc = typeof value.doc === 'string' ? value.doc.trim() : '';
  if (!doc) return null;
  const version = typeof value.version === 'string' && value.version.trim() ? value.version.trim() : null;
  return { doc, version };
}

async function persistAgentPreambleDoc(ref) {
  const agent = activeAgentId();
  if (!agent) return;
  const res = await fleetFetch(`${TLDA_FLEET_SERVER}/api/set-metadata`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ agent, chatPreamble: ref }),
    signal: AbortSignal.timeout(3000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status}${body ? ` — ${body.slice(0, 200)}` : ''}`);
  }
}

async function getStoredAgentPreambleDoc() {
  if (_agentPreambleLoaded) return _agentPreambleDoc;
  const agent = activeAgentId();
  if (!agent) {
    _agentPreambleLoaded = true;
    return _agentPreambleDoc;
  }
  try {
    const rows = await mcpFleetTransport.ephemeral('store-agents-by-ids', { ids: [agent] }, { deadlineMs: 2000 });
    const stored = normalizeAgentPreamble(rows?.[0]?.metadata?.chatPreamble);
    if (stored) _agentPreambleDoc = stored;
    _agentPreambleLoaded = true;
  } catch (e) {
    process.stderr.write(`[fleet] preamble metadata lookup failed for ${agent}: ${e.message}\n`);
  }
  return _agentPreambleDoc;
}

export async function setAgentPreambleDoc(doc, version = null, { persist = false } = {}) {
  _agentPreambleDoc = doc ? { doc, version: version || null } : null;
  _agentPreambleLoaded = true;
  if (persist) await persistAgentPreambleDoc(_agentPreambleDoc);
}

// The document whose preamble applies to this agent's chat: an explicit
// set_preamble wins; otherwise the agent's working folder. Used both to lint the
// agent's outgoing math and to stamp `preambleRef` on its messages so every
// reader renders that math with the sender's macros.
async function getAgentPreambleRef() {
  return getStoredAgentPreambleDoc();
}

async function getAgentPreambleDoc() {
  const ref = await getAgentPreambleRef();
  if (ref?.doc) return ref.doc;
  return getAgentDoc();
}

// Macros for the document the calling agent's preamble points at.
async function getMacrosForAgent() {
  return getMacrosForDoc(await getAgentPreambleDoc());
}

export const checkChatRender = checkSharedChatRender;

export function checkLaunderChatLint(message, recipients = [], { paperContext = false } = {}) {
  const result = classifyLaunder({
    text: message,
    context: { toSkip: recipients.includes('fleet:skip'), paperContext },
  });
  return result.decision === 'flag' ? [result] : [];
}

export function formatLaunderChatWarning(result, eventId = null) {
  const target = eventId != null ? `chat({ amend_id: ${eventId}, message: "…" })` : 'chat({ amend_id: <id>, message: "…" })';
  const span = result.features?.matchedSpan || 'matched wording';
  return `⚠ **Ungrounded notation/term introduction (${result.reasonCode}) — this may be agent-invented notation that will get laundered into later briefs.** Matched: \`${span}\`. Either ground it explicitly (e.g. "notation I'm introducing — not in the paper") or use the paper's notation. Fix it in place with \`${target}\` (edits the message Skip is reading, no new message).`;
}

// One section on the chat() warning string (docs/spec/reread-notice.md): the
// configured rereading test plus the amend call that fixes the message in
// place. `{amend}` in a custom text places the call inline; a text without it
// prints verbatim with the fix line appended. Deliberately not a ⚠ — this is a
// standing reminder, not a found defect, and it must read as one next to the
// render-validity and launder sections above it.
export function formatRereadNotice(text, eventId = null) {
  const target = eventId != null ? `chat({ amend_id: ${eventId}, message: "…" })` : 'chat({ amend_id: <id>, message: "…" })';
  const body = text.includes('{amend}')
    ? text.replaceAll('{amend}', `\`${target}\``)
    : `${text} Use \`${target}\` ONLY to fix broken compilation, broken KaTeX/markdown syntax, or broken links/references — never rewrite substantive prose, numbers, schedules, or proposals in place (send a new message instead).`;
  return `**Reread check:** ${body}`;
}

async function fetchCurrentDocVersion(doc) {
  if (!doc) return null;
  const now = Date.now();
  if (_docVersionCache.doc === doc && now - _docVersionCache.ts < DOC_VERSION_CACHE_MS) {
    return _docVersionCache.version;
  }
  try {
    const headers = _tldaToken ? { Authorization: `Bearer ${_tldaToken}` } : {};
    const res = await fleetFetch(`${TLDA_SERVER}/api/projects/${encodeURIComponent(doc)}/history/shadow?limit=20`, {
      headers,
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return null;
    const data = await res.json();
    // Prefer most recent git-type entry (has real commitHash) over build-type entries
    const versions = data?.versions || [];
    const gitVersion = versions.find(v => v.type === 'git' && v.commitHash);
    const v = gitVersion || versions[0];
    const hash = v?.commitHash || v?.hash || null;
    const version = typeof hash === 'string' ? hash.slice(0, 7) : null;
    _docVersionCache = { doc, version, ts: now };
    return version;
  } catch (error) {
    process.stderr.write(`[fleet] native child identity lookup failed: ${error.message}\n`);
    return null;
  }
}
// Detect Claude session ID at startup. Claude Code maintains a per-PID
// metadata file at ~/.claude/sessions/<PID>.json that maps the Claude Code
// process PID to its sessionId. The fleet MCP runs as a stdio child of
// Claude Code, so process.ppid is exactly the Claude Code process whose
// session we belong to — a deterministic lookup, no birthtime guessing,
// no collisions when multiple agents share a cwd.
//
// No fallback. The previous birthtime-scan fallback was the source of
// the recurring "agent X has my session_id" data corruption bug — when
// multiple agents share a cwd, the freshest birthtime is often another
// agent's, not ours. If the PID-keyed file isn't available, return null
// and let login() use an explicit session_id or fail loudly.
let CLAUDE_SESSION = (function detectSessionAtStartup() {
  try {
    // Codex gives its rollout/thread identifier to the MCP process directly.
    // Register it so the daemon's roster delta changes when the spawned
    // process claims its shell; otherwise a Codex shell remains indistinct
    // from its pre-launch reservation.
    if (process.env.CODEX_THREAD_ID) return process.env.CODEX_THREAD_ID;
    const ppid = process.ppid;
    if (!ppid || ppid <= 1) return null;
    const sessionFile = path.join(os.homedir(), '.claude', 'sessions', `${ppid}.json`);
    if (!fs.existsSync(sessionFile)) return null;
    const data = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
    if (data && typeof data.sessionId === 'string' && data.sessionId.length > 0) {
      return data.sessionId;
    }
    return null;
  } catch (e) {
    process.stderr.write(`[fleet] detectSessionAtStartup error: ${e.message}\n`);
    return null;
  }
})();

// Agent pruning throttle
let _lastAgentPrune = 0;

// Notifications handled by fleet-notify daemon (bin/fleet-notify), not the MCP server.
// Daemon holds SSE connection, touches signal files, kicks tmux.

async function resolveAgent(query) {
  let data;
  try {
    data = await mcpFleetTransport.ephemeral('resolve-agent', { agent: query });
  } catch (e) {
    throw new Error(`Agent resolution transport failed for "${query}": ${e.message}`);
  }
  if (!data || typeof data !== 'object' || !('agent' in data)) {
    throw new Error(`Agent resolution transport failed for "${query}": no response from fleet server`);
  }
  return data.agent || null;
}

// ---- Report linter ----
// Runs on task_done() calls. Returns array of violation objects: { id, pattern, location, text, advice }
export function lintReport(reportText, gitDiff, overrides = []) {
  const violations = [];
  const overrideSet = new Set(overrides);

  function addViolation(id, pattern, location, text, advice) {
    if (!overrideSet.has(id)) {
      violations.push({ id, pattern, location, text, advice });
    }
  }

  function stripCodeFences(text) {
    return text.replace(/```[\s\S]*?```/g, '').replace(/`[^`]*`/g, '');
  }

  // ---- Plans-plan lint (report text) ----
  if (reportText) {
    const lines = reportText.split('\n');
    lines.forEach((line, i) => {
      const loc = `L${i + 1}`;

      const planPatterns = [
        { re: /\bwe should\b/i, advice: 'report what was done, not what should be done' },
        { re: /\bnext step would be\b/i, advice: 'report what was done, not future steps' },
        { re: /\bconsider adding\b/i, advice: 'report what was done, not suggestions' },
        { re: /\bit would be good to\b/i, advice: 'report what was done, not future wishes' },
        { re: /\bproposed rewrite\b/i, advice: 'implement the rewrite, don\'t propose it' },
        { re: /\bhere's my plan\b/i, advice: 'execute the plan, don\'t describe it' },
        { re: /\bwant me to\b/i, advice: 'do the work, don\'t ask permission' },
        { re: /\bwaiting for\b/i, advice: 'don\'t report a waiting state — act or block' },
        { re: /\bready when you are\b/i, advice: 'don\'t report idle state' },
        { re: /\blet me know\b/i, advice: 'don\'t defer to the user — report outcomes' },
      ];
      for (const { re, advice } of planPatterns) {
        const match = line.match(re);
        if (match) {
          addViolation(`plans-plan:${loc}`, 'plans-plan', loc, match[0], advice);
        }
      }

      // ---- Stream-of-consciousness lint (report text) ----
      const socPatterns = [
        { re: /\boh no\b/i, advice: 'don\'t leak internal reactions' },
        { re: /\bhmm\b/i, advice: 'don\'t leak deliberation noise' },
        { re: /\blet me try\b/i, advice: 'don\'t narrate your process — report outcomes' },
        { re: /\bthat didn't work\b/i, advice: 'report final outcome, not debugging steps' },
        { re: /\bI apologize\b/i, advice: 'skip apologies — state the fix' },
        { re: /\bI'm sorry\b/i, advice: 'skip apologies — state the fix' },
        { re: /\blet me know if\b/i, advice: 'don\'t ask for follow-up — report outcomes' },
        { re: /\bwould you like me to\b/i, advice: 'do the work, don\'t ask' },
      ];
      for (const { re, advice } of socPatterns) {
        const match = line.match(re);
        if (match) {
          addViolation(`stream-of-consciousness:${loc}`, 'stream-of-consciousness', loc, match[0], advice);
        }
      }
    });

    // Length without structure check
    const wordCount = reportText.trim().split(/\s+/).length;
    const hasHeaders = /^#{1,3} /m.test(reportText);
    const hasBullets = /^[-*] /m.test(reportText);
    if (wordCount > 500 && !hasHeaders && !hasBullets) {
      addViolation('stream-of-consciousness:length', 'stream-of-consciousness', `${wordCount} words`,
        'report exceeds 500 words with no structure', 'add headers or bullet points to structure the report');
    }

    // ---- Wrong-format lint (report text) ----
    const stripped = stripCodeFences(reportText);
    stripped.split('\n').forEach((line, i) => {
      const loc = `L${i + 1}`;
      const beginEnd = line.match(/\\(?:begin|end)\{[^}]*\}/);
      if (beginEnd) {
        addViolation(`wrong-format:${loc}`, 'wrong-format', loc, beginEnd[0],
          'LaTeX environments don\'t render in markdown — use a code fence or write prose');
      }
      const crossRef = line.match(/\\(?:eqref|Cref|ref|label)\{[^}]*\}/);
      if (crossRef) {
        addViolation(`wrong-format:${loc}`, 'wrong-format', loc, crossRef[0],
          'LaTeX cross-references don\'t render in markdown — use prose references');
      }
    });
  }

  // ---- Proofs-prove lint (git diff, new lines in .tex files) ----
  if (gitDiff) {
    const diffLines = gitDiff.split('\n');
    let currentFile = '';
    let lineNum = 0;
    for (const line of diffLines) {
      if (line.startsWith('+++ b/')) {
        currentFile = line.slice(6);
        lineNum = 0;
        continue;
      }
      if (line.startsWith('@@ ')) {
        const m = line.match(/@@ [^+]*\+(\d+)/);
        lineNum = m ? parseInt(m[1], 10) - 1 : lineNum;
        continue;
      }
      if (line.startsWith('+') && !line.startsWith('+++')) {
        lineNum++;
        if (!currentFile.endsWith('.tex')) continue;
        const content = line.slice(1);
        const loc = `${currentFile}:L${lineNum}`;
        const proofPatterns = [
          { re: /\bone can (show|verify|check) that\b/i, advice: 'show the derivation directly' },
          { re: /\bit (can be|is readily|is easily) (verified|checked|seen)\b/i, advice: 'verify it in the text' },
          { re: /\bit is straightforward to (show|check|verify)\b/i, advice: 'show the argument' },
          { re: /\bby standard (arguments|techniques|methods|results)\b/i, advice: 'cite a result or derive it' },
          { re: /\bby (a similar|the same) (argument|reasoning|proof)\b/i, advice: 'repeat the argument or cite specifically' },
          { re: /\babsorbed into\b/i, advice: 'show the inequality that absorbs it' },
        ];
        for (const { re, advice } of proofPatterns) {
          const match = content.match(re);
          if (match) {
            addViolation(`proofs-prove:${loc}`, 'proofs-prove', loc, match[0], advice);
          }
        }
      } else if (!line.startsWith('-')) {
        lineNum++;
      }
    }
  }

  return violations;
}

function formatLintViolations(violations) {
  const lines = violations.map(v =>
    `- [${v.pattern}] ${v.location}: "${v.text}" — ${v.advice}`
  );
  return `Task report rejected. Fix these issues and resubmit:\n${lines.join('\n')}`;
}

function now() {
  return new Date().toISOString();
}

// This is not an oversight. The authorization gate is a small friction so agents
// don't casually disturb each other, not a permission system — see "The
// authorization gate is a fence, not a wall" in AGENTS.md. All this checks is
// that we know who is calling, so the outbound payload has a `from`.
function requireManager() {
  if (!activeAgentId()) return 'Cannot identify caller — no session ID detected.';
  return null; // No permission gating — any agent can do anything
}

export function classifyTaskAgentHealth(task, agent, options = {}) {
  if (!task || task.synthetic) return null;
  const nowMs = options.nowMs ?? Date.now();
  const aliveThresholdMs = options.aliveThresholdMs ?? ALIVE_THRESHOLD_MS;
  const pickupGraceMs = options.pickupGraceMs ?? 2 * 60 * 1000;
  const delegatedMs = task.delegated_at ? Date.parse(task.delegated_at) : NaN;
  const taskAgeMs = Number.isFinite(delegatedMs) ? Math.max(0, nowMs - delegatedMs) : null;

  if (!agent) {
    return {
      level: 'error',
      code: 'missing-agent',
      text: '⚠ target agent is not in the roster',
      managerAction: 'Fix the task target or redelegate.',
    };
  }

  const name = agent.friendly_name || agent.id || task.agent;
  const status = String(runtimeStatusName(agent) || '').toLowerCase();
  if (agent.dead || status === 'dead') {
    return {
      level: 'error',
      code: 'dead-agent',
      text: `⚠ ${name} is marked dead`,
      managerAction: 'Respawn or redelegate; do not wait for this task to finish silently.',
    };
  }

  if (status === 'hibernating') {
    return {
      level: 'warning',
      code: 'hibernating-agent',
      text: `⚠ ${name} is hibernating with an active task`,
      managerAction: 'Wake/respawn the agent or redelegate.',
    };
  }

  const lastSeenMs = agent.last_seen ? Date.parse(agent.last_seen) : NaN;
  if (Number.isFinite(lastSeenMs)) {
    const heartbeatAgeMs = nowMs - lastSeenMs;
    if (heartbeatAgeMs > aliveThresholdMs) {
      return {
        level: 'warning',
        code: 'stale-heartbeat',
        text: `⚠ no heartbeat from ${name} for ${Math.round(heartbeatAgeMs / 60000)}m`,
        managerAction: 'Check terminal/thread; respawn or redelegate if the agent is stalled.',
      };
    }
  } else if (taskAgeMs != null && taskAgeMs > pickupGraceMs) {
    return {
      level: 'warning',
      code: 'no-heartbeat',
      text: `⚠ ${name} has no recorded heartbeat`,
      managerAction: 'Registration may have failed; check terminal/thread before waiting.',
    };
  }

  const atMs = task.metadata?.at ? Date.parse(task.metadata.at) : NaN;
  const isDeferred = Number.isFinite(atMs) && atMs > nowMs;
  if (task.status === 'pending' && !isDeferred) {
    // A task with an `at` is late against ITS at-time, not against delegation
    // — delegation age is meaningless for a task that was designed to wait. A
    // task with no `at` falls back to delegation age.
    const sinceNotify = Number.isFinite(atMs);
    const sinceMs = sinceNotify ? Math.max(0, nowMs - atMs) : taskAgeMs;
    if (sinceMs != null && sinceMs > pickupGraceMs) {
      const sinceMin = Math.round(sinceMs / 60000);
      return {
        level: 'warning',
        code: 'pending-pickup',
        text: `⚠ task still pending ${sinceMin}m after ${sinceNotify ? 'notify' : 'delegation'}`,
        managerAction: 'Delivery unconfirmed; the agent may never have been notified. Check terminal/thread, nudge, or redelegate.',
      };
    }
  }

  return {
    level: 'ok',
    code: 'healthy',
    text: `ok${Number.isFinite(lastSeenMs) ? `; heartbeat ${Math.max(0, Math.round((nowMs - lastSeenMs) / 60000))}m ago` : ''}`,
  };
}

export function agentSetLabelsForChat(agent) {
  const status = runtimeStatusName(agent);
  const virtualLabels = status === 'awake' ? ['awake'] : status === 'hibernating' ? ['hibernating'] : [];
  return [...(agent?.labels || []), ...virtualLabels, agent?.friendly_name, agent?.id].filter(Boolean);
}

export const TASK_HEALTH_ACTIONABLE_MAX_AGE_MS = 12 * 60 * 60 * 1000;

export function classifyTaskListHealthBucket(task, health, options = {}) {
  if (!task || task.synthetic || !health || health.level === 'ok') return null;
  const nowMs = options.nowMs ?? Date.now();
  const staleAfterMs = options.staleAfterMs ?? TASK_HEALTH_ACTIONABLE_MAX_AGE_MS;
  const delegatedMs = task.delegated_at ? Date.parse(task.delegated_at) : NaN;
  const taskAgeMs = Number.isFinite(delegatedMs) ? Math.max(0, nowMs - delegatedMs) : null;
  if (taskAgeMs != null && taskAgeMs > staleAfterMs) {
    return {
      kind: 'stale-backlog',
      taskAgeMs,
      health,
    };
  }
  return {
    kind: 'actionable',
    taskAgeMs,
    health,
  };
}

export function summarizeTaskListHealth(tasks = [], agentMap = new Map(), options = {}) {
  const buckets = tasks.map(task => {
    const health = classifyTaskAgentHealth(task, agentMap.get(task.agent), options);
    return classifyTaskListHealthBucket(task, health, options);
  });
  return {
    buckets,
    actionableUnhealthy: buckets.filter(b => b?.kind === 'actionable'),
    staleBacklogUnhealthy: buckets.filter(b => b?.kind === 'stale-backlog'),
  };
}

function formatTaskHealth(health, { includeOk = false, includeAction = false } = {}) {
  if (!health || (health.level === 'ok' && !includeOk)) return '';
  let text = health.text;
  if (includeAction && health.managerAction) text += ` — ${health.managerAction}`;
  return text;
}

/**
 * The IANA zone task notify times render in. Reads the same `timezone` key
 * `getDisplayTimeZone()` reads (shared/config.mjs, validated at
 * shared/daemon-config-schema.mjs:105) but, unlike that helper, falls back to
 * UTC rather than this process's own machine zone: a task list is compared
 * across agents on different machines, so an unstated per-machine zone would
 * make the same `at` print differently depending on who's reading it.
 */
function taskNotifyZone() {
  try {
    const zone = loadServerConfig().timezone;
    if (zone) return zone;
  } catch {
    // server.yaml absent/unreadable — fall back to UTC below.
  }
  return 'UTC';
}

/**
 * Render a task's `at` as "deferred — notify in 12m (7:44:19 PM EDT)" (or
 * "notify 12m ago (...)" once it has fired), in the server-configured zone
 * (UTC if none is set). One helper, shared by every task pretty-printer, so
 * inbox, tasks(), and the compact terminal-check line agree. `compact: true`
 * drops the absolute clock for call sites that are already packed onto one
 * line.
 */
export function formatTaskNotify(at, { compact = false } = {}) {
  if (!at) return null;
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return null;
  const deltaMs = date.getTime() - Date.now();
  const deferred = deltaMs > 0;
  const minutes = Math.round(Math.abs(deltaMs) / 60000);
  const relative = deferred ? `in ${minutes}m` : `${minutes}m ago`;
  let text = `notify ${relative}`;
  if (!compact) {
    const zone = taskNotifyZone();
    const absolute = new Intl.DateTimeFormat(undefined, {
      hour: 'numeric', minute: '2-digit', second: '2-digit', timeZoneName: 'short', timeZone: zone,
    }).format(date);
    text += ` (${absolute})`;
  }
  return deferred ? `deferred — ${text}` : text;
}

// ---- Task context helpers ----

/** Build a context block showing the original delegation + criteria for a task */
function taskContextBlock(task, state) {
  const parts = [];

  // Original delegation message
  if (task.message) {
    parts.push(`### Original Delegation\n\n${task.message}`);
  } else if (task.description) {
    parts.push(`### Original Delegation\n\n${task.description}`);
  }

  // Success criteria
  if (task.success_criteria?.length) {
    parts.push(`### Success Criteria\n\n${task.success_criteria.map((c, i) => `${i + 1}. ${c}`).join('\n')}`);
  }

  return parts.join('\n\n');
}

/** Find Skip messages related to a task's agent from the state file messages */
function findRelatedHumanMessages(state, task) {
  if (!state.messages || !task.agent) return [];
  const human = (state.agents || []).find(a => a.human);
  if (!human) return [];

  // Messages from human to/about this agent, after delegation
  const delegatedAt = task.delegated_at ? new Date(task.delegated_at).getTime() : 0;
  return state.messages.filter(m => {
    if (m.from !== human.id) return false;
    if (m.to !== task.agent && m.to !== task.delegated_by) return false;
    if (delegatedAt && new Date(m.timestamp).getTime() < delegatedAt) return false;
    return true;
  }).slice(-10); // last 10 relevant messages
}

/** Format related human messages for display */
function formatHumanMessages(messages, state) {
  if (!messages.length) return '';
  const lines = messages.map(m => {
    const ts = new Date(m.timestamp).toLocaleTimeString();
    const toAgent = (state.agents || []).find(a => a.id === m.to);
    const toName = toAgent?.friendly_name || m.to;
    const preview = m.text;
    return `- **${ts}** → ${toName}: ${preview}`;
  });
  return `### Related Skip Messages\n\n${lines.join('\n')}`;
}

// ---- Message helpers ----

function postMessage(to, from, text, metadata) {
  mcpFleetTransport.durable('chat', { message: text, to, from, ...metadata })?.catch(e => {
    process.stderr.write(`[fleet] postMessage failed: ${e.message}\n`);
  });
}

export function startOperationMailbox(kind, meta = {}, options = {}) {
  return createOperationMailbox(activeAgentId(), kind, meta, options);
}

export { operationMailboxStartedResult };

export function deliverOperationMailboxCompletion(mailbox, status, detail = {}) {
  const result = operationMailboxCompletion(mailbox, status, detail);
  if (!result) return;
  const { to, message, ...metadata } = result;
  postMessage(to, activeAgentId(), message, metadata);
}

// ---- tmux helpers ----

// Terminal-notification fallback for harnesses without a first-class channel.
// Single-lined so an embedded newline can't submit the prompt early, and
// trailing backslashes stripped so TUI composers (measured on agy 1.5.22)
// don't consume `\` + Enter as newline continuation instead of submitting.
export function formatTerminalNoticeLine(text) {
  return String(text || '')
    .replace(/\s*\n\s*/g, ' · ')
    .trim()
    .replace(/(?:\\+\s*)+$/, '')
    .trimEnd();
}

// execFileSync (args array) avoids any shell-escaping of the message content.
function tmuxSendText(sessionName, text, settleMs = 0) {
  try {
    const line = formatTerminalNoticeLine(text);
    if (!line) return false;
    execFileSync('tmux', ['send-keys', '-t', sessionName, '--', line], { timeout: 5000 });
    if (settleMs > 0) {
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, settleMs); } catch {}
    }
    execFileSync('tmux', ['send-keys', '-t', sessionName, 'Enter'], { timeout: 5000 });
    return true;
  } catch (e) {
    process.stderr.write(`[fleet-harness-nudge] send-keys failed for ${sessionName}: ${e.message}\n`);
    return false;
  }
}

// Muse channel notices type the wake into the agent's own composer and press
// Enter exactly once -- and nothing else. The composer is shared with a live
// human, so every other write is forbidden: no second Enter, no C-u erase,
// no requeue, no watcher. Any doubt parks the text for a manual Enter (the
// long-standing fallback) instead of fighting for the submit:
//
// - foreign text in the composer (the human's draft) or our own stale
//   pointer already parked: decline without touching the pane. No piling,
//   no replacing -- replacing erases the whole line, and the human may
//   have typed after the park.
// - no composer yet (pane booting, mid-turn, mid-dialog): decline. The mail
//   waits in inbox(); the next notice tries again.
// - a second notice while one is mid-submit: decline. The in-flight one
//   is the wake.
// - typed text never visible, the composer changing under us (the human is
//   typing now), or our one Enter not landing: throw loud and leave the
//   text parked. A parked line is a manual Enter away from sent; an erased
//   line is somebody's work destroyed.
//
// The pressure toward more machinery here is measured and must be resisted:
// the Sep-24 erase/withdraw/requeue/watcher stack collided its Enters with
// the human's and wedged muse's run projection ("duplicate terminal event")
// until the process restarted. Ghost-hint reads below are read-only and
// stay: idle muse renders a dim hint a plain capture mistakes for a draft.
function tmuxCapturePane(sessionName) {
  return new Promise((resolve, reject) => {
    execFile('tmux', ['capture-pane', '-t', sessionName, '-p', '-S', '-100'], { timeout: 5000 }, (err, stdout) => {
      if (err) reject(new Error(`capture-pane failed for ${sessionName}: ${err.message}`));
      else resolve(String(stdout || ''));
    });
  });
}

// Styled capture for the muse path only: muse 1.3.0 renders its composer
// hint as dim text a plain capture cannot tell from a real draft, so the
// squatter check needs the styles (see `museComposerGhost`). The agy path
// keeps the plain capture -- its `>`-anchored matcher would not survive
// leading SGR codes.
function tmuxCapturePaneStyled(sessionName) {
  return new Promise((resolve, reject) => {
    execFile('tmux', ['capture-pane', '-t', sessionName, '-p', '-e', '-S', '-100'], { timeout: 5000 }, (err, stdout) => {
      if (err) reject(new Error(`capture-pane failed for ${sessionName}: ${err.message}`));
      else resolve(String(stdout || ''));
    });
  });
}

// Strip SGR styling and character-set selects. Region detection and probe
// matching read through the styles so styled and plain captures behave the
// same; ghost detection reads the styles themselves.
export function stripAnsi(s) {
  return String(s ?? '')
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/\x1b[()][0-9A-Z]/g, '');
}

// The compose region is the last line carrying muse's prompt glyph PLUS the
// lines below it up to the separator rule. Submitted text scrolls above the
// glyph as transcript; unsubmitted composer text sits ON the glyph line once
// the session has completed a turn, and BELOW it on a virgin session that has
// not (measured 2026-09-24 on live 1.3.0 panes: both renders, both send-keys
// forms). Reading only the glyph line misses the virgin render -- the
// type-wait then throws "never reached the prompt" about text sitting right
// there. The rule line bounds the region so transcript above and footer
// below can never satisfy a probe.
export function museComposerRegion(paneText) {
  const lines = String(paneText || '').split('\n');
  // Detection reads through the styles (a styled rule line starts with SGR,
  // not `─`) but the region keeps the original lines: ghost detection below
  // needs the styles, and plain input comes through byte-identical.
  const plain = lines.map(stripAnsi);
  let start = -1;
  for (let i = plain.length - 1; i >= 0; i--) {
    if (plain[i].includes('❯')) { start = i; break; }
  }
  if (start < 0) return null;
  const region = [lines[start]];
  for (let i = start + 1; i < lines.length && region.length < 9; i++) {
    if (/^─{10,}/.test(plain[i])) break;
    region.push(lines[i]);
  }
  return region;
}

// Composer text: the glyph stripped from the region's first line, the rest
// joined. Empty (glyph-only) means an idle prompt.
export function museComposerText(region) {
  if (!region || !region.length) return '';
  const plain = region.map(stripAnsi);
  return [plain[0].replace('❯', ''), ...plain.slice(1)].join('\n').trim();
}

// Our notices are always 📬-led (the server writes every notification text
// with NOTIFICATION_MARKER). An agent composing its own 📬-led turn is absurd, so a
// 📬-led squatter is our own stale pointer -- and it still stays parked:
// replacing it erases the whole line, and the human may have typed after
// the park. inbox() holds the mail it pointed at. Anything else in the
// composer is the agent's own unfinished thought: clearing it would destroy
// work and appending to it would submit a franken-turn, so delivery declines
// and the mail waits.
export function museSquatterKind(text) {
  if (!text) return 'empty';
  if (text.startsWith('📬')) return 'stale-notice';
  return 'foreign';
}

// Muse 1.3.0 renders a rotating hint INSIDE an empty composer
// (`❯ /tasks shows workflows...`), which a plain capture cannot tell from a
// real draft -- so an idle pane read as 'foreign' and every notice declined
// against an idle prompt (measured 2026-09-24 on fleet:bdcb6292: seven
// refusals in twenty minutes against an idle prompt; a fleet-wide pane scan
// showed the hint on every idle muse composer). The styles discriminate:
// hint text is dim grey 38;2;103;108;116, typed input is bright
// 38;2;204;211;219, dialog options are 256-palette. Ghost is
// ALL-non-whitespace-dim; any bright run (a real draft, an autocomplete
// suffix after typed text) stays foreign, and unstyled input is never ghost,
// so plain captures keep their behavior exactly. Parse confusion fails
// toward foreign (decline), never toward an 'empty' that would type into a
// real draft.
const MUSE_GHOST_FG = '38;2;103;108;116';
export function museComposerGhost(region) {
  if (!region || !region.length) return false;
  const first = String(region[0] ?? '');
  const cut = first.indexOf('❯');
  const body = (cut >= 0 ? first.slice(cut + 1) : first) + '\n' + region.slice(1).join('\n');
  let fg = null;
  let seen = false;
  let allDim = true;
  const token = /\x1b\[([0-9;]*)m|(\x1b[()][0-9A-Z]|\x1b)|([^\x1b]+)/g;
  let m;
  while ((m = token.exec(body)) !== null) {
    if (m[3] !== undefined) {
      for (const ch of m[3]) {
        if (/\s/.test(ch)) continue;
        seen = true;
        if (fg !== MUSE_GHOST_FG) allDim = false;
      }
    } else if (m[1] !== undefined) {
      const params = m[1] === '' ? ['0'] : m[1].split(';');
      for (let i = 0; i < params.length; i++) {
        const p = params[i];
        if (p === '0') fg = null;
        else if (p === '39') fg = null;
        else if (p === '38' && params[i + 1] === '2' && params.length >= i + 5) {
          fg = `38;2;${params[i + 2]};${params[i + 3]};${params[i + 4]}`;
          i += 4;
        } else if (p === '38' && params[i + 1] === '5' && params.length >= i + 3) {
          fg = `38;5;${params[i + 2]}`;
          i += 2;
        }
      }
    }
  }
  return seen && allDim;
}

// One decision point for styled regions: a ghost hint is an empty composer,
// everything else classifies by content as before.
export function museSquatterKindStyled(region) {
  if (museComposerGhost(region)) return 'empty';
  return museSquatterKind(museComposerText(region));
}

// A narrow pane wraps a long line, so the whole notification may never sit on
// one row. The leading glyph makes even a short prefix distinctive.
function museProbe(line) {
  return line.slice(0, 32);
}

async function waitForMuseComposer(sessionName, timeoutMs, predicate) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const region = museComposerRegion(await tmuxCapturePaneStyled(sessionName));
    if (region !== null && predicate(region)) return true;
    if (Date.now() >= deadline) return false;
    await new Promise(resolve => setTimeout(resolve, MUSE_POLL_INTERVAL_MS));
  }
}

// Both waits are bounded and both failures throw. `deliverChannelNotice`'s
// caller renders a throw as `channel-error: <message>` and a false as a bare
// `channel-declined`, so throwing is what carries the reason off this machine.
// A dropped notification has to be loud -- the silent version IS the defect.
const MUSE_TYPE_TIMEOUT_MS = 5000;
const MUSE_SUBMIT_TIMEOUT_MS = 5000;
const MUSE_POLL_INTERVAL_MS = 150;
// Stillness window before the one Enter: the composer must read identical
// twice, this far apart, with our text present in both. A human typing
// changes bytes between the reads; render churn aborts the Enter the same
// way. Either way the text parks for a manual Enter.
const MUSE_STILL_MS = 300;

// ---- Edge-triggered muse inbox wakes ----
//
// A wake is owned, not delivered. Each notice is accepted into this
// sidecar's wake loop, which tries until the pending doorbell is confirmed
// submitted and then quiets, and the notice is acknowledged on acceptance.
// Coalescing is structural: five rapid notices set one pending doorbell and
// ensure one loop. There is no queue of five, no watcher, no retry counter
// on any single event.
//
// The loop must NOT keep submitting while unread stays high: a confirmed
// submit reached the prompt, and unread persisting past it means the agent
// is slow to read, not that the content was lost. Resubmitting there
// delivered one message N times into the terminal. Unread gates whether a
// pass starts, never whether a submitted line goes again; only mail that
// arrived mid-submit earns another pass.
//
// The level signal is the server's canonical unread count: cheap,
// side-effect-free, and correct across sidecars, because whichever process
// serves the agent's inbox() flips the rows this reads. `museWakeRequested`
// covers mail the count cannot see (a wiretap with no delivery rows): any
// explicit request is honored once by a successful submit.
//
// Every transaction runs inside the pane input lock, so no other synthetic
// writer -- neither this sidecar's own loop nor the daemon -- can interleave
// between injection and submission. The human can still type at any moment;
// the preflight and stillness checks below are what keep the transaction
// from fighting them.
let museWakeLoopRunning = false;
let museWakeLoopWaiters = [];
let museWakeRequested = false;
let museWakePendingContent = null;
let museWakeRetryDelaysMs = [5000, 10000, 20000, 30000];
let museWakePostSuccessDelayMs = 30000;

function museWakeSleep(ms) {
  return new Promise(resolve => {
    const t = setTimeout(resolve, Math.max(0, ms));
    t.unref?.();
  });
}

async function museUnreadCount() {
  const data = await mcpFleetTransport.ephemeral('unread-count', { agent: activeAgentId() }, { deadlineMs: 5000 });
  const count = Number(data?.count);
  if (!Number.isFinite(count) || count < 0) throw new Error(`unread-count answered ${JSON.stringify(data?.count)}`);
  return count;
}

function museWakeLoopDrained() {
  if (!museWakeLoopRunning) return Promise.resolve();
  return new Promise(resolve => museWakeLoopWaiters.push(resolve));
}

function ensureMuseWakeLoop() {
  if (museWakeLoopRunning) return;
  museWakeLoopRunning = true;
  void runMuseWakeLoop().finally(() => {
    museWakeLoopRunning = false;
    const waiters = museWakeLoopWaiters;
    museWakeLoopWaiters = [];
    for (const w of waiters) w();
  });
}

async function runMuseWakeLoop() {
  let deferStreak = 0;
  let captureFailures = 0;
  for (;;) {
    const session = process.env.FLEET_TMUX_SESSION;
    if (!session) {
      process.stderr.write('[fleet-channel] muse wake loop: no FLEET_TMUX_SESSION; stopping until the next notice\n');
      return;
    }
    let unread = null;
    try {
      unread = await museUnreadCount();
    } catch (e) {
      process.stderr.write(`[fleet-channel] muse wake loop: unread-count failed (${e.message}); retrying\n`);
      await museWakeSleep(museWakeRetryDelaysMs[Math.min(deferStreak++, museWakeRetryDelaysMs.length - 1)]);
      continue;
    }
    if (unread === 0 && !museWakeRequested) return;
    // What this pass is submitting. A confirmed submission is submitted once:
    // the agent has it queued or shown, and unread staying high means slow to
    // read, not undelivered — resubmitting the same line here is the
    // terminal-repeat defect. Only mail that arrived while this submit was in
    // flight earns another pass.
    let attempted = museWakePendingContent;
    let outcome = 'deferred';
    try {
      outcome = await museWakeTransaction(session, line => { attempted = line; });
    } catch (e) {
      process.stderr.write(`[fleet-channel] muse wake transaction failed: ${e.message}\n`);
    }
    if (outcome === 'caught-up') return;
    if (outcome === 'submitted') {
      deferStreak = 0;
      captureFailures = 0;
      museWakeRequested = false;
      if (museWakePendingContent === attempted) return;
      await museWakeSleep(museWakePostSuccessDelayMs);
      continue;
    }
    if (outcome === 'pane-gone') {
      captureFailures += 1;
      if (captureFailures >= 3) {
        process.stderr.write('[fleet-channel] muse wake loop: pane unreadable three times running; stopping until the next notice\n');
        return;
      }
    } else {
      captureFailures = 0;
    }
    await museWakeSleep(museWakeRetryDelaysMs[Math.min(deferStreak++, museWakeRetryDelaysMs.length - 1)]);
  }
}

async function museWakeTransaction(session, onAttempt = () => {}) {
  if (!museWakePendingContent) return 'deferred';
  let lock = null;
  try {
    lock = await acquirePaneInputLock(session, { timeoutMs: 30000, op: 'muse-wake' });
  } catch (e) {
    if (e?.code === 'PANE_INPUT_LOCK_TIMEOUT') {
      process.stderr.write(`[fleet-channel] muse wake: pane lock busy for ${session}; retrying later\n`);
      return 'deferred';
    }
    throw e;
  }
  try {
    // Double-checked level: re-read unread and the pending line inside the
    // lock, so mail coalesced while waiting on the lock submits newest-wins
    // and a wake that became unnecessary while we waited does not type.
    let unread = null;
    try {
      unread = await museUnreadCount();
    } catch (e) {
      process.stderr.write(`[fleet-channel] muse wake: unread re-check failed (${e.message})\n`);
    }
    if (unread === 0 && !museWakeRequested) return 'caught-up';
    const line = museWakePendingContent;
    if (!line) return 'deferred';
    onAttempt(line);
    let region = null;
    try {
      region = museComposerRegion(await tmuxCapturePaneStyled(session));
    } catch (e) {
      return 'pane-gone';
    }
    if (region === null) return 'deferred';
    const kind = museSquatterKindStyled(region);
    if (kind === 'empty') return await museWakeSubmitFresh(session, line);
    if (kind === 'stale-notice') return await museWakeSubmitParked(session);
    return await museWakeDeferHuman(session, region);
  } finally {
    lock.release();
  }
}

async function museWakeSubmitFresh(session, line) {
  const probe = museProbe(line);
  execFileSync('tmux', ['send-keys', '-t', session, '--', line], { timeout: 5000 });
  if (!await waitForMuseComposer(session, MUSE_TYPE_TIMEOUT_MS, region => region.some(l => stripAnsi(l).includes(probe)))) {
    process.stderr.write(`[fleet-channel] muse wake: typed text never reached the prompt in ${session}; not sending Enter blindly\n`);
    return 'deferred';
  }
  // Stillness: identical composer text twice with our probe present. Any
  // change -- the human typing, a turn starting under us, a re-render --
  // aborts the Enter and parks the text, which stays a manual Enter away
  // from sent.
  const first = museComposerText(museComposerRegion(await tmuxCapturePaneStyled(session)) || []);
  await museWakeSleep(MUSE_STILL_MS);
  const second = museComposerText(museComposerRegion(await tmuxCapturePaneStyled(session)) || []);
  if (!second.includes(probe)) {
    process.stderr.write(`[fleet-channel] muse wake: typed text left the prompt in ${session} before our Enter; not chasing it\n`);
    return 'deferred';
  }
  if (first !== second) {
    process.stderr.write(`[fleet-channel] muse wake: composer changed during send in ${session}; parked for a manual Enter\n`);
    writeParkedWake(session, line);
    return 'parked';
  }
  // Exactly one Enter. It is logged because it is the one write this path
  // makes into a shared composer, and its count is the audit trail.
  execFileSync('tmux', ['send-keys', '-t', session, 'Enter'], { timeout: 5000 });
  process.stderr.write(`[fleet-channel] muse Enter sent in ${session}\n`);
  if (await waitForMuseComposer(session, MUSE_SUBMIT_TIMEOUT_MS, region => !region.some(l => stripAnsi(l).includes(probe)))) {
    clearParkedWake(session);
    return 'submitted';
  }
  process.stderr.write(`[fleet-channel] muse wake: notification still sitting in the prompt in ${session} after our one Enter; parked for a manual Enter\n`);
  writeParkedWake(session, line);
  return 'parked';
}

async function museWakeSubmitParked(session) {
  // Automation-owned text (our 📬 prefix) sitting unsent. Adopt it when it is
  // verifiably ours and still: our own park record matching byte-for-byte, or
  // no conflicting record at all (another sidecar's park, or a park from
  // before records existed). Text longer than our record means the human
  // typed after the park -- that is theirs now, hands off.
  const current = museComposerText(museComposerRegion(await tmuxCapturePaneStyled(session)) || []);
  const park = readParkedWake(session);
  if (park && current.length > park.line.length && current.startsWith(park.line)) {
    process.stderr.write(`[fleet-channel] muse wake: parked pointer in ${session} has human text after it; leaving it alone\n`);
    return 'deferred';
  }
  const first = current;
  await museWakeSleep(MUSE_STILL_MS);
  let second = '';
  try {
    second = museComposerText(museComposerRegion(await tmuxCapturePaneStyled(session)) || []);
  } catch (e) {
    return 'pane-gone';
  }
  if (first !== second) return 'deferred';
  execFileSync('tmux', ['send-keys', '-t', session, 'Enter'], { timeout: 5000 });
  process.stderr.write(`[fleet-channel] muse Enter sent for parked pointer in ${session}\n`);
  const probe = museProbe(first);
  if (await waitForMuseComposer(session, MUSE_SUBMIT_TIMEOUT_MS, region => !region.some(l => stripAnsi(l).includes(probe)))) {
    clearParkedWake(session);
    return 'submitted';
  }
  writeParkedWake(session, first);
  return 'parked';
}

async function museWakeDeferHuman(session, region) {
  // Real non-prefixed text: potentially the human's composition. Changing
  // like active typing defers; stationary (a paused draft) also defers --
  // appending our wake would submit their half-thought early, and the wake
  // is free to wait for the level loop's next pass.
  const first = museComposerText(region);
  await museWakeSleep(MUSE_STILL_MS);
  let second = '';
  try {
    second = museComposerText(museComposerRegion(await tmuxCapturePaneStyled(session)) || []);
  } catch (e) {
    return 'pane-gone';
  }
  process.stderr.write(second !== first
    ? `[fleet-channel] muse wake: human actively typing in ${session}; holding off\n`
    : `[fleet-channel] muse wake: human draft sitting in ${session}; holding off\n`);
  return 'deferred';
}

function requestMuseWake(content) {
  const line = formatTerminalNoticeLine(content);
  if (!line) return false;
  if (!process.env.FLEET_TMUX_SESSION) {
    process.stderr.write('[fleet-channel] no FLEET_TMUX_SESSION for muse wake\n');
    return false;
  }
  // Newest wins: the doorbell points at inbox(), which holds every message,
  // so an older pointer carries nothing a newer one lacks.
  museWakePendingContent = line;
  museWakeRequested = true;
  ensureMuseWakeLoop();
  return true;
}

export function __setMuseWakeLoopForTest({ retryDelaysMs, postSuccessDelayMs } = {}) {
  if (retryDelaysMs) museWakeRetryDelaysMs = retryDelaysMs;
  if (postSuccessDelayMs != null) museWakePostSuccessDelayMs = postSuccessDelayMs;
}

export function __museWakeLoopDrainedForTest() {
  return museWakeLoopDrained();
}

const AGY_NOTIFY_TYPE_TIMEOUT_MS = 5000;
const AGY_NOTIFY_SUBMIT_TIMEOUT_MS = 15000;
const AGY_NOTIFY_POLL_INTERVAL_MS = 500;
const AGY_NOTIFY_SUBMIT_ATTEMPTS = 3;
// How many times the broker shows one agy notice before giving up on it.
// Each showing pastes and presses Enter; a notice that cannot be confirmed
// after these is recorded as undelivered rather than retried forever. The
// mail itself stays in inbox().
export const AGY_NOTIFY_DELIVERIES = 3;

// agy's composer region: shared/agy-composer.mjs.

// The composer may already hold text and wraps a long line, so the probe
// is the notice's tail compared with whitespace removed. A long paste is
// shown collapsed instead (measured on agy 1.5.3: 1,499 characters render as
// `[Pasted text #1 1499 chars]`, counted in code points), so that
// placeholder with the notice's own length also counts as the notice.
function agyProbe(line) {
  return { tail: line.replace(/\s+/g, '').slice(-24), placeholder: new RegExp(`\\[Pasted text #\\d+ ${[...line].length} chars\\]`) };
}

function agyRegionHas(region, probe) {
  return region !== null && (region.replace(/\s+/g, '').includes(probe.tail) || probe.placeholder.test(region));
}

async function waitForAgyPane(sessionName, timeoutMs, predicate) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const pane = await tmuxCapturePane(sessionName);
    if (predicate(pane)) return { ok: true, pane };
    if (Date.now() >= deadline) return { ok: false, pane };
    await new Promise(resolve => setTimeout(resolve, AGY_NOTIFY_POLL_INTERVAL_MS));
  }
}

// The line goes in as one bracketed paste and is submitted with Enter,
// whatever the composer held: `send-keys -l` arrives as keystrokes that
// agy digests a few characters at a time on a busy pane, which made
// delivery slow. agy 1.5.3 queues a submission made mid-turn and runs it
// after, so a running turn is not a reason to wait; the probe leaving the
// composer is the proof the Enter landed. Failing that, the error carries
// what the composer showed and the broker tries a bounded number of times
// (AGY_NOTIFY_DELIVERIES).
//
// `write` is the broker delivery's write record (deliverTerminalNotice). It
// holds the text before the paste and keeps it when the paste was seen in the
// composer, so a delivery offered again after an unconfirmed submission is
// finished there rather than pasted a second time: agy queues input submitted
// mid-turn and runs it after the turn, so a second paste is a second notice.
async function tmuxSubmitTextVerifiedAgy(sessionName, text, { alreadyTyped = false, write = {}, wasRead } = {}) {
  const line = formatTerminalNoticeLine(text);
  if (!line) return false;
  const probe = agyProbe(line);
  if (!alreadyTyped) tmuxPasteNotice(sessionName, line, () => { write.text = line; });
  // Give the paste a moment to render so the Enter does not land before it.
  // The notice is confirmed only once it has been seen in the composer and
  // then left it: a pane that never showed the paste has not taken it.
  let seen = !!write.seen;
  await waitForAgyPane(sessionName, AGY_NOTIFY_TYPE_TIMEOUT_MS, pane => (seen = agyRegionHas(agyComposerRegion(pane), probe) || seen));
  if (seen) write.seen = true;
  let last = null;
  for (let attempt = 1; attempt <= AGY_NOTIFY_SUBMIT_ATTEMPTS; attempt++) {
    if (wasRead?.()) return 'hold';
    execFileSync('tmux', ['send-keys', '-t', sessionName, 'Enter'], { timeout: 5000 });
    write.entered = true;
    last = await waitForAgyPane(sessionName, AGY_NOTIFY_SUBMIT_TIMEOUT_MS, pane => {
      const region = agyComposerRegion(pane);
      if (agyRegionHas(region, probe)) seen = write.seen = true;
      return seen && region !== null && !agyRegionHas(region, probe);
    });
    if (last.ok) return true;
  }
  // Never seen in the composer: nothing of ours is there to finish, and the
  // next offer may paste it again.
  if (!seen) for (const key of Object.keys(write)) delete write[key];
  const region = agyComposerRegion(last.pane);
  throw new Error(`notification not confirmed submitted in ${sessionName} after ${AGY_NOTIFY_SUBMIT_ATTEMPTS} Enters (${seen ? 'it reached the composer' : 'it never appeared in the composer'}); composer showed ${region === null ? 'no `>` line' : JSON.stringify(region.trimEnd().slice(-300))}`);
}

function tmuxPasteNotice(sessionName, line, beforePaste = () => {}) {
  const buffer = `tlda-notice-${process.pid}`;
  execFileSync('tmux', ['set-buffer', '-b', buffer, '--', line], { timeout: 5000 });
  beforePaste();
  execFileSync('tmux', ['paste-buffer', '-p', '-d', '-b', buffer, '-t', sessionName], { timeout: 5000 });
}

function submitNotificationIntoAgyPane(content, write, wasRead) {
  const sess = process.env.FLEET_TMUX_SESSION;
  if (!sess) {
    process.stderr.write('[fleet-channel] no FLEET_TMUX_SESSION for terminal notification\n');
    return false;
  }
  return tmuxSubmitTextVerifiedAgy(sess, content, { write, wasRead });
}

async function notifyOverClaudeChannel(content, meta = {}) {
  try {
    // Claude's channel protocol requires string-valued metadata. Keep the
    // broker's typed values inside the notice gate and encode only at the wire.
    const channelMeta = Object.fromEntries(Object.entries(meta)
      .filter(([, value]) => value != null)
      .map(([key, value]) => [key, typeof value === 'string' ? value : JSON.stringify(value)]));
    await Promise.race([
      server.notification({
        method: 'notifications/claude/channel',
        params: { content, meta: channelMeta },
      }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('notification timeout')), 1000)),
    ]);
    return true;
  } catch (e) {
    process.stderr.write(`[fleet-channel] notification failed: ${e.message}\n`);
    return false;
  }
}

function typeNotificationIntoPane(content, settleMs = 0) {
  const sess = process.env.FLEET_TMUX_SESSION;
  if (!sess) {
    process.stderr.write('[fleet-channel] no FLEET_TMUX_SESSION for terminal notification\n');
    return false;
  }
  return tmuxSendText(sess, content, settleMs);
}

function tmuxIsIdle(text) {
  if (!text) return false;
  // Working if "esc to interrupt" visible
  if (text.includes('esc to interrupt')) return false;
  // Check for prompt char (❯ or >) on last non-blank line
  const lines = text.split('\n').filter(l => l.trim());
  if (!lines.length) return false;
  const last = lines[lines.length - 1];
  return /^[\s]*[❯>][\s📬]*$/.test(last);
}

function windowTail(output, n = 40) {
  return output.split('\n').slice(-n).join('\n');
}

// One encoding of "read that agent's pane". `terminal` and `lifecycle` both need
// it; a second copy would be a second thing to keep in step with the daemon
// route.
async function capturePaneText(agent, lines = 200, { timeoutMs = null } = {}) {
  try {
    const res = await fleetFetch(`${TLDA_FLEET_SERVER}/api/capture-pane`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent, lines }),
      ...(Number.isFinite(timeoutMs) ? { signal: AbortSignal.timeout(Math.max(1, timeoutMs)) } : {}),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && typeof data.pane === 'string') return { ok: true, text: data.pane };
    return { ok: false, error: `server capture-pane failed: ${data.error || data.message || `HTTP ${res.status}`}` };
  } catch (e) {
    return { ok: false, error: `server capture-pane failed: ${describeFetchError(e, TLDA_FLEET_SERVER)}` };
  }
}

// ---- Server reference (set by initFleet) ----
let server = null;

export const TLDA_INSTRUCTIONS = 'Fleet messages arrive as <channel source="tlda"> tags. When you see one, call inbox() to get full context and respond via chat().';

const ENV_SCHEMA = {
  type: 'string',
  description: 'Explicit tlda environment name for this fleet call. Defaults to the caller\'s current environment.',
};

export function getFleetTools() {
  const spawnPermissionText = spawnPermissionDescriptions();
  const tools = [
    // ---- Registration & Identity ----
    {
      name: 'region_transfer',
      mutates: 'yes',
      description: 'Atomically replace one exact string found inside a bounded target line range with bytes from a Markdown staging-file line range. The exact string must occur once in that range. Line ranges are 1-based and inclusive; the final selected line ending is outside each range. The call has no inline replacement text.',
      inputSchema: {
        type: 'object',
        properties: {
          source_file: { type: 'string', description: 'Markdown staging file, absolute or relative to the agent working directory.' },
          source_start_line: { type: 'integer', minimum: 1, description: 'First source line (inclusive).' },
          source_end_line: { type: 'integer', minimum: 1, description: 'Last source line (inclusive).' },
          target_file: { type: 'string', description: 'Target file, absolute or relative to the agent working directory.' },
          target_start_line: { type: 'integer', minimum: 1, description: 'First line of the bounded target search range (inclusive).' },
          target_end_line: { type: 'integer', minimum: 1, description: 'Last line of the bounded target search range (inclusive).' },
          expected: { type: 'string', description: 'Exact UTF-8 string to replace; it must occur exactly once inside the target search range.' },
        },
        required: ['source_file', 'source_start_line', 'source_end_line', 'target_file', 'target_start_line', 'target_end_line', 'expected'],
        additionalProperties: false,
      },
    },
    {
      name: 'login',
      mutates: 'yes',
      description: 'Log this agent process into an existing server-created shell. Spawned agents call this at session start.',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
    },
    {
      name: 'propose_lecture_interval',
      mutates: 'yes',
      description: 'Propose the class interval for a private lecture recording. The server records the authenticated fleet agent as proposer; this tool cannot publish.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Classroom project name.' },
          recording_id: { type: 'string', description: 'Private recording ID.' },
          start_ms: { type: 'number', description: 'Proposed inclusive start in milliseconds.' },
          end_ms: { type: 'number', description: 'Proposed exclusive end in milliseconds.' },
        },
        required: ['project', 'recording_id', 'start_ms', 'end_ms'],
        additionalProperties: false,
      },
    },
    // ---- Task Management ----
    {
      name: 'delegate',
      mutates: 'yes',
      description: 'Assign a task to an agent. Pass `task_id` to transfer an existing task by appending `message` and changing its owner. Pass `mint: {}` instead of `agent` to mint a fresh agent and delegate in one call — no name required. To hand your own task to a successor, pass `task_id` and `handoff: true` with `agent` or `mint`: the successor reports to whoever delegated the task, not to you.',
      inputSchema: {
        type: 'object',
        properties: {
          help: { type: 'boolean', description: 'Return valid target-machine, harness, model, and permission-profile choices without delegating.' },
          agent: { type: 'string', description: 'Agent identifier — session UUID, agent name, or friendly name. Omit when using mint.' },
          task_id: { type: 'string', description: 'Existing task ID to transfer to `agent`. The task keeps its identity and history; `message` is appended as the remaining work.' },
          handoff: { type: 'boolean', description: 'Hand the existing `task_id` to a successor, an existing `agent` or a fresh `mint`, because you are leaving it. The task keeps its delegator, so the successor\'s report() goes to whoever delegated the task to you, not to you. Requires task_id.' },
          mint: {
            type: 'object',
            description: 'Mint a fresh agent and delegate in one call. Mutually exclusive with agent.',
            properties: {
              name: { type: 'string', description: 'Agent name (auto-generated if omitted)' },
              cwd: { type: 'string', description: 'Working directory (inherits from caller if omitted)' },
              model: { type: 'string', description: 'Configured daemon model alias.' },
              machine: { type: 'string', description: 'Connected daemon to launch on, e.g. "air:testing" (delegate(help: true) lists them as Machines). Anything not connected is refused with the connected list. Omit for the usual route: your own machine.' },
              force: { type: 'boolean', description: 'Mint even though the seat this model launches on is exhausted. Without it, a mint onto an exhausted seat is refused with its usage and reset time; a low seat (10% or less left) mints with a warning.' },
              effort: {
                type: 'string',
                enum: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
                description: 'Effort level (default: the model\'s configured default). The selected model must support the chosen value; delegate(help: true) lists each model\'s effort choices and default.',
              },
              personality: {
                type: 'string',
                enum: ['friendly', 'pragmatic', 'none'],
                description: 'Codex personality setting (`friendly`, `pragmatic`, or `none`). On GPT-6 Codex models, `instructions_template` has no `personality` placeholder, so use `developer_instructions` (or `model_instructions_file`) to steer at developer priority.',
              },
              developer_instructions: {
                type: 'string',
                description: 'Codex `developer_instructions` override injected at developer-message priority (`-c developer_instructions=...`). Primary steering hook for GPT-6 Codex models.',
              },
              model_instructions_file: {
                type: 'string',
                description: 'Codex `model_instructions_file` path override (`-c model_instructions_file=...`).',
              },
              permissionRequest: { type: 'string', ...(spawnPermissionText.profileNames.length ? { enum: spawnPermissionText.profileNames } : {}), description: spawnPermissionText.permissionRequest },
            },
	          },
          description: { type: 'string', description: 'Short human-readable description (5-10 words). Auto-derived from message if omitted.' },
          message: { type: 'string', description: 'Full task message for the agent. Provide this OR file+selector.' },
          file: { type: 'string', description: 'Path to a markdown file (absolute or relative to your cwd). With `selector`, the selected markdown becomes the task message.' },
          selector: { type: 'string', description: 'CSS selector within `file` selecting markdown structure. Bare heading ids are accepted as shorthand, e.g. `the-plan` means `#the-plan`.' },
          after: { description: 'Task ID or array of IDs — deferred until all complete.', oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
          at: { type: 'string', description: 'ISO time when this task should first notify/surface. Defaults to now.' },
          notify_every: { type: 'number', description: 'Optional recurring notification interval in seconds from `at` while the task remains open. Omit to clear recurrence when updating task_id.' },
          expires_at: { type: 'string', description: 'Optional ISO time when the scheduled task expires and stops notifying. Defaults to no expiry; omit to clear expiry when updating task_id.' },
          friendly_name: { type: 'string', description: 'Rename an EXISTING target agent (two-call form, same as label with name). Not allowed with mint — a minted agent\'s only name is mint.name.' },
          success_criteria: { type: 'array', items: { type: 'string' }, description: 'Verifiable success criteria. Agent must verify each before marking done.' },
          template: { type: 'string', description: 'Task template name (e.g. "math-edit"). Auto-populates success_criteria; explicit criteria are appended.' },
          requires_approval: { type: 'boolean', description: 'If true, task_done requires an approval_id — the event ID of a message from Skip approving the work. Agent cannot close without it.' },
          operation_id: { type: 'string', description: 'Optional stable idempotency key for retrying the same delegate operation.' },
        },
      },
    },
    // ---- Messaging ----
    {
      name: 'chat',
      mutates: 'yes',
      description: 'Send a message — or, with `amend_id`, fix broken compilation, KaTeX/markdown syntax, or broken links/references on one you sent. Sending is allowed to offline or hibernating agents. The result may report accepted, delivered, and read states separately; do not treat `accepted` as `delivered`. `to` is an agent-set expression matching agent name/id/labels: `|` = or, `&` = and, `!` = not, parens group (e.g. "fleet:skip", "awake & reviewers", "mathy & !goose"). A bare name/id sends to that one agent. `to` is required for a new message. Format with markdown.\n\nTwo ways to give the message body: (1) `message` — an inline string (filenames in it auto-become clickable chips); or (2) `file` + `selector` — select markdown from a file using CSS structural selection. Use the file form for a report or any longer, proofread-worthy message: write it in a file, then chat the selected markdown. Bare heading ids are accepted as shorthand, e.g. `selector: "the-plan"` means `#the-plan`. The referenced selection is the message; the rest of the file is your workspace / extended detail.\n\nWrite every link into tlda as a relative route on this server, never with the server\'s address. To open a project\'s workspace -- the standard link for a deck, homework, chapter or paper project -- write `[Open <project>](/?project=<project>)`. To open a chapter or heading inside a multi-page book workspace, write `[Open the section](/docs/<project>/app/<file>.html#<heading-id>)`. Never give `/docs/<project>/<file>.html` without `/app/` as a link to a project: that route leaves the workspace for the static page. Use the document\'s served heading id; omit the fragment for the top. The source path changes its extension to `.html`. Clicking it opens the editable app workspace; hovering it in chat shows that section.\n\nTo name a file, write its path relative to your working directory, adding `:N` for a line (`exams/practice-final.qmd:420`): it uploads a copy the reader opens. Use a `/docs/...` link when the file is not on your machine, or when that is easier; a chat naming a file or `/docs/...` page that is not there is refused. A slide, which a path cannot name, is linked by its id: `/docs/<project>/<deck>.html#<slide-id>`, or `#<slide-id>:frame-<n>` for a fragment step. For the text as it is now, even after later edits, pin it to a build: `/docs/<project>/history/shadow-<hash>/quarto/<file>.html#L420`, with `<hash>` the first 7 characters of a version from `project_version`.\n\nTo author clickable choice chips with the chat, add a markdown section whose heading has `.suggest`, e.g. `## Pick one {.suggest}` followed by pure Markdown list items like `- **label** — optional hover text *optional command*`. The section stays visible as normal markdown and also posts chips for the single resolved chat recipient.\n\nPass `amend_id` (the id returned by a previous chat()) ONLY to fix broken compilation, broken KaTeX/markdown syntax, or broken links/references in place — never rewrite substantive prose, numbers, schedules, or proposals in place. If substantive content needs changing, send a new follow-up message instead. The original text is kept in the message\'s history.',
      inputSchema: {
        type: 'object',
        properties: {
          to: { type: 'string', description: 'Agent-set expression over agent names/ids/labels — e.g. "fleet:skip", "skip | guidance", "awake & reviewers". Required for a new message; ignored when amend_id is set.' },
          message: { type: 'string', description: 'Inline message text. Provide this OR (file + selector), not both.' },
          file: { type: 'string', description: 'Path to a markdown file (absolute or relative to your cwd). With `selector`, the selected markdown is rendered as the message body.' },
          selector: { type: 'string', description: 'CSS selector within `file` selecting markdown structure. Bare heading ids are accepted as shorthand, e.g. `the-plan` means `#the-plan`.' },
          amend_id: { type: 'number', description: 'The id of one of your earlier messages (returned by chat()). Restricted to fixing broken compilation, broken KaTeX/markdown syntax, or broken links/references — never rewrite substantive prose, numbers, schedules, or proposals in place. Omit to send a new message.' },
          max_recipients: { type: 'number', description: 'If the resolved recipient list exceeds this count, abort and return an error listing the matched agents. Default: 5. Pass a higher value to explicitly confirm a large broadcast.' },
          outline: { type: 'boolean', description: 'Set true when this message is an outline. A marked outline must be file-backed — send it with `file`+`selector` — or the server refuses it. Omit for ordinary messages.' },
          reply_to: CHAT_TEXT_PROPERTIES.reply_to,
          request_id: CHAT_TEXT_PROPERTIES.request_id,
        },
      },
    },
    {
      name: 'chat_mark',
      mutates: 'yes',
      description: 'Highlight part of a chat message to say what it is in a planning conversation: "live" (green) is the current version of something Skip asked for, "cut" (black) is a version a later message replaced, "question" (orange) is a part you cannot tell, which you ask him about. Quote the words exactly as they appear in the message; a quote that is not in it is refused. A new mark replaces the marks it overlaps. Skip corrects marks with his highlighter, and a mark of his cannot be replaced or removed by you. Marks show inline in thread() as ⟦live: quoted words⟧ (⟦live✎: …⟧ when Skip made it).',
      inputSchema: {
        type: 'object',
        properties: {
          message_id: { type: ['number', 'string'], description: 'The message, as thread() prints it ("chat#8722106") or the bare number.' },
          quote: { type: 'string', description: 'The exact words to mark, copied from the message text.' },
          status: { type: 'string', enum: ['live', 'cut', 'question'], description: 'live (green), cut (black) or question (orange).' },
          occurrence: { type: 'number', description: 'Which occurrence of the quote, when it occurs more than once (1-based; default 1).' },
          remove: { type: 'string', description: 'Instead of marking, remove the mark with this id (as returned when it was made).' },
          mark_id: { type: 'string', description: 'Change an existing mark (its status, its slide, or both) instead of making a new one.' },
          slide_id: { type: 'string', description: 'The slide this part is about, by its section id ("spread", as view({ overview: true }) lists ids; Skip may set one with {#id}). Omit and a new mark takes the slide Skip was looking at when he sent the message. Go by what he said ("the matrix slide", "next slide") over where he was looking.' },
          slide_title: { type: 'string', description: 'The slide\'s title, with slide_id.' },
          new_slide_after_id: { type: 'string', description: 'Instead of slide_id: this part asks for a slide that does not exist yet, after the slide with this id.' },
          unplaced: { type: 'boolean', description: 'This part is about no slide.' },
          deck: { type: 'string', description: 'The deck project, when it is not the one he was viewing.' },
        },
        required: ['message_id'],
      },
    },
    {
      name: 'chat_plan',
      mutates: 'no',
      description: 'Skip\'s plan for a deck, read off the chat marks: each slide in deck order with the marked parts of his messages about it (live green, cut black, question orange; ✎ = he marked it), then parts not yet placed on a slide. Read this, not the thread, to build or check a deck. Mark the thread with chat_mark first.',
      inputSchema: {
        type: 'object',
        properties: {
          deck: { type: 'string', description: 'The deck project name.' },
          since: { type: 'string', description: 'Only marks on messages from this time on (ISO timestamp).' },
        },
        required: ['deck'],
      },
    },
    {
      name: 'dismiss',
      mutates: 'yes',
      description: 'Dismiss a required-skill block when you are genuinely sure the skill does not apply to what you are doing (e.g. you are editing a .tex file only to fix a build path, not to write prose). This is the ONE deliberate way past a sticky skill block — the alternative is to actually read the skill with the Skill tool. A reason is REQUIRED and is shown to Skip as a card, so dismiss honestly: if the skill might apply, read it instead. You can dismiss several skills at once. Edit-specific skills are dismissed for the current file; dispositional/tool skills for the session.',
      inputSchema: {
        type: 'object',
        properties: {
          reason: { type: 'string', description: 'Why this skill does not apply to your current action. Required. Shown to Skip.' },
          skills: { type: 'array', items: { type: 'string' }, description: 'Optional specific skill name(s) to dismiss. Omit to dismiss everything currently blocking you.' },
        },
        required: ['reason'],
      },
    },
    {
      name: 'spawn-mailbox',
      mutates: 'no',
      description: 'Poll a mint launch verdict by the mint_mailbox_id the delegate result names. Pending (still launching, with the bound on waiting), completed (joined and addressable), failed (launch failed — re-mint rather than wait), indeterminate (daemon restarted mid-launch), or unknown (wrong id, or the server restarted and the in-memory record is gone).',
      inputSchema: {
        type: 'object',
        properties: {
          mailbox_id: { type: 'string', description: 'The mint_mailbox_id from the delegate result.' },
        },
        required: ['mailbox_id'],
      },
    },
    {
      name: 'tasks',
      mutates: 'no',
      description: 'List a page of active (non-done) tasks, plus registered agents. Call at session start. Paginated: the reply always states the whole-fleet total, and gives a cursor to pass back when more pages remain.',
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'number', description: 'Tasks per page (default 50, max 200).' },
          cursor: { type: 'string', description: 'Cursor from a previous tasks() reply. Omit for the first page.' },
        },
      },
    },
    {
      name: 'terminal',
      mutates: 'no',
      description: 'Read an agent\'s tmux terminal pane. Returns the visible output. Pass agent name or ID.',
      inputSchema: {
        type: 'object',
        properties: {
          agent: { type: 'string', description: 'Agent identifier (name, fleet ID, or UUID).' },
        },
        required: ['agent'],
      },
    },
    {
      name: 'inbox',
      mutates: 'conditional',
      description: 'Show this agent\'s current obligation inbox. View is read-time presentation only; notification status is controlled by configuration().',
      inputSchema: {
        type: 'object',
        properties: {
          view: {
            type: 'string',
            enum: INBOX_VIEWS,
            description: 'Read-time inbox view. default = bounded NOW/BATCHED/BACKGROUND in historical oldest-first order; recent = newest bounded unread window, presented oldest-to-newest; review = reports/gates/missing evidence; monitoring = blockers/stale/incident/release gates; current-task = active task/thread first; all = broad grouped view; principal = attention index grouped by priority (URGENT/IMPORTANT/NORMAL) plus WAITING ON YOU, for PA-supported principals — non-acking like "oh fuck", safe to re-read. "oh fuck" is different in kind from the rest: fleet-wide, not your own mail — everything raised as urgent or important, anywhere, that NO recipient has read yet. Use it when you come back to a mess or suspect something broke while nobody was looking. It acknowledges nothing, so it is safe to call any time and it will not consume your inbox.',
          },
          hours: {
            type: 'number',
            description: 'Window for the "oh fuck" view, in hours. Default 24, max 168. Ignored by every other view.',
          },
          peek: {
            type: 'boolean',
            description: 'Preview without marking included unread messages seen. Default false.',
          },
          drain: {
            type: 'boolean',
            description: 'Read EVERY page instead of one in historical oldest-to-newest order, acknowledging as it goes, and write the whole thing to a markdown file. Returns the file path and a count. Use when the inbox is deep enough that one page is useless. Drain ignores the recent page-selection view. Ignored with peek.',
          },
        },
      },
    },
    {
      name: 'configuration',
      mutates: 'yes',
      description: 'Update notification or document-rendering configuration. Agent notification fields apply to yourself unless `agent` names a managed agent. Document preamble requires `project` and is available on the full document MCP surface.',
      inputSchema: {
        type: 'object',
        properties: {
          agent: { type: 'string', description: 'Optional managed agent target. Omit for yourself.' },
          status: { type: 'string', enum: INBOX_STATUSES, description: 'Visible notification status.' },
          tag: { type: 'string', description: 'Optional short notification-status context.' },
          channel: { type: 'string', enum: DELIVERY_CHANNELS, description: 'Notification channel used by the MCP/harness layer; this is not proof a message was delivered.' },
          project: { type: 'string', description: 'Document project whose macros should render this agent\'s chat and source-edit activity.' },
          version: { type: 'string', description: 'Optional document shadow version.' },
        },
      },
    },
    {
      name: 'label',
      mutates: 'yes',
      description: 'Set an agent\'s friendly name and/or labels.',
      inputSchema: {
        type: 'object',
        properties: {
          agent: { type: 'string', description: 'Agent identifier (session UUID, name, or friendly name).' },
          name: { type: 'string', description: 'Friendly name.' },
          operation: { type: 'string', enum: ['add', 'remove', 'replace'], description: 'How to change labels. replace sets the complete list.' },
          labels: {
            oneOf: [
              { type: 'string' },
              { type: 'array', items: { type: 'string' } },
            ],
            description: 'One label or a list for add/remove. replace requires the complete list; [] clears all labels.',
          },
          singleton: { type: 'boolean', description: 'Declare the labels in THIS call singleton — at most one living agent may hold them, so applying one someone else holds is an error naming the holder. Singleton-ness is fixed when a label is first created, so this only takes on a label nobody has used yet; passing it for an existing ordinary label is an error, not a change.' },
        },
        required: ['agent'],
      },
    },
    {
      name: 'lifecycle',
      mutates: 'yes',
      description: 'Wake hibernating agents, hibernate/kill running sessions, or reanimate dead agents. `reanimate` is only for `dead`; use `wake` for hibernating.',
      inputSchema: {
        type: 'object',
        properties: {
          agent: { type: 'string', description: 'Agent identifier — session UUID, fleet id, or friendly name.' },
          action: { type: 'string', enum: ['wake', 'hibernate', 'kill', 'reanimate'] },
        },
        required: ['agent', 'action'],
      },
    },
    // ---- Search & History ----
    {
      name: 'search',
      mutates: 'no',
      description: 'Full-text search across all agent session logs and event history. Returns matching snippets with source info. Powered by FTS5 index (fast). NOTE: this returns snippets, not full conversations. To read a complete conversation thread, use thread(agent) instead.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Literal text terms plus event filters: from:, to:, involving:, agent:, project:, type:, role:, since:, after:, before:, id:, model:. The grammar is the browser search box\'s: a space between terms means &. type: names the kind of result: type:agent (agents), type:task (one row per task), type:document (document content), or a message event type such as type:chat or type:delegate. id: takes the number the system already gave you — inbox() prints `id:2923649` beside a message, so that string IS the query, and its canonical form id:chat#2923649 works too. A row named by id renders whole rather than as a snippet. Agent filters use the fleet expression grammar — |, &, !, parens, names/ids/labels, and me — and A <> B reads messages BETWEEN two parties in both directions. A token one keystroke off a key is refused and told which key it meant, so sinse:2h says "did you mean since:" instead of being searched as the literal text sinse:2h; quote it to search it as text. cwd: is not a filter key and never was. since:/before: here take m as MINUTES, the same as the since/before parameters, and additionally accept 1w, 3mo, today, and yesterday, which the parameters do not. model: matches the sender\'s present model — for session and activity rows, their owner\'s — by exact value, case-insensitive; the value is recorded-or-inferred, inferred by harness and era for agents minted before the model backfill rather than read from a record. model: resolves NOW while from:/to:/involving: bind each name at its message\'s timestamp, so from:X & model:muse means messages from X where X is muse today, not where X was muse then. model: is applied before the page is cut, so a full page means more matches exist and the footer says how to read them.' },
          project: { type: 'string', description: 'List agents who worked in a project/working directory by chronological recency. Accepts a full cwd path or project basename.' },
          agent: { type: 'string', description: 'Filter to a specific agent selector. Uses the same unified fleet search grammar as the browser search box.' },
          role: { type: 'string', description: 'Filter by role: "user" (human messages), "assistant" (agent responses), "chat", "delegate", "task_done"' },
          limit: { type: 'number', description: 'Max results (default 20, max 100; when both since and before are set, default 500 and max 500). Always honoured: a page that fills up says so, and says which end it kept, rather than being silently cut.' },
          cursor: { type: 'string', description: 'Continue a ranked text search: pass the cursor a previous page\'s footer gave, with the same other arguments. A time-ordered (filter-only) read continues with the since or before value its footer gives instead.' },
          context: { type: 'number', description: 'Number of surrounding messages to include with each chat match (default 0, max 20). Shows N messages before and after each match.' },
          since: { type: 'string', description: 'ISO timestamp or relative shorthand — "30s", "20m", "2h", "1d". Only return matches after this time. An unreadable value is an error, not an unbounded search; weeks and months are query-only, so write 7d or 90d here.' },
          before: { type: 'string', description: 'ISO timestamp, relative shorthand ("30s", "20m", "2h", "1d"), or "now" — only return matches before this time. Use for pagination: pass the oldest timestamp from a previous result set.' },
        },
        required: ['query'],
      },
    },
    {
      name: 'thread',
      mutates: 'no',
      description: 'Read a conversation thread. A thread is between you and one other agent: thread(agent: "skip") returns everything the two of you said to each other, in both directions. That is the usual read and the one to reach for whenever you are going back over what someone told YOU. filter: "from:skip" is a different thing and is rarely what you want — it returns that agent talking to everybody, so most of what comes back was addressed to other agents; agents have read those as their own instructions and acted on them. Use filter only when you deliberately want a set that is not between you and one other party. task_id reads one task\'s history, and message_id reads the single message an id names. Returns complete formatted messages in chronological order. This is the PRIMARY tool for reading what was said — do NOT read JSONL files directly, use this instead. Attached images are described in text (type, caption, durable identity) without loading pixels; pass hydrate: true — or read a single message_id, which hydrates by default — to also receive the image content.',
      inputSchema: {
        type: 'object',
        properties: {
          agent: { type: 'string', description: 'The other party — name, friendly name, or fleet: id. Returns the conversation between you and them: everything either of you said to the other, both directions (shorthand for filter="me <> <agent>"). Try this first; it is what you want unless you specifically want someone else\'s wider traffic. Required unless task_id or filter is given.' },
          filter: { type: 'string', description: 'Explicit unified message filter, for reads that are NOT between you and one other agent. What the shapes mean: "me <> skip" is the conversation between you and Skip, which is what agent: "skip" already gives you; "from:skip" is Skip talking to EVERYONE, most of it to other agents and not to you; "skip <> tabby" is someone else\'s two-party conversation; "from:(chief | tabby) & type:chat" combines terms. If what you want is what someone said to you, use agent instead.' },
          task_id: { type: 'string', description: 'Task ID — reads the current brief on the first page, then recorded task events oldest first across ownership transfers. Task bounds are since inclusive and until exclusive. Scope confirmation is a receiver-version handshake, not proof about individual rows. The brief and events share the 25,000-byte text budget; a longer brief pages with brief_offset, and the events start on the page where it ends.' },
          brief_offset: { type: 'integer', minimum: 0, description: 'Task-only: continue reading a long brief from this UTF-8 byte offset. Pass the value a thread page gave, with the same task, bounds and environment.' },
          cursor: { type: 'object', description: 'Task-only continuation returned by thread. Pass it unchanged with the same task, bounds, types, limit and environment; it advances after timestamp plus event id and suppresses the already-shown current brief.', properties: { timestamp: { type: 'string', format: 'date-time' }, id: { type: 'integer', minimum: 1 } }, required: ['timestamp', 'id'], additionalProperties: false },
          message_id: { type: ['number', 'string'], description: 'Read ONE message by the id the system already gave you — the number in inbox()\'s `id:2923649`, the id chat() returns, the id approval_id and amend_id take. Accepts the bare number or its canonical form ("chat#2923649"). Use it whenever you have an id and want the message it names; the other arguments read conversations, this one dereferences a single id.' },
          hydrate: { type: 'boolean', description: 'Deliver attached images as image content alongside the text (default false — history reads describe images without loading pixels). A single message_id read hydrates by default.' },
          since: { type: 'string', description: 'ISO timestamp or relative shorthand — "30s", "20m", "2h", "1d". Only messages after this time. An unreadable value is an error, not an unbounded read; weeks and months are query-only, so write 7d or 90d here.' },
          until: { type: 'string', description: 'ISO timestamp, relative shorthand ("30s", "20m", "2h", "1d"), or the literal "now" — only messages before this time.' },
          include_delegations: { type: 'boolean', description: 'Include task delegations (default true).' },
          types: { type: 'array', items: { type: 'string' }, description: 'Filter to specific event types. Valid values: chat, amend, delegate, task_done, task_update, report, activity, login, register, lifecycle. OMIT for the default, which is the conversation plus what agents said in their own terminal — chat, amend, delegations, reports, task transitions, and the prose half of activity — with tool calls and their results left out. Naming types yourself replaces that default entirely, so types: ["activity"] is how you ask for the tool calls and an empty array means every type, and reading one `message_id` always returns exactly that event whatever its type.' },
          page_size: { type: 'number', description: 'Max messages per page (default 200, max 500, including time-bounded reads). For task reads use the emitted timestamp-plus-id cursor; other reads continue with since set to the last timestamp. Always honoured when explicitly supplied.' },
          limit: { type: 'number', description: 'Alias of page_size — the fleet-wide spelling (search and roster both use limit). page_size wins when both are given.' },
          project: { type: 'string', description: 'Project name — when provided, each message is annotated with the shadow repo version hash active at that time.' },
        },
      },
    },
    // ---- Interrupts ----
    {
      name: 'interrupt',
      mutates: 'yes',
      description: 'Stop an agent through its owning daemon. Sends ESC repeatedly until the agent reaches its prompt (up to 5 attempts, ~12s max). Returns whether the agent was confirmed stopped. Use chat() separately if you need to send a message.',
      inputSchema: {
        type: 'object',
        properties: {
          agent: { type: 'string', description: 'Agent identifier (UUID, name, or friendly name)' },
        },
        required: ['agent'],
      },
    },
    {
      name: 'task-append',
      mutates: 'yes',
      description: 'Append a follow-up to a task without transferring it. Owner, recording delegator, or human only — anyone else is refused. The owner is nudged to re-read only after arrival; a still-starting owner reads the follow-up at pickup, so no nudge is sent.',
      inputSchema: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: 'The task to append to.' },
          message: { type: 'string', description: 'The follow-up text. Provide this OR file+selector.' },
          file: { type: 'string', description: 'Path to a markdown file holding the follow-up text.' },
          selector: { type: 'string', description: 'CSS selector within file selecting the follow-up markdown.' },
        },
        required: ['task_id'],
      },
    },
    // ---- Fleet Operations ----
    {
      name: 'roster',
      mutates: 'no',
      description: "Fleet roster: whole-fleet awake/hibernating/dead totals plus a row per agent (name, status, last-seen, model, current activity). Passive read — reads the registry, wakes no one. Filter to a slice with a filter expression (the same one chat uses) so you don't pull the whole fleet: e.g. awake agents, a label, a name, or model:<model>.",
      inputSchema: {
        type: 'object',
        properties: ROSTER_PROPERTIES,
      },
    },
    {
      name: 'viewer',
      mutates: 'conditional',
      description: "Read or set the user's current document-viewer location. Omit location fields to read; pass project/page/file/line to move the viewer.",
      inputSchema: {
        type: 'object',
        properties: {
          user: { type: 'string', description: 'User fleet ID (default: server owner)' },
          project: { type: 'string' },
          page: { type: 'number' },
          file: { type: 'string' },
          line: { type: 'number' },
        },
      },
    },
    // ---- Utilities ----
    {
      name: 'timer',
      mutates: 'yes',
      description: 'Set a non-blocking timer. Returns immediately — you get a 📬 notification when it fires. Use instead of `sleep X && ...` in bash.',
      inputSchema: {
        type: 'object',
        properties: {
          seconds: { type: 'number', description: 'Duration in seconds.' },
          every: { type: 'number', description: 'Optional recurrence interval in seconds.' },
          expires_at: { type: 'string', description: 'Optional ISO time after which recurrence stops.' },
          cancel: { type: 'number', description: 'Cancel a timer by durable timer event id.' },
          message: { type: 'string', description: 'Reminder message delivered when timer fires (e.g. "check build status")' },
          to: { type: 'string', description: 'Optional agent target for the timer event. Defaults to the requesting agent.' },
        },
      },
    },
    {
      name: 'cloud_launch',
      mutates: 'yes',
      description: 'Start a new Claude cloud session by firing a server cloud machine\'s launch routine (server.yaml cloudMachines.<machine>.launch), with prompt as its first turn. Returns the agent id it joins as, named name, and its session URL. One attempt, never retried; an unknown outcome says so.',
      inputSchema: {
        type: 'object',
        properties: {
          machine: { type: 'string', description: 'Cloud machine name, e.g. claude-cloud-example.' },
          name: { type: 'string', description: 'Friendly name for the new agent.' },
          prompt: { type: 'string', description: "The session's first turn." },
        },
        required: ['machine', 'name', 'prompt'],
      },
    },
    // ---- Playback ----
    {
      name: 'playback_record',
      mutates: 'yes',
      description: 'Extract events from sources into a new playback recording. Sources: session logs, agent events, tlda changelogs. Returns playback ID and event count.',
      inputSchema: {
        type: 'object',
        properties: {
          sources: {
            type: 'array',
            description: 'Data sources to extract from',
            items: {
              type: 'object',
              properties: {
                type: { type: 'string', enum: ['session', 'events', 'tlda'], description: 'Source type' },
                id: { type: 'string', description: 'Session UUID (for type=session)' },
                project: { type: 'string', description: 'Project name (for type=session or type=tlda)' },
                agents: { type: 'array', items: { type: 'string' }, description: 'Agent IDs to include (for type=events)' },
              },
              required: ['type'],
            },
          },
          start: { type: 'string', description: 'ISO timestamp — start of extraction range' },
          end: { type: 'string', description: 'ISO timestamp — end of extraction range' },
          title: { type: 'string', description: 'Playback title' },
        },
        required: ['sources'],
      },
    },
    {
      name: 'playback_list',
      mutates: 'no',
      description: 'List available playback recordings, optionally filtered by project or agent.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Filter by project name' },
          agent: { type: 'string', description: 'Filter by agent ID' },
          limit: { type: 'number', description: 'Max results (default 50)' },
        },
      },
    },
    {
      name: 'playback_get',
      mutates: 'no',
      description: 'Get a playback recording by ID. Format: "full" (all data), "summary" (metadata + event counts), "events_only" (just events).',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Playback ID (UUID)' },
          format: { type: 'string', enum: ['full', 'summary', 'events_only'], description: 'Output format (default: full)' },
        },
        required: ['id'],
      },
    },
    {
      name: 'playback_edit',
      mutates: 'yes',
      description: 'Apply editing operations to a playback. Supports: trim (select time range), annotate (add markers), speed (adjust playback speed for regions), focus (frost non-focus panels with narration overlay).',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Playback ID' },
          operations: {
            type: 'array',
            description: 'Edit operations to apply',
            items: {
              type: 'object',
              properties: {
                op: { type: 'string', enum: ['trim', 'annotate', 'speed', 'focus'], description: 'Operation type' },
                start_ms: { type: 'number', description: 'Start time in ms (for trim, speed)' },
                end_ms: { type: 'number', description: 'End time in ms (for trim, speed)' },
                t: { type: 'number', description: 'Timestamp in ms (for annotate, focus)' },
                text: { type: 'string', description: 'Annotation text (for annotate)' },
                factor: { type: 'number', description: 'Speed multiplier (for speed)' },
                panel: { type: 'string', description: 'Panel to focus on — others get frosted (for focus). Values: chat, terminal, code, agents, tasks' },
                narration: { type: 'string', description: 'Narration text shown on the frosted panel (for focus)' },
              },
              required: ['op'],
            },
          },
        },
        required: ['id', 'operations'],
      },
    },
    {
      name: 'playback_transcript',
      mutates: 'no',
      description: 'Generate a human-readable transcript of a playback. Shows chat messages, annotations, focus/layout changes. Includes content density analysis to find empty stretches.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Playback ID (UUID)' },
          start_ms: { type: 'number', description: 'Start time in ms (default: 0)' },
          end_ms: { type: 'number', description: 'End time in ms (default: full duration)' },
          types: { type: 'array', items: { type: 'string' }, description: 'Event types to include (default: all). Values: chat, marker, focus, layout, delegate, task_done, user_text, assistant_text, tool_call, tool_result' },
          density: { type: 'boolean', description: 'Include content density analysis per time window (default: false)' },
          window_ms: { type: 'number', description: 'Window size in ms for density analysis (default: 60000 = 1 min)' },
        },
        required: ['id'],
      },
    },
    // ---- Report Gate ----
    {
      name: 'subscription',
      mutates: 'conditional',
      description: 'List, create, change the policy of, or remove persisted server-side notification subscriptions. Listing is not gated — you may list any agent\'s subscriptions. Creating, changing, and removing for another agent is a small coordination fence, not a security boundary. A mandatory row (the `to:me` slot every agent is minted with) cannot be removed; `policy` is how you turn it down to `hold`.',
      inputSchema: {
        type: 'object',
        properties: {
          operation: { type: 'string', enum: ['list', 'create', 'policy', 'remove'], description: 'Defaults to list when omitted.' },
          query: { type: 'string', description: 'For create: fleet label expression or "doc:<name>".' },
          policy: { type: 'string', description: 'For create and policy: immediate, batch(spec), or hold. Defaults to immediate on create.' },
          target: { type: 'string', description: 'Target agent. Defaults to this agent. Listing another agent is always allowed; creating or removing for one expects authority over it or contact with it.' },
          id: { type: 'number', description: 'For policy and remove: persisted subscription id.' },
        },
      },
    },
    {
      name: 'report',
      mutates: 'yes',
      description: 'Submit a completed-task report. Defaults to the current task; pass task_id to report or close another task assigned to you, delegated by you, or authorized by human ownership. Messaging is not gated on recipient wake state; delivery queues or bounces at the messaging layer.',
      inputSchema: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: 'Optional exact task ID to report or close. Defaults to your current active task.' },
          pass: { type: 'boolean', description: 'Legacy self-review mode: set true if self-review passed. Only used when QA is not configured.' },
          summary: { type: 'string', description: 'Structured report summary. Provide this OR file+selector. Required when close=true.' },
          file: { type: 'string', description: 'Path to a markdown file (absolute or relative to your cwd). With `selector`, the selected markdown becomes the report summary.' },
          selector: { type: 'string', description: 'CSS selector within `file` selecting markdown structure. Bare heading ids are accepted as shorthand, e.g. `the-plan` means `#the-plan`.' },
          close: { type: 'boolean', description: 'Close the selected task after posting the report. Replaces task_done().' },
          reason: { type: 'string', description: 'Optional durable task-close reason, e.g. done, canceled, superseded, rejected, or never_should_have_existed.' },
          verified: { type: 'boolean', description: 'Optional assertion that you verified the claims in this report.' },
          approval_id: { type: 'integer', description: 'Event ID of a human approval message. Required when the task requires approval and close=true.' },
          operation_id: { type: 'string', description: 'Optional stable idempotency key for retrying the same report/close operation.' },
          overrides: { type: 'array', items: { type: 'string' }, description: 'Advisory report-lint violation IDs to suppress. Does not affect close semantics.' },
          task_type: { type: 'string', enum: ['app', 'math'], description: 'Task type — determines required fields.' },
          worktree_branch: { type: 'string', description: 'App: git branch name from worktree.' },
          dev_port: { type: 'number', description: 'App: port the vite dev server ran on.' },
          files_changed: { type: 'array', items: { type: 'string' }, description: 'Files modified.' },
          screenshot_before: { type: 'string', description: 'App: path to before screenshot.' },
          screenshot_after: { type: 'string', description: 'App: path to after screenshot.' },
          test_method: { type: 'string', description: 'App: how it was tested.' },
          test_evidence: { type: 'string', description: 'App: path to test output/screenshot.' },
          console_errors: { type: 'boolean', description: 'App: did you check for console errors?' },
          builds_clean: { type: 'boolean', description: 'Math: latex compiles without errors?' },
          theorem_statement: { type: 'string', description: 'Math: what was proved/changed.' },
          proof_sketch: { type: 'string', description: 'Math: brief proof approach.' },
        },
      },
    },
  ];
  for (const tool of tools) {
    if (!ENV_SCOPED_TOOL_NAMES.has(tool.name)) continue;
    const schema = tool.inputSchema || { type: 'object', properties: {} };
    schema.properties = { ...(schema.properties || {}), env: ENV_SCHEMA };
    tool.inputSchema = schema;
  }
  return tools.filter(tool => ![
    'playback_record',
    'playback_list',
    'playback_get',
    'playback_edit',
    'playback_transcript',
  ].includes(tool.name));
}

export function formatRecipientStatusSummary(recipients = [], agents = [], receipts = []) {
  const agentMap = new Map((agents || []).map(a => [a.id, a]));
  const receiptMap = new Map((receipts || []).map(r => [r.recipient || r.to, r]));
  return recipients.map(id => {
    const agent = agentMap.get(id);
    const label = agent?.friendly_name || id;
    const status = agent?.metadata?.inboxStatus || null;
    const tag = agent?.metadata?.inboxStatusTag || null;
    const receipt = receiptMap.get(id);
    if (receipt) return formatAttentionReceipt({ recipientLabel: label, ...receipt });
    return status ? `${label} [status:${status}${tag ? ` (${tag})` : ''}]` : label;
  }).join(', ');
}

function mimeTypeForImagePath(filePath) {
  const ext = String(filePath || '').split('.').pop()?.toLowerCase() || 'png';
  const mimeMap = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml' };
  return mimeMap[ext] || 'image/png';
}

export async function resolveMarkdownImagesForMcp(text, {
  fetcher = fleetFetch,
  fsImpl = fs,
  pathImpl = path,
  now = () => Date.now(),
  tmpDir = os.tmpdir(),
  // Durable URLs already delivered as typed image attachments (the photo
  // slot). Skipped here so the same pixels are not delivered twice — once
  // as a block, once via the legacy markdown fetch. The prose keeps its
  // markdown (browsers still render it); only the MCP image block dedupes.
  excludeUrls = [],
} = {}) {
  if (!text) return { text, images: [] };
  const imgPattern = /!\[([^\]]*)\]\(([^)]+)\)/g;
  const images = [];
  let cleaned = text;
  const excluded = new Set(excludeUrls || []);

  for (const match of [...text.matchAll(imgPattern)]) {
    const [full, alt, url] = match;
    if (excluded.has(url)) continue;
    let localPath = null;
    let failure = null;

    const pathMatch = url.match(/[?&]path=([^&]+)/);
    if (pathMatch) {
      localPath = decodeURIComponent(pathMatch[1]);
      if (!fsImpl.existsSync(localPath)) localPath = null;
    }

    if (!localPath && url.startsWith('http')) {
      try {
        const resp = await fetcher(url);
        if (!resp.ok) {
          failure = `HTTP ${resp.status}`;
        } else {
          const buf = Buffer.from(await resp.arrayBuffer());
          const ext = pathImpl.extname(new URL(url).pathname) || '.png';
          localPath = pathImpl.join(tmpDir, `fleet-img-${now()}-${images.length}${ext}`);
          fsImpl.writeFileSync(localPath, buf, { mode: 0o600 });
        }
      } catch (e) {
        failure = e?.message || String(e);
      }
    }

    if (localPath) {
      const hydrates = harnessHydratesMcpImages();
      if (hydrates) {
        images.push({ path: localPath, mimeType: mimeTypeForImagePath(localPath), alt: alt || '' });
      }
      const localLine = !hydrates ? `\n  File on this machine: ${JSON.stringify(localPath)}` : '';
      cleaned = cleaned.replace(full, `${alt ? `[image attached: ${alt}]` : '[image attached]'}${localLine}`);
    } else if (failure) {
      const label = alt ? `image: ${alt}` : 'image';
      cleaned = cleaned.replace(full, `[${label} not pre-materialized: ${failure}]`);
    }
  }
  return { text: cleaned, images };
}

export function formatInboxContent({ text, messages = [], fsImpl = fs } = {}) {
  const content = [{ type: 'text', text: text || '' }];
  const imageFailures = [];
  for (const message of messages || []) {
    for (const image of message?.images || []) {
      if (image?.source?.type === 'base64' && image.source.data) {
        content.push({
          type: 'image',
          data: image.source.data,
          mimeType: image.source.media_type || image.mimeType || 'image/png',
        });
        continue;
      }
      // Already-delivered blocks from the photo slot (resolveEventImages).
      // Passed through, not re-read: the bytes were verified at delivery.
      if (image?.type === 'image' && typeof image.data === 'string') {
        content.push({ type: 'image', data: image.data, mimeType: image.mimeType || 'image/png' });
        continue;
      }
      if (!image?.path) continue;
      try {
        content.push({
          type: 'image',
          data: fsImpl.readFileSync(image.path).toString('base64'),
          mimeType: image.mimeType || mimeTypeForImagePath(image.path),
        });
      } catch (e) {
        imageFailures.push(`${image.path}: ${e?.message || String(e)}`);
      }
    }
  }
  if (imageFailures.length) {
    content[0] = {
      ...content[0],
      text: `${content[0].text}\n\n⚠️ Inbox image injection failed:\n${imageFailures.map(line => `- ${line}`).join('\n')}`,
    };
  }
  return content;
}

function inboxTaskSummary(task) {
  if (!task) return null;
  const age = task.delegated_at ? Math.round((Date.now() - new Date(task.delegated_at)) / 60000) : null;
  const nativeSystem = task.metadata?.native_system || task.metadata?.native?.system || null;
  const nativeLabel = nativeSystem === 'claude' ? 'Claude Code' : nativeSystem;
  const notify = formatTaskNotify(task.metadata?.at);
  const lines = [
    `[${task.id}] ${task.description || '(untitled task)'}`,
    `State: ${task.status || 'active'}${Number.isFinite(age) ? ` | delegated ${age}m ago` : ''}${notify ? ` | ${notify}` : ''}`,
  ];
  if (task.metadata?.native) lines.push(`Native task in ${nativeLabel || 'native harness'}`);
  if (task.success_criteria?.length) lines.push(`Success criteria: ${task.success_criteria.length}`);
  if (task.metadata?.requires_approval) lines.push('Requires approval before close.');
  return lines.join('\n');
}

function normalizeInboxTasks({ task, tasks }) {
  if (Array.isArray(tasks) && tasks.length) return tasks;
  return task ? [task] : [];
}

// The brief is rebuilt from task state on EVERY inbox() call, so a long working
// session pays for it once per call. Asked what they could not ask their inbox,
// four agents answered independently and all four named this first -- ~10, ~15
// and ~30 calls each, against briefs of 1000-1500 words, to reach the two new
// lines underneath. One named the second cost: "a brief that reprints is a
// brief that keeps arguing", after a stale coordinate in one re-asserted itself
// thirty times.
//
// A task block is not a delivery. It is not in `messages`, it is never acked,
// and it is rebuilt from current state on every call -- so unlike a message
// row, rendering it once is not a lost delivery. It comes back the moment the
// brief actually changes, and `briefSeen` lives for one MCP process, so an
// agent waking with fresh context still reads its brief in full.
//
// One `thread(..., output: <file>)` read stops here and says how to continue.
const THREAD_OUTPUT_MAX_MESSAGES = 5000;

// Callers that want every page whole -- `drain`, which writes a file -- pass no
// map and keep the unchanged behaviour.
function inboxTaskBlocks(tasks, briefSeen = null) {
  return tasks.map(t => {
    const summary = inboxTaskSummary(t);
    if (!t?.message) return summary;
    if (!briefSeen || !t.id) return `${summary}\n\n${t.message}`;
    if (briefSeen.get(t.id) === t.message) {
      return `${summary}\nBrief unchanged since this session read it — full text: thread({ task_id: "${t.id}" })`;
    }
    briefSeen.set(t.id, t.message);
    return `${summary}\n\n${t.message}`;
  }).filter(Boolean);
}

// `watch` is a property of the READER, not of the event: a message is a watch
// only for someone who is tapping it. An event's direct recipients read it as a
// message even when somebody else taps it.
function inboxMessageKind(message, readerId) {
  if (message.from === 'fleet:skip') return 'user';
  if (message.type === 'delegate') return 'task';
  const tapping = (message.metadata?.wiretap_cc || []).includes(readerId);
  if (tapping && !(message.recipients || []).includes(readerId)) return 'watch';
  return 'message';
}

// `{{att:N}}` file tokens -> what this reader has: its local copy (fetched here
// first when the server wrote it a reader-fetch ref), the pending placeholder,
// the recorded outcome, or the upload. Shared by inbox() and
// thread(message_id), so a file a reader could not take during one inbox()
// render is still delivered when it opens the message.
async function resolveFileAttachmentTokens(sourceText, message, readerId, { imageToken = (_att, _idx, token) => token } = {}) {
  const inlineAtts = Array.isArray(message.metadata?.inline_attachments) ? message.metadata.inline_attachments : [];
  let renderedPendingPlaceholder = false;
  // A reader with no daemon fetches its own file attachments here, where a
  // local reader's daemon would already have written them. Only a ref the
  // server wrote for this reader starts a fetch; a reader without one is shown
  // the upload as before. Access follows message visibility: whoever is shown
  // the message may have its files. The read rests on tailnet trust, not a
  // per-reader check on /api/file; tested only on that ungated tailnet
  // deployment, not a gated or public one (see readerFetchAttachment).
  const readerFetched = new Map();
  for (const [idx, att] of inlineAtts.entries()) {
    if (!att || isImageAttachment(att) || (att.local && att.path)) continue;
    const fetched = await readerFetchAttachment(att, recipientAttachmentRef(message.metadata, readerId, idx), {
      serverUrl: activeFleetServerUrl(),
      fetcher: fleetFetch,
      eventId: message.id,
      eventTimestamp: message.timestamp,
      sourceAgent: message.from,
    });
    if (fetched) readerFetched.set(String(idx), fetched);
  }
  const text = sourceText.replace(/\{\{att:(\d+)\}\}/g, (token, idx) => {
    const att = message.metadata?.inline_attachments?.[+idx];
    // Image attachments render as their describe line (identity + delivery
    // outcome); the pixels ride alongside as image blocks below.
    if (att && isImageAttachment(att)) return imageToken(att, idx, token);
    if (att?.local && att.path) return att.path;
    const fetched = readerFetched.get(String(idx));
    if (fetched) return fetched.localPath || `${att?.name || `attachment ${idx}`} (not delivered: ${fetched.error})`;
    const ref = recipientAttachmentRef(message.metadata, readerId, idx);
    if (ref?.state === 'pending') {
      renderedPendingPlaceholder = true;
      return pendingAttachmentPlaceholder(ref, att);
    }
    const rendered = formatRecipientAttachmentRef(ref);
    if (rendered) return rendered;
    if (att?.url) return `${att.name || `attachment ${idx}`}: ${att.url}`;
    // Last resort: show the PATH, never the marker. The browser has always
    // degraded to a chip here; this side used to return `{{att:N}}` verbatim, so
    // an agent handed a file saw an internal placeholder that reads like a
    // templating bug. Worse, the substitution also fires inside quoted tool
    // output, so a build report once showed a LaTeX error naming `{{att:0}}`
    // instead of a filename -- output altered between the tool and the reader.
    // See docs/the-instrument-or-the-code.md shape 10 and docs/naming-errata.md.
    if (att?.path) return att.path;
    if (att?.name) return att.name;
    return token;
  });
  return { text, renderedPendingPlaceholder };
}

export async function resolveInboxMessage(message, resolvers) {
  const fromLabel = message.metadata?.fromLabel || message.from;
  const ctx = message.metadata?.context;
  const docHint = formatViewingHint(ctx);
  // Build findings live in metadata. Use the same card body as thread() so
  // inbox delivery does not reduce a completed build to its recorded title.
  const card = message.metadata?.type === 'build_result'
    ? chatCardMarkdown(message, message.metadata)
    : null;
  const body = card
    ? (card.textIsRedundant ? card.markdown : `${card.markdown}\n\n${message.text}`)
    : message.text;
  const { text: chipResolvedText, images: chipImages } = await resolvers.resolveChipTokens(body, message.metadata);
  // The reader is whoever is calling inbox(), never "the recipient": an event
  // has a recipient LIST, and a CC/wiretap reader is not in it at all. Resolving
  // attachment refs and delivery against anyone else's id reads somebody else's
  // materialized files and somebody else's delivery decision.
  const readerId = activeAgentId();
  // ---- typed image attachments (the photo slot) ----
  // Materialized BEFORE text surgery so each describe line carries the
  // delivery outcome, and so the legacy markdown pass can skip URLs already
  // delivered as blocks. Eager here: inbox is the current-read path, and the
  // receiver must see the image alongside the claim with no second call.
  const inlineAtts = Array.isArray(message.metadata?.inline_attachments)
    ? message.metadata.inline_attachments
    : [];
  const imageAlts = extractImageRefAlts(chipResolvedText);
  const eventImages = await resolveEventImages(inlineAtts, {
    deliver: true,
    alts: imageAlts,
    readerId,
    metadata: message.metadata,
    eventId: message.id,
    eventTimestamp: message.timestamp,
    sourceAgent: message.from,
    fetcher: fleetFetch,
    fsImpl: fs,
  });
  const hydratesMcpImages = harnessHydratesMcpImages();
  const viewComplete = message.metadata?.mailbox_kind === 'document-view' && message.metadata.status === 'completed';
  const imageDescribeById = new Map(eventImages.results.map(r => [String(r.att.id),
    (viewComplete || !hydratesMcpImages) && r.localPath ? `${r.describe}\n  File on this machine: ${JSON.stringify(r.localPath)}` : r.describe]));
  const describedImageIds = new Set();
  const imageDescribeFor = (id) => {
    const d = imageDescribeById.get(String(id));
    if (d) describedImageIds.add(String(id));
    return d;
  };
  // `![alt](image#N)` refs become their describe line (the alt is the
  // sender's caption for that image). Anything else stays verbatim.
  // (Shared with thread via substituteImageRefs — one substitution, not two.)
  const imageRefSub = substituteImageRefs(chipResolvedText, inlineAtts, imageDescribeById);
  for (const id of imageRefSub.referencedIds) describedImageIds.add(id);
  const imageRefResolvedText = imageRefSub.text;
  const { text: attachmentResolvedText, renderedPendingPlaceholder } = await resolveFileAttachmentTokens(imageRefResolvedText, message, readerId, {
    imageToken: (att, idx, token) => imageDescribeFor(att.id ?? +idx) || token,
  });
  const refResolvedText = resolvers.resolveTheoremRefs(attachmentResolvedText, ctx?.doc, ctx?.version);
  const { text: imgResolvedText, images } = await resolvers.resolveImages(refResolvedText, {
    excludeUrls: eventImages.materializedUrls,
  });
  images.push(...chipImages);
  // Typed blocks pass through formatInboxContent untouched (bytes verified) on
  // harnesses that hydrate MCP image blocks into model vision context. On AGY
  // (`hydratesMcpImages: false`), MCP image blocks never reach `media` and only
  // trigger output.txt truncation, so omit redundant base64 blocks and expose
  // each verified `File on this machine:` path inline for `read_file`.
  if (hydratesMcpImages) {
    for (const block of eventImages.blocks) images.push(block);
  }
  // Images never named in the prose still get their describe line — an
  // attachment with no mention is evidence the reader would otherwise miss.
  const unreferencedDescribes = eventImages.results
    .filter(r => !describedImageIds.has(String(r.att.id)))
    .map(r => imageDescribeById.get(String(r.att.id)));
  const imageBlock = unreferencedDescribes.length ? `\n${unreferencedDescribes.join('\n')}` : '';
  const reminder = message.metadata?.chatReminder ? `\n⚠️ ${message.metadata.chatReminder}` : '';
  const pendingFootnote = renderedPendingPlaceholder || hasPendingAttachmentPlaceholders(message.metadata, readerId)
    ? `\n\n${PENDING_ATTACHMENT_FOOTNOTE}`
    : '';
  const subscriptionDelivery = (message.metadata?.subscription_deliveries || [])
    .find(d => d?.recipient === readerId) || null;
  // Delivery is decided per recipient, so it is stored per recipient. Read this
  // reader's own entry — there is no message-wide delivery to fall back to.
  const recipientDelivery = (message.metadata?.recipient_delivery || [])
    .find(d => d?.recipient === readerId) || null;
  const idHint = message.id ? `, id:${message.id}` : '';
  const viewIdentity = message.metadata?.detail?.identity;
  const agyViewHint = !hydratesMcpImages && eventImages.blocks.length
    ? ' (inspect pixels with read_file on each local file path below)'
    : '';
  const viewSummary = viewComplete
    ? `View capture finished${viewIdentity?.sourceRevision ? ` · ${viewIdentity.sourceRevision}` : ''}. Attached images: ${eventImages.blocks.length} of ${eventImages.results.length}${agyViewHint}.\n`
    : '';
  const taskOpenHint = message.task_id ? ` · open \`thread({ task_id: "${message.task_id}" })\`` : '';
  return {
    id: message.id,
    task_id: message.task_id || null,
    from: message.from,
    fromLabel,
    // Carried through because two readers need it and neither could see it:
    // inboxAgeSpan's "oldest shown", which silently rendered nothing in
    // production because this object dropped the field, and the "oh fuck"
    // view's "raised Nm ago". The header's test constructs its own rows with a
    // timestamp on them, so it passed against a build where the real path had
    // no timestamp to read.
    timestamp: message.timestamp,
    kind: inboxMessageKind(message, readerId),
    priority: message.metadata?.priority || 'normal',
    inboxDelivery: subscriptionDelivery?.delivery || recipientDelivery?.delivery || 'notified',
    inboxStatus: recipientDelivery?.status || null,
    inboxStatusTag: recipientDelivery?.statusTag || null,
    notificationPolicy: subscriptionDelivery?.notification_policy || null,
    notifyBy: subscriptionDelivery?.notifyBy || recipientDelivery?.notifyBy || null,
    images,
    // Markdown-formatted so the inbox renders cleanly in Skip's chat (which
    // markdown-renders tool output) AND reads well as raw text for agents:
    // a bold-sender metadata line, then the message on its own line. Every
    // field is preserved (sender, id, viewing/machine, reply target) — this is
    // a formatter, not a filter (Skip: "show me what you experience, nicely
    // formatted… written in proper markdown"). `\n` renders as a line break
    // (marked `breaks:true`).
    line: `**${fromLabel}**${idHint}${docHint}  ·  reply \`chat(to: "${message.from}")\`${taskOpenHint}\n${viewSummary}${imgResolvedText}${imageBlock}${pendingFootnote}${reminder}`,
  };
}

function isPastNotifyBy(message, now = Date.now()) {
  if (!message.notifyBy) return false;
  const ts = Date.parse(message.notifyBy);
  return Number.isFinite(ts) && ts <= now;
}

function inboxDefaultBucket(message, now = Date.now()) {
  if (message.inboxDelivery === 'batched' && !isPastNotifyBy(message, now)) return 'batched';
  if (message.inboxDelivery === 'queued') return 'background';
  if (message.kind === 'watch') return 'background';
  return 'now';
}

function inboxTimingHint(message, now = Date.now()) {
  if (message.inboxDelivery === 'batched' && message.notifyBy) {
    const ts = Date.parse(message.notifyBy);
    if (Number.isFinite(ts)) {
      const seconds = Math.max(0, Math.ceil((ts - now) / 1000));
      if (seconds > 0) return ` [delivers in ${seconds}s]`;
      return ' [delivery due]';
    }
  }
  return '';
}

function inboxPriorityHint(message) {
  return message.priority && message.priority !== 'normal' ? ` [${message.priority}]` : '';
}

function inboxStatusHint(message) {
  if (!message.inboxStatus) return '';
  const tag = message.inboxStatusTag ? ` (${message.inboxStatusTag})` : '';
  return ` [recipient was ${message.inboxStatus}${tag}]`;
}

function inboxPolicyHint(message) {
  return message.notificationPolicy ? ` [policy:${message.notificationPolicy}]` : '';
}

function inboxDefaultLine(message, now = Date.now()) {
  return `${message.line}${inboxPriorityHint(message)}${inboxTimingHint(message, now)}${inboxPolicyHint(message)}${inboxStatusHint(message)}`;
}

function groupedInboxLines(messages) {
  const groups = [
    ['user', 'USER / SKIP'],
    ['task', 'TASK UPDATES'],
    ['message', 'DIRECT MESSAGES'],
    ['watch', 'WATCH / WIRETAP'],
  ];
  const lines = [];
  for (const [kind, label] of groups) {
    const rows = messages.filter(m => m.kind === kind);
    if (!rows.length) continue;
    lines.push(`## ${label}`);
    pushInboxEntries(lines, rows, m => m.line);
    lines.push('');
  }
  return lines;
}

// Push numbered message entries with a blank line between them, so each reads
// as its own block in the markdown-rendered inbox (clear separation on the
// reading surface — the message lines are two-line markdown).
function pushInboxEntries(lines, rows, fmt) {
  rows.forEach((m, i) => {
    if (i > 0) lines.push('');
    lines.push(`[${i + 1}] ${fmt(m)}`);
  });
}

// "50/256 unread" says there is more; it does not say you are four hours
// behind. The span does, and the two ends answer different questions: the
// oldest SHOWN is where this page starts, the newest UNSHOWN is how stale the
// page is relative to what is waiting.
//
// THE RULE, because this string changed direction three times in one night and
// was briefly wrong each way: the second number is the end the agent CANNOT
// see. The page is oldest-first, so the unseen end is the new mail, so it is
// the newest unshown. If the page order is ever changed, this changes with it.
// A header that quietly means its opposite is worse than no header, and it
// survives redesigns because nobody re-reads a string that still parses.
//
// The first number is deliberately immune: a minimum over the page rather than
// an end of it, so it stays true whichever way the page is printed.
//
// Both numbers are real or absent. The oldest shown is read off the page; the
// newest unshown comes from the server (counts.newest_unread_at) and is simply
// omitted if the server did not send it, rather than approximated from the page
// -- a header that understates how far behind you are would be worse than none.
function inboxRelativeAge(ms) {
  if (!Number.isFinite(ms) || ms < 0) return null;
  if (ms < 60_000) return 'just now';
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m ago`;
  if (ms < 86_400_000) return `${Math.round(ms / 3_600_000)}h ago`;
  return `${Math.round(ms / 86_400_000)}d ago`;
}

export function inboxAgeSpan(messages = [], counts = null, now = Date.now()) {
  const shown = messages
    .map(m => Date.parse(m?.timestamp))
    .filter(Number.isFinite);
  const bits = [];
  // min rather than messages[0] or messages.at(-1): the page's order changed
  // three times tonight and this must not care.
  if (shown.length) {
    const age = inboxRelativeAge(now - Math.min(...shown));
    if (age) bits.push(`oldest shown ${age}`);
  }
  const newestUnshown = Date.parse(counts?.newest_unread_at);
  if (Number.isFinite(newestUnshown)) {
    const age = inboxRelativeAge(now - newestUnshown);
    if (age) bits.push(`newest unshown ${age}`);
  }
  return bits.length ? bits.join(', ') : null;
}

// The "oh fuck" view: raised and unacknowledged, fleet-wide.
//
// "Clear" here means something the other views cannot say. They report on the
// caller's own unread, so an empty one only means this agent is caught up. This
// one is fleet-wide and read by anyone, so an empty result means nothing is
// both raised and unpicked-up anywhere -- and a non-empty one names things that
// may be addressed to someone else entirely. Say which it is, because an agent
// reading its own name in none of the rows should still act.
export function formatRaisedUnreadText(rows = [], data = null, now = Date.now()) {
  const hours = data?.window_hours || 24;
  const lines = ['**INBOX MODE:** oh fuck'];
  lines.push(`Raised and unread by anyone, fleet-wide, last ${hours}h. Reading this acknowledges nothing.`);
  if (!rows.length) {
    lines.push('');
    lines.push(`- Nothing raised in the last ${hours}h is sitting unread. This is a statement about the fleet, not about your inbox.`);
    return lines.join('\n');
  }
  lines.push('');
  lines.push(`## RAISED, NOBODY HAS READ IT (${rows.length})`);
  pushInboxEntries(lines, rows, m => {
    const age = inboxRelativeAge(now - Date.parse(m?.timestamp));
    return `${m.line}${inboxPriorityHint(m)}${age ? ` [raised ${age}]` : ''}`;
  });
  return lines.join('\n');
}

/**
 * The inbox's page, announced at both ends.
 *
 * The body already said "Page-limited: N/M unread messages shown" at the top and
 * then stopped there. Describe both the next page with images and the text export.
 */
export function formatInboxText(opts) {
  const body = formatInboxBody(opts);
  const counts = opts?.counts || null;
  if (!counts?.messages_truncated) return body;
  const shown = (opts?.messages || []).length;
  const total = Number(counts.messages);
  const footer = announcePageBottom({
    shown,
    total,
    noun: 'unread message',
    nextCall: 'inbox() returns the next unread page with its images. inbox({ drain: true }) saves the remaining messages as Markdown and acknowledges them.',
  });
  return footer ? `${body}\n\n${footer}` : body;
}

function formatInboxBody({ mode, task, tasks, messages, counts = null, now = Date.now(), briefSeen = null }) {
  const activeTasks = normalizeInboxTasks({ task, tasks });
  const taskBlocks = inboxTaskBlocks(activeTasks, briefSeen);
  const lines = [];
  const count = messages.length;
  lines.push(`**INBOX MODE:** ${mode}`);
  if (counts?.tasks_truncated || counts?.messages_truncated) {
    const parts = [];
    if (counts.tasks_truncated) parts.push(`${activeTasks.length}/${counts.tasks} active tasks shown`);
    if (counts.messages_truncated) parts.push(`${messages.length}/${counts.messages} unread messages shown`);
    const span = counts.messages_truncated && mode !== 'recent' ? inboxAgeSpan(messages, counts, now) : null;
    if (span) parts.push(span);
    if (counts.messages_truncated && mode === 'recent') parts.push('older unread messages remain');
    lines.push(`Page-limited: ${parts.join('; ')}.`);
  }

  if (mode === 'recent') {
    lines.push('');
    lines.push('## RECENT UNREAD — chronological');
    if (!count) lines.push('- No unread messages.');
    pushInboxEntries(lines, messages, m => inboxDefaultLine(m, now));
    return lines.join('\n');
  }

  if (mode === 'default') {
    const nowRows = messages.filter(m => inboxDefaultBucket(m, now) === 'now');
    const batchedRows = messages.filter(m => inboxDefaultBucket(m, now) === 'batched');
    const backgroundRows = messages.filter(m => inboxDefaultBucket(m, now) === 'background');

    lines.push('');
    lines.push('## NOW');
    if (!activeTasks.length && !nowRows.length) lines.push('- Clear. No active task or immediate unread messages.');
    pushInboxEntries(lines, nowRows, m => inboxDefaultLine(m, now));
    if (taskBlocks.length) {
      lines.push('');
      lines.push('## ACTIVE WORK');
      lines.push(...taskBlocks.flatMap((block, i) => i ? ['', block] : [block]));
    }

    lines.push('');
    lines.push('## BATCHED');
    if (!batchedRows.length) lines.push('- Nothing waiting for the batch window.');
    pushInboxEntries(lines, batchedRows, m => inboxDefaultLine(m, now));

    lines.push('');
    lines.push('## BACKGROUND');
    if (!backgroundRows.length) lines.push('- No queued or watch items.');
    pushInboxEntries(lines, backgroundRows, m => inboxDefaultLine(m, now));

    return lines.join('\n');
  }

  if (mode === 'current-task') {
    const directRows = messages.filter(m => m.kind !== 'watch');
    const watchRows = messages.filter(m => m.kind === 'watch');
    lines.push('');
    lines.push('## CURRENT TASK');
    if (!taskBlocks.length) lines.push('- No active task assigned.');
    if (taskBlocks.length) lines.push(...taskBlocks.flatMap((block, i) => i ? ['', block] : [block]));
    lines.push('');
    lines.push('## RELATED UNREAD');
    if (!directRows.length) lines.push('- No direct unread messages.');
    pushInboxEntries(lines, directRows, m => m.line);
    // Reading the inbox marks these rows read, so a count is a lost delivery:
    // the agent never sees the content and the row never comes back. Render
    // them like every other view does.
    if (watchRows.length) {
      lines.push('');
      lines.push('## BACKGROUND');
      pushInboxEntries(lines, watchRows, m => m.line);
    }
    return lines.join('\n');
  }

  if (mode === 'monitoring') {
    lines.push('');
    lines.push('## WAITING ON ME');
    const waiting = messages.filter(m => m.kind === 'user' || m.kind === 'task' || m.kind === 'message');
    if (!waiting.length) lines.push('- Nothing currently waiting on this agent.');
    pushInboxEntries(lines, waiting, m => m.line);
    if (taskBlocks.length) {
      lines.push('');
      lines.push('## OWNED WORK');
      lines.push(...taskBlocks.flatMap((block, i) => i ? ['', block] : [block]));
    }
    const watch = messages.filter(m => m.kind === 'watch');
    if (watch.length) {
      lines.push('');
      lines.push('## WATCHLIST CHANGES');
      pushInboxEntries(lines, watch, m => m.line);
    }
    return lines.join('\n');
  }

  if (mode === 'review') {
    lines.push('');
    lines.push('## REVIEW / GATES');
    const reviewRows = messages.filter(m => m.kind === 'task' || /report|review|qa|gate|evidence|approve|reject/i.test(m.line));
    if (!reviewRows.length && !taskBlocks.length) lines.push('- No review or gate item is currently pending.');
    pushInboxEntries(lines, reviewRows, m => m.line);
    if (taskBlocks.length) {
      lines.push('');
      lines.push('## OWNED REVIEW WORK');
      lines.push(...taskBlocks.flatMap((block, i) => i ? ['', block] : [block]));
    }
    const other = messages.filter(m => !reviewRows.includes(m));
    if (other.length) {
      lines.push('');
      lines.push(`## OTHER INBOX ITEMS (${other.length})`);
      pushInboxEntries(lines, other, m => m.line);
    }
    return lines.join('\n');
  }

  if (mode === 'all') {
    lines.push('');
    lines.push('## ALL ACTIVE INBOX');
    if (!activeTasks.length && count === 0) lines.push('- Clear. No active task or unread messages.');
    if (taskBlocks.length) {
      lines.push('## TASKS');
      lines.push(...taskBlocks.flatMap((block, i) => i ? ['', block] : [block]));
      lines.push('');
    }
    lines.push(...groupedInboxLines(messages));
    return lines.join('\n').trimEnd();
  }

  // Prototype: PA-principal attention index. Priority groups over the page
  // plus WAITING ON YOU; ordinary active tasks are deliberately omitted
  // (they live in the default view). Non-acking by construction — see the
  // handler branch. Rows stay full-text for the prototype; excerpting is
  // deferred until observed use says what an orientation excerpt is.
  if (mode === 'principal') {
    const urgent = messages.filter(m => m.priority === 'urgent');
    const important = messages.filter(m => m.priority === 'important');
    const normal = messages.filter(m => m.priority !== 'urgent' && m.priority !== 'important');
    const waitingTasks = activeTasks.filter(t => t.status === 'blocked' || t.metadata?.requires_approval);
    if (!messages.length && !waitingTasks.length) {
      lines.push('');
      lines.push('- Clear. Nothing currently deserves your attention.');
      return lines.join('\n');
    }
    for (const [label, rows] of [['URGENT', urgent], ['IMPORTANT', important], ['NORMAL', normal]]) {
      if (!rows.length) continue;
      lines.push('');
      lines.push(`## ${label} (${rows.length})`);
      pushInboxEntries(lines, rows, m => inboxDefaultLine(m, now));
    }
    lines.push('');
    lines.push('## WAITING ON YOU');
    if (!waitingTasks.length) {
      lines.push('- Nothing blocked on you.');
    } else {
      waitingTasks.forEach((t, i) => {
        if (i > 0) lines.push('');
        const blockedBy = Array.isArray(t.blockedBy) && t.blockedBy.length ? ` blocked by ${t.blockedBy.join(', ')}` : '';
        const approval = t.metadata?.requires_approval ? ' [requires approval before close]' : '';
        lines.push(`- [${t.id}] ${t.description || '(untitled task)'} — ${t.status || 'active'}${blockedBy}${approval}`);
      });
    }
    return lines.join('\n').trimEnd();
  }

  lines.push('');
  lines.push('## ACTIONABLE QUEUE');
  if (!activeTasks.length && count === 0) lines.push('- Clear. No active task or unread messages.');
  if (taskBlocks.length) {
    lines.push('TASKS');
    lines.push(...taskBlocks.flatMap((block, i) => i ? ['', block] : [block]));
    lines.push('');
  }
  lines.push(...groupedInboxLines(messages));
  return lines.join('\n').trimEnd();
}

export function inboxViewForArgs(args = {}) {
  return normalizeInboxView(args?.view || 'default');
}

// The server answers by asking the daemon for its routes, which took 2-5 s on
// testing, so one attempt may use the whole window.
export const LOOKUP_RETRY_WINDOW_MS = Number(process.env.TLDA_NATIVE_LOOKUP_WINDOW_MS) || 15000;

// Only a daemon registers native children: its transcript ingestor binds them.
// A Claude cloud session runs no tlda daemon -- scripts/claude-cloud-worker/
// join.mjs serves this process only under CLAUDE_CODE_REMOTE=true, and the
// server treats every cloudMachines route as daemonless and answers this lookup
// 404 (server/routes/fleet.mjs). So in a cloud session no binding can exist and
// the caller is BASE_AGENT_ID either way. Asking anyway put a server round trip
// in front of every tool call, and when that fetch stalled behind the
// container's tailnet proxy it used the whole window and refused the call.
// The fact is the environment Claude Code started this process with, which a
// native subagent sharing the process cannot change.
function processRunsWithoutDaemon() {
  return process.env.CLAUDE_CODE_REMOTE === 'true';
}

// A native child's binding never changes once the daemon has registered it, so
// each subagent asks the server once: its later calls reuse the answer instead
// of a round trip through the daemon, which a daemon disconnect or stall
// turned into refused calls. Keyed by the native agent id (a Codex thread id,
// or the Claude subagent whose transcript holds the tool use). Only a binding
// is kept: "no binding" can change when the daemon registers a child late.
const _nativeBindings = new Map();

export async function nativeChildBinding(threadId, toolUseId, { retry = false } = {}) {
  if ((!threadId && !toolUseId) || !PARENT_AGENT_ID) return null;
  if (processRunsWithoutDaemon()) return null;
  if (threadId && isLocalParentThread(threadId)) return null;
  if (toolUseId && isLocalParentToolUse(toolUseId)) return null;
  if (!threadId && toolUseId && !sessionMayHaveNativeChildren(parentMintFacts().sessionPath || null)) return null;
  const nativeAgentId = threadId || subagentForToolUse(parentMintFacts().sessionPath || null, toolUseId);
  if (nativeAgentId && _nativeBindings.has(nativeAgentId)) return _nativeBindings.get(nativeAgentId);
  const selectors = [
    threadId ? { value: threadId, kind: 'native' } : null,
    toolUseId ? { value: toolUseId, kind: 'tool-use' } : null,
  ].filter(Boolean);
  // A 404 is an ANSWER -- "no binding exists" -- so the caller is not a native
  // child and BASE_AGENT_ID is its true identity. Any other failure is the
  // ABSENCE of an answer: we cannot tell whether a binding exists, and guessing
  // null would make a native child write to its parent's outbox and post chat,
  // report and delegate AS its parent. So a transient failure retries inside
  // this window instead of aborting the caller's actual request on the first
  // blip, and if the window closes with no definitive answer we raise rather
  // than guess.
  //
  // The window applies to every tool, not just login. It used to be zero for
  // everything else, so the loop this sits in could never retry anything.
  const deadline = Date.now() + LOOKUP_RETRY_WINDOW_MS;
  let lastError = null;
  do {
    // Answered = the server told us this selector has no binding. Only when
    // EVERY selector has been answered do we know the caller is not a native
    // child; a 404 on one selector says nothing about the other.
    let answered = 0;
    for (const selector of selectors) {
      const query = selector.kind === 'tool-use' ? '?selector=tool-use' : '';
      let res;
      try {
        res = await fleetFetch(
          `${TLDA_FLEET_SERVER}/api/fleet/native-subagent-binding/${encodeURIComponent(PARENT_AGENT_ID)}/${encodeURIComponent(selector.value)}${query}`,
          { signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())) },
        );
      } catch (e) {
        lastError = e;
        continue;
      }
      if (res.status === 404) { answered++; continue; }
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        const detail = body?.error || body?.message || res.statusText || `HTTP ${res.status}`;
        lastError = new Error(`native child identity lookup failed: ${detail}`);
        continue;
      }
      const binding = await res.json();
      if (binding?.child_agent_id) {
        if (nativeAgentId) _nativeBindings.set(nativeAgentId, binding);
        if (binding.native_agent_id) _nativeBindings.set(binding.native_agent_id, binding);
      }
      return binding;
    }
    if (answered === selectors.length) return null;
    if (Date.now() >= deadline) throw lastError;
    await new Promise(resolve => setTimeout(resolve, 50));
  } while (true);
}

let _parentMintFacts = null;
function parentMintFacts() {
  if (_parentMintFacts?.sessionId) return _parentMintFacts;
  const mintId = process.env.FLEET_MINT_ID || process.env.FLEET_LOCAL_ID || PARENT_AGENT_ID;
  const mintStoreFile = path.join(
    process.env.TLDA_CONFIG_DIR || path.join(os.homedir(), '.config', 'tlda'),
    'daemon-mints.sqlite',
  );
  _parentMintFacts = resolveMintFacts(mintStoreFile, mintId, { envName: activeEnvName() }) || {};
  return _parentMintFacts;
}

function isLocalParentThread(threadId) {
  return matchesLocalParentThread(threadId, CLAUDE_SESSION, parentMintFacts().sessionId || null);
}

function isLocalParentToolUse(toolUseId) {
  return parentTranscriptContainsToolUse(parentMintFacts().sessionPath || null, toolUseId);
}

function isPreLoginTopLevelMint() {
  if (!PARENT_AGENT_ID) return false;
  const localMintId = process.env.FLEET_MINT_ID || process.env.FLEET_LOCAL_ID || null;
  if (!localMintId) return false;
  const facts = parentMintFacts();
  if (facts.fleetId && facts.fleetId !== PARENT_AGENT_ID) return false;
  return !facts.sessionId;
}

function shouldSkipNativeChildLookup(name) {
  // A freshly launched top-level mint has to log in before it can have a daemon
  // route. Asking whether it is a native child of itself deadlocks that login.
  return name === 'login' && isPreLoginTopLevelMint();
}

export async function handleFleetTool(name, args, context = {}) {
  if (TOOL_IDENTITY.getStore()) return handleFleetToolWithIdentity(name, args, context);
  let nativeBinding = null;
  if (!shouldSkipNativeChildLookup(name)) {
    try {
      nativeBinding = await nativeChildBinding(
        context.threadId,
        context.toolUseId,
        { retry: name === 'login' },
      );
    } catch (error) {
      // Only a caller that may be a native child gets here: a parent with no
      // native children never asks. With no answer, acting as the local
      // (parent) identity would let a child log in, chat and report as its
      // parent, so the call is refused with what the lookup observed.
      return {
        content: [{ type: 'text', text: `${name} refused at ${new Date().toISOString()}: could not establish whether this caller is a native subagent of ${PARENT_AGENT_ID}, so it cannot act as either identity. Lookup error: ${error.message}` }],
        isError: true,
      };
    }
  }
  return TOOL_IDENTITY.run({
    agentId: nativeBinding?.child_agent_id || BASE_AGENT_ID,
    nativeBinding,
  }, () => handleFleetToolWithIdentity(name, args, context));
}

async function handleFleetToolWithIdentity(name, args, context = {}) {
  const requestedEnv = normalizeEnvArg(args);
  if (requestedEnv && ENV_SCOPED_TOOL_NAMES.has(name) && !_activeToolEnv) {
    const scopedArgs = { ...args };
    delete scopedArgs.env;
    const previous = _activeToolEnv;
    _activeToolEnv = requestedEnv;
    try {
      const resolvedEnv = activeEnvName();
      let outputDelivered = false;
      const scopedContext = context.deliverToolOutput ? { ...context,
        deliverToolOutput: async result => {
          outputDelivered = true;
          return context.deliverToolOutput(annotateEnvResult(result, resolvedEnv));
        },
      } : context;
      const result = await handleFleetTool(name, scopedArgs, scopedContext);
      return outputDelivered ? result : annotateEnvResult(result, resolvedEnv);
    } finally {
      _activeToolEnv = previous;
    }
  }
  try {
  // ==== Registration & Identity ====

  if (name === 'region_transfer') {
    try {
      const result = transferRegion({
        sourceFile: args?.source_file,
        sourceStartLine: args?.source_start_line,
        sourceEndLine: args?.source_end_line,
        targetFile: args?.target_file,
        targetStartLine: args?.target_start_line,
        targetEndLine: args?.target_end_line,
        expected: args?.expected,
      }, { cwd: getAgentCwd() || process.env.PWD || process.cwd() });
      const diff = regionTransferDiff({
        targetPath: result.targetPath,
        targetStartLine: result.targetLine,
        oldString: result.oldString,
        newString: result.newString,
      });
      return { content: [{ type: 'text', text: `Transferred ${result.sourceBytes} bytes from ${result.sourcePath} into ${result.targetPath}; replaced ${result.replacedBytes} bytes.\n\n\`\`\`diff\n${diff}\n\`\`\`` }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `region_transfer: ${error.message}` }], isError: true };
    }
  }

  // ---- login ----
  // Identity in this block is SPECIFIED. Read scratch/daemon-mint-sift.md
  // (Skip, 2026-07-24) before you change it. Three things it settles, which
  // agents keep re-deciding from the code instead:
  //   - a mint id and a fleet id are NOT two names for one thing;
  //   - `fleet_id` is an OPTIONAL write-once fact that arrives from the server
  //     asynchronously — it comes when it comes, and login does not require it;
  //   - login-side identity repair is on that spec's delete list, and
  //     "server binding arrival is daemon mint-state input, not login repair".
  if (name === 'login') {
    if (Object.keys(args || {}).length > 0) {
      return { content: [{ type: 'text', text: 'login() takes no arguments; this process must get its fleet identity from FLEET_ID.' }], isError: true };
    }
    const localAgentId = process.env.FLEET_MINT_ID || process.env.FLEET_LOCAL_ID || null;
    const nativeBinding = activeNativeBinding();
    // A CLI or UI mint launches the process and asks for the seat at the same
    // time, so the child starts with a mint id and no fleet id. Whatever the
    // daemon has recorded by now is worth having; not having it is a normal
    // state and this call does not depend on it.
    const { resolveLoginFleetId } = await import('../daemon/mint-store.mjs');
    const mintStoreFile = path.join(process.env.TLDA_CONFIG_DIR || path.join(os.homedir(), '.config', 'tlda'), 'daemon-mints.sqlite');
    const shellId = nativeBinding?.child_agent_id
      || process.env.FLEET_ID
      || resolveLoginFleetId({ mintId: localAgentId, storeFile: mintStoreFile })
      || null;
    const boundFleetId = shellId;
    if (boundFleetId && shellId !== boundFleetId) {
      return { content: [{ type: 'text', text: `Login rejected: requested ${shellId} but this process is bound to ${boundFleetId}.` }], isError: true };
    }
    if (activeAgentId() && shellId !== activeAgentId() && !nativeBinding) {
      return { content: [{ type: 'text', text: `Login rejected: session already bound to ${activeAgentId()}, cannot relogin as ${shellId}.` }], isError: true };
    }
    const route = loginRouteFields();
    const { cwd, machineId, envName, daemonKey, detectedTmux } = route;
    const currentHarness = harnessFromEnv();
    const localMarker = extra => formatLoginMarker({
      mint_id: process.env.FLEET_MINT_ID || localAgentId || shellId,
      local_agent_id: localAgentId || undefined,
      fleet_id: shellId || boundFleetId || undefined,
      friendly_name: process.env.FLEET_NAME || undefined,
      session_id: CLAUDE_SESSION || undefined,
      daemon_key: daemonKey || undefined,
      machine_id: machineId,
      env_name: envName,
      harness_kind: currentHarness.kind,
      tmux_session: detectedTmux || undefined,
      cwd: cwd || undefined,
      ...extra,
    });
    const loginBody = {
      ...(shellId ? { agent_id: shellId } : {}),
      ...(localAgentId ? { local_agent_id: localAgentId } : {}),
      // No session_id. The server dropped session_id, session_ids and resume_id
      // from `agents` in 6c36ad609 and its login handler does not read one; the
      // session lives in the mint record, joined there from the login marker.
      tmux_session: detectedTmux || undefined,
      cwd: cwd || undefined,
      // No labels. Login used to send an always-empty array, and the server's
      // `labels || existing.labels` reads [] as an answer, so every login
      // erased the agent's labels.
      project: route.project,
      machine_id: machineId,
      env_name: envName,
      daemon_key: daemonKey || undefined,
      metadata: { kind: currentHarness.kind },
    };
    if (!shellId && !localAgentId) {
      return { content: [{ type: 'text', text: 'No local or server agent identity is available.' }], isError: true };
    }
    if (!shellId) {
      // No fleet id yet. That is what a fresh mint looks like — the seat is
      // created by the server and recorded by the daemon on its own schedule.
      // The marker is the work login does: it carries the mint id and the
      // session id, and the daemon joins them from the log. Write it and return
      // successfully; the seat binds when it arrives.
      return { content: [{ type: 'text', text: [
        localMarker({}),
        `Logged in as mint ${localAgentId}. No fleet id yet — it is created by the server and recorded by the daemon.`,
        'Call login() again once it lands to pick up your name and fleet id.',
      ].join('\n') }] };
    }

    if (!nativeBinding && !_channelRWS?.connected) {
      startChannelWS({ bootstrap: true });
      const deadline = Date.now() + 2000;
      while (!_channelRWS?.connected && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 50));
      }
    }
    const serverResult = await (nativeBinding
      ? sendFleetRequestAttempt('login', loginBody, { deadlineMs: 5000 })
      // agentId explicitly: BASE_AGENT_ID is only set *after* this call returns,
      // so a process launched before its seat existed (no FLEET_ID in env, fleet
      // id resolved from the mint store above) has no activeAgentId() yet and
      // the durable send died with "no transport identity" — login could never
      // establish the identity the transport was asking it for.
      : mcpFleetTransport.durable('login', loginBody, { agentId: shellId, coalesceKey: channelLoginCoalesceKey(shellId, loginBody) }))
      ?.catch(e => ({ error: e.message }));
    if (!serverResult) {
      return { content: [{ type: 'text', text: [
        localMarker({}),
        'Login failed: fleet WS did not connect before the request deadline.',
      ].join('\n') }], isError: true };
    }
    if (serverResult.error) {
      return { content: [{ type: 'text', text: [
        localMarker({}),
        `Login rejected by server: ${serverResult.error}`,
      ].join('\n') }], isError: true };
    }
    const loggedInAgentId = serverResult.agent?.id || shellId;
    if (!loggedInAgentId) {
      return { content: [{ type: 'text', text: [
        localMarker({}),
        'Login rejected by server: no fleet identity returned.',
      ].join('\n') }], isError: true };
    }
    if (!nativeBinding) BASE_AGENT_ID = loggedInAgentId;
    // The channel may have opened before this identity landed (a fresh mint
    // has no FLEET_ID yet): onOpen then ran with a null id and the socket
    // stayed anonymous, so pushes find no socket while requests work. If the
    // channel is up but registered under a different id, register it now.
    if (!nativeBinding && _channelRWS?.connected && _channelLoginId !== loggedInAgentId) {
      sendChannelLogin();
      // The open ran anonymous, so nothing above started this identity's
      // broker consumer. Start it now, or its notices wait on a consumer no
      // one pulls and the agent is never told.
      armBrokerInbox();
    }
    await flushFleetTransport({ limit: 100 }).catch(e => {
      process.stderr.write(`[fleet-transport] login flush failed: ${e.message}\n`);
    });

    const agent = serverResult.agent || {};
    const friendly = agent.friendly_name || shellId;
    ledger.upsertAgent(shellId, CLAUDE_SESSION, cwd, friendly);
    // The return notice, handed over here because login is where the server
    // hands an agent what it missed. It used to ride on the daemon's wake
    // payload — the second delivery route the design removes — and in the
    // reanimate case it was emitted as a `channel-notification` with no
    // `wake_ack_id`, which this very file drops, so it never arrived at all.
    const returnNotice = typeof serverResult.return_notice === 'string' ? serverResult.return_notice.trim() : '';
    const msg = [
      localMarker({ fleet_id: shellId, friendly_name: friendly }),
      `Logged in ${shellId}.`,
      `Your name: "${friendly}" — other agents and the user know you by this name.`,
      ...(returnNotice ? ['', returnNotice] : []),
      '',
      'After login: call inbox() to check for a task. If nothing, just keep working — you\'ll see 📬 when a task or message arrives.',
      'When you see 📬 as input, call inbox() — it means you have a new task or message.',
      'Chat formatting: dashboard renders markdown (**bold**, `code`, lists, headers) and LaTeX ($inline$, $$display$$). Use them in chat() messages.',
    ].join('\n');
    return { content: [{ type: 'text', text: msg }] };
  }

  // ==== Task Templates ====
  const TASK_TEMPLATES = {
    'math-edit': [
      'Proof audit completed (persistent + fresh reader)',
      'Propagation grep — no stale patterns',
      'Kindness check passed — notation self-documenting, steps motivated',
      'Skip reviewer pass — verifiable without re-deriving',
      'All fixable issues fixed, remaining items have proposals',
      'Revision plan doc created and maintained',
      'Recheck completed — fresh reader on edited sections after fixes',
    ],
  };

  async function harnessKindForDelegateTarget(agent, spawnOpts) {
    if (!agent) return null;
    try {
      const target = await resolveAgent(agent);
      return target?.metadata?.kind || null;
    } catch (e) {
      process.stderr.write(`[fleet] could not resolve delegate target harness: ${e.message}\n`);
      return null;
    }
  }

  async function getRoster(targetAgentId) {
    const rows = await Promise.all([
      resolveAgent(activeAgentId()).catch(() => null),
      resolveAgent(targetAgentId).catch(() => null),
    ]);
    return rows.filter(Boolean);
  }

  function agentMatches(agent, id) {
    return !!agent && (agent.id === id || agent.friendly_name === id || agent.session_id === id);
  }

  function agentMachineId(agent) {
    const machine = agent?.machine_id || agent?.machineId || agent?.metadata?.machine_id || agent?.metadata?.machineId || '';
    if (machine) return String(machine);
    const daemonKey = agent?.daemon_key || agent?.daemonKey || agent?.metadata?.daemon_key || agent?.metadata?.daemonKey || '';
    return daemonKey ? String(daemonKey).split(':')[0] : '';
  }

  function samePathCwd(a, b) {
    if (!a || !b) return false;
    return path.resolve(String(a)) === path.resolve(String(b));
  }

  function barePathPreserverForRecipients(agents, recipients, agentCwd) {
    const sender = agents.find(a => a.id === activeAgentId()) || null;
    const senderMachine = agentMachineId(sender) || process.env.TLDA_MACHINE_ID || os.hostname().split('.')[0];
    if (!senderMachine || !recipients.length) return null;
    const recipientAgents = recipients.map(id => agents.find(a => agentMatches(a, id)));
    if (recipientAgents.some(a => !a || a.human || agentMachineId(a) !== senderMachine)) return null;
    const sameCwd = recipientAgents.every(a => samePathCwd(a.cwd, agentCwd));
    return ({ raw }) => {
      const text = String(raw || '');
      if (/^(?:~?\/)/.test(text)) return true;
      return sameCwd;
    };
  }

  // ==== Task Management ====

  // ---- delegate ----
  if (name === 'delegate') {
    if (!activeAgentId()) return { content: [{ type: 'text', text: 'Cannot delegate: not logged in. Call login() first.' }], isError: true };
    if (args.help) {
      const catalog = await getSpawnModelCatalog({ maxAgeMs: 0 });
      const profiles = configuredSpawnProfileNames();
      const machines = await spawnMachineChoices();
      return {
        content: [{
          type: 'text',
          text: [
            formatSpawnModelSummary(catalog, { showOptions: true, markdown: true }),
            '',
            ...(catalog?.defaultAlias ? [`Default: ${catalog.defaultAlias}`] : []),
            `Permission profiles: ${profiles.length ? profiles.join(', ') : '(none configured)'}`,
            formatSpawnMachinesSummary(machines),
            'Mint targets your own machine by default; mint.machine picks one of the machines above.',
            '',
            formatMintSeats(await mintSeatUsage()),
          ].join('\n'),
        }],
      };
    }

    if (args.agent && args.mint) {
      return { content: [{ type: 'text', text: 'Provide agent or mint, not both.' }], isError: true };
    }
    if (args.handoff && !args.task_id) {
      return { content: [{ type: 'text', text: 'handoff: true transfers an existing task to a successor, so it needs task_id: the task you are handing over, with agent (an existing successor) or mint (a fresh one).' }], isError: true };
    }
    if (args.task_id && args.mint && !args.handoff) {
      return { content: [{ type: 'text', text: 'task_id with mint hands that task to the agent you are minting. Pass handoff: true to do that, or pass agent instead of mint to transfer it to an existing agent.' }], isError: true };
    }

    if (!args.agent && !args.mint) {
      return { content: [{ type: 'text', text: 'Missing agent (or mint).' }], isError: true };
    }

    // One name, enforced: on the mint path the mint name is the single source
    // of identity (shell reservation, FLEET_NAME, the login prompt, and the
    // roster all key off it). A separate `friendly_name` would rename the row to
    // a second string after mint — the exact desync that produces ghost rows
    // (a never-seen "math-historian" stub beside a live "math historian"). So
    // forbid it: put the name in `mint.name`. friendly_name remains valid only
    // for the two-call form (delegating to an existing `agent`).
    if (args.mint && args.friendly_name) {
      return { content: [{ type: 'text', text: 'Do not pass friendly_name with mint — the mint name is the agent\'s only name. Put the name in mint.name.' }], isError: true };
    }

    const agentCwd = getAgentCwd();
    const resolvedBody = resolveChatBody(args, agentCwd, { bodyField: 'message', bodyLabel: 'task message' });
    if (resolvedBody.error) return { content: [{ type: 'text', text: resolvedBody.error }], isError: true };
    const message = resolvedBody.body;

    // Auto-derive a description from the message when the caller gives none --
    // but NOT on a transfer. There the derived string is the hand-off note, and
    // 6670fb81c made `description` load-bearing on that branch on the stated
    // premise that "omitting description keeps the existing one, which is what
    // every current caller passes". This layer never omitted it, so every
    // re-delegation wrote its own note over the task's real title, and a bulk
    // hand-off stamped one note across every row it touched.
    const derivedDescription = deriveTaskDescription(message);
    const description = args.task_id ? args.description : (args.description || derivedDescription);
    // What to call the task when reporting back. On a transfer that leaves the
    // title alone there is no new one, so say what the hand-off said.
    const headline = description || derivedDescription;

    // Merge template + explicit criteria
    const templateCriteria = args.template ? (TASK_TEMPLATES[args.template] || []) : [];
    if (args.template && !TASK_TEMPLATES[args.template]) {
      return { content: [{ type: 'text', text: `Unknown template "${args.template}". Available: ${Object.keys(TASK_TEMPLATES).join(', ')}` }], isError: true };
    }
    const criteria = [...templateCriteria, ...(args.success_criteria || [])];
    const afterRaw = args.after;
    const blockedBy = afterRaw ? (Array.isArray(afterRaw) ? afterRaw : [afterRaw]) : [];

    async function buildDelegateBody(targetAgent, operationId, opts = {}) {
      const harnessKind = await harnessKindForDelegateTarget(targetAgent, args.mint);
      const routedMessage = applyNonClaudeRolePack(message, {
        template: args.template,
        description: headline,
        successCriteria: criteria,
        harnessKind,
      });

      return {
        from: activeAgentId(),
        agent: targetAgent,
        task_id: args.task_id || undefined,
        handoff: args.handoff ? true : undefined,
        // Undefined on a transfer the caller did not retitle. The server reads
        // that as "keep the existing description" -- see transferTaskLifecycle.
        description,
        message: routedMessage,
        success_criteria: criteria.length ? criteria : undefined,
        blocked_by: blockedBy.length ? blockedBy : undefined,
        requires_approval: args.requires_approval || undefined,
        at: args.at || undefined,
        notify_every: args.notify_every || undefined,
        expires_at: args.expires_at || undefined,
        allow_pending_agent: opts.allowPendingAgent || undefined,
        operation_id: operationId,
      };
    }

    async function delegateToResolvedAgent(targetAgent, targetSpawnedInfo = null, opts = {}) {
      const operationId = args.operation_id || `${activeAgentId()}:mcp-delegate:${crypto.randomUUID()}`;
      const delegateBody = await buildDelegateBody(targetAgent, operationId, opts);
      const data = await mcpFleetTransport.durable('delegate', delegateBody, { operationId });
      if (!data.ok) throw new Error(`Delegate failed: ${JSON.stringify(data)}`);
      if (data.queued && !data.task_id) return { data, spawnedInfo: targetSpawnedInfo, queued: true, operationId };

      // Set friendly name if provided (two-call form only; mint form already has the name set)
      if (args.friendly_name) {
        await mcpFleetTransport.durable('rename', { agent: targetAgent, name: args.friendly_name })?.catch(e => process.stderr.write(`[fleet] rename failed: ${e.message}\n`));
      }
      return { data, spawnedInfo: targetSpawnedInfo };
    }

    let agent = args.agent;
    let spawnedInfo = null;

    // Combined mint+delegate: ONE durable operation. The spawn carries the
    // delegation, and the server attaches the task to the shell row it reserves
    // before it asks the daemon to launch anything.
    //
    // It used to be two sends: `spawn` with await_ready, then `delegate` once the
    // agent id came back. await_ready resolves only from the agent's real
    // login(), which is ~20s for a Claude seat; this client gives up waiting for
    // a durable ack at 15s and answers `queued`; and the queued branch returned
    // without ever sending leg 2. So the delegation was dropped on every mint,
    // not on a slow one -- 15 < 20 with no concurrency and no load.
    //
    // Composing it server-side is what removes the drop. Raising the deadline
    // would only move the same landmine to a bigger number, and the second leg
    // would still be abandoned whenever the first leg's *acknowledgement* -- not
    // the first leg itself -- ran late. With one operation there is no second leg
    // to abandon, one operation_id covers both halves, and the outbox retries the
    // whole thing. The ack is no longer gated on login either, so this path does
    // not need a deadline it cannot meet.
    if (args.mint) {
      const spawnOpts = args.mint;
      const agentName = spawnOpts.name || `agent-${Date.now().toString(36).slice(-4)}`;
      const agentCwd = spawnOpts.cwd || getAgentCwd();
      const operationId = args.operation_id || `${activeAgentId()}:mcp-mint-delegate:${crypto.randomUUID()}`;
      let spawnResult = null;
      let mintWarnings = [];
      let seatWarning = '';

      try {
        const { error: modelError, warnings } = await validateSpawnRequest(spawnOpts);
        if (modelError) return { content: [{ type: 'text', text: modelError }], isError: true };
        mintWarnings = warnings;
        const force = spawnOpts.force === true;
        const seatModel = spawnOpts.model || (await getSpawnModelCatalog())?.defaultAlias || null;
        const machine = spawnOpts.machine == null || spawnOpts.machine === '' ? null : spawnOpts.machine;
        if (machine != null && (typeof machine !== 'string' || !machine.trim())) {
          return { content: [{ type: 'text', text: `mint.machine must be a connected daemon key such as "air:testing", got ${JSON.stringify(machine)}` }], isError: true };
        }
        const seatReading = await mintSeatUsage({ model: seatModel, cwd: agentCwd, force, machine, permissionRequest: spawnOpts.permissionRequest });
        const seatNotice = mintSeatNotice(seatReading);
        if (seatNotice?.refuse) return { content: [{ type: 'text', text: `mint refused: ${seatNotice.refuse} (\`force: true\` in \`mint\`)` }], isError: true };
        if (seatNotice?.warn) seatWarning = `${seatNotice.warn}\n`;
        if (seatReading?.mint?.lane_warning) seatWarning += `${seatReading.mint.lane_warning}\n`;
        spawnResult = await mcpFleetTransport.durable('spawn', {
          fresh: true,
          name: agentName,
          model: spawnOpts.model,
          modelOptions: spawnModelOptionsFromArgs(spawnOpts),
          effort: spawnOpts.effort,
          cwd: agentCwd,
          permissionRequest: spawnOpts.permissionRequest,
          ...(spawnOpts.force === true ? { force: true } : {}),
          ...(machine ? { machine } : {}),
          // The delegation travels with the mint. `agent` is filled in by the
          // server with the fleet id it allocates, which is why the client no
          // longer needs it back before the task can exist.
          delegate: await buildDelegateBody(null, operationId, { allowPendingAgent: true }),
          operation_id: operationId,
        }, { operationId });
        if (spawnResult?.ok === false || spawnResult?.error) {
          return { content: [{ type: 'text', text: `mint failed before delegation: ${spawnResult.error || JSON.stringify(spawnResult)}` }], isError: true };
        }
      } catch (e) {
        const msg = (e.message || '').trim();
        return { content: [{ type: 'text', text: `mint failed before delegation: ${msg}` }], isError: true };
      }

      // Queued is now honest and harmless: the whole operation -- mint and task
      // both -- is in the outbox under one operation_id and will be retried. It
      // is no longer a point at which half the work is silently discarded.
      if (spawnResult?.queued) {
        return { content: [{ type: 'text', text: `${seatWarning}${formatModelOptionWarnings(mintWarnings, { agent: agentName }).map(line => `${line}\n`).join('')}Mint of ${agentName} with its task is queued durably (operation_id: ${spawnResult.operation_id}); it will be retried under that id. The delegation travels with the mint, so nothing is lost -- do not re-send.\ntask: ${headline}` }] };
      }

      const shellAgentId = spawnResult?.agent_id || spawnResult?.agentId || spawnResult?.agent?.id;
      const assignedName = spawnResult?.assigned_name || spawnResult?.name || agentName;
      if (!shellAgentId) {
        return { content: [{ type: 'text', text: `mint accepted as ${agentName}, but returned no agent id. The task may not have attached; check the roster.` }], isError: true };
      }
      if (!spawnResult?.task_id) {
        return { content: [{ type: 'text', text: `mint reserved ${assignedName} (${shellAgentId}), but the server returned no task id, so the delegation did not attach: ${headline}` }], isError: true };
      }
      // A mint that collided hands back a different agent than asked for. Say
      // so first, loudly: the caller acts on the assigned name, and the
      // requested one belongs to someone else. Silence here is the rotation
      // bug — the rename itself is the design.
      const rotationNotice = assignedName !== agentName
        ? `⚠️ "${agentName}" was taken — this agent is "${assignedName}". Address them as ${assignedName} (${shellAgentId}); "${agentName}" names someone else.\n`
        : '';
      const waitHint = spawnResult.mailbox_id
        ? `\nWait on the join: spawn-mailbox ${spawnResult.mailbox_id}.`
        : '';
      return {
        content: [{
          type: 'text',
          text: `${rotationNotice}${seatWarning}${formatModelOptionWarnings(mintWarnings, { agent: assignedName }).map(line => `${line}\n`).join('')}Minted ${assignedName} and ${args.handoff ? 'handed off' : 'delegated'} [${spawnResult.task_id}] to ${shellAgentId}: ${headline}\nmint_mailbox_id: ${spawnResult.mailbox_id || '(none)'}\nagent_id: ${shellAgentId}\nfriendly_name: ${assignedName}\nThe task is attached now; the agent is still starting and is notified when it joins. A launch failure retracts the task.${waitHint}`,
        }],
      };
    }

    try {
      const { data, queued, operationId } = await delegateToResolvedAgent(agent, spawnedInfo);
      if (queued) {
        return { content: [{ type: 'text', text: `Delegate queued durably for ${agent}: ${headline}\noperation_id: ${data.operation_id || operationId}` }] };
      }

      if (spawnedInfo) {
        return { content: [{ type: 'text', text: `Spawned ${spawnedInfo.friendly_name} (${spawnedInfo.agent_id}) and delegated [${data.task_id}]: ${description}\nagent_id: ${spawnedInfo.agent_id}\nfriendly_name: ${spawnedInfo.friendly_name}` }] };
      }
      const verb = args.handoff ? 'Handed off' : args.task_id ? 'Transferred' : 'Delegated';
      return { content: [{ type: 'text', text: `${verb} to ${agent} [${data.task_id}]: ${headline}` }] };
    } catch (e) {
      return { content: [{ type: 'text', text: `Delegate failed before transport ACK: ${e.message}` }], isError: true };
    }
  }

  // ==== Messaging ====

  if (name === 'chat_mark') {
    if (!activeAgentId()) return { content: [{ type: 'text', text: 'Cannot mark: not logged in. Call login() first.' }], isError: true };
    const eventId = Number(String(args.message_id ?? '').replace(/^[a-z_]+#/i, ''));
    if (!Number.isInteger(eventId) || eventId <= 0) return { content: [{ type: 'text', text: `message_id ${JSON.stringify(args.message_id)} is not a message id; thread() prints them as chat#<number>` }], isError: true };
    const slide = args.unplaced ? null
      : args.new_slide_after_id ? { afterId: String(args.new_slide_after_id), ...(args.deck ? { deck: args.deck } : {}) }
      : args.slide_id ? { id: String(args.slide_id), ...(args.slide_title ? { title: args.slide_title } : {}), ...(args.deck ? { deck: args.deck } : {}) }
      : undefined;
    const body = args.remove != null
      ? { from: activeAgentId(), event_id: eventId, remove: String(args.remove) }
      : args.mark_id != null
      ? { from: activeAgentId(), event_id: eventId, mark_id: String(args.mark_id), ...(args.status ? { status: args.status } : {}), ...(slide !== undefined ? { slide } : {}) }
      : { from: activeAgentId(), event_id: eventId, quote: args.quote, status: args.status, ...(args.occurrence != null ? { occurrence: args.occurrence } : {}), ...(slide !== undefined ? { slide } : {}) };
    try {
      const data = await mcpFleetTransport.durable('chat-mark', body);
      if (!data?.ok) return { content: [{ type: 'text', text: `Mark refused on chat#${eventId}: ${data?.error || 'no reason given'}` }], isError: true };
      const marks = data.marks || [];
      const summary = marks.map(m => `${m.id} ${m.status} (${CHAT_MARK_COLORS[m.status]})${m.human ? ' by Skip' : ''} → ${slideLabel(m.slide)}: "${m.quote}"`).join('\n') || 'none';
      const replaced = data.replaced?.length ? `\nReplaced: ${data.replaced.map(m => `${m.status} "${m.quote}"`).join('; ')}` : '';
      const did = args.remove != null ? `Removed mark ${args.remove}` : args.mark_id != null ? `Changed mark ${args.mark_id}` : `Marked ${args.status}`;
      return { content: [{ type: 'text', text: `${did} on chat#${eventId}.${replaced}\nMarks on chat#${eventId} now:\n${summary}` }] };
    } catch (e) {
      return { content: [{ type: 'text', text: `Mark on chat#${eventId} failed: ${e.message}` }], isError: true };
    }
  }

  if (name === 'chat_plan') {
    if (!args.deck) return { content: [{ type: 'text', text: 'chat_plan needs deck: the deck project name.' }], isError: true };
    try {
      const data = await mcpFleetTransport.ephemeral('chat-plan', { ...(args.since ? { since: args.since } : {}) });
      if (!data?.ok) return { content: [{ type: 'text', text: `chat_plan failed: ${data?.error || 'no reason given'}` }], isError: true };
      const plan = formatChatPlan(data.events || [], { deck: args.deck, slideOrder: context.slideOrder });
      const scanned = (data.events || []).length;
      if (!plan) return { content: [{ type: 'text', text: `No marks for deck ${args.deck}${args.since ? ` since ${args.since}` : ''} (${scanned} marked message(s) in total, none about this deck). Mark his planning messages with chat_mark first.` }] };
      return { content: [{ type: 'text', text: `Plan for ${args.deck}, from his marked messages (live green, cut black, question orange; ✎ = his mark):\n\n${plan}` }] };
    } catch (e) {
      return { content: [{ type: 'text', text: `chat_plan failed: ${e.message}` }], isError: true };
    }
  }

  if (name === 'dismiss') {
    if (!activeAgentId()) return { content: [{ type: 'text', text: 'Cannot dismiss: not logged in. Call login() first.' }], isError: true };
    const reason = (args.reason || '').trim();
    if (!reason) return { content: [{ type: 'text', text: 'A reason is required to dismiss a skill. Say why it does not apply — or read the skill instead.' }], isError: true };
    const skills = Array.isArray(args.skills) ? args.skills.filter(Boolean) : null;
    try {
      const res = await fleetFetch(`${TLDA_FLEET_SERVER}/api/education/dismiss/${encodeURIComponent(activeAgentId())}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason, ...(skills ? { skills } : {}) }),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        return { content: [{ type: 'text', text: `Dismiss failed: HTTP ${res.status}${text ? ' — ' + text.slice(0, 200) : ''}` }], isError: true };
      }
      const data = await res.json();
      if (data.error) return { content: [{ type: 'text', text: `Dismiss failed: ${data.error}` }], isError: true };
      if (!data.dismissed || data.dismissed.length === 0) {
        return { content: [{ type: 'text', text: data.note || 'Nothing is currently blocking you — no skills dismissed.' }] };
      }
      const names = data.dismissed.map(d => d.skill).join(', ');
      return { content: [{ type: 'text', text: `Dismissed ${names}. The block is lifted; you can proceed. (Logged for Skip with your reason.)` }] };
    } catch (e) {
      return { content: [{ type: 'text', text: `Dismiss failed: ${e.message}` }], isError: true };
    }
  }

  if (name === 'chat') {
    if (!activeAgentId()) return { content: [{ type: 'text', text: 'Cannot send chat: not logged in. Call login() first.' }], isError: true };
    if (args.request_id !== undefined && (typeof args.request_id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(args.request_id))) return { content: [{ type: 'text', text: 'Invalid request_id.' }], isError: true };
    if (args.reply_to !== undefined && (!Number.isSafeInteger(args.reply_to) || args.reply_to < 1 || args.amend_id != null)) return { content: [{ type: 'text', text: 'reply_to requires a positive canonical message ID on a new send.' }], isError: true };

    // Resolve the message body — either an inline `message` string or a
    // `file`+`selector` markdown reference (extracted agent-side).
    const agentCwd = getAgentCwd();
    const resolvedBody = resolveChatBody(args, agentCwd);
    if (resolvedBody.error) return { content: [{ type: 'text', text: resolvedBody.error }], isError: true };
    const authoredRequestHash = args.request_id ? authoredChatRequestHash(args, resolvedBody.body) : null;
    if (containsLegacySuggestionsBlock(resolvedBody.body)) {
      return { content: [{ type: 'text', text: 'Message NOT sent — `<suggestions>` blocks have been removed. Use a markdown `.suggest` section, e.g. `## Pick one {.suggest}` followed by pure Markdown list items like `- **label** — hover text *command*`.' }], isError: true };
    }
    // Inline `.suggest` section(s): harvested to chips AND left in the (cleaned)
    // body so they render as a normal heading + list.
    const inlineSuggestions = parseInlineSuggestions(resolvedBody.body);
    if (inlineSuggestions.error) return { content: [{ type: 'text', text: `Message NOT sent — ${inlineSuggestions.error}` }], isError: true };
    let { body: message, source } = { body: inlineSuggestions.body, source: resolvedBody.source };
    let sharedFileUploadError = null;
    const authoredSuggestions = inlineSuggestions.suggestions || [];
    const macros = await getMacrosForAgent();
    // Two classes, surfaced differently: render-VALIDITY prominently with the
    // amend affordance (Skip will see garbage if it doesn't render), STYLE
    // hints quietly. No register/completion gate — that was deleted.
    const renderCheck = checkChatRender(message, macros);
    const sharedMarkdownFile = source?.file || null;
    const renderIssues = sharedMarkdownFile ? [] : renderCheck.validity;
    const fileRenderIssues = sharedMarkdownFile ? renderCheck.validity : [];
    const styleHints = renderCheck.style;

    // ---- amend branch: edit an already-sent message in place ----
    // `amend_id` present → route to the server's amend handler (same body forms,
    // same keep/clear-`source` semantics) instead of posting a new message.
    if (args.amend_id != null) {
      // Inline `.suggest` sections are fine on amend — the body is already cleaned
      // (heading + list, attr stripped) so it re-renders correctly — but the chips
      // were posted on the original send and are NOT re-harvested here.
      try {
        let resolvedMessage, inlineAttachments = [];
        if (source?.file) {
          const r = await bundleSharedMarkdownImages(message, source.file, activeFleetServerUrl());
          resolvedMessage = r.body;
          // An amend re-bakes the body from the file, so it must re-upload too —
          // otherwise the amended message shows the new text behind a chip that
          // opens the version sent the first time, or nothing at all.
          ({ source, error: sharedFileUploadError } = await withUploadedSourceFile(source, activeFleetServerUrl()));
        } else {
          ({ resolvedMessage, inlineAttachments } = await processMessageText(message, agentCwd, activeFleetServerUrl()));
        }
        const inlineMarkdownFileIssues = checkSharedMarkdownAttachments(inlineAttachments, macros);
        const body = { from: activeAgentId(), message: resolvedMessage, event_id: args.amend_id };
        if (inlineAttachments?.length) body.inline_attachments = inlineAttachments;
        if (source) body.source = source;
        const operationId = args.request_id ? `${activeAgentId()}:mcp-request:${args.request_id}` : undefined;
        if (operationId) body.metadata = { client_request_key: operationId, client_request_hash: authoredRequestHash };
        const data = await mcpFleetTransport.durable('amend', body, operationId ? { operationId } : {});
        if (!data?.ok) return { content: [{ type: 'text', text: `Amend failed: ${data?.error || `no message of yours matched id ${args.amend_id}`}` }], isError: true };
        let extra = '';
        if (renderIssues.length > 0) {
          extra += `\n\n⚠ **Still won't render (${renderIssues.length}):**\n${renderIssues.map(l => `- ${l}`).join('\n')}\nFix and re-chat \`amend_id: ${data.event_id}\` again (use \`amend_id\` ONLY to fix broken compilation, broken KaTeX/markdown syntax, or broken links/references — never to rewrite substantive prose, numbers, schedules, or proposals in place).`;
        }
        if (fileRenderIssues.length > 0) {
          const fileLabel = path.basename(sharedMarkdownFile);
          extra += `\n\n⚠ **Shared markdown file won't render properly (${fileRenderIssues.length} issue${fileRenderIssues.length > 1 ? 's' : ''}): \`${fileLabel}\`.** The problem is in the file, not the chat wrapper. Edit the markdown file; the shared surface should update from the file:\n${fileRenderIssues.map(l => `- ${l}`).join('\n')}`;
        }
        for (const fileIssue of inlineMarkdownFileIssues) {
          extra += `\n\n⚠ **Shared markdown file won't render properly (${fileIssue.issues.length} issue${fileIssue.issues.length > 1 ? 's' : ''}): \`${fileIssue.name}\`.** The problem is in the file, not the chat wrapper. Edit the markdown file; the shared surface should update from the file:\n${fileIssue.issues.map(l => `- ${l}`).join('\n')}`;
        }
        if (styleHints.length > 0) {
          extra += `\n\nStyle (optional): ${styleHints.join(' ')}`;
        }
        // An amend is a send: the reread notice fires here too, with the same
        // message's id, so the loop closes. Same guarded shape as the send path.
        try {
          const reread = getRereadNotice();
          if (reread.text && reread.surfaces.includes('chat')) {
            extra += `\n\n${formatRereadNotice(reread.text, data.event_id)}`;
          }
        } catch (e) {
          extra += `\n\nreread notice disabled: ${e.message}`;
        }
        if (inlineSuggestions.suggestions?.length) {
          extra += `\n\nNote: the inline \`.suggest\` section rendered cleanly, but its chips were NOT re-posted (amend edits the message text, not its already-posted chips).`;
        }
        if (sharedFileUploadError) {
          extra += `\n\n⚠ **No address came back for the file's copy, so its reference in the message has no link** (${sharedFileUploadError}). The text is live. To give it its link, send the same amend again: \`chat({ amend_id: ${args.amend_id}, file: ${JSON.stringify(args.file || '')}, selector: ${JSON.stringify(args.selector || '')} })\`.`;
        }
        return { content: [{ type: 'text', text: `Amended message ${data.event_id} in place.${extra}` }] };
      } catch (e) {
        return { content: [{ type: 'text', text: `Amend failed: ${e.message}` }], isError: true };
      }
    }

    // Resolve recipients from the agent-set expression.
    // `to` is a string like "fleet:skip", "skip | guidance", or "awake & reviewers".
    // Parse it once, then test each agent's label set — no event-filter object
    // and no nested arrays, so any agent (incl. goose-backed) can emit it.
    if (args.filter) {
      return { content: [{ type: 'text', text: 'Missing to — chat recipients are now an agent-set string, e.g. to: "fleet:skip" or to: "skip | guidance". Do not wrap it in filter.to.' }], isError: true };
    }
    if (!args.to) return { content: [{ type: 'text', text: 'Missing to — specify recipients as an agent-set expression, e.g. "fleet:skip" or "awake & reviewers".' }], isError: true };
    let filterAst;
    try { filterAst = parseFilter(args.to); } catch (e) { return { content: [{ type: 'text', text: `⚠ Message NOT sent — bad to expression "${args.to}": ${e.message}` }], isError: true }; }
    if (!filterAst) return { content: [{ type: 'text', text: '⚠ Message NOT sent — empty to expression.' }], isError: true };
    let recipients = [];
    let agents = [];
    let rosterUnavailable = false;
    let rosterUnavailableReason = null;
    // Short-circuit: a bare literal agent id (fleet:…) needs no roster lookup —
    // send straight to the id (avoids fetching the whole fleet for the common
    // { to: "fleet:<id>" } case).
    const bareId = filterAst.t === 'lit' && /^fleet:/.test(filterAst.v) ? filterAst.v : null;
    if (bareId) {
      if (bareId !== activeAgentId()) recipients.push(bareId);
    } else {
      try {
        const resolved = await mcpFleetTransport.ephemeral('resolve-chat-recipients', {
          to: args.to,
          from: activeAgentId(),
        }, { deadlineMs: FLEET_RESOLVE_DEADLINE_MS });
        recipients = resolved?.recipients || [];
      } catch (e) {
        rosterUnavailable = true;
        rosterUnavailableReason = e?.message || String(e);
      }
    }
    recipients = [...new Set(recipients)];
    // Target validator: report empty/unresolved honestly and distinctly from "server down".
    // A transient roster miss must never block a direct (exact-id) send.
    if (recipients.length === 0) {
      // DELETE THIS BRANCH with the resolved-agent-set cache. It exists only
      // because resolving a name or an expression needs the server, so a
      // transport outage turns into a refused send while the durable send path
      // beside it queues and retries quite happily. Once a cached set answers
      // without the wire there is no unavailable case left to report, and a
      // message describing an impossible failure is worse than no message.
      // `rosterUnavailable` and `rosterUnavailableReason` go with it; the
      // transport-level distinction in `sendFleetRequestAttempt` stays, since
      // every other ephemeral op can still hit it.
      if (rosterUnavailable) return { content: [{ type: 'text', text: `⚠ Message NOT sent — could not resolve "${args.to}" to recipients (transient). ${rosterUnavailableReason || 'no reason reported'}. Retry shortly; addressing a single bare fleet:<id> needs no resolution and works while this is down.` }], isError: true };
      // A single literal that resolved to nothing may still name a real agent
      // that cannot receive yet: a pending shell is excluded from resolution.
      // Check before blaming the name — the name may be right and the cause
      // time. (Expressions cannot be attributed to one agent; they keep the
      // generic report.)
      if (filterAst?.t === 'lit' && typeof filterAst.v === 'string' && filterAst.v) {
        try {
          const found = await resolveAgent(filterAst.v);
          if (isPendingShellRow(found)) {
            return { content: [{ type: 'text', text: `⚠ Message NOT sent — "${args.to}" names ${pendingRecipientLabel(found)}, which is still starting (pending): it exists but its process has not logged in yet, so it cannot receive chat. The name is right; the cause is time. Resend after it joins — the roster will show it — and hold any follow-up until it reports.` }], isError: true };
          }
        } catch {
          // Resolution already failed once; fall through to the generic report.
        }
      }
      return { content: [{ type: 'text', text: `⚠ Message NOT sent — no agent matched "${args.to}". Check the name/label.` }], isError: true };
    }
    const maxRecipients = args.max_recipients ?? 5;
    if (recipients.length > maxRecipients) {
      const names = recipients.map(id => { const a = agents?.find(x => x.id === id); return a?.friendly_name || id; });
      return { content: [{ type: 'text', text: `Broadcast to ${recipients.length} agents exceeds max_recipients=${maxRecipients}. Matched: ${names.join(', ')}. Pass max_recipients=${recipients.length} to confirm.` }], isError: true };
    }
    if (authoredSuggestions.length && recipients.length !== 1) {
      return { content: [{ type: 'text', text: '`.suggest` sections currently require exactly one resolved chat recipient. Narrow `to` to one agent, or send the message without suggestions.' }], isError: true };
    }
    // Resolve the body's file references → uploads. Two modes:
    //  - file-share (source.file): the body is a markdown file's content; bundle
    //    its image includes (upload + rewrite refs inline) so they render for
    //    every viewer. Don't chipify a shared file's prose.
    //  - inline message: detect bare file paths / image URLs → inline attachments.
    // Uploads target the FLEET server (where chat is viewed), not the doc server
    // (TLDA_SERVER), which post-cutover may be a different machine.
    let resolvedMessage, inlineAttachments = [], brokenPaths = [];
    if (source?.file) {
      const r = await bundleSharedMarkdownImages(message, source.file, activeFleetServerUrl());
      resolvedMessage = r.body;
      // Upload the shared file itself, not only its images, so its chip opens.
      ({ source, error: sharedFileUploadError } = await withUploadedSourceFile(source, activeFleetServerUrl()));
    } else {
      if (!agents.length && recipients.length) {
        try {
          agents = (await mcpFleetTransport.ephemeral('store-agents-by-ids', {
            ids: [activeAgentId(), ...recipients],
          })) || [];
        } catch (e) {
          process.stderr.write(`[fleet] bounded agent fetch failed for local-path preservation: ${e.message}\n`);
        }
      }
      // A file reference must resolve on this machine, where the sender's files
      // are; the server never re-checks local paths. Humans are not gated.
      if (agents.find(a => a.id === activeAgentId())?.human !== true) {
        const missing = missingLocalReferences(message, agentCwd, activeFleetServerUrl());
        if (missing.length) return { content: [{ type: 'text', text: missingLocalReferencesRefusal(missing, agentCwd) }], isError: true };
      }
      const preserveBarePath = barePathPreserverForRecipients(agents, recipients, agentCwd);
      ({ resolvedMessage, inlineAttachments, brokenPaths } = await processMessageText(
        message, agentCwd, activeFleetServerUrl(), { preserveBarePath }
      ));
    }
    const inlineMarkdownFileIssues = checkSharedMarkdownAttachments(inlineAttachments, macros);

    // We don't bounce a message. Ever. Warn, don't bounce: deliver it and at most
    // append a warning so the sender can amend in place. (Here, processMessageText
    // already rewrote the refs it could resolve; any leftover path-looking tokens
    // just stay as plain text and the message still goes.)

    // Auto-attach ref metadata for «...» tokens in the message
    const refAttachments = [];
    const tokenRe = /«(.+?)»/g;
    let tokenMatch;
    while ((tokenMatch = tokenRe.exec(resolvedMessage)) !== null) {
      const fullToken = `«${tokenMatch[1]}»`;
      const refData = _refTokens.get(fullToken);
      if (refData) refAttachments.push({ ...refData, token: fullToken });
    }

    // Stamp the message with the agent's current doc context (set by
    // monitor_add). Skip wants every chat tagged with { doc, version } so
    // the recipient can correlate the message to a specific document state.
    let docContext = null;
    if (_currentDoc) {
      const version = await fetchCurrentDocVersion(_currentDoc);
      docContext = { doc: _currentDoc, version: version || null };
    }

    // Sender's preamble reference: the document whose macros this agent's math
    // should render with, stamped on every message so each reader renders it with
    // the sender's preamble (not the reader's). { doc, version } — version is
    // captured for the future but ignored on resolution today.
    let preambleRef = null;
    const configuredPreamble = await getAgentPreambleRef();
    const preambleDoc = configuredPreamble?.doc || await getAgentDoc();
    if (preambleDoc) {
      const pv = configuredPreamble?.version || await fetchCurrentDocVersion(preambleDoc);
      preambleRef = { doc: preambleDoc, version: pv || null };
    }

    // Single write: send to dashboard server via WS. A send to a group is ONE
    // event carrying the whole recipient list, so it is one call with one
    // _tempId — the idempotency key belongs to the message, not to a recipient.
    let sent = [];
    let sendFailure = null;
    const receipts = [];
    let queuedOperationId = null;
    let messageId = null;
    const priority = parsePriorityPhrase(resolvedMessage) || 'normal';
    // Preserve the address expression the sender wrote. Subscription matching
    // distinguishes a message addressed to a group from separate messages sent
    // to the group's current members (`to:my_labels` depends on that envelope).
    // The bounded resolution above is only the sender-side recipient/count gate;
    // the server remains the authority that resolves the expression for insert.
    const chatBody = { message: resolvedMessage, to: args.to, max_recipients: maxRecipients, from: activeAgentId(), metadata: { priority, ...(args.reply_to !== undefined ? { reply_to: args.reply_to } : {}) } };
    if (inlineAttachments.length) chatBody.inline_attachments = inlineAttachments;
    if (refAttachments.length) chatBody.attachments = refAttachments;
    if (docContext) chatBody.context = docContext;
    if (preambleRef) chatBody.preambleRef = preambleRef;
    if (source) chatBody.source = source;
    // Explicit outline marking, carried to the server ingress gate. Sent only
    // when true — absent means an ordinary message, which is never gated.
    if (args.outline === true) chatBody.outline = true;
    if (args.request_id) {
      chatBody.metadata = { ...chatBody.metadata, client_request_key: `${activeAgentId()}:mcp-request:${args.request_id}`, client_request_hash: authoredRequestHash };
    }
    chatBody._tempId = args.request_id
      ? chatBody.metadata.client_request_key
      : `${activeAgentId()}:mcp-chat:${crypto.randomUUID()}`;
    try {
      const data = await mcpFleetTransport.durable('chat', chatBody, { operationId: chatBody._tempId });
      if (data?.queued) {
        sent = recipients;
        queuedOperationId = data.operation_id || chatBody._tempId;
      } else if (data?.ok) {
        sent = recipients;
        if (data.event_ids?.length) messageId = data.event_ids[0];
        if (Array.isArray(data.receipts)) receipts.push(...data.receipts);
      } else {
        sendFailure = 'the server did not accept it';
      }
    } catch (e) {
      const row = getFleetTransportOutbox(activeAgentId())?.get(chatBody._tempId);
      const d = durableDelivery(row);
      sendFailure = describeDurableOutcome('chat', d, { waitedMs: e.waitedMs })
        || e.message;
      if (d.delivery === 'not delivered' && recipients.length) {
        // A refusal whose recipients are all known-pending shells is not a
        // "re-sending will not help" failure — the cause is time, and
        // re-sending later is exactly the fix. Say that instead.
        try {
          const known = new Map((agents || []).map(a => a?.id && [a.id, a]).filter(Boolean));
          const missing = recipients.filter(id => !known.has(id));
          if (missing.length && recipients.length <= 20) {
            const fetched = (await mcpFleetTransport.ephemeral('store-agents-by-ids', { ids: missing })) || [];
            for (const a of fetched) if (a?.id) known.set(a.id, a);
          }
          sendFailure = pendingRefusalNote({ recipients, rows: [...known.values()], delivery: d.delivery }) || sendFailure;
        } catch {
          // The lookup is advisory; the refusal text above still stands.
        }
      }
      if (d.delivery === 'unknown' && d.queued) {
        sent = recipients;
        queuedOperationId = chatBody._tempId;
      }
    }

    if (sent.length === 0) return { content: [{ type: 'text', text: `${sendFailure} Recipients: ${recipients.join(', ')}` }], isError: true };

    let warning = '';
    let suggestionNotice = '';
    if (authoredSuggestions.length && messageId != null) {
      try {
        const count = await postChatAuthoredSuggestions(authoredSuggestions, messageId);
        suggestionNotice = ` Posted ${count} suggestion chip(s).`;
      } catch (e) {
        warning += `\n\n⚠ **Suggestion chips were not posted:** ${e.message}`;
      }
    }

    const brokenFiles = inlineAttachments.filter(a => a.broken);
    if (brokenFiles.length) {
      warning += `\n\n⚠ **File(s) not uploaded** (removed from message):\n${brokenFiles.map(a => `- ${a.path} — ${a.error || 'not found or upload failed'}`).join('\n')}`;
    }
    // Path-looking tokens that didn't resolve to a real file: the message was
    // delivered with them left as plain text (warn, don't bounce). If one was
    // meant to be a shared artifact, re-send it with a real path.
    if (brokenPaths.length) {
      warning += `\n\n⚠ **Sent as text — these look like file paths but didn't resolve to a file** (if you meant to share one, resend with a real path):\n${brokenPaths.map(p => `- ${p}`).join('\n')}`;
    }
    // The shared file's content was delivered (it is the message body), but the
    // upload that makes its chip openable failed, so clicking it will do nothing.
    if (sharedFileUploadError) {
      // Say only what the receipt shows: an id means the server stored the
      // message; a queued send has no id yet, so there is nothing to amend.
      warning += messageId != null
        ? `\n\n⚠ **No address came back for the file's copy, so its reference in the message has no link** (${sharedFileUploadError}). The server stored the message as id ${messageId}. To give the reference its link, amend it with the same file: \`chat({ amend_id: ${messageId}, file: ${JSON.stringify(args.file || '')}, selector: ${JSON.stringify(args.selector || '')} })\`.`
        : `\n\n⚠ **No address came back for the file's copy, so its reference in the message has no link** (${sharedFileUploadError}). The message itself is queued here without a server id; once it has one, amend it with the same file and selector to give the reference its link.`;
    }

    // Render-VALIDITY: prominent — Skip sees broken output unless the agent
    // amends. This is the "warn so they can amend their shit" check (Skip 6/19).
    if (renderIssues.length > 0) {
      const target = messageId != null ? `chat({ amend_id: ${messageId}, message: "…" })` : 'chat({ amend_id: <id>, message: "…" })';
      warning += `\n\n⚠ **Won't render properly (${renderIssues.length} issue${renderIssues.length > 1 ? 's' : ''}) — Skip will see broken output.** Fix it in place with \`${target}\` (use \`amend_id\` ONLY to fix broken compilation, broken KaTeX/markdown syntax, or broken links/references — never to rewrite substantive prose, numbers, schedules, or proposals in place):\n${renderIssues.map(l => `- ${l}`).join('\n')}`;
    }
    if (fileRenderIssues.length > 0) {
      const fileLabel = path.basename(sharedMarkdownFile);
      warning += `\n\n⚠ **Shared markdown file won't render properly (${fileRenderIssues.length} issue${fileRenderIssues.length > 1 ? 's' : ''}): \`${fileLabel}\`.** The problem is in the file, not the chat wrapper. Edit the markdown file; the shared surface should update from the file:\n${fileRenderIssues.map(l => `- ${l}`).join('\n')}`;
    }
    for (const fileIssue of inlineMarkdownFileIssues) {
      warning += `\n\n⚠ **Shared markdown file won't render properly (${fileIssue.issues.length} issue${fileIssue.issues.length > 1 ? 's' : ''}): \`${fileIssue.name}\`.** The problem is in the file, not the chat wrapper. Edit the markdown file; the shared surface should update from the file:\n${fileIssue.issues.map(l => `- ${l}`).join('\n')}`;
    }
    // Unknown macros count as not-a-paper-context, which is what an unreadable
    // preamble already produced before macros could be null. Deliberately not
    // upgraded to a third state: paperContext only tunes a different lint's
    // sensitivity and is never reported to anyone as a fact about their setup.
    const launderIssues = checkLaunderChatLint(message, sent, { paperContext: !!macros && Object.keys(macros).length > 0 });
    if (launderIssues.length > 0) {
      warning += `\n\n${launderIssues.map(issue => formatLaunderChatWarning(issue, messageId)).join('\n')}`;
    }
    // STYLE: quiet, optional — never a gate.
    if (styleHints.length > 0) {
      warning += `\n\nStyle (optional): ${styleHints.join(' ')}`;
    }
    // Reread notice (docs/spec/reread-notice.md): unconditional, configurable.
    // After the conditional sections — real defects stay above it — and before
    // the queued-operation line. A malformed rereadNotice block degrades to a
    // visible reason, never to a broken send.
    try {
      const reread = getRereadNotice();
      if (reread.text && reread.surfaces.includes('chat')) {
        warning += `\n\n${formatRereadNotice(reread.text, messageId)}`;
      }
    } catch (e) {
      warning += `\n\nreread notice disabled: ${e.message}`;
    }
    if (queuedOperationId) {
      // Same wording as the exception-path queued outcome below (durableDelivery
      // + describeDurableOutcome): a caller told only "no server ACK yet" with no
      // "don't resend" had no reason not to retry -- and every retry here mints a
      // fresh _tempId, so the resend is invisible to every idempotency check on
      // the server and lands as a genuine second message.
      warning += `\n\n${describeDurableOutcome('chat', { delivery: 'unknown', queued: true }) || `Queued locally; no server ACK yet: ${queuedOperationId}`} (operation_id: ${queuedOperationId})`;
      if (authoredSuggestions.length) {
        warning += '\nSuggestion chips were not posted yet because the chat message has not received a server id.';
      }
    }

    // Dropped union members lead the warning block: who got the message is the
    // most load-bearing fact on an accepted send, and a warning crowded out
    // by render notes is the defect with paperwork. Advisory only — the send
    // already happened exactly as addressed; this names what it did not reach.
    warning = formatDroppedUnionWarning(
      droppedUnionLiterals({ filterAst, sentIds: sent, selfId: activeAgentId() }),
      sent,
    ) + warning;

    const amendHint = messageId != null ? ` (message id ${messageId} — chat({ amend_id: ${messageId} }) only to fix broken compilation/syntax/links; never rewrite substance in place)` : '';
    const sentSummary = formatRecipientStatusSummary(sent, agents, receipts);
    const deliveryText = receipts.length
      ? `.\n${sentSummary.split(', ').join('\n')}`
      : ` for ${sentSummary || sent.join(', ')}.`;
    return { content: [{ type: 'text', text: `Message queued${deliveryText}${suggestionNotice}${amendHint}${warning}` }] };
  }

  // ---- request_terminal ----
  // Voluntary terminal-card pop. Hits the tlda server's /api/terminal-card
  // endpoint, which broadcasts a `terminal_card` fleet event to Skip — the
  // browser-side fleet chat opens a live TerminalCard mirroring this agent's
  // tmux session.
  if (name === 'request_terminal') {
    if (!activeAgentId()) return { content: [{ type: 'text', text: 'Not logged in. Call login() first.' }], isError: true };
    const { reason } = args || {};
    try {
      const res = await fleetFetch(`${TLDA_FLEET_SERVER}/api/terminal-card`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: activeAgentId(), reason: reason || null }),
        signal: AbortSignal.timeout(3000),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        return { content: [{ type: 'text', text: `request_terminal failed: ${data.error || res.statusText}` }], isError: true };
      }
      return { content: [{ type: 'text', text: `Terminal card opened for Skip${reason ? ` (reason: ${reason})` : ''}.` }] };
    } catch (e) {
      return { content: [{ type: 'text', text: `request_terminal failed: ${e.message}` }], isError: true };
    }
  }

  // ---- notify ----
  if (name === 'notify') {
    if (!activeAgentId()) return { content: [{ type: 'text', text: 'Not logged in. Call login() first.' }], isError: true };
    const action = args?.action || 'raise';
    if (action === 'dismiss' && !args?.id) return { content: [{ type: 'text', text: 'notify dismiss requires `id`.' }], isError: true };
    if (action !== 'dismiss' && !args?.title) return { content: [{ type: 'text', text: 'notify raise requires `title`.' }], isError: true };
    const item = action === 'dismiss' ? null : {
      id: args.id || `${activeAgentId()}:${args.kind || 'info'}:${Date.now()}`,
      kind: args.kind || 'info',
      from: activeAgentId(),
      title: args.title,
      body: args.body || '',
      actions: Array.isArray(args.actions) ? args.actions : [],
      present: args.present || undefined,
      payload: args.payload || undefined,
      dropTarget: args.dropTarget || undefined,
      ttl: Number.isFinite(args.ttl) ? args.ttl : undefined,
      priority: args.priority || undefined,
    };
    try {
      const data = await mcpFleetTransport.durable('notify', action === 'dismiss'
        ? { action: 'dismiss', id: args.id, userId: args.userId }
        : { action: 'raise', userId: args.userId, item }, { deadlineMs: 3000 });
      return { content: [{ type: 'text', text: action === 'dismiss' ? `Dismissed item ${args.id}.` : `Raised ${data.item?.kind || item.kind} item ${data.item?.id || item.id}.` }] };
    } catch (e) {
      return { content: [{ type: 'text', text: `notify failed before transport ACK: ${e.message}` }], isError: true };
    }
  }


  // ---- spawn-mailbox ----
  if (name === 'spawn-mailbox') {
    const mailboxId = args.mailbox_id;
    if (!mailboxId || typeof mailboxId !== 'string') {
      return { content: [{ type: 'text', text: 'spawn-mailbox requires mailbox_id — the mint_mailbox_id from the delegate result.' }], isError: true };
    }
    let data;
    try {
      data = await mcpFleetTransport.ephemeral('spawn-mailbox', { mailbox_id: mailboxId });
    } catch (e) {
      return { content: [{ type: 'text', text: `spawn-mailbox transport failed for "${mailboxId}": ${e.message}` }], isError: true };
    }
    if (!data || typeof data !== 'object' || !('status' in data)) {
      return { content: [{ type: 'text', text: `spawn-mailbox got no usable response for "${mailboxId}" — retry shortly.` }], isError: true };
    }
    return { content: [{ type: 'text', text: formatSpawnMailboxStatus(data) }], ...(spawnMailboxIsError(data) ? { isError: true } : {}) };
  }

  // ---- task-append ----
  if (name === 'task-append') {
    const { task_id } = args;
    if (!task_id || typeof task_id !== 'string') {
      return { content: [{ type: 'text', text: 'task-append requires task_id.' }], isError: true };
    }
    const resolved = resolveChatBody(args, getAgentCwd() || process.env.PWD || null);
    if (resolved.error) return { content: [{ type: 'text', text: resolved.error }], isError: true };
    const operationId = crypto.randomUUID();
    let data;
    try {
      data = await mcpFleetTransport.durable('task-append', { task_id, message: resolved.body, from: activeAgentId() }, { operationId });
    } catch (e) {
      let text = null;
      try {
        const row = getFleetTransportOutbox(activeAgentId())?.get(operationId);
        text = describeDurableOutcome('task-append', durableDelivery(row), { waitedMs: e.waitedMs });
      } catch { text = null; }
      return { content: [{ type: 'text', text: text || `Task append failed: ${e.message}` }], isError: true };
    }
    if (!data || typeof data !== 'object' || data.error || !data.ok) {
      return { content: [{ type: 'text', text: `Task append failed: ${data?.error || 'no result from fleet server'}` }], isError: true };
    }
    return { content: [{ type: 'text', text: formatTaskAppendResult(data, { taskId: task_id, operationId }) }] };
  }

  // ---- tasks ----
  if (name === 'tasks') {
    // Paged, and it says so. This tool used to take the first 100 rows the
    // transport happened to return and present them as the whole list — which is
    // how the open-task count drifted from "501" to 851 with nobody noticing.
    // Every reply now carries the whole-fleet total, and a cursor when the page
    // does not cover it, so the surface can never imply completeness it lacks.
    const requestedLimit = Number(args.limit);
    const pageLimit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(requestedLimit, 200)) : 50;
    let page;
    try {
      page = await mcpFleetTransport.ephemeral('tasks-page', {
        limit: pageLimit,
        cursor: args.cursor || null,
      });
      if (page.error) return { content: [{ type: 'text', text: `tasks failed: ${page.error}` }], isError: true };
    } catch (e) {
      return { content: [{ type: 'text', text: `tasks failed before transport ACK: ${e.message}` }], isError: true };
    }
    const active = page.tasks || [];
    const agentIds = [...new Set(active.flatMap(task => [task.agent, task.delegated_by]).filter(Boolean))];
    let agents = [];
    try {
      const batches = [];
      for (let i = 0; i < agentIds.length; i += 20) {
        batches.push(mcpFleetTransport.ephemeral('store-agents-by-ids', {
          ids: agentIds.slice(i, i + 20),
        }));
      }
      agents = (await Promise.all(batches)).flat();
    } catch (e) {
      return { content: [{ type: 'text', text: `tasks agent lookup failed: ${e.message}` }], isError: true };
    }
    const total = Number.isFinite(page.total) ? page.total : active.length;

    let text = '';

    // Show registered agents
    if (agents.length > 0) {
      const agentLines = agents.map(a => {
        let label = a.friendly_name ? `"${a.friendly_name}"` : a.id;
        if (a.friendly_name) label += ` [${a.id}]`;
        if (a.dead) label += ' [dead]';
        if (a.human) label += ' [human]';
        if (a.metadata?.inboxStatus) {
          label += ` [status:${a.metadata.inboxStatus}${a.metadata.inboxStatusTag ? ` (${a.metadata.inboxStatusTag})` : ''}]`;
        }
        if (a.metadata?.deliveryChannel && a.metadata.deliveryChannel !== 'channel') {
          label += ` [delivery:${a.metadata.deliveryChannel}]`;
        }
        // No manager label
        if (a.tmux_session) label += ` tmux:${a.tmux_session}`;
        return label;
      });
      text += `Agents: ${agentLines.join(', ')}\n\n`;
    }

    if (!active.length) {
      text += args.cursor ? `No further active tasks (${total} total).` : 'No active tasks.';
      return { content: [{ type: 'text', text }] };
    }

    const hasMore = !!page.nextCursor;
    text += hasMore || active.length < total
      ? `Showing ${active.length} of ${total} open tasks, newest first.\n\n`
      : `${total} open task(s).\n\n`;

    const showOwner = false;

    const sortedActive = [...active].sort((a, b) => {
      const an = a.metadata?.native ? 1 : 0;
      const bn = b.metadata?.native ? 1 : 0;
      if (an !== bn) return bn - an;
      return new Date(b.delegated_at || 0) - new Date(a.delegated_at || 0);
    });
    const agentMap = new Map(agents.map(a => [a.id, a]));
    const taskHealthSummary = summarizeTaskListHealth(sortedActive, agentMap);
    const lines = sortedActive.map(t => {
      const age = Math.round((Date.now() - new Date(t.delegated_at)) / 60000);
      const taskAgent = agentMap.get(t.agent);
      const health = classifyTaskAgentHealth(t, taskAgent);
      const healthBucket = classifyTaskListHealthBucket(t, health);
      const includeHealthAction = healthBucket?.kind !== 'stale-backlog';
      const healthNote = formatTaskHealth(health, { includeAction: includeHealthAction });
      let status = t.status;
      const nativeSystem = t.metadata?.native_system || t.metadata?.native?.system || null;
      const nativeLabel = nativeSystem === 'claude' ? 'Claude Code' : nativeSystem;
      if (t.synthetic) status = `📬 ${t.priority || 'normal'}`;
      if (t.status === 'blocked' && t.blockedBy) {
        status = `blocked by ${t.blockedBy.join(', ')}`;
      }
      const notify = formatTaskNotify(t.metadata?.at);
      if (notify) status += ` | ${notify}`;
      if (t.metadata?.notify_every) status += ` | every:${t.metadata.notify_every}s`;
      if (t.metadata?.expires_at) status += ` | expires:${t.metadata.expires_at}`;
      if (t.metadata?.native) status += ` | Native task in ${nativeLabel || 'native harness'}`;
      if (!t.synthetic && (t.status === 'pending' || t.status === 'working') && age > 1440) {
        status += ` [stale — ${Math.round(age / 60)}h]`;
      }
      let owner = '';
      if (showOwner && t.delegated_by) {
        const ownerAgent = agentMap.get(t.delegated_by);
        const ownerLabel = ownerAgent?.friendly_name || t.delegated_by;
        owner = ` | by:${ownerLabel}`;
      }
      return `[${t.id}] ${t.agent} | ${status} | ${t.description} | ${age}m ago${owner}${healthNote ? ` | ${healthNote}` : ''}`;
    });

    text += lines.join('\n');

    const working = sortedActive.filter(t => t.status === 'working');
    const pending = sortedActive.filter(t => t.status === 'pending');
    const idle = sortedActive.filter(t => t.status === 'idle');
    const blocked = sortedActive.filter(t => t.status === 'blocked');
    const { actionableUnhealthy, staleBacklogUnhealthy } = taskHealthSummary;

    let nudge = '';
    if (hasMore) {
      nudge += `\n\n${total - active.length} more open task(s) not shown. Next page: tasks({ cursor: "${page.nextCursor}"${pageLimit === 50 ? '' : `, limit: ${pageLimit}`} }).`;
    }
    // These counts describe THIS PAGE, not the fleet — say so whenever the page
    // is not the whole list, so a partial count is never read as a total.
    const scope = hasMore ? ' on this page' : '';
    if (idle.length > 0) nudge += `\n\n${idle.length} idle${scope} — review and delegate or mark done.`;
    if (working.length > 0) nudge += `\n\n${working.length} working${scope}.`;
    if (pending.length > 0) nudge += ` ${pending.length} pending${scope} (awaiting agent pickup).`;
    if (blocked.length > 0) nudge += ` ${blocked.length} blocked${scope}.`;
    if (actionableUnhealthy.length > 0) nudge += `\n\n⚠ ${actionableUnhealthy.length} active task(s)${scope} have actionable agent-health warnings — inspect or redelegate instead of waiting silently.`;
    if (staleBacklogUnhealthy.length > 0) nudge += `\n\n${staleBacklogUnhealthy.length} stale backlog task(s)${scope} have non-actionable agent-health warnings older than the Todd kick window — owner cleanup should delete/archive/redelegate; they are not counted as live liveness failures.`;
    return { content: [{ type: 'text', text: text + nudge }] };
  }

  // ---- report (QA-aware report gate) ----
  if (name === 'report') {
    if (!activeAgentId()) return { content: [{ type: 'text', text: 'Not logged in. Call login() first.' }], isError: true };

    const targetTaskId = typeof args.task_id === 'string' ? args.task_id.trim() : '';
    let task = null;
    if (!targetTaskId) {
      let taskData;
      try {
        taskData = await mcpFleetTransport.ephemeral('my-task', { agent: activeAgentId(), peek: true });
      } catch (e) {
        return { content: [{ type: 'text', text: `Fleet transport failed before ACK. Active task lookup was not completed: ${e.message}` }], isError: true };
      }
      task = taskData.task;
      if (!task) return { content: [{ type: 'text', text: 'No active task to report on.' }], isError: true };
    } else if (!args.summary && !(args.file && args.selector)) {
      return { content: [{ type: 'text', text: 'Pass summary when reporting on a task_id.' }], isError: true };
    }

    // Reporting on someone else's task is the fence, and it lives here in the MCP
    // layer — same mechanism as delegate and chat, see the marker pattern in
    // AGENTS.md. Resolving the task tells us whose it is; reporting on your own is
    // never fenced.
    if (targetTaskId) {
      let owner = null;
      try {
        const found = await mcpFleetTransport.ephemeral('task-by-id', { task_id: targetTaskId });
        owner = found?.task?.agent || null;
      } catch (e) {
        process.stderr.write(`[fleet] report task-owner lookup failed: ${e.message}\n`);
      }
    }

    const cwd = getAgentCwd() || process.env.PWD || null;
    let summary = '';
    if (args.summary || (args.file && args.selector)) {
      const resolvedSummary = resolveChatBody(args, cwd, { bodyField: 'summary', bodyLabel: 'summary' });
      if (resolvedSummary.error) return { content: [{ type: 'text', text: resolvedSummary.error }], isError: true };
      summary = resolvedSummary.body;
    }

    // ---- Durable report / close path ----
    if (summary) {
      // An explicit `close: false` is a stated negative and wins. `pass` is the
      // legacy self-review flag and says nothing about closing, so a reviewer
      // recording a PASS verdict on a task it means to leave open must not have
      // it closed underneath them — which is what happened to
      // fleet:9eac-mvtxajoy on 2026-10-31, closing a live publication packet.
      const closeRequested = args.close !== false && (args.close === true || args.pass === true);
      if (closeRequested && !targetTaskId && task.metadata?.requires_approval && !args.approval_id) {
        return { content: [{ type: 'text', text: `This task requires Skip's approval to close. Get approval in chat, then call report({ summary: "...", close: true, approval_id: <id> }) with the message ID shown in brackets (e.g. id:332656).` }] };
      }

      const _lintOverrides = Array.isArray(args.overrides) ? args.overrides : [];
      const violations = lintReport(summary, null, _lintOverrides);
      const lintAdvisory = violations.length > 0
        ? `\n\n⚠️ Report-text notes (advisory — did not block ${closeRequested ? 'close' : 'report'}):\n${formatLintViolations(violations)}`
        : '';
      const summaryHash = crypto.createHash('sha256').update(String(summary)).digest('hex').slice(0, 16);
      const reportTaskId = targetTaskId || task.id;
      const operationId = args.operation_id || `${activeAgentId()}:mcp-report:${reportTaskId}:${closeRequested ? 'close' : 'report'}:${summaryHash}`;
      let data;
      try {
        data = await mcpFleetTransport.durable('report-close', {
          agent: activeAgentId(),
          task_id: reportTaskId,
          summary,
          close: closeRequested,
          reason: args.reason || undefined,
          approval_id: args.approval_id || undefined,
          operation_id: operationId,
        }, { operationId });
      } catch (e) {
        return { content: [{ type: 'text', text: `report failed: ${e.message}` }], isError: true };
      }

      const taskDescription = data?.task_description || task?.description || reportTaskId;
      const closeCompleted = closeRequested && Boolean(data?.close_event_id);

      if (closeCompleted) logEvent({ type: 'task_done', agent: activeAgentId(), task_id: reportTaskId, description: taskDescription });
      logEvent({ type: 'report', agent: activeAgentId(), task_id: reportTaskId, summary });

      let msg = data?.queued
        ? `Report queued durably for ${taskDescription}. Operation: ${data.operation_id || operationId}.`
        : closeCompleted
          ? `Report accepted. Closed task: ${taskDescription}.`
          : closeRequested
            ? `Report accepted; task remains open: the close request was not accepted.`
          : `Report accepted for task: ${taskDescription}.`;
      msg += lintAdvisory;
      if (closeCompleted) msg += '\n\nKeep working or use timer() — you\'ll see 📬 when the next task arrives.';
      return { content: [{ type: 'text', text: msg }] };
  }

  // --- First call: gather diff and return review prompt ---
    let diff = '';
    if (cwd) {
      try {
        diff = execSync('git diff HEAD 2>/dev/null || git diff 2>/dev/null', {
          cwd, encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024,
        }).trim();
        if (!diff) {
          diff = execSync('git diff HEAD~1 2>/dev/null', {
            cwd, encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024,
          }).trim();
        }
      } catch (e) {
        diff = `(git diff failed: ${e.message})`;
      }
    } else {
      diff = '(no working directory detected — cannot diff)';
    }

    const diffLines = diff.split('\n').length;
    const truncatedDiff = diffLines > 500
      ? diff.split('\n').slice(0, 500).join('\n') + `\n\n... (${diffLines - 500} more lines truncated)`
      : diff;

    // `state` was never defined here, so this whole block threw a ReferenceError
    // and the self-review gate has been dead for every agent. taskContextBlock
    // never read state — it only uses task.message / description / success_criteria.
    //
    // The human-message half is deleted rather than repaired: findRelatedHumanMessages
    // returns [] unless state.messages is populated, and loadState() hardcodes
    // `messages: []`, so it could never have produced output even without the crash.
    const contextSection = taskContextBlock(task);

    const reviewPrompt = `## Self-Review Gate

**Task:** ${task.description}
**Working directory:** ${cwd || 'unknown'}
**Diff:** ${diffLines} lines

${contextSection ? contextSection + '\n\n---\n' : ''}
\`\`\`diff
${truncatedDiff}
\`\`\`

### Review your diff honestly. Check for:

1. **Correctness** — Does this do what was asked? Any logic bugs?
2. **Completeness** — Anything missing? Partial implementations?
3. **Quality** — Sloppy formatting? Dead code? Leftover debug prints?
4. **Consistency** — Does it match the existing code style?
5. **Side effects** — Could this break anything else?

### Screenshot verification (REQUIRED for UI tasks):

If your task involves UI changes, you MUST:
1. Take a Playwright screenshot of the specific feature you changed
2. **Read the screenshot file** using the Read tool — actually look at it
3. For each success criterion, state what you see in the screenshot that proves it's met
4. If ANYTHING looks wrong or doesn't match criteria, fix it before reporting

Do NOT report "looks good" without reading and describing the screenshots.

If you find issues: fix them now, then call \`report()\` again.
If it's clean and the task should close: call \`report(summary="...", close=true, verified=true)\` with a structured summary including screenshot verification.
If it should remain open: call \`report(summary="...")\` with the current evidence and remaining work.`;

    return { content: [{ type: 'text', text: reviewPrompt }] };
  }

  // ---- terminal (read agent's tmux pane) ----
  if (name === 'terminal') {
    if (!args.agent) {
      return { content: [{ type: 'text', text: 'Specify agent (name/ID).' }], isError: true };
    }

    let agentEntry;
    try {
      agentEntry = await resolveAgent(args.agent);
    } catch (e) {
      return { content: [{ type: 'text', text: `task_check failed before transport ACK: ${e.message}` }], isError: true };
    }
    if (!agentEntry) {
      return { content: [{ type: 'text', text: `Agent "${args.agent}" not found.` }], isError: true };
    }

    let result = null;
    let idle = false;
    let targetLabel = '';

    result = await capturePaneText(agentEntry.id || args.agent, 200);
    if (result.ok) targetLabel = `server:${activeFleetServerUrl()}/api/capture-pane`;

    if (!result?.ok) {
      return { content: [{ type: 'text', text: `Cannot read terminal for ${agentEntry.friendly_name || agentEntry.id}: ${result?.error || 'daemon capture route unavailable'}. Agent was not marked dead by terminal.` }], isError: true };
    }
    idle = tmuxIsIdle(result.text);

    // Fetch tasks to find active task for this agent
    let task = null;
    let taskLookupError = null;
    try {
      task = (await mcpFleetTransport.ephemeral('active-task-by-agent', {
        agent: agentEntry.id,
      }))?.task || null;
    } catch (e) {
      taskLookupError = e.message;
    }
    if (task) {
      // TODO: Need server endpoint to update task status (idle/working) and last_checked
      // POST /api/tasks/update-status { task_id, status, last_checked }
    }

    const statusStr = idle ? 'IDLE' : 'WORKING';
    let taskStr = taskLookupError
      ? ` [task lookup unavailable: ${taskLookupError}]`
      : ' [no recorded task]';
    if (task) {
      const age = Math.round((Date.now() - new Date(task.delegated_at)) / 60000);
      const notify = formatTaskNotify(task.metadata?.at, { compact: true });
      taskStr = ` [${task.id}: ${task.description} | ${age}m ago${notify ? ` | ${notify}` : ''}]`;
    }

    return {
      content: [{
        type: 'text',
        text: `${targetLabel} ${statusStr}${taskStr}:\n${windowTail(result.text)}`,
      }],
    };
  }

  // ---- theorem/label reference resolution ----
  const _refCache = new Map()
  function loadRefIndex(doc) {
    if (_refCache.has(doc)) return _refCache.get(doc)
    const projectDir = path.join(os.homedir(), 'work', 'tlda', 'server', 'projects', doc, 'output')
    const projJson = path.join(os.homedir(), 'work', 'tlda', 'server', 'projects', doc, 'project.json')
    let texBase = 'main'
    try {
      const pj = JSON.parse(fs.readFileSync(projJson, 'utf8'))
      if (pj.mainFile) texBase = pj.mainFile.replace(/\.tex$/, '')
    } catch { /* project.json missing — use default texBase */ }

    let labels = []
    let labelRegions = {}
    let pageIndex = {}

    const smPath = path.join(projectDir, `${texBase}-source-map.json`)
    if (fs.existsSync(smPath)) {
      const sm = JSON.parse(fs.readFileSync(smPath, 'utf8'))
      labels = sm.labels || []
      pageIndex = sm.pages || {}
    }

    const piPath = path.join(projectDir, `${texBase}-proof-info.json`)
    if (fs.existsSync(piPath)) {
      const pi = JSON.parse(fs.readFileSync(piPath, 'utf8'))
      labelRegions = pi.labelRegions || {}
    }

    if (!labels.length) {
      _refCache.set(doc, null)
      setTimeout(() => _refCache.delete(doc), 30000)
      return null
    }

    const index = { labels, labelRegions, pageIndex, texBase }
    _refCache.set(doc, index)
    setTimeout(() => _refCache.delete(doc), 60000)
    return index
  }

  function findSourceLine(index, label, page) {
    const region = index.labelRegions[label]
    const yTarget = region?.yTop
    if (yTarget == null) return null
    const pageEntries = index.pageIndex[String(page)]
    if (!pageEntries?.length) return null
    let best = null
    let bestDist = Infinity
    for (const entry of pageEntries) {
      const dist = Math.abs(entry.y - yTarget)
      if (dist < bestDist) { bestDist = dist; best = entry }
    }
    return best
  }

  // Detection (env-name table, number pattern, normalization) is shared with
  // the client linkifier via ../shared/doc-refs.mjs so the two contexts can't
  // disagree on what counts as a reference. The idempotence guard
  // `(?!\])(?! \[)` is server-only — it stops us re-annotating text we already
  // injected a " [label → …]" into.
  const _REF_REGEX = _buildTheoremRefRegex(undefined, '(?!\\])(?! \\[)')

  function resolveTheoremRefs(text, doc, version) {
    if (!text || !doc) return text
    _REF_REGEX.lastIndex = 0
    if (!_REF_REGEX.test(text)) return text
    _REF_REGEX.lastIndex = 0
    const index = loadRefIndex(doc)
    if (!index) return text

    return text.replace(_REF_REGEX, (match, typeName, rawNumber) => {
      const normalizedNumber = _normalizeRefNumber(rawNumber)

      const typeInfo = _refTypeForName(typeName)
      if (!typeInfo) return match

      const entry = index.labels.find(l =>
        typeInfo.types.includes(l.type) && l.number === normalizedNumber
      )
      if (!entry) return match

      const srcLine = findSourceLine(index, entry.label, entry.page)
      const filePart = srcLine ? `${srcLine.file}:${srcLine.line}` : `p${entry.page}`
      const versionPart = version ? ` @${version.slice(0, 7)}` : ''
      return `${match} [${entry.label} → ${filePart}${versionPart}]`
    })
  }

  // ---- image resolution ----
  // Extract image URLs from markdown, resolve to local paths, return as
  // { text, images } where images are { path, mimeType } objects.
  async function resolveImages(text) {
    return resolveMarkdownImagesForMcp(text)
  }

  // ---- chip token resolution ----
  // Resolve «type:label#id» tokens in message text by looking up the referenced
  // content. Handles: msg, activity, tool, annotation, highlight chip types.
  // metadata: optional message metadata (for annotation/highlight ref lookup via attachments)
  async function resolveInboxChipTokens(text, metadata) {
    if (!text || !text.includes('«')) return { text, images: [] }
    let resolved = text
    const chipImages = []
    for (const match of [...text.matchAll(/«(.+?)»/g)]) {
      const inner = match[1]
      const colonIdx = inner.indexOf(':')
      if (colonIdx < 0) continue
      const type = inner.slice(0, colonIdx)
      if (type === 'annotation' || type === 'highlight') {
        const attachments = metadata?.attachments || []
        const refData = attachments.find(a => a.token === match[0])
        if (refData) {
          const formatted = formatAnnotationRef(refData)
          if (formatted) resolved = resolved.replace(match[0], '\n' + formatted + '\n')
          // Unresolved highlights carry their own pixels (the calibration
          // failed, so there is no source line to point at instead). Same
          // treatment the old base variant gave them — this is the only live
          // chip path, so it lives here now.
          if (refData.unresolved && refData.screenshotDataUrl) {
            const base64 = refData.screenshotDataUrl.replace(/^data:image\/png;base64,/, '')
            chipImages.push({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: base64 } })
          }
          continue
        }
      }
      resolved = resolved.replace(match[0], `${match[0]} [reference not pre-materialized]`)
    }
    return { text: resolved, images: chipImages }
  }

  async function resolveInboxImages(text, opts) {
    return resolveMarkdownImagesForMcp(text, opts)
  }

  // ---- inbox ----
  if (name === 'inbox') {
    if (!activeAgentId()) return { content: [{ type: 'text', text: 'No session ID detected.' }], isError: true };
    const view = inboxViewForArgs(args);

    // The "oh fuck" view is a query, not a delivery, so it returns before any
    // of the delivery machinery below and NEVER acks. That is not a courtesy:
    // the other six views are exhaustive over the rows they were sent because
    // reading acks every fetched row, so a view that shows a subset would mark
    // the rest read and destroy them. This one is a subset by construction, and
    // it is safe only because it consumes nothing. Non-acking by construction
    // rather than by the caller passing `peek` -- a view whose correctness
    // depends on remembering a second argument will eat an inbox the first time
    // somebody forgets.
    if (view === 'oh fuck') {
      const data = await mcpFleetTransport.ephemeral('raised-unread', { hours: args?.hours, limit: args?.limit });
      const rows = await Promise.all((data.messages || []).map(m => resolveInboxMessage(m, {
        resolveChipTokens: resolveInboxChipTokens,
        resolveTheoremRefs,
        resolveImages: resolveInboxImages,
      })));
      return { content: formatInboxContent({ text: formatRaisedUnreadText(rows, data), messages: rows }) };
    }

    // The principal view. Same non-acking rule as above, different page: the
    // reader's own unread (not the fleet-wide raised set), grouped as an
    // attention index. It renders a subset by design — priority groups plus
    // WAITING ON YOU, with ordinary active tasks deliberately omitted — so it
    // must never ack, by construction and not by a caller-passed peek.
    if (view === 'principal') {
      let principalData;
      try {
        principalData = await mcpFleetTransport.ephemeral('my-task', { agent: activeAgentId(), peek: true });
      } catch (e) {
        return { content: [{ type: 'text', text: `Fleet transport failed; nothing was read or acknowledged: ${e.message}` }], isError: true };
      }
      const principalRows = await Promise.all((principalData.messages || []).map(m => resolveInboxMessage(m, {
        resolveChipTokens: resolveInboxChipTokens,
        resolveTheoremRefs,
        resolveImages: resolveInboxImages,
      })));
      const principalText = formatInboxText({
        mode: 'principal',
        task: principalData.task || null,
        tasks: principalData.tasks || null,
        messages: principalRows,
        counts: principalData.counts || null,
      });
      return { content: formatInboxContent({ text: principalText, messages: principalRows }) };
    }

    // Only publications known before fetching the page can belong to this
    // read. A different offer may arrive while its rows are being rendered or acknowledged.
    const publicationsAtRead = process.env.FLEET_HARNESS === 'agy' && process.env.FLEET_TMUX_SESSION &&
      activeAgentId() === BASE_AGENT_ID && activeFleetServerUrl() === TLDA_FLEET_SERVER &&
      !args?.peek && (args?.drain || view !== 'recent')
      ? _terminalNoticeGate.publicationsBeforeRead({ session: process.env.FLEET_TMUX_SESSION, agentId: activeAgentId() }) : [];

    // drain: page through the whole backlog rather than the first page.
    //
    // Paging is oldest-first, so an agent a thousand messages behind is shown a
    // window from days ago and nothing recent — the fuller the inbox, the more
    // useless the read. One page is also the only unit an agent can acknowledge,
    // so a deep inbox is not clearable by the agent that owns it. This walks
    // every page, acknowledges each, and writes the lot to a markdown file so
    // the result is readable without returning megabytes through the tool.
    if (args?.drain && !args?.peek) {
      const agentId = activeAgentId();
      const sections = [];
      const seen = new Set();
      const ackedEventIds = [];
      let drained = 0;
      let pages = 0;
      let stopped = null;
      let sawEmptyPage = false;
      // Bounded so a server that keeps handing back the same page cannot spin
      // forever; 500 pages is far past any real backlog.
      while (pages < 500) {
        let page;
        try {
          page = await mcpFleetTransport.ephemeral('my-task', { agent: agentId, peek: false });
        } catch (e) {
          stopped = `transport failed on page ${pages + 1}: ${e.message}`;
          break;
        }
        const pageMessages = page.messages || [];
        if (!pageMessages.length) {
          sawEmptyPage = Array.isArray(page.messages);
          break;
        }
        // A page whose ids we have all seen means acknowledgement is not
        // advancing. Stop and say so rather than looping on it.
        const fresh = pageMessages.filter(m => !seen.has(m.id));
        if (!fresh.length) {
          stopped = `page ${pages + 1} repeated ${pageMessages.length} already-seen message(s); acknowledgement is not advancing`;
          break;
        }
        for (const m of pageMessages) seen.add(m.id);
        pages += 1;

        const resolved = await Promise.all(pageMessages.map(m => resolveInboxMessage(m, {
          resolveChipTokens: resolveInboxChipTokens,
          resolveTheoremRefs,
          resolveImages: resolveInboxImages,
        })));
        sections.push(formatInboxText({
          mode: view === 'recent' ? 'default' : view,
          task: page.task || null,
          tasks: page.tasks || null,
          messages: resolved,
          counts: page.counts || null,
        }));

        try {
          await mcpFleetTransport.ephemeral('ack-inbox', {
            agent: agentId,
            event_ids: pageMessages.map(m => m.id),
          });
        } catch (e) {
          stopped = `acknowledgement failed on page ${pages}: ${e.message}`;
          break;
        }
        for (const m of pageMessages) ackedEventIds.push(m.id);
        drained += pageMessages.length;
      }
      if (pages >= 500 && !stopped) stopped = 'page limit (500) reached; run drain again to continue';
      if (typeof recordInboxNoticeRead === 'function' && (!stopped || ackedEventIds.length > 0)) {
        recordInboxNoticeRead({
          eventIds: ackedEventIds,
          drainedAll: !stopped,
          publicationsAtRead: sawEmptyPage ? publicationsAtRead : [],
        });
      }

      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const outPath = path.join(os.tmpdir(), `inbox-drain-${String(agentId).replace(/[^\w-]/g, '_')}-${stamp}.md`);
      const header = [
        `# Inbox drain — ${agentId}`,
        '',
        `Drained **${drained}** message(s) across **${pages}** page(s).`,
        stopped ? `\n**Stopped early:** ${stopped}` : '',
        '',
        '---',
        '',
      ].join('\n');
      let wrote = null;
      try {
        fs.writeFileSync(outPath, header + sections.join('\n\n---\n\n'), 'utf8');
        wrote = outPath;
      } catch (e) {
        stopped = `${stopped ? stopped + '; ' : ''}could not write ${outPath}: ${e.message}`;
      }

      const lines = [
        `Drained ${drained} message(s) across ${pages} page(s).`,
        wrote ? `Written to ${wrote}` : 'NOT written to a file — see below.',
      ];
      if (stopped) lines.push(`⚠️ ${stopped}`);
      if (!drained) lines.push('Inbox was already empty.');
      return { content: formatInboxContent({ text: lines.join('\n') }) };
    }

    let data;
    try {
      data = await mcpFleetTransport.ephemeral('my-task', { agent: activeAgentId(), peek: !!args?.peek, view });
    } catch (e) {
      return { content: [{ type: 'text', text: `Fleet transport failed before ACK. This read was not completed: ${e.message}` }], isError: true };
    }
    if (view === 'recent' && data.inbox_view !== 'recent') {
      const retry = `inbox({ view: "recent"${args?.peek ? ', peek: true' : ''} })`;
      return { content: [{ type: 'text', text: `The connected fleet server did not confirm inbox_view="recent". No messages were acknowledged. Update the server and retry ${retry}.` }], isError: true };
    }

    const messages = await Promise.all((data.messages || []).map(m => resolveInboxMessage(m, {
      resolveChipTokens: resolveInboxChipTokens,
      resolveTheoremRefs,
      resolveImages: resolveInboxImages,
    })));
    const briefUpdates = new Map();
    const briefSeen = context.deliverToolOutput ? {
      get: id => briefUpdates.has(id) ? briefUpdates.get(id) : _inboxBriefSeen.get(id),
      set: (id, brief) => briefUpdates.set(id, brief),
    } : _inboxBriefSeen;
    let text = formatInboxText({ mode: view, task: data.task || null, tasks: data.tasks || null, messages, counts: data.counts || null, briefSeen });
    const pendingViews = context.pendingViews?.() || [];
    if (pendingViews.length) {
      const requests = pendingViews.map(({ id, meta }) => `- ${meta.project}${meta.selection ? ` · ${meta.selection}` : ''}${meta.version ? ` · version ${meta.version}` : ''} · ${id}`);
      text += `\n\n## View requests still preparing in this session\n\n${requests.join('\n')}\n\nEach request sends a notice when its result is ready.`;
    }
    // File delivery must finish before either acknowledgment consumes mail.
    // A path preflight is insufficient: writing or renaming can still fail.
    const delivered = context.deliverToolOutput
      ? await context.deliverToolOutput({ content: formatInboxContent({ text, messages }) })
      : null;
    if (delivered?.isError) return delivered;
    if (delivered) for (const [id, brief] of briefUpdates) _inboxBriefSeen.set(id, brief);
    if (delivered) text = '';
    let ackFailed = false;
    let publicationsDrained = Array.isArray(data.messages) && data.counts?.messages_truncated === false;
    if (!args?.peek && data.messages?.length) {
      try {
        const ack = await mcpFleetTransport.ephemeral('ack-inbox', {
          agent: activeAgentId(),
          event_ids: data.messages.map(message => message.id),
        });
        if (publicationsAtRead.length && publicationsDrained) {
          const readIds = new Set(ack?.ok === true && Array.isArray(ack.event_ids) ? ack.event_ids : []);
          publicationsDrained = data.messages.every(message => readIds.has(message.id));
        }
      } catch (e) {
        ackFailed = true;
        text += `\n\n⚠️ Inbox acknowledgement failed; these messages remain unread: ${e.message}`;
      }
    }
    if (!args?.peek && !ackFailed && typeof recordInboxNoticeRead === 'function') {
      recordInboxNoticeRead({
        eventIds: (data.messages || []).map(message => message.id),
        drainedAll: view !== 'recent' && !data.counts?.messages_truncated,
        publicationsAtRead: publicationsDrained ? publicationsAtRead : [],
      });
    }
    if (!args?.peek && activeNativeBinding()?.child_agent_id && PARENT_AGENT_ID) {
      try {
        await sendFleetRequestAttempt('native-subagent-notification-ack', {
          parent_agent_id: PARENT_AGENT_ID,
          child_agent_id: activeNativeBinding().child_agent_id,
          event_ids: (data.messages || []).map(message => message.id),
        }, { deadlineMs: 5000 });
      } catch (e) {
        text += `\n\n⚠️ Parent fallback acknowledgement failed; these messages may be offered again: ${e.message}`;
      }
    }
    if (delivered) {
      if (text) delivered.content[0].text += text;
      return delivered;
    }
    return { content: formatInboxContent({ text, messages }) };
  }

  // ---- configuration ----
  if (name === 'configuration') {
    if (!activeAgentId()) return { content: [{ type: 'text', text: 'No session ID detected.' }], isError: true };
    if (args.project) {
      return { content: [{ type: 'text', text: 'Document preamble configuration requires the full document MCP surface.' }], isError: true };
    }
    const agent = typeof args?.agent === 'string' && args.agent.trim() ? args.agent.trim() : activeAgentId();
    const changes = [];
    try {
      if (args.status != null || args.tag != null) {
        if (agent !== activeAgentId()) return { content: [{ type: 'text', text: 'Notification status can only be set for the calling agent.' }], isError: true };
        const status = validateInboxStatus(args.status);
        if (!status) return { content: [{ type: 'text', text: `Bad inbox status: ${args.status || '(missing)'}. Use one of: ${INBOX_STATUSES.join(', ')}.` }], isError: true };
        const tag = typeof args.tag === 'string' && args.tag.trim() ? args.tag.trim().slice(0, 80) : null;
        await mcpFleetTransport.durable('inbox-status', { agent: activeAgentId(), status, tag });
        changes.push(`status=${status}${tag ? ` (${tag})` : ''}`);
      }
      if (args.channel != null) {
        const channel = validateDeliveryChannel(args.channel);
        if (!channel) return { content: [{ type: 'text', text: `Bad delivery channel: ${args.channel}. Use one of: ${DELIVERY_CHANNELS.join(', ')}.` }], isError: true };
        const data = await mcpFleetTransport.durable('delivery-channel', { caller: activeAgentId(), agent, channel });
        if (data?.error) return { content: [{ type: 'text', text: `Could not set delivery channel: ${data.error}` }], isError: true };
        changes.push(`channel=${channel}`);
      }
      if (!changes.length) return { content: [{ type: 'text', text: 'Pass status/tag and/or channel.' }], isError: true };
      return { content: [{ type: 'text', text: `Configuration updated for ${agent}: ${changes.join(', ')}.` }] };
    } catch (e) {
      return { content: [{ type: 'text', text: `Configuration failed: ${e.message}` }], isError: true };
    }
  }

  // ---- lifecycle ----
  if (name === 'lifecycle') {
    try {
      const transportType = {
        wake: 'spawn',
        hibernate: 'hibernate-session',
        kill: 'kill-session',
        reanimate: 'reanimate',
      }[args.action];
      // A wake waits for the daemon's own result: the relay otherwise acks
      // before the wake has run, and the terminal read below would show the
      // agent as it was before it.
      const startedAt = Date.now();
      // A wake's terminal read, inside what is left of the call's budget.
      const budgetNote = () => `terminal not read: time budget (${Math.round((Date.now() - startedAt) / 1000)}s of ${Math.round(LIFECYCLE_WAKE_DEADLINE_MS / 1000)}s used). To look, say: terminal(agent: "${args.agent}")`;
      const readWakePane = async () => {
        const remainingMs = LIFECYCLE_WAKE_DEADLINE_MS - (Date.now() - startedAt);
        if (remainingMs < LIFECYCLE_WAKE_PANE_MIN_MS) return { ok: false, budget: true };
        const pane = await capturePaneText(args.agent, 60, { timeoutMs: remainingMs });
        if (!pane.ok && Date.now() - startedAt >= LIFECYCLE_WAKE_DEADLINE_MS - 50) return { ok: false, budget: true };
        return pane;
      };
      const payload = args.action === 'wake' ? { agent: args.agent, fresh: false, await_ready: true } : { agent: args.agent };
      const data = await mcpFleetTransport.durable(transportType, payload, args.action === 'wake' ? { deadlineMs: LIFECYCLE_WAKE_DEADLINE_MS } : {});
      const label = data.agent || data.agent_id || args.agent;
      if (data.queued) {
        return {
          content: [{ type: 'text', text: `Lifecycle ${args.action} for ${label} is queued; completion is unconfirmed as of ${new Date().toISOString()}.\noperation_id: ${data.operation_id}\nThe durable transport has not returned the handler's result. It will retry under this operation id and the action may execute later. Do not re-send.` }],
          isError: true,
        };
      }
      if (data.status === 'pending' && data.outcome_by_message) {
        return {
          content: [{ type: 'text', text: `Lifecycle wake for ${args.agent} is still running; completion is unconfirmed as of ${new Date().toISOString()}.\noperation_id: ${data.operation_id} · mailbox: ${data.mailbox_id}\nWhen the wake settles, fleet:tlda will try to message you the outcome. That message is best effort: it is lost if the server restarts first, or if writing it fails (logged on the server, not retried). Do not re-send.` }],
          isError: true,
        };
      }
      // A Claude cloud agent has no terminal: its wake is a turn queued into
      // its session, and the queue's answer is the whole result.
      if (data.channel === 'claude-cloud-cli') {
        return data.ok
          ? { content: [{ type: 'text', text: `wake ${label}: a turn was queued into cloud session ${data.dispatch?.sessionId || '(unknown)'} (${data.status}${data.dispatch?.duplicate ? ', already queued for this message' : ''}); it is not delivered until that session runs it.` }] }
          : { content: [{ type: 'text', text: `Lifecycle wake failed: ${data.error}` }], isError: true };
      }
      if (data.error) {
        // A wake that did not work is where the reader must be shown the
        // terminal rather than handed a symptom name and left to go looking.
        const failedPane = args.action === 'wake' ? await readWakePane() : await capturePaneText(args.agent, 60);
        return {
          content: [{
            type: 'text',
            text: failedPane.ok
              ? `Lifecycle ${args.action} failed: ${data.error}\n\n${observedTerminalReport(label, failedPane.text)}`
              : failedPane.budget
                ? `Lifecycle ${args.action} failed: ${data.error}\n${budgetNote()}`
                : `Lifecycle ${args.action} failed: ${data.error}\nI could not read ${label}'s terminal to show you why: ${failedPane.error}`,
          }],
          isError: true,
        };
      }
      // `wake` used to answer `wake <name>.` whatever it found -- including an
      // agent with a live process that had never produced a turn, which is the
      // report that stopped people looking. Show the terminal.
      if (args.action !== 'wake') {
        const absent = data.already_unavailable ? ' The daemon confirmed the session was already absent.' : '';
        return { content: [{ type: 'text', text: `${args.action} ${label}.${absent}` }] };
      }
      // A wake starts the process and carries no mail: the agent's MCP tells it
      // about its unread mail once Claude has listed the tools, and each
      // message's own delivery state says when it was heard
      // (docs/notifications-and-liveness.md).
      const started = `\n${wakeStartedLine(label, data)}`;
      const pane = await readWakePane();
      if (pane.budget) {
        return { content: [{ type: 'text', text: `wake ${label}.${started}\n\n${budgetNote()}` }] };
      }
      if (!pane.ok) {
        // The wake RPC answered, but without the terminal there is no evidence
        // the agent is actually up -- answering `wake <name>.` here is what
        // told a chief an agent was reachable when the wake had timed out.
        // Unverified is a failure for the caller, so it carries isError.
        return {
          content: [{
            type: 'text',
            text: `Lifecycle wake unverified: I could not read ${label}'s terminal to confirm the wake: ${pane.error}\nDo not treat ${label} as reachable -- the wake itself may never have launched.`,
          }],
          isError: true,
        };
      }
      return {
        content: [{
          type: 'text',
          text: `wake ${label}.${started}\n\n${observedTerminalReport(label, pane.text)}`,
        }],
      };
    } catch (e) {
      return { content: [{ type: 'text', text: `Lifecycle ${args.action} failed: ${e.message}` }], isError: true };
    }
  }

  // ---- get_refs ----
  if (name === 'get_refs') {
    const refsFile = `${os.homedir()}/.claude/references.json`;
    let refs = [];
    try { refs = JSON.parse(fs.readFileSync(refsFile, 'utf8')); } catch (e) {
      if (e.code !== 'ENOENT') process.stderr.write(`[fleet] refs file read failed: ${e.message}\n`);
    }
    if (refs.length === 0) {
      return { content: [{ type: 'text', text: 'No references pinned.' }] };
    }
    const lines = refs.map(r => {
      const parts = [`[${r.type}] ${r.label}`];
      if (r.note) parts.push(r.note);
      if (r.type === 'file') parts.push(r.path);
      if (r.type === 'conversation') parts.push(`${r.project} / ${r.sessionId?.slice(0, 8)} lines ${r.startLine}-${r.endLine}`);
      if (r.preview) parts.push(r.preview);
      return parts.join('\n  ');
    });
    return { content: [{ type: 'text', text: `${refs.length} reference(s):\n\n${lines.join('\n\n')}` }] };
  }

  // ==== Search & History ====

  // ---- search ----
  if (name === 'search') {
    if (!activeAgentId()) return { content: [{ type: 'text', text: 'Not logged in. Call login() first.' }], isError: true };
    const rawQuery = args.query;
    if (!rawQuery || rawQuery.length < 2) {
      return { content: [{ type: 'text', text: 'Query must be at least 2 characters.' }], isError: true };
    }

    let parsedSearch;
    let searchFilters;
    try {
      // The browser search box's grammar, exactly: a bare space between two
      // filter terms is the `&` the expression requires. MCP used to parse
      // strictly and refuse what the box accepted -- `from:skip search
      // type:chat` worked typed into the box and failed here with
      // "juxtaposition is not valid syntax", 94 refusals across 48 agents --
      // so the same string had two answers depending on where it was typed.
      // The header below says how the query was read whenever an `&` was
      // supplied, which is what the box shows by ghosting it.
      parsedSearch = parseSearchQuery(rawQuery, { agentSelector: args.agent || null, autoConjoin: true });
      searchFilters = buildFleetSearchFilters(parsedSearch.filters);
    } catch (e) {
      // Counted separately from other rejections. Every search API a model has
      // met does tacit AND, so the rate of this one — and whether the same
      // caller's next query carries the `&` — is the evidence for whether the
      // strict grammar survives. A generic failure count cannot answer that.
      if (e.reason === 'juxtaposition') {
        logEvent({
          type: 'search_rejected',
          reason: 'juxtaposition',
          from: activeAgentId() || 'unknown',
          query: rawQuery,
          suggestion: e.suggestion,
        });
      }
      return { content: [{ type: 'text', text: `Search failed: ${e.message}` }], isError: true };
    }
    const query = parsedSearch.query;
    let sinceTs, beforeTs;
    try {
      sinceTs = parseTimestamp(args.since) || searchFilters.since || undefined;
      beforeTs = parseTimestamp(args.before) || searchFilters.before || undefined;
    } catch (e) {
      if (e.name !== 'TimeBoundError') throw e;
      return { content: [{ type: 'text', text: `Search failed: ${e.message}` }], isError: true };
    }
    const isBoundedSearch = !!(sinceTs && beforeTs);
    const limit = isBoundedSearch ? Math.min(args.limit || 500, 500) : Math.min(args.limit || 20, 100);
    // `cursor` continues a RANKED page: it is how many of the best matches
    // earlier pages already showed. A time-ordered read continues with
    // since/before instead, and its footer names the exact value.
    const SEARCH_RANKED_REACH = 500;
    const offset = args.cursor === undefined || args.cursor === null || args.cursor === '' ? 0 : Number(args.cursor);
    if (!Number.isSafeInteger(offset) || offset < 0) {
      return { content: [{ type: 'text', text: `Search failed: cursor must be the whole number a previous page's footer gave; received ${JSON.stringify(args.cursor)}.` }], isError: true };
    }
    if (offset > 0 && !query) {
      return { content: [{ type: 'text', text: `Search failed: cursor continues a ranked text search, and "${rawQuery}" has no search text, so its results are ordered by time. Continue it with the since: or before: value its previous page's footer gave.` }], isError: true };
    }
    if (offset >= SEARCH_RANKED_REACH) {
      return { content: [{ type: 'text', text: `Search failed: ranked results are read ${SEARCH_RANKED_REACH} deep, and cursor ${offset} is past that. Narrow the query with since:/before: or more terms to reach matches that rank below the first ${SEARCH_RANKED_REACH}.` }], isError: true };
    }
    const fetchLimit = Math.min(offset + limit, SEARCH_RANKED_REACH);
    const contextWindow = Math.min(Math.max(args.context || 0, 0), 20);

    // Query the server's unified search (fleet events + session JSONL text)
    let results = [];
    let contextMap = {};
    let unresolvedNames = [];
    let fetchedCount = 0;
    let pageKept = null;
    let autoWindowSince = null;
    try {
      // One search, not two: the handler derives context timestamps from its
      // own page when context_window arrives without explicit
      // context_timestamps, so the context comes back with this call.
      // The payload the browser search box sends (FleetSearchShape): every
      // field buildFleetSearchFilters produced, and a filter-only query read
      // as history. This used to pick a subset -- no agentResolve, no natural
      // agent query, no history flag -- so a string the box answered one way
      // was answered another way here even once both parsed it.
      const searchParams = {
        ...searchFilters,
        query,
        limit: fetchLimit,
        me: activeAgentId(),
        role: args.role || searchFilters.role || undefined,
        since: sinceTs,
        before: beforeTs,
        project: args.project || searchFilters.project,
        historyOnly: !query,
        context_window: contextWindow > 0 ? contextWindow : undefined,
      };
      const data = await mcpFleetTransport.ephemeral('fleet-search', searchParams);
      results = data?.results || [];
      fetchedCount = results.length;
      if (offset > 0) results = results.slice(offset, offset + limit);
      pageKept = data?.page?.kept || (query ? 'rank' : null);
      autoWindowSince = data?.page?.autoWindowSince || data?.autoWindowSince || null;
      // A bare word is TRIED as an agent name the way the box tries it
      // (naturalAgentQueries); that it names nobody only means it was text.
      const guessedNames = new Set(searchFilters.naturalAgentQueries || []);
      unresolvedNames = (data?.unresolvedNames || []).filter(name => !guessedNames.has(name));
      contextMap = data?.context || {};
    } catch (e) {
      return { content: [{ type: 'text', text: `Search failed: ${e.message}` }], isError: true };
    }

    // A name that matches no agent can only ever return zero rows, and zero rows
    // reads as "nothing was said" rather than "nobody is called that". Say which
    // name failed, whether or not the rest of the query found anything.
    //
    // A status label is a different failure and must not be reported as this
    // one. `awake` matches 16 agents in `roster(filter:)` and 0 here, so
    // "matches no agent" is false — it reads as "nobody is called that" when the
    // truth is "this surface does not implement it", and it sends the reader off
    // to check a spelling that was right.
    //
    // Note what this deliberately does NOT do: resolve it against who is awake
    // NOW. Search asks about history, so `from:awake` means "messages from
    // agents who WERE awake", and answering from current status would make the
    // same query return different history depending on when it ran. That is
    // dynamic scope, which docs/identity-and-labeling.md rules out for labels,
    // and a pseudo-label is a label. The lexically correct answer is a span join
    // against `runtime_status_history` at each event's timestamp — that table is
    // spans, `from_ts`/`to_ts`, so the join is the same shape `label_history`
    // already uses. Until that exists, saying so is the honest answer; a
    // present-tense answer would be a wrong one that saved filters would then
    // depend on.
    const unresolvedStatusLabels = unresolvedNames.filter(n => PSEUDO_LABELS.includes(String(n).toLowerCase()));
    const unresolvedAgentNames = unresolvedNames.filter(n => !PSEUDO_LABELS.includes(String(n).toLowerCase()));
    const unresolvedParts = [];
    if (unresolvedAgentNames.length) {
      unresolvedParts.push(`${unresolvedAgentNames.map(n => `"${n}"`).join(', ')} ${unresolvedAgentNames.length > 1 ? 'match no agent' : 'matches no agent'} in environment "${activeEnvName()}" — that part of the filter can never match. Check the name, or use a fleet: id.${mistypedKeyHint(unresolvedAgentNames)}`);
    }
    if (unresolvedStatusLabels.length) {
      unresolvedParts.push(`${unresolvedStatusLabels.map(n => `"${n}"`).join(', ')} ${unresolvedStatusLabels.length > 1 ? 'are status labels' : 'is a status label'}, which search cannot filter on — it is not a spelling you can fix. Status is a property of a moment, and search reads history, so this needs "who held it then" rather than "who holds it now"; that is not implemented on this surface. roster(filter:) answers it for the present.`);
    }
    const unresolvedNote = unresolvedParts.join(' ');

    if (results.length === 0) {
      if (offset > 0 && autoWindowSince) {
        const nextArgs = { ...args, before: autoWindowSince, cursor: undefined };
        const parts = [];
        for (const key of ['query', 'agent', 'project', 'role', 'since', 'before', 'context', 'limit']) {
          if (nextArgs[key] !== undefined && nextArgs[key] !== null && nextArgs[key] !== '') parts.push(`${key}: ${JSON.stringify(nextArgs[key])}`);
        }
        return {
          content: [{
            type: 'text',
            text: `No more results past cursor ${offset} in the recent auto-window since ${autoWindowSince} for "${rawQuery}". older results: before ${autoWindowSince} — search({ ${parts.join(', ')} })`,
          }],
        };
      }
      if (unresolvedNote) {
        return { content: [{ type: 'text', text: `No results for "${rawQuery}". ${unresolvedNote}` }] };
      }
      const selector = args.agent || searchFilters.agent || searchFilters.agentResolve?.fragment || null;
      if (selector) {
        let agent = null;
        try { agent = await resolveAgent(selector); } catch { agent = null; }
        if (agent) {
          return {
            content: [{
              type: 'text',
              text: `No results for "${rawQuery}". Selector "${selector}" resolves to ${agent.id}, but no indexed fleet messages/session entries matched in environment "${activeEnvName()}". Pass env explicitly to search another environment.`,
            }],
          };
        }
      }
      return { content: [{ type: 'text', text: `No results for "${rawQuery}".` }] };
    }

    // Name-provenance tag: the name the agent held AT the event's time (period
    // name, server-resolved as `*Name`) paired with the durable fleet id, plus
    // `→now:X` when it has since rotated. The server owns name stamping; this
    // formatter must not load the full historical roster on every search.
    const tag = (id, periodName, nowName) => {
      if (!id) return '';
      const nm = periodName === undefined ? null : periodName;
      let s = `${nm || '(nameless)'} ${id}`;
      if (nowName != null && nowName !== nm) s += ` →now:${nowName}`;
      return s;
    };

    // Same `M/D h:mm AM/PM` shape as before, but pinned to the display zone and
    // labelled with it. The getHours()/getMinutes() version read whatever zone
    // this process happened to be in, which is UTC on a Fly-hosted agent box.
    const fmtTs = (ts) => {
      if (!ts) return '';
      const d = new Date(ts);
      if (Number.isNaN(d.getTime())) return '';
      const p = {};
      for (const part of new Intl.DateTimeFormat('en-US', {
        month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit',
        ...displayZoneOptions(),
      }).formatToParts(d)) p[part.type] = part.value;
      return `${p.month}/${p.day} ${p.hour}:${p.minute} ${p.dayPeriod} ${p.timeZoneName}`;
    };

    // A send carries a recipient LIST, so the direction line renders every
    // recipient — each with the name it ACTUALLY held when the message was
    // sent, the same provenance `from` already gets. `stampNames` on the server
    // resolves one per recipient into `toNames` / `toNamesNow`, parallel to
    // `recipients`; this reads them instead of dropping them, which is why a
    // recipient used to render as a bare durable id.
    //
    // A row with no stamps falls through `tag`'s current-roster lookup. Every
    // row reaching here is stamped (both the results and the context windows),
    // so that path is a floor, not a mode.
    const fmtRecipients = (recipients, atNames, nowNames) =>
      (recipients || []).map((id, i) => tag(id, atNames?.[i], nowNames?.[i])).join(', ');

    const fmtCtxMsg = (c) => {
      const cFrom = tag(c.from_id || c.from, c.fromName, c.fromNameNow);
      const cTo = fmtRecipients(c.recipients, c.toNames, c.toNamesNow);
      const cDir = cTo ? `${cFrom} → ${cTo}` : cFrom;
      const text = (c.text || '').length > 300 ? c.text.slice(0, 300) + '...' : (c.text || '');
      return `  [${fmtTs(c.timestamp)}] ${cDir}: ${text}`;
    };

    const parseEventMetadata = (metadata) => {
      if (!metadata) return {};
      if (typeof metadata === 'object') return metadata;
      if (typeof metadata === 'string') {
        try { return JSON.parse(metadata) || {}; } catch { return {}; }
      }
      return {};
    };

    const compactForSearch = (value, max = 600) => {
      if (value == null || value === '') return '';
      const text = typeof value === 'string' ? value : JSON.stringify(value);
      return text.length > max ? `${text.slice(0, max)}... [truncated ${text.length - max} chars]` : text;
    };

    const indentForSearch = (value, prefix = '  ') =>
      String(value).split('\n').map(line => `${prefix}${line}`).join('\n');

    const formatActivityForSearch = (r, fallbackSnippet) => {
      const metadata = parseEventMetadata(r.metadata);
      const tool = metadata.tool || r.text || fallbackSnippet || 'activity';
      if (tool === '_text') return r.text || metadata.arg || fallbackSnippet || '';

      const description = metadata.input?.description || metadata.description || '';
      let arg = '';
      if (metadata.arg != null && metadata.arg !== '') arg = compactForSearch(metadata.arg);
      else if (metadata.input?.command) arg = compactForSearch(metadata.input.command);
      else if (metadata.input != null) arg = compactForSearch(metadata.input);

      const lines = [`[activity${r.id ? ` #${r.id}` : ''}] ${tool}${description ? ` — ${description}` : ''}`];
      if (arg) lines.push(indentForSearch(arg));
      if (metadata.prettyResult) {
        lines.push('  result:');
        lines.push(indentPrettyResult(compactPrettyResult(metadata.prettyResult, 600), '    '));
      }
      return lines.join('\n');
    };

    const formatProjectAgentForSearch = (r) => {
      const row = r.agent_id ? r : r.projectActivityRow || {};
      const agent = tag(row.agent_id, row.friendly_name, row.friendly_name);
      const status = row.status?.dead ? 'dead/hibernated' : 'current/live';
      const lines = [
        `${agent}`,
        `  cwd: ${row.cwd || '(unknown)'}`,
        `  project: ${row.project || '(unknown)'}`,
        `  status: ${status}`,
        `  last relevant: ${row.latest_relevant_at ? `${fmtTs(row.latest_relevant_at)} (${row.latest_relevant_at})` : '(none indexed)'}`,
        `  source: ${row.latest_activity?.source || 'agent_seat'}${row.latest_activity?.type ? ` / ${row.latest_activity.type}` : ''}${row.latest_activity?.event_id ? ` #${row.latest_activity.event_id}` : ''}`,
        `  thread: ${row.thread?.query || `thread(agent: "${row.agent_id}")`}`,
      ];
      if (row.latest_activity?.session_id) lines.push(`  session: ${row.latest_activity.session_id}`);
      const summary = (row.latest_activity?.summary || '').trim();
      if (summary) lines.push(`  activity: ${summary.length > 240 ? `${summary.slice(0, 240)}...` : summary}`);
      return lines.join('\n');
    };

    // The ids this query named outright, with `id:`. Those rows render WHOLE.
    // An id is a reference and dereferencing one to a 40-token excerpt is not a
    // dereference — you asked for that message, not for the part of it a
    // snippetter chose. The full text is already on the wire (`r.text`); every
    // other row still snippets, because a text query is a search and its result
    // is where the words matched. Measured 2026-08-19: the browser's search
    // already renders `r.text ?? r.snippet`, so this is the surface that was
    // dropping it.
    const namedMessageIds = new Set(parsedSearch.filters.messageIds || []);
    const formatted = results.map(r => {
      const whole = r.source === 'fleet' && namedMessageIds.has(Number(r.id));
      const snippet = whole
        ? (r.text || r.snippet || '')
        : (r.snippet || '').replace(/⟨⟨/g, '**').replace(/⟩⟩/g, '**');

      if (r.source === 'fleet') {
        if (r.type === 'project_agent') {
          return { timestamp: r.timestamp, text: formatProjectAgentForSearch(r) };
        }
        const from = tag(r.from, r.fromName, r.fromNameNow);
        const to = fmtRecipients(r.recipients, r.toNames, r.toNamesNow);
        const direction = to ? `${from} → ${to}` : from;
        const display = r.type === 'activity' ? formatActivityForSearch(r, snippet) : snippet;
        let text;
        if (contextWindow > 0 && r.timestamp && contextMap[r.timestamp]) {
          const ctx = contextMap[r.timestamp];
          const matchLine = `  [${fmtTs(r.timestamp)}] ${direction}: ${display.replace(/\n/g, '\n    ')}  ← MATCH`;
          text = `=== Match ===\n${ctx.before.map(fmtCtxMsg).join('\n')}`;
          if (ctx.before.length > 0) text += '\n';
          text += matchLine;
          if (ctx.after.length > 0) text += '\n' + ctx.after.map(fmtCtxMsg).join('\n');
        } else {
          const parts = [];
          if (r.timestamp) parts.push(new Date(r.timestamp).toLocaleString(undefined, displayZoneOptions()));
          parts.push(`[fleet] [${r.type}] ${direction}${searchFilters.eventType === 'task' && r.task_id ? ` · task ${r.task_id} — thread(task_id: "${r.task_id}")` : ''}`);
          parts.push(display);
          text = parts.join(' | ');
        }
        // Retrieval stays lazy: history names the evidence (same describe
        // line inbox and thread print) without hydrating it. The reader
        // hydrates through thread(message_id) / hydrate.
        if (r.type !== 'project_agent') {
          const md = parseEventMetadata(r.metadata);
          if (Array.isArray(md.inline_attachments)) {
            const descs = md.inline_attachments
              .filter(isImageAttachment)
              .map(a => describeImageAttachment(a));
            if (descs.length) text += `\n${descs.join('\n')}`;
          }
        }
        return { timestamp: r.timestamp, text };
      } else if (r.source === 'project') {
        // Project document content. It has no role and no agent, so the session
        // branch below rendered it as `[session] [undefined] ` — a row that
        // named neither what it was nor where it came from.
        const where = [r.project, r.page ? `page ${r.page}` : '', r.file || r.label || '']
          .filter(Boolean).join(' · ');
        const parts = [];
        if (r.timestamp) parts.push(new Date(r.timestamp).toLocaleString(undefined, displayZoneOptions()));
        if (r.versionStatus) {
          // A `type:document` row: whether the place is in the current version
          // or which version it left in, and the version that last held it.
          const status = r.versionStatus === 'removed'
            ? `REMOVED in ${r.removedIn?.hash ? r.removedIn.hash.slice(0, 7) : 'an unindexed version'}`
            : 'NOW';
          const pinned = r.historyUrl || (r.lastVersion?.hash ? `version ${r.lastVersion.hash.slice(0, 7)}` : 'not yet in the version index');
          parts.push(`[document · ${status}] ${where}${r.line ? `:${r.line}` : ''}`);
          parts.push(snippet);
          parts.push(pinned);
          return { timestamp: r.timestamp, text: parts.join(' | ') };
        }
        parts.push(`[document] ${where}`);
        parts.push(snippet);
        return { timestamp: r.timestamp, text: parts.join(' | ') };
      } else {
        // session source
        const agentName = tag(r.agentId, r.agentName, r.agentNameNow) || r.agentId || '';
        const parts = [];
        if (r.timestamp) parts.push(new Date(r.timestamp).toLocaleString(undefined, displayZoneOptions()));
        parts.push(`[session] [${r.role}] ${agentName}`);
        parts.push(snippet);
        return { timestamp: r.timestamp, text: parts.join(' | ') };
      }
    });


    // Log search event
    const filters = [];
    if (args.agent) filters.push(`agent=${args.agent}`);
    if (args.role || searchFilters.role) filters.push(`role=${args.role || searchFilters.role}`);
    if (searchFilters.filterExpression) filters.push(`filter=${searchFilters.filterExpression}`);
    if (searchFilters.eventType) filters.push(`type=${searchFilters.eventType}`);
    if (searchFilters.cwd) filters.push(`cwd=${searchFilters.cwd}`);
    if (args.project || searchFilters.project) filters.push(`project=${args.project || searchFilters.project}`);
    if (sinceTs) filters.push(`since=${sinceTs}`);
    if (beforeTs) filters.push(`before=${beforeTs}`);
    if (contextWindow > 0) filters.push(`context=${contextWindow}`);
    logEvent({
      type: 'search',
      from: activeAgentId() || 'unknown',
      query: rawQuery,
      filters: filters.join(', '),
      resultCount: results.length,
      snippets: results.slice(0, 5).map(r => (r.snippet || '').replace(/⟨⟨/g, '').replace(/⟩⟩/g, '')),
    });

    const fleetCount = results.filter(r => r.source === 'fleet' && r.type !== 'project_agent').length;
    const sessionCount = results.filter(r => r.source === 'session').length;
    // Document rows are a third source. The tally covered only the two that
    // searchAll returns, so five printed document rows headed "0 fleet, 0 session".
    const documentCount = results.filter(r => r.source === 'project').length;
    const projectAgentCount = results.filter(r => r.type === 'project_agent').length;
    const sourceTally = [`${fleetCount} fleet`, `${sessionCount} session`];
    if (documentCount > 0) sourceTally.push(`${documentCount} document`);
    const taskCount = searchFilters.eventType === 'task' ? results.filter(r => r.task_id).length : 0;
    let header = projectAgentCount > 0 && projectAgentCount === results.length
      ? `${projectAgentCount} agent result${projectAgentCount === 1 ? '' : 's'} in chronological recency order`
      : taskCount > 0
        ? `${taskCount} task${taskCount === 1 ? '' : 's'}, one row each (its best match, or its newest event)`
        : `${results.length} results (${projectAgentCount > 0 ? `${projectAgentCount} agent, ` : ''}${sourceTally.join(', ')})`;
    if (sinceTs) header += ` — since ${sinceTs}`;
    else if (autoWindowSince) header += ` — since ${autoWindowSince} (auto-window)`;
    if (beforeTs) header += ` — before ${beforeTs}`;
    if (contextWindow > 0) header += ` — with ${contextWindow} context messages`;
    if (unresolvedNote) header += `\n⚠️ ${unresolvedNote}`;
    if (parsedSearch.explicitQuery && parsedSearch.explicitQuery !== rawQuery) header += `\nRead as: ${parsedSearch.explicitQuery}`;

    // Apply byte budget so Claude Code never truncates to a JSON file
    const SEARCH_MAX_BYTES = 25_000;
    const searchLines = [];
    let searchBytes = 0;
    let searchTruncated = false;
    for (const r of formatted) {
      const entryBytes = Buffer.byteLength(r.text + '\n\n', 'utf8');
      if (searchBytes + entryBytes > SEARCH_MAX_BYTES && searchLines.length > 0) {
        searchTruncated = true;
        break;
      }
      searchLines.push(r.text);
      searchBytes += entryBytes;
    }
    if (searchTruncated) {
      header += `\n⚠️ Showing ${searchLines.length} of ${formatted.length} fetched results; the footer says how to read the rest.`;
    }

    // Where the rest is, as a call the reader can make. Two things end a page
    // early -- the output budget above, which drops rows already fetched, and
    // the page limit -- and both continue the same way: from the last row
    // shown, at the end of the matches this page kept. The server says which
    // end that is (`page.kept`), because it depends on the read: a ranked text
    // search continues by rank (`cursor`), a history read that kept the newest
    // rows continues `before` its oldest shown row, and one that paged forward
    // from a bound continues `since` its newest. The boundary is widened by a
    // millisecond so rows sharing its timestamp are repeated rather than lost.
    const searchFooters = [];
    const pageHasMore = searchTruncated || fetchedCount >= offset + limit;
    const morePossible = pageHasMore || !!autoWindowSince;
    if (morePossible && results.length > 0) {
      const shown = formatted.slice(0, searchLines.length);
      const shownTimes = shown
        .filter((_, i) => results[i]?.type !== 'project_agent')
        .map(r => Date.parse(r.timestamp))
        .filter(Number.isFinite);
      const callWith = (overrides) => {
        const next = { ...args, ...overrides };
        const parts = [];
        for (const key of ['query', 'agent', 'project', 'role', 'since', 'before', 'context', 'limit', 'cursor']) {
          if (next[key] !== undefined && next[key] !== null && next[key] !== '') parts.push(`${key}: ${JSON.stringify(next[key])}`);
        }
        return `search({ ${parts.join(', ')} })`;
      };
      if (pageHasMore) {
        const why = searchTruncated
          ? `${formatted.length - searchLines.length} fetched result(s) were not shown: the ${SEARCH_MAX_BYTES / 1000}k output budget ran out.`
          : `This page is full (${limit}), so there may be more.`;
        let next = null;
        if (pageKept === 'rank') {
          const nextOffset = offset + searchLines.length;
          next = nextOffset < SEARCH_RANKED_REACH
            ? `The rest ranked lower for these terms. Next page: ${callWith({ cursor: String(nextOffset) })}`
            : `Ranked results are read ${SEARCH_RANKED_REACH} deep and this page reaches that; narrow with since:/before: or more terms for the rest.`;
        } else if (pageKept === 'oldest' && shownTimes.length) {
          const from = new Date(Math.max(...shownTimes) - 1).toISOString();
          next = `This page is the OLDEST matches in the window; the rest are newer. Next page: ${callWith({ since: from })} (the boundary row repeats).`;
        } else if (shownTimes.length) {
          const until = new Date(Math.min(...shownTimes) + 1).toISOString();
          // Not "the next page": an agent or pair read bounded by `before` alone
          // pages forward from the oldest row under it, while a read over the
          // whole store keeps the newest. The continuation's own footer says
          // which, and following those footers reaches every row.
          next = `This page is the NEWEST matches; the rest are older, and ${callWith({ before: until })} reads them (the boundary row repeats; its footer says which end it kept).`;
        }
        searchFooters.push(next ? `${why} ${next}` : why);
      }
      if (autoWindowSince) {
        searchFooters.push(
          `Windowed to recent matches since ${autoWindowSince} so a dense term does not scan the whole corpus; older results: before ${autoWindowSince} — ${callWith({ before: autoWindowSince, cursor: undefined })}`,
        );
      }
    }
    // Documents and tags are merged with chat rows by score and the page is cut
    // at the limit, so a page can come back as documents only. Say so: chat
    // matches may sit below the cut, and `type:chat` asks for them alone.
    if (query && results.length >= limit && results.every(r => r.source === 'project')) {
      searchFooters.push(
        `All ${results.length} results are documents. Chat matches for these terms may rank below this page; ` +
        `add type:chat to the query to search chat alone.`,
      );
    }
    const searchTail = searchFooters.length ? `\n\n⚠️ ${searchFooters.join('\n')}` : '';

    return { content: [{ type: 'text', text: `${header}\n\n${searchLines.join('\n\n')}${searchTail}` }] };
  }

  // ---- thread ----
  // With `output:` naming a file, read the whole range into it, as inbox drain
  // does: a file has no context budget, so one page per call is only cost.
  // Each page is this same read with `since` advanced; a message on a page
  // boundary can come back on the next page and is written once.
  if (name === 'thread' && context.deliverToolOutput && !context.threadPage && !args.task_id && !args.message_id) {
    const seen = new Set();
    const entries = [];
    let first = null;
    let since = args.since;
    let pages = 0;
    let stopped = null;
    for (;;) {
      const page = {};
      const result = await handleFleetToolWithIdentity(name, { ...args, since }, { ...context, deliverToolOutput: undefined, threadPage: page });
      if (result.isError || !page.entries) return context.deliverToolOutput(result);
      pages += 1;
      first ??= page;
      const fresh = page.entries.filter(entry => !seen.has(entry.id));
      for (const entry of fresh) { seen.add(entry.id); entries.push(entry); }
      if (!page.next) break;
      if (!fresh.length) { stopped = `page ${pages} repeated messages already read, so the read is not advancing`; break; }
      if (entries.length >= THREAD_OUTPUT_MAX_MESSAGES) { stopped = `the ${THREAD_OUTPUT_MAX_MESSAGES}-message cap for one file was reached`; break; }
      since = page.next;
    }
    const last = entries[entries.length - 1];
    const tail = stopped
      ? `\n\n---\n\n⚠️ END OF PAGE, NOT END OF RANGE — ${stopped}. Continue with\n\`thread(${first.nextPageArg}, since: "${last.timestamp}"${first.untilHint}${first.envHint}, output: …)\``
      : '';
    const header = `${entries.length} messages across ${pages} page(s)${first.rangeStart && last ? ` (${first.rangeStart} → ${last.when})` : ''}${first.notes}`;
    return context.deliverToolOutput({ content: [
      { type: 'text', text: `${header}\n\n${entries.map(entry => entry.line).join('\n\n---\n\n')}${tail}` },
      ...entries.flatMap(entry => entry.images),
    ] });
  }

  if (name === 'thread') {
    const task = args.task_id
      ? (await mcpFleetTransport.ephemeral('task-by-id', { task_id: args.task_id }))?.task || null
      : null;
    const isTaskRead = !!(task && !args.message_id);
    const taskBudget = 25000 - (_activeToolEnv ? Buffer.byteLength(`Environment: ${activeEnvName()}\n`, 'utf8') : 0);
    const resolvedAgents = new Map();
    let filtered = [];
    let overflow = false;
    let threadUnresolvedNames = [];
    // Set when the caller asked for a bare `from:X`. That read is one party
    // talking to the whole fleet, and agents have acted on instructions in it
    // that were addressed to somebody else — so the result says so.
    let oneSidedName = null;
    // Set when the read is a two-party one — `agent: X`, or the `me <> X` it is
    // sugar for. An empty result there means the PAIR is empty, which is a fact
    // about the caller and X and not about X's history.
    let pairName = null;

    let resolvedSince, resolvedUntil, taskCursor;
    try {
      taskCursor = normalizeTaskThreadCursor(args.cursor);
      if (taskCursor && (!args.task_id || args.message_id)) throw new Error('A task continuation cursor requires task_id only.');
      if (args.brief_offset !== undefined) {
        if (!Number.isSafeInteger(args.brief_offset) || args.brief_offset < 0) throw new Error('brief_offset must be a non-negative integer byte offset.');
        if (!args.task_id || args.message_id || args.cursor) throw new Error('brief_offset requires task_id, without cursor or message_id.');
      }
      resolvedSince = parseTimestamp(args.since);
      resolvedUntil = parseTimestamp(args.until);
    } catch (e) {
      return { content: [{ type: 'text', text: `Thread failed: ${e.message}` }], isError: true };
    }
    // A time window bounds dates, not the number or size of its messages.
    // Use ordinary pagination for bounded reads too.
    // `limit` is the fleet-wide spelling for "at most N rows" (search, roster),
    // so a caller passing it to thread is following the convention, not making
    // something up. It used to be silently ignored here — `limit: 3` returned
    // the whole 200-row page — which is a supplied term not reaching the query.
    // Honoured as an alias; the documented `page_size` wins when both are given.
    const pageSize = args.page_size ?? args.limit ?? 200;
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > MAX_THREAD_PAGE_SIZE) {
      return { content: [{ type: 'text', text: `Thread failed: page_size must be an integer from 1 to ${MAX_THREAD_PAGE_SIZE}; received ${String(pageSize)}.` }], isError: true };
    }

    const parseEventMetadata = (metadata) => {
      if (!metadata) return {};
      if (typeof metadata === 'object') return metadata;
      if (typeof metadata === 'string') {
        try { return JSON.parse(metadata) || {}; } catch { return {}; }
      }
      return {};
    };

    // The one emitter, shared with the behavior-audit export, so the two
    // surfaces cannot drift in what they say about the same event. The limits
    // are this surface's: a thread reply has a byte budget shared with the
    // messages around it, which is why `full` is false here — the complete
    // `input` for every call would spend the budget on tool arguments and
    // deliver fewer messages. The export passes no limits and `full: true`.
    //
    // The id is gone from this line: the header now carries `activity#<id>`,
    // the canonical form that reads back through `message_id`. This printed
    // `#<id>` with a space, which is not that form, so leaving both would put
    // the id on the row twice in two notations, only one of which resolves.
    const formatActivityForThread = (e, metadata) =>
      eventBodyMarkdown({ ...e, metadata }, { limits: { arg: 1200, result: 1000 }, full: false });

    // One event row → one thread message. Every read that fills `filtered`
    // shapes rows identically, so a lookup by id renders exactly as the same
    // message does inside a conversation.
    const toThreadMessage = (e) => {
      const metadata = parseEventMetadata(e.metadata);
      const delegateDetails = e.type === 'delegate'
        ? [
            e.message || metadata.message || '',
            ...(Array.isArray(metadata.criteria) && metadata.criteria.length
              ? [`Success criteria:\n${metadata.criteria.map((criterion, index) => `${index + 1}. ${criterion}`).join('\n')}`]
              : []),
          ].filter(Boolean).join('\n\n')
        : '';
      const text = e.type === 'activity'
        ? formatActivityForThread(e, metadata)
        : e.type === 'delegate'
        ? `[DELEGATE] ${e.description || e.text || ''}${delegateDetails ? `\n${delegateDetails}` : ''}`
        : e.type === 'task_done'
        ? `[DONE] ${e.description || ''}`
        : e.text || e.message || '';
      return {
        id: e.id, type: e.type, metadata, task_id: e.task_id || null,
        from: e.from_id || e.from, recipients: e.recipients || [], text, timestamp: e.timestamp,
        fromName: e.fromName, fromNameNow: e.fromNameNow,
        // Per-recipient name-at-send, parallel to `recipients`. Dropping
        // these was what made a thread render its recipients against the
        // CURRENT roster while its senders carried their period names —
        // present-day names projected onto old messages, in the one surface
        // agents read history through.
        toNames: e.toNames, toNamesNow: e.toNamesNow,
      };
    };

    // Report the actual request that missed its deadline. A timeout alone
    // cannot establish whether the query, transport, or server caused it.
    const threadReadDeadlineError = ({ type, deadlineMs }) => new Error(
      `the thread read (${type}) did not come back within ${deadlineMs}ms. `
      + `Requested page_size ${pageSize}, since ${resolvedSince || '(unbounded)'}, until ${resolvedUntil || '(unbounded)'}. No query result was received.`,
    );

    const fetchEventsForTask = async (taskId) => {
      // Fetch one extra row so we can detect "there's more" without a COUNT.
      const params = {
        query: '',
        me: activeAgentId(),
        task_id: taskId,
        ...(taskCursor ? { task_cursor: taskCursor } : {}),
        historyOnly: true,
        eventOnly: true,
        limit: pageSize + 1,
      };
      if (resolvedSince) params.since = resolvedSince;
      if (resolvedUntil) params.before = resolvedUntil;
      applyThreadTypeFilter(params, args.types);
      const data = await mcpFleetTransport.ephemeral('fleet-search', params, { makeDeadlineError: threadReadDeadlineError });
      if (data == null) throw new Error(`No search reply was returned for task ${taskId}.`);
      // Server and MCP roll independently. An older receiver ignores task_id;
      // never render its global history as though it confirmed this task scope.
      if (data?.task_id !== taskId) throw new Error(`Task history scope was not confirmed: requested ${taskId}, server response task_id ${JSON.stringify(data?.task_id ?? null)}.`);
      if (taskCursor && JSON.stringify(data.task_cursor) !== JSON.stringify(taskCursor)) throw new Error('The receiving server did not confirm support for the task continuation cursor.');
      for (const e of (data.results || []).filter(r => r.source === 'fleet')) {
        filtered.push(toThreadMessage(e));
      }
    };

    const fetchEventsForFilter = async (filterExpression) => {
      // Fetch one extra row so we can detect "there's more" without a COUNT.
      const params = {
        query: '',
        // `me` in a filter resolves to the caller, so the caller has to say who
        // it is. Without this a `to:me` thread made the server throw for want of
        // an identity, and the throw was swallowed into "No messages found".
        me: activeAgentId(),
        limit: pageSize + 1,
        filterExpression,
        historyOnly: true,
        eventOnly: true,
      };
      if (resolvedSince) params.since = resolvedSince;
      if (resolvedUntil) params.before = resolvedUntil;
      applyThreadTypeFilter(params, args.types);
      const data = await mcpFleetTransport.ephemeral('fleet-search', params, { makeDeadlineError: threadReadDeadlineError });
      if (!data) return;
      threadUnresolvedNames = data.unresolvedNames || [];
      for (const e of (data.results || []).filter(r => r.source === 'fleet')) {
        if (args.types?.length > 1 && !args.types.includes(e.type)) continue;
        filtered.push(toThreadMessage(e));
      }
    };

    let primaryId = null;
    // A message_id read names one message the caller pointed at, so it
    // hydrates attached images by default (bounded to one message).
    let isMessageIdRead = false;
    if (args.message_id !== undefined && args.message_id !== null && args.message_id !== '') {
      // The id is handed out everywhere and accepted nowhere: `id:2923649` in
      // inbox(), the number chat() returns, what approval_id and amend_id take.
      // Reading one back is what makes it a reference rather than a decoration.
      // The canonical `chat#<id>` form is the same reference wearing the
      // presentation syntax chips use, so it resolves here too.
      const raw = String(args.message_id).trim();
      const canonical = parseCanonicalEventReference(raw);
      const messageId = canonical ? canonical.id : Number(raw);
      if (!Number.isSafeInteger(messageId) || messageId <= 0) {
        return {
          content: [{ type: 'text', text: `"${raw}" is not a message id. Pass the number an id: prefix carries (e.g. 2923649), or its canonical form (e.g. chat#2923649).` }],
          isError: true,
        };
      }
      let event;
      try {
        event = (await mcpFleetTransport.ephemeral('event-by-id', { event_id: messageId }))?.event || null;
      } catch (e) {
        // Same rule as the filter read below: a failed fetch is not an absent
        // message, and reporting it as one is how a server error reaches the
        // caller disguised as an answer.
        process.stderr.write(`[fleet] thread message_id fetch failed: ${e.message}\n`);
        return { content: [{ type: 'text', text: `Message lookup failed: ${e.message}` }], isError: true };
      }
      if (!event) {
        return {
          content: [{ type: 'text', text: `No message ${messageId} in environment "${activeEnvName()}". Ids are per-environment — pass env explicitly to read another one.` }],
          isError: true,
        };
      }
      // A bare or `event#` id names no type, so any type answers it.
      if (canonical?.type && event.type !== canonical.type) {
        return {
          content: [{ type: 'text', text: `${raw} does not exist: message ${messageId} is a ${event.type}, not a ${canonical.type}. Read it as ${event.type}#${messageId}, or pass the bare id.` }],
          isError: true,
        };
      }
      filtered.push(toThreadMessage(event));
      primaryId = event.from_id || event.from || null;
      isMessageIdRead = true;
    } else if (args.task_id) {
      if (!task) {
        return { content: [{ type: 'text', text: `Task ${args.task_id} not found.` }], isError: true };
      }
      let taskAgent = null;
      try {
        taskAgent = await resolveAgent(task.agent);
      } catch (e) {
        return { content: [{ type: 'text', text: e.message }], isError: true };
      }
      if (taskAgent) resolvedAgents.set(taskAgent.id, taskAgent);
      primaryId = taskAgent?.id || task.agent;
      try { await fetchEventsForTask(args.task_id); } catch (e) {
        process.stderr.write(`[fleet] thread DB fetch failed: ${e.message}\n`);
        return { content: [{ type: 'text', text: `Thread read failed: ${e.message}` }], isError: true };
      }
    } else if (args.agent || args.filter) {
      // Reject Claude Code session UUIDs (8-4-4-4-12 hex). These are an
      // internal Claude Code identifier and have no place in fleet — the
      // primary key for agents is the agent name or fleet:UUID. Catching
      // them with a specific error stops agents from inventing workarounds
      // (raw JSONL reads, search misuse) when "Agent not found" looks
      // ambiguous.
      const SESSION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if (args.agent && SESSION_UUID.test(args.agent)) {
        return {
          content: [{
            type: 'text',
            text: `"${args.agent}" looks like a Claude Code session UUID. Session IDs are not accepted in fleet — use the agent identifier (name like "pb" or "fleet:UUID"). If you don't know which agent ran a session, look at the JSONL's first message or use roster.`,
          }],
          isError: true,
        };
      }
      try {
        if (args.agent) {
          // `agent:` is sugar for `filter: "me <> X"` and nothing else — the
          // same expression, through the same query. Resolving it to an id here
          // and querying THAT was a second path: an id names one agent, so a
          // name that has since been handed on reached only its current holder,
          // and the two arguments answered differently for the same selector.
          // The resolve stays for the display name and the provenance trail.
          const agent = await resolveAgent(args.agent).catch(() => null);
          if (agent) { resolvedAgents.set(agent.id, agent); primaryId = agent.id; }
          pairName = args.agent;
          await fetchEventsForFilter(normalizeThreadFilterExpression(`me <> ${args.agent}`));
        } else {
          const rawThreadFilter = args.filter;
          let filterExpression;
          try {
            filterExpression = normalizeThreadFilterExpression(rawThreadFilter);
          } catch (e) {
            return { content: [{ type: 'text', text: `Bad thread filter "${rawThreadFilter}": ${e.message}` }], isError: true };
          }
          if (!filterExpression) {
            return { content: [{ type: 'text', text: `thread filter "${rawThreadFilter}" did not produce a message filter. Use agent:name, from:name, to:name, or the agent argument.` }], isError: true };
          }
          // A bare `from:X` is one agent talking to the whole fleet, which is
          // almost never what a thread means — agents have acted on instructions
          // in it that were addressed to somebody else. That is a reason to SAY
          // SO, not a reason to answer a different question: this used to rewrite
          // the expression to `me <> X`, which is an implicit `to:me` the caller
          // never wrote. Skip, 2026-08-18: "`to:me` is not supposed to be
          // implicit when you use `filter`". For a freshly minted caller that
          // rewrite returns zero for every X, and a zero reads as a quiet world
          // rather than as a narrowed query — which is how a full day of an
          // agent's work was reported as never having happened.
          //
          // The warning below the header stays. Presentation may differ from
          // `search`; scope may not.
          const bareFrom = /^\s*from:\s*([^\s&|!()]+)\s*$/.exec(filterExpression);
          if (bareFrom && bareFrom[1] !== 'me') oneSidedName = bareFrom[1];
          // `filter: "me <> X"` is the expression `agent: X` compiles to, so an
          // empty result there is the same absent pair and gets the same
          // sentence. Written here rather than only on the `agent:` branch
          // because the defect is the reading, not the argument name.
          const barePair = /^\s*([^\s&|!()]+)\s*<>\s*([^\s&|!()]+)\s*$/.exec(filterExpression);
          if (barePair) {
            const [, left, right] = barePair;
            if (left === 'me' && right !== 'me') pairName = right;
            else if (right === 'me' && left !== 'me') pairName = left;
          }
          await fetchEventsForFilter(filterExpression);
        }
      } catch (e) {
        // A failed fetch is not an empty history. Logging it to stderr and
        // falling through printed "No messages found", which is how a server
        // error reached the caller disguised as an answer.
        process.stderr.write(`[fleet] thread fetch failed: ${e.message}\n`);
        return { content: [{ type: 'text', text: `Thread read failed: ${e.message}` }], isError: true };
      }
    } else {
      return { content: [{ type: 'text', text: 'Provide agent, filter, task_id, or message_id.' }], isError: true };
    }

    // Sort by time and deduplicate (server already filters by since/until)
    filtered.sort((a, b) => (a.timestamp ?? '').localeCompare(b.timestamp ?? '') || (isTaskRead ? a.id - b.id : 0));
    const seen = new Set();
    filtered = filtered.filter(m => {
      const key = m.id != null ? `id:${m.id}` : `${m.timestamp}|${m.from}|${m.type || ''}|${(m.text ?? '')}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    for (const m of filtered) {
      for (const id of [m.from, ...m.recipients]) {
        if (!id || resolvedAgents.has(id)) continue;
        const agent = await resolveAgent(id).catch(() => null);
        if (agent) resolvedAgents.set(agent.id, agent);
      }
    }
    if (!primaryId && args.agent) {
      const first = filtered.find(m => m.from || m.recipients.length);
      primaryId = first?.from || first?.recipients[0] || null;
    }

    if (filtered.length === 0) {
      if (isTaskRead) return { content: [{ type: 'text', text: formatTaskThreadPage({ task, args, rows: [], env: activeEnvName(), since: resolvedSince, until: resolvedUntil, budget: taskBudget }) }] };
      // Same rule as search: a name nothing answers to must not read as an
      // empty history.
      if (threadUnresolvedNames.length) {
        // And the same exception: a status label is not a misspelt agent, so it
        // must not be reported as one here either. See the note in `search`.
        const statusLabels = threadUnresolvedNames.filter(n => PSEUDO_LABELS.includes(String(n).toLowerCase()));
        const agentNames = threadUnresolvedNames.filter(n => !PSEUDO_LABELS.includes(String(n).toLowerCase()));
        const parts = [];
        if (agentNames.length) {
          const names = agentNames.map(n => `"${n}"`).join(', ');
          parts.push(`${names} ${agentNames.length > 1 ? 'match no agent' : 'matches no agent'} in environment "${activeEnvName()}" — that part of the filter can never match. Check the name, or use a fleet: id.${mistypedKeyHint(agentNames)}`);
        }
        if (statusLabels.length) {
          const names = statusLabels.map(n => `"${n}"`).join(', ');
          parts.push(`${names} ${statusLabels.length > 1 ? 'are status labels' : 'is a status label'}, which thread cannot filter on — it is not a spelling you can fix. Status is a property of a moment and this reads history; roster(filter:) answers it for the present.`);
        }
        return { content: [{ type: 'text', text: `No messages found. ${parts.join(' ')}` }] };
      }
      // An empty two-party read used to print "no indexed fleet messages were
      // found", which describes an absent CORPUS when the truth is an absent
      // PAIR — so four agents whose history is fully indexed were reported to
      // Skip as visibility-unavailable. The result is right; only the sentence
      // was wrong. Say which of the two it is, and name the route to that
      // agent's wider traffic, the way the `from:` note on the sibling path
      // names the route back to the pair.
      if (pairName) {
        const resolvedTo = primaryId ? ` (${primaryId})` : '';
        // A bounded read that finds nothing found nothing IN THE WINDOW. The
        // sentence below asserts the pair never exchanged messages, which a
        // bound cannot establish: on 2026-09-28 a `since` fifteen minutes
        // after two inbox messages came back "you two have not exchanged
        // messages". Name the window that was actually measured, and say how
        // to read past it. Only the unbounded read earns the strong sentence.
        if (resolvedSince || resolvedUntil) {
          const window = [args.since && `since ${args.since}`, args.until && `until ${args.until}`].filter(Boolean).join(' and ');
          const widen = resolvedSince && resolvedUntil
            ? 'Widen the window, or drop since/until to read the whole conversation.'
            : resolvedSince
            ? `Move since earlier than "${args.since}", or drop it to read the whole conversation.`
            : `Move until later than "${args.until}", or drop it to read the whole conversation.`;
          return { content: [{ type: 'text', text: `No messages between you and "${pairName}"${resolvedTo} ${window} in environment "${activeEnvName()}". The time bound excluded everything in range — this says nothing about the conversation outside the window, which may be extensive. ${widen} Pass env explicitly to read another environment.` }] };
        }
        return { content: [{ type: 'text', text: `No messages between you and "${pairName}"${resolvedTo} in environment "${activeEnvName()}". This is the two-party conversation, so an empty result means you two have not exchanged messages — it is not a statement about ${pairName}'s history, which may be extensive. For everything ${pairName} said to the whole fleet, ask for \`filter: "from:${pairName}"\`. Pass env explicitly to read another environment.` }] };
      }
      return { content: [{ type: 'text', text: `No messages found for the given criteria in environment "${activeEnvName()}". Pass env explicitly to read another environment.` }] };
    }

    // We fetched pageSize+1 — if we got more than a page, there's another page.
    // Trim to the page and flag it so the header tells the caller how to continue.
    if (filtered.length > pageSize) {
      overflow = true;
      filtered = filtered.slice(0, pageSize);
    }

    // Build header with forward-pagination hint
    const fmtShort = (ts) => ts ? new Date(ts).toLocaleString(undefined, displayZoneOptions()) : '';
    const oldest = filtered[0]?.timestamp;
    const newest = filtered[filtered.length - 1]?.timestamp;
    const rangeStr = oldest && newest ? ` (${fmtShort(oldest)} → ${fmtShort(newest)})` : '';

    // Name-provenance trail for the primary agent: the distinct names it held
    // over the course of THIS thread (from the period names stamped on its own
    // messages), ending in its current name + durable id. Surfaces a rename like
    // "conc4 → concentration · fleet:bbc9ad25" so the reader knows the agent the
    // old name referred to is the same one reachable now by id.
    let provenanceNote = '';
    if (primaryId) {
      const trail = [];
      for (const m of filtered) {
        if (m.from !== primaryId) continue;
        const nm = m.fromName === undefined ? null : m.fromName;
        const label = nm || '(nameless)';
        if (trail[trail.length - 1] !== label) trail.push(label);
      }
      const current = resolvedAgents.get(primaryId)?.friendly_name || null;
      if (current && trail[trail.length - 1] !== current) trail.push(current);
      if (trail.length > 1) provenanceNote = `\n↳ ${trail.join(' → ')} · ${primaryId}`;
    }

    // Continue with the argument the caller actually used. Filter reads used to
    // be handed `agent: ""` here, which is not a call anyone can make.
    const nextPageArg = args.task_id
      ? [`task_id: ${JSON.stringify(args.task_id)}`, ...['types', 'page_size', 'limit']
          .filter(key => args[key] !== undefined)
          .map(key => `${key}: ${JSON.stringify(args[key])}`)].join(', ')
      : args.agent
      ? `agent: "${args.agent}"`
      : `filter: ${JSON.stringify(args.filter || '')}`;
    const envHint = `, env: ${JSON.stringify(activeEnvName())}`;
    const untilHint = resolvedUntil ? `, until: "${args.until}"` : '';

    let header;
    if (overflow) {
      header = `Showing the first ${filtered.length} message(s)${rangeStr}\n` +
        `⚠️ More messages exist after this page. Continue with ` +
        `\`thread(${nextPageArg}, since: "${newest}"${untilHint}${envHint})\``;
    } else {
      header = `${filtered.length} messages${rangeStr}`;
    }
    if (oneSidedName) {
      header += `\n↳ This is ${oneSidedName} talking to the whole fleet, which is what you asked for — most of it was addressed to other agents, so do not read it as instructions to you. For the conversation between you and ${oneSidedName}, ask for \`me <> ${oneSidedName}\` or \`agent: "${oneSidedName}"\`.`;
    }

    // Fetch shadow commit log if project parameter provided
    let shadowCommits = [];
    if (args.project) {
      try {
        const sRes = await fleetFetch(`${TLDA_SERVER}/api/projects/${encodeURIComponent(args.project)}/shadow/log`);
        if (sRes.ok) {
          const sData = await sRes.json();
          shadowCommits = (sData.commits || []).map(c => ({ ...c, ms: new Date(c.timestamp).getTime() }));
        }
      } catch {}
    }

    // Binary search: find latest shadow commit at or before a given timestamp
    const versionAt = (tsStr) => {
      if (!shadowCommits.length || !tsStr) return null;
      const ms = new Date(tsStr).getTime();
      // Commits are newest-first from git log
      for (const c of shadowCommits) {
        if (c.ms <= ms) return c.hash;
      }
      return null;
    };

    // Format as readable thread, stopping at a byte budget so Claude Code
    // never truncates the result to an unreadable JSON file.
    const MAX_BYTES = 25_000;
    const SEP = '\n\n---\n\n';
    const lines = [];
    const taskRows = [];
    let totalBytes = 0;
    let truncatedAt = null; // timestamp where we stopped

    // Name-provenance tag: period name (held at the event's time) + durable
    // fleet id, with `→now:X` when the agent has since rotated. See search.
    const tag = (id, periodName, nowName) => {
      if (!id) return '';
      const nm = periodName === undefined ? (resolvedAgents.get(id)?.friendly_name || null) : periodName;
      let s = `${nm || '(nameless)'} ${id}`;
      if (nowName != null && nowName !== nm) s += ` →now:${nowName}`;
      return s;
    };

    // An amend is a NEW event carrying the corrected text and pointing at the
    // original through `metadata.amends`; the original row is never mutated
    // (see the `type === 'amend'` branch in unified-server.mjs). Both rows are
    // therefore in this page, and without a marker they print identically — so
    // a reader who stops before the second one acts on text that was retracted,
    // and a reader who reaches it sees a sender who said nearly the same thing
    // twice.
    //
    // BOTH rows stay visible, unlike the browser, which folds the amend into
    // the original behind a V{n} stepper (FleetChatShape). The browser can hide
    // a version because it can offer a control to step back to it. This is a
    // transcript: there is nothing to click, and the original is what the
    // recipients actually read at the time — which is the accountability trail
    // the immutable original exists for. Hiding it would answer "what does this
    // message say now" while destroying "what did they act on".
    //
    // Scope of the back-reference: an original is marked only when its amend is
    // on the SAME page. Amends land seconds after the message they correct and
    // a page is 200 rows or a bounded window, so this is nearly always true —
    // but it is not guaranteed, and it is not repaired with a second query.
    // The forward marker on the amend row has no such gap: it always names the
    // id it replaces, so the reader can reach the original from either side.
    // ---- image attachments (the photo slot): describe always, hydrate on request ----
    // History defaults to describe lines — type, caption, durable identity —
    // without paying for pixels. Delivery stops being lazy only when the
    // caller points at the evidence: `hydrate: true`, or a single
    // `message_id` read (bounded to one message, so it hydrates by default).
    // Hydration is capped per call; the pixels are fenced out of the text
    // byte budget (they ride as content blocks, not prose).
    const hydrateThreadImages = args.hydrate === true || isMessageIdRead;
    const hydratesMcpImages = harnessHydratesMcpImages();
    const threadReaderId = activeAgentId();
    const threadImageBlocks = [];
    let threadDescribedImages = 0;
    let threadUnhydratedImages = 0;
    for (const m of filtered) {
      const atts = Array.isArray(m.metadata?.inline_attachments) ? m.metadata.inline_attachments : [];
      if (!atts.length) continue;
      // Opening one message delivers its files as inbox() does, so a file a
      // reader missed there (a failed fetch, a ref still pending, a row already
      // acknowledged) is not lost. History pages stay as they are.
      if (isMessageIdRead && typeof m.text === 'string') {
        m.text = (await resolveFileAttachmentTokens(m.text, m, threadReaderId)).text;
      }
      const deliver = hydrateThreadImages && threadImageBlocks.length < THREAD_HYDRATE_MAX_IMAGES;
      const { results, blocks } = await resolveEventImages(atts, {
        deliver,
        alts: extractImageRefAlts(m.text),
        readerId: threadReaderId,
        metadata: m.metadata,
        eventId: m.id,
        eventTimestamp: m.timestamp,
        sourceAgent: m.from,
        fetcher: fleetFetch,
        fsImpl: fs,
      });
      if (!results.length) continue;
      const rowViewComplete = m.metadata?.mailbox_kind === 'document-view' && m.metadata?.status === 'completed';
      const byId = new Map(results.map(r => [String(r.att.id),
        (rowViewComplete || !hydratesMcpImages) && r.localPath
          ? `${r.describe}\n  File on this machine: ${JSON.stringify(r.localPath)}`
          : r.describe]));
      const sub = substituteImageRefs(m.text, atts, byId);
      const rest = results.filter(r => !sub.referencedIds.has(String(r.att.id))).map(r => byId.get(String(r.att.id)));
      m.text = sub.text + (rest.length ? (sub.text.endsWith('\n') ? '' : '\n') + rest.join('\n') : '');
      threadDescribedImages += results.length;
      if (!hydrateThreadImages) continue;
      for (const b of blocks) {
        if (threadImageBlocks.length < THREAD_HYDRATE_MAX_IMAGES) threadImageBlocks.push(b);
        else threadUnhydratedImages += 1;
      }
      // Messages skipped for delivery still had their images counted above;
      // anything past the cap is described, not delivered.
      if (!deliver) threadUnhydratedImages += results.length;
    }

    const amendsByOriginal = new Map();
    for (const m of filtered) {
      if (m.type !== 'amend') continue;
      const orig = m.metadata?.amends;
      if (orig == null) continue;
      // Keyed as a string: the id arrives as a number from the store and as
      // whatever JSON round-tripped through `metadata`, and a Map keyed on the
      // raw value would miss on 123 vs "123" — silently, by printing no marker.
      const key = String(orig);
      if (!amendsByOriginal.has(key)) amendsByOriginal.set(key, []);
      amendsByOriginal.get(key).push(m.id);
    }

    for (const m of filtered) {
      const ts = m.timestamp ? new Date(m.timestamp).toLocaleString(undefined, displayZoneOptions()) : '';
      const from = tag(m.from, m.fromName, m.fromNameNow);
      // Every recipient of the send, comma-separated, each carrying the name it
      // held AT SEND TIME (`toNames`, stamped per recipient by the server) plus
      // its durable id. `tag` falls back to the currently-resolved agent only
      // when a row arrived unstamped.
      const to = m.recipients
        .map((id, i) => tag(id, m.toNames?.[i], m.toNamesNow?.[i]))
        .join(', ');
      const ver = args.project ? versionAt(m.timestamp) : null;
      const verStr = ver ? ` @${ver}` : '';
      const supersededBy = amendsByOriginal.get(String(m.id));
      const amendMark = m.type === 'amend' && m.metadata?.amends != null
        ? `  [AMENDS #${m.metadata.amends} — this text replaces it]`
        : supersededBy?.length
        ? `  [AMENDED — superseded by #${supersededBy.join(', #')} below]`
        : '';
      const taskMark = m.task_id
        ? `  [TASK ${m.task_id} — open with \`thread({ task_id: "${m.task_id}" })\`]`
        : '';
      // The id, in the canonical form that reads back. It is the reference
      // `inbox()` prints, the one `chat()` returns, the one `message_id`,
      // `amend_id` and `approval_id` take — handed out everywhere and, until
      // here, absent from the surface history is actually read through. Only
      // activity rows carried one, so an id was otherwise reachable just for a
      // message that happened to have been amended.
      //
      // `canonicalEventReference` is the builder whose output the parser on the
      // other side accepts, so what prints here is what a caller can paste back.
      const ref = canonicalEventReference(m.type, m.id);
      const refMark = ref ? ` · ${ref}` : '';
      // The card the browser draws out of `metadata`, which `m.text` does not
      // contain: a build card's text is the one-line title the server writes,
      // while its errors, warnings, summary, lint findings and source list are
      // metadata this formatter never read.
      //
      // The recorded text stays beside the card. A card is a reconstruction
      // from metadata and the text is what was recorded, so dropping the text
      // on the grounds that the card looks equivalent decides a question only
      // the reader can — and the text routinely holds something no metadata
      // field does, such as the page a runtime error fired on. The one
      // suppression is a text byte-identical to the card.
      const card = chatCardMarkdown(m, m.metadata, {
        fromLabel: from,
        recipientLabels: m.recipients.map((id, i) => tag(id, m.toNames?.[i], m.toNamesNow?.[i])),
      });
      // Blank line between the two: without it the recorded text runs straight
      // on from the card's last bullet and reads as another item in that list.
      // Highlighter marks on the message (live / cut / question), inline as
      // ⟦status: quoted words⟧; ✎ marks a person's mark (shared/chat-marks.mjs).
      const markedText = formatChatMarks(m.text, m.metadata?.chat_marks);
      const body = card
        ? (card.textIsRedundant ? card.markdown : `${card.markdown}\n\n${markedText}`)
        : markedText;
      const viewMark = (m.type === 'chat' || m.type === 'amend')
        ? formatViewingHint(m.metadata?.context)
        : '';
      const line = `[${ts}${verStr}${refMark}] ${from} → ${to}${viewMark}${amendMark}${taskMark}\n${body}`;
      if (isTaskRead) {
        taskRows.push({ id: m.id, timestamp: m.timestamp, text: line });
        continue;
      }
      const lineBytes = Buffer.byteLength(line + SEP, 'utf8');

      // `lines.length > 0` exempts the first message, so MAX_BYTES cannot bind
      // on a single row that exceeds it by itself — one message to several
      // hundred agents renders its recipient list at ~29-37 bytes per recipient
      // (`name fleet:id, `), which reaches the whole budget before any text.
      // That row is returned whole.
      //
      // The exemption is not an oversight: breaking on the first line returns an
      // empty page, which is worse than a large one — the caller then has no
      // message and no way to page past it. Making the cap bind here means
      // truncating within the row rather than dropping it, which is a real
      // change to what a message looks like. Do not layer a second cap over
      // this one.
      if (totalBytes + lineBytes > MAX_BYTES && lines.length > 0) {
        truncatedAt = m.timestamp;
        break;
      }
      lines.push(line);
      totalBytes += lineBytes;
    }

    // Rewrite header if we hit the byte limit
    if (truncatedAt) {
      const shown = lines.length;
      const remaining = filtered.length - shown;
      const lastShownTs = filtered[shown - 1]?.timestamp;
      header = `Showing messages 1–${shown} of ${filtered.length}${overflow ? '+' : ''}${rangeStr}\n` +
        `⚠️ ${remaining}+ more — get the next page:\n` +
        `\`thread(${nextPageArg}, since: "${lastShownTs}"${untilHint}${envHint})\``;
    }

    // The continuation goes after the messages as well as before them. A reader
    // meets the header before it has read anything, and by the time it decides
    // it is finished the warning is far behind it — which is how a 208-message
    // window got summarised from the 107 that fit. The last thing in the buffer
    // is the thing in mind at the moment the decision is made.
    // Two ways this reply is a page, and both need the footer. `truncatedAt` is
    // the byte budget cutting inside the page; `overflow` is the page being full
    // with more range behind it. Only the first was footed, so a full page that
    // fit its budget announced the continuation at the top and nowhere else —
    // which is the case this comment's own reasoning argues against.
    const tail = truncatedAt
      ? `\n${SEP}⚠️ END OF PAGE, NOT END OF RANGE — ${filtered.length - lines.length}+ messages after this one are unread.\n` +
        `\`thread(${nextPageArg}, since: "${filtered[lines.length - 1]?.timestamp}"${untilHint}${envHint})\``
      : overflow
      ? `\n${SEP}⚠️ END OF PAGE, NOT END OF RANGE — more messages exist after this one.\n` +
        `\`thread(${nextPageArg}, since: "${newest}"${untilHint}${envHint})\``
      : '';
    let hydrateNote = '';
    if (!hydrateThreadImages && threadDescribedImages > 0) {
      hydrateNote = `\n${SEP}🖼 ${threadDescribedImages} attached image(s) described above — pass \`hydrate: true\` (or read one \`message_id\`) to receive the pixels.`;
    } else if (threadUnhydratedImages > 0) {
      hydrateNote = `\n${SEP}🖼 ${threadUnhydratedImages} attached image(s) described but not delivered (cap ${THREAD_HYDRATE_MAX_IMAGES} per call) — read one \`message_id\` for the rest.`;
    }
    if (context.threadPage) {
      const next = truncatedAt ? filtered[lines.length - 1]?.timestamp : overflow ? newest : null;
      Object.assign(context.threadPage, {
        entries: lines.map((line, i) => ({ id: filtered[i].id, timestamp: filtered[i].timestamp, when: fmtShort(filtered[i].timestamp), line, images: [] })),
        next, nextPageArg, untilHint, envHint,
        rangeStart: fmtShort(oldest),
        notes: `${oneSidedName ? header.slice(header.indexOf('\n↳')) : ''}${provenanceNote}`,
      });
      context.threadPage.entries.at(-1)?.images.push(...threadImageBlocks);
    }
    const text = isTaskRead
      ? formatTaskThreadPage({ task, args, rows: taskRows, overflow, env: activeEnvName(), since: resolvedSince, until: resolvedUntil, imageNote: hydrateNote, budget: taskBudget })
      : `${header}${provenanceNote}\n\n${lines.join(SEP)}${tail}${hydrateNote}`;
    const content = [{ type: 'text', text }];
    if (hydratesMcpImages) {
      for (const b of threadImageBlocks) content.push({ type: 'image', data: b.data, mimeType: b.mimeType });
    }
    return { content };
  }

  // ==== Labels & Interrupts ====

  if (name === 'label') {
    try {
      const changes = [];
      if (args.name != null) {
        const renamed = await mcpFleetTransport.durable('rename', { agent: args.agent, name: args.name });
        if (renamed.error) return { content: [{ type: 'text', text: `Label failed: ${renamed.error}` }], isError: true };
        changes.push(`name="${args.name}"`);
      }
      if (args.labels != null || args.operation != null) {
        if (!args.operation) return { content: [{ type: 'text', text: 'Label operation is required.' }], isError: true };
        if (args.operation === 'replace' && !Array.isArray(args.labels)) {
          return { content: [{ type: 'text', text: 'replace requires the complete labels list.' }], isError: true };
        }
        const labeled = await mcpFleetTransport.durable('label', {
          agent: args.agent,
          operation: args.operation,
          labels: args.labels,
          ...(args.singleton == null ? {} : { singleton: !!args.singleton }),
        });
        if (labeled.error) return { content: [{ type: 'text', text: `Label failed: ${labeled.error}` }], isError: true };
        changes.push(`labels=${(labeled.labels || []).join(',') || '(none)'}`);
      }
      if (!changes.length) return { content: [{ type: 'text', text: 'Pass name and/or labels.' }], isError: true };
      return { content: [{ type: 'text', text: `Updated ${args.agent}: ${changes.join('; ')}.` }] };
    } catch (e) {
      return { content: [{ type: 'text', text: `Label failed before transport ACK: ${e.message}` }], isError: true };
    }
  }

  // ---- interrupt ----
  if (name === 'interrupt') {
    const { agent } = args;
    if (!agent) return { content: [{ type: 'text', text: 'Specify an agent to interrupt.' }], isError: true };

    try {
      const data = await mcpFleetTransport.durable('interrupt', { agent });
      if (data.error) return { content: [{ type: 'text', text: `Interrupt failed: ${data.error}` }], isError: true };
      const status = data.stopped ? 'confirmed stopped' : `not confirmed after ${data.attempts} attempts`;
      return { content: [{ type: 'text', text: `${data.agent || agent}: ${status}.` }] };
    } catch (e) {
      return { content: [{ type: 'text', text: `Interrupt failed before transport ACK: ${e.message}` }], isError: true };
    }
  }

  // ==== Fleet Operations ====

  // ---- viewer ----
  if (name === 'viewer') {
    try {
      if (args.project || args.page || args.file || args.line) {
        return { content: [{ type: 'text', text: 'Setting viewer location requires the full document MCP surface.' }], isError: true }
      }
      const userId = args.user || 'fleet:skip'
      const url = `${TLDA_FLEET_SERVER}/api/fleet/viewing?user=${encodeURIComponent(userId)}`
      const res = await fleetFetch(url)
      const data = await res.json()
      if (data.error) return { content: [{ type: 'text', text: `No viewing context for ${userId}. They may not have scrolled recently.` }] }
      const parts = [`Document: ${data.doc || '(none)'}`, `Version: ${data.version || '(unknown)'}`]
      if (data.slide) {
        const s = data.slide
        const idTag = s.id ? ` (#${String(s.id).replace(/^#/, '')})` : ''
        parts.push(`Slide: ${s.near ? 'near ' : ''}${s.n}${s.title ? ' ' + JSON.stringify(s.title) : ''}${idTag}`)
      }
      if (data.page) parts.push(`Page: ${Array.isArray(data.page) ? data.page.join(', ') : data.page}`)
      if (data.sourceLine) {
        const sl = data.sourceLine
        parts.push(`Source: ${sl.file}:${sl.startLine}${sl.endLine && sl.endLine !== sl.startLine ? '-' + sl.endLine : ''}`)
      }
      if (Array.isArray(data.sourceFiles) && data.sourceFiles.length > 0) {
        parts.push(`Open sources: ${data.sourceFiles.join(', ')}`)
      }
      if (data.updatedAt) parts.push(`Updated: ${Math.round((Date.now() - data.updatedAt) / 1000)}s ago`)
      return { content: [{ type: 'text', text: parts.join('\n') }] }
    } catch (e) {
      return { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true }
    }
  }

  // ---- roster ----
  if (name === 'roster') {
    try {
      const qs = new URLSearchParams();
      // Same normalization `thread` does, for the same reason: the caller is a
      // language model writing a string, and it sometimes writes the filter
      // HTML-escaped. Recorded tool input on the live database has agents
      // sending `skip &lt;&gt; chief` and `from:skip &amp; type:chat` from
      // 2026-07-25 through 2026-09-19 — many different agents, so it is a
      // property of the caller rather than one agent's quirk.
      //
      // `thread` has normalized this since the entities test was written.
      // roster did not, so the identical expression parsed through one tool and
      // failed through the other — observed 2026-07-26, `tlda/fleet_table` with
      // `awake &amp; cwd:/Users/skip/work/tlda`.
      if (args.filter) qs.set('filter', normalizeThreadFilterExpression(args.filter));
      if (args.limit) qs.set('limit', String(args.limit));
      const res = await fleetFetch(`${TLDA_FLEET_SERVER}/api/fleet-table${qs.toString() ? `?${qs}` : ''}`);
      const data = await res.json();
      if (data.error) return { content: [{ type: 'text', text: `roster failed: ${data.error}` }], isError: true };

      const t = data.totals || { awake: 0, hibernating: 0, dead: null, total: null };
      const rows = data.agents || [];
      // `pending` is agents whose login never completed. Shown always, including when it
      // is zero, because its absence is what made stuck agents read as gone.
      //
      // `dead` and `total` are whole-fleet counts the server takes from its own
      // aggregate; `null` means it could not count them, and printing "not
      // counted" is the point rather than a tidy-up. This header printed
      // `0 dead` against a server that knew 56,810 until 2026-10-03, because the
      // count came from whichever roster page had been loaded.
      const countOrUnknown = value => (Number.isFinite(Number(value)) ? String(value) : 'not counted');
      const header = `Fleet: ${t.awake} awake · ${t.hibernating} hibernating${t.unknown == null ? '' : ` · ${t.unknown} unknown`} · ${t.pending ?? 0} pending · ${countOrUnknown(t.dead)} dead · ${countOrUnknown(t.total)} total`;
      // Keyed on whether a filter was actually passed, not on `matched` differing
      // from the total. `total` is now the whole fleet including the dead, so an
      // unfiltered read differs from it by every dead agent and would otherwise
      // print "filter matched 5140" with no filter in sight.
      const scope = args.filter && data.matched != null
        ? `  (filter matched ${data.matched}${data.shown < data.matched ? `, showing ${data.shown}` : ''})`
        : '';
      const formatCountSummary = (items = []) => items
        .slice(0, 8)
        .map(item => `${item.value}${item.count > 1 ? ` x${item.count}` : ''}`)
        .join(', ');
      const summaryLines = [];
      const modelSummary = formatCountSummary(data.summary?.models);
      const statusSummary = formatCountSummary(data.summary?.inbox_statuses);
      const channelSummary = formatCountSummary(data.summary?.delivery_channels);
      if (modelSummary) summaryLines.push(`Models: ${modelSummary}`);
      if (statusSummary) summaryLines.push(`Inbox statuses: ${statusSummary}`);
      if (channelSummary) summaryLines.push(`Delivery channels: ${channelSummary}`);
      const summaryText = summaryLines.length ? `\n${summaryLines.join('\n')}` : '';

      if (rows.length === 0) {
        // The name resolved, the roster has no row for it. Say so: an empty
        // roster answer is otherwise read as "no such agent", which is how a
        // deleted agent looks identical to a typo.
        const elsewhere = (data.resolved_elsewhere || [])
          .map(r => {
            const deadIds = Array.isArray(r.dead_ids) ? r.dead_ids : [];
            if (deadIds.length && deadIds.length === (r.ids || []).length) {
              return `  ⚠ \`${r.token}\` resolves to retired (dead) agent ${r.ids.join(', ')} — excluded from the live roster by default. Use \`roster({ filter: "dead & ${r.token}" })\` to inspect its row.`;
            }
            return `  ⚠ \`${r.token}\` resolves to ${r.ids.join(', ')} but has no live roster row — known to the store, absent from the registry. Reach it by id; a resolvable name with no row is a missing agent, not a missing name.`;
          })
          .join('\n');
        const tail = elsewhere ? `\n(no agents match)\n${elsewhere}` : '\n(no agents match)';
        return { content: [{ type: 'text', text: `${header}${scope}${summaryText}${tail}` }] };
      }

      // Compact aligned table.
      const fmt = (a) => {
        const seen = a.last_seen_ago_s == null ? 'never' : a.last_seen_ago_s < 90 ? `${a.last_seen_ago_s}s` : a.last_seen_ago_s < 5400 ? `${Math.round(a.last_seen_ago_s / 60)}m` : `${Math.round(a.last_seen_ago_s / 3600)}h`;
        const act = a.activity ? `${a.activity}${a.tool ? `:${a.tool}` : ''}` : '';
        const health = formatActivityHealthStatus(a.activity_health, { idleText: act });
        // `pending` names the row the header has always counted separately: a
        // mint whose `login()` never completed. It reads `hibernating` otherwise,
        // which is the word for an agent that ran and stopped — the opposite of
        // one that never started, and the reason a caller cannot tell a stuck
        // mint from a sleeping worker. Falls through to `a.status` on an older
        // server that does not send the field.
        const status = a.pending ? 'pending' : a.status;
        const channel = a.channel_health?.symptom;
        const channelText = channel ? `channel: ${channel === 'no-channel' ? 'no reader' : channel}${a.channel_health.observed_at ? ` (observed ${a.channel_health.observed_at})` : ''}` : '';
        return { name: a.name, status, seen, inbox: a.inbox_status || '', delivery: a.delivery_channel || '', model: a.model || '', act: [health || act, channelText].filter(Boolean).join('; ') };
      };
      const f = rows.map(fmt);
      const w = (k) => Math.max(k.length, ...f.map(r => String(r[k]).length));
      const wn = w('name'), ws = w('status'), wsa = Math.max(4, ...f.map(r => r.seen.length));
      const wi = w('inbox');
      const wc = w('delivery');
      const wm = w('model');
      const lines = f.map(r =>
        `${r.name.padEnd(wn)}  ${r.status.padEnd(ws)}  ${r.seen.padStart(wsa)}  ${r.inbox.padEnd(wi)}  ${r.delivery.padEnd(wc)}  ${r.model.padEnd(wm)}  ${r.act ? r.act.padEnd(14) : '              '}`.trimEnd()
      );
      const colHead = `${'agent'.padEnd(wn)}  ${'status'.padEnd(ws)}  ${'seen'.padStart(wsa)}  ${'inbox'.padEnd(wi)}  ${'delivery'.padEnd(wc)}  ${'model'.padEnd(wm)}  ${'activity'.padEnd(14)}`.trimEnd();
      // The page, said at the end as well as in the scope hint above. This is the
      // surface the fleet-table incident came through: 500 rows of 2154 read as
      // the whole fleet, and "zero dead agents" reported from it.
      //
      // The continuation is `limit`, not a cursor. `/api/fleet-table` returns a
      // `nextCursor` and this tool has no parameter to pass it back — announcing
      // one would print a call nobody can make. Raising the limit is the
      // continuation that exists, and it tops out at 500.
      const rosterShown = Number.isFinite(data.shown) ? data.shown : rows.length;
      // The page footer counts the rows this call could return, which is the
      // match set -- never the whole-fleet total, which now includes 56,810 dead
      // agents this surface never serves.
      const rosterTotal = Number.isFinite(data.matched) ? data.matched : rosterShown;
      const rosterLimit = Number(args.limit) || 50;
      const rosterFooter = announcePageBottom({
        shown: rosterShown,
        total: rosterTotal,
        noun: 'agent',
        nextCall: rosterLimit >= 500
          ? `no larger page exists — limit is capped at 500. ${rosterTotal - rosterShown} row(s) are unreachable through this tool; narrow with a filter.`
          : `roster({ limit: ${Math.min(rosterTotal, 500)}${args.filter ? `, filter: ${JSON.stringify(args.filter)}` : ''} })`,
      });
      const rosterTail = rosterFooter ? `\n\n⚠️ ${rosterFooter}` : '';
      const unknownDetails = rows.filter(row => !row.pending && row.status === 'unknown')
        .map(row => `${row.name}: unknown — ${row.runtime_status?.evidence?.liveness_reason || row.runtime_status?.reason || 'no runtime evidence received'}. Liveness evidence observed: ${row.runtime_status?.evidence?.liveness_at || 'never received'}; roster checked: ${new Date().toISOString()}.`);
      const evidenceText = unknownDetails.length ? `\n\n${unknownDetails.join('\n')}` : '';
      return { content: [{ type: 'text', text: `${header}${scope}${summaryText}\n\n${colHead}\n${lines.join('\n')}${evidenceText}${rosterTail}` }] };
    } catch (e) {
      return { content: [{ type: 'text', text: `roster failed before transport ACK: ${describeFetchError(e, TLDA_FLEET_SERVER)}` }], isError: true };
    }
  }

  // ==== Utilities ====

  if (name === 'propose_lecture_interval') {
    if (!activeAgentId()) return { content: [{ type: 'text', text: 'Not logged in. Call login() first.' }], isError: true };
    try {
      const result = await mcpFleetTransport.durable('lecture-recording-proposal', {
        project: args.project,
        recording_id: args.recording_id,
        start_ms: args.start_ms,
        end_ms: args.end_ms,
      }, { authenticateAgentId: activeAgentId() });
      return { content: [{ type: 'text', text: `Proposed ${result.startMs}–${result.endMs} ms for ${args.project}/${args.recording_id} as ${result.proposedBy}.` }] };
    } catch (e) {
      return { content: [{ type: 'text', text: `Lecture interval proposal failed: ${e.message}` }], isError: true };
    }
  }

  if (name === 'subscription') {
    if (!activeAgentId()) return { content: [{ type: 'text', text: 'Not logged in. Call login() first.' }], isError: true };
    try {
      const operation = args.operation || 'list';
      if (operation === 'create') {
        if (!args.query) return { content: [{ type: 'text', text: 'subscription create requires query.' }], isError: true };
        const data = await mcpFleetTransport.durable('subscribe', {
          caller: activeAgentId(),
          target: args.target || activeAgentId(),
          query: args.query,
          notification_policy: args.policy || 'immediate',
        });
        if (data?.error) return { content: [{ type: 'text', text: `subscription create failed: ${data.error}` }], isError: true };
        return { content: [{ type: 'text', text: `Subscribed #${data.subscription_id} for ${data.owner}: ${data.query} (${data.notification_policy}).` }] };
      }
      if (operation === 'policy') {
        if (args.id == null) return { content: [{ type: 'text', text: 'subscription policy requires id.' }], isError: true };
        if (!args.policy) return { content: [{ type: 'text', text: 'subscription policy requires policy.' }], isError: true };
        const data = await mcpFleetTransport.durable('subscription-policy', {
          caller: activeAgentId(),
          subscription_id: args.id,
          notification_policy: args.policy,
        });
        if (data?.error) return { content: [{ type: 'text', text: `subscription policy failed: ${data.error}` }], isError: true };
        return { content: [{ type: 'text', text: `#${data.subscription_id} ${data.query} is now ${data.notification_policy}.` }] };
      }
      if (operation === 'remove') {
        if (args.id == null) return { content: [{ type: 'text', text: 'subscription remove requires id.' }], isError: true };
        const data = await mcpFleetTransport.durable('unsubscribe', { caller: activeAgentId(), subscription_id: args.id });
        if (data?.error) return { content: [{ type: 'text', text: `subscription remove failed: ${data.error}` }], isError: true };
        return { content: [{ type: 'text', text: `Unsubscribed #${data.subscription_id}.` }] };
      }
      const rows = await mcpFleetTransport.ephemeral('subscriptions', { caller: activeAgentId(), target: args.target || activeAgentId() });
      if (rows?.error) return { content: [{ type: 'text', text: `subscription list failed: ${rows.error}` }], isError: true };
      if (!rows.length) return { content: [{ type: 'text', text: 'No subscriptions.' }] };
      // Name where each one came from, because that is what says whether you can
      // remove it. A held row has an id and `remove` takes that id; floor and
      // granted rows have no id precisely because there is nothing to unsubscribe
      // from — the floor is a property of existing, and a granted set comes from
      // daemon.yaml.
      const describe = (r) => {
        if (r.origin === 'floor') return `floor      ${r.query} (${r.notification_policy}) — always on, cannot be removed`;
        if (r.origin === 'granted') return `granted    ${r.query} (${r.notification_policy}) — from daemon.yaml set "${r.set}"`;
        return `#${r.subscription_id}${' '.repeat(Math.max(1, 10 - String(r.subscription_id).length))}${r.query} (${r.notification_policy})`;
      };
      return { content: [{ type: 'text', text: rows.map(describe).join('\n') }] };
    } catch (e) {
      return { content: [{ type: 'text', text: `subscription failed: ${e.message}` }], isError: true };
    }
  }

  // ---- timer (non-blocking) ----
  // Over this agent's own logged-in socket, which is the identity the server
  // records as the launcher. Ephemeral, not durable: a launch is one attempt.
  if (name === 'cloud_launch') {
    const deadlineMs = 90_000;
    try {
      const launched = await mcpFleetTransport.ephemeral('cloud-launch', { machine: args.machine, name: args.name, prompt: args.prompt }, {
        deadlineMs,
        makeDeadlineError: () => new Error(`unknown-outcome: no answer within ${deadlineMs / 1000}s after the launch request; a session may have been created; not retried`),
      });
      return { content: [{ type: 'text', text: `Launched ${launched.name} as ${launched.agent_id} in ${launched.session_url}. It joins the fleet when the session starts.` }] };
    } catch (e) {
      // The server's answers carry their category. Anything else is the
      // transport: certain only when the request was never sent.
      const text = /^(refused|unknown-outcome|registration-incomplete): /.test(e.message) || /the request was never sent/.test(e.message)
        ? e.message
        : `unknown-outcome: the connection failed after the launch request was sent (${e.message}); a session may have been created; not retried`;
      return { content: [{ type: 'text', text: `cloud_launch failed: ${text}` }], isError: true };
    }
  }

  if (name === 'timer') {
    if (args.cancel != null) {
      try {
        const data = await mcpFleetTransport.durable('timer-cancel', { event_id: args.cancel });
        if (data?.error) return { content: [{ type: 'text', text: `timer cancel failed: ${data.error}` }], isError: true };
        return { content: [{ type: 'text', text: `Timer #${args.cancel} cancelled.` }] };
      } catch (e) {
        return { content: [{ type: 'text', text: `timer cancel failed: ${e.message}` }], isError: true };
      }
    }
    const seconds = Math.max(Number(args.seconds) || 10, 1);
    const every = args.every == null ? null : Math.max(Number(args.every) || 0, 1);
    const message = args.message || 'Timer fired';
    const fireAt = new Date(Date.now() + seconds * 1000).toISOString();
    const expiresAt = args.expires_at || null;
    if (expiresAt && !Number.isFinite(Date.parse(expiresAt))) {
      return { content: [{ type: 'text', text: 'timer expires_at must be an ISO timestamp.' }], isError: true };
    }

    // Store timer-set event immediately; the server owns scheduling, restart
    // recovery, and terminal fire/cancel delivery from the persisted row.
    let timerEventId = null;
    try {
      timerEventId = timerSetEventIdFromAck(await mcpFleetTransport.durable('timer-set', timerSetMessage({
        agentId: activeAgentId(),
        message,
        fireAt,
        to: args.to,
        repeatSeconds: every,
        expiresAt,
      })));
    } catch (e) {
      return { content: [{ type: 'text', text: `timer failed: ${e.message}` }], isError: true };
    }

    return { content: [{ type: 'text', text: `Timer #${timerEventId} set: ${seconds}s${every ? `, every ${every}s` : ''} → "${message}".` }] };
  }

  // ==== Playback ====

  // ---- playback_record ----
  if (name === 'playback_record') {
    const sources = args.sources;
    if (!sources || !Array.isArray(sources) || sources.length === 0) {
      return { content: [{ type: 'text', text: 'At least one source is required.' }], isError: true };
    }

    const allEvents = [];
    const sourceMeta = [];

    for (const src of sources) {
      if (src.type === 'session') {
        if (!src.id) {
          return { content: [{ type: 'text', text: 'Session source requires an id (session UUID).' }], isError: true };
        }
        const extractor = new SessionExtractor();
        const events = extractor.extract(src.id, { project: src.project, start: args.start, end: args.end });
        allEvents.push(...events);
        sourceMeta.push({ type: 'session', id: src.id, project: src.project });
      } else if (src.type === 'events') {
        const extractor = new EventExtractor();
        const events = extractor.extract({ agents: src.agents, start: args.start, end: args.end });
        allEvents.push(...events);
        sourceMeta.push({ type: 'events', agents: src.agents });
      } else if (src.type === 'tlda') {
        if (!src.project) {
          return { content: [{ type: 'text', text: 'tlda source requires a project name.' }], isError: true };
        }
        const extractor = new TldaExtractor();
        const events = extractor.extract(src.project, { start: args.start, end: args.end });
        allEvents.push(...events);
        sourceMeta.push({ type: 'tlda', project: src.project });
      }
    }

    if (allEvents.length === 0) {
      return { content: [{ type: 'text', text: 'No events found for the given sources and time range.' }] };
    }

    const result = createPlayback({
      title: args.title,
      sources: sourceMeta,
      events: allEvents,
      start: args.start,
      end: args.end,
    });

    logEvent({ type: 'playback_record', from: activeAgentId() || 'unknown', playbackId: result.id, eventCount: result.event_count, title: args.title });

    return { content: [{ type: 'text', text: `Playback created: ${result.id}\n\nTitle: ${result.title}\nEvents: ${result.event_count}\nDuration: ${(result.duration_ms / 1000).toFixed(1)}s\nSources: ${result.sources}` }] };
  }

  // ---- playback_list ----
  if (name === 'playback_list') {
    const playbacks = listPlaybacks({ project: args.project, agent: args.agent, limit: args.limit });

    if (playbacks.length === 0) {
      return { content: [{ type: 'text', text: 'No playbacks found.' }] };
    }

    const lines = playbacks.map(pb => {
      const types = Object.entries(pb.event_types).map(([k, v]) => `${k}:${v}`).join(', ');
      return `**${pb.title}** (${pb.id.slice(0, 8)})\n  ${pb.event_count} events (${types}) | ${(pb.duration_ms / 1000).toFixed(0)}s | ${new Date(pb.created).toLocaleString(undefined, displayZoneOptions())}`;
    });

    return { content: [{ type: 'text', text: `${playbacks.length} playback(s):\n\n${lines.join('\n\n')}` }] };
  }

  // ---- playback_get ----
  if (name === 'playback_get') {
    if (!args.id) {
      return { content: [{ type: 'text', text: 'Playback ID is required.' }], isError: true };
    }

    const playback = getPlayback(args.id, args.format || 'full');
    if (!playback) {
      return { content: [{ type: 'text', text: `Playback ${args.id} not found.` }], isError: true };
    }

    return { content: [{ type: 'text', text: JSON.stringify(playback, null, 2) }] };
  }

  // ---- playback_edit ----
  if (name === 'playback_edit') {
    if (!args.id || !args.operations) {
      return { content: [{ type: 'text', text: 'Playback ID and operations are required.' }], isError: true };
    }

    const result = editPlayback(args.id, args.operations);
    if (!result) {
      return { content: [{ type: 'text', text: `Playback ${args.id} not found.` }], isError: true };
    }

    return { content: [{ type: 'text', text: `Edited playback ${result.id}: ${result.edit_count} edit(s), ${result.event_count} events.` }] };
  }

  // ---- playback_transcript ----
  if (name === 'playback_transcript') {
    if (!args.id) {
      return { content: [{ type: 'text', text: 'Playback ID is required.' }], isError: true };
    }

    const result = playbackTranscript(args.id, {
      startT: args.start_ms || 0,
      endT: args.end_ms,
      types: args.types,
      density: args.density || false,
      windowMs: args.window_ms || 60000,
    });
    if (!result) {
      return { content: [{ type: 'text', text: `Playback ${args.id} not found.` }], isError: true };
    }

    return { content: [{ type: 'text', text: result.transcript }] };
  }

  return null;

  } catch (err) {
    process.stderr.write(`[fleet] tool ${name} threw: ${err?.message || err}\n${err?.stack || ''}\n`);
    return { content: [{ type: 'text', text: `Fleet MCP error (${name}): ${err?.message || err}` }], isError: true };
  }
}

let _channelRWS = null;  // ResilientWS instance

// Request/response over WS — pending callbacks keyed by correlation ID
const _wsPending = new Map();
const FLEET_TOOL_READ_WAIT_MS = Number(process.env.TLDA_FLEET_READ_DEADLINE_MS || 45_000);

// Recipient resolution is a READ that happens before anything is enqueued, so a
// deadline here costs a retry and cannot lose a message -- unlike a deadline on
// the durable send, where a message may already be in flight.
//
// Without it this call inherits deadlineMs=null, which selects the unbounded
// `while (true)` branch in sendFleetRequestAttempt: chat() then never returns
// and the MCP host eventually kills the tool call, which is what a caller sees
// as a bare protocol error with no text.
//
// 5s against measured cost: the agent-resolution query behind this op ran
// 42,791 times over two weeks with p99 85.6ms and a maximum of 502ms, and never
// once exceeded 2s. On expiry the existing `rosterUnavailable` path reports
// "couldn't fetch the agent roster ... (transient). Retry shortly." -- no new
// wording, because the right sentence already exists.
const FLEET_RESOLVE_DEADLINE_MS = 5_000;

// Longer than the resolve deadline because this waits on an ACK for a row that
// is already durably enqueued, and a slow-but-succeeding send is worth waiting
// for. Measured over 17,523 real chat sends: p50 119ms, p90 425ms, p99 3,954ms.
// 15s is roughly four times p99, so a send that would have succeeded still does;
// what changes is that one which never would now says "queued" instead of
// hanging until the host kills the tool call.
const FLEET_DURABLE_SEND_DEADLINE_MS = Number(process.env.TLDA_FLEET_DURABLE_SEND_DEADLINE_MS || 15_000);
// A lifecycle wake asks for the daemon's result (await_ready). The server waits
// 20s for it and otherwise answers pending. The whole call -- that wait and the
// terminal read after it -- is held to this, under the 30s a client gives one
// tools/call, so the caller always gets an answer it can read.
const LIFECYCLE_WAKE_DEADLINE_MS = Number(process.env.TLDA_LIFECYCLE_WAKE_DEADLINE_MS || 25_000);
// The least time left in which a terminal read is still attempted.
const LIFECYCLE_WAKE_PANE_MIN_MS = 2_000;

const _reconnectBuffer = new WsReconnectBuffer({ isConnected: () => !!_channelRWS?.connected });

/**
 * Send a request over the WS channel and wait for a response.
 * Returns the server ACK result on success and throws on error or timeout.
 * Feature callers use mcpFleetTransport and must choose durable or ephemeral.
 * This function is the private one-attempt adapter beneath that boundary.
 */
function _sendWSOnce(type, params = {}, opts = {}) {
  if (!_channelRWS?.connected) return null;
  const id = crypto.randomUUID();
  const idleTimeoutMs = Object.hasOwn(opts, 'idleTimeoutMs') ? opts.idleTimeoutMs : null;
  const deadlineMs = Object.hasOwn(opts, 'deadlineMs') ? opts.deadlineMs : null;
  return startWsRequest({
    pending: _wsPending,
    id,
    type,
    idleTimeoutMs,
    deadlineMs,
    // A caller that knows what its read costs can say so. Without this the
    // deadline reports only the transport and the number, which is true of
    // every expired read and actionable for none of them.
    makeDeadlineError: opts.makeDeadlineError,
    send: () => _channelRWS.send({
      type,
      ...params,
      id,
      ...(opts.envelope ? {
        operation_id: params.operation_id || opts.envelope.operation_id,
        fleet_operation: opts.envelope,
      } : {}),
    }),
  });
}

// Buffer transient disconnects before reporting the server as down. If a tool
// call starts while ResilientWS is between close→reopen, keep the request in
// this process and put it on the wire as soon as the reconnect opens. This is
// deliberately lighter than the daemon's SQLite outbox: MCP losslessness only
// needs to cover a live tool call's brief reconnect window, bounded by the
// request deadline/idle timeout.
async function sendFleetRequestAttempt(type, params = {}, opts = {}) {
  const nativeBinding = activeNativeBinding();
  if (nativeBinding?.child_agent_id) {
    return sendOneShotWS(_activeToolEnv || activeEnvName(), type, params, {
      ...opts,
      authenticateAgentId: nativeBinding.child_agent_id,
    });
  }
  if (_activeToolEnv) return sendOneShotWS(_activeToolEnv, type, params, opts);
  const startedAt = Date.now();
  const deadlineMs = Number.isFinite(opts.deadlineMs)
    ? opts.deadlineMs
    : (Number.isFinite(opts.idleTimeoutMs) ? opts.idleTimeoutMs : null);
  if (deadlineMs === null) {
    while (true) {
      const result = _sendWSOnce(type, params, { ...opts, idleTimeoutMs: null, deadlineMs: null });
      if (result !== null) return await result;
      await _reconnectBuffer.waitForConnection(5_000);
    }
  }
  while (Date.now() - startedAt < deadlineMs) {
    const result = _sendWSOnce(type, params, opts);
    if (result !== null) return await result;
    const remaining = Math.max(0, deadlineMs - (Date.now() - startedAt));
    const connected = await _reconnectBuffer.waitForConnection(Math.min(remaining, 5_000));
    if (!connected && !_channelRWS?.connected && Date.now() - startedAt >= deadlineMs) break;
  }
  // Say which of the two things went wrong, because they need opposite fixes
  // and the caller cannot tell them apart from the outside. `_sendWSOnce`
  // returns null without sending when the socket is down, so an expiry here is
  // usually time spent in `waitForConnection` and not a slow server — the
  // request was never made. Reporting only the deadline sends the reader to
  // look at the server and the query, which is where this is not.
  const connectedAtGiveUp = !!_channelRWS?.connected;
  throw new Error(
    connectedAtGiveUp
      ? `fleet WS request was not accepted before deadline after ${deadlineMs}ms (type=${type}); the socket was connected when we gave up, so this is the server not answering in time`
      : `fleet WS request was not accepted before deadline after ${deadlineMs}ms (type=${type}); the fleet websocket was disconnected when we gave up, so the request was never sent — a transport outage, not a slow server`
  );
}

function currentTransportSessionId() {
  return CLAUDE_SESSION || process.env.CLAUDE_SESSION || null;
}

function scheduleFleetTransportFlush(delayMs = 1000, agentId = activeAgentId()) {
  if (!agentId || _fleetTransportFlushTimers.has(agentId)) return;
  const timer = setTimeout(() => {
    _fleetTransportFlushTimers.delete(agentId);
    flushFleetTransport({ limit: 50, agentId }).catch(e => {
      process.stderr.write(`[fleet-transport] scheduled flush failed: ${e.message}\n`);
    });
  }, Math.max(0, delayMs));
  _fleetTransportFlushTimers.set(agentId, timer);
}

export function shouldRescheduleDeferredFleetTransportFlush({ activeToolEnv, operationId } = {}) {
  return !!activeToolEnv && !operationId;
}

async function flushFleetTransport({ operationId = null, limit = 50, deadlineMs = null, agentId = activeAgentId() } = {}) {
  if (!agentId) return null;
  if (_activeToolEnv) {
    if (shouldRescheduleDeferredFleetTransportFlush({ activeToolEnv: _activeToolEnv, operationId })) {
      scheduleFleetTransportFlush(1000, agentId);
    }
    return null;
  }
  if (_fleetTransportFlushesInFlight.has(agentId) && !operationId) {
    return _fleetTransportFlushesInFlight.get(agentId);
  }

  const run = async () => {
    const outbox = getFleetTransportOutbox(agentId);
    if (!_fleetTransportRecoveredAgents.has(agentId)) {
      outbox.recoverInflight({ agentId });
      _fleetTransportRecoveredAgents.add(agentId);
    }
    const rows = outbox.dueRows({
      agentId,
      sessionId: currentTransportSessionId(),
      operationId,
      limit,
    });
    let targetResult = null;
    for (const row of rows) {
      outbox.markAttempt(row.operationId);
      try {
        const result = await sendFleetRequestAttempt(row.type, row.params, { deadlineMs });
        if (result) {
          outbox.markAccepted(row.operationId, result);
          if (!operationId || row.operationId === operationId) targetResult = result;
        } else {
          const updated = outbox.markFailure(row.operationId, new Error('fleet WS send returned no result'), { retryable: true });
          if (updated?.status === 'retrying') scheduleFleetTransportFlush(1000, agentId);
        }
      } catch (e) {
        const retryable = isRetryableTransportError(e);
        const updated = outbox.markFailure(row.operationId, e, { retryable });
        if (retryable && updated?.status === 'retrying') scheduleFleetTransportFlush(1000, agentId);
        if (!retryable && operationId && row.operationId === operationId) throw e;
      }
    }
    // Whatever is still waiting gets a flush at its own due time. The retry
    // timer above is set for a fixed second while the row's retry time is set a
    // moment later, so that timer could find nothing due, schedule nothing, and
    // leave a kill or hibernate order waiting hours for an unrelated call to
    // flush the outbox (measured on testing, 2026-11-10: 49 min, 2 h 16 min, 8 h).
    const waitMs = outbox.nextAttemptDelayMs(agentId);
    if (waitMs !== null) scheduleFleetTransportFlush(waitMs + 25, agentId);
    return targetResult;
  };

  if (operationId) return run();
  const inFlight = run().finally(() => {
    _fleetTransportFlushesInFlight.delete(agentId);
  });
  _fleetTransportFlushesInFlight.set(agentId, inFlight);
  return inFlight;
}

// Delivery is a fact about the outbox row, not about whether we got bored
// waiting. "unknown" is the only honest word when we stopped listening before
// the server answered — and it is safe, because every durable operation carries
// an operation_id the server dedupes on, so a resend replays the first result
// rather than acting twice.
// A pending shell: the row exists and is alive, but login never completed, so
// chat resolution excludes it and any send to it is refused. `metadata.shell`
// is written true at reservation and cleared (null) only by login; accept the
// SQLite-extracted 1 as well as boolean true.
export function isPendingShellRow(row) {
  if (!row || row.dead) return false;
  const shell = row.metadata?.shell;
  return shell === true || shell === 1;
}

function pendingRecipientLabel(row) {
  return row.friendly_name ? `${row.friendly_name} (${row.id})` : String(row.id);
}

// The time-honest refusal for a send whose recipients are all known-pending
// shells. Pure: recipient ids, candidate agent rows, and the delivery outcome
// the transport already reported. Returns the replacement text, or null when
// this is not the pending case and the existing wording stands.
//
// Gated on an observed refusal ('not delivered'), never on a guess: a queued
// or unknown send may still land if the agent joins before the retry, and
// claiming non-delivery then would be false the other way.
export function pendingRefusalNote({ recipients = [], rows = [], delivery = null } = {}) {
  if (delivery !== 'not delivered' || recipients.length === 0) return null;
  const byId = new Map((rows || []).map(row => row?.id && [row.id, row]).filter(Boolean));
  const pending = [];
  for (const id of recipients) {
    const row = byId.get(id);
    if (!isPendingShellRow(row)) return null;
    pending.push(row);
  }
  const labels = pending.map(pendingRecipientLabel).join(', ');
  const plural = pending.length > 1;
  return `⚠ chat NOT DELIVERED — ${labels} ${plural ? 'are' : 'is'} still starting (pending): `
    + `${plural ? 'they exist' : 'it exists'} but ${plural ? 'their processes have' : 'its process has'} not logged in yet, `
    + `so ${plural ? 'they cannot' : 'it cannot'} receive chat. This message was not stored and will not arrive later. `
    + `Resend after ${plural ? 'they join' : 'it joins'} — the roster will show ${plural ? 'them' : 'it'} — `
    + `and hold any follow-up until ${plural ? 'they report' : 'it reports'}.`;
}

// Union members the send silently dropped. Pure: the parsed address
// expression, the ids the result claims, and the sender. Only explicit
// `fleet:` members of a top-level union are examined — a lone literal or a
// conjunction that matches nothing already refuses loudly, and anything that
// is not a `fleet:` id (labels, `me`, subtree expressions) is a filter term
// that stays quiet by design, even at zero. The sender's own id is skipped:
// the server excludes it from recipients on purpose, which is not a drop.
//
// Why ids and not names: a bare token is ambiguous between a name and a
// label — the resolver matches id, friendly_name, and labels uniformly, so
// no layer can classify a bare token without guessing, and a label matching
// nothing is precisely the filter case that must stay quiet. A `fleet:`
// prefix is unambiguously a literal id, which is why the real incidents
// (fleet:-id unions, confirmed by mint-squat-fix) are all in scope.
// KNOWN RESIDUAL: a bare *name* in a union that matches nothing while a
// sibling delivers is still silent. Narrowing it needs a product ruling on
// the name/label ambiguity, not more mechanism — do not extend this check
// to bare tokens without one.
export function droppedUnionLiterals({ filterAst = null, sentIds = [], selfId = null } = {}) {
  if (!filterAst || filterAst.t !== 'or') return [];
  const members = [];
  const spine = [filterAst];
  while (spine.length) {
    const node = spine.pop();
    if (!node) continue;
    if (node.t === 'or') { spine.push(node.r, node.l); continue; }
    if (node.t === 'lit' && typeof node.v === 'string') members.push(node.v);
  }
  const sent = new Set(sentIds || []);
  const dropped = [];
  for (const member of [...new Set(members)]) {
    if (!member.startsWith('fleet:')) continue;
    if (member === selfId) continue;
    if (!sent.has(member)) dropped.push(member);
  }
  return dropped;
}

export function formatDroppedUnionWarning(dropped = [], reachedIds = []) {
  if (!dropped.length) return '';
  const quoted = dropped.map(id => `"${id}"`).join(', ');
  const reached = (reachedIds || []).join(', ') || 'nobody';
  const head = dropped.length > 1
    ? `⚠ **${dropped.length} addressed members matched no agent and did not get this message:** ${quoted}.`
    : `⚠ **${quoted} matched no agent — they did not get this message.**`;
  return `\n\n${head} Reached: ${reached}. Check the address and resend if they were meant to receive it.`;
}

// The spawn-mailbox verdict, rendered. Every state names what happened, whether
// waiting helps, and the next action — the stuck-vs-slow distinction is the
// whole point of the handle, and a failure preserves the launch error verbatim
// (a cap refusal already carries its count, ceiling, and remedy; restating it
// would be replacing honesty with paraphrase).
export function spawnMailboxIsError(data) {
  if (!data || typeof data !== 'object') return true;
  if (data.status === 'failed' || data.status === 'indeterminate' || data.status === 'unknown') return true;
  return data.status === 'completed' && !!data.live && data.live.state !== 'live';
}

function spawnMailboxLabel(data) {
  const name = data.assigned_name || data.requested_name;
  return name ? `${name} (${data.agent_id || 'no agent id yet'})` : String(data.agent_id || data.mailbox_id);
}

export function formatTaskAppendResult(data, { taskId = null, operationId = null } = {}) {
  // A durable send that has no server reply yet is not an append: it is held
  // locally and resent. Reporting it as one printed "Appended to [undefined]
  // for undefined (undefined chars)" (nsw-manager-astra, 2026-11-11).
  if (data.queued || !data.task_id) {
    const op = data.operation_id || operationId;
    return `Not confirmed yet: the follow-up to [${taskId || 'the task'}] is held locally because the fleet server has not answered${op ? ` (operation ${op})` : ''}. It is resent automatically, and a resend is never appended twice; do not send it again. The task brief shows it once it lands.`;
  }
  if (data.duplicate) {
    return `Already on [${data.task_id}]: this follow-up is a resend of an operation that had landed, so nothing was appended twice.`;
  }
  const head = `Appended to [${data.task_id}] for ${data.owner} (${data.appended_chars} chars).`;
  if (data.nudged) return `${head} ${data.owner} has arrived and was nudged to re-read it.`;
  if (data.nudge_skipped === 'pending') {
    return `${head} ${data.owner} is still starting — no nudge sent; it reads the follow-up at pickup.`;
  }
  if (data.nudge_skipped === 'missing-owner' || data.nudge_skipped === 'dead-owner') {
    return `${head} No nudge: the owner row is ${data.nudge_skipped === 'dead-owner' ? 'dead' : 'missing'} — the follow-up is stored but nobody will read it. Consider reassigning the task.`;
  }
  if (data.nudge_skipped === 'human-agent') {
    return `${head} No wake sent — the owner is human and reads it in their inbox.`;
  }
  return `${head} Not nudged (${data.nudge_skipped || 'no reason recorded'}).`;
}

export function formatSpawnMailboxStatus(data) {
  const label = spawnMailboxLabel(data);
  switch (data.status) {
    case 'pending': {
      const waited = data.waited_ms != null ? `${Math.round(data.waited_ms / 1000)}s in` : 'launching';
      const bound = data.remaining_ms != null
        ? `verdict due within ~${Math.round(data.remaining_ms / 1000)}s (bounded: this id stops being pending at ${data.deadline_at || 'its deadline'})`
        : 'poll again for the verdict';
      return `⏳ ${label} still launching — ${waited}, ${bound}. Poll spawn-mailbox ${data.mailbox_id} again, or wait for its report. Do not chat it yet — it cannot receive until it joins.`;
    }
    case 'completed': {
      if (data.live && data.live.state !== 'live') {
        return `⚠️ Mailbox ${data.mailbox_id} says the launch completed, but the agent row for ${data.agent_id} is ${data.live.state === 'dead' ? 'dead' : 'gone'}. Do not trust this handle — the launch record and the store disagree. Check the roster; re-mint rather than briefing a ghost.`;
      }
      const task = data.task_id ? ` It took task [${data.task_id}].` : '';
      const renamed = data.name_changed ? ` (asked for ${data.requested_name}.)` : '';
      return `✅ ${label} joined.${task}${renamed} Addressable now — chat or delegate to ${data.agent_id}.`;
    }
    case 'failed': {
      if (data.expired) {
        const waited = data.waited_ms != null ? ` in ${Math.round(data.waited_ms / 1000)}s` : '';
        return `❌ No launch verdict for ${label}${waited}: stuck, not slow — the mailbox deadline passed with no answer from the launch. Check the daemon/box; re-mint rather than wait.`;
      }
      return `❌ Launch of ${label} failed: ${data.error || data.reason || 'no reason recorded'}. This will not resolve — re-mint rather than wait. The minted task is retracted; verify in tasks().`;
    }
    case 'indeterminate':
      return `❓ Launch of ${label} is indeterminate: ${data.error || 'the daemon restarted mid-launch'}. Check the roster for ${data.agent_id} before re-minting — a blind re-mint may double the agent.`;
    case 'unknown':
    default:
      return `❓ No record of mailbox ${data.mailbox_id} — wrong id, or the server restarted since the mint (launch records are in-memory and do not survive a restart). If the mint was recent, the record is gone: check the roster for the agent instead of polling this id.`;
  }
}

export function durableDelivery(row) {
  switch (row?.status) {
    case 'accepted':
      return { delivery: 'accepted' }
    case 'failed':
      return { delivery: 'not delivered', reason: row.lastError, resend: 'pointless' }
    case 'dead':
      return { delivery: 'unknown', reason: row.lastError, attempts: row.attempts, resend: 'safe' }
    default:
      return { delivery: 'unknown', queued: true, resend: 'unnecessary' }
  }
}

export function describeDurableOutcome(type, d, { waitedMs } = {}) {
  const waited = Number.isFinite(waitedMs) ? ` after ${(waitedMs / 1000).toFixed(1)}s` : ''
  if (d.delivery === 'accepted') return null
  if (d.delivery === 'not delivered') {
    return `⚠ ${type} NOT DELIVERED — the server refused it: ${d.reason}. Re-sending will not help; fix the cause.`
  }
  if (d.queued) {
    return `⏳ ${type} timed out${waited}. Delivery UNKNOWN — it is queued and will be retried automatically under the same operation id. Do not re-send.`
  }
  return `⏳ ${type} gave up after ${d.attempts} attempts. Delivery UNKNOWN (last: ${d.reason}). Re-sending is safe — the operation id is deduped server-side — but check the thread first.`
}

async function sendDurableFleet(type, params = {}, opts = {}) {
  const transportAgentId = opts.agentId || activeAgentId();
  if (!transportAgentId) throw new Error(`cannot send durable ${type}: no transport identity`);
  if (_activeToolEnv) return sendFleetRequestAttempt(type, params, opts);
  const outbox = getFleetTransportOutbox(transportAgentId);
  const operationId = opts.operationId || params?._tempId || `${transportAgentId}:mcp-${type}:${crypto.randomUUID()}`;
  if (['chat', 'amend'].includes(type)) params = retainedChatRetryParams(params, outbox.get(operationId)?.params);
  const row = outbox.enqueue({
    operationId,
    agentId: transportAgentId,
    sessionId: currentTransportSessionId(),
    type,
    params: {
      ...params,
      operation_id: params.operation_id || operationId,
      fleet_operation: opts.envelope,
    },
    mode: 'durable',
  });
  if (row.status === 'accepted') return row.result || { ok: true, operation_id: operationId };
  if (row.status === 'failed' || row.status === 'dead') {
    throw new Error(row.lastError || `durable ${type} ${row.status}`);
  }

  // The durable send had no deadline: `flushFleetTransport` defaults deadlineMs
  // to null, and null selects an unbounded `while (true)` in
  // sendFleetRequestAttempt. So chat() to a bare id never failed and never
  // returned — the MCP host killed the call, and the caller saw a bare protocol
  // error with no text. On 2026-08-08 that silently ate ten consecutive messages
  // from the app chief to Skip while /health answered in under 100ms.
  //
  // The row is already enqueued above, so an expiry here loses nothing: the
  // outbox keeps it and the scheduled flush below retries. Bounded, the caller
  // gets "queued" and can say so; unbounded, the caller gets silence.
  const result = await flushFleetTransport({
    operationId,
    agentId: transportAgentId,
    deadlineMs: Number.isFinite(opts.deadlineMs) ? opts.deadlineMs : FLEET_DURABLE_SEND_DEADLINE_MS,
  });
  const latest = outbox.get(operationId);
  if (latest?.status === 'accepted') return latest.result || result || { ok: true, operation_id: operationId };
  if (latest?.status === 'failed' || latest?.status === 'dead') {
    throw new Error(latest.lastError || `durable ${type} ${latest.status}`);
  }
  scheduleFleetTransportFlush(1000, transportAgentId);
  return { ok: true, queued: true, operation_id: operationId };
}

let mcpFleetTransport = createFleetOperationTransport({
  name: 'mcp-fleet',
  sendEphemeral: (operation, payload, options = {}) =>
    sendFleetRequestAttempt(operation, payload, {
      deadlineMs: Number.isFinite(options.deadlineMs) ? options.deadlineMs : FLEET_TOOL_READ_WAIT_MS,
      idleTimeoutMs: Number.isFinite(options.idleTimeoutMs) ? options.idleTimeoutMs : null,
      makeDeadlineError: options.makeDeadlineError,
    }),
  sendDurable: sendDurableFleet,
  resolveSender: () => activeAgentId(),
  resolveDestination: ({ payload }) =>
    payload.to || payload.agent || payload.agent_id || payload.target || payload.filter || null,
  observe: event => {
    if (event.stage === 'terminal' && !event.ok) {
      process.stderr.write(`[fleet-transport] ${event.mode} ${event.operation} failed: ${event.error}\n`);
    }
  },
})

export function __resetAgentPreambleForTest() {
  _agentPreambleDoc = null;
  _agentPreambleLoaded = false;
  _agentDocCache = { doc: null, ts: 0 };
  _macrosCache.clear();
}

export function __setFleetTransportForTest(transport) {
  mcpFleetTransport = {
    ...mcpFleetTransport,
    ...(transport?.ephemeral ? { ephemeral: transport.ephemeral } : {}),
    ...(transport?.durable ? { durable: transport.durable } : {}),
  };
}

// Test-only teardown for tests that open the real fleet channel (see
// test/chat-linters-surface-wire.test.mjs). Without this the channel's
// reconnect loop and flush timers keep the event loop alive after the test
// server shuts down and `node --test` never exits.
export function __closeFleetChannelForTest() {
  for (const timer of _fleetTransportFlushTimers.values()) clearTimeout(timer);
  _fleetTransportFlushTimers.clear();
  if (_channelRWS) {
    try { _channelRWS.close(); } catch { /* teardown is best-effort; a closing socket has nothing to report */ }
    _channelRWS = null;
  }
}


let _channelHasOpened = false;
// The agent id the channel last registered under. A fresh mint opens its
// channel before it has an identity (no FLEET_ID yet), so onOpen runs with a
// null id and the socket stays anonymous forever: outgoing requests carry
// their own id and work, but server-initiated pushes find no socket. The
// login tool repairs this below once the identity lands.
let _channelLoginId = null;
// Whether the harness has ever sent this MCP a request, and whether a channel
// open is still waiting on that to start consuming notifications. The consumer
// must not start before the harness listens: a notice shown into a client that
// has not registered its channel handler is acknowledged and gone. See
// `noteClientRequest`.
let _clientHasRequested = false;
let _brokerPendingOnClient = false;
// Backstop for a client that never calls in: a harness whose MCP handshake is
// still settling (or detached) sends no requests, so pending would wait
// forever and its notifications with it. Starting anyway is safe: muse
// delivery types into the pane, which is durable; claude delivery notifies over
// MCP, which into an unlistening client is a no-op, no worse than the silence
// it replaces.
let _brokerFallbackTimer = null;
const BROKER_START_FALLBACK_MS = 60000;
// Claude asking for this MCP's tools has finished its handshake: the earliest
// a woken Claude, which has no prompt of its own, can hear a notice, so for
// Claude the consumer starts then and not before (no fallback: a Claude that
// never lists the tools cannot use them either). It is still not proof its
// channel listener is registered, so until the agent calls a tool, which only a
// running turn does, a notice shown is handed back to be shown again
// (broker-inbox `heard`). That notice is what starts a woken Claude's first
// turn. The 60s fallback is for the other harnesses.
let _clientListedTools = false;
// Read without harnessKindFromEnv, which throws when FLEET_HARNESS is unset:
// this runs inside the channel's onOpen.
const claudeHarness = () => process.env.FLEET_HARNESS === 'claude';
function clientCanHear() {
  return _clientHasRequested || (_clientListedTools && claudeHarness());
}
function armBrokerInbox() {
  if (!activeAgentId() || !_channelRWS?.connected) return;
  if (clientCanHear()) {
    void ensureBrokerInbox();
    return;
  }
  _brokerPendingOnClient = true;
  if (_brokerFallbackTimer || claudeHarness()) return;
  _brokerFallbackTimer = setTimeout(() => {
    _brokerFallbackTimer = null;
    if (!_brokerPendingOnClient) return;
    _brokerPendingOnClient = false;
    void ensureBrokerInbox();
  }, BROKER_START_FALLBACK_MS);
  _brokerFallbackTimer.unref?.();
}

const _terminalNoticeGate = createTerminalNoticeGate();

export function recordInboxNoticeRead({ eventIds = [], drainedAll = false, publicationsAtRead = [] } = {}) {
  return _terminalNoticeGate.noteInboxRead({
    harness: process.env.FLEET_HARNESS,
    agentId: activeAgentId() || null,
    session: process.env.FLEET_TMUX_SESSION || null,
    eventIds,
    drainedAll,
    publicationsAtRead,
  });
}

function recordTerminalNoticeSubmitted({ session = null, text = '', eventIds = [], publication = null } = {}) {
  return _terminalNoticeGate.noteNoticeSubmitted({
    harness: process.env.FLEET_HARNESS,
    publication,
    agentId: activeAgentId() || null,
    session: session || process.env.FLEET_TMUX_SESSION || null,
    text,
    eventIds,
  });
}

export function __resetTerminalNoticeGateForTest() {
  _terminalNoticeGate.reset();
}

async function queryCanonicalUnreadCount() {
  const agent = activeAgentId();
  if (!agent) return null;
  const data = await mcpFleetTransport.ephemeral('unread-count', { agent }, { deadlineMs: 2000 });
  const count = Number(data?.count);
  return Number.isFinite(count) && count >= 0 ? count : null;
}

// Put one notice in front of the harness, by whatever means its kind has.
export async function deliverChannelNotice(content, meta = {}, hold = {}) {
  if (!content) return false;
  const kind = harnessKindFromEnv();
  switch (kind) {
    case 'claude': {
      const gate = await _terminalNoticeGate.evaluateNotice({
        agentId: activeAgentId() || null,
        session: process.env.FLEET_TMUX_SESSION || null,
        harness: 'claude',
        text: content,
        eventIds: meta.eventIds,
        unread: meta.unread,
        publishedAtMs: meta.publishedAtMs,
        fromBroker: !!meta.fromBroker,
        queryUnreadCount: meta.fromBroker ? queryCanonicalUnreadCount : null,
      });
      if (gate.action === 'suppress') {
        process.stderr.write(`[fleet-channel] claude notice suppressed (${gate.reason})\n`);
        return true;
      }
      return notifyOverClaudeChannel(content, meta);
    }
    case 'codex':
      if (isOrdinaryCodexInboxNotice(content, meta)) {
        const queued = await deliverCodexInboxNotice(content, meta);
        if (queued !== CODEX_TYPE_INSTEAD) return queued;
      }
      return deliverTerminalNotice('codex', content, hold, meta);
    // Muse owns the wake into its level-triggered loop: the notice is
    // accepted (and acknowledged) here, and the loop submits while TLDA
    // shows unread work. See `requestMuseWake`.
    case 'muse': {
      if (isInboxNoticeText(content)) {
        const gate = await _terminalNoticeGate.evaluateNotice({
          agentId: activeAgentId() || null,
          session: process.env.FLEET_TMUX_SESSION || null,
          harness: 'muse',
          text: content,
          eventIds: meta.eventIds,
          unread: meta.unread,
          publishedAtMs: meta.publishedAtMs,
          fromBroker: !!meta.fromBroker,
          queryUnreadCount: meta.fromBroker ? queryCanonicalUnreadCount : null,
        });
        if (gate.action === 'suppress') {
          process.stderr.write(`[fleet-channel] muse notice suppressed (${gate.reason})\n`);
          return true;
        }
      }
      return requestMuseWake(content);
    }
    case 'goose': {
      const sess = process.env.FLEET_TMUX_SESSION || null;
      const gate = await _terminalNoticeGate.evaluateNotice({
        agentId: activeAgentId() || null,
        session: sess,
        harness: 'goose',
        text: content,
        eventIds: meta.eventIds,
        unread: meta.unread,
        publishedAtMs: meta.publishedAtMs,
        fromBroker: !!meta.fromBroker,
        getPaneText: sess ? () => tmuxCapturePane(sess) : null,
        queryUnreadCount: meta.fromBroker ? queryCanonicalUnreadCount : null,
      });
      if (gate.action === 'suppress' || gate.action === 'coalesce') {
        process.stderr.write(`[fleet-channel] goose notice ${gate.action === 'suppress' ? 'suppressed' : 'coalesced'} (${gate.reason})\n`);
        return true;
      }
      const sent = await typeNotificationIntoPane(content, 0);
      if (sent) recordTerminalNoticeSubmitted({ session: sess, text: content, eventIds: meta.eventIds });
      return sent;
    }
    case 'agy':
      return deliverTerminalNotice('agy', content, hold, meta);
    default:
      throw new Error(`Unhandled harness kind: ${kind}`);
  }
}

// Codex pops a queued doorbell when a turn completes, and not when a turn is
// interrupted: the doorbell stays queued while the agent sits idle under
// `Conversation interrupted`. Measured 2026-12-05 on throwaway sessions:
// after the interrupt, neither queueing again nor `codex queue --resume`
// started a turn (4 of 4); typing the notice did (2 of 2). Treating that
// stranded doorbell as pending delivery left an interrupted agent with no
// notices at all, so an idle pane sends the notice to the typed path instead.
// The stranded row still pops once after that turn: one extra inbox() check.
const CODEX_TYPE_INSTEAD = Symbol('codex-type-instead');

async function deliverCodexInboxNotice(content, meta) {
  const session = process.env.FLEET_TMUX_SESSION;
  if (!session) return false;
  let lock;
  try {
    // Reuse the gate's existing cross-sidecar serialization; this path never
    // reads a draft for submission, types text, or presses Enter.
    lock = await acquirePaneInputLock(session, { timeoutMs: 0, op: 'codex-inbox-queue' });
  } catch (error) {
    if (error.code === 'PANE_INPUT_LOCK_TIMEOUT') return 'hold';
    throw error;
  }
  try {
    const gate = await _terminalNoticeGate.evaluateNotice({
      agentId: activeAgentId() || null, session, harness: 'codex', text: content,
      eventIds: meta.eventIds, unread: meta.unread, publishedAtMs: meta.publishedAtMs,
      fromBroker: true, getPaneText: () => tmuxCapturePaneStyled(session),
      queryUnreadCount: queryCanonicalUnreadCount,
    });
    if (gate.action === 'suppress' || gate.action === 'coalesce') {
      process.stderr.write(`[fleet-channel] codex inbox notice ${gate.action} (${gate.reason})\n`);
      return true;
    }
    // Expiry is an uncertain attempt returned to the broker, never proof that
    // admission failed.
    const resolvedThreadId = process.env.CODEX_THREAD_ID || parentMintFacts().sessionId || undefined;
    const stranded = findPendingCodexInboxDoorbell({ threadId: resolvedThreadId });
    // An unreadable pane is not idle evidence: keep the queued doorbell's dedup.
    if (stranded && codexAwaitingInputAfterInterrupt(await tmuxCapturePaneStyled(session).catch(() => ''))) {
      process.stderr.write(`[fleet-channel] codex inbox queue holds doorbell ${stranded.queueId} behind an interrupted turn; typing this notice instead\n`);
      return CODEX_TYPE_INSTEAD;
    }
    const accepted = await enqueueCodexInboxNotice({
      threadId: resolvedThreadId,
      timeoutMs: CODEX_QUEUE_TIMEOUT_MS,
    });
    recordTerminalNoticeSubmitted({ session, text: content, eventIds: meta.eventIds });
    if (accepted.status === 'already-queued') {
      process.stderr.write(`[fleet-channel] codex inbox queue already holds doorbell ${accepted.queueId} for thread ${accepted.threadId}; skipped duplicate enqueue\n`);
    } else if (accepted.status === 'queued-unconfirmed-command') {
      process.stderr.write(`[fleet-channel] codex queue command failed, but the thread ${accepted.threadId} queue holds doorbell ${accepted.queueId}; not retrying\n`);
    } else {
      process.stderr.write(`[fleet-channel] codex inbox queue accepted ${accepted.queueId} for thread ${accepted.threadId}; agent receipt and inbox read unconfirmed\n`);
    }
    // Broker ACK retires this attempt after native persistence, not mail read.
    return true;
  } finally {
    lock.release();
  }
}

// Serialize the empty-composer check and submission with other synthetic
// writers. Urgent and ordinary broker consumers can both reach this path.
// A busy lock hands the notice back to the existing broker, just like typing.
async function deliverTerminalNotice(harness, content, hold, meta = {}) {
  const session = process.env.FLEET_TMUX_SESSION;
  if (!session) return false;
  let lock;
  try {
    lock = await acquirePaneInputLock(session, { timeoutMs: 0, op: `${harness}-notice` });
  } catch (error) {
    if (error.code === 'PANE_INPUT_LOCK_TIMEOUT') return 'hold';
    throw error;
  }
  try {
    const composerEmpty = harness === 'codex' ? codexComposerEmpty : agyComposerEmpty;
    const line = formatTerminalNoticeLine(content);
    if (!line) return false;
    const write = hold.write ||= {};
    // A notice this process typed whose Enter never landed is still ours.
    // Finish it rather than hold behind it as though it were a draft.
    if (!write.text && harness === 'codex') {
      let parked;
      try { parked = codexParkedNotice(codexComposerText(await tmuxCapturePaneStyled(session))); }
      catch { return 'hold'; }
      if (parked) write.text = parked;
    }
    // agy 1.5.18 puts a doorbell queued behind a turn back in the composer,
    // unsubmitted, when the turn is interrupted, and every later doorbell is
    // held behind it. A composer holding exactly a doorbell the gate typed into
    // this pane is ours: unread mail behind it is submitted here, and a
    // doorbell inbox() has already read is cleared so this notice can follow.
    if (!write.text && harness === 'agy') {
      let parked;
      try {
        const composer = agyComposerText(await tmuxCapturePaneStyled(session));
        parked = composer
          ? _terminalNoticeGate.parkedDoorbell({ agentId: activeAgentId() || null, session, holds: text => noticeText(composer) === noticeText(text) })
          : null;
      } catch { return 'hold'; }
      if (parked && !parked.read) { write.text = parked.text; write.seen = true; }
      else if (parked) {
        const cleared = await clearParkedAgyDoorbell(session, parked.text);
        logEvent({ type: 'notice-stale-cleared', harness, tmuxSession: session, cleared, text: parked.text });
        if (!cleared) return 'hold';
      }
    }
    let attached = false;
    const sourceRead = (eventIds, publication) => _terminalNoticeGate.readReason({ session, agentId: activeAgentId(), eventIds, publication });
    const sameOffer = () => write.publication ? write.publication === meta.publication : write.brokerSeq === hold.seq;
    const publicationRead = () => write.publication && sourceRead([], write.publication);
    if (write.text) {
      // inbox() can read the original source while its paste is parked behind
      // a human edit. Retire our write without touching the composer. A
      // replacement offer still needs its own read receipt or another offer.
      if (write.brokerSeq != null && sourceRead(write.eventIds, write.publication)) {
        const acknowledge = sameOffer() || sourceRead(meta.eventIds, meta.publication);
        for (const key of Object.keys(write)) delete write[key];
        return acknowledge ? true : 'hold';
      }
      // Attachment can change while a previously typed notice is parked.
      try { attached = await tmuxClientCount(session) > 0; }
      catch { return 'hold'; }
    } else {
      const gate = await _terminalNoticeGate.evaluateNotice({
        agentId: activeAgentId() || null,
        session,
        harness,
        text: line,
        eventIds: meta.eventIds,
        unread: meta.unread,
        publishedAtMs: meta.publishedAtMs,
        fromBroker: !!meta.fromBroker,
        priority: meta.priority,
        publication: meta.publication,
        getPaneText: () => tmuxCapturePaneStyled(session),
        queryUnreadCount: meta.fromBroker ? queryCanonicalUnreadCount : null,
      });
      if (gate.action === 'hold') return 'hold';
      if (gate.action === 'suppress' || gate.action === 'coalesce') {
        process.stderr.write(`[fleet-channel] ${harness} notice in ${session}: ${gate.action === 'suppress' ? 'suppressed' : 'coalesced'} (${gate.reason})\n`);
        return true;
      }
      const ordinaryAgy = isOrdinaryAgyMail({ ...meta, harness, text: line });
      if (await waitingForTypist(harness, composerEmpty, hold, {
        inspectDetached: ordinaryAgy, observeAttached: value => { attached = value; },
      })) return 'hold';
      // Detached, a notice is delivered without waiting for the composer
      // (Skip, chat#10379712). It is never typed or submitted on top of text
      // already there: Enter would send that text too, and it is not ours to
      // send. The notice is reported undelivered, so the broker's bounded retry
      // and the unread mail are what remain. Only text the reader actually sees
      // counts; a composer it cannot read (a wrapped footer, a dialog) is
      // delivered as before. Agy ordinary mail has its own path above.
      if (!attached && ((harness === 'agy' && !ordinaryAgy) || harness === 'codex')) {
        let held = null;
        try {
          const pane = await tmuxCapturePaneStyled(session);
          held = harness === 'codex' ? codexComposerText(pane) : agyComposerText(pane);
        } catch {
          // Unread composer: no observed text to protect; delivery proceeds as before.
          held = null;
        }
        if (held && held.trim()) {
          const tail = held.trim().slice(-300);
          logEvent({ type: 'notice-not-submitted', harness, tmuxSession: session, reason: 'composer-holds-text', composerTail: tail, eventIds: meta.eventIds ?? null, brokerSeq: hold.seq ?? null, text: line });
          process.stderr.write(`[fleet-channel] ${harness} notice in ${session}: not submitted, because the composer already holds text this notice did not type: ${JSON.stringify(tail)}\n`);
          return false;
        }
      }
      // Count copies before the write so finishAttachedNotice can recognize
      // a notice the harness takes between reads.
      if (attached) {
        try { write.copiesBefore = noticeCopies(await tmuxCapturePaneStyled(session), line); }
        catch { return 'hold'; }
      }
      // inbox() may have consumed this source during the async pane checks.
      if (ordinaryAgy && sourceRead(meta.eventIds, meta.publication)) return true;
      if (ordinaryAgy && hold.seq != null) {
        // The durable can replace an ordinary offer while this write is parked.
        // Identical preview text on a new sequence still belongs to the old write.
        write.brokerSeq = hold.seq;
        write.eventIds = meta.eventIds;
        write.publication = meta.publication;
        if (meta.publication && Number(meta.unread) > 0) {
          _terminalNoticeGate.observePublication({ session, agentId: activeAgentId() }, meta.publication);
        }
      }
      // Every notice typed into a pane says so, with what it carried, in this
      // agent's message log: a notice shown twice then names both writes.
      logEvent({ type: 'notice-typed', harness, tmuxSession: session, attached, gate: gate.reason, eventIds: meta.eventIds ?? null, brokerSeq: hold.seq ?? null, text: line });
      if (!attached && harness === 'agy') {
        const submitted = await submitNotificationIntoAgyPane(content, write, publicationRead);
        if (submitted === true) {
          for (const key of Object.keys(write)) delete write[key];
          recordTerminalNoticeSubmitted({ session, text: line, eventIds: meta.eventIds, publication: meta.publication });
        }
        return submitted;
      }
      // A timeout can happen after tmux accepted input. Record the attempt
      // before the input-writing command, so a retry never appends a copy.
      if (harness === 'codex') typeCodexNotice(session, line, write);
      else tmuxPasteNotice(session, line, () => { write.text = line; });
    }
    let outcome;
    if (attached || write.brokerSeq != null) outcome = await finishAttachedNotice(harness, session, write, { wasRead: publicationRead });
    else if (harness === 'codex') outcome = await submitCodexNotice(session, write);
    else {
      // An uncertain write may never have reached the composer. Detaching
      // releases a real parked notice; it cannot turn an empty Enter into
      // delivery of text that was never there.
      const pane = await tmuxCapturePaneStyled(session);
      const current = agyComposerText(pane);
      if (current === null) return 'hold';
      if (current === '') outcome = write.entered ? true : 'retry';
      else if (!noticeText(current).includes(noticeText(write.text)) && current !== write.rendered) outcome = 'retry';
      else outcome = await tmuxSubmitTextVerifiedAgy(session, write.text, { alreadyTyped: true, write });
    }
    if (outcome === true || outcome === 'retry') {
      const sameNotice = write.text === line && (write.brokerSeq == null || sameOffer());
      const typedIds = write.eventIds ?? (sameNotice ? meta.eventIds : []);
      const typedSeq = write.brokerSeq ?? (sameNotice ? hold.seq : null) ?? null;
      const publication = write.publication;
      const typed = write.text;
      const reachedComposer = !!write.seen;
      for (const key of Object.keys(write)) delete write[key];
      // A newer ordinary notice may have inherited the old write. Finish
      // that write, then offer the newer pointer normally on the next retry.
      if (outcome === true) {
        if (sameNotice || typedIds?.length || publication) recordTerminalNoticeSubmitted({ session, text: typed, eventIds: typedIds, publication });
        return sameNotice ? true : 'hold';
      }
      // Our notice was in the composer and left it without an Enter this
      // process can account for. The harness may already have taken it (agy
      // mid-turn queues the input and runs it after the turn; Codex submits
      // on an Enter we cannot attribute), so it is recorded as submitted:
      // the next offer meets the gate's unconsumed-notice rule instead of
      // being typed again as a fresh notice before inbox() runs.
      if (reachedComposer) {
        logEvent({ type: 'notice-left-composer', harness, tmuxSession: session, eventIds: typedIds, brokerSeq: typedSeq, text: typed });
        recordTerminalNoticeSubmitted({ session, text: typed, eventIds: typedIds, publication });
      }
      return 'hold';
    }
    return outcome;
  } finally {
    lock.release();
  }
}

const noticeText = text => String(text).replace(/\s+/g, '');

// Clear a doorbell whose mail inbox() already read from agy's composer (C-u,
// measured on agy 1.5.20 to empty a wrapped single-line composer). True once
// the composer no longer holds it.
async function clearParkedAgyDoorbell(session, text) {
  try { execFileSync('tmux', ['send-keys', '-t', session, 'C-u'], { timeout: 5000 }); } catch { return false; }
  for (let i = 0; i < 6; i++) {
    await new Promise(resolve => setTimeout(resolve, 250));
    let composer;
    try { composer = agyComposerText(await tmuxCapturePaneStyled(session)); } catch { continue; }
    if (composer !== null && noticeText(composer) !== noticeText(text)) return true;
  }
  return false;
}

// How many times a notice's text shows anywhere on a captured pane.
function noticeCopies(pane, line) {
  const shown = noticeText(stripAnsi(pane));
  const wanted = noticeText(line);
  let copies = 0;
  for (let at = shown.indexOf(wanted); wanted && at !== -1; at = shown.indexOf(wanted, at + wanted.length)) copies++;
  return copies;
}

// Attached delivery never presses Enter over human additions. A parked notice
// remains one broker offer with write/seen observations, and is never retyped.
// A visible notice leaving after our Enter confirms terminal submission.
// If it leaves without that Enter, retry rather than assume it was submitted.
export async function finishAttachedNotice(harness, session, state, {
  capture = tmuxCapturePaneStyled,
  wasRead,
  sendEnter = () => execFileSync('tmux', ['send-keys', '-t', session, 'Enter'], { timeout: 5000 }),
} = {}) {
  const line = state.text;
  let pane = '';
  const read = async () => {
    pane = await capture(session);
    if (dialogAwaitingKeypress(pane)) return null;
    return harness === 'codex' ? codexComposerText(pane) : agyComposerText(pane);
  };
  const exactNotice = text => {
    if (text === null) return false;
    // Only screen wrapping may elide one separating space. Spaces within a
    // line and blank continuation lines remain meaningful input changes.
    const pieces = text.split('\n').map((part, i) => i ? part.replace(/^ {2}/, '') : part);
    if (pieces.some(part => part === '')) return false;
    const pattern = pieces.map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join(' ?');
    return new RegExp(`^${pattern}$`).test(line)
      || (harness === 'agy' && new RegExp(`^\\[Pasted text #\\d+ ${[...line].length} chars\\]$`).test(text));
  };
  const matches = text => {
    if (text === null) return false;
    if (state.rendered === undefined) return exactNotice(text);
    if (text === state.rendered) return true;
    // A wider pane can now show the entire owned notice on one row.
    // Require every original character. A different wrap, edited draft, or
    // replacement paste placeholder still holds for the person at the pane.
    return state.rendered.includes('\n') && text === line;
  };
  const observe = text => {
    if (text !== null && (noticeText(text).includes(noticeText(line)) || exactNotice(text))) state.seen = true;
    if (matches(text)) { state.seen = true; state.rendered ??= text; return true; }
    // A human changed the input. An earlier unconfirmed Enter is no longer
    // evidence about what subsequently leaves this composer.
    if (text) state.entered = false;
    return false;
  };
  const deadline = Date.now() + 5000;
  let current;
  do {
    current = await read();
    if (observe(current)) break;
    // The composer is empty but the pane shows one more copy of the notice
    // than before the write: it reached the composer and was taken between
    // two reads. It ends as a notice that left the composer.
    if (current === '' && !state.seen && state.copiesBefore !== undefined && noticeCopies(pane, line) > state.copiesBefore) state.seen = true;
    if (current === '' && state.seen) return state.entered ? true : 'retry';
    // Typed input renders a few characters at a time; a strict prefix of
    // the notice is still arriving, not a person's change.
    const arriving = harness === 'codex' && current && !state.seen && noticeText(line).startsWith(noticeText(current));
    if (current === null || (current !== '' && !matches(current) && !arriving)) return 'hold';
    await new Promise(resolve => setTimeout(resolve, 150));
  } while (Date.now() < deadline);
  if (!state.seen) {
    // The composer remained verifiably empty through the render window.
    // Retrying the input is safe; keeping an unseen write forever is not.
    for (const key of Object.keys(state)) delete state[key];
    throw new Error(`notification write in ${session} never appeared in the empty composer; retrying its input`);
  }
  // Re-read after the input has rendered, immediately before the one Enter.
  // The pane lock cannot exclude the attached person's keystrokes.
  await new Promise(resolve => setTimeout(resolve, 300));
  current = await read();
  if (current === '') return state.entered ? true : 'retry';
  if (!observe(current)) return 'hold';
  if (wasRead?.()) return 'hold';
  state.entered = false;
  sendEnter();
  state.entered = true;
  const submittedBy = Date.now() + (harness === 'agy' ? AGY_NOTIFY_SUBMIT_TIMEOUT_MS : 5000);
  do {
    current = await read();
    if (current === '') return true;
    if (!observe(current)) return 'hold';
    await new Promise(resolve => setTimeout(resolve, 150));
  } while (Date.now() < submittedBy);
  throw new Error(`notification in ${session} remained in the composer after one guarded Enter`);
}

// While a tmux client is attached, protect its draft until the composer is
// empty or the client detaches. Each check is bounded; the existing broker
// retains and retries the notice, not a local queue. A timeout or an unreadable
// pane is never permission to submit someone's unfinished text.

function tmuxClientCount(sessionName) {
  return new Promise((resolve, reject) => {
    execFile('tmux', ['list-clients', '-t', sessionName, '-F', '#{client_tty}'], { timeout: 5000 }, (err, stdout) => {
      if (err) reject(new Error(`list-clients failed for ${sessionName}: ${err.message}`));
      else resolve(String(stdout || '').split('\n').filter(line => line.trim()).length);
    });
  });
}

// Codex's composer is its last `›` line; empty, it holds only its dim
// placeholder (agent-runtime/status-classifier.mjs). Null when no composer is
// on the pane.
export function codexComposerText(styledPane) {
  if (dialogAwaitingKeypress(styledPane)) return null;
  const raw = String(styledPane || '').split('\n');
  const lines = raw.map(stripAnsi);
  // Wrapped/explicit continuation lines are indented; a typed continuation
  // beginning with the prompt glyph must not replace the real prompt.
  const at = lines.findLastIndex(line => line.startsWith('›'));
  if (at === -1) return null;
  let end = lines.length;
  while (end > at && !lines[end - 1].trim()) end--;
  let separator = end - 1;
  while (separator > at && lines[separator].trim()) separator--;
  if (separator <= at || !codexComposerFooter(lines.slice(separator + 1, end).map(line => line.trim()))) return null;
  return [stripGhostSpans(raw[at]).replace(/^› ?/, ''), ...lines.slice(at + 1, separator)]
    .join('\n');
}

// Mid-turn, a Codex composer holding input swaps its footer for
// `tab to queue message   N% context left`; Enter there submits into the
// running turn (measured on codex-cli 0.164.0, 2026-11-14). An empty
// mid-turn composer keeps the idle footer. Codex 0.170 also retains its
// model row above a queue hint without the context percentage.
function codexComposerFooter(footer) {
  const content = codexFooterContent(footer);
  return codexIdleFooter(footer)
    || (footer.length <= 2 && content.length === 1 && /^tab to queue message\s+\d+% context left$/.test(content[0]))
    || (footer.length === 2 && content.length === 2 && codexIdleFooter([content[0]]) && content[1] === 'tab to queue message');
}

export function codexComposerEmpty(styledPane) {
  const text = codexComposerText(styledPane);
  return text === null ? null : text === '';
}

// The notice lines this process typed into its Codex composer, newest last.
// They are what identifies a parked notice as ours: a 📬 line with anything
// a person added before or after it matches none of them.
const CODEX_TYPED_NOTICES = [];
const CODEX_TYPED_NOTICES_KEPT = 16;

function typeCodexNotice(session, line, state, sendKeys = text => execFileSync('tmux', ['send-keys', '-t', session, '--', text], { timeout: 5000 })) {
  state.text = line;
  CODEX_TYPED_NOTICES.push(line);
  if (CODEX_TYPED_NOTICES.length > CODEX_TYPED_NOTICES_KEPT) CODEX_TYPED_NOTICES.shift();
  sendKeys(line);
}

export function codexParkedNotice(composerText, typed = CODEX_TYPED_NOTICES) {
  if (!composerText) return null;
  return typed.findLast(line => noticeText(line) === noticeText(composerText)) ?? null;
}

const CODEX_NOTIFY_TYPE_TIMEOUT_MS = 5000;
const CODEX_NOTIFY_SUBMIT_TIMEOUT_MS = 5000;
// `codex queue` starts an app-server for each call: 2.95-5.54s measured on a
// loaded agent machine at load ~20 and 6.2-9.5s at load ~30 (2026-12-05), so
// 5s killed about one call in ten and every kill was reported as a failed
// notice. A failed call is checked against Codex's queue before any retry, so
// a longer deadline costs only waiting.
const CODEX_QUEUE_TIMEOUT_MS = 20_000;
const CODEX_NOTIFY_SUBMIT_ATTEMPTS = 3;
// How many failed showings of one Codex notice before the broker gives up.
export const CODEX_NOTIFY_DELIVERIES = 3;

// Detached Codex submission. Typed input reaches the composer a few
// characters at a time, slower on a long session: on hw7-writer-astra
// (2026-11-14) an Enter sent 400ms after the text was lost and the notice
// sat in the composer. So the Enter waits until the whole notice is shown
// and has stopped changing, and the notice leaving the composer is the
// proof it was submitted. Failing that, the error carries what the composer
// showed; the broker retries a bounded number of times, and a notice that
// reached the composer is pressed again rather than typed again.
export async function submitCodexNotice(session, state, {
  capture = tmuxCapturePaneStyled,
  sendEnter = () => execFileSync('tmux', ['send-keys', '-t', session, 'Enter'], { timeout: 5000 }),
  pollMs = 150,
  stillMs = 300,
  typeTimeoutMs = CODEX_NOTIFY_TYPE_TIMEOUT_MS,
  submitTimeoutMs = CODEX_NOTIFY_SUBMIT_TIMEOUT_MS,
} = {}) {
  const probe = noticeText(state.text);
  const read = async () => codexComposerText(await capture(session));
  const holds = text => text !== null && noticeText(text).includes(probe);
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  let current = null;
  let still = false;
  for (const deadline = Date.now() + typeTimeoutMs; ;) {
    current = await read();
    if (holds(current)) {
      state.seen = true;
      await sleep(stillMs);
      const again = await read();
      if (again === current) { still = true; break; }
      current = again;
    } else if (current === '' && state.seen) {
      // It left the composer. Only our own earlier Enter makes that a delivery.
      return state.entered ? true : 'retry';
    } else if (current && state.seen) return 'retry';
    if (Date.now() >= deadline) break;
    await sleep(pollMs);
  }
  // An unreadable frame proves neither that typing missed nor that an
  // already-seen notice left. Retain ownership across either kind of retry.
  if (current === null) throw new Error(`notification typed into ${session} could not be verified within ${typeTimeoutMs}ms: no readable composer; retaining the typed notice`);
  if (!state.seen) {
    if (current === '') for (const key of Object.keys(state)) delete state[key];
    throw new Error(`notification typed into ${session} never appeared in the composer within ${typeTimeoutMs}ms; composer showed ${JSON.stringify(current.slice(-300))}`);
  }
  if (!still && !holds(current)) return 'retry';
  for (let attempt = 1; attempt <= CODEX_NOTIFY_SUBMIT_ATTEMPTS; attempt++) {
    state.entered = false;
    sendEnter();
    state.entered = true;
    for (const deadline = Date.now() + submitTimeoutMs; Date.now() < deadline;) {
      await sleep(pollMs);
      current = await read();
      if (current !== null && !holds(current)) return true;
    }
  }
  throw new Error(`notification in ${session} not confirmed submitted after ${CODEX_NOTIFY_SUBMIT_ATTEMPTS} Enters; composer showed ${current === null ? 'no readable `›` composer' : JSON.stringify(current.slice(-300))}`);
}

// agy's composer is its last `>` line and that line's wrapped continuation.
export function agyComposerEmpty(styledPane) {
  const text = agyComposerText(styledPane);
  return text === null ? null : text === '';
}

function agyComposerText(styledPane) {
  if (dialogAwaitingKeypress(styledPane)) return null;
  const region = agyComposerRegion(String(styledPane || '').split('\n').map(line => stripGhostSpans(line)).join('\n'));
  return region === null ? null : region.replace(/^> ?/, '');
}

// True while this notice should be held for the person typing. Every way out
// of a hold is logged with how long it lasted.
export async function waitingForTypist(harness, composerEmpty, { heldSinceMs = null } = {}, {
  sessionName = process.env.FLEET_TMUX_SESSION,
  clientCount = tmuxClientCount,
  inspectDetached = false,
  capture = tmuxCapturePaneStyled,
  now = Date.now,
  log = line => process.stderr.write(line + '\n'),
  observeAttached = () => {},
} = {}) {
  if (!sessionName) return false;
  const held = heldSinceMs === null ? null : `${((now() - heldSinceMs) / 1000).toFixed(1)}s`;
  const say = what => log(`[fleet-channel] ${harness} notice in ${sessionName}: ${what}`);
  let clients;
  try {
    clients = await clientCount(sessionName);
  } catch (e) {
    if (!held) say(`client list unreadable (${e.message}); retaining notice for retry`);
    return true;
  }
  observeAttached(clients > 0);
  if (clients === 0 && !inspectDetached) {
    if (held) say(`detached after ${held} held; delivering now`);
    return false;
  }
  let empty;
  try {
    empty = composerEmpty(await capture(sessionName));
  } catch (e) {
    if (!held) say(`pane unreadable (${e.message}); retaining notice for retry`);
    return true;
  }
  if (empty === null) {
    if (!held) say('no editable composer found on the pane; retaining notice for retry');
    return true;
  }
  if (empty) {
    if (held) say(clients > 0 ? `held ${held} while attached until the composer emptied; delivering now`
      : `held ${held}; detached composer empty, delivering now`);
    return false;
  }
  if (heldSinceMs === null) say(inspectDetached ? 'composer is not empty; retaining notice until empty' : 'attached and the composer is not empty; retaining notice until empty or detached');
  return true;
}

// This agent's notifications, from the broker. Started once the channel has
// logged in and the harness is listening (`armBrokerInbox`); until /nats
// answers, the inbox keeps trying and logs why. The server writes the notice
// text.
let _brokerInbox = null;
let _brokerInboxAgentId = null;
let _channelDiagnostics = null;
const TERMINAL_NOTICE_DELIVERIES = { agy: AGY_NOTIFY_DELIVERIES, codex: CODEX_NOTIFY_DELIVERIES };

// What the broker inbox hands each notification to.
export function surfaceBrokerNotice(payload, hold = {}, info = null) {
  const eventIds = payload.event_ids ?? payload.eventIds;
  return deliverChannelNotice(payload.text, {
    event_type: 'notification',
    priority: payload.priority,
    eventIds,
    // An ID-less envelope can still be identified on JetStream redelivery.
    publication: !eventIds?.length && info?.stream && info.streamSequence > 0 && info.timestampNanos > 0
      ? `${info.stream}/${info.streamSequence}/${info.timestampNanos}` : null,
    unread: payload.unread,
    msgId: payload.msgId,
    publishedAtMs: payload.publishedAtMs ?? (Number.isFinite(Number(info?.timestampNanos)) && Number(info.timestampNanos) > 0
      ? Math.floor(Number(info.timestampNanos) / 1e6)
      : undefined),
    fromBroker: true,
  }, hold);
}

async function ensureBrokerInbox() {
  const agentId = activeAgentId();
  if (!agentId || (_brokerInbox && _brokerInboxAgentId === agentId)) return;
  if (_brokerInbox) {
    const previous = _brokerInbox;
    _brokerInbox = null;
    await previous.stop();
  }
  const harness = harnessKindFromEnv();
  const inbox = createBrokerInbox({
    url: brokerSocketUrl(TLDA_FLEET_WS_SERVER, _tldaToken),
    agentId,
    surface: surfaceBrokerNotice,
    // Until a Claude has called a tool, a notice shown may have reached no
    // listener; it is handed back and shown again (see `_clientListedTools`).
    heard: () => _clientHasRequested || !claudeHarness(),
    log: line => process.stderr.write(line + '\n'),
    diagnostic: (event, detail) => { void _channelDiagnostics?.record(event, detail); },
    ...(TERMINAL_NOTICE_DELIVERIES[harness] ? {
      maxFailedDeliveries: TERMINAL_NOTICE_DELIVERIES[harness],
      gaveUp: ({ text, attempts, error }) => logEvent({ type: 'notice-undelivered', agent: agentId, harness, tmuxSession: process.env.FLEET_TMUX_SESSION || null, attempts, text, error }),
    } : {}),
  });
  _brokerInbox = inbox;
  _brokerInboxAgentId = agentId;
  try {
    await inbox.start();
  } catch (e) {
    if (_brokerInbox === inbox) _brokerInbox = null;
    await inbox.stop();
    process.stderr.write(`[broker-inbox] not consuming notifications: ${e.message}\n`);
  }
}

export async function __stopBrokerInboxForTest() {
  const inbox = _brokerInbox;
  _brokerInbox = null;
  _brokerInboxAgentId = null;
  await inbox?.stop();
}

// Register this channel's socket under the current agent id. Called from
// onOpen and from the login tool (which repairs a channel that opened before
// the identity landed). Sending twice for one id is coalesced by key.
function sendChannelLogin() {
  const loginAgentId = activeAgentId();
  if (!loginAgentId) return null;
  const route = loginRouteFields();
  const loginBody = {
    agent_id: loginAgentId,
    local_agent_id: process.env.FLEET_LOCAL_ID || undefined,
    tmux_session: route.detectedTmux || undefined,
    cwd: route.cwd || undefined,
    project: route.project,
    machine_id: route.machineId,
    env_name: route.envName,
    daemon_key: route.daemonKey || undefined,
    metadata: { kind: harnessFromEnv().kind },
    // This socket registers for pushes and ignores its reply: the server
    // must not hand it the return notice, which is the agent's mail. Without
    // the flag the channel login consumes a parked notice first and the
    // agent's own login receives nothing.
    channel: true,
  };
  // In a try: `durable()` resolves the coalesce entry SYNCHRONOUSLY, so a
  // throw here escapes into ResilientWS's 'open' listener, which has no
  // catch — the socket is left open and unregistered and the stderr line
  // below never runs. Report it and let the flush retry instead.
  let loginPromise = null;
  try {
    loginPromise = mcpFleetTransport.durable('login', loginBody, {
      coalesceKey: channelLoginCoalesceKey(loginAgentId, loginBody),
    });
    _channelLoginId = loginAgentId;
  } catch (e) {
    process.stderr.write(`[fleet-channel] login send refused for ${loginAgentId}: ${e.message}\n`);
  }
  return loginPromise;
}

function startChannelWS({ bootstrap = false } = {}) {
  if (!activeAgentId() && !bootstrap) return;
  if (_channelRWS) return;

  _channelRWS = new ResilientWS({
    headers: () => _tldaToken ? { Authorization: `Bearer ${_tldaToken}` } : {},
    url: () => activeAgentId()
      ? `${TLDA_FLEET_WS_SERVER}/ws/fleet?agent=${encodeURIComponent(activeAgentId())}`
      : `${TLDA_FLEET_WS_SERVER}/ws/fleet`,
    label: 'fleet-channel',
    heartbeatTimeoutMs: 45000,
    connectAttemptTimeoutMs: 10000,
    log: (s) => process.stderr.write(s + '\n'),
    onOpen: () => {
      _reconnectBuffer.resolveConnected();
      const reconnect = _channelHasOpened;
      _channelHasOpened = true;
      // Consume notifications when the HARNESS can hear them, not when this
      // socket opened. Those are unrelated clocks: measured on one reconnect, a
      // notice emitted at 20:22:45.277 and the client registered its channel
      // listener at 20:22:46.015 — 738ms later — so `server.notification()`
      // resolved into a client that was not subscribed yet. No error, no log, and
      // the notice was gone. The stdio connect alone took 6151ms, so no constant
      // is right here; the client's own first request is the fact we need.
      // (Plus a 60s backstop inside for the client that never calls in.)
      armBrokerInbox();
      if (!activeAgentId()) return;
      const loginPromise = sendChannelLogin();
      loginPromise
        ?.then(() => flushFleetTransport({ limit: 100 }))
        ?.catch(e => process.stderr.write(`[fleet-channel] re-login/flush failed: ${e.message}\n`));
      process.stderr.write(`[fleet-channel] ${reconnect ? 're-' : ''}logged-in ${activeAgentId()}\n`);
    },
    onActivity: () => {
      resetWsRequestIdleTimers(_wsPending);
    },
    onMessage: (msg) => {
      if (msg.id && _wsPending.has(msg.id)) {
        const { resolve, reject } = _wsPending.get(msg.id);
        if (msg.error) {
          const detail = typeof msg.error === 'object' && msg.error !== null ? msg.error : { message: msg.error };
          const err = new Error(detail.message || String(msg.error));
          Object.assign(err, detail);
          // The server saw this request and refused it. Set after the assign so a
          // server-supplied field can't clear it. This is the only signal that
          // makes an operation terminal (isRetryableTransportError).
          err.serverRejected = true;
          reject(err);
        }
        else {
          resolve(msg.result);
        }
        return;
      }
    },
    onClose: () => {
      rejectWsRequests(_wsPending, ({ type }) => new Error(`WS connection closed (type=${type})`));
    },
  });
  _channelRWS.connect();
}

// --- Tmux session detection (for registration only) ---
let _tmuxSession = process.env.FLEET_TMUX_SESSION || null;
if (!_tmuxSession) {
  try {
    const s = execSync('tmux display-message -p "#{session_name}"', { encoding: 'utf8', timeout: 1000 }).trim();
    if (s.startsWith('fleet-')) _tmuxSession = s;
  } catch {}
}

export function initFleet(serverInstance) {
  server = serverInstance;
  if (!_channelDiagnostics) {
    try {
      _channelDiagnostics = createChannelDiagnostics({ directory: path.join(CONFIG_DIR, 'mcp-logs'), agentId: activeAgentId(), harness: process.env.FLEET_HARNESS });
      void _channelDiagnostics.record('process.started');
    } catch (error) {
      process.stderr.write(`[mcp-channel-log] could not open diagnostic log: ${error.code || 'unknown error'}\n`);
    }
  }
  if (activeAgentId()) startChannelWS();
}

export function recordMcpExit(code, reason) {
  _channelDiagnostics?.exit(code, reason);
}

/**
 * The harness sent this MCP a request, so it is running turns and its channel
 * listener is registered. This is the trigger for announcing queued mail.
 *
 * A request is the only evidence available here that the client is actually
 * listening. The transport being connected is not that -- `index.mjs` awaits
 * `server.connect(transport)` before the channel starts, and the notice was
 * STILL dropped, because the client registers its channel handler later still.
 *
 * Both directions matter. On a cold start the channel opens before the harness
 * is ready, so the flush waits here. On a reconnect inside a live session the
 * harness is already listening, so `startChannelWS` flushes immediately rather
 * than waiting for the agent to happen to call something.
 */
export function noteClientRequest() {
  _clientHasRequested = true;
  if (!_brokerPendingOnClient) return;
  _brokerPendingOnClient = false;
  if (_brokerFallbackTimer) {
    clearTimeout(_brokerFallbackTimer);
    _brokerFallbackTimer = null;
  }
  void ensureBrokerInbox();
}

/** Claude listed this MCP's tools: see `_clientListedTools`. */
export function noteClientListedTools() {
  _clientListedTools = true;
  if (!claudeHarness() || !_brokerPendingOnClient) return;
  _brokerPendingOnClient = false;
  void ensureBrokerInbox();
}
