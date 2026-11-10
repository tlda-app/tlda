// Shared document readers. Local and hosted MCPs use the same selection,
// capture drivers and artifact identity; transports own admission and delivery.
import { captureFailureMessage } from './capture-failure.mjs';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import lockfile from 'proper-lockfile';
import { parseRevealSlides } from '../../server/lib/slides-parser.mjs';
import { readerCompanionPage, READER_COMPANION_FILE } from '../../server/lib/reader-companion.mjs';
import { checkDeckSource, checkDeckStates, formatDeckDeliveryCheck, readDeckRuleSources } from './deck-delivery-check.mjs';
import {
  artifactIdFor,
  assembleDeckReadBlocks,
  captureArtifactsRoot,
  captureRefusal,
  DECK_IMAGE_MAX_BYTES,
  deckDocPath,
  extractSlidesBridge,
  findReusableCapture,
  loadPointerRecord,
  mergeCaptureStates,
  pointerRecordPath,
  readRunnerSha,
  readWalkVersion,
  renderedFrameText,
  resolveCaptureOpts,
  RESOLUTION_PRESETS,
  resolveSelection,
  savePointerRecord,
  sha256Hex,
  unsupportedIdentity,
} from './deck-capture.mjs';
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
} from './document-view.mjs';


// A capture runs for up to its runner's 600 s, so a capture of the same deck
// waits that long, plus a margin, before giving up.
export const DECK_CAPTURE_LOCK_WAIT_MS = 660_000;

const fencedLockError = error => error?.code === 'EPERM' || error?.code === 'EACCES' || error?.code === 'ENOENT';

const inProcessDeckCaptureChains = new Map();

/**
 * One capture at a time per deck build (`key`), across every agent on this
 * box. Captures of different decks run side by side; a second capture of the
 * same build waits for the first and then finds its result reusable. The
 * holder is written beside the lock, so a capture that gives up says who held
 * it, for which deck, and since when.
 */
export async function withDeckCaptureLock(lockDir, fn, { key = 'all', owner = null, waitMs = DECK_CAPTURE_LOCK_WAIT_MS } = {}) {
  const prev = inProcessDeckCaptureChains.get(key) || Promise.resolve();
  let releaseInProcess;
  const mine = new Promise((resolve) => { releaseInProcess = resolve; });
  const tail = prev.then(() => mine);
  inProcessDeckCaptureChains.set(key, tail);
  await prev;
  let releaseFileLock = null;
  const ownerPath = lockDir ? path.join(lockDir, `.capture-${key}.owner.json`) : null;
  try {
    if (lockDir) {
      const waitStarted = Date.now();
      try {
        fs.mkdirSync(lockDir, { recursive: true });
        // proper-lockfile tracks a lock by the path it is given, so each deck
        // build needs its own path or two keys release each other's locks.
        releaseFileLock = await lockfile.lock(path.join(lockDir, `.capture-${key}`), {
          lockfilePath: path.join(lockDir, `.capture-${key}.lock`),
          stale: 180_000,
          realpath: false,
          retries: { retries: 10_000, minTimeout: 1000, maxTimeout: 5000, factor: 1.2, maxRetryTime: waitMs },
        });
      } catch (lockErr) {
        if (lockErr?.code === 'ELOCKED') {
          let holder = null;
          try { holder = JSON.parse(fs.readFileSync(ownerPath, 'utf8')); } catch { /* holder file absent: say so below */ }
          const waited = Math.round((Date.now() - waitStarted) / 1000);
          const held = holder
            ? `It is held by ${holder.agent || 'an unnamed agent'} (pid ${holder.pid}) capturing ${holder.project} slides ${holder.slides}, since ${holder.startedAt} (${Math.round((Date.now() - Date.parse(holder.startedAt)) / 1000)} s ago).`
            : 'The holder did not record itself.';
          const err = new Error(`The deck capture lock for this deck build was still held after waiting ${waited} s. ${held}`);
          err.code = 'ELOCKED';
          throw err;
        }
        // Seatbelt-fenced sessions without lockDir write access still serialize in-process
        if (!fencedLockError(lockErr)) throw lockErr;
      }
      if (releaseFileLock && owner) {
        try { fs.writeFileSync(ownerPath, JSON.stringify({ ...owner, pid: process.pid, startedAt: new Date().toISOString() })); } catch { /* the holder record is a courtesy for waiters; the lock itself is held */ }
      }
    }
    return await fn();
  } finally {
    if (releaseFileLock) {
      try { fs.rmSync(ownerPath, { force: true }); } catch { /* a stale holder file is overwritten by the next holder */ }
      await releaseFileLock();
    }
    releaseInProcess();
    if (inProcessDeckCaptureChains.get(key) === tail) inProcessDeckCaptureChains.delete(key);
  }
}

/**
 * The capture index is one file every agent's reader rewrites. Captures of
 * different decks now finish concurrently, so each read-modify-write of it
 * holds this short lock.
 */
export async function withCaptureRecordLock(recordPath, fn) {
  let release = null;
  try {
    fs.mkdirSync(path.dirname(recordPath), { recursive: true });
    release = await lockfile.lock(recordPath, {
      lockfilePath: `${recordPath}.lock`,
      stale: 30_000,
      realpath: false,
      retries: { retries: 200, minTimeout: 50, maxTimeout: 500, factor: 1.3 },
    });
  } catch (lockErr) {
    if (!fencedLockError(lockErr)) throw lockErr;
  }
  try {
    return await fn();
  } finally {
    if (release) await release();
  }
}

export function createDocumentReader({ serverFetch, serverUrl: TLDA_SERVER,
  configDir: CONFIG_DIR, environment, projectRoot: PROJECT_ROOT,
  startOperationMailbox, operationMailboxStartedResult, deliverOperationMailboxCompletion,
  pinRenderedRevision = false, correlateMetadataRequests = false }) {
  const getActiveEnvName = () => typeof environment === 'function' ? environment() : environment;
async function resolveDeckForRead(projectName, { deckFile, info: suppliedInfo, pinRevision = pinRenderedRevision } = {}) {
  let info = suppliedInfo;
  try {
    if (!info) info = await serverFetch(`/api/projects/${projectName}?include=page-info`);
  } catch (e) {
    throw new Error(`deck: unknown project "${projectName}" (${e.message}).`);
  }
  const pageInfo = Array.isArray(info?.pageInfo) ? info.pageInfo : [];
  const eligible = pageInfo.filter(p => p?.variant === 'slides' || (typeof p?.file === 'string' && p.file.endsWith('.html') && Array.isArray(p?.slides)));
  if (eligible.length === 0) {
    throw new Error(`deck: project "${projectName}" has no slides deck page (format: ${info?.format || 'unknown'}).`);
  }
  const describeEligible = pages => pages.map(page => {
    const sourceFile = typeof page?.source?.file === 'string' ? page.source.file : null;
    return `${JSON.stringify(page?.file)} (source: ${JSON.stringify(sourceFile)})`;
  }).join(', ');
  let entry;
  if (deckFile !== undefined) {
    const cleanDeckFile = typeof deckFile === 'string' ? deckFile.replace(/^\.\//, '') : deckFile;
    entry = eligible.find(p => p?.file === cleanDeckFile || p?.file === deckFile);
    if (!entry) {
      const declaredRoots = [...new Set((Array.isArray(info?.documentRoots) ? info.documentRoots : [])
        .map(root => typeof root === 'string' ? root : root?.path)
        .filter(root => typeof root === 'string' && root))];
      let matchingRoots = [];
      if (declaredRoots.includes(cleanDeckFile)) {
        matchingRoots = [cleanDeckFile];
      } else if (typeof cleanDeckFile === 'string' && !cleanDeckFile.includes('/') && !cleanDeckFile.includes('\\')) {
        matchingRoots = declaredRoots.filter(root => path.posix.basename(root) === cleanDeckFile);
      }

      if (matchingRoots.length > 1) {
        const matchingPages = eligible.filter(page => matchingRoots.includes(page?.source?.file));
        throw new Error(`deck: source basename ${JSON.stringify(deckFile)} is ambiguous in project "${projectName}" (matching document roots: ${matchingRoots.map(root => JSON.stringify(root)).join(', ')}; eligible pages and sources: ${describeEligible(matchingPages) || 'none'}).`);
      }
      if (matchingRoots.length === 1) {
        const matchingPages = eligible.filter(page => page?.source?.file === matchingRoots[0]);
        if (matchingPages.length > 1) {
          throw new Error(`deck: source root ${JSON.stringify(matchingRoots[0])} matches multiple eligible deck pages (eligible pages and sources: ${describeEligible(matchingPages)}).`);
        }
        entry = matchingPages[0];
      }
      if (!entry && typeof cleanDeckFile === 'string') {
        const directSourceMatches = eligible.filter(p => p?.source?.file === cleanDeckFile);
        if (directSourceMatches.length === 1) {
          entry = directSourceMatches[0];
        } else if (!cleanDeckFile.includes('/') && !cleanDeckFile.includes('\\')) {
          const baseSourceMatches = eligible.filter(p => typeof p?.source?.file === 'string' && path.posix.basename(p.source.file) === cleanDeckFile);
          if (baseSourceMatches.length === 1) entry = baseSourceMatches[0];
        }
        if (!entry && /\.(?:qmd|md|markdown|rmd|tex)$/i.test(cleanDeckFile)) {
          const htmlCandidate = cleanDeckFile.replace(/\.(?:qmd|md|markdown|rmd|tex)$/i, '.html');
          const htmlMatches = eligible.filter(p => p?.file === htmlCandidate || (!htmlCandidate.includes('/') && typeof p?.file === 'string' && path.posix.basename(p.file) === htmlCandidate));
          if (htmlMatches.length === 1) entry = htmlMatches[0];
        }
      }
      if (!entry) {
        throw new Error(`deck: project "${projectName}" has no eligible deck file ${JSON.stringify(deckFile)} (eligible pages and source roots: ${describeEligible(eligible)}).`);
      }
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
    sourceRevision: (pinRevision ? entry?.build?.sourceRevision : info?.sourceRevision) || 'unknown',
    buildId: entry?.build?.buildId || 'unknown',
    pageEntry: entry,
    deckHtml,
    slides,
  };
}

function readDeckPngBytes(entry, state) {
  const file = entry?.pngDir ? path.join(entry.pngDir, state.pngFile) : null;
  if (!file || !fs.existsSync(file)) throw new Error('captured PNG bytes missing from local store');
  const buf = fs.readFileSync(file);
  if (!buf.length) throw new Error('captured PNG file is empty');
  return buf;
}

function viewUploadCache(recordPath, artifactId) {
  return {
    read: () => loadPointerRecord(recordPath).captures?.[artifactId]?.viewUploads || {},
    write: urls => {
      const record = loadPointerRecord(recordPath);
      const entry = record.captures?.[artifactId];
      if (!entry) return; // Eviction does not invalidate already uploaded results.
      entry.viewUploads = { ...entry.viewUploads, ...urls };
      savePointerRecord(recordPath, record);
    },
  };
}

  async function readSource(args, { withIdentity = false } = {}) {
    // History versions belong to the server's snapshot repository; explicit
    // source revisions belong to the owning checkout. Neither reads local files.
    const doc = args?.project;
    if (!doc) return { content: [{ type: 'text', text: 'ref: `project` is required.' }], isError: true };
    if (args.version !== undefined && args.sourceRevision !== undefined) {
      return { content: [{ type: 'text', text: 'ref: choose version (project history) or sourceRevision (checkout source), not both.' }], isError: true };
    }
    if (args.sourceRevision !== undefined && (typeof args.sourceRevision !== 'string' || !/^[0-9a-f]{7,40}$/i.test(args.sourceRevision))) {
      return { content: [{ type: 'text', text: 'ref: sourceRevision must be a source Git commit hash (7–40 hexadecimal characters).' }], isError: true };
    }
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

    let sourceRevision = null;
    let historyVersion = null;
    const fetchSource = async (sourceFile) => {
      if (args.version) {
        const result = await serverFetch(`/api/projects/${encodeURIComponent(doc)}/history/shadow/source?version=${encodeURIComponent(args.version)}&file=${encodeURIComponent(sourceFile)}`);
        historyVersion = result.version;
        return result.content;
      }
      const url = `/api/projects/${encodeURIComponent(doc)}/source/${encodeURIComponent(sourceFile)}`
        + (args.sourceRevision ? `?revision=${encodeURIComponent(args.sourceRevision)}` : '');
      if (!withIdentity && !args.sourceRevision) return serverFetch(url);
      const response = await serverFetch(url, { raw: true });
      if (!response.ok) throw new Error(`HTTP ${response.status} reading ${sourceFile}`);
      sourceRevision = response.headers.get('X-TLDA-Source-Revision');
      if (!sourceRevision) throw new Error('source response has no revision identity');
      return response.text();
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
      return { content: [{ type: 'text', text: JSON.stringify({ project: doc, version: args.version || null, ...(args.sourceRevision && { sourceRevision }), ...resolvedRef }, null, 2) }] };
    }

    // Read current source or a past source directly from the store server.
    let data, versionNote = '';
    try {
      data = await fetchSource(relFile);
      if (args.version) versionNote = ` @${args.version}`;
    } catch (e) {
      return { content: [{ type: 'text', text: `read_project: couldn't read ${relFile}${args.version ? ` @${args.version}` : ''}${args.sourceRevision ? ` revision ${args.sourceRevision}` : ''}: ${e.message}` }], isError: true };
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
    if (withIdentity && off >= total) return { isError: true, content: [{ type: 'text', text: `Requested line ${off + 1} is beyond the source's ${total} lines.` }] };
    let end = args.endLine > 0 ? Math.min(args.endLine, total) : Math.min(off + count, total);
    let body = allLines.slice(off, end).join('\n');
    let capNote = '';
    const MAX = 60000;
    if (body.length > MAX && withIdentity) {
      const selected = [];
      let used = 0;
      for (let index = off; index < end; index++) {
        const size = allLines[index].length + (selected.length ? 1 : 0);
        if (used + size > MAX) break;
        selected.push(allLines[index]); used += size;
      }
      if (!selected.length) return { isError: true, content: [{ type: 'text', text: `Source line ${off + 1} exceeds the ${MAX}-character response budget.` }] };
      end = off + selected.length;
      body = selected.join('\n');
    } else if (body.length > MAX) { body = body.slice(0, MAX); capNote = `\n→ output capped at ${MAX} chars — narrow the range with endLine.`; }
    const pageNote = end < total ? `\n→ ${total - end} more lines — call again with startLine=${end + 1}.` : '';
    const header = `${doc}/${relFile}${versionNote}${refNote} — lines ${off + 1}–${end} of ${total}:`;
    return { content: [{ type: 'text', text: `${header}${sourceRevision ? ` revision ${sourceRevision}` : ''}\n${body}${capNote}${pageNote}` }],
      ...(withIdentity && { structuredContent: { project: doc, file: relFile, ...(args.version ? { version: historyVersion } : { sourceRevision }), startLine: off + 1, endLine: end, totalLines: total, hasMore: end < total || Boolean(capNote), content: body } }) };
  }

  /** Captures running now, by resolved deck and exact selection: a repeat call attaches, it does not restart. */
  const deckCapturesInFlight = new Map();

  async function runDeckRead(project, args, { forView = false, info } = {}) {
    if (args?.check !== undefined && typeof args.check !== 'boolean') {
      return { content: [{ type: 'text', text: 'view: check must be a boolean.' }], isError: true };
    }
    const deliveryCheck = args?.check === true;
    let resolved;
    try {
      resolved = await resolveDeckForRead(project, { deckFile: args?.deckFile, info, pinRevision: deliveryCheck || pinRenderedRevision });
    } catch (e) {
      return { content: [{ type: 'text', text: e.message }], isError: true };
    }
    const hasSlideSelector = args?.range !== undefined || args?.title !== undefined || args?.slideId !== undefined;
    const selectionArgs = deliveryCheck && !hasSlideSelector
      ? { range: `1-${resolved.slides.length}`, fragments: args?.fragments }
      : { range: args?.range, title: args?.title, slideId: args?.slideId, fragments: args?.fragments };
    const selection = resolveSelection(resolved.slides, selectionArgs);
    if (selection.error) {
      const extra = selection.candidates
        ? `\nCandidates:\n${selection.candidates.map(c => `- slide ${c.slideIndex}${c.title !== undefined ? ` ${JSON.stringify(c.title)}` : ''}${c.slideId !== undefined ? ` id "${c.slideId}"` : ''} (h${c.indexh}v${c.indexv})`).join('\n')}`
        : '';
      return { content: [{ type: 'text', text: `view: ${selection.error}${extra}` }], isError: true };
    }
    const wantedSlides = selection.slides.map(s => s.index + 1);
    const fullDeck = selection.slides.length === resolved.slides.length
      && selection.slides.every((slide, index) => slide.index === index)
      && selection.frames === null;
    // Artifact identity: served bytes + bridge + walk + runner + capture
    // opts. Any unknown refuses: reuse must never serve states it cannot pin.
    // The capture opts come from the request's resolution (default full, which
    // is byte-identical to captures from before the parameter existed).
    let captureOpts;
    try {
      captureOpts = resolveCaptureOpts(args?.resolution);
    } catch (e) {
      return { content: [{ type: 'text', text: `view: ${e.message}` }], isError: true };
    }
    const resolution = args?.resolution ?? 'full';
    const framesDesc = selection.frames ? `frames ${selection.frames.join(',')}` : 'all fragment states';
    const resDesc = resolution === 'full' ? 'full resolution' : `resolution ${resolution}`;
    const bridge = extractSlidesBridge(resolved.deckHtml);
    if (!bridge) {
      return { content: [{ type: 'text', text: `view: served deck "${resolved.deckFile}" carries no recognizable slides bridge; refusing unpinned capture.` }], isError: true };
    }
    const walkVersion = readWalkVersion(PROJECT_ROOT);
    if (walkVersion == null) {
      return { content: [{ type: 'text', text: 'view: walk source unreadable in this checkout; refusing unpinned capture.' }], isError: true };
    }
    const runnerSha = readRunnerSha(PROJECT_ROOT);
    if (runnerSha == null) {
      return { content: [{ type: 'text', text: 'view: runner source unreadable in this checkout; refusing unpinned capture.' }], isError: true };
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
      return { content: [{ type: 'text', text: `view: cannot capture deck "${resolved.deckFile}" in project "${project}": ${unsupported}` }], isError: true };
    }
    const inFlightKey = forView ? null : JSON.stringify([project, resolved.deckFile, identity.deckBytes, wantedSlides, selection.frames || null, resolution]);
    const recordPath = pointerRecordPath(CONFIG_DIR, getActiveEnvName());
    // Ready path: one manifest covering every requested (slide, frame),
    // served pinned to the artifact walked — never merged with live
    // overview metadata. Any gap falls through to preparation.
    const reusable = findReusableCapture(loadPointerRecord(recordPath), identity);
    let reusableCaptureMiss = false;
    let reusableMissReason = '';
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
          if (deliveryCheck && total !== slide.frames) {
            reusableCaptureMiss = true;
            reusableMissReason = `slide ${n} capture advertises ${total} frames, but the rendered deck has ${slide.frames}`;
            throw new Error(reusableMissReason);
          }
          const want = selection.frames || Array.from({ length: total }, (_, i) => i + 1);
          const haveFrames = new Set(have.map(st => st.frame));
          if (!want.every(f => haveFrames.has(f))) {
            reusableCaptureMiss = true;
            reusableMissReason = `slide ${n} is missing one or more requested reader frames`;
            throw new Error(reusableMissReason);
          }
          const wantSet = new Set(want);
          states.push(...have.filter(st => wantSet.has(st.frame)));
        }
        if (deliveryCheck) {
          const pngStates = states.map(st => {
            const file = reusable?.pngDir ? path.join(reusable.pngDir, st.pngFile) : null;
            let bytes = 0;
            try { bytes = file ? fs.statSync(file).size : 0 } catch { /* reported as missing proof below */ }
            return { ...st, pngBytes: bytes };
          });
          const source = await readDeckRuleSources({
            serverFetch, project, sourceRevision: identity.sourceRevision, sourceFile: identity.sourceFile,
          }).catch(error => ({
            issues: [{ kind: 'missing-proof', rule: 'source-revision', where: identity.sourceFile || 'deck source', message: error.message }],
            sourceContents: [], configLayers: [], rChunks: [], classScssPresent: false,
          }));
          const sourceIssues = [...source.issues, ...checkDeckSource({
            sourceFile: identity.sourceFile,
            sourceContents: source.sourceContents,
            configLayers: source.configLayers,
            rChunks: source.rChunks,
            classScssPresent: source.classScssPresent,
          })];
          const renderedSlides = selection.slides.map(slide => ({ index: slide.index, frames: slide.frames }));
          const rendered = checkDeckStates({ slides: renderedSlides, states: pngStates });
          for (const state of pngStates) {
            if (state.pngBytes <= 0 || state.pngBytes > DECK_IMAGE_MAX_BYTES) {
              rendered.issues.push({ kind: 'missing-proof', rule: 'capture-image', where: `slide ${state.slideIndex} frame ${state.frame}`, message: state.pngBytes <= 0
                ? 'The exact reader capture image is missing from the artifact store.'
                : `The exact reader capture image is ${state.pngBytes} bytes, over the reader's ${DECK_IMAGE_MAX_BYTES}-byte image limit.` });
            }
          }
          const issues = [...sourceIssues.map(issue => ({ ...issue, origin: 'source' })), ...rendered.issues.map(issue => ({ ...issue, origin: 'rendered' }))];
          const checkSelection = { slides: selection.slides, stateCount: states.length, fullDeck };
          const checkIdentity = { ...identity, artifactId: reusable.artifactId };
          const text = formatDeckDeliveryCheck({ identity: checkIdentity, issues, observations: rendered.observations, selection: checkSelection, totalSlides: resolved.slides.length });
          process.stderr.write(`[mcp] deck_read check ${issues.length ? 'failed' : 'passed'}: ${project} slides ${wantedSlides.join(',')} (${states.length} states)\n`);
          return {
            content: [{ type: 'text', text }],
            isError: issues.length > 0,
            structuredContent: {
              status: issues.length ? 'FAIL' : fullDeck ? 'PASS' : 'PARTIAL',
              identity: checkIdentity,
              selection: { slides: wantedSlides, stateCount: states.length, fullDeck, totalSlides: resolved.slides.length },
              issues,
              observations: rendered.observations,
            },
            provenance: { artifactId: reusable.artifactId, identity: reusable.identity, selection, capturedAt: reusable.capturedAt },
          };
        }

        const t0 = Date.now();
        const bytesByKey = new Map();
        for (const st of states) {
          bytesByKey.set(`${st.slideIndex}:${st.frame}`, readDeckPngBytes(reusable, st));
        }
        const { content } = assembleDeckReadBlocks({
          states,
          manifest: { artifactId: reusable.artifactId, capturedAt: reusable.capturedAt, identity: reusable.identity },
          pngBytesFor: (st) => bytesByKey.get(`${st.slideIndex}:${st.frame}`),
        });
        process.stderr.write(`[mcp] deck_read ready: ${project} slides ${wantedSlides.join(',')} (${states.length} states) in ${Date.now() - t0}ms\n`);
        return { content, uploadCache: viewUploadCache(recordPath, reusable.artifactId),
          provenance: { artifactId: reusable.artifactId, identity: reusable.identity, selection, capturedAt: reusable.capturedAt } };
      } catch (e) {
        if (deliveryCheck && !reusableCaptureMiss) {
          return { content: [{ type: 'text', text: `view check could not inspect its reusable artifact: ${e.message || String(e)}` }], isError: true };
        }
        process.stderr.write(deliveryCheck
          ? `[mcp] deck_read check reusable artifact incomplete: ${e.message}\n`
          : `[mcp] deck_read reusable artifact unusable, preparing: ${e.message}\n`);
      }
    }
    if (deliveryCheck) {
      const inFlight = inFlightKey ? deckCapturesInFlight.get(inFlightKey) : null;
      if (inFlight && JSON.stringify(inFlight.identity) === JSON.stringify(identity)) {
        return operationMailboxStartedResult(inFlight.mailbox, {
          extra: `project: ${project}\nselection: slides ${wantedSlides.join(',')} (${framesDesc}, ${resDesc})\nThis call attached to the existing reader capture; no new capture was started. After its completion message, repeat this same call with check:true to receive the delivery-check verdict.`,
        });
      }
      const issue = {
        kind: 'missing-proof',
        rule: 'capture-coverage',
        where: `${project}/${resolved.deckFile}`,
        message: reusable
          ? `The existing reader capture is incomplete (${reusableMissReason}); check:true will not start a new capture. Prepare this exact build through the ordinary reader, wait for completion, then repeat view with check:true.`
          : inFlight
            ? 'A reader capture with the same deck bytes is running, but its source/build identity does not match this check; check:true will not attach to it or start another capture. Prepare the exact current build through the ordinary reader, wait for completion, then repeat view with check:true.'
            : 'No reusable reader capture matches this exact deck build and requested frames; check:true will not start a capture. Prepare this exact build through the ordinary reader, wait for completion, then repeat view with check:true.',
      };
      const checkIdentity = { ...identity, artifactId: null };
      const checkSelection = { slides: selection.slides, stateCount: 0, fullDeck };
      const text = formatDeckDeliveryCheck({ identity: checkIdentity, issues: [issue], observations: {}, selection: checkSelection, totalSlides: resolved.slides.length });
      return {
        content: [{ type: 'text', text }],
        isError: true,
        structuredContent: {
          status: 'MISSING_PROOF',
          identity: checkIdentity,
          selection: { slides: wantedSlides, stateCount: 0, fullDeck, totalSlides: resolved.slides.length },
          issues: [issue],
          observations: {},
        },
      };
    }
    // Miss path: restricted classes refuse (captures persist box-locally,
    // never to network storage); everything else prepares asynchronously.
    // The 30s Codex tool ceiling rules out a synchronous capture here, so
    // preparation always takes the mailbox.
    const refused = captureRefusal({ projectName: project, pageEntry: resolved.pageEntry });
    if (refused) return { content: [{ type: 'text', text: `view: ${refused}` }], isError: true };
    // A repeat of the same call while its capture is still running ATTACHES to
    // that capture: same mailbox, same receipt, nothing restarted. Measured
    // 2026-10-21 (qa-deck-recovery, two models independently): the receipt
    // said "repeat this call when the completion arrives", both repeated at
    // once, each repeat started a new capture under a new mailbox id and
    // silently discarded the running one, and both concluded the tool was
    // broken. The failure looked like success. Keyed on the resolved deck and
    // the exact selection, which is what the capture is keyed on.
    const inFlight = inFlightKey ? deckCapturesInFlight.get(inFlightKey) : null;
    if (inFlight) {
      return operationMailboxStartedResult(inFlight.mailbox, {
        extra: `project: ${project}\nselection: slides ${wantedSlides.join(',')} (${framesDesc}, ${resDesc})\nThis capture is already running (started ${Math.round((Date.now() - inFlight.startedAt) / 1000)} s ago) and this call attached to it; nothing was restarted. Do not call again until its completion message arrives in chat; that message says when to repeat this call${deliveryCheck ? ' to receive the delivery-check verdict' : ' to read the images'}.`,
      });
    }
    const mailbox = forView ? null : startOperationMailbox('deck-capture', {
      label: `${project} slides ${wantedSlides.join(',')} (${framesDesc}, ${resDesc})`,
      project,
      slides: wantedSlides,
      frames: selection.frames,
      resolution,
    });
    if (!forView && !mailbox) {
      return { content: [{ type: 'text', text: 'view: no active agent; mailbox preparation unavailable.' }], isError: true };
    }
    const startedAt = Date.now();
    if (inFlightKey) deckCapturesInFlight.set(inFlightKey, { mailbox, startedAt, identity });
    const selectionSpec = wantedSlides.join(',');
    const fragmentsSpec = selection.frames ? selection.frames.join(',') : null;
    const preparation = (async () => {
      let tmpDir = null;
      try {
        const artifactsRoot = captureArtifactsRoot(CONFIG_DIR, getActiveEnvName());
        return await withDeckCaptureLock(artifactsRoot, async () => {
          const lockedReusable = findReusableCapture(loadPointerRecord(recordPath), identity);
          if (lockedReusable) {
            try {
              const bySlide = new Map();
              for (const st of lockedReusable.manifest.states) {
                if (!bySlide.has(st.slideIndex)) bySlide.set(st.slideIndex, []);
                bySlide.get(st.slideIndex).push(st);
              }
              const cachedStates = [];
              let allPresent = true;
              for (const slide of selection.slides) {
                const n = slide.index + 1;
                const have = (bySlide.get(n) || []).sort((a, b) => a.frame - b.frame);
                const total = have.length ? have[0].totalFrames : slide.frames;
                const want = selection.frames || Array.from({ length: total }, (_, i) => i + 1);
                const haveFrames = new Set(have.map(st => st.frame));
                if (!want.every(f => haveFrames.has(f))) {
                  allPresent = false;
                  break;
                }
                const wantSet = new Set(want);
                cachedStates.push(...have.filter(st => wantSet.has(st.frame)));
              }
              if (allPresent && cachedStates.length > 0) {
                const bytesByKey = new Map();
                for (const st of cachedStates) {
                  bytesByKey.set(`${st.slideIndex}:${st.frame}`, readDeckPngBytes(lockedReusable, st));
                }
                if (forView) {
                  return {
                    ...assembleDeckReadBlocks({
                      states: cachedStates,
                      manifest: { artifactId: lockedReusable.artifactId, capturedAt: lockedReusable.capturedAt, identity: lockedReusable.identity },
                      pngBytesFor: (st) => bytesByKey.get(`${st.slideIndex}:${st.frame}`),
                    }),
                    uploadCache: viewUploadCache(recordPath, lockedReusable.artifactId),
                    provenance: { artifactId: lockedReusable.artifactId, identity: lockedReusable.identity, selection, capturedAt: lockedReusable.capturedAt },
                  };
                }
                const cachedBytes = cachedStates.reduce((n, st) => n + (st.pngBytes || 0), 0);
                const kb = Math.round(cachedBytes / 1024);
                const coldSec = Math.round((Date.now() - startedAt) / 1000);
                deliverOperationMailboxCompletion(mailbox, 'completed', {
                  label: `${project} slides ${selectionSpec} (${framesDesc}, ${resDesc})`,
                  doc: project,
                  artifactId: lockedReusable.artifactId,
                  states: cachedStates.length,
                  bytes: cachedBytes,
                  coldMs: Date.now() - startedAt,
                  message: `Deck capture ready: ${project} slides ${selectionSpec} (${framesDesc}, ${resDesc}) — ${cachedStates.length} states, ${kb}KB PNG, cold ${coldSec}s.\n\nRepeat the same view call (same resolution)${deliveryCheck ? ' with check:true to receive the delivery-check verdict' : ' to receive the images'}.`,
                });
                return;
              }
            } catch {
              // Fall through to fresh capture when cached bytes are unreadable
            }
          }
          tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-deck-capture-'));
        const explicitHuman = typeof args?.human === 'string' && args.human.trim() ? args.human.trim() : null;
        const callerAgentId = typeof args?.agentId === 'string' && args.agentId.trim() ? args.agentId.trim() : null;
        const metaByIndex = new Map(resolved.slides.map(s => [s.index + 1, s]));
        const slideMap = wantedSlides.map(slideIndex => {
          const slide = metaByIndex.get(slideIndex);
          return { slideIndex, indexh: slide.indexh, indexv: slide.indexv, id: slide.id };
        });

        let result = null;
        let localRunnerError = null;
        if (!explicitHuman) {
          const deckHtmlPath = path.join(tmpDir, 'resolved-deck.html');
          fs.writeFileSync(deckHtmlPath, resolved.deckHtml);
          const runnerArgs = [
            path.join(PROJECT_ROOT, 'cli', 'lib', 'deck-capture.mjs'),
            '--server', TLDA_SERVER,
            '--project', project,
            '--deck-file', identity.deckFile,
            '--deck-html', deckHtmlPath,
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
          try {
            await new Promise((resolveRun, rejectRun) => {
              const child = spawn(process.execPath, runnerArgs, { timeout: 600000 });
              let stderr = '';
              child.stderr.on('data', (d) => { stderr += d.toString(); });
              child.on('error', (e) => rejectRun(new Error(`capture spawn failed: ${e.message}`)));
              child.on('close', (code) => {
                if (code === 0) resolveRun();
                else rejectRun(new Error(captureFailureMessage(code, stderr)));
              });
            });
            result = JSON.parse(fs.readFileSync(path.join(tmpDir, 'result.json'), 'utf8'));
          } catch (runnerErr) {
            localRunnerError = runnerErr;
          }
        }

        if (!result && (explicitHuman || localRunnerError)) {
          try {
            const viewerResp = await serverFetch(`/api/projects/${encodeURIComponent(project)}/viewer-deck-capture`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                human: explicitHuman,
                agentId: callerAgentId,
                deckFile: identity.deckFile,
                slides: wantedSlides,
                frames: selection.frames || null,
                slideMap,
                viewportW: identity.capture.viewportW,
                viewportH: identity.capture.viewportH,
                dsf: identity.capture.dsf,
                timeoutMs: explicitHuman ? 90000 : 25000,
              }),
            });
            if (viewerResp?.ok && Array.isArray(viewerResp.states) && viewerResp.states.length > 0) {
              const sourceFileLabel = identity.sourceFile || '(raw html deck: no qmd source)';
              const renderedStates = [];
              for (const st of viewerResp.states) {
                if (!st.pngBase64) throw new Error(`viewer capture returned empty PNG for slide ${st.slideIndex} frame ${st.frame}`);
                const pngName = `slide-${st.slideIndex}-frame-${st.frame}.png`;
                fs.writeFileSync(path.join(tmpDir, pngName), Buffer.from(st.pngBase64, 'base64'));
                const meta = metaByIndex.get(st.slideIndex);
                if (!meta) throw new Error(`walked slide ${st.slideIndex} is absent from served deck HTML`);
                const blocks = Array.isArray(st.sample?.blocks) ? st.sample.blocks : [];
                const text = renderedFrameText(blocks);
                renderedStates.push({
                  slideIndex: st.slideIndex,
                  indexh: st.indexh,
                  indexv: st.indexv,
                  slideId: st.slideId,
                  frame: st.frame,
                  totalFrames: st.totalFrames,
                  title: meta.title,
                  sourceFile: sourceFileLabel,
                  sourceLine: meta.sourceLine,
                  sourceLineIsHeading: meta.sourceLineIsHeading,
                  png: pngName,
                  box: st.slideBox,
                  clip: st.clip,
                  ground: st.ground || '#ffffff',
                  text,
                  blockCount: blocks.length,
                  figureCount: st.sample?.figureCount || 0,
                  ruleEvidence: {
                    blocks,
                    warnings: st.sample?.warnings || [],
                    pictures: st.sample?.pictures || [],
                    visibleTextFragments: st.sample?.visibleTextFragments || [],
                    figureFragmentText: st.sample?.figureFragmentText || [],
                    boldText: st.sample?.boldText || [],
                    complete: Boolean(st.sample?.ruleEvidenceComplete),
                    overflowPx: st.sample?.overflowPx || 0,
                    overflowXPx: st.sample?.overflowXPx || 0,
                  },
                });
              }
              result = {
                ok: true,
                identity,
                assetBytes: {
                  digest: identity.deckBytes,
                  responses: 1,
                  bytes: Buffer.byteLength(resolved.deckHtml, 'utf8'),
                  scope: 'viewer-window-clone',
                },
                walkSummary: viewerResp.walkSummary || {
                  slideCount: new Set(renderedStates.map(s => s.slideIndex)).size,
                  frameCount: renderedStates.length,
                  finishedAt: new Date().toISOString(),
                },
                states: renderedStates,
              };
            }
          } catch (viewerErr) {
            if (explicitHuman) {
              throw new Error(`viewer deck capture for human "${explicitHuman}" failed: ${viewerErr.message || String(viewerErr)}`);
            }
            if (localRunnerError) {
              throw localRunnerError;
            }
          }
        }
        if (!result && localRunnerError) {
          throw localRunnerError;
        }
        if (!result?.ok) throw new Error(result?.error || 'capture reported failure');
        const artifactId = artifactIdFor(result.identity);
        const capturedAt = new Date().toISOString();
        // Box-local retention: move PNGs into the capped artifact dir.
        // Nothing is published to network storage.
        const pngDir = path.join(captureArtifactsRoot(CONFIG_DIR, getActiveEnvName()), artifactId);
        fs.mkdirSync(pngDir, { recursive: true });
        for (const st of result.states) {
          const pngFile = `${path.basename(st.png, '.png')}-${sha256Hex(fs.readFileSync(path.join(tmpDir, st.png)))}.png`;
          fs.renameSync(path.join(tmpDir, st.png), path.join(pngDir, pngFile));
          st.pngFile = pngFile;
          st.pngBytes = fs.statSync(path.join(pngDir, pngFile)).size;
          st.capturedAt = capturedAt;
          delete st.png;
        }
        const record = await withCaptureRecordLock(recordPath, async () => {
        const record = loadPointerRecord(recordPath);
        record.captures = record.captures || {};
        // Same-key entries share one artifact identity (identity excludes
        // selection), so union prior states with the new capture: disjoint
        // ranges accumulate coverage instead of evicting each other. PNG
        // filenames include their content hash, so an overlapping capture
        // cannot overwrite earlier pixels under the same filename.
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
          viewUploads: prior?.viewUploads || {},
        };
        savePointerRecord(recordPath, record);
        return record;
        });
        const newBytes = result.states.reduce((n, st) => n + (st.pngBytes || 0), 0);
        if (forView) {
          const entry = record.captures[artifactId];
          return { ...assembleDeckReadBlocks({ states: result.states,
            manifest: { artifactId, capturedAt, identity: result.identity },
            pngBytesFor: st => readDeckPngBytes(entry, st) }),
            uploadCache: viewUploadCache(recordPath, artifactId),
            provenance: { artifactId, identity: result.identity, selection, capturedAt } };
        }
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
          message: `Deck capture ready: ${project} slides ${selectionSpec} (${framesDesc}, ${resDesc}) — ${result.states.length} states, ${kb}KB PNG, cold ${coldSec}s.\n\nRepeat the same view call (same resolution)${deliveryCheck ? ' with check:true to receive the delivery-check verdict' : ' to receive the images'}.`,
        });
        }, { key: artifactIdFor(identity).slice(0, 16), owner: { agent: process.env.FLEET_ID || null, project, slides: selectionSpec } });
      } catch (e) {
        if (forView) throw e;
        deliverOperationMailboxCompletion(mailbox, 'failed', {
          label: `${project} slides ${selectionSpec} (${framesDesc}, ${resDesc})`,
          error: e.message || String(e),
        });
      } finally {
        if (inFlightKey && deckCapturesInFlight.get(inFlightKey)?.mailbox === mailbox) deckCapturesInFlight.delete(inFlightKey);
        if (tmpDir) {
          try {
            fs.rmSync(tmpDir, { recursive: true, force: true });
          } catch (cleanupError) {
            process.stderr.write(`[mcp] deck capture cleanup failed: ${cleanupError.message}\n`);
          }
        }
      }
    })();
    if (forView) return preparation;
    return operationMailboxStartedResult(mailbox, {
      extra: `project: ${project}\nselection: slides ${selectionSpec} (${framesDesc}, ${resDesc})\nThe capture is running. Do not call again until its completion message arrives in chat; a repeat call before then attaches to this capture and starts nothing new. The completion message says when to repeat this call${deliveryCheck ? ' with check:true to receive the delivery-check verdict' : ' to read the images'}.`,
    });
  }

  async function runView(args) {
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
    const metadataRequestId = correlateMetadataRequests && deckStyle ? randomUUID() : null;
    try {
      info = await serverFetch(`/api/projects/${project}?include=page-info`, metadataRequestId
        ? { headers: { 'X-Tlda-Request-Id': metadataRequestId } }
        : undefined);
    } catch (e) {
      const message = e.status === 404
        ? `view: unknown project "${project}" (${e.message}).`
        : `view: cannot fetch project metadata for "${project}" (${e.message}).`;
      const requestIdText = metadataRequestId ? ` Request ID: ${metadataRequestId}.` : '';
      return { content: [{ type: 'text', text: `${message}${requestIdText}` }], isError: true };
    }
    const pageInfo = Array.isArray(info?.pageInfo) ? info.pageInfo : [];
    const withMetadataRequestId = result => metadataRequestId
      ? { ...result, provenance: { ...result.provenance, metadataRequestId } }
      : result;
    if (!info?.pages || info.pages === 0) {
      return withMetadataRequestId({ content: [{ type: 'text', text: `view: document "${project}" has no built pages (build status: ${info?.buildStatus || 'unknown'}).` }], isError: true });
    }
    const isDeckEntry = p => p?.variant === 'slides' || (typeof p?.file === 'string' && p.file.endsWith('.html') && Array.isArray(p?.slides));
    const deckEntries = pageInfo.filter(isDeckEntry);
    const htmlEntries = pageInfo.filter(p => typeof p?.file === 'string' && p.file.endsWith('.html') && !isDeckEntry(p));

    if (deckStyle) {
      if (!deckEntries.length) {
        const hint = htmlEntries.length ? '; it has served HTML pages — select those with lines or heading' : '';
        return withMetadataRequestId({ content: [{ type: 'text', text: `view: project "${project}" has no slides deck page${hint}.` }], isError: true });
      }
      const result = await runDeckRead(project, { ...args, deckFile: args?.file ?? args?.deckFile }, { forView: true, info });
      return withMetadataRequestId(result);
    }

    // Chapter case.
    const normalized = normalizeViewSelection(args);
    if (normalized.error) return { content: [{ type: 'text', text: `view: ${normalized.error}` }], isError: true };
    const selection = normalized.selection;
    if (pageInfo.length === 1 && deckEntries.length === 1
        && (args.file === undefined || String(args.file).startsWith('_assets/'))) {
      let companion;
      try {
        companion = await serverFetch(deckDocPath(encodeURIComponent(project), READER_COMPANION_FILE));
      } catch (e) {
        if (e.status !== 404) {
          return { content: [{ type: 'text', text: `view: cannot resolve reader companion (${e.message}).` }], isError: true };
        }
      }
      if (companion !== undefined) {
        try { htmlEntries.push(readerCompanionPage(companion, deckEntries[0])); }
        catch (e) {
          return { content: [{ type: 'text', text: `view: ${e.message}.` }], isError: true };
        }
      }
    }
    let page;
    if (args?.file !== undefined) {
      const cleanFile = typeof args.file === 'string' ? args.file.replace(/^\.\//, '') : args.file;
      page = htmlEntries.find(p => p.file === cleanFile || p.file === args.file || p?.source?.file === cleanFile);
      if (!page && typeof cleanFile === 'string' && /\.(?:qmd|md|markdown|rmd|tex)$/i.test(cleanFile)) {
        const htmlCandidate = cleanFile.replace(/\.(?:qmd|md|markdown|rmd|tex)$/i, '.html');
        const htmlMatches = htmlEntries.filter(p => p.file === htmlCandidate || (!htmlCandidate.includes('/') && typeof p.file === 'string' && path.posix.basename(p.file) === htmlCandidate));
        if (htmlMatches.length === 1) page = htmlMatches[0];
      }
      // A separately declared Markdown root is a document of this project,
      // not a page of its main manuscript. Resolve it from the same computed
      // document list the app uses, without changing the manuscript's page list.
      if (!page) {
        let documents;
        try {
          ({ documents } = await serverFetch(`/api/projects/${encodeURIComponent(project)}/files`));
        } catch (e) {
          return { content: [{ type: 'text', text: `view: cannot resolve project document ${JSON.stringify(args.file)} (${e.message}).` }], isError: true };
        }
        const document = documents?.find(doc => doc.format === 'markdown' && (doc.outputFile === cleanFile || doc.sourceFile === cleanFile));
        if (document) page = { file: document.outputFile, source: { file: document.sourceFile } };
      }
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
      sourceRevision: ((pinRenderedRevision || page.readerCompanion) ? page?.build?.sourceRevision : info?.sourceRevision) || 'unknown',
      buildId: page?.build?.buildId || 'unknown',
      pageSha,
      bridgeSha,
      runnerSha: viewRunnerSha,
      candidates: CHAPTER_CANDIDATES,
      selection,
      capture: { ...RESOLUTION_PRESETS.full },
    });
    const artifactId = chapterViewArtifactId(identity);
    if (pinRenderedRevision && (identity.sourceRevision === 'unknown' || identity.buildId === 'unknown')) {
      return { isError: true, content: [{ type: 'text', text: 'view: rendered page has no provable source revision/build identity.' }] };
    }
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
        process.stderr.write(`[mcp] view ready: ${project} ${identity.pageFile} ${selection.describe} (${selected.blocks.length} blocks) from ${artifactId.slice(0, 12)}\n`);
        return { content: [
          { type: 'text', text },
          { type: 'image', data: pngBytes.toString('base64'), mimeType: 'image/png' },
        ], uploadCache: viewUploadCache(viewRecordPath, artifactId),
          provenance: { artifactId, identity, selection, capturedAt: existing.capturedAt,
          controls: stored.controls, observedState: stored.observedState } };
      } catch (e) {
        process.stderr.write(`[mcp] view reusable chapter capture unusable, preparing: ${e.message}\n`);
      }
    }
    const selectionArgs = selection.heading !== undefined
      ? ['--heading', selection.heading]
      : ['--lines', `${selection.startLine}-${selection.endLine}`];
    return (async () => {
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
            else rejectRun(new Error(captureFailureMessage(code, stderr)));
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
        const selected = selectViewBlocks(result.blocks, selection);
        if (selected.error) throw new Error(selected.error);
        const pngBytes = fs.readFileSync(path.join(viewDir, result.png || 'capture.png'));
        const text = assembleChapterViewText({ project, pageFile: identity.pageFile,
          sourceFile: identity.sourceFile, sourceRevision: identity.sourceRevision,
          buildId: identity.buildId, artifactId, capturedAt, selection, blocks: selected.blocks,
          controls: result.controls, observedState: result.observedState });
        return { content: [{ type: 'text', text },
          { type: 'image', data: pngBytes.toString('base64'), mimeType: 'image/png' }],
          uploadCache: viewUploadCache(viewRecordPath, artifactId),
          provenance: { artifactId, identity, selection, capturedAt,
            controls: result.controls, observedState: result.observedState } };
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
  }


  return { readSource, resolveDeckForRead, runDeckRead, runView };
}
