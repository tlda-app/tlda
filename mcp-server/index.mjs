#!/usr/bin/env node
/**
 * Unified MCP Server — tlda project tools + fleet agent tools.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import {
  deliverOperationMailboxCompletion,
  getFleetTools,
  handleFleetTool,
  initFleet,
  noteClientRequest,
  operationMailboxStartedResult,
  setAgentPreambleDoc,
  startOperationMailbox,
  TLDA_INSTRUCTIONS,
} from './fleet-tools.mjs';
import http from 'http';
import fs from 'fs';
import os from 'os';
import crypto from 'crypto';
import { spawn, execSync, execFileSync } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import { connectSSE } from '../shared/sse-parser.mjs';
import { WebSocketServer } from 'ws';
import { getIndexAbove } from '@tldraw/utils';
import { findRenderedText } from './svg-text.mjs';
import { initDataSource, readJsonSync, readJson, readManifestSync, readManifest, localProjectDir, isRemote } from './data-source.mjs';
import { resolveToken } from './resolve-token.mjs';
import { annotationWhere, formatHighlight, formatNote } from './format-annotation.mjs';
import { formatDisplayTimestamp } from '../shared/display-time.mjs';
import { stageNote, stageHighlight, stageCard } from './lib/annotate.mjs';
import { resolveMarkdownSelectorBody } from './lib/markdown-selector-body.mjs';
import {
  isHtmlDoc, docToCanvas, canvasToDoc, getPageWidth,
  pdfToCanvas, canvasToPdf, htmlToCanvas, canvasToHtml, loadHtmlLayout,
  PDF_WIDTH, PDF_HEIGHT, PAGE_WIDTH, PAGE_HEIGHT, PAGE_GAP,
} from './lib/formatCoords.mjs';
import { harnessFromEnv } from './lib/harness-adapters.mjs';
import { parseRevealSlides } from '../server/lib/slides-parser.mjs';
import {
  artifactIdFor,
  assembleDeckReadBlocks,
  captureArtifactsRoot,
  captureRefusal,
  deckDocPath,
  extractSlidesBridge,
  findReusableCapture,
  fragmentRef,
  loadPointerRecord,
  mergeCaptureStates,
  pointerRecordPath,
  readRunnerSha,
  readWalkVersion,
  resolveCaptureOpts,
  RESOLUTION_PRESETS,
  resolveSelection,
  savePointerRecord,
  sha256Hex,
  unsupportedIdentity,
} from './lib/deck-capture.mjs';
import {
  CHAPTER_CANDIDATES,
  assembleChapterViewText,
  chapterViewArtifactId,
  chapterViewArtifactsRoot,
  chapterViewIdMatches,
  chapterViewIdentity,
  chapterViewRecordPath,
  chapterCaptureMismatches,
  extractMeasurementBridge,
  normalizeViewSelection,
  selectViewBlocks,
} from './lib/document-view.mjs';

import { CONFIG_DIR, getActiveEnvName, getFleetServerUrl, getServerUrl, DEFAULT_PORT } from '../shared/config.mjs'
import { tldaFetch as _tldaFetch } from '../shared/http-client.mjs'
import { uploadBufferToServer, uploadFileToServer } from '../shared/chat-file-processing.mjs'
import { sha256Buffer } from '../shared/inbox-reference-materialization.mjs'
import { daemonLifecycleSocketPath } from '../shared/daemon-socket-path.mjs'
import { callLocalDaemonRpc } from '../shared/local-daemon-rpc.mjs'
import { rebuildAcceptedRevisionAndWait } from '../shared/accepted-revision-rebuild.mjs'

const TLDA_TOKEN = resolveToken();
const TLDA_AUTH_HEADERS = TLDA_TOKEN ? { 'Authorization': `Bearer ${TLDA_TOKEN}` } : {};
const TLDA_SERVER = getServerUrl();
const TLDA_DAEMON_SOCKET = daemonLifecycleSocketPath(CONFIG_DIR, getActiveEnvName() || process.env.TLDA_ENV || 'default');
// Separate sync server for shapes/signals (e.g. Fly.io); defaults to the active
// store server when no split-sync override is configured.
const TLDA_SYNC_SERVER = process.env.TLDA_SYNC_SERVER || TLDA_SERVER;
const STORE_IS_LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(TLDA_SERVER);
const ALLOW_LOCAL_DOC_DISK = !!process.env.TLDA_SYNC_SERVER || STORE_IS_LOCAL;
// ---- REST API helpers (shape CRUD via @tldraw/sync rooms) ----

async function serverFetch(urlPath, options = {}) {
  return _tldaFetch(urlPath, {
    method: options.method,
    body: options.body,
    headers: options.headers,
    server: TLDA_SYNC_SERVER,
  });
}

async function fetchShapes(projectName, typeFilter) {
  const qs = typeFilter ? `?type=${typeFilter}` : '';
  return serverFetch(`/api/projects/${projectName}/shapes${qs}`);
}

async function fetchShape(projectName, shapeId) {
  const id = shapeId.startsWith('shape:') ? shapeId : `shape:${shapeId}`;
  return serverFetch(`/api/projects/${projectName}/shapes/${encodeURIComponent(id)}`);
}

/** Get the next available shape index (above all existing shapes). */
async function getNextShapeIndex(projectName) {
  let maxIndex = 'a1';
  try {
    const allShapes = await fetchShapes(projectName);
    for (const s of allShapes) {
      if (s.typeName === 'shape' && s.index && s.index > maxIndex) {
        maxIndex = s.index;
      }
    }
  } catch (e) { process.stderr.write(`[mcp] shape index scan failed: ${e.message}\n`); }
  return getIndexAbove(maxIndex);
}

async function createShapeRest(projectName, shape) {
  return serverFetch(`/api/projects/${projectName}/shapes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(shape),
  });
}

async function updateShapeRest(projectName, shapeId, updates) {
  const id = shapeId.startsWith('shape:') ? shapeId : `shape:${shapeId}`;
  return serverFetch(`/api/projects/${projectName}/shapes/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(updates),
  });
}

async function deleteShapeRest(projectName, shapeId) {
  const id = shapeId.startsWith('shape:') ? shapeId : `shape:${shapeId}`;
  return serverFetch(`/api/projects/${projectName}/shapes/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

async function broadcastSignalRest(projectName, key, data) {
  return serverFetch(`/api/projects/${projectName}/signal`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key, ...data }),
  });
}

async function readSignalRest(projectName, key) {
  try {
    return await serverFetch(`/api/projects/${projectName}/signal/${encodeURIComponent(key)}`);
  } catch {
    return null;
  }
}

const UNDERSTANDING_RIBBON_ID = 'shape:understanding-ribbon';
const UNDERSTANDING_COALESCE_GAP_PX = 1.5;

function shortText(value, max = 160) {
  if (value == null) return undefined;
  const text = String(value).replace(/\s+/g, ' ').trim();
  if (!text) return undefined;
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

function understandingIdentityKey(seg) {
  return [
    seg.status,
    seg.approvedAtCommit ?? '',
    seg.stale ? 1 : 0,
    seg.staleAt ?? '',
    seg.checkedById ?? '',
    seg.checkedByName ?? '',
    seg.checkedAt ?? '',
    seg.reason ?? '',
    seg.method ?? '',
    seg.taskId ?? '',
    seg.eventId ?? '',
  ].join('\u0000');
}

function normalizeUnderstandingSegments(segments) {
  const colored = segments
    .filter(s => s.status !== 'unchecked' && s.y2 - s.y1 > 0)
    .sort((a, b) => a.y1 - b.y1 || a.y2 - b.y2 ||
      (understandingIdentityKey(a) < understandingIdentityKey(b) ? -1 :
        understandingIdentityKey(a) > understandingIdentityKey(b) ? 1 : 0));

  const out = [];
  for (const seg of colored) {
    const last = out[out.length - 1];
    if (last && understandingIdentityKey(last) === understandingIdentityKey(seg) &&
        seg.y1 <= last.y2 + UNDERSTANDING_COALESCE_GAP_PX) {
      if (seg.y2 > last.y2) {
        last.y2 = seg.y2;
        last.endLine = seg.endLine;
        last.endFile = seg.endFile;
      }
    } else {
      out.push({ ...seg });
    }
  }
  return out;
}

function mergeUnderstandingSegment(existing, newSeg) {
  const result = [];
  for (const seg of existing) {
    if (seg.y2 <= newSeg.y1 || seg.y1 >= newSeg.y2) {
      result.push(seg);
      continue;
    }
    if (seg.y1 < newSeg.y1) {
      result.push({ ...seg, y2: newSeg.y1, endLine: newSeg.startLine, endFile: newSeg.startFile });
    }
    if (seg.y2 > newSeg.y2) {
      result.push({ ...seg, y1: newSeg.y2, startLine: newSeg.endLine, startFile: newSeg.endFile });
    }
  }
  if (newSeg.status !== 'unchecked') result.push(newSeg);
  result.sort((a, b) => a.y1 - b.y1);
  return normalizeUnderstandingSegments(result);
}

function understandingProvenanceFromArgs(args) {
  const checkedById = shortText(args.userId || process.env.FLEET_ID, 120);
  const checkedByName = shortText(args.displayName || process.env.FLEET_NAME, 120);
  return {
    ...(checkedById ? { checkedById } : {}),
    ...(checkedByName ? { checkedByName } : {}),
    checkedAt: Date.now(),
    ...(shortText(args.reason) ? { reason: shortText(args.reason) } : {}),
    ...(shortText(args.method, 80) ? { method: shortText(args.method, 80) } : {}),
    ...(shortText(args.taskId, 120) ? { taskId: shortText(args.taskId, 120) } : {}),
    ...(shortText(args.eventId, 120) ? { eventId: shortText(args.eventId, 120) } : {}),
  };
}

function formatUnderstandingRange(seg) {
  const lo = Math.min(seg.startLine, seg.endLine);
  const hi = Math.max(seg.startLine, seg.endLine);
  const file = seg.startFile || seg.endFile || '';
  return `${file ? `${file}:` : ''}${lo}-${hi}`;
}

function formatUnderstandingProvenance(seg) {
  const bits = [];
  const checker = seg.checkedByName || seg.checkedById;
  if (checker) bits.push(`checked by ${checker}`);
  if (typeof seg.checkedAt === 'number') bits.push(formatDisplayTimestamp(seg.checkedAt));
  if (seg.method) bits.push(`method: ${seg.method}`);
  if (seg.taskId) bits.push(`task: ${seg.taskId}`);
  if (seg.eventId) bits.push(`event: ${seg.eventId}`);
  if (seg.reason) bits.push(`reason: ${shortText(seg.reason, 100)}`);
  return bits.join('; ');
}

function formatUnderstandingSummary(segments) {
  const sorted = [...segments].sort((a, b) =>
    Math.min(a.startLine, a.endLine) - Math.min(b.startLine, b.endLine));
  const groups = new Map();
  for (const seg of sorted) {
    const checker = seg.checkedByName || seg.checkedById || 'unknown checker';
    const stale = seg.stale ? 'stale' : 'fresh';
    const reason = seg.reason ? shortText(seg.reason, 80) : '';
    const key = `${seg.status}\u0000${stale}\u0000${checker}\u0000${reason}`;
    const cur = groups.get(key) || { status: seg.status, stale, checker, reason, count: 0 };
    cur.count += 1;
    groups.set(key, cur);
  }

  let summary = `${sorted.length} segment(s)\n`;
  summary += 'Grouped:\n';
  for (const g of [...groups.values()].sort((a, b) =>
    a.status.localeCompare(b.status) || a.stale.localeCompare(b.stale) || a.checker.localeCompare(b.checker))) {
    summary += `  ${g.status}/${g.stale} by ${g.checker}: ${g.count}`;
    if (g.reason) summary += ` - ${g.reason}`;
    summary += '\n';
  }
  summary += 'Segments:\n';
  for (const seg of sorted) {
    const stale = seg.stale ? 'stale' : 'fresh';
    const prov = formatUnderstandingProvenance(seg);
    summary += `  ${formatUnderstandingRange(seg)}: ${seg.status} (${stale})`;
    if (prov) summary += ` - ${prov}`;
    summary += '\n';
  }
  return summary;
}

/**
 * Connect to signal SSE stream. Returns { close() }.
 * Calls onSignal(signal) for each signal broadcast ({key, ...data, timestamp}).
 */
function connectSignalStream(projectName, onSignal) {
  const stream = connectSSE({
    url: `${TLDA_SYNC_SERVER}/api/projects/${projectName}/signal/stream`,
    headers: TLDA_AUTH_HEADERS,
    onEvent: onSignal,
    onEnd() {
      console.error(`[SSE] Signal stream ${projectName} ended, reconnecting...`);
      setTimeout(() => stream.reconnect(), 3000);
    },
    onError() {
      console.error(`[SSE] Signal stream ${projectName} error, reconnecting...`);
      setTimeout(() => stream.reconnect(), 5000);
    },
  });
  return stream;
}

/**
 * Connect to shape change SSE stream. Returns { close() }.
 * Calls onChange() whenever shapes change in the sync room.
 */
function connectShapeStream(projectName, onChange) {
  const stream = connectSSE({
    url: `${TLDA_SYNC_SERVER}/api/projects/${projectName}/shapes/stream`,
    headers: TLDA_AUTH_HEADERS,
    onEvent: onChange,
    onEnd() {
      console.error(`[SSE] Shape stream ${projectName} ended, reconnecting...`);
      setTimeout(() => stream.reconnect(), 3000);
    },
    onError() {
      console.error(`[SSE] Shape stream ${projectName} error, reconnecting...`);
      setTimeout(() => stream.reconnect(), 5000);
    },
  });
  return stream;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const SNAPSHOT_PATH = '/tmp/tldraw-snapshot.json';
const SCREENSHOT_PATH = '/tmp/annotated-view.png';

/** Check if a document has built pages. Returns { ok, pages, buildStatus } or { ok: false, reason }. */
async function checkProjectBuildStatus(projectName) {
  const sUrl = getServerUrl();
  try {
    const res = await fetch(`${sUrl}/api/projects/${projectName}`, { headers: TLDA_AUTH_HEADERS });
    if (res.ok) {
      const info = await res.json();
      if (!info.pages || info.pages === 0) {
        const status = info.buildStatus || 'unknown';
        if (status === 'building') return { ok: false, reason: `Document "${projectName}" is currently building — no pages available yet` };
        return { ok: false, reason: `Document "${projectName}" has no built pages (build status: ${status})` };
      }
      return { ok: true, pages: info.pages, buildStatus: info.buildStatus };
    }
    if (ALLOW_LOCAL_DOC_DISK) return checkProjectBuildStatusDisk(projectName);
    return { ok: false, reason: `Document "${projectName}" status check failed on ${sUrl}: HTTP ${res.status}` };
  } catch (e) {
    if (ALLOW_LOCAL_DOC_DISK) {
      const diskResult = checkProjectBuildStatusDisk(projectName);
      if (diskResult.ok) return diskResult;
      if (e?.cause?.code === 'ECONNREFUSED' || e?.code === 'ECONNREFUSED') {
        if (process.env.TLDA_SYNC_SERVER) return diskResult;
        return { ok: false, reason: `Server is not running (connection refused on port ${DEFAULT_PORT}). Start it with "tlda server start"` };
      }
      return diskResult;
    }
    if (e?.cause?.code === 'ECONNREFUSED' || e?.code === 'ECONNREFUSED') {
      return { ok: false, reason: `Document "${projectName}" status check failed: ${sUrl} is unreachable` };
    }
    return { ok: false, reason: `Document "${projectName}" status check failed on ${sUrl}: ${e.message}` };
  }
}

/** Local-store status check: read project.json directly when disk mode is allowed. */
function checkProjectBuildStatusDisk(projectName) {
  const projDir = path.join(PROJECT_ROOT, 'server', 'projects', projectName);
  const projJson = path.join(projDir, 'project.json');
  try {
    const info = JSON.parse(fs.readFileSync(projJson, 'utf8'));
    if (!info.pages || info.pages === 0) {
      const status = info.buildStatus || 'unknown';
      if (status === 'building') return { ok: false, reason: `Document "${projectName}" is currently building — no pages available yet` };
      return { ok: false, reason: `Document "${projectName}" has no built pages (build status: ${status})` };
    }
    return { ok: true, pages: info.pages, buildStatus: info.buildStatus };
  } catch {
    return { ok: false, reason: `Project "${projectName}" not found on server. Run "tlda project status ${projectName}" or "tlda project errors ${projectName}" to investigate.` };
  }
}

// Doc-asset source: fetch over HTTP from the active config's STORE when that
// store is a remote origin; read disk otherwise. Derived from store.http (config),
// NOT a raw TLDA_SERVER env — so the asset origin can't diverge from the fleet the
// agent joined (a spawned remote agent on the Mini has no local output/ to read, so
// it must HTTP from store). Disk mode is preserved for a local store (localhost,
// same-machine dev) and the internal harness-projected room transport
// (TLDA_SYNC_SERVER — not a user-facing config selector; named configs remain
// the public configuration surface for database/store selection). The published
// triage clone reads assets from disk while shapes sync elsewhere).
initDataSource(PROJECT_ROOT, ALLOW_LOCAL_DOC_DISK ? null : TLDA_SERVER);

// ---- Lookup.json support ----

function loadLookup(projectName) {
  return readJsonSync(projectName, 'lookup.json');
}

async function loadLookupAsync(projectName) {
  return await readJson(projectName, 'lookup.json');
}

function lookupLine(projectName, lineNum, file) {
  const lookup = loadLookup(projectName);
  if (!lookup?.lines) return null;
  return _lookupLineInData(lookup, lineNum, file);
}

async function lookupLineAsync(projectName, lineNum, file) {
  const lookup = await loadLookupAsync(projectName);
  if (!lookup?.lines) return null;
  return _lookupLineInData(lookup, lineNum, file);
}

function _lookupLineInData(lookup, lineNum, file) {
  let entry = null;
  if (file) {
    const fname = path.basename(file);
    entry = lookup.lines[`${fname}:${lineNum}`];
  }
  if (!entry) entry = lookup.lines[lineNum.toString()];
  if (!entry) return null;
  return { page: entry.page, x: entry.x, y: entry.y, content: entry.content, texFile: lookup.meta?.texFile };
}

// Find the source (file, 1-based line) where `\label{label}` is written. The
// .aux-derived source map has the label's page/number but not its line; the
// label's true line is its definition site in the .tex. Scans the doc's real
// build files — the distinct .tex files synctex recorded in the source map's
// `pages` index (so junk/old .tex in the source dir are ignored) — plus the
// main file. Returns { file, line } or null. `\label{ }` whitespace tolerated.
function findLabelLine(sourceDir, sourceMap, mainFile, label) {
  const files = new Set();
  for (const entries of Object.values(sourceMap?.pages || {})) {
    for (const e of entries) if (e?.file && e.file.endsWith('.tex')) files.add(e.file);
  }
  if (mainFile) files.add(mainFile);
  const exact = `\\label{${label}}`;
  const reLabel = new RegExp('\\\\label\\{\\s*' + label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*\\}');
  for (const rel of files) {
    let text;
    try { text = fs.readFileSync(path.join(sourceDir, rel), 'utf8'); } catch { continue; }
    let idx = text.indexOf(exact);
    if (idx === -1) { const m = text.match(reLabel); if (m) idx = m.index; }
    if (idx === -1) continue;
    const line = text.slice(0, idx).split('\n').length;
    return { file: rel, line };
  }
  return null;
}

// ---- education gate for non-Claude agents ----
//
// Mirrors Claude's PreToolUse skill mandate at the MCP boundary. Claude agents
// are gated by their harness hook and never reach this path. Goose/DeepSeek
// agents have no such hook, so we enforce the SAME qualifications rules here,
// against the tlda server's existing /api/education/check endpoint. On a gated
// call we BLOCK and name the owed skill(s). Goose clears that by loading the
// skill with native Summon; other non-Claude agents clear it by reading the
// SKILL.md natively. Any agent may instead call
// `dismiss(skills:[…], reason:"…")` if it judges one irrelevant, which
// records the dismissal and shows Skip the reason. The block is sticky: the
// server re-derives the owed set each call, so it lifts only once the agent has
// loaded/read or dismissed every required skill, exactly like the Claude gate.
//
// Fail-OPEN by design: if the endpoint is down/unreachable the gate returns null
// so a tool is never broken by it. That is not a silent fallback — the gate is
// advisory infrastructure, not the tool's output — and every fail-open is logged
// to stderr so an outage is visible rather than swallowed.
//
// `chat` is deliberately NOT gated: it is the accessibility-critical channel to
// Skip, and a dropped retry there would lose a message. Only the producing tools
// (report), where a missed retry is harmless, gate.
const GATED_MCP_TOOLS = {
  report:        { tool: 'tlda/report' },
};

async function eduCheckOwedSkills(toolNorm, { file = '', content = '' } = {}) {
  const agentId = process.env.FLEET_ID;
  if (!agentId || !TLDA_SERVER) return [];
  try {
    const qs = new URLSearchParams({ tool: toolNorm });
    if (file) qs.set('file', file);
    if (content) qs.set('content', content.slice(0, 2000));
    const res = await fetch(`${TLDA_SERVER}/api/education/check/${encodeURIComponent(agentId)}?${qs}`, { headers: TLDA_AUTH_HEADERS, signal: AbortSignal.timeout(3000) });
    if (!res.ok) { process.stderr.write(`[education-gate] check returned ${res.status} for ${toolNorm} — failing open\n`); return []; }
    const j = await res.json();
    if (Array.isArray(j?.skills) && j.skills.length) return j.skills;
    if (j?.skill) return [j.skill];
    return [];
  } catch (e) {
    process.stderr.write(`[education-gate] check unreachable for ${toolNorm} (${e.message}) — failing open\n`);
    return [];
  }
}

async function eduCreditSkillRead(skillName) {
  const agentId = process.env.FLEET_ID;
  if (!agentId || !TLDA_SERVER || !skillName) return;
  try {
    await fetch(`${TLDA_SERVER}/api/education/check/${encodeURIComponent(agentId)}?tool=Skill&skill=${encodeURIComponent(skillName)}`, { headers: TLDA_AUTH_HEADERS, signal: AbortSignal.timeout(3000) });
  } catch (e) {
    process.stderr.write(`[education-gate] credit failed for ${skillName} (${e.message})\n`);
  }
}

// Returns a blocked-tool result (named owed skills + read-or-dismiss instructions)
// or null to proceed.
async function educationGate(name, args) {
  const harness = harnessFromEnv();
  if (!harness.educationGate) return null;          // claude has its own hook; never double-gate
  const spec = GATED_MCP_TOOLS[name];
  if (!spec) return null;
  const input = { file: spec.file ? spec.file(args) : '', content: spec.content ? spec.content(args) : '' };
  const owed = await eduCheckOwedSkills(spec.tool, input);
  if (!owed.length) return null;
  const list = owed.map(s => `\`${s}\``).join(', ');
  const dismissArg = owed.map(s => `"${s}"`).join(', ');
  const isGoose = harness.kind === 'goose';
  const satisfyLines = isGoose
    ? [
        `• Load each named skill with Goose Summon.`,
        `  Example: ask Summon to load ${owed.map(s => `"${s}"`).join(', ')}.`,
      ]
    : [
        `• Load each named skill with your native skill tool:`,
        `  ${owed.map(s => `skill("${s}")`).join('\n  ')}`,
      ];
  const text = [
    `⚠️ Before \`${name}\`, you must clear ${owed.length} required skill(s): ${list}.`,
    `These are the same playbook(s) a Claude agent is force-gated into here.`,
    ``,
    `Do ONE of these for each, then call \`${name}\` again:`,
    ...satisfyLines,
    `• Or, if it genuinely does not apply to what you are doing, decline it —`,
    `  dismiss(skills: [${dismissArg}], reason: "<why it does not apply>").`,
    `  A reason is required and is shown to Skip.`,
    ``,
    `The block lifts once every required skill is loaded/read or dismissed.`,
  ].join('\n');
  return { content: [{ type: 'text', text }], isError: true };
}

// ---- @label cross-reference validation ----

const AT_REF_PATTERN = /(?<![\\@\w])@([\w:.-]+)/g

function validateRefs(text, projectName) {
  if (!text) return { warnings: [], refs: [] }
  const refs = []
  let match
  const re = new RegExp(AT_REF_PATTERN.source, 'g')
  while ((match = re.exec(text)) !== null) {
    refs.push(match[1])
  }
  if (refs.length === 0) return { warnings: [], refs: [] }

  const sm = readJsonSync(projectName, 'source-map.json')
  const labels = sm?.labels || []
  const labelSet = new Set(labels.map(e => e.label))

  const warnings = []
  const resolved = []
  for (const ref of refs) {
    if (labelSet.has(ref)) {
      const entry = labels.find(e => e.label === ref)
      resolved.push({ ref, entry })
    } else {
      const similar = labels
        .filter(e => e.label.includes(ref.split(':').pop()) || ref.includes(e.label.split(':').pop()))
        .slice(0, 3)
        .map(e => e.label)
      warnings.push({ ref, similar })
    }
  }
  return { warnings, refs: resolved }
}

function formatRefWarnings(validation) {
  if (validation.warnings.length === 0) return ''
  const lines = validation.warnings.map(w => {
    const hint = w.similar.length > 0 ? ` (similar: ${w.similar.join(', ')})` : ''
    return `@${w.ref}${hint}`
  })
  return `\n⚠️ Broken refs: ${lines.join(', ')}`
}

// Coordinate mapping now lives in lib/formatCoords.mjs (imported above)

function findNearbyLines(projectName, canvasBBox) {
  const lookup = loadLookup(projectName);
  if (!lookup?.lines) return [];

  // Convert bbox corners to doc-local coordinates
  const topLeft = canvasToDoc(projectName, canvasBBox.minX, canvasBBox.minY);
  const bottomRight = canvasToDoc(projectName, canvasBBox.maxX, canvasBBox.maxY);
  const page = topLeft.page; // assume stroke doesn't span pages

  // Y margin: generous to catch lines near the stroke
  const yMargin = 15; // PDF points
  // X matching: only require overlap if stroke is wide (horizontal).
  // For vertical strokes (brackets, margin marks), match by Y only.
  const strokeW = bottomRight.pdfX - topLeft.pdfX;
  const useXFilter = strokeW > 50; // only filter X for wide horizontal strokes

  const matches = [];
  for (const [lineNum, entry] of Object.entries(lookup.lines)) {
    if (entry.page !== page) continue;
    if (entry.y < topLeft.pdfY - yMargin || entry.y > bottomRight.pdfY + yMargin) continue;
    if (useXFilter && (entry.x > bottomRight.pdfX + 20 || entry.x < topLeft.pdfX - 20)) continue;
    matches.push({ line: parseInt(lineNum), content: entry.content, x: entry.x, y: entry.y });
  }
  matches.sort((a, b) => a.line - b.line);
  return matches;
}

// ---- HTML search index text extraction ----

function loadSearchIndex(projectName) {
  return readJsonSync(projectName, 'search-index.json');
}

function findHtmlRenderedText(projectName, canvasBBox) {
  const searchIndex = loadSearchIndex(projectName);
  if (!searchIndex) return [];

  // Find which page the bbox center is on
  const centerX = (canvasBBox.minX + canvasBBox.maxX) / 2;
  const centerY = (canvasBBox.minY + canvasBBox.maxY) / 2;
  const pos = canvasToHtml(projectName, centerX, centerY);
  if (!pos) return [];

  // Find the search index entry for this page
  const entry = searchIndex.find(e => e.page === pos.page);
  if (!entry?.text) return [];

  // Return a ~200-char excerpt from the page text
  const text = entry.text.replace(/\s+/g, ' ').trim();
  if (text.length <= 200) return [text];
  // Try to return the portion near the vertical position
  const fraction = Math.max(0, Math.min(1, pos.localY / 600));
  const start = Math.floor(fraction * Math.max(0, text.length - 200));
  return [text.slice(start, start + 200)];
}

function getRenderedText(projectName, bbox) {
  if (isHtmlDoc(projectName)) {
    const texts = findHtmlRenderedText(projectName, bbox);
    if (texts.length === 0) return '';
    let joined = texts.join(' | ');
    if (joined.length > 200) joined = joined.slice(0, 200) + '…';
    return joined;
  }
  const texts = findRenderedText(projectName, bbox, PROJECT_ROOT);
  if (texts.length === 0) return '';
  // Truncate to ~200 chars total for readability
  let joined = texts.join(' | ');
  if (joined.length > 200) joined = joined.slice(0, 200) + '…';
  return joined;
}

// ---- Page-relative position description ----
// Converts a canvas bbox center into "page N, upper-right" style description.
function describePagePosition(projectName, canvasBBox) {
  const cx = (canvasBBox.minX + canvasBBox.maxX) / 2;
  const cy = (canvasBBox.minY + canvasBBox.maxY) / 2;
  const doc = canvasToDoc(projectName, cx, cy);
  const pw = isHtmlDoc(projectName) ? getPageWidth(projectName) : PDF_WIDTH;
  const ph = isHtmlDoc(projectName) ? 600 : PDF_HEIGHT;

  // Horizontal zone
  const xFrac = doc.pdfX / pw;
  let hz;
  if (xFrac < 0.08) hz = 'left margin';
  else if (xFrac > 0.92) hz = 'right margin';
  else if (xFrac < 0.35) hz = 'left';
  else if (xFrac > 0.65) hz = 'right';
  else hz = 'center';

  // Vertical zone
  const yFrac = doc.pdfY / ph;
  let vz;
  if (yFrac < 0.15) vz = 'top';
  else if (yFrac > 0.85) vz = 'bottom';
  else if (yFrac < 0.4) vz = 'upper';
  else if (yFrac > 0.6) vz = 'lower';
  else vz = 'mid';

  // Combine — simplify when one dimension is "center"/"mid"
  let position;
  if (hz === 'center' && vz === 'mid') position = 'center';
  else if (hz === 'center') position = vz;
  else if (vz === 'mid') position = hz;
  else if (hz === 'left margin' || hz === 'right margin') position = `${vz}, ${hz}`;
  else position = `${vz}-${hz}`;

  return { page: doc.page, position, description: `page ${doc.page}, ${position}` };
}

function classifyGesture(bbox) {
  const w = bbox.maxX - bbox.minX;
  const h = bbox.maxY - bbox.minY;
  const ratio = w / Math.max(h, 1);

  if (w < 20 && h < 20) return 'dot';
  if (ratio > 4) return 'strikethrough';
  if (ratio > 2) return 'underline';
  if (ratio < 0.3) return 'vertical-line';
  if (ratio < 0.5) return 'bracket';
  return 'circle';
}

// Decode TLDraw v4 delta-encoded base64 path into points.
// Format: first point = 3 Float32 LE (12 bytes), deltas = 3 Float16 LE (6 bytes each).
function decodeB64Path(b64) {
  if (!b64 || b64.length === 0) return [];
  const buf = Buffer.from(b64, 'base64');
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (buf.length < 12) return [];

  const points = [];
  // First point: Float32 LE
  let x = dv.getFloat32(0, true);
  let y = dv.getFloat32(4, true);
  let z = dv.getFloat32(8, true);
  points.push({ x, y, z });

  // Subsequent points: Float16 LE deltas
  for (let off = 12; off + 5 < buf.length; off += 6) {
    x += float16(dv.getUint16(off, true));
    y += float16(dv.getUint16(off + 2, true));
    z += float16(dv.getUint16(off + 4, true));
    points.push({ x, y, z });
  }
  return points;
}

// Decode a 16-bit float (IEEE 754 half-precision)
function float16(bits) {
  const sign = bits >> 15;
  const exp = (bits >> 10) & 0x1f;
  const frac = bits & 0x3ff;
  if (exp === 0) {
    const val = frac * (Math.pow(2, -14) / 1024);
    return sign ? -val : val;
  }
  if (exp === 31) return frac ? NaN : (sign ? -Infinity : Infinity);
  const val = Math.pow(2, exp - 15) * (1 + frac / 1024);
  return sign ? -val : val;
}

function getDrawShapeBBox(shape) {
  const segments = shape.props?.segments;
  if (!segments || segments.length === 0) return null;

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const seg of segments) {
    // TLDraw v4: segments have .path (base64 string), not .points
    const points = seg.path ? decodeB64Path(seg.path) : (seg.points || []);
    for (const pt of points) {
      const absX = shape.x + pt.x;
      const absY = shape.y + pt.y;
      if (absX < minX) minX = absX;
      if (absY < minY) minY = absY;
      if (absX > maxX) maxX = absX;
      if (absY > maxY) maxY = absY;
    }
  }
  if (!isFinite(minX)) return null;
  return { minX, minY, maxX, maxY };
}

// ---- Arrow shape helpers ----

function getArrowEndpoints(shape) {
  const start = shape.props?.start;
  const end = shape.props?.end;
  if (!start || !end) return null;
  return {
    start: { x: shape.x + start.x, y: shape.y + start.y },
    end: { x: shape.x + end.x, y: shape.y + end.y },
  };
}

function getArrowBBox(shape) {
  const ep = getArrowEndpoints(shape);
  if (!ep) return null;
  return {
    minX: Math.min(ep.start.x, ep.end.x),
    minY: Math.min(ep.start.y, ep.end.y),
    maxX: Math.max(ep.start.x, ep.end.x),
    maxY: Math.max(ep.start.y, ep.end.y),
  };
}

// ---- Geo / text / line shape helpers ----

function getGeoBBox(shape) {
  const w = shape.props?.w;
  const h = shape.props?.h;
  if (w == null || h == null) return null;
  return {
    minX: shape.x,
    minY: shape.y,
    maxX: shape.x + w,
    maxY: shape.y + h,
  };
}

function getTextBBox(shape) {
  const w = shape.props?.w || 200;
  // Rough height estimate from text content
  const text = shape.props?.text || '';
  const lineCount = Math.max(1, text.split('\n').length);
  const fontSize = shape.props?.size === 's' ? 16 : shape.props?.size === 'l' ? 28 : 22;
  const h = lineCount * fontSize * 1.4;
  return {
    minX: shape.x,
    minY: shape.y,
    maxX: shape.x + w,
    maxY: shape.y + h,
  };
}

// ---- Collect & describe all drawn shapes ----

/**
 * Fetch all drawn shapes (pen, highlight, arrow, geo, text, line) and process
 * them into a uniform array with page position, source lines, rendered text, etc.
 * Also includes math-note shapes for context building.
 */
async function collectDrawnShapes(projectName) {
  const allRecords = await fetchShapes(projectName);
  const shapes = [];

  for (const record of allRecords) {
    if (!record || record.typeName !== 'shape') continue;
    const id = record.id;
    const shapeType = record.type;
    const color = record.props?.color || 'black';
    const createdAt = record.meta?.createdAt || null;
    // Stamped at creation on a deck (src/anchorCluster.ts): which slide the
    // mark is on, since a deck's page number cannot tell slides apart.
    const deckSlide = record.meta?.deckSlide || null;
    const pushShape = (entry) => shapes.push(deckSlide ? { ...entry, deckSlide } : entry);

    // A mark made on an embedded copy of another document (a card) is about
    // that document: it carries which copy, file and line (src/anchorCluster.ts
    // stamps it). This document's lines say nothing about it.
    const embedded = record.meta?.onEmbedded;
    if (embedded && ['draw', 'highlight', 'arrow', 'geo', 'text', 'line'].includes(shapeType)) {
      shapes.push({
        id, shapeType: shapeType === 'highlight' ? 'highlighter' : shapeType === 'draw' ? 'pen' : shapeType,
        color, createdAt, embedded,
        highlightText: record.meta?.highlightText || null,
        text: record.props?.text || null,
      });
      continue;
    }

    if (shapeType === 'draw' || shapeType === 'highlight') {
      const bbox = getDrawShapeBBox(record);
      if (!bbox) continue;
      const tool = shapeType === 'highlight' ? 'highlighter' : 'pen';
      const gesture = classifyGesture(bbox);
      const nearbyLines = findNearbyLines(projectName, bbox);
      const pos = describePagePosition(projectName, bbox);
      const rendered = getRenderedText(projectName, bbox);
      // Magic highlighter metadata
      const highlightText = record.meta?.highlightText || null;
      const highlightLines = record.meta?.highlightLines || null;
      const sourceLine = record.meta?.sourceAnchor?.line || record.meta?.sourceLine || null;
      // Handwriting recognition metadata
      const transcription = record.meta?.transcription || null;
      const transcriptionVerified = record.meta?.transcriptionVerified || false;
      pushShape({ id, shapeType: tool, color, gesture, page: pos.page, position: pos.description,
        bbox, lines: nearbyLines, rendered, createdAt, highlightText, highlightLines, sourceLine,
        transcription, transcriptionVerified });
      continue;
    }

    if (shapeType === 'arrow') {
      const ep = getArrowEndpoints(record);
      const bbox = getArrowBBox(record);
      if (!ep || !bbox) continue;
      const pdfStart = canvasToDoc(projectName, ep.start.x, ep.start.y);
      const pdfEnd = canvasToDoc(projectName, ep.end.x, ep.end.y);
      const startLines = findNearbyLines(projectName, { minX: ep.start.x - 10, minY: ep.start.y - 10, maxX: ep.start.x + 10, maxY: ep.start.y + 10 });
      const endLines = findNearbyLines(projectName, { minX: ep.end.x - 10, minY: ep.end.y - 10, maxX: ep.end.x + 10, maxY: ep.end.y + 10 });
      const label = record.props?.text || '';
      const startBound = record.props?.start?.boundShapeId || null;
      const endBound = record.props?.end?.boundShapeId || null;
      const rendered = getRenderedText(projectName, bbox);
      const pos = describePagePosition(projectName, bbox);
      pushShape({
        id, shapeType: 'arrow', color, label, page: pos.page, position: pos.description, bbox,
        startPage: pdfStart.page, endPage: pdfEnd.page,
        startLines, endLines, startBound, endBound, rendered, createdAt,
      });
      continue;
    }

    if (shapeType === 'geo') {
      const bbox = getGeoBBox(record);
      if (!bbox) continue;
      const geo = record.props?.geo || 'rectangle';
      const nearbyLines = findNearbyLines(projectName, bbox);
      const pos = describePagePosition(projectName, bbox);
      const label = record.props?.text || '';
      const rendered = getRenderedText(projectName, bbox);
      pushShape({ id, shapeType: 'geo', geo, color, label, page: pos.page, position: pos.description,
        bbox, lines: nearbyLines, rendered, createdAt });
      continue;
    }

    if (shapeType === 'text') {
      const bbox = getTextBBox(record);
      const text = record.props?.text || '';
      if (!text.trim()) continue;
      const pos = describePagePosition(projectName, bbox);
      const nearbyLines = findNearbyLines(projectName, bbox);
      const rendered = getRenderedText(projectName, bbox);
      pushShape({ id, shapeType: 'text', color, text, page: pos.page, position: pos.description,
        bbox, lines: nearbyLines, rendered, createdAt });
      continue;
    }

    if (shapeType === 'line') {
      const handles = record.props?.handles;
      if (!handles) continue;
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const h of Object.values(handles)) {
        const ax = record.x + (h.x || 0);
        const ay = record.y + (h.y || 0);
        if (ax < minX) minX = ax;
        if (ay < minY) minY = ay;
        if (ax > maxX) maxX = ax;
        if (ay > maxY) maxY = ay;
      }
      if (!isFinite(minX)) continue;
      const bbox = { minX, minY, maxX, maxY };
      const nearbyLines = findNearbyLines(projectName, bbox);
      const pos = describePagePosition(projectName, bbox);
      const rendered = getRenderedText(projectName, bbox);
      pushShape({ id, shapeType: 'line', color, page: pos.page, position: pos.description,
        bbox, lines: nearbyLines, rendered, createdAt });
      continue;
    }

    if (shapeType === 'math-note') {
      const anchor = record.meta?.sourceAnchor;
      const text = record.props?.text || '';
      const page = anchor ? null : null; // will compute below
      let pos;
      if (record.x != null && record.y != null) {
        const fakeBBox = { minX: record.x, minY: record.y, maxX: record.x + 10, maxY: record.y + 10 };
        pos = describePagePosition(projectName, fakeBBox);
      }
      pushShape({
        id, shapeType: 'note', color, text,
        page: pos?.page || null, position: pos?.description || null,
        anchor: anchor ? `${anchor.file}:${anchor.line}` : null,
        anchorLine: anchor?.line || null,
        createdAt,
      });
      continue;
    }
  }

  return shapes;
}

/**
 * Build a per-page summary of shapes for context.
 * Returns a string like:
 *   Page 3: 4 marks (2 pen, 1 highlighter, 1 note)
 *   Page 7: 1 mark (1 arrow)
 */
function buildPageSummary(shapes) {
  const byPage = new Map();
  for (const s of shapes) {
    if (!s.page) continue;
    if (!byPage.has(s.page)) byPage.set(s.page, []);
    byPage.get(s.page).push(s);
  }
  const pages = [...byPage.keys()].sort((a, b) => a - b);
  const lines = [];
  for (const p of pages) {
    const group = byPage.get(p);
    const counts = {};
    for (const s of group) {
      const t = s.shapeType;
      counts[t] = (counts[t] || 0) + 1;
    }
    const parts = Object.entries(counts).map(([t, n]) => `${n} ${t}`);
    lines.push(`Page ${p}: ${group.length} mark${group.length === 1 ? '' : 's'} (${parts.join(', ')})`);
  }
  return lines.join('\n');
}

/**
 * Cluster shapes by temporal + spatial proximity.
 *
 * Two shapes are in the same cluster if:
 *   - created within TIME_GAP_MS of each other, AND
 *   - on the same page (or within PAGE_DISTANCE pages)
 *
 * A new cluster starts when either the time gap or the page distance exceeds
 * the threshold. Shapes without createdAt go into a separate "undated" cluster.
 *
 * Returns clusters sorted newest-first, each with { shapes, minTime, maxTime, pages }.
 */
const CLUSTER_TIME_GAP_MS = 3 * 60 * 1000; // 3 minutes
const CLUSTER_PAGE_DISTANCE = 2;

function clusterShapes(shapes) {
  // Separate dated from undated
  const dated = shapes.filter(s => s.createdAt != null);
  const undated = shapes.filter(s => s.createdAt == null);

  // Sort by creation time
  dated.sort((a, b) => a.createdAt - b.createdAt);

  const clusters = [];
  let current = null;

  for (const s of dated) {
    if (!current) {
      current = { shapes: [s], minTime: s.createdAt, maxTime: s.createdAt, pages: new Set([s.page]) };
      continue;
    }

    const timeGap = s.createdAt - current.maxTime;
    const pageDistance = s.page != null ? Math.min(...[...current.pages].filter(p => p != null).map(p => Math.abs(p - s.page))) : 0;

    if (timeGap > CLUSTER_TIME_GAP_MS || (pageDistance > CLUSTER_PAGE_DISTANCE && timeGap > 30000)) {
      // Start new cluster — either big time gap, or moderate time gap + big spatial jump
      clusters.push(current);
      current = { shapes: [s], minTime: s.createdAt, maxTime: s.createdAt, pages: new Set([s.page]) };
    } else {
      current.shapes.push(s);
      current.maxTime = s.createdAt;
      if (s.page != null) current.pages.add(s.page);
    }
  }
  if (current) clusters.push(current);

  // Undated shapes as one cluster (legacy shapes without timestamps)
  if (undated.length > 0) {
    clusters.push({ shapes: undated, minTime: null, maxTime: null, pages: new Set(undated.map(s => s.page).filter(Boolean)) });
  }

  // Newest first
  clusters.sort((a, b) => (b.maxTime || 0) - (a.maxTime || 0));
  return clusters;
}

/** Format a cluster's age as a human-readable label. */
function describeClusterAge(cluster) {
  if (!cluster.maxTime) return 'undated';
  const age = Date.now() - cluster.maxTime;
  if (age < 60000) return 'just now';
  if (age < 3600000) return `${Math.round(age / 60000)}m ago`;
  if (age < 86400000) return `${Math.round(age / 3600000)}h ago`;
  return `${Math.round(age / 86400000)}d ago`;
}

/**
 * Build a compact context string describing nearby shapes relative to a trigger shape.
 * Uses temporal clustering to group shapes into review passes.
 * Shows shapes on the same page and ±1 adjacent pages, excluding the trigger itself.
 */
function buildNearbyContext(allShapes, triggerShapeId, triggerPage) {
  const nearby = allShapes.filter(s =>
    s.id !== triggerShapeId && s.page != null && Math.abs(s.page - triggerPage) <= 1
  );
  if (nearby.length === 0) return '';

  const clusters = clusterShapes(nearby);
  const lines = [];

  for (const cluster of clusters.slice(0, 3)) {
    const age = describeClusterAge(cluster);
    const descriptions = [];
    for (const s of cluster.shapes.slice(0, 4)) {
      let desc = s.shapeType;
      if (s.lines?.length > 0) {
        desc += ` line ${s.lines[0].line}`;
      } else if (s.anchorLine) {
        desc += ` line ${s.anchorLine}`;
      }
      if (s.page !== triggerPage) desc += ` (p${s.page})`;
      descriptions.push(desc);
    }
    const extra = cluster.shapes.length > 4 ? ` +${cluster.shapes.length - 4} more` : '';
    lines.push(`  [${age}] ${descriptions.join(', ')}${extra}`);
  }
  const moreCount = clusters.length > 3 ? clusters.length - 3 : 0;
  let result = 'nearby:\n' + lines.join('\n');
  if (moreCount > 0) result += `\n  (+${moreCount} older groups)`;
  return result;
}

/** Format a single processed shape (from collectDrawnShapes) into detail lines. */
function formatShapeDetail(s) {
  let out = `${s.id}\n`;

  if (s.shapeType === 'pen' || s.shapeType === 'highlighter') {
    const sentiment = s.shapeType === 'highlighter' ? 'attention' : 'correction';
    out += `  ${s.shapeType} (${s.color}) → ${s.gesture} [${sentiment}]\n`;
    out += `  ${s.position}\n`;
    if (s.lines?.length > 0) {
      const lineRange = s.lines.length === 1
        ? `line ${s.lines[0].line}`
        : `lines ${s.lines[0].line}–${s.lines[s.lines.length - 1].line}`;
      out += `  covers ${lineRange}\n`;
      out += `  first: "${s.lines[0].content}"\n`;
      if (s.lines.length > 1) out += `  last:  "${s.lines[s.lines.length - 1].content}"\n`;
    } else {
      out += `  (no matching document lines)\n`;
    }
    if (s.rendered) out += `  rendered: "${s.rendered}"\n`;
  }

  else if (s.shapeType === 'arrow') {
    out += `  arrow (${s.color})`;
    if (s.label) out += ` label: "${s.label}"`;
    out += '\n';
    if (s.startLines?.length > 0) {
      out += `  from: page ${s.startPage}, line ${s.startLines[0].line} "${s.startLines[0].content}"\n`;
    } else if (s.startBound) {
      out += `  from: ${s.startBound}\n`;
    } else {
      out += `  from: page ${s.startPage} (no matching line)\n`;
    }
    if (s.endLines?.length > 0) {
      out += `  to:   page ${s.endPage}, line ${s.endLines[0].line} "${s.endLines[0].content}"\n`;
    } else if (s.endBound) {
      out += `  to:   ${s.endBound}\n`;
    } else {
      out += `  to:   page ${s.endPage} (no matching line)\n`;
    }
    if (s.rendered) out += `  rendered: "${s.rendered}"\n`;
  }

  else if (s.shapeType === 'geo') {
    out += `  ${s.geo} (${s.color})`;
    if (s.label) out += ` label: "${s.label}"`;
    out += '\n';
    out += `  ${s.position}\n`;
    if (s.lines?.length > 0) {
      const lineRange = s.lines.length === 1
        ? `line ${s.lines[0].line}`
        : `lines ${s.lines[0].line}–${s.lines[s.lines.length - 1].line}`;
      out += `  encloses ${lineRange}\n`;
      out += `  first: "${s.lines[0].content}"\n`;
      if (s.lines.length > 1) out += `  last:  "${s.lines[s.lines.length - 1].content}"\n`;
    } else {
      out += `  (no matching document lines)\n`;
    }
    if (s.rendered) out += `  rendered: "${s.rendered}"\n`;
  }

  else if (s.shapeType === 'text') {
    out += `  text (${s.color}): "${s.text}"\n`;
    out += `  ${s.position}\n`;
    if (s.lines?.length > 0) {
      out += `  near line ${s.lines[0].line}: "${s.lines[0].content}"\n`;
    }
    if (s.rendered) out += `  rendered: "${s.rendered}"\n`;
  }

  else if (s.shapeType === 'line') {
    out += `  line (${s.color})\n`;
    out += `  ${s.position}\n`;
    if (s.lines?.length > 0) {
      const lineRange = s.lines.length === 1
        ? `line ${s.lines[0].line}`
        : `lines ${s.lines[0].line}–${s.lines[s.lines.length - 1].line}`;
      out += `  covers ${lineRange}\n`;
      out += `  first: "${s.lines[0].content}"\n`;
      if (s.lines.length > 1) out += `  last:  "${s.lines[s.lines.length - 1].content}"\n`;
    }
    if (s.rendered) out += `  rendered: "${s.rendered}"\n`;
  }

  else if (s.shapeType === 'note') {
    out += `  note (${s.color})`;
    if (s.anchor) out += ` at ${s.anchor}`;
    out += '\n';
    if (s.text) out += `  "${s.text.slice(0, 80)}${s.text.length > 80 ? '...' : ''}"\n`;
  }

  return out;
}

// ---- Signal writers ----

function writeAgentAttention(projectName, x, y, agent) {
  broadcastSignalRest(projectName, 'signal:agent-attention', { x, y, timestamp: Date.now(), agent })
    .catch(e => console.warn('[Attention] Failed to write:', e.message));
}

function writeAgentHeartbeat(projectName, state, agent) {
  broadcastSignalRest(projectName, 'signal:agent-heartbeat', { state, timestamp: Date.now(), agent })
    .catch(e => console.warn('[Heartbeat] Failed to write:', e.message));
}

function generateShapeId() {
  return 'shape:' + Math.random().toString(36).slice(2, 12) + Math.random().toString(36).slice(2, 12);
}

/**
 * Encode an array of {x, y, z} points into TLDraw v4's base64 delta-encoded path format.
 * First point: 3x Float32 LE (12 bytes). Subsequent: 3x Float16 LE deltas (6 bytes each).
 */
function encodeB64Path(points) {
  if (points.length === 0) return '';
  const firstBytes = 12;
  const deltaBytes = (points.length - 1) * 6;
  const buf = Buffer.alloc(firstBytes + deltaBytes);

  // First point: Float32 LE
  buf.writeFloatLE(points[0].x, 0);
  buf.writeFloatLE(points[0].y, 4);
  buf.writeFloatLE(points[0].z ?? 0.5, 8);

  // Subsequent points: Float16 LE deltas
  let prevX = points[0].x, prevY = points[0].y, prevZ = points[0].z ?? 0.5;
  for (let i = 1; i < points.length; i++) {
    const dx = points[i].x - prevX;
    const dy = points[i].y - prevY;
    const dz = (points[i].z ?? 0.5) - prevZ;
    const off = 12 + (i - 1) * 6;
    buf.writeUInt16LE(toFloat16(dx), off);
    buf.writeUInt16LE(toFloat16(dy), off + 2);
    buf.writeUInt16LE(toFloat16(dz), off + 4);
    // Advance prev using decoded values (to match decoder's accumulated rounding)
    prevX += float16(toFloat16(dx));
    prevY += float16(toFloat16(dy));
    prevZ += float16(toFloat16(dz));
  }
  return buf.toString('base64');
}

/** Encode a JavaScript number to IEEE 754 half-precision (16 bits). */
function toFloat16(value) {
  if (value === 0) return 0;
  if (!isFinite(value)) return value > 0 ? 0x7c00 : 0xfc00;
  const sign = value < 0 ? 1 : 0;
  value = Math.abs(value);
  // Clamp to float16 range
  if (value > 65504) return sign ? 0xfc00 : 0x7c00;
  if (value < 5.96e-8) return sign << 15; // underflow to zero
  const log2 = Math.log2(value);
  let exp = Math.floor(log2);
  let frac = value / Math.pow(2, exp) - 1;
  if (exp < -14) {
    // Subnormal
    frac = value / Math.pow(2, -14);
    return (sign << 15) | Math.round(frac * 1024);
  }
  exp += 15;
  if (exp >= 31) return sign ? 0xfc00 : 0x7c00;
  return (sign << 15) | (exp << 10) | Math.round(frac * 1024);
}

// ---- Shared action functions (used by both HTTP and MCP) ----

async function scrollToLine(doc, line, file) {
  // For markdown/HTML docs: use element ID scrolling (no synctex lookup)
  const linePos = lookupLine(doc, line, file);
  if (!linePos) {
    // Try element-based scroll for markdown docs
    const elementId = `line-${line}`;
    try {
      await broadcastSignalRest(doc, 'signal:scroll-to-element', {
        id: elementId, timestamp: Date.now(),
      });
      return { ok: true, elementId, method: 'scroll-to-element' };
    } catch (e) {
      return { ok: false, error: `Line ${line}${file ? ' in ' + path.basename(file) : ''} not found in lookup.json for project "${doc}". Element scroll also failed: ${e.message}` };
    }
  }

  const canvasPos = docToCanvas(doc, linePos.page, linePos.x, linePos.y);

  try {
    await broadcastSignalRest(doc, 'signal:forward-scroll', {
      x: canvasPos.x, y: canvasPos.y, timestamp: Date.now(),
    });
  } catch (e) {
    broadcast({ type: 'scroll', x: canvasPos.x, y: canvasPos.y });
  }

  return { ok: true, page: linePos.page, x: canvasPos.x, y: canvasPos.y };
}

async function highlightLine(doc, file, line) {
  // If no doc given, infer from manifest texFile paths
  if (!doc) {
    const manifest = readManifestSync();
    if (manifest?.documents) {
      for (const [name, entry] of Object.entries(manifest.documents)) {
        if (entry.texFile && file.includes(path.basename(entry.texFile, '.tex'))) {
          doc = name;
          break;
        }
      }
    }
    if (!doc) doc = path.basename(file, '.tex');
  }

  async function sendHighlightSignal(x, y, page) {
    try {
      await broadcastSignalRest(doc, 'signal:forward-highlight', {
        x, y, page, timestamp: Date.now(),
      });
    } catch {
      broadcastHighlight(x, y, page);
    }
  }

  const linePos = lookupLine(doc, line, file);
  if (linePos) {
    const canvasPos = docToCanvas(doc, linePos.page, linePos.x, linePos.y);
    await sendHighlightSignal(canvasPos.x, canvasPos.y, linePos.page);
    return { ok: true, page: linePos.page, x: canvasPos.x, y: canvasPos.y };
  }

  // Fall back to synctex-reverse.mjs
  try {
    const result = execSync(
      `node "${path.join(PROJECT_ROOT, 'synctex-reverse.mjs')}" "${file}" ${line}`,
      { encoding: 'utf8', cwd: PROJECT_ROOT, stdio: ['pipe', 'pipe', 'pipe'] }
    );
    const jsonMatch = result.match(/JSON: ({.*})/);
    if (jsonMatch) {
      const coords = JSON.parse(jsonMatch[1]);
      await sendHighlightSignal(coords.tldrawX, coords.tldrawY, coords.page);
      return { ok: true, page: coords.page, x: coords.tldrawX, y: coords.tldrawY };
    }
  } catch (e) { process.stderr.write(`[mcp] synctex flash lookup failed: ${e.message}\n`); }

  return { ok: false, error: `Line ${line} not found in lookup or synctex` };
}

/**
 * Parse a markdown options file into { text, choices } for an `add_note`
 * call. Each H2 (`## Label`) becomes a choice; the label is everything after
 * `## ` on that line, and the body (until the next H2 or EOF) becomes that
 * option's preview content. The combined `text` stacks every option header +
 * body so the math note renders all options inline, while `choices` provides
 * the tappable button labels.
 *
 * Supports inline `$math$` and display `$$math$$` since the math-note render
 * path uses the same KaTeX pipeline as the document.
 *
 * @param {string} filepath — absolute, ~-prefixed, or cwd-relative
 * @returns {{ text: string, choices: string[] }}
 * @throws if the file is missing or contains no H2 sections
 */
function parseOptionsFile(filepath) {
  let resolved = filepath
  if (resolved.startsWith('~/')) resolved = path.join(os.homedir(), resolved.slice(2))
  if (!path.isAbsolute(resolved)) resolved = path.resolve(process.cwd(), resolved)
  if (!fs.existsSync(resolved)) throw new Error(`options file not found: ${resolved}`)

  const raw = fs.readFileSync(resolved, 'utf8')
  const lines = raw.split('\n')

  /** @type {Array<{ label: string, body: string[] }>} */
  const sections = []
  let current = null
  for (const ln of lines) {
    const m = ln.match(/^##\s+(.+?)\s*$/)
    if (m) {
      if (current) sections.push(current)
      current = { label: m[1], body: [] }
    } else if (current) {
      current.body.push(ln)
    }
    // Lines before the first H2 are ignored.
  }
  if (current) sections.push(current)
  if (sections.length === 0) {
    throw new Error(`no \`## Option\` sections found in ${resolved}`)
  }

  const text = sections
    .map(s => `**${s.label}**\n${s.body.join('\n').trim()}`)
    .join('\n\n')
  const choices = sections.map(s => s.label)
  return { text, choices }
}

// Size presets for math notes. Agents pass `size: 'sm'|'md'|'lg'|'a5'`
// instead of guessing pixel dimensions. Explicit `width`/`height` still
// override. Default is 'md' (paragraph + math) — the old 200×150 was too
// cramped for typical content. options_file path bumps to 'lg' since
// multi-section notes are inherently bigger.
const SIZE_PRESETS = {
  sm: { width: 250, height: 100 },
  md: { width: 450, height: 200 },
  lg: { width: 650, height: 400 },
  a5: { width: 559, height: 794 }, // A5 at 96dpi (148×210mm)
}

function resolveSize({ size, width, height }) {
  const preset = (size && SIZE_PRESETS[size]) || SIZE_PRESETS.md
  return {
    width: typeof width === 'number' ? width : preset.width,
    height: typeof height === 'number' ? height : preset.height,
  }
}

// Note staging now lives in the shared lib (mcp-server/lib/annotate.mjs) so the
// drill teacher bot stages notes through the same code path — one source of
// truth. This stays a thin wrapper pinned to TLDA_SYNC_SERVER (the room target).
async function addAnnotation(doc, line, text, opts = {}) {
  return stageNote(doc, line, text, { ...opts, server: TLDA_SYNC_SERVER });
}

async function sendNote(doc, line, text, color = 'orange', file, choices) {
  // Create persistent math-note via Yjs — syncs to all viewers automatically
  const result = await addAnnotation(doc, line, text, { color, file, choices });
  if (!result.ok) return result;

  // Also scroll viewer to the note location
  await scrollToLine(doc, line, file);

  return { ok: true, shapeId: result.shapeId, page: result.page, x: result.x, y: result.y };
}

async function listAnnotations(doc) {
  const shapes = await fetchShapes(doc, 'math-note');
  const annotations = [];

  for (const record of shapes) {
    if (!record || record.type !== 'math-note') continue;
    const anchor = record.meta?.sourceAnchor;
    // Document position: prefer the stored source anchor; otherwise derive the
    // line from the note's canvas position (canvas → tex mapping), the same way
    // drawn shapes resolve their line. A note with no derivable line stays null.
    let line = anchor?.line ?? null;
    if (line == null && record.x != null && record.y != null) {
      const fakeBBox = { minX: record.x, minY: record.y, maxX: record.x + 10, maxY: record.y + 10 };
      const nearby = findNearbyLines(doc, fakeBBox);
      line = nearby?.[0]?.line ?? null;
    }
    const ann = {
      id: record.id,
      x: Math.round(record.x || 0),
      y: Math.round(record.y || 0),
      color: record.props?.color,
      text: record.props?.text || '',
      anchor: anchor ? `${anchor.file}:${anchor.line}` : null,
      content: anchor?.content || null,
      line,
      createdAt: record.meta?.createdAt ?? null,
    };
    if (record.props?.choices?.length) {
      ann.choices = record.props.choices;
      ann.selectedChoice = record.props.selectedChoice ?? -1;
    }
    // Tab info (single-shape threading)
    const tabs = record.props?.tabs;
    if (tabs && tabs.length > 1) {
      ann.tabCount = tabs.length;
      ann.activeTab = record.props?.activeTab || 0;
      ann.tabs = tabs;
    }
    annotations.push(ann);
  }

  return { ok: true, annotations };
}

async function replyAnnotation(doc, id, text) {
  const fullId = id.startsWith('shape:') ? id : `shape:${id}`;
  let record;
  try {
    record = await fetchShape(doc, fullId);
  } catch {
    return { ok: false, error: `Annotation not found: ${fullId}` };
  }

  // Single-shape tab model: add a tab to the existing shape
  const currentTabs = record.props?.tabs || [record.props?.text || ''];
  const activeTab = record.props?.activeTab || 0;

  // Save current text into current tab slot, then add new tab
  const updatedTabs = [...currentTabs];
  updatedTabs[activeTab] = record.props?.text || '';
  updatedTabs.push(text);
  const newActiveTab = updatedTabs.length - 1;

  await updateShapeRest(doc, fullId, {
    props: {
      ...record.props,
      tabs: updatedTabs,
      activeTab: newActiveTab,
      text: text,
    },
  });

  return { ok: true, id: fullId, tabIndex: newActiveTab, tabCount: updatedTabs.length };
}

async function deleteAnnotation(doc, id) {
  const fullId = id.startsWith('shape:') ? id : `shape:${id}`;
  try {
    await deleteShapeRest(doc, fullId);
    return { ok: true, id: fullId };
  } catch (e) {
    if (e.message.includes('404')) return { ok: false, error: `Annotation not found: ${fullId}` };
    throw e;
  }
}

// Track snapshot state
let lastSnapshotTime = 0;
let waitingResolvers = [];
let lastRenderOutput = ''; // Capture viewer output for MCP tools

// Render snapshot to screenshot
async function renderSnapshot() {
  return new Promise((resolve, reject) => {
    const viewer = spawn('node', [path.join(PROJECT_ROOT, 'view-snapshot.mjs')], {
      cwd: PROJECT_ROOT,
    });

    let output = '';
    viewer.stdout.on('data', (data) => output += data);
    viewer.stderr.on('data', (data) => output += data);

    viewer.on('close', (code) => {
      if (code === 0) {
        resolve(output);
      } else {
        reject(new Error(`Viewer exited with code ${code}: ${output}`));
      }
    });
  });
}

// HTTP server for receiving snapshots
const httpServer = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(200);
    res.end();
    return;
  }

  // GET /health — service status + available docs
  if (req.method === 'GET' && req.url === '/health') {
    let docs = {};
    const manifest = readManifestSync();
    if (manifest?.documents) docs = manifest.documents;

    const status = {
      ok: true,
      http: { port: HTTP_PORT },
      websocket: { port: WS_PORT, clients: wsClients.size },
      sync: { server: TLDA_SYNC_SERVER, docAssets: TLDA_SERVER },
      docs: Object.fromEntries(
        Object.entries(docs).map(([name, config]) => [name, {
          name: config.name,
          pages: config.pages,
          format: config.format || 'svg',
        }])
      ),
    };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(status, null, 2));
    return;
  }

  if (req.method === 'POST' && req.url === '/snapshot') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        fs.writeFileSync(SNAPSHOT_PATH, body);
        lastSnapshotTime = Date.now();

        // Auto-render and capture output
        try {
          lastRenderOutput = await renderSnapshot();
          fs.writeFileSync('/tmp/tldraw-render-output.txt', lastRenderOutput);
        } catch (e) {
          lastRenderOutput = `Render error: ${e.message}`;
          fs.writeFileSync('/tmp/tldraw-render-output.txt', lastRenderOutput);
        }

        // Notify any waiting resolvers
        const resolvers = waitingResolvers;
        waitingResolvers = [];
        resolvers.forEach(resolve => resolve());

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // Viewport screenshot from frontend ping
  if (req.method === 'POST' && req.url === '/viewport-screenshot') {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      try {
        const buf = Buffer.concat(chunks);
        fs.writeFileSync(SCREENSHOT_PATH, buf);
        console.error(`[Screenshot] Saved ${buf.length} bytes to ${SCREENSHOT_PATH}`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, bytes: buf.length }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // Forward sync: just scroll (no marker)
  if (req.method === 'POST' && req.url === '/scroll') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const { x, y } = JSON.parse(body);
        const message = JSON.stringify({ type: 'scroll', x, y });
        for (const client of wsClients) {
          if (client.readyState === 1) client.send(message);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, clients: wsClients.size }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // Forward sync: highlight a location in TLDraw
  if (req.method === 'POST' && req.url === '/highlight') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const { x, y, page } = JSON.parse(body);
        console.error(`Highlighting: page ${page}, coords (${x}, ${y})`);
        broadcastHighlight(x, y, page);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, clients: wsClients.size }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // Forward sync: send a note (text) to TLDraw
  if (req.method === 'POST' && req.url === '/note') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const { x, y, text } = JSON.parse(body);
        console.error(`Note at (${x}, ${y}): ${text.slice(0, 50)}...`);
        broadcastNote(x, y, text);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, clients: wsClients.size }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // Forward sync: reply to an existing note
  if (req.method === 'POST' && req.url === '/reply') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const { shapeId, text } = JSON.parse(body);
        console.error(`Reply to ${shapeId}: ${text.slice(0, 50)}...`);
        broadcastReply(shapeId, text);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, clients: wsClients.size }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // ---- Line-level endpoints (shared logic with MCP tools) ----

  // POST /scroll-to-line { doc, line }
  if (req.method === 'POST' && req.url === '/scroll-to-line') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const { project: doc, line } = JSON.parse(body);
        const result = await scrollToLine(doc, line);
        res.writeHead(result.ok ? 200 : 404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // POST /highlight-line { doc, file, line }
  if (req.method === 'POST' && req.url === '/highlight-line') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const { project: doc, file, line } = JSON.parse(body);
        const result = await highlightLine(doc, file, line);
        res.writeHead(result.ok ? 200 : 404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // POST /send-note { doc, line, text, color? }
  if (req.method === 'POST' && req.url === '/send-note') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const { project: doc, line, text, color } = JSON.parse(body);
        const result = await sendNote(doc, line, text, color);
        res.writeHead(result.ok ? 200 : 404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // POST /add-annotation { doc, line, text, color?, width?, height?, side? }
  if (req.method === 'POST' && req.url === '/add-annotation') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const { project: doc, line, text, color, width, height, side } = JSON.parse(body);
        const result = await addAnnotation(doc, line, text, { color, width, height, side });
        res.writeHead(result.ok ? 200 : 404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // POST /reply-annotation { doc, id, text }
  if (req.method === 'POST' && req.url === '/reply-annotation') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const { project: doc, id, text } = JSON.parse(body);
        const result = await replyAnnotation(doc, id, text);
        res.writeHead(result.ok ? 200 : 404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // POST /delete-annotation { doc, id }
  if (req.method === 'POST' && req.url === '/delete-annotation') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const { project: doc, id } = JSON.parse(body);
        const result = await deleteAnnotation(doc, id);
        res.writeHead(result.ok ? 200 : 404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // GET /annotations?project=<name>
  if (req.method === 'GET' && req.url?.startsWith('/annotations')) {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const project = url.searchParams.get('project');
    if (!project) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Missing required parameter: project' }));
      return;
    }
    try {
      const result = await listAnnotations(project);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // GET /shapes?project=<name> — read all shapes from sync room + signals from Yjs
  if (req.method === 'GET' && req.url?.startsWith('/shapes')) {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const projectName = url.searchParams.get('project');
    if (!projectName) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Missing required parameter: project' }));
      return;
    }
    try {
      // Shapes from @tldraw/sync room via REST
      const records = await fetchShapes(projectName);
      const shapes = records.filter(r => r.id?.startsWith('shape:') || r.id?.startsWith('binding:'));

      // Signals from cache (no longer in Yjs)
      const signals = {};

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ shapes, signals, total: shapes.length }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  res.writeHead(404);
  res.end('Not found');
});

// Start HTTP server (skip if port in use — collab mode may already have it)
const HTTP_PORT = 5174;
let httpRunning = false;
httpServer.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${HTTP_PORT} in use — skipping HTTP server (collab instance likely running)`);
    return;
  }
  throw err;
});
httpServer.listen(HTTP_PORT, '0.0.0.0', () => {
  httpRunning = true;
  console.error(`Feedback HTTP server running on port ${HTTP_PORT}`);
});

// WebSocket server for forward sync (Claude → iPad)
const WS_PORT = 5175;
let wss = null;
const wsClients = new Set();

try {
  wss = new WebSocketServer({ port: WS_PORT });
  wss.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`Port ${WS_PORT} in use — skipping WebSocket server (collab instance likely running)`);
      wss = null;
      return;
    }
    throw err;
  });
} catch (err) {
  if (err?.code === 'EADDRINUSE') {
    console.error(`Port ${WS_PORT} in use — skipping WebSocket server`);
  } else {
    throw err;
  }
}

if (wss) {
  wss.on('connection', (ws) => {
    console.error('TLDraw client connected via WebSocket');
    wsClients.add(ws);

    ws.on('close', () => {
      wsClients.delete(ws);
      console.error('TLDraw client disconnected');
    });
    ws.on('error', (err) => {
      console.error('TLDraw client WebSocket error:', err.message);
      wsClients.delete(ws);
    });
  });

  console.error(`WebSocket server running on port ${WS_PORT}`);
}

// Send a WebSocket message to connected viewers, or proxy via HTTP if no local WS
function broadcast(message) {
  const msg = typeof message === 'object' ? JSON.stringify(message) : message;
  if (wsClients.size > 0) {
    for (const client of wsClients) {
      if (client.readyState === 1) {
        client.send(msg);
      } else if (client.readyState > 1) {
        // CLOSING or CLOSED — clean up zombie
        wsClients.delete(client);
      }
    }
  } else if (!httpRunning) {
    // Proxy to collab instance's HTTP raw endpoint
    const data = typeof message === 'object' ? message : JSON.parse(message);
    const endpoint = `/${data.type}`; // /scroll, /highlight, /note, /reply
    const body = JSON.stringify(data);
    const req = http.request({
      hostname: 'localhost', port: HTTP_PORT, path: endpoint, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    });
    req.on('error', (err) => {
      console.error(`[broadcast] HTTP proxy error: ${err.message}`);
    });
    req.end(body);
  }
}

function broadcastHighlight(tldrawX, tldrawY, page) {
  broadcast({ type: 'highlight', x: tldrawX, y: tldrawY, page });
}

function broadcastNote(tldrawX, tldrawY, text) {
  broadcast({ type: 'note', x: tldrawX, y: tldrawY, text });
}

function broadcastReply(shapeId, text) {
  broadcast({ type: 'reply', shapeId, text });
}

// MCP Server
const SERVER_CAPABILITIES = { tools: {} };
if ((process.env.FLEET_HARNESS || '').toLowerCase() === 'claude') {
  SERVER_CAPABILITIES.experimental = {
    'claude/channel': {},
  };
}

const server = new Server(
  { name: 'tlda', version: '1.0.0' },
  {
    capabilities: SERVER_CAPABILITIES,
    instructions: TLDA_INSTRUCTIONS,
  }
);

// List available tools
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'screenshot',
      description: 'Capture an image of part of the document viewer: the current document viewport, an annotation region (via screenshotRef from a chat message attachment), requested shapes, or explicit canvas bounds. This does not capture the user\'s screen or browser UI.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project name (e.g. "bregman")' },
          target: {
            type: 'string',
            enum: ['viewport'],
            description: '"viewport" = the document area currently scrolled into view.',
          },
          ref: {
            type: 'string',
            description: 'Screenshot ref from an annotation attachment (format: "tlda-screenshot:page:page:x,y,w,h"). Captures that region.',
          },
          page: {
            type: 'number',
            description: 'Page number to scroll to before capturing. Used with target="viewport".',
          },
          x: { type: 'number', description: 'Canvas X of crop region (with y, w, h — explicit bounds capture).' },
          y: { type: 'number', description: 'Canvas Y of crop region.' },
          w: { type: 'number', description: 'Width of crop region.' },
          h: { type: 'number', description: 'Height of crop region.' },
          padding: { type: 'number', description: 'Extra pixels around the region (default: 200). Applied to ref or x/y/w/h captures.' },
          shapeId: { type: 'string', description: 'Shape ID of target annotation — other annotations desaturated to make this one stand out.' },
          shapeTypes: {
            type: 'array',
            items: { type: 'string' },
            description: 'Render ONLY shapes of these types and frame them (e.g. ["fleet-chat"] to capture the fleet chat). The document pages are not rendered unless you include "svg-page" — this is also what makes the capture fast. Combine with shapeIds.',
          },
          shapeIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'Render ONLY these specific shapes (by id) and frame them. Combine with shapeTypes.',
          },
        },
        required: ['project'],
      },
    },
    {
      name: 'note',
      description: 'Write note text at a location. A source/page location creates a note; an existing note id appends to that note.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project name (e.g. "bregman")' },
          id: { type: 'string', description: 'Existing note shape id. When present, append text to that note instead of creating one.' },
          line: { type: 'number', description: 'Source line number to anchor the note to. Required unless page is given.' },
          page: { type: 'number', description: 'Page number to place the note on (use when no source line is available).' },
          text: { type: 'string', description: 'Note content (supports $math$ and $$display math$$). Required unless `options_file` or `file` is given.' },
          text_anchor: { type: 'string', description: 'Specific text to anchor near (uses synctex to position near rendered text)' },
          color: { type: 'string', description: 'Note color: yellow, red, green, blue, violet, orange, grey (default: orange). Convention: orange=claude, green=todd, violet=user.' },
          size: { type: 'string', enum: ['sm', 'md', 'lg', 'a5'], description: 'Size preset: sm (250×100, one-line), md (450×200, default — paragraph + math), lg (650×400, multi-paragraph / derivations), a5 (559×794, A5 paper). options_file defaults to lg.' },
          width: { type: 'number', description: 'Explicit width in pixels (overrides size preset).' },
          height: { type: 'number', description: 'Explicit height in pixels (overrides size preset).' },
          side: { type: 'string', description: 'Place note to "left" or "right" of page (default: right)' },
          collapsed: { type: 'boolean', description: 'Place the note folded to a dot (a tag): it shows its text on hover and opens on a tap. Use it to tag a passage with the words the reader would search for it by — search finds the place by a note\'s words as well as the source\'s.' },
          file: { type: 'string', description: 'Path to a file whose content becomes the note text. With `selector`, selects Markdown from this file as the note text and records source provenance. Also used as source file path for multi-file projects (e.g. "appendix.tex").' },
          selector: { type: 'string', description: 'CSS selector within `file` selecting Markdown structure. Bare heading ids are accepted as shorthand, e.g. `the-plan` means `#the-plan`.' },
          choices: { type: 'array', items: { type: 'string' }, description: 'Multiple-choice options rendered as tappable buttons. User selection is readable via annotations. Mutually exclusive with `options_file`.' },
          options_file: { type: 'string', description: 'Path to a markdown file whose `## Label` H2 sections become the choices. Each section body (LaTeX, prose, $math$, $$display$$) becomes that option\'s preview content. Renders with the document preamble macros — what you see is what gets pasted. Supports absolute paths, ~/ expansion, and cwd-relative paths.' },
        },
        required: ['project'],
      },
    },
    {
      name: 'card',
      description: 'Put another document next to a line of this one: a live view of another project\'s rendered page (or a past version of it), opened at a line. The reader can scroll it, zoom it and draw on it. Use it to set an old solution, a related passage or an earlier version beside the place it is needed. It never edits either document. To let the reader place the card themselves, link the place in chat instead: `/docs/<project>/<file>.html#L<line>` (see chat).',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project the card goes into (the document being worked on).' },
          line: { type: 'number', description: 'Source line in `project` to put the card beside.' },
          from_project: { type: 'string', description: 'Project whose page the card shows. May be the same project (for a past version).' },
          from_line: { type: 'number', description: 'Source line in `from_project` to open the card at.' },
          from_file: { type: 'string', description: 'Source file in `from_project`, when it renders more than one page.' },
          version: { type: 'string', description: 'Commit hash of a past build of from_project to pin the card to. Default: the current build. A card is a pinned copy, so marks on it stay on the text they were made on.' },
          live: { type: 'boolean', description: 'Follow from_project\'s latest build instead of pinning (default false).' },
          width: { type: 'number', description: 'Card width in canvas px (default 520).' },
          height: { type: 'number', description: 'Card height in canvas px (default 420).' },
          side: { type: 'string', description: '"left" or "right" of the page (default right).' },
        },
        required: ['project', 'line', 'from_project'],
      },
    },
    {
      name: 'ref',
      description: 'Read a tlda project\'s source (read-only) — project- and version-aware. Resolves the project name to a source file and reads a paginated line window (default 400 lines). Pass `version` (a git hash) to read a past version from the project\'s history, or `ref` (a label/theorem number like "thm:main" or "2.1") to jump straight to that location. Header reports the window + total lines, with a hint to page. For annotations use annotations.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project name (e.g. "bregman").' },
          file: { type: 'string', description: 'Source file within the project (default: the project\'s main file).' },
          startLine: { type: 'number', description: '1-based start line for a plain read (optional).' },
          endLine: { type: 'number', description: 'Explicit end line (optional; otherwise a window of `lines` is read).' },
          lines: { type: 'number', description: 'Window height: how many lines to read (default 400 for a plain read, 80 for a ref).' },
          version: { type: 'string', description: 'Git hash to read a past version of the source (optional).' },
          ref: { type: 'string', description: 'Label or theorem number to jump to, e.g. "thm:main" or "2.1" (optional).' },
          include: { type: 'string', enum: ['location', 'source'], description: 'For a ref lookup, return only its resolved location or include surrounding source. Defaults to source.' },
          before: { type: 'number', description: 'With `ref`: how many lines above the anchor to start (default 3).' },
        },
        required: ['project'],
      },
    },
    {
      name: 'annotations',
      description: 'Read all annotations in a document: math notes, highlighter strokes, pen strokes, arrows, rectangles/ellipses. Returns formatted text with highlighted regions marked using ⟦⟧ brackets. Sorted by document position (default) or time.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project name (e.g. "bregman")' },
          type: {
            type: 'array',
            items: { type: 'string', enum: ['note', 'highlight', 'draw', 'arrow', 'geo', 'text', 'line'] },
            description: 'Filter by annotation type(s). Omit to list all types.',
          },
          sort: { type: 'string', enum: ['document', 'time'], description: 'Sort order: "document" (by page/line, default) or "time" (newest first)' },
          since: { type: 'number', description: 'Only return annotations created in the last N minutes' },
          startLine: { type: 'number', description: 'Only return annotations at or after this source line' },
          endLine: { type: 'number', description: 'Only return annotations at or before this source line' },
          unaddressed_only: { type: 'boolean', description: 'Only return unaddressed annotations (where meta.addressed is not true). Default: false.' },
        },
        required: ['project'],
      },
    },
    {
      name: 'reply_note',
      description: 'Reply to a note by appending text to it. Adds a separator and the reply text below the existing content.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project name (e.g. "bregman")' },
          id: { type: 'string', description: 'Shape ID to reply to (e.g. "shape:abc123")' },
          text: { type: 'string', description: 'Reply text (supports $math$)' },
        },
        required: ['project', 'id', 'text'],
      },
    },
    {
      name: 'delete',
      description: 'Delete an annotation by its shape ID.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project name (e.g. "bregman")' },
          id: { type: 'string', description: 'Shape ID (e.g. "shape:abc123")' },
        },
        required: ['project', 'id'],
      },
    },
    {
      name: 'draw',
      description: 'Draw a highlight or arrow annotation.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project name (e.g. "bregman")' },
          type: { type: 'string', enum: ['highlight', 'arrow'] },
          startLine: { type: 'number', description: 'First source line to highlight' },
          endLine: { type: 'number', description: 'Last source line to highlight (same as startLine for single line). Optional when text is provided.' },
          color: { type: 'string', description: 'Highlight color: yellow, light-blue, light-green, light-violet, light-red, orange (default: orange)' },
          file: { type: 'string', description: 'Source file path or name (for multi-file projects). Omit for main file.' },
          text: { type: 'string', description: 'Specific text to highlight (substring from the source). When provided, highlights just this text instead of full lines. startLine is used as a hint for where to search.' },
          fromLine: { type: 'number', description: 'Arrow start line.' },
          toLine: { type: 'number', description: 'Arrow end line.' },
          label: { type: 'string', description: 'Optional arrow label.' },
          toFile: { type: 'string', description: 'Optional arrow destination file.' },
          side: { type: 'string', enum: ['left', 'right'] },
        },
        required: ['project', 'type'],
      },
    },
    {
      name: 'draw_arrow',
      description: 'Draw a curved arrow on the canvas connecting two source locations. The arrow bends through the margin so it does not obscure the text. Use for cross-references, connecting related passages, or pointing from a note to a specific location.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project name (e.g. "bregman")' },
          fromLine: { type: 'number', description: 'Source line where the arrow starts' },
          toLine: { type: 'number', description: 'Source line where the arrow ends' },
          label: { type: 'string', description: 'Optional text label on the arrow' },
          color: { type: 'string', description: 'Arrow color: red, blue, green, violet, orange, yellow, black (default: orange)' },
          file: { type: 'string', description: 'Source file for fromLine (for multi-file projects). Omit for main file.' },
          toFile: { type: 'string', description: 'Source file for toLine (if different from file). Omit if same file.' },
          side: { type: 'string', enum: ['left', 'right'], description: 'Which margin to place the arrow in (default: left)' },
        },
        required: ['project', 'fromLine', 'toLine'],
      },
    },
    {
      name: 'set_understanding',
      description: 'Set understanding map status for a range of source lines. Used to pre-populate understanding from provenance (e.g. mark author lines as "understood") or to record reading progress.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project name' },
          startLine: { type: 'number', description: 'First source line' },
          endLine: { type: 'number', description: 'Last source line' },
          status: { type: 'string', enum: ['approved', 'understood', 'unchecked'], description: 'Understanding status' },
          userId: { type: 'string', description: 'User ID (defaults to FLEET_ID env)' },
          displayName: { type: 'string', description: 'Display name (defaults to FLEET_NAME env)' },
          reason: { type: 'string', description: 'Short reason for this check, stored on the segment' },
          method: { type: 'string', description: 'Short check method/source, e.g. review, proof-pass, self-check' },
          taskId: { type: 'string', description: 'Optional fleet task ID that prompted this check' },
          eventId: { type: 'string', description: 'Optional fleet event/message ID linked to this check' },
          file: { type: 'string', description: 'Source file path or name for the range. Omit for main file.' },
        },
        required: ['project', 'startLine', 'endLine', 'status'],
      },
    },
    {
      name: 'get_understanding',
      description: 'Get the understanding map for a document — all users\' line-level statuses.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project name' },
        },
        required: ['project'],
      },
    },
    {
      name: 'scroll_to_line',
      description: 'Scroll the viewer to a source line. DISRUPTIVE — moves the user\'s viewport. Prefer mentioning a label or line number in chat (auto-links to hoverable reference). Only use scroll_to_line when the user explicitly asks to be shown something.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project name (e.g. "bregman")' },
          line: { type: 'number', description: 'Source line number to scroll to' },
          file: { type: 'string', description: 'Source file path or name (for multi-file projects, e.g. "appendix.tex"). Omit for main file.' },
        },
        required: ['project', 'line'],
      },
    },
    {
      name: 'set_chat_target',
      description: 'Change which agent a fleet chat panel targets. Used for hands-free layout — Skip says "give me historian" and the agent calls this to reconfigure the panel. Pass chatShapeId from the message context to target the specific panel the user is chatting in.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project name (room for the signal)' },
          agent: { type: 'string', description: 'Agent friendly name or fleet ID to target (e.g. "historian", "fleet:e7175365")' },
          chatShapeId: { type: 'string', description: 'Shape ID of the chat panel to update (from message context.chatShapeId). Targets the exact panel the user spoke in.' },
          panel: { type: 'string', description: 'Fallback: "left" or "right" (by canvas x-position). Use chatShapeId instead when available.' },
        },
        required: ['project', 'agent'],
      },
    },
    {
      name: 'project_version',
      description: 'List the history of a project. Each successful build becomes a version. Returns recent versions with their hash and timestamp, or the version active at a given time.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project name (e.g. "bregman")' },
          timestamp: { type: 'number', description: 'Unix ms timestamp — returns the version active at that time (latest version before). Omit to list all recent versions.' },
          limit: { type: 'number', description: 'Max entries to return (default: 20)' },
        },
        required: ['project'],
      },
    },
    {
      name: 'rebuild_accepted_revision',
      description: 'Retry an exact server-held accepted revision only if its recorded build failed or was killed. Does not submit local checkout edits. Waits for the exact replacement attempt and reports refusals and terminal build failures to the caller.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project name in tlda' },
          revision: { type: 'string', description: 'Full exact accepted source revision hash' },
        },
        required: ['project', 'revision'],
      },
    },
    {
      name: 'build',
      description: 'Trigger a build (LaTeX/markdown compilation) for a tlda project. If a build is already in progress, polls and returns its status instead of triggering a new one. Returns build status including any errors.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project name in tlda' },
        },
        required: ['project'],
      },
    },
    {
      name: 'lookup_theorem',
      description: 'Look up any labeled item in a tlda project — theorems, lemmas, equations, sections, figures, etc. Query by number ("4.3", "B.2") or label ("thm:rate-main", "eq:modulus-as-dual", "sec:intro"). Returns label, type, number, page, source line, and title.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project name in tlda' },
          query: { type: 'string', description: 'Number ("4.3", "A.1") or full label ("thm:rate-main")' },
        },
        required: ['project', 'query'],
      },
    },
    {
      name: 'set_preamble',
      description: 'Point your chat preamble at a document. Your math in chat is rendered (and linted) with that document\'s macros, and every message you send carries the reference so readers see it rendered with your preamble — not theirs. By default your preamble is the project in your working directory; use this to override it to any document (e.g. when you are not working inside a paper\'s source dir). Physics-package commands (\\norm, \\qty, …) are always available regardless.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project name whose macros to use (e.g. "bregman").' },
          version: { type: 'string', description: 'Optional shadow version (build hash). Accepted and stored for future use; macro resolution currently uses the document\'s latest macros regardless.' },
        },
        required: ['project'],
      },
    },
    {
      name: 'deck_overview',
      description: 'Lightweight ordered index of a slide deck for navigation: slide numbers, titles, fragment counts with stable per-frame refs, stable ids, slide-level QMD source lines, and prepared capture refs when available. No images, no browser. Use the exact titles/ids/refs it returns to select deck_read calls.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Deck project name.' },
          deckFile: { type: 'string', description: 'Built deck filename, when the project holds more than one eligible deck (the ambiguity error lists them).' },
          resolution: { type: 'string', description: 'Capture resolution the prepared refs describe: "full" (default, 1400px) or "half" (700px, cheaper to read).' },
        },
        required: ['project'],
      },
    },
    {
      name: 'deck_read',
      description: 'Read deck slides as ordered text + complete slide images: every requested fragment state arrives as a slide/fragment header with its QMD source location, the full visible slide image, and visible text. Select slides with exactly one of range (1-based "2-4" or "1-3,5"), title (exact; duplicates error with candidates), or slideId (exact, nonempty, unique); fragments optionally narrows to 1-based frame numbers ("1-2") within each selected slide, defaulting to all states. First call for new/changed content starts async preparation and returns a receipt; the completion arrives in chat, then repeat the same call for the images.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Deck project name.' },
          range: { type: 'string', description: '1-based slide selection, e.g. "2-4" or "1-3,5".' },
          title: { type: 'string', description: 'Exact slide title (must match uniquely).' },
          slideId: { type: 'string', description: 'Exact nonempty slide section id (must match uniquely).' },
          fragments: { type: 'string', description: '1-based frame selection within each selected slide, e.g. "1-2"; omit for all states.' },
          deckFile: { type: 'string', description: 'Built deck filename, when the project holds more than one eligible deck (the ambiguity error lists them).' },
          resolution: { type: 'string', description: 'Capture resolution for the images: "full" (default, 1400px) or "half" (700px, cheaper to read); repeat the same value on the re-call.' },
        },
        required: ['project'],
      },
    },
    {
      name: 'view',
      description: 'Agent-focused view of one tlda document, rendered content in reading order. Decks: per-fragment slide images plus pinned text (select with exactly one of range/title/slideId; optional fragments, resolution, file). Chapters: measured text and a section image (exactly one of lines or heading; optional file and state). Chapter state selects existing tab, figure button, callout or explanation-hover controls inside that section; available labels, callout ids and hover indexes are returned with the view. Omit state for the initial view. A chapter capture prepares on first use: that call returns a receipt, a completion arrives, and repeating the same selection and state returns the content.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Document project name.' },
          // Deck selectors
          range: { type: 'string', description: 'Decks: 1-based slide selection, e.g. "2-4" or "1-3,5".' },
          title: { type: 'string', description: 'Decks: exact slide title (must match uniquely).' },
          slideId: { type: 'string', description: 'Decks: exact nonempty slide section id (must match uniquely).' },
          fragments: { type: 'string', description: 'Decks: 1-based frame selection within each slide, e.g. "1-2"; omit for all states.' },
          resolution: { type: 'string', description: 'Decks: capture resolution, "full" (default) or "half".' },
          // Chapter selection
          lines: { type: 'string', description: 'Chapters: source-line window, "120" or "120-186"; selects the overlapping rendered source blocks. Unmapped lines refuse explicitly.' },
          heading: { type: 'string', description: 'Chapters: exact heading text; selects that section.' },
          state: {
            type: 'object', additionalProperties: false,
            description: 'Chapters only: explicit native controls within the selected section. Omit for the initial view. Missing or ambiguous controls refuse with available choices.',
            properties: {
              tab: { type: 'string', description: 'Exact visible tab label, e.g. Solution within You Give It a Shot.' },
              button: { type: 'string', description: 'Exact visible figure-step button label, e.g. Barbells.' },
              openCallouts: { type: 'array', minItems: 1, uniqueItems: true, items: { type: 'string' }, description: 'Existing collapse ids from this section\'s reader output; open those callouts.' },
              hover: { type: 'integer', minimum: 1, description: '1-based visible explanation-marker index from this section\'s reader output; capture its visible tooltip.' },
            },
          },
          // Shared
          file: { type: 'string', description: 'The page to view when the project holds more than one (decks: the deck file; chapters: the HTML page file).' },
          deckFile: { type: 'string', description: 'Decks: deck file, when the project holds more than one eligible deck.' },
        },
        required: ['project'],
      },
    },
    ...getFleetTools(),
  ].filter(tool => ![
    'reply_note',
    'draw_arrow',
    'set_understanding',
    'get_understanding',
    'scroll_to_line',
    'set_chat_target',
    'project_version',
    'build',
    'push',
    'lookup_theorem',
    'set_preamble',
  ].includes(tool.name)),
}));

// Track last ping timestamp (consumed by get_feedback)
let lastPingTimestamp = 0;

async function summarizeAnnotations(projectName) {
  try {
    const shapes = await fetchShapes(projectName, 'math-note');
    const annotations = [];
    for (const record of shapes) {
      if (!record || record.type !== 'math-note') continue;
      const anchor = record.meta?.sourceAnchor;
      const loc = anchor ? `${anchor.file}:${anchor.line}` : `(${record.x?.toFixed(0)}, ${record.y?.toFixed(0)})`;
      annotations.push(`- [${record.props?.color || '?'}] ${loc}: ${record.props?.text || '(empty)'}`);
    }
    if (annotations.length === 0) return 'No annotations.';
    return `${annotations.length} annotation(s):\n${annotations.join('\n')}`;
  } catch (e) {
    return `(Failed to fetch annotations: ${e.message})`;
  }
}

async function formatPing(ping, projectName) {
  const vp = ping.viewport ? `Viewport: (${ping.viewport.x?.toFixed(0)}, ${ping.viewport.y?.toFixed(0)})` : '';
  const summary = await summarizeAnnotations(projectName);
  return `Ping received! ${vp}\n\n${summary}`;
}

/** Format a stroke result (draw/highlight/arrow/geo/text/line) for MCP response.
 *  Returns { content, page } where page is used for nearby-context lookup. */
function formatStrokeResult(r, projectName, prefix, entry, agent) {
  const color = r.props?.color || 'black';

  if (r.type === 'arrow') {
    const ep = getArrowEndpoints(r);
    if (ep) {
      const pdfStart = canvasToDoc(projectName, ep.start.x, ep.start.y);
      const pdfEnd = canvasToDoc(projectName, ep.end.x, ep.end.y);
      const startLines = findNearbyLines(projectName, { minX: ep.start.x - 10, minY: ep.start.y - 10, maxX: ep.start.x + 10, maxY: ep.start.y + 10 });
      const endLines = findNearbyLines(projectName, { minX: ep.end.x - 10, minY: ep.end.y - 10, maxX: ep.end.x + 10, maxY: ep.end.y + 10 });
      const label = r.props?.text || '';
      let text = `${prefix}Arrow (${color})`;
      if (label) text += ` "${label}"`;
      if (startLines.length > 0) text += `\n  from: page ${pdfStart.page}, line ${startLines[0].line} "${startLines[0].content}"`;
      else text += `\n  from: page ${pdfStart.page}`;
      if (endLines.length > 0) text += `\n  to:   page ${pdfEnd.page}, line ${endLines[0].line} "${endLines[0].content}"`;
      else text += `\n  to:   page ${pdfEnd.page}`;
      const arrowBBox = getArrowBBox(r);
      if (arrowBBox) {
        const rendered = getRenderedText(projectName, arrowBBox);
        if (rendered) text += `\n  rendered: "${rendered}"`;
      }
      writeAgentAttention(projectName, (ep.start.x + ep.end.x) / 2, (ep.start.y + ep.end.y) / 2, agent);
      return { content: [{ type: 'text', text }], page: pdfStart.page };
    }
  }

  if (r.type === 'geo') {
    const bbox = getGeoBBox(r);
    const geo = r.props?.geo || 'rectangle';
    const label = r.props?.text || '';
    let text = `${prefix}${geo} (${color})`;
    if (label) text += ` "${label}"`;
    let page = null;
    if (bbox) {
      const pos = describePagePosition(projectName, bbox);
      page = pos.page;
      const nearbyLines = findNearbyLines(projectName, bbox);
      text += `\n  ${pos.description}`;
      if (nearbyLines.length > 0) {
        const lineRange = nearbyLines.length === 1
          ? `line ${nearbyLines[0].line}`
          : `lines ${nearbyLines[0].line}–${nearbyLines[nearbyLines.length - 1].line}`;
        text += `\n  encloses ${lineRange}`;
        text += `\n  first: "${nearbyLines[0].content}"`;
        if (nearbyLines.length > 1) text += `\n  last:  "${nearbyLines[nearbyLines.length - 1].content}"`;
      }
      const rendered = getRenderedText(projectName, bbox);
      if (rendered) text += `\n  rendered: "${rendered}"`;
    }
    if (bbox) writeAgentAttention(projectName, (bbox.minX + bbox.maxX) / 2, (bbox.minY + bbox.maxY) / 2, agent);
    return { content: [{ type: 'text', text }], page };
  }

  if (r.type === 'text') {
    const textContent = r.props?.text || '';
    const bbox = getTextBBox(r);
    const pos = describePagePosition(projectName, bbox);
    const nearbyLines = findNearbyLines(projectName, bbox);
    let text = `${prefix}Text (${color}): "${textContent}"`;
    text += `\n  ${pos.description}`;
    if (nearbyLines.length > 0) text += `\n  near line ${nearbyLines[0].line}: "${nearbyLines[0].content}"`;
    const rendered = getRenderedText(projectName, bbox);
    if (rendered) text += `\n  rendered: "${rendered}"`;
    return { content: [{ type: 'text', text }], page: pos.page };
  }

  // Draw / highlight
  const bbox = getDrawShapeBBox(r);
  const tool = r.type === 'highlight' ? 'highlighter' : 'pen';

  // Magic highlighter: has extracted text metadata from SVG
  if (r.type === 'highlight' && r.meta?.highlightText) {
    const pos = bbox ? describePagePosition(projectName, bbox) : null;
    const lines = r.meta.highlightLines || [r.meta.highlightText];
    let text = `${prefix}Highlight (${color})`;
    if (pos) text += ` ${pos.description}`;
    if (r.meta.sourceLine) text += `, near line ${r.meta.sourceLine}`;
    if (lines.length === 1) {
      text += `\n  text: "${lines[0]}"`;
    } else {
      text += `\n  text (${lines.length} lines):`;
      for (const line of lines) text += `\n    "${line}"`;
    }
    text += `\n  NOTE: edge lines and first/last words may bleed from adjacent text`;
    if (bbox) writeAgentAttention(projectName, (bbox.minX + bbox.maxX) / 2, (bbox.minY + bbox.maxY) / 2, agent);
    return { content: [{ type: 'text', text }], page: pos?.page || null };
  }

  // Handwriting recognition: has LaTeX transcription from MyScript
  if (r.type === 'draw' && r.meta?.transcription) {
    const pos = bbox ? describePagePosition(projectName, bbox) : null;
    let text = `${prefix}Handwriting (${color})`;
    if (pos) text += ` ${pos.description}`;
    text += `\n  transcription: "${r.meta.transcription}"`;
    if (!r.meta.transcriptionVerified) text += ` (unverified)`;
    if (bbox) writeAgentAttention(projectName, (bbox.minX + bbox.maxX) / 2, (bbox.minY + bbox.maxY) / 2, agent);
    return { content: [{ type: 'text', text }], page: pos?.page || null };
  }

  const sentiment = tool === 'highlighter' ? 'attention' : 'correction';
  const gesture = bbox ? classifyGesture(bbox) : 'unknown';
  const nearbyLines = bbox ? findNearbyLines(projectName, bbox) : [];
  const pos = bbox ? describePagePosition(projectName, bbox) : null;

  let text = `${prefix}Stroke: ${tool} (${color}) → ${gesture} [${sentiment}]`;
  if (pos) text += `\n  ${pos.description}`;
  if (nearbyLines.length > 0) {
    const lineRange = nearbyLines.length === 1
      ? `line ${nearbyLines[0].line}`
      : `lines ${nearbyLines[0].line}–${nearbyLines[nearbyLines.length - 1].line}`;
    text += `\n  covers ${lineRange}`;
    text += `\n  first: "${nearbyLines[0].content}"`;
    if (nearbyLines.length > 1) text += `\n  last:  "${nearbyLines[nearbyLines.length - 1].content}"`;
  }
  const rendered = bbox ? getRenderedText(projectName, bbox) : '';
  if (rendered) text += `\n  rendered: "${rendered}"`;
  if (bbox) writeAgentAttention(projectName, (bbox.minX + bbox.maxX) / 2, (bbox.minY + bbox.maxY) / 2, agent);
  return { content: [{ type: 'text', text }], page: pos?.page || null };
}

// ---- Deck reading: multimodal deck access over normal MCP ----
// deck_overview serves the slide index (titles, fragment counts + refs,
// stable ids, slide-level source lines, prepared capture refs) from the
// served deck bytes — no capture, no browser. deck_read serves complete
// per-fragment-state slide images plus pinned text from a captured artifact,
// preparing one asynchronously on a miss. Capture runs the existing client
// walk headless (cli/lib/deck-capture drives it; the walk stays the single
// state enumerator); PNGs stay box-local under the artifact dir, and a
// box-local pointer record maps artifact identity to manifests (reuse is
// same-box by construction; nothing reaches network storage).

// Capture geometry comes from the request's named resolution
// (resolveCaptureOpts in ./lib/deck-capture.mjs; default full), never from a
// module constant: the constant this comment replaces pinned one geometry for
// every request, which is exactly what the resolution parameter removes.

// Resolve a deck project to its served bytes + parsed address space.
// Returns { deckFile, sourceFile, sourceRevision, buildId, pageEntry,
// deckHtml, slides } or throws an honest Error. When the project holds more
// than one eligible deck page the choice is ambiguous and errors naming the
// candidates — never a silent first match — unless deckFile names one exactly.
async function resolveDeckForRead(projectName, { deckFile } = {}) {
  let info;
  try {
    info = await serverFetch(`/api/projects/${projectName}?include=page-info`);
  } catch (e) {
    throw new Error(`deck: unknown project "${projectName}" (${e.message}).`);
  }
  const pageInfo = Array.isArray(info?.pageInfo) ? info.pageInfo : [];
  const eligible = pageInfo.filter(p => p?.variant === 'slides' || (typeof p?.file === 'string' && p.file.endsWith('.html') && Array.isArray(p?.slides)));
  if (eligible.length === 0) {
    throw new Error(`deck: project "${projectName}" has no slides deck page (format: ${info?.format || 'unknown'}).`);
  }
  let entry;
  if (deckFile !== undefined) {
    entry = eligible.find(p => p?.file === deckFile);
    if (!entry) {
      throw new Error(`deck: project "${projectName}" has no eligible deck file ${JSON.stringify(deckFile)} (eligible: ${eligible.map(p => JSON.stringify(p?.file)).join(', ')}).`);
    }
  } else if (eligible.length > 1) {
    throw new Error(`deck: project "${projectName}" holds ${eligible.length} eligible decks; pass deckFile to select one: ${eligible.map(p => JSON.stringify(p?.file)).join(', ')}.`);
  } else {
    entry = eligible[0];
  }
  if (!entry?.file) {
    throw new Error(`deck: project "${projectName}" has no slides deck page (format: ${info?.format || 'unknown'}).`);
  }
  let deckHtml;
  try {
    deckHtml = await serverFetch(deckDocPath(projectName, entry.file));
  } catch (e) {
    throw new Error(`deck: cannot fetch built deck "${entry.file}" (${e.message}).`);
  }
  if (typeof deckHtml !== 'string' || !deckHtml.includes('<section')) {
    throw new Error(`deck: built file "${entry.file}" is not deck HTML.`);
  }
  const { slides } = parseRevealSlides(deckHtml);
  if (!slides.length) {
    throw new Error(`deck: "${entry.file}" contains no reveal slides.`);
  }
  return {
    deckFile: entry.file,
    sourceFile: entry?.source?.file || null,
    sourceRevision: info?.sourceRevision || 'unknown',
    buildId: entry?.build?.buildId || 'unknown',
    pageEntry: entry,
    deckHtml,
    slides,
  };
}

// The overview's prepared-capture summary for one reusable artifact entry,
// or null when nothing is prepared. One shape, used for both `prepared` and
// every `preparedByResolution` value, so readers parse them one way.
function toPreparedBlock(entry) {
  if (!entry) return null;
  return {
    artifactId: entry.artifactId,
    capturedAt: entry.capturedAt,
    artifactDir: entry.pngDir,
    states: (entry.manifest?.states || []).length,
    bytes: entry.bytes,
    walkSummary: entry.manifest?.walkSummary || null,
    assetBytes: entry.manifest?.assetBytes || null,
  };
}

// PNG bytes for one captured state, from the box-local artifact dir.
// Captures never leave this box (no network store: shared upload storage
// carries no auth). Throws when the bytes are gone; callers treat that as
// a miss and recapture rather than serving text-only.
function readDeckPngBytes(entry, state) {
  const file = entry?.pngDir ? path.join(entry.pngDir, state.pngFile) : null;
  if (!file || !fs.existsSync(file)) throw new Error('captured PNG bytes missing from local store');
  const buf = fs.readFileSync(file);
  if (!buf.length) throw new Error('captured PNG file is empty');
  return buf;
}

// Tools that need built document pages to work
const TOOLS_NEEDING_BUILD = new Set([
  'screenshot',
  'note',
  'viewer', 'annotations',
  'draw',
  'ref',
  'deck_overview',
  'deck_read',
  'view',
]);

// Handle tool calls
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  // Proof the harness is running turns, which is what queued-mail announcement
  // waits on. Before any argument handling, so a tool that returns early still
  // counts as the client being live.
  noteClientRequest();
  const { name, arguments: args } = request.params;
  const threadId = typeof request.params?._meta?.threadId === 'string'
    ? request.params._meta.threadId
    : null;
  const toolUseId = typeof request.params?._meta?.['claudecode/toolUseId'] === 'string'
    ? request.params._meta['claudecode/toolUseId']
    : null;

  if (name === 'screenshot' && args?.target && args.target !== 'viewport') {
    return { content: [{ type: 'text', text: `Invalid screenshot target: ${args.target}` }], isError: true };
  }

  // Pre-check: tools that depend on built pages should fail fast with a diagnostic
  if (TOOLS_NEEDING_BUILD.has(name)) {
    const projectName = args?.project;
    if (projectName) {
      const buildCheck = await checkProjectBuildStatus(projectName);
      if (!buildCheck.ok) {
        return { content: [{ type: 'text', text: `${buildCheck.reason}. Run "tlda project status ${projectName}" or "tlda project errors ${projectName}" to investigate.` }], isError: true };
      }
    }
  }

  // Education gate for non-Claude agents — no-op for claude.
  {
    const gated = await educationGate(name, args);
    if (gated) return gated;
  }


  if (name === 'ref') {
    // Project- and version-aware source read. The store server owns both the
    // current source and the per-project Git history; the MCP process may be
    // running on another machine and must not look for a local server checkout.
    const doc = args?.project;
    if (!doc) return { content: [{ type: 'text', text: 'ref: `project` is required.' }], isError: true };
    let cfg;
    try { cfg = await serverFetch(`/api/projects/${encodeURIComponent(doc)}`); }
    catch (e) { return { content: [{ type: 'text', text: `ref: unknown project "${doc}" (${e.message}).` }], isError: true }; }
    const mainFile = cfg.mainFile || cfg.main;
    const file = args.file || mainFile;
    if (!file) return { content: [{ type: 'text', text: `read_project: no file given and project "${doc}" has no mainFile.` }], isError: true };
    let relFile = String(file).replaceAll('\\', '/').replace(/^\.\/+/, '');
    if (path.posix.isAbsolute(relFile) || relFile.split('/').includes('..')) {
      return { content: [{ type: 'text', text: `read_project: file must be project-relative: ${file}` }], isError: true };
    }

    const fetchSource = async (sourceFile) => {
      if (args.version) {
        const result = await serverFetch(
          `/api/projects/${encodeURIComponent(doc)}/history/shadow/source?version=${encodeURIComponent(args.version)}&file=${encodeURIComponent(sourceFile)}`,
        );
        return result.content;
      }
      return serverFetch(`/api/projects/${encodeURIComponent(doc)}/source/${encodeURIComponent(sourceFile)}`);
    };

    // ref/label shorthand → anchor line. The source map's labels come from the
    // .aux file, which records page/number/title but NOT the source line — so we
    // resolve the line from the actual `\label{...}` location in source.
    let anchorLine = 0;
    let resolvedRef = null;
    let refNote = '';
    if (args.ref && !(args.startLine > 0)) {
      const texBase = String(mainFile || 'main').replace(/\.tex$/, '');
      let sm;
      try { sm = await serverFetch(`/docs/${encodeURIComponent(doc)}/${encodeURIComponent(texBase)}-source-map.json`); }
      catch (e) { return { content: [{ type: 'text', text: `read_project: ref lookup unavailable for ${doc} (${e.message} — build the project first).` }], isError: true }; }
      const q = String(args.ref).trim();
      const e = (sm.labels || []).find(x => x.label === q || x.number === q)
            || (sm.labels || []).find(x => x.label?.includes(q) || x.number?.includes(q));
      if (!e) return { content: [{ type: 'text', text: `read_project: ref "${q}" not found in ${doc}'s source map.` }], isError: true };
      let found = null;
      try {
        const { files = [] } = await serverFetch(`/api/projects/${encodeURIComponent(doc)}/files`);
        const candidates = [mainFile, ...files]
          .filter((candidate, index, all) => candidate?.endsWith('.tex') && all.indexOf(candidate) === index);
        const escapedLabel = String(e.label).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const labelPattern = new RegExp(String.raw`\\label\s*\{\s*${escapedLabel}\s*\}`);
        for (const candidate of candidates) {
          let candidateSource;
          try {
            candidateSource = await fetchSource(candidate);
          } catch (sourceError) {
            if (sourceError.status === 404) continue;
            throw sourceError;
          }
          const sourceLines = candidateSource.split('\n');
          const index = sourceLines.findIndex(line => labelPattern.test(line));
          if (index >= 0) {
            found = { file: candidate, line: index + 1 };
            break;
          }
        }
      } catch (e) {
        return { content: [{ type: 'text', text: `read_project: failed to resolve ref "${q}" in ${doc}: ${e.message}` }], isError: true };
      }
      if (!found) return { content: [{ type: 'text', text: `read_project: ref "${q}" matched label ${e.label} (p.${e.page}) but its \\label{} line wasn't found in the source files — the project may need a rebuild.` }], isError: true };
      anchorLine = found.line;
      relFile = found.file;   // read the file the label actually lives in
      resolvedRef = { query: q, label: e.label, number: e.number || null, page: e.page || null, file: found.file, line: found.line };
      refNote = ` (ref "${q}" → ${e.number || e.label} @ ${found.file}:${found.line})`;
    }
    if (args.include === 'location' && resolvedRef) {
      return { content: [{ type: 'text', text: JSON.stringify({ project: doc, version: args.version || null, ...resolvedRef }, null, 2) }] };
    }

    // Read current source or a past source directly from the store server.
    let data, versionNote = '';
    try {
      data = await fetchSource(relFile);
      if (args.version) versionNote = ` @${args.version}`;
    } catch (e) {
      return { content: [{ type: 'text', text: `read_project: couldn't read ${relFile}${args.version ? ` @${args.version}` : ''}: ${e.message}` }], isError: true };
    }

    const allLines = data.split('\n');
    const total = allLines.length;
    // Window: a ref anchors a focused window (a few lines above + ~80 tall); a
    // plain read uses startLine + a 400-line page. `before`/`lines` override.
    let off, count;
    if (anchorLine > 0) {
      const before = args.before >= 0 ? args.before : 3;
      off = Math.max(0, anchorLine - 1 - before);
      count = args.lines > 0 ? args.lines : 80;
    } else {
      off = args.startLine > 0 ? args.startLine - 1 : 0;
      count = args.lines > 0 ? args.lines : 400;
    }
    const end = args.endLine > 0 ? Math.min(args.endLine, total) : Math.min(off + count, total);
    let body = allLines.slice(off, end).join('\n');
    let capNote = '';
    const MAX = 60000;
    if (body.length > MAX) { body = body.slice(0, MAX); capNote = `\n→ output capped at ${MAX} chars — narrow the range with endLine.`; }
    const pageNote = end < total ? `\n→ ${total - end} more lines — call again with startLine=${end + 1}.` : '';
    const header = `${doc}/${relFile}${versionNote}${refNote} — lines ${off + 1}–${end} of ${total}:`;
    return { content: [{ type: 'text', text: `${header}\n${body}${capNote}${pageNote}` }] };
  }

  if (name === 'screenshot') {
    const projectName = args?.project;
    if (!projectName) {
      return { content: [{ type: 'text', text: 'Missing project parameter' }], isError: true };
    }

    // Resolve target → signal payload.
    let bounds = null;
    let mode = args?.target || null; // 'viewport' | null
    let labelTag = '';

    if (args?.ref) {
      // tlda-screenshot:<pageId>:<x>,<y>,<w>,<h>
      const parts = args.ref.split(':');
      const coordStr = parts[parts.length - 1];
      const coords = coordStr.split(',').map(Number);
      if (coords.length !== 4 || coords.some(isNaN)) {
        return { content: [{ type: 'text', text: `Invalid ref format: ${args.ref}` }], isError: true };
      }
      bounds = { x: coords[0], y: coords[1], w: coords[2], h: coords[3] };
      labelTag = ' (annotation region)';
    } else if (args?.x != null && args?.y != null && args?.w != null && args?.h != null) {
      bounds = { x: args.x, y: args.y, w: args.w, h: args.h };
      labelTag = ' (bounds)';
    } else {
      // Default to viewport when no other target is given.
      mode = mode || 'viewport';
      labelTag = mode === 'viewport' ? ' (viewport)' : ` (${mode})`;
    }

    const signalData = { timestamp: Date.now() };
    if (bounds) signalData.bounds = bounds;
    if (mode) signalData.mode = mode;
    if (args?.page) signalData.page = args.page;
    if (args?.shapeId) signalData.shapeId = args.shapeId;
    if (Array.isArray(args?.shapeTypes) && args.shapeTypes.length) signalData.shapeTypes = args.shapeTypes;
    if (Array.isArray(args?.shapeIds) && args.shapeIds.length) signalData.shapeIds = args.shapeIds;
    if (args?.padding != null) signalData.padding = args.padding;

    const mailbox = startOperationMailbox('screenshot', { doc: projectName, label: `${projectName}${labelTag}` });
    if (!mailbox) return { content: [{ type: 'text', text: 'Screenshot mailbox requires fleet login. Call login() first.' }], isError: true };

    (async () => {
      try {
        const reqTs = signalData.timestamp;
        await broadcastSignalRest(projectName, 'signal:screenshot-request', signalData);
        // The viewer captures and POSTs its reply back to the server, which caches
        // it (signalCache). Poll that cache for a reply newer than our request,
        // rather than relying on catching the live SSE signal — the reply can
        // arrive (~0.8s) before an SSE listener finishes registering, and the cache
        // is the authoritative copy either way.
        let result = null;
        // The viewer's capture can take ~15–20s for a content-heavy region, so the
        // old 8s timeout gave up before the (cached, valid) reply ever landed.
        const deadline = Date.now() + 30000;
        while (Date.now() < deadline) {
          await new Promise(r => setTimeout(r, 350));
          let cached = null;
          try {
            cached = await serverFetch(`/api/projects/${projectName}/signal/signal:screenshot`);
          } catch {
            cached = null; // 404 until the viewer replies — keep polling
          }
          if (cached?.data && (cached.timestamp || 0) >= reqTs) { result = cached; break; }
        }
        if (!result?.data) {
          deliverOperationMailboxCompletion(mailbox, 'failed', {
            label: `${projectName}${labelTag}`,
            error: 'No viewer responded — open the document in a browser first',
          });
          return;
        }

        let tmpDir = null;
        let uploaded = null;
        let shotBytes = null;
        try {
          tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-screenshot-mailbox-'));
          const tmpFile = path.join(tmpDir, `${projectName}-${mailbox.id.replace(/[^a-zA-Z0-9_-]/g, '-')}.png`);
          shotBytes = Buffer.from(result.data, 'base64');
          fs.writeFileSync(tmpFile, shotBytes);
          uploaded = await uploadFileToServer(tmpFile, getFleetServerUrl());
        } finally {
          if (tmpDir) {
            try {
              fs.rmSync(tmpDir, { recursive: true, force: true });
            } catch (cleanupError) {
              process.stderr.write(`[mcp] screenshot mailbox cleanup failed: ${cleanupError.message}\n`);
            }
          }
        }
        const kb = Math.round(result.data.length / 1024);
        // The completion carries the pixels as a typed image attachment (the
        // photo slot: same shape the chat send path produces), not just a
        // markdown URL in prose. The markdown stays for browsers; MCP readers
        // dedupe it against the attachment and deliver the block once.
        const shotAttachment = {
          type: 'file',
          id: 0,
          name: `${projectName}-screenshot.png`,
          url: uploaded.url,
          mimeType: result.mimeType || 'image/png',
          size: shotBytes.length,
          sha256: sha256Buffer(shotBytes),
          caption: `Screenshot${labelTag}`,
        };
        deliverOperationMailboxCompletion(mailbox, 'completed', {
          label: `${projectName}${labelTag}`,
          doc: projectName,
          bytes_base64: result.data.length,
          mimeType: result.mimeType || 'image/png',
          url: uploaded.url,
          message: `Screenshot${labelTag} (${kb}KB)\n\n![screenshot](${uploaded.url})`,
          attachments: [shotAttachment],
        });
      } catch (e) {
        deliverOperationMailboxCompletion(mailbox, 'failed', {
          label: `${projectName}${labelTag}`,
          error: e.message || String(e),
        });
      }
    })();

    return operationMailboxStartedResult(mailbox, { extra: `doc: ${projectName}` });
  }

  if (name === 'card') {
    const { project: doc, line, from_project: fromProject, from_line: fromLine, from_file: fromFile, version, live, width, height, side } = args;
    if (!doc || !line || !fromProject) {
      return { content: [{ type: 'text', text: 'Missing required parameters: project, line, from_project' }], isError: true };
    }
    try {
      const result = await stageCard(doc, line, { fromProject, fromLine, fromFile, version, live, width, height, side, server: TLDA_SYNC_SERVER });
      if (!result.ok) return { content: [{ type: 'text', text: result.error }], isError: true };
      return { content: [{ type: 'text', text: `Created ${result.shapeId} beside ${doc} line ${line}\n  shows ${result.title}${result.version ? ` (pinned to build ${result.version})` : ' (live)'}\n  ${result.url}` }] };
    } catch (e) {
      return { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true };
    }
  }

  if (name === 'note' && !args.id) {
    const { project: doc, line, page: pageNum, color, size, width, height, side, text_anchor, options_file: optionsFile, collapsed } = args;
    let { text, choices, file } = args;
    let effectiveSize = size;
    let markdownSelectorSource = null;
    if (!doc || (!line && !pageNum)) {
      return { content: [{ type: 'text', text: 'Missing required parameters: doc, (line or page)' }], isError: true };
    }
    const selectedMarkdown = resolveMarkdownSelectorBody(args, { extraBodyFields: ['choices', 'options_file'] });
    if (selectedMarkdown.error) {
      return { content: [{ type: 'text', text: selectedMarkdown.error }], isError: true };
    }
    if (!selectedMarkdown.skipped) {
      text = selectedMarkdown.body;
      markdownSelectorSource = selectedMarkdown.source;
      file = undefined;
    }
    // If file param points to a readable file, use its content as note text
    if (file && !text && !optionsFile) {
      const filePath = file.startsWith('~') ? file.replace('~', os.homedir()) : (path.isAbsolute(file) ? file : path.resolve(file));
      try {
        if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
          text = fs.readFileSync(filePath, 'utf8');
          // Don't pass file as source anchor since it was used for content
          file = undefined;
        }
      } catch (e) { process.stderr.write(`[mcp] file read for annotation failed: ${e.message}\n`); }
    }
    if (optionsFile) {
      if (text || choices) {
        return { content: [{ type: 'text', text: '`options_file` is mutually exclusive with inline `text` / `choices`' }], isError: true };
      }
      try {
        const parsed = parseOptionsFile(optionsFile);
        text = parsed.text;
        choices = parsed.choices;
        // Multi-section options notes are inherently bigger than single-text
        // notes — bump the default to `lg` unless the agent explicitly asked
        // for a different size.
        if (!effectiveSize) effectiveSize = 'lg';
      } catch (e) {
        return { content: [{ type: 'text', text: `Error parsing options_file: ${e.message}` }], isError: true };
      }
    }
    if (!text) {
      return { content: [{ type: 'text', text: 'Missing required parameter: text (or options_file or file)' }], isError: true };
    }
    try {
      const result = await addAnnotation(doc, line, text, { color, size: effectiveSize, width, height, side, file, choices, page: pageNum, markdownSelectorSource, collapsed: collapsed === true });
      if (!result.ok) return { content: [{ type: 'text', text: result.error }], isError: true };
      const choicesNote = choices?.length ? `\n  choices: ${choices.join(' | ')}` : '';
      const refValidation = validateRefs(text, doc);
      const refWarning = formatRefWarnings(refValidation);
      return { content: [{ type: 'text', text: `Created ${result.shapeId}\n  ${line ? `line ${line}` : `page ${pageNum}`} → ${result.placedBesidePage ? 'beside the rendered page; the viewer moves it onto the line' : `page ${result.page}, canvas (${result.x.toFixed(0)}, ${result.y.toFixed(0)})`}\n  "${text.slice(0, 60)}${text.length > 60 ? '...' : ''}"${choicesNote}${refWarning}` }] };
    } catch (e) {
      return { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true };
    }
  }

  if (name === 'annotations') {
    const { project: doc } = args;
    const typeFilter = args.type || null;
    const sortOrder = args.sort || 'document';
    const sinceMinutes = args.since || args.since_minutes || null;
    const startLine = args.startLine || null;
    const endLine = args.endLine || null;
    const unaddressedOnly = args.unaddressed_only || false;
    if (!doc) return { content: [{ type: 'text', text: 'Missing required parameter: project' }], isError: true };
    try {
      const items = [];
      const sinceTs = sinceMinutes ? Date.now() - sinceMinutes * 60 * 1000 : null;

      // Notes (math-note shapes)
      if (!typeFilter || typeFilter.includes('note')) {
        const result = await listAnnotations(doc);
        for (const a of result.annotations) {
          if (unaddressedOnly && a.addressed) continue;
          if (sinceTs && a.createdAt && a.createdAt < sinceTs) continue;
          const noteLine = a.line || a.sourceLine || null;
          // A line-range query asks "what's in this section" — an annotation
          // with no document line can't be in it, so exclude it from the range.
          if ((startLine || endLine) && !noteLine) continue;
          if (startLine && noteLine < startLine) continue;
          if (endLine && noteLine > endLine) continue;
          items.push({ ...a, annotationType: 'note', sortLine: noteLine || 0, sortTime: a.createdAt || 0 });
        }
      }

      // Drawn shapes (highlights, pen strokes, arrows, geo, text, lines)
      const drawTypes = ['highlight', 'draw', 'arrow', 'geo', 'text', 'line'];
      if (!typeFilter || typeFilter.some(t => drawTypes.includes(t))) {
        const drawnShapes = await collectDrawnShapes(doc);
        for (const s of drawnShapes) {
          if (s.shapeType === 'note') continue;
          const aType = s.shapeType === 'highlighter' ? 'highlight' : (s.shapeType || 'draw');
          if (typeFilter && !typeFilter.includes(aType)) continue;
          if (unaddressedOnly && s.meta?.addressed) continue;
          if (sinceTs && s.createdAt && s.createdAt < sinceTs) continue;
          if (s.embedded) {
            // Lines of this document do not apply to a mark on another one.
            if (startLine || endLine) continue;
            items.push({ id: s.id, annotationType: aType, color: s.color, embedded: s.embedded,
              highlightText: s.highlightText, text: s.text, sortLine: Number.MAX_SAFE_INTEGER, sortTime: s.createdAt || 0 });
            continue;
          }
          const shapeLine = s.sourceLine || s.lines?.[0]?.line || 0;
          if ((startLine || endLine) && !shapeLine) continue;
          if (startLine && shapeLine < startLine) continue;
          if (endLine && shapeLine > endLine) continue;
          items.push({
            id: s.id,
            annotationType: aType,
            color: s.color,
            page: s.page,
            deckSlide: s.deckSlide || null,
            lines: s.lines,
            highlightText: s.highlightText || null,
            highlightedText: s.meta?.highlightedText || s.meta?.highlightText || null,
            text: s.text || null,
            addressed: s.meta?.addressed || false,
            sortLine: shapeLine,
            sortTime: s.createdAt || 0,
          });
        }
      }

      // Sort
      if (sortOrder === 'time') {
        items.sort((a, b) => (b.sortTime || 0) - (a.sortTime || 0));
      } else {
        items.sort((a, b) => (a.page || 0) - (b.page || 0) || (a.deckSlide?.n || 0) - (b.deckSlide?.n || 0) || (a.sortLine || 0) - (b.sortLine || 0));
      }

      if (items.length === 0) return { content: [{ type: 'text', text: 'No annotations found.' }] };

      // Format output
      let out = `${doc} — ${items.length} annotation(s)\n\n`;
      for (const a of items) {
        if (a.embedded) {
          const e = a.embedded;
          const where = `${e.file || '?'}${e.line ? `:${e.line}` : ''}`;
          out += `[${a.annotationType}] ${a.color} on the embedded copy of ${e.project} (${where}, ${e.version ? `build ${String(e.version).slice(0, 7)}` : 'live'})\n`;
          if (a.highlightText) out += `  ⟦${String(a.highlightText).slice(0, 200)}⟧\n`;
          if (a.text) out += `  "${a.text}"\n`;
          out += `  id: ${a.id}\n\n`;
          continue;
        }
        if (a.annotationType === 'highlight' || a.annotationType === 'highlighter') {
          out += formatHighlight(a) + `\n  id: ${a.id}\n`;
        } else if (a.annotationType === 'note') {
          out += formatNote(a) + `\n  id: ${a.id}\n`;
        } else if (a.annotationType === 'draw' || a.annotationType === 'pen') {
          const lineRef = annotationWhere(a);
          out += `[pen] ${a.color} ${lineRef}\n  id: ${a.id}\n`;
          if (a.lines?.length > 0) out += `  near: "${a.lines[0].content?.substring(0, 60)}"\n`;
        } else if (a.annotationType === 'arrow') {
          const lineRef = annotationWhere(a);
          out += `[arrow] ${a.color} ${lineRef}\n  id: ${a.id}\n`;
        } else {
          const lineRef = annotationWhere(a);
          out += `[${a.annotationType}] ${a.color} ${lineRef}\n  id: ${a.id}\n`;
          if (a.text) out += `  "${a.text}"\n`;
        }
        out += '\n';
      }

      return { content: [{ type: 'text', text: out }] };
    } catch (e) {
      return { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true };
    }
  }

  if (name === 'note' && args.id) {
    const { project: doc, id } = args;
    let { text } = args;
    const selectedMarkdown = resolveMarkdownSelectorBody(args);
    if (selectedMarkdown.error) {
      return { content: [{ type: 'text', text: selectedMarkdown.error }], isError: true };
    }
    if (!selectedMarkdown.skipped) text = selectedMarkdown.body;
    if (!doc || !id || !text) return { content: [{ type: 'text', text: 'Missing required parameters: doc, id, text' }], isError: true };
    try {
      const fullId = id.startsWith('shape:') ? id : `shape:${id}`;
      const shape = await fetchShape(doc, fullId);
      if (!shape || shape.type !== 'math-note') {
        return { content: [{ type: 'text', text: `Note not found: ${fullId}` }], isError: true };
      }
      const existing = shape.props?.text || '';
      const agentName = process.env.FLEET_NAME || process.env.FLEET_ID || 'agent';
      const newText = existing + '\n\n---\n\n' + text + ` — *${agentName}*`;
      const markdownSelectorSources = [
        ...((Array.isArray(shape.meta?.markdownSelectorSources) && shape.meta.markdownSelectorSources) || []),
        ...(shape.meta?.markdownSelectorSource ? [shape.meta.markdownSelectorSource] : []),
        ...(selectedMarkdown.source ? [selectedMarkdown.source] : []),
      ];
      await updateShapeRest(doc, fullId, {
        props: { text: newText },
        opacity: 0.3,
        meta: {
          ...(shape.meta || {}),
          addressed: true,
          ...(markdownSelectorSources.length ? { markdownSelectorSources } : {}),
        },
      });
      return { content: [{ type: 'text', text: `Reply appended to ${fullId} (marked addressed)` }] };
    } catch (e) {
      return { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true };
    }
  }

  if (name === 'delete') {
    const { project: doc, id } = args;
    if (!doc || !id) return { content: [{ type: 'text', text: 'Missing required parameters: doc, id' }], isError: true };
    try {
      const result = await deleteAnnotation(doc, id);
      if (!result.ok) return { content: [{ type: 'text', text: result.error }], isError: true };
      return { content: [{ type: 'text', text: `Deleted: ${result.id}` }] };
    } catch (e) {
      return { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true };
    }
  }

  if (name === 'set_chat_target') {
    const { project: doc, agent, panel, chatShapeId } = args;
    if (!doc || !agent) {
      return { content: [{ type: 'text', text: 'Missing required parameters: doc, agent' }], isError: true };
    }
    try {
      await broadcastSignalRest(doc, 'signal:set-chat-target', {
        agent, panel: panel || undefined, chatShapeId: chatShapeId || undefined, timestamp: Date.now(),
      });
      return { content: [{ type: 'text', text: `Chat panel now targets "${agent}"${chatShapeId ? ` (shape ${chatShapeId})` : ''}` }] };
    } catch (e) {
      return { content: [{ type: 'text', text: `Failed to set chat target: ${e.message}` }], isError: true };
    }
  }

  if (name === 'viewer' && (args.project || args.line || args.file || args.page)) {
    const { project: doc, line, file } = args;
    if (!doc || !line) {
      return { content: [{ type: 'text', text: 'Missing required parameters: doc, line' }], isError: true };
    }
    const result = await scrollToLine(doc, line, file);
    if (!result.ok) {
      return { content: [{ type: 'text', text: result.error }], isError: true };
    }
    if (result.method === 'scroll-to-element') {
      return { content: [{ type: 'text', text: `Scrolled to element #${result.elementId} in "${doc}"` }] };
    }
    const tok = resolveToken();
    const tokParam = tok ? `&token=${tok}` : '';
    const viewUrl = `${getServerUrl()}/?project=${encodeURIComponent(doc)}&cx=${(-result.x).toFixed(0)}&cy=${(-result.y).toFixed(0)}&cz=1${tokParam}`;
    return { content: [{ type: 'text', text: `Scrolled to line ${line} → page ${result.page} (${result.x.toFixed(0)}, ${result.y.toFixed(0)})\nView: ${viewUrl}` }] };
  }

  if (name === 'draw' && args.type === 'highlight') {
    const { project: doc, startLine, endLine: endLineArg, color = 'orange', file, text } = args;
    if (!doc || startLine == null) {
      return { content: [{ type: 'text', text: 'Missing required parameters: project, startLine' }], isError: true };
    }
    // endLine is required unless text is provided
    const endLine = endLineArg ?? startLine;

    try {
      // --- Text-based highlighting: find exact text position and narrow the highlight ---
      if (text) {
        const response = await fetch(
          `${TLDA_SERVER}/api/projects/${encodeURIComponent(doc)}/highlight`,
          {
            method: 'POST',
            headers: { ...TLDA_AUTH_HEADERS, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              text, startLine, color, file,
              createdBy: 'claude',
              fleet_id: process.env.FLEET_ID || undefined,
              friendly_name: process.env.FLEET_NAME || undefined,
            }),
          },
        );
        const result = await response.json().catch(() => ({}));
        if (!response.ok) {
          return { content: [{ type: 'text', text: result.error || `Highlight failed: HTTP ${response.status}` }], isError: true };
        }
        return { content: [{ type: 'text', text: `Highlight drawn: "${text.slice(0, 40)}${text.length > 40 ? '...' : ''}" at lines ${result.startLine}–${result.endLine}, page ${result.page}, ${color} (${result.shapeId})` }] };
      }
      // --- Full-line highlighting (original behavior) ---
      // Staging now lives in the shared lib (mcp-server/lib/annotate.mjs) so the
      // drill teacher stages line-range highlights through the same code path.
      const r = await stageHighlight(doc, startLine, endLine, { color, file, server: TLDA_SYNC_SERVER });
      if (!r.ok) return { content: [{ type: 'text', text: r.error }], isError: true };
      return { content: [{ type: 'text', text: `Highlight drawn: lines ${startLine}–${endLine}, page ${r.page}, ${color} (${r.shapeId})` }] };
    } catch (e) {
      return { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true };
    }
  }

  if (name === 'draw' && args.type === 'arrow') {
    const { project: doc, fromLine, toLine, label, color = 'orange', file, toFile, side = 'left' } = args;
    if (!doc || fromLine == null || toLine == null) {
      return { content: [{ type: 'text', text: 'Missing required parameters: doc, fromLine, toLine' }], isError: true };
    }

    try {
      const fromPos = lookupLine(doc, fromLine, file);
      const toPos = lookupLine(doc, toLine, toFile || file);
      if (!fromPos) return { content: [{ type: 'text', text: `Line ${fromLine} not found in lookup` }], isError: true };
      if (!toPos) return { content: [{ type: 'text', text: `Line ${toLine} not found in lookup` }], isError: true };

      const fromCanvas = pdfToCanvas(fromPos.page, fromPos.x, fromPos.y);
      const toCanvas = pdfToCanvas(toPos.page, toPos.x, toPos.y);

      // Place in margin: tips near text, belly curves away from text
      const pageW = getPageWidth(doc);
      const useRightMargin = side === 'right';
      const startX = useRightMargin ? pageW + 15 : -15;
      const startY = fromCanvas.y;
      const endX = useRightMargin ? pageW + 15 : -15;
      const endY = toCanvas.y;

      const shapeX = Math.min(startX, endX);
      const shapeY = Math.min(startY, endY);

      const dy = Math.abs(endY - startY);
      const bendMagnitude = Math.min(80, Math.max(25, dy * 0.1));
      // For downward arrows (startY < endY): negative bend → curves right (toward text)
      // We want the opposite: belly away from text
      // Left margin: belly goes left (negative x direction)
      // Right margin: belly goes right (positive x direction)
      const goingDown = startY < endY;
      // In TLDraw: for downward arrow, negative bend = curve right, positive = curve left
      // Left margin wants curve left (away from text) = positive bend for downward
      // Right margin wants curve right (away from text) = negative bend for downward
      const sign = useRightMargin
        ? (goingDown ? -1 : 1)
        : (goingDown ? 1 : -1);
      const bend = sign * bendMagnitude;

      const shapeId = generateShapeId();
      const shapeIndex = await getNextShapeIndex(doc);
      const shape = {
        id: shapeId,
        type: 'arrow',
        x: shapeX,
        y: shapeY,
        index: shapeIndex,
        rotation: 0,
        isLocked: false,
        opacity: 1,
        props: {
          start: { x: startX - shapeX, y: startY - shapeY },
          end: { x: endX - shapeX, y: endY - shapeY },
          bend,
          color,
          size: 's',
          dash: 'draw',
          fill: 'none',
          arrowheadStart: 'none',
          arrowheadEnd: 'arrow',
          kind: 'arc',
          labelColor: 'black',
          labelPosition: 0.5,
          font: 'draw',
          scale: 1,
          elbowMidPoint: 0.5,
          richText: label ? { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: label }] }] } : { type: 'doc', content: [] },
        },
        meta: {
          createdAt: Date.now(),
          createdBy: 'claude',
          sourceAnchor: { file: file || './' + (fromPos.texFile || 'main.tex'), line: fromLine },
          ...(process.env.FLEET_ID ? { fleet_id: process.env.FLEET_ID } : {}),
          ...(process.env.FLEET_NAME ? { friendly_name: process.env.FLEET_NAME } : {}),
        },
        parentId: 'page:page',
        typeName: 'shape',
      };

      await createShapeRest(doc, shape);
      const desc = fromPos.page === toPos.page
        ? `Arrow drawn: line ${fromLine} → ${toLine}, page ${fromPos.page}`
        : `Arrow drawn: line ${fromLine} (p${fromPos.page}) → ${toLine} (p${toPos.page})`;
      return { content: [{ type: 'text', text: `${desc}, ${color} (${shapeId})` }] };
    } catch (e) {
      return { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true };
    }
  }

  if (name === 'set_understanding') {
    const { project: doc, startLine, endLine, status, file } = args;
    if (!doc || startLine == null || endLine == null || !status) {
      return { content: [{ type: 'text', text: 'Missing required parameters: project, startLine, endLine, status' }], isError: true };
    }
    try {
      // Look up canvas positions for start and end lines
      const startPos = await lookupLineAsync(doc, startLine, file);
      const endPos = await lookupLineAsync(doc, endLine, file);
      if (!startPos) return { content: [{ type: 'text', text: `Line ${startLine} not found in lookup` }], isError: true };
      if (!endPos) return { content: [{ type: 'text', text: `Line ${endLine} not found in lookup` }], isError: true };

      const startCanvas = pdfToCanvas(startPos.page, startPos.x, startPos.y);
      const endCanvas = pdfToCanvas(endPos.page, endPos.x, endPos.y);

      // Find or create the ribbon shape
      let ribbon;
      try {
        const shapes = await fetchShapes(doc, 'understanding-line');
        ribbon = shapes.find(s => s.id === UNDERSTANDING_RIBBON_ID);
      } catch (e) { process.stderr.write(`[mcp] ribbon shape fetch failed: ${e.message}\n`); }

      if (!ribbon) {
        // Create the ribbon shape — the viewer will resize it on load
        const shapeIndex = await getNextShapeIndex(doc);
        ribbon = {
          id: UNDERSTANDING_RIBBON_ID,
          type: 'understanding-line',
          typeName: 'shape',
          x: 0,
          y: Math.min(startCanvas.y, endCanvas.y),
          rotation: 0,
          isLocked: true,
          opacity: 1,
          index: shapeIndex,
          props: { w: 6, h: Math.abs(endCanvas.y - startCanvas.y) + 100, segments: '[]' },
          meta: { createdAt: Date.now() },
          parentId: 'page:page',
        };
        await createShapeRest(doc, ribbon);
      }

      const ribbonY = ribbon.y;
      const segments = JSON.parse(ribbon.props?.segments || '[]');
      const y1 = Math.min(startCanvas.y, endCanvas.y) - ribbonY;
      const y2 = Math.max(startCanvas.y, endCanvas.y) - ribbonY;

      // Anchor the stamp to the build currently in the room (doc-version sentinel),
      // so the server can later diff it forward and decide if the source moved.
      let approvedAtCommit;
      try {
        const dvShapes = await fetchShapes(doc, 'doc-version');
        const sentinel = dvShapes.find(s => s.id === 'shape:doc-version--sentinel');
        const h = sentinel?.props?.commitHash;
        if (h && h !== 'unknown') approvedAtCommit = String(h);
      } catch (e) { process.stderr.write(`[mcp] doc-version fetch failed: ${e.message}\n`); }

      const fileKey = file || '';
      const newSeg = {
        startLine,
        endLine,
        startFile: fileKey,
        endFile: fileKey,
        status,
        y1,
        y2,
        ...(approvedAtCommit ? { approvedAtCommit } : {}),
        ...(status !== 'unchecked' ? understandingProvenanceFromArgs(args) : {}),
      };
      const merged = mergeUnderstandingSegment(segments, newSeg);

      await updateShapeRest(doc, UNDERSTANDING_RIBBON_ID, { props: { ...ribbon.props, segments: JSON.stringify(merged) } });

      const lineCount = Math.abs(endLine - startLine) + 1;
      const checker = newSeg.checkedByName || newSeg.checkedById;
      const reason = newSeg.reason ? `; reason: ${newSeg.reason}` : '';
      const by = checker ? ` by ${checker}` : '';
      return { content: [{ type: 'text', text: `Understanding: ${lineCount} line(s) ${fileKey ? `${fileKey}:` : ''}${startLine}-${endLine} -> "${status}"${by}${reason}` }] };
    } catch (e) {
      return { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true };
    }
  }

  if (name === 'get_understanding') {
    const { project: doc } = args;
    if (!doc) return { content: [{ type: 'text', text: 'Missing required parameter: project' }], isError: true };
    try {
      const shapes = await fetchShapes(doc, 'understanding-line');
      const ribbon = shapes.find(s => s.id === UNDERSTANDING_RIBBON_ID);
      if (!ribbon) {
        return { content: [{ type: 'text', text: 'No understanding map data.' }] };
      }
      const segments = JSON.parse(ribbon.props?.segments || '[]');
      if (segments.length === 0) {
        return { content: [{ type: 'text', text: 'No understanding map data.' }] };
      }
      return { content: [{ type: 'text', text: formatUnderstandingSummary(segments) }] };
    } catch (e) {
      return { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true };
    }
  }

  if (name === 'project_version') {
    const doc = args?.project;
    if (!doc) return { content: [{ type: 'text', text: 'Missing required parameter: project' }], isError: true };
    try {
      const ts = args?.timestamp;
      const limit = args?.limit || 20;

      if (ts) {
        // Find the active version at that time
        const { version } = await serverFetch(`/api/projects/${doc}/history/shadow?timestamp=${ts}`);
        if (!version) return { content: [{ type: 'text', text: 'No version found at that time' }] };
        const date = formatDisplayTimestamp(version.timestamp);
        return { content: [{ type: 'text', text: `${date}  ${version.hash.slice(0, 7)}  ${version.message}` }] };
      }

      const { versions } = await serverFetch(`/api/projects/${doc}/history/shadow?limit=${limit}`);
      if (!versions || versions.length === 0) return { content: [{ type: 'text', text: 'No shadow repo history. Versions are recorded after each build.' }] };

      const lines = versions.map(v => {
        const date = formatDisplayTimestamp(v.timestamp);
        return `${date}  ${v.hash.slice(0, 7)}  ${v.message}`;
      });
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    } catch (e) {
      return { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true };
    }
  }

  if (name === 'rebuild_accepted_revision') {
    try {
      const result = await rebuildAcceptedRevisionAndWait(
        (method, path, body) => _tldaFetch(path, { method, body, server: TLDA_SERVER, token: TLDA_TOKEN }),
        args?.project, args?.revision,
      );
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: error.message }], isError: true };
    }
  }

  if (name === 'build') {
    const doc = args?.project;
    if (!doc) return { content: [{ type: 'text', text: 'project is required.' }], isError: true };
    try {
      // Check current status first
      const status = await serverFetch(`/api/projects/${doc}/build/status`);
      const isBuilding = status.phase === 'building' || status.status === 'building';

      // If not already building (and not just a status check), trigger a new build
      if (!isBuilding && name !== 'build_status') {
        await callLocalDaemonRpc('project-rebuild', { project: doc }, { socketPath: TLDA_DAEMON_SOCKET });
      }

      // Poll until build completes (or if already building, wait for it)
      if (!isBuilding && name !== 'build_status') {
        // Background poll for build completion
        const pollInterval = setInterval(async () => {
          try {
            const s = await serverFetch(`/api/projects/${doc}/build/status`);
            if (s.phase === 'idle' || s.status === 'complete' || s.status === 'error') {
              clearInterval(pollInterval);
              process.stderr.write(`[tlda] build ${s.status !== 'error' ? 'success' : 'failed'} for "${doc}"\n`);
            }
          } catch (e) {
            process.stderr.write(`[tlda] build poll failed: ${e.message}\n`);
          }
        }, 3000);
        setTimeout(() => clearInterval(pollInterval), 5 * 60 * 1000);
      }

      // Return current status with errors
      let errData = [];
      let errorsWarning = '';
      try {
        errData = await serverFetch(`/api/projects/${doc}/build/errors`);
      } catch (e) {
        errorsWarning = `**Errors**: diagnostics unavailable (${e.message})`;
        process.stderr.write(`[mcp] build error fetch failed for "${doc}": ${e.message}\n`);
      }
      const errors = Array.isArray(errData) ? errData : [];
      // Check viewer version vs latest build
      let viewerInfo = '';
      try {
        const viewerSig = await serverFetch(`/api/projects/${doc}/signal/signal:viewer-version`);
        const shadowHistory = await serverFetch(`/api/projects/${doc}/history/shadow`);
        const latestVersions = shadowHistory?.versions || shadowHistory || [];
        const latestHash = latestVersions[0]?.hash;
        const viewerHash = viewerSig?.data?.hash;
        if (latestHash && viewerHash) {
          if (viewerHash.startsWith(latestHash.slice(0, 7)) || latestHash.startsWith(viewerHash.slice(0, 7))) {
            viewerInfo = `**Viewer**: up to date (${viewerHash.slice(0, 7)})`;
          } else {
            const viewerTs = viewerSig?.data?.timestamp;
            const latestTs = latestVersions[0]?.timestamp;
            const ageMins = (viewerTs && latestTs) ? Math.round((latestTs - viewerTs) / 60000) : '?';
            viewerInfo = `**Viewer**: stale — showing ${viewerHash.slice(0, 7)}, latest is ${latestHash.slice(0, 7)} (${ageMins} min behind). User may need to reload.`;
          }
        }
      } catch (e) { process.stderr.write(`[mcp] viewer stale check failed: ${e.message}\n`); }
      const triggered = (!isBuilding && name !== 'build_status') ? '**Build triggered.**\n' : (isBuilding ? '**Build already in progress.**\n' : '');
      const summary = [
        triggered,
        `**Phase**: ${status.phase || 'unknown'}`,
        `**Status**: ${status.status || 'unknown'}`,
        errorsWarning || (errors.length > 0 ? `**Errors** (${errors.length}):\n${errors.map(e => `  • ${e.message || e}`).join('\n')}` : '**Errors**: none'),
        viewerInfo,
      ].filter(Boolean).join('\n');
      return { content: [{ type: 'text', text: summary }] };
    } catch (e) {
      return { content: [{ type: 'text', text: `tlda server error: ${e.message}` }], isError: true };
    }
  }

  if (name === 'lookup_theorem') {
    const { project: doc, query } = args;
    if (!doc || !query) return { content: [{ type: 'text', text: 'project and query are required.' }], isError: true };
    try {
      const tldaProjectsDir = path.join(os.homedir(), 'work', 'tlda', 'server', 'projects');
      const q = query.trim();
      let entry = null;

      // Resolve texBase from project.json for prefixed output files
      let texBase = 'main';
      try {
        const pj = JSON.parse(fs.readFileSync(path.join(tldaProjectsDir, doc, 'project.json'), 'utf8'));
        if (pj.mainFile) texBase = pj.mainFile.replace(/\.tex$/, '');
      } catch {}

      const smPath = path.join(tldaProjectsDir, doc, 'output', `${texBase}-source-map.json`);

      if (fs.existsSync(smPath)) {
        const sm = JSON.parse(fs.readFileSync(smPath, 'utf8'));
        const labels = sm.labels || [];
        entry = labels.find(e => e.label === q || e.number === q);
        if (!entry) entry = labels.find(e => e.label.includes(q) || e.number.includes(q));
      } else {
        return { content: [{ type: 'text', text: `lookup_theorem: source map unavailable for ${doc} (build the project first).` }], isError: true };
      }

      if (!entry) {
        let available = '';
        if (fs.existsSync(smPath)) {
          const sm = JSON.parse(fs.readFileSync(smPath, 'utf8'));
          const named = (sm.labels || []).filter(e => ['thm','lem','prop','cor','def','ass'].includes(e.type));
          available = named.map(e => `${e.number} (${e.label})`).join(', ');
        }
        return { content: [{ type: 'text', text: `No match for "${q}" in ${doc}.${available ? '\nAvailable: ' + available : ''}` }] };
      }
      const typeName = { thm: 'THM', lem: 'LEM', prop: 'PROP', cor: 'COR', def: 'DEF', ass: 'ASS', eq: 'EQ', sec: 'SEC', fig: 'FIG' }[entry.type] || entry.type.toUpperCase();
      const lines = [
        `**${typeName} ${entry.number}** — ${entry.title || '(no title)'}`,
        `Label: \`${entry.label}\``,
        `Page: ${entry.page}`,
        entry.file ? `Source: ${entry.file}:${entry.line}` : 'Source: unknown',
      ];
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    } catch (e) {
      return { content: [{ type: 'text', text: `lookup_theorem error: ${e.message}` }], isError: true };
    }
  }

  if (name === 'configuration' && args.project) {
    const doc = args.project;
    const version = args.version || null;
    if (!doc) {
      return { content: [{ type: 'text', text: 'project is required (the project name whose macros to use).' }], isError: true };
    }
    // Best-effort: fetch the doc's macros only to report the count back to the
    // agent. A network failure here is non-fatal — we still set the preamble doc;
    // the count just shows 0. (True boundary: the macros endpoint may be down.)
    let macros = {};
    try {
      const res = await fetch(`${TLDA_SERVER}/api/projects/${encodeURIComponent(doc)}/macros`, { headers: TLDA_AUTH_HEADERS });
      if (res.ok) macros = (await res.json())?.macros || {};
    } catch (e) {
      process.stderr.write(`[mcp] set_preamble macro count fetch failed for ${doc}: ${e.message}\n`);
    }
    // Point this agent's preamble at the document. From now on this agent's chat
    // math is linted with `doc`'s macros, and its messages and source-edit
    // activities carry preambleRef:{doc,version} so readers render them with
    // `doc`'s preamble.
    try {
      await setAgentPreambleDoc(doc, version, { persist: true });
    } catch (e) {
      return { content: [{ type: 'text', text: `Preamble was not set: could not persist it for this agent (${e.message}).` }], isError: true };
    }
    const count = Object.keys(macros).length;
    const vnote = version ? ` (version "${version}" stored but not yet used for resolution)` : '';
    return { content: [{ type: 'text', text: `Preamble set to document "${doc}"${vnote} — ${count} macro(s) available. Your chat math and source-edit activity now render with ${doc}'s preamble; outgoing chat math is also linted with it. Physics-package commands are always available too.` }] };
  }

  if (name === 'deck_overview') {
    const project = args?.project;
    if (!project) return { content: [{ type: 'text', text: 'deck_overview: `project` is required.' }], isError: true };
    let resolved;
    try {
      resolved = await resolveDeckForRead(project, { deckFile: args?.deckFile });
    } catch (e) {
      return { content: [{ type: 'text', text: e.message }], isError: true };
    }
    // Prepared capture refs, when this box holds a reusable artifact for the
    // CURRENT served bytes. Best-effort: overview is navigation and never
    // fails on identity or store reads; deck_read re-resolves honestly.
    // `resolution` selects which capture the refs describe (default full);
    // `prepared` keeps its exact shape for that resolution, and
    // `preparedByResolution` shows every named resolution alongside, so
    // readers that parse `prepared` keep working unchanged.
    let captureOpts;
    try {
      captureOpts = resolveCaptureOpts(args?.resolution);
    } catch (e) {
      return { content: [{ type: 'text', text: `deck_overview: ${e.message}` }], isError: true };
    }
    const resolution = args?.resolution ?? 'full';
    let prepared = null;
    let preparedByResolution = null;
    try {
      const bridge = extractSlidesBridge(resolved.deckHtml);
      const walkVersion = readWalkVersion(PROJECT_ROOT);
      const runnerSha = readRunnerSha(PROJECT_ROOT);
      if (bridge && walkVersion != null && runnerSha != null) {
        const record = loadPointerRecord(pointerRecordPath(CONFIG_DIR, getActiveEnvName()));
        const identityFor = (capture) => ({
          project,
          deckFile: resolved.deckFile,
          sourceFile: resolved.sourceFile,
          sourceRevision: resolved.sourceRevision,
          buildId: resolved.buildId,
          deckBytes: sha256Hex(resolved.deckHtml),
          bridgeSha: sha256Hex(bridge),
          walkVersion,
          runnerSha,
          capture,
        });
        prepared = findReusableCapture(record, identityFor(captureOpts));
        preparedByResolution = {};
        for (const name of Object.keys(RESOLUTION_PRESETS)) {
          const entry = findReusableCapture(record, identityFor(resolveCaptureOpts(name)));
          preparedByResolution[name] = toPreparedBlock(entry);
        }
      }
    } catch {
      prepared = null; // Identity/store trouble hides prepared refs, not the index.
      preparedByResolution = null;
    }
    const preparedBySlide = new Map();
    if (prepared) {
      for (const st of prepared.manifest?.states || []) {
        if (!preparedBySlide.has(st.slideIndex)) preparedBySlide.set(st.slideIndex, []);
        preparedBySlide.get(st.slideIndex).push(st);
      }
    }
    const overview = {
      project,
      deckFile: resolved.deckFile,
      sourceFile: resolved.sourceFile,
      sourceRevision: resolved.sourceRevision,
      buildId: resolved.buildId,
      slideCount: resolved.slides.length,
      totalFrames: resolved.slides.reduce((n, s) => n + s.frames, 0),
      // Frame counts are a static parse of the served bytes; walked counts
      // ride on prepared artifacts when available (walkedTotalFrames and
      // countAgreesWithWalk per slide). Live proof compares the two.
      countsBasis: 'static-parse',
      // The resolution these refs describe (the request's, default full).
      resolution,
      // `prepared` is unchanged in shape: the reusable artifact for the
      // effective resolution, or null. `preparedByResolution` carries the
      // same block per named resolution; existing readers ignore the newcomer.
      prepared: toPreparedBlock(prepared),
      preparedByResolution,
      slides: resolved.slides.map(s => {
        const n = s.index + 1;
        const have = (preparedBySlide.get(n) || []).slice().sort((a, b) => a.frame - b.frame);
        const walkedTotal = have.length ? have[0].totalFrames : null;
        return {
          slideIndex: n,
          indexh: s.indexh,
          indexv: s.indexv,
          title: s.title,
          id: s.id,
          frames: s.frames,
          fragmentSteps: s.fragmentSteps,
          walkedTotalFrames: walkedTotal,
          countAgreesWithWalk: walkedTotal == null ? null : walkedTotal === s.frames,
          preparedFrames: have.length ? have.map(st => st.frame) : null,
          sourceLine: s.sourceLine,
          sourceLineIsHeading: s.sourceLineIsHeading,
          fragments: Array.from({ length: s.frames }, (_, i) => {
            const frame = i + 1;
            const st = have.find(h => h.frame === frame);
            return {
              frame,
              totalFrames: s.frames,
              ref: fragmentRef({ slideIndex: n, slideId: s.id, frame }),
              pngFile: st?.pngFile || null,
            };
          }),
        };
      }),
    };
    return { content: [{ type: 'text', text: JSON.stringify(overview, null, 2) }] };
  }

  // The deck reading flow, extracted so `view`'s deck case dispatches into
  // the same path rather than a second implementation. deck_read's behavior
  // is unchanged: same errors, same content; the ready path additionally
  // returns `uploads` (the captured PNG buffers, in state order) for callers
  // that render the result as a card.
  async function runDeckRead(project, args) {
    let resolved;
    try {
      resolved = await resolveDeckForRead(project, { deckFile: args?.deckFile });
    } catch (e) {
      return { content: [{ type: 'text', text: e.message }], isError: true };
    }
    const selection = resolveSelection(resolved.slides, { range: args?.range, title: args?.title, slideId: args?.slideId, fragments: args?.fragments });
    if (selection.error) {
      const extra = selection.candidates
        ? `\nCandidates:\n${selection.candidates.map(c => `- slide ${c.slideIndex}${c.title !== undefined ? ` ${JSON.stringify(c.title)}` : ''}${c.slideId !== undefined ? ` id "${c.slideId}"` : ''} (h${c.indexh}v${c.indexv})`).join('\n')}`
        : '';
      return { content: [{ type: 'text', text: `deck_read: ${selection.error}${extra}` }], isError: true };
    }
    const wantedSlides = selection.slides.map(s => s.index + 1);
    // Artifact identity: served bytes + bridge + walk + runner + capture
    // opts. Any unknown refuses: reuse must never serve states it cannot pin.
    // The capture opts come from the request's resolution (default full, which
    // is byte-identical to captures from before the parameter existed).
    let captureOpts;
    try {
      captureOpts = resolveCaptureOpts(args?.resolution);
    } catch (e) {
      return { content: [{ type: 'text', text: `deck_read: ${e.message}` }], isError: true };
    }
    const resolution = args?.resolution ?? 'full';
    const bridge = extractSlidesBridge(resolved.deckHtml);
    if (!bridge) {
      return { content: [{ type: 'text', text: `deck_read: served deck "${resolved.deckFile}" carries no recognizable slides bridge; refusing unpinned capture.` }], isError: true };
    }
    const walkVersion = readWalkVersion(PROJECT_ROOT);
    if (walkVersion == null) {
      return { content: [{ type: 'text', text: 'deck_read: walk source unreadable in this checkout; refusing unpinned capture.' }], isError: true };
    }
    const runnerSha = readRunnerSha(PROJECT_ROOT);
    if (runnerSha == null) {
      return { content: [{ type: 'text', text: 'deck_read: runner source unreadable in this checkout; refusing unpinned capture.' }], isError: true };
    }
    const identity = {
      project,
      deckFile: resolved.deckFile,
      sourceFile: resolved.sourceFile,
      sourceRevision: resolved.sourceRevision,
      buildId: resolved.buildId,
      deckBytes: sha256Hex(resolved.deckHtml),
      bridgeSha: sha256Hex(bridge),
      walkVersion,
      runnerSha,
      capture: captureOpts,
    };
    // Freshness boundary before either path: untracked decks error upfront
    // here, never preparing endlessly nor reusing blindly as current.
    const unsupported = unsupportedIdentity(identity);
    if (unsupported) {
      return { content: [{ type: 'text', text: `deck_read: cannot capture deck "${resolved.deckFile}" in project "${project}": ${unsupported}` }], isError: true };
    }
    const recordPath = pointerRecordPath(CONFIG_DIR, getActiveEnvName());
    // Ready path: one manifest covering every requested (slide, frame),
    // served pinned to the artifact walked — never merged with live
    // overview metadata. Any gap falls through to preparation.
    const reusable = findReusableCapture(loadPointerRecord(recordPath), identity);
    if (reusable) {
      try {
        const bySlide = new Map();
        for (const st of reusable.manifest.states) {
          if (!bySlide.has(st.slideIndex)) bySlide.set(st.slideIndex, []);
          bySlide.get(st.slideIndex).push(st);
        }
        const states = [];
        for (const slide of selection.slides) {
          const n = slide.index + 1;
          const have = (bySlide.get(n) || []).sort((a, b) => a.frame - b.frame);
          const total = have.length ? have[0].totalFrames : slide.frames;
          const want = selection.frames || Array.from({ length: total }, (_, i) => i + 1);
          const haveFrames = new Set(have.map(st => st.frame));
          if (!want.every(f => haveFrames.has(f))) throw new Error('incomplete');
          const wantSet = new Set(want);
          states.push(...have.filter(st => wantSet.has(st.frame)));
        }
        const t0 = Date.now();
        const bytesByKey = new Map();
        for (const st of states) {
          bytesByKey.set(`${st.slideIndex}:${st.frame}`, readDeckPngBytes(reusable, st));
        }
        const { content } = assembleDeckReadBlocks({
          states,
          manifest: { artifactId: reusable.artifactId, capturedAt: reusable.capturedAt },
          pngBytesFor: (st) => bytesByKey.get(`${st.slideIndex}:${st.frame}`),
        });
        process.stderr.write(`[mcp] deck_read ready: ${project} slides ${wantedSlides.join(',')} (${states.length} states) in ${Date.now() - t0}ms\n`);
        const uploads = states.map(st => ({
          name: `slide-${st.slideIndex}-frame-${st.frame}.png`,
          bytes: bytesByKey.get(`${st.slideIndex}:${st.frame}`),
          artifactId: reusable.artifactId,
        }));
        return { content, uploads };
      } catch (e) {
        process.stderr.write(`[mcp] deck_read reusable artifact unusable, preparing: ${e.message}\n`);
      }
    }
    // Miss path: restricted classes refuse (captures persist box-locally,
    // never to network storage); everything else prepares asynchronously.
    // The 30s Codex tool ceiling rules out a synchronous capture here, so
    // preparation always takes the mailbox.
    const refused = captureRefusal({ projectName: project, pageEntry: resolved.pageEntry });
    if (refused) return { content: [{ type: 'text', text: `deck_read: ${refused}` }], isError: true };
    const framesDesc = selection.frames ? `frames ${selection.frames.join(',')}` : 'all fragment states';
    const resDesc = resolution === 'full' ? 'full resolution' : `resolution ${resolution}`;
    const mailbox = startOperationMailbox('deck-capture', {
      label: `${project} slides ${wantedSlides.join(',')} (${framesDesc}, ${resDesc})`,
      project,
      slides: wantedSlides,
      frames: selection.frames,
      resolution,
    });
    if (!mailbox) {
      return { content: [{ type: 'text', text: 'deck_read: no active agent; mailbox preparation unavailable.' }], isError: true };
    }
    const startedAt = Date.now();
    const selectionSpec = wantedSlides.join(',');
    const fragmentsSpec = selection.frames ? selection.frames.join(',') : null;
    (async () => {
      let tmpDir = null;
      try {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-deck-capture-'));
        const runnerArgs = [
          path.join(PROJECT_ROOT, 'cli', 'lib', 'deck-capture.mjs'),
          '--server', TLDA_SERVER,
          '--project', project,
          '--deck-file', identity.deckFile,
          ...(identity.sourceFile ? ['--source-file', identity.sourceFile] : []),
          '--deck-sha', identity.deckBytes,
          '--bridge-sha', identity.bridgeSha,
          '--walk-version', String(identity.walkVersion),
          '--source-revision', identity.sourceRevision,
          '--build-id', identity.buildId,
          '--slides', selectionSpec,
          ...(fragmentsSpec ? ['--fragments', fragmentsSpec] : []),
          '--viewport-w', String(identity.capture.viewportW),
          '--viewport-h', String(identity.capture.viewportH),
          '--dsf', String(identity.capture.dsf),
          '--out', tmpDir,
        ];
        await new Promise((resolveRun, rejectRun) => {
          const child = spawn(process.execPath, runnerArgs, { timeout: 600000 });
          let stderr = '';
          child.stderr.on('data', (d) => { stderr += d.toString(); });
          child.on('error', (e) => rejectRun(new Error(`capture spawn failed: ${e.message}`)));
          child.on('close', (code) => {
            if (code === 0) resolveRun();
            else rejectRun(new Error(`capture exited ${code}${stderr ? `: ${stderr.trim().split('\n').pop()}` : ''}`));
          });
        });
        const result = JSON.parse(fs.readFileSync(path.join(tmpDir, 'result.json'), 'utf8'));
        if (!result?.ok) throw new Error(result?.error || 'capture reported failure');
        const artifactId = artifactIdFor(result.identity);
        const capturedAt = new Date().toISOString();
        // Box-local retention: move PNGs into the capped artifact dir.
        // Nothing is published to network storage.
        const pngDir = path.join(captureArtifactsRoot(CONFIG_DIR, getActiveEnvName()), artifactId);
        fs.mkdirSync(pngDir, { recursive: true });
        for (const st of result.states) {
          const pngFile = path.basename(st.png);
          fs.renameSync(path.join(tmpDir, st.png), path.join(pngDir, pngFile));
          st.pngFile = pngFile;
          st.pngBytes = fs.statSync(path.join(pngDir, pngFile)).size;
          st.capturedAt = capturedAt;
          delete st.png;
        }
        const record = loadPointerRecord(recordPath);
        record.captures = record.captures || {};
        // Same-key entries share one artifact identity (identity excludes
        // selection), so union prior states with the new capture: disjoint
        // ranges accumulate coverage instead of evicting each other. PNG
        // filenames are deterministic per state, so merged states keep bytes.
        const prior = record.captures[artifactId];
        const newBytes = result.states.reduce((n, st) => n + (st.pngBytes || 0), 0);
        let states = result.states;
        if (prior) {
          for (const st of prior.manifest?.states || []) st.capturedAt = st.capturedAt || prior.capturedAt;
          states = mergeCaptureStates(prior.manifest?.states, result.states);
        }
        const totalBytes = states.reduce((n, st) => n + (st.pngBytes || 0), 0);
        record.captures[artifactId] = {
          identity: result.identity,
          artifactId,
          manifest: { states, walkSummary: result.walkSummary, assetBytes: result.assetBytes },
          pngDir,
          capturedAt,
          savedAt: capturedAt,
          bytes: totalBytes,
        };
        savePointerRecord(recordPath, record);
        const coldSec = Math.round((Date.now() - startedAt) / 1000);
        const kb = Math.round(newBytes / 1024);
        // Ready announcement, not pixels: the completion says what is ready
        // and names the exact re-call; the images arrive via that deck_read
        // as direct blocks, which keeps range completeness independent of
        // thread hydration caps. No thumbnail substitute for full states.
        // Counts describe this preparation, not the merged artifact total.
        deliverOperationMailboxCompletion(mailbox, 'completed', {
          label: `${project} slides ${selectionSpec} (${framesDesc}, ${resDesc})`,
          doc: project,
          artifactId,
          states: result.states.length,
          bytes: newBytes,
          coldMs: Date.now() - startedAt,
          message: `Deck capture ready: ${project} slides ${selectionSpec} (${framesDesc}, ${resDesc}) — ${result.states.length} states, ${kb}KB PNG, cold ${coldSec}s.\n\nRepeat the same deck_read call (same resolution) to receive the images.`,
        });
      } catch (e) {
        deliverOperationMailboxCompletion(mailbox, 'failed', {
          label: `${project} slides ${selectionSpec} (${framesDesc}, ${resDesc})`,
          error: e.message || String(e),
        });
      } finally {
        if (tmpDir) {
          try {
            fs.rmSync(tmpDir, { recursive: true, force: true });
          } catch (cleanupError) {
            process.stderr.write(`[mcp] deck capture cleanup failed: ${cleanupError.message}\n`);
          }
        }
      }
    })();
    return operationMailboxStartedResult(mailbox, {
      extra: `project: ${project}\nselection: slides ${selectionSpec} (${framesDesc}, ${resDesc})\nRepeat this same deck_read call when the completion arrives.`,
    });
  }

  if (name === 'deck_read') {
    const project = args?.project;
    if (!project) return { content: [{ type: 'text', text: 'deck_read: `project` is required.' }], isError: true };
    const result = await runDeckRead(project, args);
    // The uploads array exists for view's card; deck_read's result is exactly
    // the shape it always was.
    delete result.uploads;
    return result;
  }

  // ---- view: one agent-focused view over a document's rendered content ----
  //
  // Deck case: dispatches into runDeckRead (same served bytes, selection,
  // capture identity and box-local artifacts), then uploads each captured
  // state's PNG and hangs its URL off that state's text block, so a chat card
  // drawn from the result shows text and pixels together. The agent-facing
  // content is unchanged.
  //
  // Chapter case (served HTML documents): the selected section's measured
  // blocks plus a screenshot of the section's full DOM extent, from one
  // box-local capture; first use prepares asynchronously (the deck path's
  // mailbox pattern, for the same reason) and a completion message names the
  // exact re-call.
  if (name === 'view') {
    const project = args?.project;
    if (!project) return { content: [{ type: 'text', text: 'view: `project` is required.' }], isError: true };
    const deckStyle = ['range', 'title', 'slideId', 'fragments', 'resolution'].some(k => args?.[k] !== undefined);
    const chapterStyle = args?.lines !== undefined || args?.heading !== undefined;
    if (deckStyle && args?.state !== undefined) {
      return { content: [{ type: 'text', text: 'view: state is supported only for chapter lines/heading selections; deck requests cannot use chapter controls.' }], isError: true };
    }
    if (deckStyle && chapterStyle) {
      return { content: [{ type: 'text', text: 'view: pass either deck selectors (range/title/slideId, optional fragments/resolution) or a chapter selection (lines/heading), not both.' }], isError: true };
    }
    if (!deckStyle && !chapterStyle) {
      return { content: [{ type: 'text', text: 'view: select what to view — decks: exactly one of range, title or slideId (optional fragments, resolution); chapters and other served HTML documents: exactly one of lines ("120" or "120-186") or heading (exact heading text).' }], isError: true };
    }
    let info;
    try {
      info = await serverFetch(`/api/projects/${project}?include=page-info`);
    } catch (e) {
      return { content: [{ type: 'text', text: `view: unknown project "${project}" (${e.message}).` }], isError: true };
    }
    const pageInfo = Array.isArray(info?.pageInfo) ? info.pageInfo : [];
    const isDeckEntry = p => p?.variant === 'slides' || (typeof p?.file === 'string' && p.file.endsWith('.html') && Array.isArray(p?.slides));
    const deckEntries = pageInfo.filter(isDeckEntry);
    const htmlEntries = pageInfo.filter(p => typeof p?.file === 'string' && p.file.endsWith('.html') && !isDeckEntry(p));

    if (deckStyle) {
      if (!deckEntries.length) {
        const hint = htmlEntries.length ? '; it has served HTML pages — select those with lines or heading' : '';
        return { content: [{ type: 'text', text: `view: project "${project}" has no slides deck page${hint}.` }], isError: true };
      }
      const deckResult = await runDeckRead(project, { ...args, deckFile: args?.file ?? args?.deckFile });
      if (deckResult.isError || !Array.isArray(deckResult.uploads) || !deckResult.uploads.length) return deckResult;
      // Card material: the capture record carries the uploaded URL per state
      // (uploadStore entries are timestamped, so one upload per capture is
      // reused across reads). An upload that fails fails the CALL -- a card
      // missing one state's image is not the contract.
      const deckRecordPath = pointerRecordPath(CONFIG_DIR, getActiveEnvName());
      const deckRecord = loadPointerRecord(deckRecordPath);
      const deckEntry = Object.values(deckRecord.captures || {}).find(c => c.artifactId === deckResult.uploads[0].artifactId);
      if (!deckEntry) {
        return { content: [{ type: 'text', text: `view: capture ${String(deckResult.uploads[0].artifactId).slice(0, 12)} has no record entry; retry the read.` }], isError: true };
      }
      const viewUploads = deckEntry.viewUploads && typeof deckEntry.viewUploads === 'object' ? { ...deckEntry.viewUploads } : {};
      const uploaded = [];
      let uploadsChanged = false;
      for (const up of deckResult.uploads) {
        let url = viewUploads[up.name];
        if (!url) {
          try {
            ({ url } = await uploadBufferToServer(up.bytes, up.name, getFleetServerUrl()));
          } catch (e) {
            return { content: [{ type: 'text', text: `view: could not upload the ${up.name.replace(/\.png$/, '')} capture (${e.message}); the card would show no image for that state, so the call reports failure rather than partial content.` }], isError: true };
          }
          viewUploads[up.name] = url;
          uploadsChanged = true;
        }
        uploaded.push({ url, label: up.name.replace(/\.png$/, '') });
      }
      if (uploadsChanged) {
        deckEntry.viewUploads = viewUploads;
        savePointerRecord(deckRecordPath, deckRecord);
      }
      const content = deckResult.content.map(block => ({ ...block }));
      let textIndex = 0;
      for (let i = 0; i < content.length && textIndex < uploaded.length; i++) {
        if (content[i]?.type !== 'text') continue;
        const up = uploaded[textIndex];
        content[i] = { ...content[i], text: `${content[i].text}\n\n![${up.label}](${up.url})` };
        textIndex++;
      }
      return { content };
    }

    // Chapter case.
    const normalized = normalizeViewSelection(args);
    if (normalized.error) return { content: [{ type: 'text', text: `view: ${normalized.error}` }], isError: true };
    const selection = normalized.selection;
    let page;
    if (args?.file !== undefined) {
      page = htmlEntries.find(p => p.file === args.file);
      if (!page) {
        const listing = htmlEntries.length ? htmlEntries.map(p => JSON.stringify(p.file)).join(', ') : 'none';
        return { content: [{ type: 'text', text: `view: project "${project}" has no served HTML page ${JSON.stringify(args.file)} (HTML pages: ${listing}).` }], isError: true };
      }
    } else if (htmlEntries.length === 1) {
      page = htmlEntries[0];
    } else if (htmlEntries.length === 0) {
      const what = deckEntries.length ? 'its deck page uses deck selectors (range/title/slideId)' : 'paged (SVG/PDF) documents are not viewable yet';
      return { content: [{ type: 'text', text: `view: project "${project}" has no served HTML page for a chapter selection — ${what}.` }], isError: true };
    } else {
      return { content: [{ type: 'text', text: `view: project "${project}" holds ${htmlEntries.length} HTML pages; pass file to select one: ${htmlEntries.map(p => JSON.stringify(p.file)).join(', ')}.` }], isError: true };
    }
    let pageHtml;
    try {
      pageHtml = await serverFetch(deckDocPath(project, page.file));
    } catch (e) {
      return { content: [{ type: 'text', text: `view: cannot fetch served page "${page.file}" (${e.message}).` }], isError: true };
    }
    const pageSha = sha256Hex(pageHtml);
    const bridge = extractMeasurementBridge(pageHtml);
    if (!bridge) {
      return { content: [{ type: 'text', text: `view: served page "${page.file}" carries no measurement bridge (published static pages serve raw build output); it cannot be viewed.` }], isError: true };
    }
    const bridgeSha = sha256Hex(bridge);
    let viewRunnerSha;
    try {
      viewRunnerSha = sha256Hex(fs.readFileSync(path.join(PROJECT_ROOT, 'cli', 'lib', 'document-view-capture.mjs'), 'utf8'));
    } catch {
      return { content: [{ type: 'text', text: 'view: capture driver source unreadable in this checkout; refusing unpinned capture.' }], isError: true };
    }
    const identity = chapterViewIdentity({
      project,
      pageFile: page.file,
      sourceFile: page?.source?.file || null,
      sourceRevision: info?.sourceRevision || 'unknown',
      buildId: page?.build?.buildId || 'unknown',
      pageSha,
      bridgeSha,
      runnerSha: viewRunnerSha,
      candidates: CHAPTER_CANDIDATES,
      selection,
      capture: { ...RESOLUTION_PRESETS.full },
    });
    const artifactId = chapterViewArtifactId(identity);
    const viewRecordPath = chapterViewRecordPath(CONFIG_DIR, getActiveEnvName());
    const viewArtifactsRoot = chapterViewArtifactsRoot(CONFIG_DIR, getActiveEnvName());
    const viewDir = path.join(viewArtifactsRoot, artifactId);
    const existing = Object.values(loadPointerRecord(viewRecordPath).captures || {})
      .find(entry => chapterViewIdMatches(entry.identity, identity));
    if (existing) {
      try {
        const stored = JSON.parse(fs.readFileSync(path.join(existing.pngDir, 'result.json'), 'utf8'));
        const mismatch = chapterCaptureMismatches(stored, identity);
        if (mismatch.length) throw new Error(`stored chapter capture identity mismatch: ${JSON.stringify(mismatch)}`);
        const selected = selectViewBlocks(stored.blocks, selection);
        if (selected.error) throw new Error(selected.error);
        const pngBytes = fs.readFileSync(path.join(existing.pngDir, stored.png));
        const text = assembleChapterViewText({
          project, pageFile: identity.pageFile, sourceFile: identity.sourceFile,
          sourceRevision: identity.sourceRevision, buildId: identity.buildId,
          artifactId, capturedAt: existing.capturedAt, selection, blocks: selected.blocks,
          controls: stored.controls, observedState: stored.observedState,
        });
        // The capture record carries the uploaded URL (the upload store is
        // timestamped, not content-addressed), so one upload serves every
        // read of this capture. A failed upload fails the call — a card
        // missing its image is not the contract.
        let url = existing.uploadUrl;
        if (!url) {
          try {
            ({ url } = await uploadBufferToServer(pngBytes, `${project}-view.png`, getFleetServerUrl()));
          } catch (e) {
            return { content: [{ type: 'text', text: `view: could not upload the capture (${e.message}); the card would show no image, so the call reports failure rather than partial content.` }], isError: true };
          }
          const recordWithUrl = loadPointerRecord(viewRecordPath);
          const entryWithUrl = Object.values(recordWithUrl.captures || {}).find(c => c.artifactId === artifactId);
          if (entryWithUrl) {
            entryWithUrl.uploadUrl = url;
            savePointerRecord(viewRecordPath, recordWithUrl);
          }
        }
        process.stderr.write(`[mcp] view ready: ${project} ${identity.pageFile} ${selection.describe} (${selected.blocks.length} blocks) from ${artifactId.slice(0, 12)}\n`);
        return { content: [
          { type: 'text', text: `${text}\n\n![${project} · ${identity.pageFile} · ${selection.describe}](${url})` },
          { type: 'image', data: pngBytes.toString('base64'), mimeType: 'image/png' },
        ] };
      } catch (e) {
        process.stderr.write(`[mcp] view reusable chapter capture unusable, preparing: ${e.message}\n`);
      }
    }
    const mailbox = startOperationMailbox('document-view', {
      label: `${project} ${identity.pageFile} (${selection.describe})`,
      project,
    });
    if (!mailbox) {
      return { content: [{ type: 'text', text: 'view: no active agent; mailbox preparation unavailable.' }], isError: true };
    }
    const selectionArgs = selection.heading !== undefined
      ? ['--heading', selection.heading]
      : ['--lines', `${selection.startLine}-${selection.endLine}`];
    (async () => {
      let tmpDir = null;
      try {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-document-view-'));
        const runnerArgs = [
          path.join(PROJECT_ROOT, 'cli', 'lib', 'document-view-capture.mjs'),
          '--server', TLDA_SERVER,
          '--project', project,
          '--page-file', identity.pageFile,
          ...(identity.sourceFile ? ['--source-file', identity.sourceFile] : []),
          '--page-sha', identity.pageSha,
          '--source-revision', identity.sourceRevision,
          '--build-id', identity.buildId,
          ...selectionArgs,
          ...(selection.state ? ['--state', JSON.stringify(selection.state)] : []),
          '--candidates', identity.candidates,
          '--out', tmpDir,
        ];
        await new Promise((resolveRun, rejectRun) => {
          const child = spawn(process.execPath, runnerArgs, { timeout: 600000 });
          let stderr = '';
          child.stderr.on('data', (d) => { stderr += d.toString(); });
          child.on('error', (e) => rejectRun(new Error(`capture spawn failed: ${e.message}`)));
          child.on('close', (code) => {
            if (code === 0) resolveRun();
            else rejectRun(new Error(`capture exited ${code}${stderr ? `: ${stderr.trim().split('\n').pop()}` : ''}`));
          });
        });
        const result = JSON.parse(fs.readFileSync(path.join(tmpDir, 'result.json'), 'utf8'));
        if (!result?.ok) throw new Error(result?.error || 'capture reported failure');
        const mismatch = chapterCaptureMismatches(result, identity);
        if (mismatch.length) throw new Error(`chapter MCP/driver identity mismatch before artifact publication: ${JSON.stringify(mismatch)}. Refresh this caller's tlda MCP connection through its normal harness reconnect, then retry the same view request.`);
        fs.mkdirSync(viewDir, { recursive: true });
        for (const f of [result.png || 'capture.png', 'result.json']) {
          fs.renameSync(path.join(tmpDir, f), path.join(viewDir, f));
        }
        const capturedAt = new Date().toISOString();
        const record = loadPointerRecord(viewRecordPath);
        record.captures = record.captures || {};
        record.captures[artifactId] = {
          identity,
          artifactId,
          pngDir: viewDir,
          capturedAt,
          savedAt: capturedAt,
          bytes: fs.statSync(path.join(viewDir, result.png || 'capture.png')).size,
        };
        savePointerRecord(viewRecordPath, record);
        const regionDesc = result.region ? `${result.region.w}×${result.region.h}px` : 'capture';
        deliverOperationMailboxCompletion(mailbox, 'completed', {
          label: `${project} ${identity.pageFile} (${selection.describe})`,
          doc: project,
          artifactId,
          message: `View capture ready: ${project} ${identity.pageFile} ${selection.describe} — ${result.blocks.length} blocks, ${regionDesc}.\n\nRepeat the same view call (same selection) to receive the content.`,
        });
      } catch (e) {
        deliverOperationMailboxCompletion(mailbox, 'failed', {
          label: `${project} ${identity.pageFile} (${selection.describe})`,
          error: e.message || String(e),
        });
      } finally {
        if (tmpDir) {
          try {
            fs.rmSync(tmpDir, { recursive: true, force: true });
          } catch (cleanupError) {
            process.stderr.write(`[mcp] view capture cleanup failed: ${cleanupError.message}\n`);
          }
        }
      }
    })();
    return operationMailboxStartedResult(mailbox, {
      extra: `project: ${project}\nfile: ${identity.pageFile}\nselection: ${selection.describe}\nRepeat this same view call when the completion arrives.`,
    });
  }

  // Dispatch to fleet tools
  const fleetContext = { threadId, toolUseId };
  if (name === 'chat_plan' && args?.deck) {
    try {
      const resolved = await resolveDeckForRead(args.deck);
      fleetContext.slideOrder = resolved.slides.map(slide => slide.id);
    } catch (e) {
      return {
        content: [{ type: 'text', text: `chat_plan cannot resolve the current deck order: ${e.message}` }],
        isError: true,
      };
    }
  }
  const fleetResult = await handleFleetTool(name, args, fleetContext);
  if (fleetResult !== null) return fleetResult;

  return {
    content: [{ type: 'text', text: `Unknown tool: ${name}` }],
    isError: true,
  };
});

// Run synctex lookup for a single TLDraw coordinate
function synctexLookupCoord(x, y) {
  try {
    const result = execSync(
      `node "${path.join(PROJECT_ROOT, 'synctex-lookup.mjs')}" ${x} ${y}`,
      { encoding: 'utf8', cwd: PROJECT_ROOT, stdio: ['pipe', 'pipe', 'pipe'] }
    );
    // Parse the JSON output at the end
    const jsonMatch = result.match(/JSON: ({.*})/);
    if (jsonMatch) {
      return JSON.parse(jsonMatch[1]);
    }
    return null;
  } catch (e) {
    return null;
  }
}

async function getAnnotationSummary() {
  if (!fs.existsSync(SNAPSHOT_PATH)) {
    return 'No snapshot file found.';
  }

  try {
    const snapshot = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf8'));
    const annotations = [];

    for (const [id, record] of Object.entries(snapshot.store || {})) {
      if (record.typeName === 'shape' && record.type !== 'image') {
        const ann = {
          type: record.type,
          x: Math.round(record.x),
          y: Math.round(record.y),
          color: record.props?.color,
        };

        // Look up TeX source location
        const lookup = synctexLookupCoord(record.x, record.y);
        if (lookup) {
          ann.source = {
            file: lookup.file,
            line: lookup.line,
            page: lookup.page,
          };
        }

        annotations.push(ann);
      }
    }

    if (annotations.length === 0) {
      return 'No annotations found.';
    }

    let summary = `Found ${annotations.length} annotation(s):\n`;
    annotations.forEach((a, i) => {
      const colorStr = a.color ? ` (${a.color})` : '';
      summary += `  ${i + 1}. ${a.type}${colorStr} at (${a.x}, ${a.y})`;
      if (a.source) {
        const relPath = path.relative(PROJECT_ROOT, a.source.file);
        summary += `\n     → ${relPath}:${a.source.line}`;
        summary += `\n     → texsync://file${a.source.file}:${a.source.line}`;
      }
      summary += '\n';
    });

    return summary;
  } catch (e) {
    return `Error reading snapshot: ${e.message}`;
  }
}

// Start MCP server
const transport = new StdioServerTransport();
await server.connect(transport);
console.error('Unified MCP server started (tlda + fleet)');

// Initialize fleet tools (channel WS, agent registration)
initFleet(server);

// ---- Process safety (from fleet MCP) ----

process.on('unhandledRejection', (reason) => {
  process.stderr.write(`[mcp] unhandled rejection (suppressed): ${reason?.message || reason}\n`);
});

process.on('uncaughtException', (err) => {
  const msg = `[${new Date().toISOString()}] mcp PID ${process.pid}: uncaught exception: ${err?.message || err}\n${err?.stack || ''}\n`;
  process.stderr.write(msg);
  try { fs.appendFileSync('/tmp/fleet-mcp-exit.log', msg); } catch {}
});

process.stdin.on('end', () => {
  const msg = `[${new Date().toISOString()}] mcp PID ${process.pid}: stdin end — parent closed pipe, exiting\n`;
  process.stderr.write(msg);
  try { fs.appendFileSync('/tmp/fleet-mcp-exit.log', msg); } catch {}
  process.exit(0);
});
process.stdin.on('close', () => {
  const msg = `[${new Date().toISOString()}] mcp PID ${process.pid}: stdin close — exiting\n`;
  process.stderr.write(msg);
  try { fs.appendFileSync('/tmp/fleet-mcp-exit.log', msg); } catch {}
  process.exit(0);
});

const _parentPid = process.ppid;
setInterval(() => {
  try {
    process.kill(_parentPid, 0);
  } catch {
    const msg = `[${new Date().toISOString()}] mcp PID ${process.pid}: parent ${_parentPid} dead, exiting as orphan\n`;
    process.stderr.write(msg);
    try { fs.appendFileSync('/tmp/fleet-mcp-exit.log', msg); } catch {}
    process.exit(0);
  }
}, 30000);

for (const sig of ['SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    const msg = `[${new Date().toISOString()}] mcp PID ${process.pid}: received ${sig}, exiting\n`;
    process.stderr.write(msg);
    try { fs.appendFileSync('/tmp/fleet-mcp-exit.log', msg); } catch {}
    process.exit(0);
  });
}

process.on('SIGINT', () => {
  process.stderr.write(`[${new Date().toISOString()}] mcp PID ${process.pid}: received SIGINT, ignoring\n`);
});

process.on('exit', (code) => {
  const msg = `[${new Date().toISOString()}] mcp PID ${process.pid}: process.exit(${code}) — catch-all\n`;
  try { fs.appendFileSync('/tmp/fleet-mcp-exit.log', msg); } catch {}
});
process.on('beforeExit', (code) => {
  const msg = `[${new Date().toISOString()}] mcp PID ${process.pid}: beforeExit(${code}) — event loop drained\n`;
  process.stderr.write(msg);
  try { fs.appendFileSync('/tmp/fleet-mcp-exit.log', msg); } catch {}
});
