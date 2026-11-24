/**
 * Annotation staging — the shared core behind add_note / draw_highlight.
 *
 * Extracted from index.mjs so callers OTHER than the MCP stdio server (e.g. the
 * drill teacher bot) can stage real annotations through the same code path —
 * one source of truth, no drift. These functions are STATELESS: coordinate
 * lookup + a shape POST. They carry none of the MCP's per-agent state
 * (identity, monitors, stdio), so a bot caller just imports and calls them.
 *
 * Both callers must `initDataSource(root, server)` first (data-source.mjs) so
 * lookup/manifest reads resolve, and pass a `server` URL for the shape POST.
 */
import path from 'path';
import { getIndexAbove } from '@tldraw/utils';
import { tldaFetch } from '../../shared/http-client.mjs';
import { docToCanvas, isHtmlDoc, pdfToCanvas, getPageWidth } from './formatCoords.mjs';
import { loadHtmlLayout } from './htmlCoords.mjs';
import { readJson, readJsonSync, ensureProject, readLookups, readLookupsSync } from '../data-source.mjs';
import { resolveLineAcrossRoots, describeLookups, scanLinesOnGlobalPage } from '../../shared/root-lookup.mjs';

const DEFAULT_SERVER = process.env.TLDA_SYNC_SERVER || null;

export function generateShapeId() {
  return 'shape:' + Math.random().toString(36).slice(2, 12) + Math.random().toString(36).slice(2, 12);
}

// Resolve a source line to its lookup entry across every target root, with
// the GLOBAL page. Sync: reads the cached/disk lookups (callers pre-fetch
// via ensureProject so remote mode is warm). One target resolves exactly
// like the old bare-lookup read; the returned position also carries which
// root resolved it (texBase, targetIndex, matchedFile, localPage).
export function resolveProjectLineSync(projectName, lineNum, file) {
  const { multi, entries } = readLookupsSync(projectName);
  return { pos: resolveLineAcrossRoots(entries, file, lineNum), multi, checked: describeLookups(entries) };
}
export async function resolveProjectLine(projectName, lineNum, file) {
  const { multi, entries } = await readLookups(projectName);
  return { pos: resolveLineAcrossRoots(entries, file, lineNum), multi, checked: describeLookups(entries) };
}
export function lookupLine(projectName, lineNum, file) {
  return resolveProjectLineSync(projectName, lineNum, file).pos;
}
// Every mapped line on a global canvas page, for pen-stroke matching.
export function scanNearbyLines(projectName, globalPage) {
  return scanLinesOnGlobalPage(readLookupsSync(projectName).entries, globalPage);
}

const SIZE_PRESETS = {
  sm: { width: 250, height: 100 },
  md: { width: 450, height: 200 },
  lg: { width: 650, height: 400 },
  a5: { width: 559, height: 794 },
};
export function resolveSize({ size, width, height }) {
  const preset = (size && SIZE_PRESETS[size]) || SIZE_PRESETS.md;
  return {
    width: typeof width === 'number' ? width : preset.width,
    height: typeof height === 'number' ? height : preset.height,
  };
}

async function postShape(projectName, shape, server) {
  return tldaFetch(`/api/projects/${projectName}/shapes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(shape),
    server: server || DEFAULT_SERVER,
  });
}
async function getShapes(projectName, server, typeFilter) {
  const qs = typeFilter ? `?type=${typeFilter}` : '';
  return tldaFetch(`/api/projects/${projectName}/shapes${qs}`, { server: server || DEFAULT_SERVER });
}

/**
 * Stage a math-note annotation anchored to a source line. Behaviour mirrors the
 * former index.mjs addAnnotation exactly. `server` overrides the shape POST
 * target; `fleetId`/`fleetName` stamp authorship (default from env).
 */
/**
 * The rendered page for a file named by its source or output path. Agents
 * pass absolute checkout paths too, so a path ending in a page's
 * project-relative source matches it.
 */
export function findRenderedPage(pages, file) {
  const wanted = String(file).replace(/^\.\//, '')
  return pages.find(p => p?.source?.file === wanted || p?.file === wanted)
    || pages.find(p => typeof p?.source?.file === 'string' && wanted.endsWith(`/${p.source.file}`))
    || null
}

export function notRenderedError(project, file, pages) {
  const base = String(file).split('/').pop().replace(/\.[^.]+$/, '')
  const near = [...new Set(pages
    .map(p => p?.source?.file)
    .filter(f => typeof f === 'string' && f.split('/').pop().startsWith(base.split('-')[0])))].slice(0, 8)
  return `"${file}" is not a rendered page of "${project}" (${pages.length} pages rendered)`
    + (near.length ? `; rendered sources with a similar name: ${near.join(', ')}` : '')
    + '. Its source is still readable with ref or read_project.'
}

export async function stageNote(doc, line, text, {
  color = 'orange', size, width, height, side = 'right', file, choices, page: pageNum,
  server, fleetId = process.env.FLEET_ID, fleetName = process.env.FLEET_NAME, markdownSelectorSource,
  collapsed = false,
} = {}) {
  const dims = resolveSize({ size, width, height });
  width = dims.width;
  height = dims.height;
  await ensureProject(doc); // warm lookup + manifest so the sync coord calls resolve in remote mode

  let linePos;
  if (line) {
    const resolved = resolveProjectLineSync(doc, line, file);
    linePos = resolved.pos;
    // A rendered page (Quarto, Markdown) has no lookup.json: where a line
    // lands is known only to the browser that drew it. The note goes beside
    // the page carrying the line, and the viewer moves it onto the line, as a
    // card does. This used to refuse every note on a Quarto document.
    if (!linePos) {
      const htmlNote = await stageHtmlNote(doc, line, text, { color, width, height, side, file, choices, server, fleetId, fleetName, markdownSelectorSource, collapsed });
      if (htmlNote) return htmlNote;
      const where = `Line ${line}${file ? ' in ' + path.basename(file) : ''}`;
      const tail = 'and it has no rendered page on its canvas to place the note beside';
      return { ok: false, error: resolved.multi
        ? `${where} was not found in "${doc}"'s source lookups (checked ${resolved.checked}), ${tail}`
        : `${where} not found in lookup.json for doc "${doc}", ${tail}` };
    }
  } else if (pageNum) {
    linePos = { page: pageNum, x: 0, y: 150, texFile: null, content: '' };
  } else {
    return { ok: false, error: 'Either line or page is required' };
  }

  const canvasPos = docToCanvas(doc, linePos.page, linePos.x, linePos.y);
  let x;
  if (isHtmlDoc(doc)) {
    const layout = loadHtmlLayout(doc);
    const p = layout?.pages?.[linePos.page - 1];
    const pageRight = p ? p.x + p.width : canvasPos.x + 800;
    const pageLeft = p ? p.x : 0;
    x = side === 'left' ? pageLeft - width - 20 : pageRight + 10;
  } else {
    x = side === 'left' ? -width - 20 : 690;
  }
  const y = canvasPos.y - height / 2;

  const shapeId = generateShapeId();
  let maxIndex = 'a1';
  try {
    const allShapes = await getShapes(doc, server);
    for (const s of allShapes) {
      if (s.typeName === 'shape' && s.index && s.index > maxIndex) maxIndex = s.index;
    }
  } catch (e) { process.stderr.write(`[annotate] shape index scan failed: ${e.message}\n`); }
  const noteIndex = getIndexAbove(maxIndex);

  const shape = {
    id: shapeId,
    type: 'math-note',
    typeName: 'shape',
    x, y,
    rotation: 0,
    isLocked: false,
    opacity: 1,
    props: { w: width, h: height, text, color, autoSize: true, ...(collapsed ? { collapsed: true } : {}), ...(choices?.length ? { choices, selectedChoice: -1 } : {}) },
    meta: {
      // The anchor names the file the line resolved in: the requested input
      // file when one matched, else the resolving root's main file. Anchoring
      // every note to the root dropped appendix lines onto the wrong file.
      sourceAnchor: { file: `./${linePos.matchedFile || linePos.texFile || doc + '.tex'}`, line, column: -1, content: linePos.content },
      ...(fleetId ? { fleet_id: fleetId } : {}),
      ...(fleetName ? { friendly_name: fleetName } : {}),
      ...(markdownSelectorSource ? { markdownSelectorSource } : {}),
    },
    parentId: 'page:page',
    index: noteIndex,
  };

  await postShape(doc, shape, server);
  return { ok: true, shapeId, page: linePos.page, x, y };
}

async function stageHtmlNote(doc, line, text, {
  color, width, height, side, file, choices, server, fleetId, fleetName, markdownSelectorSource, collapsed,
}) {
  const docPages = await readJson(doc, 'page-info.json');
  const pages = Array.isArray(docPages) ? docPages : [];
  const docPage = (file ? pages.find(p => p?.source?.file === file || p?.file === file) : null) || pages[0];
  if (!docPage?.file) return null;
  const all = await getShapes(doc, server);
  const matching = all.filter(s => s?.typeName === 'shape' && s.type === 'html-page'
    && s.meta?.managedKind !== 'deck-writing'
    && String(s.props?.url || '').includes(docPage.file));
  const target = matching.find(s => !s.meta?.spatialWorldDocument) || matching[0];
  if (!target) return null;
  let maxIndex = 'a1';
  for (const s of all) if (s.typeName === 'shape' && s.index && s.index > maxIndex) maxIndex = s.index;
  const x = side === 'left' ? target.x - width - 20 : target.x + (target.props?.w || 800) + 10;
  const y = target.y;
  const shapeId = generateShapeId();
  await postShape(doc, {
    id: shapeId,
    type: 'math-note',
    typeName: 'shape',
    x, y,
    rotation: 0,
    isLocked: false,
    opacity: 1,
    props: { w: width, h: height, text, color, autoSize: true, ...(collapsed ? { collapsed: true } : {}), ...(choices?.length ? { choices, selectedChoice: -1 } : {}) },
    meta: {
      sourceAnchor: { anchored: true, file: file || docPage.source?.file || target.props?.source || '', line, page: 0, shapeId: target.id },
      placeOnAnchor: true,
      ...(fleetId ? { fleet_id: fleetId } : {}),
      ...(fleetName ? { friendly_name: fleetName } : {}),
      ...(markdownSelectorSource ? { markdownSelectorSource } : {}),
    },
    parentId: target.parentId || 'page:page',
    index: getIndexAbove(maxIndex),
  }, server);
  return { ok: true, shapeId, page: 1, x, y, placedBesidePage: true };
}

// ---- cards: another document beside a line ----

/**
 * Put a card beside `line` of `doc`: a live view of another project's rendered
 * page, opened at `fromLine`, optionally at a past version. The card is the
 * canvas shape `inline-doc` with a `/docs/...` URL; the viewer draws it as a
 * scrollable, drawable view of that page (src/shapes/InlineDocShape.tsx).
 */
export async function stageCard(doc, line, {
  file, fromProject, fromLine, fromFile, version, live = false, width = 520, height = 420, side = 'right', server,
} = {}) {
  const targetFromProject = fromProject || doc;
  await ensureProject(doc);
  const resolved = resolveProjectLineSync(doc, line, file);
  const linePos = resolved.pos;
  // A rendered page (Quarto, Markdown, HTML) has no lookup.json: where a line
  // lands is known only to the browser that drew it. So the card goes beside
  // the page and carries the line as its source anchor, and the viewer moves it
  // onto the line (InlineDocShape's DocCard, and the remap after each rebuild).
  let htmlTarget = null;
  if (!linePos) {
    const docPages = await readJson(doc, 'page-info.json');
    const pages = Array.isArray(docPages) ? docPages : [];
    const docPage = file ? findRenderedPage(pages, file) : pages[0];
    if (file && !docPage) return { ok: false, error: notRenderedError(doc, file, pages) };
    const all = docPage?.file ? await getShapes(doc, server) : [];
    const matching = docPage?.file
      ? all.filter(s => s?.typeName === 'shape' && s.type === 'html-page'
        && s.meta?.managedKind !== 'deck-writing'
        && String(s.props?.url || '').includes(docPage.file))
      : [];
    const target = matching.find(s => !s.meta?.spatialWorldDocument) || matching[0];
    if (!target) {
      const tail = `no rendered page of ${docPage?.file || file || 'it'} on its canvas to place the card beside.`;
      return { ok: false, error: resolved.multi
        ? `Line ${line} of "${doc}" was not found in its source lookups (checked ${resolved.checked}), and ${tail}`
        : `Line ${line} of "${doc}": no lookup.json, and ${tail}` };
    }
    htmlTarget = { shape: target, file: file || docPage.source?.file || target.props?.source || '' };
  }

  const pages = await readJson(targetFromProject, 'page-info.json');
  const pageList = Array.isArray(pages) ? pages : [];
  // A named file that is not rendered is an error, never the first page:
  // a card for Lecture6.qmd once landed on "About This Book" with no word.
  const page = fromFile ? findRenderedPage(pageList, fromFile) : pageList[0];
  if (fromFile && !page) {
    return { ok: false, error: notRenderedError(targetFromProject, fromFile, pageList) };
  }
  if (!page?.file) {
    return { ok: false, error: `"${targetFromProject}" has no rendered HTML page (page-info.json lists ${pageList.length} page(s)). Cards show rendered Quarto/Markdown/HTML pages.` };
  }
  if (version && !/^[0-9a-f]{7,40}$/i.test(String(version))) {
    return { ok: false, error: `version must be a commit hash of a past build; got ${JSON.stringify(version)}` };
  }
  if (version && live) {
    return { ok: false, error: 'A card is either pinned to `version` or `live`; both were given.' };
  }
  // A card is a copy of the document as it was when it was placed (Skip,
  // 2026-10-11: "pinned is probably the more important one"), so marks made
  // on it stay on the text they were made on when the document changes.
  // `live` follows the latest build instead.
  if (!version && !live) {
    const bounds = await tldaFetch(`/api/projects/${encodeURIComponent(targetFromProject)}/history/shadow/bounds`, { server: server || DEFAULT_SERVER });
    version = bounds?.newest?.hash || null;
    if (!version) {
      return { ok: false, error: `"${targetFromProject}" has no recorded build to pin the card to (history/shadow/bounds: ${JSON.stringify(bounds)}). Pass live: true for a card that follows the latest build.` };
    }
  }
  const isRevealPage = page.variant === 'slides' || Array.isArray(page.slides);
  const querySuffix = isRevealPage ? '?_tldaDeck=1&view=scroll&_tldaWriting=1' : '';
  const url = (version
    ? `/docs/${targetFromProject}/history/shadow-${String(version).slice(0, 7)}/quarto/${page.file}`
    : `/docs/${targetFromProject}/${page.file}`) + querySuffix;
  const sourceFile = page.source?.file || '';

  let x;
  let y;
  if (htmlTarget) {
    const t = htmlTarget.shape;
    x = side === 'left' ? t.x - width - 20 : t.x + (t.props?.w || 800) + 10;
    y = t.y;
  } else {
    const canvasPos = docToCanvas(doc, linePos.page, linePos.x, linePos.y);
    if (isHtmlDoc(doc)) {
      const layout = loadHtmlLayout(doc);
      const p = layout?.pages?.[linePos.page - 1];
      const pageRight = p ? p.x + p.width : canvasPos.x + 800;
      const pageLeft = p ? p.x : 0;
      x = side === 'left' ? pageLeft - width - 20 : pageRight + 10;
    } else {
      x = side === 'left' ? -width - 20 : 690;
    }
    y = canvasPos.y - 100;
  }

  const title = `${page.title || targetFromProject}${fromLine ? `, line ${fromLine}` : ''}${version ? `, version ${String(version).slice(0, 7)}` : ''}`;
  const shape = {
    id: generateShapeId(),
    type: 'inline-doc',
    typeName: 'shape',
    x, y,
    rotation: 0,
    isLocked: false,
    opacity: 1,
    props: {
      w: width, h: height, url, title,
      ...(fromLine ? { line: fromLine } : {}),
      ...(sourceFile ? { file: sourceFile } : {}),
    },
    meta: {
      createdAt: Date.now(),
      ...(htmlTarget ? {
        sourceAnchor: { anchored: true, file: htmlTarget.file, line, page: 0, shapeId: htmlTarget.shape.id },
        placeOnAnchor: true,
      } : {
        sourceAnchor: { file: `./${linePos.matchedFile || linePos.texFile || doc + '.tex'}`, line, column: -1, content: linePos.content },
      }),
    },
    parentId: htmlTarget?.shape?.parentId || 'page:page',
    index: await getNextShapeIndex(doc, server),
  };
  await postShape(doc, shape, server);
  // A pinned page is rendered from that build on first request -- 69s for the
  // practice final -- so ask for it now, while the reader is still arriving.
  if (version) {
    tldaFetch(url, { server: server || DEFAULT_SERVER, timeoutMs: 15 * 60_000, raw: true })
      .catch((e) => process.stderr.write(`[card] warming ${url} failed: ${e.message}\n`));
  }
  return { ok: true, shapeId: shape.id, url, title, x, y, version: version ? String(version).slice(0, 7) : null };
}

// ---- highlight staging (full-line line-range; the drill cue primitive) ----

export async function lookupLineAsync(projectName, lineNum, file) {
  return (await resolveProjectLine(projectName, lineNum, file)).pos;
}

// The terse miss message stays byte-identical for one lookup; with several
// roots it names what was checked.
export function lookupMissError(doc, lineNum, resolved) {
  if (!resolved?.multi) return `Line ${lineNum} not found in lookup`;
  return `Line ${lineNum} not found in "${doc}"'s source lookups (checked ${resolved.checked})`;
}

async function getNextShapeIndex(projectName, server) {
  let maxIndex = 'a1';
  try {
    const all = await getShapes(projectName, server);
    for (const s of all) if (s.typeName === 'shape' && s.index && s.index > maxIndex) maxIndex = s.index;
  } catch (e) { process.stderr.write(`[annotate] shape index scan failed: ${e.message}\n`); }
  return getIndexAbove(maxIndex);
}

// Encode {x,y,z} points into TLDraw v4 base64 delta path: first point 3×Float32 LE,
// each subsequent point 3×Float16 LE deltas. Verbatim from index.mjs.
function encodeB64Path(points) {
  if (points.length === 0) return '';
  const buf = Buffer.alloc(12 + (points.length - 1) * 6);
  buf.writeFloatLE(points[0].x, 0);
  buf.writeFloatLE(points[0].y, 4);
  buf.writeFloatLE(points[0].z ?? 0.5, 8);
  let prevX = points[0].x, prevY = points[0].y, prevZ = points[0].z ?? 0.5;
  for (let i = 1; i < points.length; i++) {
    const dx = points[i].x - prevX, dy = points[i].y - prevY, dz = (points[i].z ?? 0.5) - prevZ;
    const off = 12 + (i - 1) * 6;
    buf.writeUInt16LE(toFloat16(dx), off);
    buf.writeUInt16LE(toFloat16(dy), off + 2);
    buf.writeUInt16LE(toFloat16(dz), off + 4);
    prevX += float16(toFloat16(dx)); prevY += float16(toFloat16(dy)); prevZ += float16(toFloat16(dz));
  }
  return buf.toString('base64');
}
function toFloat16(value) {
  if (value === 0) return 0;
  if (!isFinite(value)) return value > 0 ? 0x7c00 : 0xfc00;
  const sign = value < 0 ? 1 : 0;
  value = Math.abs(value);
  if (value > 65504) return sign ? 0xfc00 : 0x7c00;
  if (value < 5.96e-8) return sign << 15;
  const exp0 = Math.floor(Math.log2(value));
  let exp = exp0, frac = value / Math.pow(2, exp) - 1;
  if (exp < -14) { frac = value / Math.pow(2, -14); return (sign << 15) | Math.round(frac * 1024); }
  exp += 15;
  if (exp >= 31) return sign ? 0xfc00 : 0x7c00;
  return (sign << 15) | (exp << 10) | Math.round(frac * 1024);
}
function float16(bits) {
  const sign = bits >> 15, exp = (bits >> 10) & 0x1f, frac = bits & 0x3ff;
  if (exp === 0) { const val = frac * (Math.pow(2, -14) / 1024); return sign ? -val : val; }
  if (exp === 31) return frac ? NaN : (sign ? -Infinity : Infinity);
  const val = Math.pow(2, exp - 15) * (1 + frac / 1024);
  return sign ? -val : val;
}

/**
 * Stage a full-line (line-range) highlight. Mirrors index.mjs's full-line
 * draw_highlight path exactly. The column-precise text-based variant stays in
 * the MCP handler — the drill cue is line-range, so it lives here.
 */
export async function stageHighlight(doc, startLine, endLine, {
  color = 'orange', file, server, fleetId = process.env.FLEET_ID, fleetName = process.env.FLEET_NAME,
} = {}) {
  endLine = endLine ?? startLine;
  await ensureProject(doc);
  const startResolved = await resolveProjectLine(doc, startLine, file);
  const endResolved = await resolveProjectLine(doc, endLine, file);
  const startPos = startResolved.pos;
  const endPos = endResolved.pos;
  if (!startPos) return { ok: false, error: lookupMissError(doc, startLine, startResolved) };
  if (!endPos) return { ok: false, error: lookupMissError(doc, endLine, endResolved) };

  const startCanvas = pdfToCanvas(startPos.page, startPos.x, startPos.y);
  const endCanvas = pdfToCanvas(endPos.page, endPos.x, endPos.y);
  const pageW = getPageWidth(doc);
  const hlLeft = Math.min(startCanvas.x, endCanvas.x);
  const hlRight = pageW * 0.9;
  const hlTop = Math.min(startCanvas.y, endCanvas.y) - 3;
  const hlBottom = Math.max(startCanvas.y, endCanvas.y) + 3;
  const width = hlRight - hlLeft;
  const height = hlBottom - hlTop;
  const numLines = endLine - startLine + 1;
  const lineH = numLines > 1 ? height / numLines : 0;

  const segments = [];
  if (numLines <= 1) {
    segments.push({ type: 'free', path: encodeB64Path([{ x: 0, y: 0, z: 0.5 }, { x: width, y: 0, z: 0.5 }]) });
  } else {
    for (let i = 0; i < numLines; i++) {
      const y = i * lineH;
      segments.push({ type: 'free', path: encodeB64Path([{ x: 0, y, z: 0.5 }, { x: width, y, z: 0.5 }]) });
    }
  }

  const shapeId = generateShapeId();
  const shapeIndex = await getNextShapeIndex(doc, server);
  const shape = {
    id: shapeId,
    type: 'highlight',
    x: hlLeft, y: hlTop,
    index: shapeIndex,
    rotation: 0, isLocked: false, opacity: 0.7,
    props: { segments, color, size: 's', isComplete: true, isPen: false, scale: 1, scaleX: 1, scaleY: 1 },
    meta: {
      createdAt: Date.now(), createdBy: 'claude',
      sourceAnchor: { file: './' + (startPos.matchedFile || startPos.texFile || 'main.tex'), line: startLine },
      ...(fleetId ? { fleet_id: fleetId } : {}),
      ...(fleetName ? { friendly_name: fleetName } : {}),
    },
    parentId: 'page:page', typeName: 'shape',
  };
  await postShape(doc, shape, server);
  return { ok: true, shapeId, page: startPos.page };
}
