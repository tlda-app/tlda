// Deck rehearsal: `rehearse` walks a Reveal deck frame by frame as the
// presenter, `attend` plays a recorded rehearsal back beat by beat as the
// audience, and both fold into one live markdown document in the project.
//
// Chronological blindness is the point of both tools. A presenter at
// (slide k, frame f) sees only that rendered frame, its visible text and the
// targets on screen so far; never the source, the speaker notes, or a later
// slide or frame. An attendee at beat t sees beats 1..t and nothing after.
//
// Captures come from the document reader (`view`'s capture path and its
// box-local store); this module adds the per-slide target inventory, the
// accounting gate, the question-prompt gate, the stored run, and the folded
// rehearsal document filed through the project's revision-checked source.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { isHiddenOnlySlide } from '../../server/lib/slides-parser.mjs';
import { captureRefusal, fragmentRef, parseSlideRange, sha256Hex, unsupportedIdentity } from './deck-capture.mjs';

// ---------------------------------------------------------------------------
// Inventory: what can be pointed at on each slide, and when it appears.
// ---------------------------------------------------------------------------

const norm = text => String(text || '').replace(/\s+/g, ' ').trim();
const snippet = (text, max = 60) => {
  const t = norm(text);
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
const classesOf = el => String(el.getAttribute?.('class') || '').split(/\s+/).filter(Boolean);
const isSlideSection = el => {
  const cls = classesOf(el);
  return cls.some(c => c.includes('slide')) || cls.includes('quarto-title-block') || cls.includes('footnotes');
};
const hiddenSection = el => el.getAttribute('data-visibility') === 'hidden' || isHiddenOnlySlide(el.innerHTML);

/** Slide sections in the order parseRevealSlides addresses them. */
function slideSections(document) {
  const container = [...document.querySelectorAll('div')].find(div => classesOf(div).includes('slides'));
  if (!container) return [];
  const out = [];
  for (const top of container.children) {
    if (top.tagName !== 'SECTION') continue;
    if (isSlideSection(top)) {
      if (!hiddenSection(top)) out.push(top);
      continue;
    }
    for (const sub of top.children) {
      if (sub.tagName === 'SECTION' && isSlideSection(sub) && !hiddenSection(sub)) out.push(sub);
    }
  }
  return out;
}

const MATH_SELECTOR = '.math.display, mjx-container[display="true"], .katex-display';
const IN_MATH = '.math, mjx-container, .katex, .katex-display';
const FIGURE_UNIT = 'figure, .cell-output-display, .quarto-figure, .quarto-layout-panel, img, svg';

function isMedia(el) {
  const tag = el.tagName.toLowerCase();
  if (tag === 'img') return true;
  if (tag !== 'svg') return false;
  // An svg inside math or inside another svg is part of that thing.
  return !el.parentElement?.closest(`${IN_MATH}, svg`);
}

function mediaWithin(el) {
  const found = isMedia(el) ? [el] : [];
  for (const m of el.querySelectorAll('img, svg')) if (isMedia(m)) found.push(m);
  return found;
}

/** Reveal's fragment order: indexed groups by index, then unindexed in document order. */
function fragmentSteps(section) {
  const indexed = new Map();
  const unindexed = [];
  for (const el of section.querySelectorAll('.fragment')) {
    const raw = el.getAttribute('data-fragment-index');
    if (raw !== null && /^\d+$/.test(raw)) {
      const key = Number(raw);
      if (!indexed.has(key)) indexed.set(key, []);
      indexed.get(key).push(el);
    } else {
      unindexed.push([el]);
    }
  }
  const groups = [...[...indexed.keys()].sort((a, b) => a - b).map(k => indexed.get(k)), ...unindexed];
  const stepOf = new Map();
  groups.forEach((els, i) => els.forEach(el => stepOf.set(el, i + 1)));
  return { groups, stepOf };
}

function residualText(el, excluded) {
  const clone = el.cloneNode(true);
  // Map exclusions into the clone by document position.
  const originals = [el, ...el.querySelectorAll('*')];
  const copies = [clone, ...clone.querySelectorAll('*')];
  const drop = [];
  originals.forEach((orig, i) => { if (orig !== el && excluded.has(orig)) drop.push(copies[i]); });
  for (const node of drop) node.remove();
  return norm(clone.textContent);
}

function figureLabel(unit, { frame = null } = {}) {
  const caption = unit.querySelector?.('figcaption') || unit.closest?.('figure')?.querySelector('figcaption');
  if (caption && norm(caption.textContent)) return snippet(caption.textContent);
  // Never read img[alt], aria-label, or SVG <title>: students do not see hidden
  // alt/fig-alt text on screen, so exposing it leaks author explanations to a
  // blind presenter. Use only visually rendered labels or a generic media label.
  const media = mediaWithin(unit);
  const base = media.some(m => m.tagName.toLowerCase() === 'svg') ? 'svg figure' : 'figure';
  return frame != null ? `${base} (frame ${frame})` : base;
}

function stripPanels(svg) {
  const labels = [];
  for (const g of svg.querySelectorAll('g')) {
    const key = `${g.getAttribute('id') || ''} ${g.getAttribute('class') || ''}`;
    if (!/strip/i.test(key)) continue;
    const label = norm(g.textContent);
    if (label && !labels.includes(label)) labels.push(label);
  }
  return labels.length >= 2 ? labels : [];
}

/**
 * Targets and question prompts for one slide section (notes already removed).
 * Targets are teaching units, never SVG primitives: columns, newly revealed
 * fragment blocks, standalone display equations, and figures (or a figure's
 * panels when it has recognizable ones). Each target carries the frame it
 * first appears on.
 */
export function slideInventory(section, { slideIndex, totalFrames }) {
  const { groups, stepOf } = fragmentSteps(section);
  const visibleAt = el => {
    let step = 0;
    for (let node = el; node && node !== section; node = node.parentElement) {
      if (!stepOf.has(node)) continue;
      // A pure `.fragment.fade-out` (not `fade-in-then-out`) is visible from
      // frame 1 and disappears on its fragment step.
      const cls = node.classList;
      if (cls?.contains('fade-out') && !cls.contains('fade-in-then-out')) continue;
      step = Math.max(step, stepOf.get(node));
    }
    return Math.min(step + 1, totalFrames);
  };

  // Figure units: outermost elements holding media, except container wrappers
  // (`.cell-output-display`, `.quarto-layout-panel`) that hold an `.r-stack` or
  // multiple media items revealed on distinct fragment steps — unwrap those so
  // each stepped figure fragment produces its own target at its visibleAt frame.
  const unitCandidates = [...section.querySelectorAll(FIGURE_UNIT)]
    .filter(el => !el.closest(IN_MATH) && mediaWithin(el).length > 0)
    .filter(el => el.tagName.toLowerCase() !== 'svg' || isMedia(el))
    .filter(el => {
      if (!el.matches('.cell-output-display, .quarto-layout-panel')) return true;
      if (el.querySelector('.r-stack')) return false;
      const media = mediaWithin(el);
      if (media.length > 1 && new Set(media.map(m => visibleAt(m))).size > 1) return false;
      return true;
    });
  const units = unitCandidates.filter(el => !unitCandidates.some(other => other !== el && other.contains(el)));
  const unitSet = new Set(units);

  const raw = [];
  // Fragment groups: one target per reveal step, labelled by its own text.
  groups.forEach((els, i) => {
    const step = i + 1;
    const excluded = new Set([...unitSet, ...[...stepOf.keys()].filter(el => stepOf.get(el) !== step)]);
    const text = els.map(el => residualText(el, excluded)).filter(Boolean).join(' ');
    if (!text) return;
    raw.push({ kind: 'frag', el: els[0], label: snippet(text), visibleAt: Math.min(step + 1, totalFrames), step });
  });
  // Columns, unless the column is itself a fragment (its fragment covers it).
  for (const col of section.querySelectorAll('.column')) {
    if (stepOf.has(col)) continue;
    const excluded = new Set([...unitSet, ...stepOf.keys()]);
    const text = residualText(col, excluded);
    if (!text) continue;
    const heading = col.querySelector('h1, h2, h3, h4, h5, h6');
    raw.push({ kind: 'col', el: col, label: snippet(heading ? heading.textContent : text), visibleAt: visibleAt(col) });
  }
  // Display equations outside columns and fragments.
  for (const math of section.querySelectorAll(MATH_SELECTOR)) {
    if (math.parentElement?.closest(MATH_SELECTOR)) continue;
    if (math.closest('.column, .fragment')) continue;
    raw.push({ kind: 'math', el: math, label: snippet(math.textContent), visibleAt: visibleAt(math) });
  }
  for (const unit of units) {
    const unitFrame = visibleAt(unit);
    const inRStack = Boolean(unit.closest?.('.r-stack'));
    raw.push({ kind: 'fig', el: unit, label: figureLabel(unit, { frame: inRStack ? unitFrame : null }), visibleAt: unitFrame });
  }

  const before = (a, b) => (a.el === b.el ? 0 : (a.el.compareDocumentPosition(b.el) & 4 ? -1 : 1));
  raw.sort(before);
  const counters = {};
  const targets = [];
  for (const item of raw) {
    counters[item.kind] = (counters[item.kind] || 0) + 1;
    const id = item.kind === 'frag'
      ? `s${slideIndex}-frag-${item.step}`
      : `s${slideIndex}-${item.kind}-${counters[item.kind]}`;
    if (item.kind === 'fig') {
      const media = mediaWithin(item.el);
      let panels = [];
      if (media.length > 1) {
        panels = media.map((m, j) => {
          const fig = m.closest('figure');
          const cap = fig && fig !== item.el ? fig.querySelector('figcaption')?.textContent : null;
          return { label: snippet(cap || `panel ${j + 1}`), visibleAt: Math.max(item.visibleAt, visibleAt(m)) };
        });
      } else if (media.length === 1 && media[0].tagName.toLowerCase() === 'svg') {
        panels = stripPanels(media[0]).map(label => ({ label: snippet(label), visibleAt: item.visibleAt }));
      }
      if (panels.length) {
        panels.forEach((p, j) => targets.push({ id: `${id}-panel-${j + 1}`, kind: 'panel', figure: id, figureLabel: item.label, label: p.label, visibleAt: p.visibleAt }));
        continue;
      }
    }
    targets.push({ id, kind: { frag: 'fragment', col: 'column', math: 'equation', fig: 'figure' }[item.kind], label: item.label, visibleAt: item.visibleAt });
  }

  // Question prompts: what newly appears on frame f asks the room something.
  const prompts = {};
  const appearsOn = el => visibleAt(el);
  for (const el of section.querySelectorAll('.question, [data-question]')) {
    const f = appearsOn(el);
    prompts[f] ||= snippet(el.getAttribute('data-question') || el.textContent, 200);
  }
  for (const block of section.querySelectorAll('p, li')) {
    if (block.closest(IN_MATH)) continue;
    const text = norm(block.textContent);
    if (!text) continue;
    const f = appearsOn(block);
    if (prompts[f]) continue;
    if (/^(?:Q\.|Question\.|Q:)/.test(text)) prompts[f] = snippet(text, 200);
    else if (f < totalFrames && /\?\s*$/.test(text)) prompts[f] = snippet(text, 200);
  }
  return { targets, prompts };
}

/**
 * Per-slide inventory for a served deck: targets, question prompts and the
 * speaker-notes text (kept only to strip it from anything shown). Notes and
 * scripts are removed before anything is read.
 */
export function deckInventory(deckHtml, slides) {
  const { document } = new JSDOM(String(deckHtml || '')).window;
  const sections = slideSections(document);
  const byId = new Map(sections.filter(s => s.id).map(s => [s.id, s]));
  return slides.map((slide, i) => {
    const section = (slide.id && byId.get(slide.id)) || (sections.length === slides.length ? sections[i] : null);
    const base = {
      slideIndex: slide.index + 1,
      id: slide.id || '',
      title: slide.title,
      indexh: slide.indexh,
      indexv: slide.indexv,
      totalFrames: slide.frames,
    };
    if (!section) return { ...base, targets: [], prompts: {}, notes: [] };
    const notes = [];
    for (const n of section.querySelectorAll('aside.notes, .notes')) {
      const t = norm(n.textContent);
      if (t) notes.push(t);
      n.remove();
    }
    for (const n of section.querySelectorAll('script, style, template, noscript')) n.remove();
    return { ...base, ...slideInventory(section, { slideIndex: base.slideIndex, totalFrames: slide.frames }), notes };
  });
}

/** Drop any paragraph of captured text that is speaker-notes text. */
export function stripNotesText(text, notes) {
  if (!notes?.length) return text;
  return String(text || '').split(/\n{2,}/).filter(par => {
    const p = norm(par);
    if (!p) return true;
    return !notes.some(n => n === p || (p.length >= 8 && n.includes(p)));
  }).join('\n\n');
}

// ---------------------------------------------------------------------------
// The folded rehearsal document.
// ---------------------------------------------------------------------------

const mdEscape = text => String(text ?? '').replace(/[<>]/g, ch => (ch === '<' ? '&lt;' : '&gt;'));
const quoteBlock = text => String(text || '').split('\n').map(line => `  ${mdEscape(line)}`).join('\n').trimStart();

export function slideLink(rehearsal, slide) {
  const anchor = slide.id ? slide.id : `${slide.indexh}/${slide.indexv}`;
  const deckPath = String(rehearsal.deckFile).split('/').map(encodeURIComponent).join('/');
  return `/docs/${rehearsal.project}/${deckPath}#/${anchor}`;
}

function flagText(flag) {
  return typeof flag === 'string' ? flag : `${flag.target ? `\`${flag.target}\`: ` : ''}${flag.issue}`;
}

/** Folded markdown: open for any slide with a ⚠ flag or an attendee question/flag. */
export function renderRehearsalMarkdown(rehearsal, attendances = []) {
  const beatsBySlide = new Map();
  rehearsal.beats.forEach((beat, beatIndex) => {
    if (!beatsBySlide.has(beat.slideIndex)) beatsBySlide.set(beat.slideIndex, []);
    beatsBySlide.get(beat.slideIndex).push({ ...beat, beatIndex });
  });
  const responsesByBeat = new Map();
  for (const att of attendances) {
    for (const r of att.responses || []) {
      if (!responsesByBeat.has(r.beatIndex)) responsesByBeat.set(r.beatIndex, []);
      responsesByBeat.get(r.beatIndex).push({ ...r, attendee: att.attendee });
    }
  }
  const walked = rehearsal.slides.filter(s => beatsBySlide.has(s.slideIndex));
  const slideState = walked.map(slide => {
    const beats = beatsBySlide.get(slide.slideIndex);
    const flags = beats.flatMap(b => b.flag || []);
    const responses = beats.flatMap(b => responsesByBeat.get(b.beatIndex) || []);
    const raised = responses.filter(r => r.question || r.flag);
    return { slide, beats, flags, responses, raised, open: flags.length > 0 || raised.length > 0 };
  });
  const attendees = [...new Set(attendances.map(a => a.attendee))];
  const lines = [];
  lines.push(`# Rehearsal: ${mdEscape(rehearsal.deckTitle)} (${rehearsal.rehearsalId})`, '');
  lines.push(`- Project: \`${rehearsal.project}\` · deck \`${rehearsal.deckFile}\``);
  lines.push(`- Source revision: \`${rehearsal.sourceRevision}\` · build \`${rehearsal.buildId}\`${rehearsal.version ? ` · version \`${rehearsal.version}\`` : ''}`);
  lines.push(`- Presenter: ${mdEscape(rehearsal.presenter)} · started ${rehearsal.createdAt}${rehearsal.finishedAt ? ` · finished ${rehearsal.finishedAt}` : ''}${rehearsal.aborted ? ' · **stopped before the end of the range**' : ''}`);
  lines.push(`- Attendees: ${attendees.length ? attendees.map(mdEscape).join(', ') : 'none yet'}`);
  lines.push(`- ${walked.length} of ${rehearsal.slides.length} slides walked · ${rehearsal.beats.length} beats · ${slideState.reduce((n, s) => n + s.flags.length, 0)} ⚠ presenter flags · ${slideState.reduce((n, s) => n + s.raised.length, 0)} ✋ attendee questions or flags`);
  lines.push('');
  lines.push('## Open attention index', '');
  const attention = slideState.filter(s => s.open);
  if (!attention.length) lines.push('No slide has a ⚠ flag or an attendee question.');
  for (const s of attention) {
    const parts = [];
    if (s.flags.length) parts.push(`⚠ ${s.flags.length}`);
    if (s.raised.length) parts.push(`✋ ${s.raised.length}`);
    lines.push(`- [Slide ${s.slide.slideIndex}: ${mdEscape(s.slide.title)}](${slideLink(rehearsal, s.slide)}) — ${parts.join(' · ')}`);
  }
  lines.push('');
  lines.push('## Slides', '');
  for (const s of slideState) {
    const { slide, beats } = s;
    const marks = [s.flags.length ? `⚠ ${s.flags.length}` : null, s.raised.length ? `✋ ${s.raised.length}` : null].filter(Boolean).join(' · ');
    lines.push(s.open ? '<details open>' : '<details>');
    lines.push(`<summary><strong>Slide ${slide.slideIndex}: ${mdEscape(slide.title)}</strong>${marks ? ` · ${marks}` : ''}</summary>`, '');
    lines.push(`[Open slide ${slide.slideIndex}](${slideLink(rehearsal, slide)})`, '');
    const accounting = rehearsal.accounting?.[slide.slideIndex] || {};
    if (slide.targets.length) {
      lines.push('**Targets**', '');
      for (const t of slide.targets) {
        const a = accounting[t.id];
        const how = !a ? 'not accounted for'
          : a.how === 'pointed' ? `pointed (frame ${a.frame})`
            : a.how === 'dismissed' ? `dismissed (frame ${a.frame}): ${mdEscape(a.why)}`
              : `⚠ flagged (frame ${a.frame}): ${mdEscape(a.issue)}`;
        const what = t.kind === 'panel' ? `panel of ${mdEscape(t.figureLabel)}` : t.kind;
        lines.push(`- \`${t.id}\` ${what} “${mdEscape(t.label)}” — ${how}`);
      }
      lines.push('');
    }
    for (const beat of beats) {
      lines.push(`**Frame ${beat.frame}/${slide.totalFrames}**${beat.isQuestionPrompt ? ` · question prompt: “${mdEscape(beat.promptText)}”` : ''}`, '');
      lines.push(`- Spoken: ${quoteBlock(beat.say)}`);
      if (beat.point?.length) lines.push(`- Pointed: ${beat.point.map(id => `\`${id}\``).join(', ')}`);
      for (const d of beat.dismiss || []) lines.push(`- Dismissed ${d.targets.map(id => `\`${id}\``).join(', ')}: ${mdEscape(d.why)}`);
      for (const f of beat.flag || []) lines.push(`- ⚠ Flag: ${mdEscape(flagText(f))}`);
      for (const r of responsesByBeat.get(beat.beatIndex) || []) {
        if (r.answer) lines.push(`- [Attendee ${mdEscape(r.attendee)}] Prompt answer: ${quoteBlock(r.answer)}`);
        if (r.question) lines.push(`- [Attendee ${mdEscape(r.attendee)}] ✋ Question: ${quoteBlock(r.question)}`);
        if (r.flag) lines.push(`- [Attendee ${mdEscape(r.attendee)}] ⚠ Flag: ${quoteBlock(r.flag)}`);
      }
      lines.push('');
    }
    lines.push('</details>', '');
  }
  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
}

// ---------------------------------------------------------------------------
// Tools.
// ---------------------------------------------------------------------------

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,120}$/;
const PREWARM_BATCH = 3;
const text = t => ({ type: 'text', text: t });
const fail = t => ({ content: [text(t)], isError: true });

function slugify(value) {
  return String(value || 'deck').toLowerCase().replace(/\.[a-z]+$/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'deck';
}

function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

/** The state text and image for one captured (slide, frame) from a reader result. */
export function frameFromReadResult(result, { slideIndex, frame }) {
  if (result?.isError) throw new Error(result.content?.map(b => b.text).filter(Boolean).join('\n') || 'capture failed');
  const blocks = Array.isArray(result?.content) ? result.content : [];
  const header = new RegExp(`^Slide ${slideIndex} · frame ${frame}/`);
  for (let i = 0; i < blocks.length - 1; i++) {
    const b = blocks[i];
    if (b.type === 'text' && header.test(b.text) && blocks[i + 1]?.type === 'image') {
      const split = b.text.indexOf('\n\n');
      const body = split >= 0 ? b.text.slice(split + 2) : '';
      return { text: body.trim(), image: blocks[i + 1] };
    }
  }
  throw new Error(`capture returned no image for slide ${slideIndex} frame ${frame}`);
}

export function createDeckRehearsal({ reader, serverFetch, configDir, environment, publicUrl = () => '', caller = () => ({ id: null, name: null }), acceptPollIntervalMs = 200, acceptTimeoutMs = 30_000 }) {
  const envName = () => (typeof environment === 'function' ? environment() : environment) || 'testing';
  const stateDir = () => path.join(configDir, 'deck-rehearsals', envName());
  const rehearsalPath = id => path.join(stateDir(), `${id}.json`);
  const attendancePath = id => path.join(stateDir(), 'attendance', `${id}.json`);
  const prewarming = new Set();

  function loadRehearsal(id) {
    if (typeof id !== 'string' || !ID_PATTERN.test(id)) return { error: `rehearse: rehearsalId must be the id rehearse start returned; got ${JSON.stringify(id)}.` };
    const file = rehearsalPath(id);
    if (!fs.existsSync(file)) return { error: `rehearse: no rehearsal ${JSON.stringify(id)} on this box (looked in ${stateDir()}).` };
    return { rehearsal: JSON.parse(fs.readFileSync(file, 'utf8')) };
  }
  function saveRehearsal(r) {
    const { rehearsal: latest } = loadRehearsal(r.rehearsalId);
    if (latest) {
      if (
        latest.beats.length > r.beats.length
        || (latest.finishedAt && !r.finishedAt)
        || latest.cursor.pos > r.cursor.pos
        || (latest.cursor.pos === r.cursor.pos && latest.cursor.frame > r.cursor.frame)
      ) {
        return;
      }
    }
    const doc = r.document ?? latest?.document;
    const next = { ...r, ...(doc !== undefined ? { document: doc } : {}) };
    if (doc === undefined) delete next.document;
    else r.document = doc;
    writeJsonAtomic(rehearsalPath(r.rehearsalId), next);
  }
  // Filing awaits the server (the submission and the declaration), and the
  // presenter may step meanwhile. After filing, only the document record is
  // written onto the rehearsal as it now stands on disk, so no beat recorded
  // during the wait is lost.
  function saveDocument(r) {
    const { rehearsal: latest } = loadRehearsal(r.rehearsalId);
    writeJsonAtomic(rehearsalPath(r.rehearsalId), latest ? { ...latest, document: r.document } : r);
  }

  function loadAttendance(id) {
    if (typeof id !== 'string' || !ID_PATTERN.test(id)) return { error: `attend: attendanceId must be the id attend start returned; got ${JSON.stringify(id)}.` };
    const file = attendancePath(id);
    if (!fs.existsSync(file)) return { error: `attend: no attendance ${JSON.stringify(id)} on this box.` };
    return { attendance: JSON.parse(fs.readFileSync(file, 'utf8')) };
  }
  const saveAttendance = a => writeJsonAtomic(attendancePath(a.attendanceId), a);

  function attendancesFor(rehearsalId) {
    const dir = path.join(stateDir(), 'attendance');
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter(f => f.endsWith('.json'))
      .map(f => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return null; } })
      .filter(a => a && a.rehearsalId === rehearsalId && a.finishedAt)
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  }

  const slideOf = (r, slideIndex) => r.slides.find(s => s.slideIndex === slideIndex);
  const currentSlide = r => r.slides[r.cursor.pos];

  async function captureFrame(r, slideIndex, frame, { agentId } = {}) {
    // One walk per slide: every frame of the slide lands in the reader's
    // store, so the slide's later frames are store reads.
    const result = await reader.runDeckRead(r.project, {
      deckFile: r.deckFile, version: r.version || undefined, range: String(slideIndex),
      resolution: r.resolution, human: r.human || undefined, agentId: agentId || r.presenterId || undefined,
      pinRevision: true,
    });
    const view = frameFromReadResult(result, { slideIndex, frame });
    return { text: stripNotesText(view.text, slideOf(r, slideIndex)?.notes), image: view.image };
  }

  function prewarm(r, fromPos, { agentId } = {}) {
    const effectiveAgentId = agentId || r.presenterId || undefined;
    const key = `${r.rehearsalId}:${fromPos}`;
    if (prewarming.has(key)) return;
    prewarming.add(key);
    const pending = r.slides.slice(fromPos).map(s => s.slideIndex);
    (async () => {
      for (let i = 0; i < pending.length; i += PREWARM_BATCH) {
        const batch = pending.slice(i, i + PREWARM_BATCH);
        try {
          await reader.runDeckRead(r.project, {
            deckFile: r.deckFile, version: r.version || undefined, range: batch.join(','),
            resolution: r.resolution, human: r.human || undefined, agentId: effectiveAgentId,
            pinRevision: true,
          });
        } catch {
          // A step captures its own slide on demand; prewarming is only speed.
        }
      }
    })().catch(() => {});
  }

  function visibleTargets(slide, frame) {
    return slide.targets.filter(t => t.visibleAt <= frame);
  }

  function frameText(r, view) {
    const slide = currentSlide(r);
    const frame = r.cursor.frame;
    const accounting = r.accounting[slide.slideIndex] || {};
    const shown = visibleTargets(slide, frame);
    const unaccounted = shown.filter(t => !accounting[t.id]);
    const prompt = slide.prompts?.[frame];
    const rangeNote = r.slides.length !== r.deckSlideCount ? ` (${r.cursor.pos + 1} of ${r.slides.length} in this rehearsal)` : '';
    const lines = [
      `Rehearsal ${r.rehearsalId} · ${r.project} · ${r.deckFile}${r.version ? ` · version ${r.version}` : ''}`,
      `Slide ${slide.slideIndex}/${r.deckSlideCount}${rangeNote} · Frame ${frame}/${slide.totalFrames} · ${slide.title} · ref ${fragmentRef({ slideIndex: slide.slideIndex, slideId: slide.id, frame })}`,
      ...(prompt ? [`Question prompt on this frame: “${prompt}” (attendees must answer it before the next reveal).`] : []),
      '',
      'On screen:',
      view.text || '(no measured text on this frame)',
      '',
    ];
    if (shown.length) {
      lines.push(`Targets on this slide so far (${shown.length}; ${shown.length - unaccounted.length} accounted for, ${unaccounted.length} not):`);
      for (const t of shown) {
        const a = accounting[t.id];
        const status = !a ? 'not accounted for' : a.how === 'pointed' ? `pointed (frame ${a.frame})` : a.how === 'dismissed' ? `dismissed (frame ${a.frame})` : `⚠ flagged (frame ${a.frame})`;
        const what = t.kind === 'panel' ? `panel of “${t.figureLabel}”` : t.kind;
        lines.push(`- ${t.id} [${what}] “${t.label}” — ${status}`);
      }
    } else {
      lines.push('Targets on this slide so far: none (say the frame; nothing needs pointing at).');
    }
    if (frame === slide.totalFrames) {
      lines.push('', 'This is the last frame of the slide: the step that leaves it is refused until every target above is pointed at, dismissed with a reason, or flagged ⚠.');
    }
    lines.push('',
      `Next: rehearse({ action: "step", rehearsalId: "${r.rehearsalId}", say: "<what you say aloud on this frame>", point: [<target ids>], dismiss: [{ targets: [...], why: "..." }], flag: [{ target: "<id>", issue: "..." } or "<issue>"] })`,
      'Speak only from what the slides so far have shown — do not invent spoken narrative transitions to bridge silent visual jumps. Where the slide does not support what you would need to say, flag it ⚠ rather than supplying the missing definition or explanation yourself. Always flag ⚠ when (a) a single click makes more than one uncoupled visual change in a plot (e.g. changing coordinates/layout AND adding new marks, or introducing unintroduced visual elements), or (b) picture and math advance without visible words or a .step-cue on screen supporting what changed.');
    return lines.join('\n');
  }

  async function presentCurrent(r, prefix = null) {
    const slide = currentSlide(r);
    let view;
    try {
      view = await captureFrame(r, slide.slideIndex, r.cursor.frame);
    } catch (e) {
      return fail(`${prefix ? `${prefix}\n` : ''}rehearse: capturing slide ${slide.slideIndex} frame ${r.cursor.frame} failed: ${e.message}\nThe rehearsal is saved at this frame; rehearse({ action: "status", rehearsalId: "${r.rehearsalId}" }) captures it again.`);
    }
    let prevView = null;
    if (r.cursor.frame > 1) {
      try {
        prevView = await captureFrame(r, slide.slideIndex, r.cursor.frame - 1);
      } catch {
        prevView = null;
      }
    }
    r.currentView = { slideIndex: slide.slideIndex, frame: r.cursor.frame, text: view.text };
    const { rehearsal: latest } = loadRehearsal(r.rehearsalId);
    if (
      latest
      && !latest.finishedAt
      && latest.beats.length === r.beats.length
      && latest.cursor.pos === r.cursor.pos
      && latest.cursor.frame === r.cursor.frame
    ) {
      writeJsonAtomic(rehearsalPath(r.rehearsalId), { ...latest, currentView: r.currentView });
    }
    const header = text(`${prefix ? `${prefix}\n\n` : ''}${frameText(r, view)}`);
    if (prevView?.image) {
      return {
        content: [
          header,
          text(`Previous frame (Frame ${r.cursor.frame - 1}):`),
          prevView.image,
          text(`Current frame (Frame ${r.cursor.frame}):`),
          view.image,
        ],
      };
    }
    return { content: [header, view.image] };
  }

  // ---- filing ----

  async function fileDocument(r) {
    let latest = loadRehearsal(r.rehearsalId).rehearsal || r;
    let markdown = renderRehearsalMarkdown(latest, attendancesFor(r.rehearsalId));
    const projectFile = `rehearsals/${r.rehearsalId}.md`;
    const base = String(publicUrl() || '').replace(/\/$/, '');
    const docUrl = `${base}/docs/${r.project}/rehearsals/${r.rehearsalId}.html`;
    const appUrl = `${base}/?project=${encodeURIComponent(r.project)}`;
    if (r.fileToProject === false) {
      const markdownPath = path.join(stateDir(), `${r.rehearsalId}.md`);
      fs.writeFileSync(markdownPath, markdown);
      r.document = { markdownPath, projectFile: null, contentSha: sha256Hex(markdown), writtenAt: new Date().toISOString() };
      return { markdownPath, projectFile: null, docUrl: null, appUrl: null };
    }
    const projectApi = `/api/projects/${encodeURIComponent(r.project)}`;
    // The accepted head and this file's text at exactly that head (null when
    // the head does not hold it). `source-files` lists paths as strings.
    const readAccepted = async () => {
      const tree = await serverFetch(`${projectApi}/source-files`);
      const head = tree?.sourceRevision || null;
      const present = Boolean(head) && Array.isArray(tree?.files) && tree.files.includes(projectFile);
      if (!present) return { head, text: null };
      // Raw text: a file whose body happens to parse as JSON is still text.
      const res = await serverFetch(`${projectApi}/source/${encodeURIComponent(projectFile)}?revision=${encodeURIComponent(head)}`, { raw: true });
      if (!res.ok) throw new Error(`reading ${projectFile} at ${head} failed: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
      return { head, text: await res.text() };
    };
    // `/source-room/files` answers 202 once the proposal is submitted to the
    // publication queue (even when its body already names the proposed
    // revision SHA). Declaring before the publication worker advances the
    // accepted head finds nothing in `/source-files`, so always wait for the
    // accepted head to carry this exact text.
    const awaitAccepted = async (previous, expectedMarkdown) => {
      const started = Date.now();
      let lastHead = null;
      while (Date.now() - started < acceptTimeoutMs) {
        const { head, text } = await readAccepted();
        lastHead = head;
        if (text === expectedMarkdown) return head;
        if (text !== null && text !== previous) {
          throw new Error(`${projectFile} in ${r.project} was changed by someone else while this tool's write was queued (accepted revision ${head}); it was not overwritten`);
        }
        await new Promise(res => setTimeout(res, acceptPollIntervalMs));
      }
      throw new Error(`${projectFile} was submitted to ${r.project} but had not reached the accepted source after ${Date.now() - started} ms (last accepted revision ${lastHead || 'none'}; possibly rejected as stale)`);
    };
    // Each attempt reads the accepted head and the file's text at exactly that
    // head, runs the no-clobber checks on that text, and submits against that
    // head. A 409 means the head moved (possibly a person editing the file), so
    // the next attempt reads again before writing anything.
    let revision = null;
    let lastError = null;
    let knownDoc = latest.document ?? r.document;
    for (let attempt = 0; attempt < 3 && !revision; attempt++) {
      latest = loadRehearsal(r.rehearsalId).rehearsal || r;
      markdown = renderRehearsalMarkdown(latest, attendancesFor(r.rehearsalId));
      knownDoc = latest.document ?? r.document;
      const { head, text: current } = await readAccepted();
      if (current !== null && current !== markdown) {
        if (knownDoc?.contentSha === undefined) {
          throw new Error(`${projectFile} already exists in ${r.project} and was not written by this rehearsal; it was not overwritten`);
        }
        if (sha256Hex(current) !== knownDoc.contentSha) {
          throw new Error(`${projectFile} in ${r.project} has changed since this tool last wrote it (someone edited it); it was not overwritten`);
        }
      }
      if (current === markdown) {
        revision = head;
        break;
      }
      let submitted;
      try {
        submitted = await serverFetch(`${projectApi}/source-room/files`, {
          method: 'POST',
          body: { files: [{ path: projectFile, content: markdown, encoding: 'utf8' }], expectedRevision: head, editedBy: r.presenterId || 'rehearse' },
          timeoutMs: 60_000,
        });
        if (!submitted?.ok) throw new Error(submitted?.error || 'submission not accepted');
      } catch (e) {
        lastError = e;
        if (e.status !== 409) break;
        continue;
      }
      revision = await awaitAccepted(current, markdown);
    }
    if (!revision) throw new Error(`submitting ${projectFile} to ${r.project} failed: ${lastError?.message || 'no attempt was accepted'}`);
    let declared = Boolean(knownDoc?.declared);
    r.document = { markdownPath: null, projectFile, contentSha: sha256Hex(markdown), revision, declared, writtenAt: new Date().toISOString() };
    saveDocument(r);
    let declareError = null;
    if (!declared) {
      try {
        const filed = await serverFetch(`/api/projects/${encodeURIComponent(r.project)}/parts`, {
          method: 'POST',
          body: { sourcePath: projectFile, title: `Rehearsal: ${r.deckTitle} (${r.rehearsalId})` },
          timeoutMs: 150_000,
        });
        declared = filed?.ok === true;
        if (!declared) declareError = filed?.error || 'declaration not accepted';
      } catch (e) {
        declareError = e.message;
      }
      r.document = { ...r.document, declared, writtenAt: new Date().toISOString() };
      saveDocument(r);
    }
    return { markdownPath: null, projectFile, docUrl, appUrl, revision, declareError };
  }

  function summaryOf(r) {
    const flags = r.beats.reduce((n, b) => n + (b.flag?.length || 0), 0);
    const walked = new Set(r.beats.map(b => b.slideIndex)).size;
    return `${walked} of ${r.slides.length} slides, ${r.beats.length} beats, ${flags} ⚠ flags`;
  }

  async function finishRehearsal(r, { abort = false } = {}) {
    const done = r.cursor.pos >= r.slides.length;
    if (!done && !r.finishedAt && !abort) {
      const remaining = r.slides.slice(r.cursor.pos).map(s => s.slideIndex);
      return fail(`rehearse finish: slides ${remaining.join(', ')} are not walked yet (now at slide ${currentSlide(r).slideIndex} frame ${r.cursor.frame}). Step through them, or finish with abort: true to file what was walked.`);
    }
    if (!r.finishedAt) {
      r.finishedAt = new Date().toISOString();
      r.aborted = !done;
    }
    saveRehearsal(r);
    let filed;
    try {
      filed = await fileDocument(r);
    } catch (e) {
      return fail(`rehearse finish: the rehearsal is complete and saved, but its document was not filed: ${e.message}. rehearse({ action: "finish", rehearsalId: "${r.rehearsalId}" }) retries.`);
    }
    saveDocument(r);
    const result = { rehearsalId: r.rehearsalId, project: r.project, ...filed, summary: summaryOf(r) };
    const lines = [
      `Rehearsal ${r.rehearsalId} finished: ${result.summary}${r.aborted ? ' (stopped before the end of the range)' : ''}.`,
      filed.projectFile ? `Filed as ${filed.projectFile} in ${r.project}: ${filed.docUrl}` : `Written to ${filed.markdownPath} (not filed into the project).`,
      ...(filed.declareError ? [`The file is in the project's source, but declaring it as a project document failed: ${filed.declareError}`] : []),
      ...(filed.projectFile ? [`Agents read it with ref({ project: "${r.project}", file: "${filed.projectFile}" }) and annotations({ project: "${r.project}", file: "${filed.projectFile}" }).`] : []),
      `Attendees replay it with attend({ action: "start", rehearsalId: "${r.rehearsalId}" }).`,
    ];
    return { content: [text(`${lines.join('\n')}\n\n${JSON.stringify(result, null, 2)}`)] };
  }

  // ---- rehearse ----

  async function rehearseStart(args) {
    const project = args?.project;
    if (!project) return fail('rehearse start: `project` is required.');
    const resolution = args.resolution ?? 'half';
    if (!['half', 'full'].includes(resolution)) return fail(`rehearse start: resolution must be "half" or "full"; got ${JSON.stringify(resolution)}.`);
    let resolved;
    try {
      resolved = await reader.resolveDeckForRead(project, { deckFile: args.file ?? args.deckFile, version: args.version, pinRevision: true });
    } catch (e) {
      return fail(`rehearse start: ${e.message}`);
    }
    const refused = captureRefusal({ projectName: project, pageEntry: resolved.pageEntry });
    if (refused) return fail(`rehearse start: ${refused}`);
    const unsupported = unsupportedIdentity({ sourceRevision: resolved.sourceRevision, buildId: resolved.buildId });
    if (unsupported) return fail(`rehearse start: cannot rehearse deck "${resolved.deckFile}" in "${project}": ${unsupported}`);
    let wanted = resolved.slides;
    if (args.range !== undefined) {
      let numbers;
      try { numbers = parseSlideRange(args.range); } catch (e) { return fail(`rehearse start: ${e.message}`); }
      const missing = numbers.filter(n => n > resolved.slides.length);
      if (!numbers.length) return fail('rehearse start: range selects no slides; pass a 1-based range like "1-12".');
      if (missing.length) return fail(`rehearse start: slides not in this deck: ${missing.join(', ')} (deck has ${resolved.slides.length}).`);
      wanted = numbers.map(n => resolved.slides[n - 1]);
    }
    const inventory = deckInventory(resolved.deckHtml, wanted);
    const who = caller() || {};
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 13);
    const rehearsalId = `${slugify(path.posix.basename(resolved.deckFile))}-${stamp}-${randomBytes(2).toString('hex')}`;
    const r = {
      rehearsalId,
      env: envName(),
      project,
      deckFile: resolved.deckFile,
      deckTitle: resolved.pageEntry?.title || resolved.slides[0]?.title || resolved.deckFile,
      sourceFile: resolved.sourceFile,
      sourceRevision: resolved.sourceRevision,
      buildId: resolved.buildId,
      version: resolved.version || null,
      resolution,
      human: typeof args.human === 'string' && args.human.trim() ? args.human.trim() : null,
      fileToProject: args.fileToProject !== false,
      presenter: who.name || who.id || 'unknown presenter',
      presenterId: who.id || null,
      createdAt: new Date().toISOString(),
      deckSlideCount: resolved.slides.length,
      slides: inventory,
      cursor: { pos: 0, frame: 1 },
      beats: [],
      accounting: {},
    };
    saveRehearsal(r);
    const shown = await presentCurrent(r, `Rehearsal ${rehearsalId} started: ${r.slides.length} slide(s), ${r.slides.reduce((n, s) => n + s.totalFrames, 0)} frames, resolution ${resolution}.`);
    prewarm(r, 1);
    return shown;
  }

  function normalizeStep(args, slide, frame) {
    const say = typeof args.say === 'string' ? args.say.trim() : '';
    if (!say) return { error: 'rehearse step: `say` is required: the words you say aloud on this frame.' };
    const shown = visibleTargets(slide, frame);
    const valid = new Set(shown.map(t => t.id));
    const unknown = [];
    const checkIds = ids => ids.forEach(id => { if (!valid.has(id)) unknown.push(id); });
    if (args.point !== undefined && !Array.isArray(args.point)) return { error: 'rehearse step: `point` must be an array of target ids.' };
    const point = (args.point || []).map(String);
    checkIds(point);
    if (args.dismiss !== undefined && !Array.isArray(args.dismiss)) return { error: 'rehearse step: `dismiss` must be an array of { targets, why }.' };
    const dismiss = [];
    for (const d of args.dismiss || []) {
      const targets = Array.isArray(d?.targets) ? d.targets.map(String) : [];
      const why = typeof d?.why === 'string' ? d.why.trim() : '';
      if (!targets.length || !why) return { error: 'rehearse step: each dismiss needs a nonempty `targets` list and a nonempty `why`.' };
      checkIds(targets);
      dismiss.push({ targets, why });
    }
    if (args.flag !== undefined && !Array.isArray(args.flag)) return { error: 'rehearse step: `flag` must be an array of issues (strings or { target, issue }).' };
    const flag = [];
    for (const f of args.flag || []) {
      if (typeof f === 'string') {
        if (!f.trim()) return { error: 'rehearse step: a flag must say what the issue is.' };
        flag.push(f.trim());
        continue;
      }
      const issue = typeof f?.issue === 'string' ? f.issue.trim() : '';
      if (!issue) return { error: 'rehearse step: each flag needs a nonempty `issue`.' };
      if (f.target !== undefined) checkIds([String(f.target)]);
      flag.push(f.target !== undefined ? { target: String(f.target), issue } : { issue });
    }
    if (unknown.length) {
      return { error: `rehearse step: ${[...new Set(unknown)].join(', ')} ${unknown.length === 1 ? 'is' : 'are'} not a target on screen. Targets on screen now: ${shown.length ? shown.map(t => t.id).join(', ') : 'none'}.` };
    }
    return { say, point, dismiss, flag };
  }

  async function rehearseStep(args) {
    const { rehearsal: r, error } = loadRehearsal(args?.rehearsalId);
    if (error) return fail(error);
    if (r.cursor.pos >= r.slides.length || r.finishedAt) return fail(`rehearse step: rehearsal ${r.rehearsalId} is finished. rehearse({ action: "finish", rehearsalId: "${r.rehearsalId}" }) returns its document.`);
    const slide = currentSlide(r);
    const frame = r.cursor.frame;
    const step = normalizeStep(args, slide, frame);
    if (step.error) return fail(step.error);
    const prior = r.accounting[slide.slideIndex] || {};
    const accounting = { ...prior };
    for (const id of step.point) accounting[id] ||= { how: 'pointed', frame };
    for (const d of step.dismiss) for (const id of d.targets) accounting[id] ||= { how: 'dismissed', frame, why: d.why };
    for (const f of step.flag) if (typeof f !== 'string' && f.target) accounting[f.target] ||= { how: 'flagged', frame, issue: f.issue };
    if (frame >= slide.totalFrames) {
      const open = slide.targets.filter(t => !accounting[t.id]);
      if (open.length) {
        return fail(`rehearse step refused: slide ${slide.slideIndex} “${slide.title}” cannot be left with targets nobody accounted for:\n${open.map(t => `- ${t.id} [${t.kind === 'panel' ? `panel of “${t.figureLabel}”` : t.kind}] “${t.label}”`).join('\n')}\nPoint at each while you say it, dismiss them with a reason (dismiss: [{ targets: [...], why: "..." }]), or flag them ⚠ (flag: [{ target: "<id>", issue: "..." }]); then send this step again with your words. Nothing was recorded.`);
      }
    }
    const prompt = slide.prompts?.[frame] || null;
    r.beats.push({
      slideIndex: slide.slideIndex, frame, totalFrames: slide.totalFrames, title: slide.title, slideId: slide.id,
      say: step.say, point: step.point, dismiss: step.dismiss, flag: step.flag,
      isQuestionPrompt: Boolean(prompt), promptText: prompt,
      visibleText: r.currentView?.slideIndex === slide.slideIndex && r.currentView?.frame === frame ? r.currentView.text : null,
      at: new Date().toISOString(),
    });
    r.accounting[slide.slideIndex] = accounting;
    if (frame < slide.totalFrames) {
      r.cursor = { pos: r.cursor.pos, frame: frame + 1 };
    } else {
      r.cursor = { pos: r.cursor.pos + 1, frame: 1 };
    }
    r.currentView = null;
    saveRehearsal(r);
    if (r.cursor.pos >= r.slides.length) return finishRehearsal(r);
    if (r.cursor.frame === 1) prewarm(r, r.cursor.pos + 1);
    return presentCurrent(r, `Recorded slide ${slide.slideIndex} frame ${frame}.`);
  }

  async function rehearseStatus(args) {
    const { rehearsal: r, error } = loadRehearsal(args?.rehearsalId);
    if (error) return fail(error);
    const flags = r.beats.flatMap(b => (b.flag || []).map(f => `- slide ${b.slideIndex} frame ${b.frame}: ${flagText(f)}`));
    const head = [
      `Rehearsal ${r.rehearsalId}: ${summaryOf(r)} so far${r.finishedAt ? ' · finished' : ''}.`,
      flags.length ? `⚠ flags so far:\n${flags.join('\n')}` : '⚠ flags so far: none.',
      ...(r.document ? [`Document: ${r.document.projectFile ? `${r.document.projectFile} in ${r.project}` : r.document.markdownPath}`] : []),
    ].join('\n');
    if (r.cursor.pos >= r.slides.length) return { content: [text(head)] };
    return presentCurrent(r, head);
  }

  async function rehearse(args) {
    switch (args?.action) {
      case 'start': return rehearseStart(args);
      case 'step': return rehearseStep(args);
      case 'status': return rehearseStatus(args);
      case 'finish': {
        const { rehearsal: r, error } = loadRehearsal(args?.rehearsalId);
        if (error) return fail(error);
        return finishRehearsal(r, { abort: args.abort === true });
      }
      default: return fail('rehearse: action must be one of "start", "step", "status", "finish".');
    }
  }

  // ---- attend ----

  async function beatView(r, beatIndex, a) {
    const beat = r.beats[beatIndex];
    const capture = await captureFrame(r, beat.slideIndex, beat.frame, { agentId: a?.attendeeId });
    return { text: beat.visibleText ?? capture.text, image: capture.image };
  }

  function beatText(r, a, beat, view) {
    const slide = slideOf(r, beat.slideIndex);
    const lines = [
      `Attendance ${a.attendanceId} · rehearsal ${r.rehearsalId} · ${r.project} · ${r.deckFile}`,
      `Beat ${a.cursor + 1}/${r.beats.length} · Slide ${beat.slideIndex} · Frame ${beat.frame}/${beat.totalFrames} · ${beat.title}`,
      '',
      'On screen:',
      view.text || '(no measured text on this frame)',
      '',
      `Presenter (${r.presenter}) says: ${beat.say}`,
    ];
    const labels = new Map((slide?.targets || []).map(t => [t.id, t.label]));
    if (beat.point?.length) lines.push(`Points at: ${beat.point.map(id => `${id} “${labels.get(id) || ''}”`).join(', ')}`);
    for (const d of beat.dismiss || []) lines.push(`Passes over ${d.targets.join(', ')}: ${d.why}`);
    for (const f of beat.flag || []) lines.push(`Presenter ⚠ flag: ${flagText(f)}`);
    lines.push('');
    if (beat.isQuestionPrompt) {
      lines.push(`QUESTION PROMPT: “${beat.promptText}”. Answer it before the next reveal: attend({ action: "step", attendanceId: "${a.attendanceId}", answer: "<your answer, in your own words>" }).`);
    } else {
      lines.push(`Next: attend({ action: "step", attendanceId: "${a.attendanceId}", pass: true }) to keep watching, or add question: "..." (a hand raised now: a symbol or term not introduced so far, a plot mark nobody keyed, words the slide does not support, a reveal that does not match its prompt) or flag: "...".`);
    }
    lines.push('Respond from what this rehearsal has shown so far, not from what you already know.');
    return lines.join('\n');
  }

  async function presentBeat(r, a, prefix = null) {
    const beat = r.beats[a.cursor];
    let view;
    try {
      view = await beatView(r, a.cursor, a);
    } catch (e) {
      return fail(`${prefix ? `${prefix}\n` : ''}attend: capturing beat ${a.cursor + 1} (slide ${beat.slideIndex} frame ${beat.frame}) failed: ${e.message}\nattend({ action: "status", attendanceId: "${a.attendanceId}" }) captures it again.`);
    }
    return { content: [text(`${prefix ? `${prefix}\n\n` : ''}${beatText(r, a, beat, view)}`), view.image] };
  }

  async function finishAttendance(a, r, { abort = false } = {}) {
    if (a.cursor < r.beats.length && !a.finishedAt && !abort) {
      return fail(`attend finish: beats ${a.cursor + 1}–${r.beats.length} are not watched yet. Step through them, or finish with abort: true.`);
    }
    if (!a.finishedAt) {
      a.finishedAt = new Date().toISOString();
      a.aborted = a.cursor < r.beats.length;
      saveAttendance(a);
    }
    const questions = a.responses.filter(x => x.question).length;
    const answers = a.responses.filter(x => x.answer).length;
    const flags = a.responses.filter(x => x.flag).length;
    let filedLine;
    try {
      const filed = await fileDocument(r);
      saveDocument(r);
      filedLine = filed.projectFile
        ? `Merged into ${filed.projectFile} in ${r.project}: ${filed.docUrl}${filed.declareError ? ` (declaring it as a project document failed: ${filed.declareError})` : ''}`
        : `Merged into ${filed.markdownPath}.`;
    } catch (e) {
      return fail(`attend finish: attendance saved, but merging it into the rehearsal document failed: ${e.message}. attend({ action: "finish", attendanceId: "${a.attendanceId}" }) retries.`);
    }
    return { content: [text(`Attendance ${a.attendanceId} by ${a.attendee} finished${a.aborted ? ' early' : ''}: ${a.responses.length} beats answered, ${answers} prompt answers, ${questions} questions, ${flags} flags.\n${filedLine}`)] };
  }

  async function attendStart(args) {
    const { rehearsal: r, error } = loadRehearsal(args?.rehearsalId);
    if (error) return fail(error.replace(/^rehearse:/, 'attend:'));
    if (!r.beats.length) return fail(`attend start: rehearsal ${r.rehearsalId} has no recorded beats yet.`);
    const who = caller() || {};
    const attendee = typeof args.attendee === 'string' && args.attendee.trim() ? args.attendee.trim() : (who.name || who.id || 'attendee');
    const a = {
      attendanceId: `${r.rehearsalId.slice(0, 80)}-att-${randomBytes(3).toString('hex')}`,
      rehearsalId: r.rehearsalId,
      attendee,
      attendeeId: who.id || null,
      createdAt: new Date().toISOString(),
      cursor: 0,
      responses: [],
    };
    saveAttendance(a);
    const shown = await presentBeat(r, a, `Attendance ${a.attendanceId} started: ${r.beats.length} beats recorded by ${r.presenter}${r.finishedAt ? '' : ' (the rehearsal is still in progress; you can watch what is recorded)'}.`);
    prewarm(r, 0, { agentId: a.attendeeId });
    return shown;
  }

  async function attendStep(args) {
    const { attendance: a, error } = loadAttendance(args?.attendanceId);
    if (error) return fail(error);
    const { rehearsal: r, error: rError } = loadRehearsal(a.rehearsalId);
    if (rError) return fail(rError);
    if (a.finishedAt) return finishAttendance(a, r);
    if (a.cursor >= r.beats.length) {
      if (!r.finishedAt) {
        return { content: [text(`Attendance ${a.attendanceId}: you have watched every beat recorded so far (${r.beats.length}); the rehearsal is still in progress. attend({ action: "status", attendanceId: "${a.attendanceId}" }) shows later beats once they are recorded, and attend finish merges your responses.`)] };
      }
      return finishAttendance(a, r);
    }
    const beat = r.beats[a.cursor];
    const clean = v => (typeof v === 'string' ? v.trim() : '');
    const answer = clean(args.answer);
    const question = clean(args.question);
    const flag = clean(args.flag);
    if (beat.isQuestionPrompt && !answer) {
      return fail(`attend step refused: beat ${a.cursor + 1} is a question prompt (“${beat.promptText}”). Answer it with answer: "..." before the next reveal${args.pass === true ? '; pass is not an answer' : ''}.`);
    }
    a.responses.push({
      beatIndex: a.cursor, slideIndex: beat.slideIndex, frame: beat.frame,
      ...(answer ? { answer } : {}), ...(question ? { question } : {}), ...(flag ? { flag } : {}),
      pass: !answer && !question && !flag, at: new Date().toISOString(),
    });
    a.cursor += 1;
    saveAttendance(a);
    if (a.cursor >= r.beats.length) {
      if (!r.finishedAt) return { content: [text(`Attendance ${a.attendanceId}: you have watched every beat recorded so far (${r.beats.length}); the rehearsal is still in progress. attend({ action: "status", attendanceId: "${a.attendanceId}" }) shows later beats once they are recorded, and attend finish merges your responses.`)] };
      return finishAttendance(a, r);
    }
    return presentBeat(r, a, `Recorded beat ${a.cursor}.`);
  }

  async function attend(args) {
    switch (args?.action) {
      case 'start': return attendStart(args);
      case 'step': return attendStep(args);
      case 'status': {
        const { attendance: a, error } = loadAttendance(args?.attendanceId);
        if (error) return fail(error);
        const { rehearsal: r, error: rError } = loadRehearsal(a.rehearsalId);
        if (rError) return fail(rError);
        const head = `Attendance ${a.attendanceId} by ${a.attendee}: beat ${Math.min(a.cursor + 1, r.beats.length)} of ${r.beats.length}${a.finishedAt ? ' · finished' : ''}; ${a.responses.filter(x => x.question).length} questions, ${a.responses.filter(x => x.answer).length} prompt answers.`;
        if (a.finishedAt || a.cursor >= r.beats.length) return { content: [text(head)] };
        return presentBeat(r, a, head);
      }
      case 'finish': {
        const { attendance: a, error } = loadAttendance(args?.attendanceId);
        if (error) return fail(error);
        const { rehearsal: r, error: rError } = loadRehearsal(a.rehearsalId);
        if (rError) return fail(rError);
        return finishAttendance(a, r, { abort: args.abort === true });
      }
      default: return fail('attend: action must be one of "start", "step", "status", "finish".');
    }
  }

  return { rehearse, attend, stateDir };
}
