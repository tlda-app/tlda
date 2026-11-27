#!/usr/bin/env node
// Chosen-depth editing, checked on the built page.
//
// Against a running tlda server, this opens one span of a TeX project at a
// chosen depth (the outline routes), applies new text through the
// revision-checked source transaction, waits for the server's own LaTeX build
// of that revision, and reads the page the reader sees: the served SVG page
// (`/docs/<project>/<texBase>-page-<n>.svg`, drawn by dvisvgm) that the build's
// source map places the changed line on. It then undoes the change and reads
// the page again.
//
// Verdict, on the page's glyph text (letters and digits only, NFKC, lowercase):
//   - the page before the apply shows the opened text;
//   - the page after the apply differs from it, and shows the new text, in
//     order inside the changed part of the page;
//   - the page after the undo is identical to the page before.
// A failure names which of those did not hold and carries the page text the
// check compared, so the report is the evidence.
//
// The helpers below are pure and unit-tested (chosen-depth-built-page.test.mjs);
// `run` is the part that needs a server with TeX (and, for the outline's prose
// levels, spaCy). `node scripts/chosen-depth-built-page.mjs --help` prints the
// arguments.

import { pathToFileURL } from 'node:url'
import { realpathSync } from 'node:fs'

// ---------- page text ----------

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name) => {
    if (name[0] === '#') return String.fromCodePoint(name[1].toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10))
    return ENTITIES[name.toLowerCase()] ?? whole
  })
}

/**
 * The glyph text of a dvisvgm page, in drawing order: the character data of
 * every <text> element and its <tspan>s. dvisvgm positions words rather than
 * writing spaces, so the result has none to rely on.
 */
export function svgPageText(svg) {
  let out = ''
  for (const element of String(svg).match(/<text\b[\s\S]*?<\/text>/g) || []) {
    for (const [, data] of element.matchAll(/>([^<]*)</g)) out += decodeEntities(data)
  }
  return out
}

/** Letters and digits only, NFKC (so a ﬁ ligature is "fi" and µ is μ), lowercase. */
export function glyphKey(text) {
  return String(text).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
}

// ---------- what TeX source shows ----------

const GREEK = {
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ϵ', varepsilon: 'ε', zeta: 'ζ', eta: 'η',
  theta: 'θ', vartheta: 'ϑ', iota: 'ι', kappa: 'κ', lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π',
  varpi: 'ϖ', rho: 'ρ', varrho: 'ϱ', sigma: 'σ', varsigma: 'ς', tau: 'τ', upsilon: 'υ', phi: 'ϕ',
  varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω', Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ',
  Xi: 'Ξ', Pi: 'Π', Sigma: 'Σ', Upsilon: 'Υ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω', ell: 'ℓ',
}
// Operators TeX typesets as their own name.
const NAMED_OPERATORS = new Set(['sin', 'cos', 'tan', 'cot', 'sec', 'csc', 'log', 'ln', 'exp', 'lim', 'liminf', 'limsup',
  'max', 'min', 'sup', 'inf', 'det', 'dim', 'ker', 'deg', 'gcd', 'arg', 'Pr', 'arcsin', 'arccos', 'arctan', 'sinh', 'cosh', 'tanh'])
// Commands whose argument is a key, not printed text (a reference prints a number this cannot know).
const KEY_ARGUMENT = /\\(?:label|ref|eqref|cref|Cref|autoref|pageref|cite|citep|citet|nocite|input|include|includegraphics|begin|end)\*?(?:\[[^\]]*\])?\{[^{}]*\}/g

/**
 * The glyph key a TeX fragment should produce on the page: control words that
 * print nothing are dropped, Greek letters and named operators become what
 * they print, a reference or label key is dropped, and markup characters
 * (braces, ^, _, $, &, ~) carry no glyph. Approximate by design: a glyph the
 * fonts print for a command this does not know is simply absent here, which
 * the in-order check tolerates.
 */
export function texGlyphKey(tex) {
  let s = String(tex)
    .replace(/(?<!\\)%.*$/gm, '')
    .replace(KEY_ARGUMENT, '')
  s = s.replace(/\\([A-Za-z]+)\*?/g, (whole, word) => (GREEK[word] ? GREEK[word] : NAMED_OPERATORS.has(word) ? word : ' '))
  s = s.replace(/\\./g, ' ')
  return glyphKey(s)
}

// ---------- where the change is ----------

/** 1-based line of a UTF-16 offset in `text`. */
export function lineAt(text, offset) {
  let line = 1
  for (let i = 0; i < offset && i < text.length; i++) if (text.charCodeAt(i) === 10) line++
  return line
}

/**
 * The page the build's source map puts `file`:`line` on. The map lists, per
 * page, the source lines synctex recorded there; a line it does not list
 * (a blank line, the middle of a paragraph) falls to the nearest recorded line
 * before it in the same file.
 */
export function pageForLine(sourceMap, file, line) {
  let best = null
  for (const [page, entries] of Object.entries(sourceMap?.pages || {})) {
    for (const entry of entries || []) {
      if (!(entry.file === file || entry.file.endsWith(`/${file}`) || file.endsWith(`/${entry.file}`))) continue
      if (entry.line > line) continue
      if (!best || entry.line > best.line || (entry.line === best.line && Number(page) < best.page)) best = { page: Number(page), line: entry.line }
    }
  }
  return best
}

// ---------- the verdict ----------

function isSubsequence(needle, haystack) {
  let i = 0
  for (const c of haystack) if (c === needle[i]) i++
  return i === needle.length
}

/** The common prefix and suffix of two glyph keys, and the part of each between them. */
export function changedPart(before, after) {
  let prefix = 0
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix++
  let suffix = 0
  while (suffix < before.length - prefix && suffix < after.length - prefix
    && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix++
  return { prefix, suffix, before: before.slice(prefix, before.length - suffix), after: after.slice(prefix, after.length - suffix) }
}

/**
 * Does the page show `tex`? 'exact' when its glyph key appears contiguously
 * (or `within` a given window, contiguously); 'in-order' when its glyphs
 * appear in order inside the window (math whose glyph order or set differs
 * from the source's); otherwise null.
 */
export function shows(pageKey, tex, window = null) {
  const want = texGlyphKey(tex)
  if (!want) return { shown: 'nothing-to-show', want }
  const region = window ? pageKey.slice(window.start, window.end) : pageKey
  if (region.includes(want)) return { shown: 'exact', want }
  if (isSubsequence(want, region)) return { shown: 'in-order', want }
  return { shown: null, want }
}

/**
 * The verdict for one apply-and-undo, from the three page texts.
 * `oldText` and `newText` are the opened span's TeX before and after.
 */
export function judgeBuiltPage({ before, after, undone, oldText, newText }) {
  const keys = { before: glyphKey(before), after: glyphKey(after), undone: undone == null ? null : glyphKey(undone) }
  const failures = []
  const opened = shows(keys.before, oldText)
  if (!opened.shown) failures.push(`the page before the apply does not show the opened text (wanted ${JSON.stringify(opened.want)} in ${JSON.stringify(keys.before)})`)
  if (keys.after === keys.before) failures.push('the page after the apply is identical to the page before it')
  const part = changedPart(keys.before, keys.after)
  // The new text may share glyphs with what it replaced; widen the changed
  // part by the new text's length on each side so those still count.
  const reach = texGlyphKey(newText).length
  const window = { start: Math.max(0, part.prefix - reach), end: keys.after.length - part.suffix + reach }
  const applied = shows(keys.after, newText, window)
  if (!applied.shown && keys.after !== keys.before) failures.push(`the changed part of the page does not show the new text (wanted ${JSON.stringify(applied.want)} in order within ${JSON.stringify(keys.after.slice(window.start, window.end))})`)
  if (keys.undone !== null && keys.undone !== keys.before) {
    const undo = changedPart(keys.before, keys.undone)
    failures.push(`the page after the undo differs from the page before the apply (before ${JSON.stringify(undo.before)}, after undo ${JSON.stringify(undo.after)}, at glyph ${undo.prefix})`)
  }
  return {
    ok: failures.length === 0,
    failures,
    opened: opened.shown,
    applied: applied.shown,
    changed: { before: part.before, after: part.after, at: part.prefix },
    undone: keys.undone === null ? 'not run' : keys.undone === keys.before ? 'identical' : 'differs',
  }
}

// ---------- the run against a server ----------

export const USAGE = `usage: node scripts/chosen-depth-built-page.mjs --project <name> --span <L:C-L:C> --open '<json>' --text '<new tex>' [options]

  --server <url>     the tlda server (default http://localhost:5176)
  --token <token>    a read/write token, sent as a Bearer header (or TLDA_TOKEN)
  --project <name>   a TeX project whose server builds it with LaTeX
  --file <path>      the source file the span is in (default: the project's first document)
  --span L:C-L:C     the span to extract, as "Extract to outline" sends it:
                     1-based lines, 0-based columns
  --open <json>      the opened token, as POST outline-apply takes it, e.g.
                     '{"paragraph":0,"sentence":0}' or '{"row":0,"part":"summand","link":2,"summand":1}'
                     (for a display, "leaf" may be omitted: the outline's first display is used)
  --text <tex>       the opened token's new text
  --no-undo          leave the change applied
  --timeout <s>      how long to wait for each build (default 300)

Prints one JSON report; exits 0 when the verdict holds, 1 when it does not,
2 when the run could not reach a verdict (the report says where it stopped).`

export function parseArgs(argv) {
  const out = { server: 'http://localhost:5176', token: process.env.TLDA_TOKEN || null, undo: true, timeout: 300 }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const value = () => {
      const v = argv[++i]
      if (v === undefined) throw new Error(`${a} needs a value`)
      return v
    }
    if (a === '--help' || a === '-h') out.help = true
    else if (a === '--server') out.server = value().replace(/\/$/, '')
    else if (a === '--token') out.token = value()
    else if (a === '--project') out.project = value()
    else if (a === '--file') out.file = value()
    else if (a === '--span') {
      const v = value()
      const m = /^(\d+):(\d+)-(\d+):(\d+)$/.exec(v)
      if (!m) throw new Error(`--span must be L:C-L:C, not ${JSON.stringify(v)}`)
      out.span = { startLine: +m[1], startCol: +m[2], endLine: +m[3], endCol: +m[4] }
    } else if (a === '--open') {
      const v = value()
      try { out.open = JSON.parse(v) } catch (e) { throw new Error(`--open is not JSON (${e.message}): ${v}`) }
    } else if (a === '--text') out.text = value()
    else if (a === '--no-undo') out.undo = false
    else if (a === '--timeout') out.timeout = Number(value())
    else throw new Error(`unknown argument ${JSON.stringify(a)}\n\n${USAGE}`)
  }
  if (!out.help) {
    for (const key of ['project', 'span', 'open', 'text']) if (out[key] === undefined) throw new Error(`--${key} is required\n\n${USAGE}`)
    if (!Number.isFinite(out.timeout) || out.timeout <= 0) throw new Error('--timeout must be a positive number of seconds')
  }
  return out
}

class Stop extends Error {
  constructor(step, message, detail = {}) { super(message); this.step = step; this.detail = detail }
}

export async function run(options, { fetchImpl = globalThis.fetch, sleep = ms => new Promise(r => setTimeout(r, ms)), log = () => {} } = {}) {
  const report = { server: options.server, project: options.project, steps: [] }
  const step = (name, detail) => { report.steps.push({ step: name, ...detail }); log(`${name}: ${JSON.stringify(detail)}`) }
  const headers = { 'content-type': 'application/json', ...(options.token ? { authorization: `Bearer ${options.token}` } : {}) }
  const api = `${options.server}/api/projects/${encodeURIComponent(options.project)}`
  const call = async (name, url, init = {}) => {
    let r
    try {
      r = await fetchImpl(url, { ...init, headers: { ...headers, ...(init.headers || {}) } })
    } catch (error) {
      throw new Stop(name, `${init.method || 'GET'} ${url} could not be sent: ${error.cause?.code || error.cause?.message || error.message}`)
    }
    const type = r.headers.get('content-type') || ''
    const body = type.includes('json') ? await r.json().catch(() => null) : await r.text()
    if (!r.ok) throw new Stop(name, `${init.method || 'GET'} ${url.replace(options.server, '')} answered ${r.status}`, { status: r.status, body })
    return body
  }
  const post = (name, path, body) => call(name, `${api}${path}`, { method: 'POST', body: JSON.stringify(body) })

  // Wait until the server's latest accepted revision is `revision` and its build has settled.
  const settled = async (name, revision) => {
    const deadline = Date.now() + options.timeout * 1000
    let status = null
    while (Date.now() < deadline) {
      status = await call(name, `${api}/build/status`)
      if (status.sourceRevision === revision && status.status !== 'building' && !status.queued) {
        if (status.status !== 'success') throw new Stop(name, `the build of ${revision} ended ${status.status}`, { status: status.status, phase: status.phase, errors: status.errors })
        return status
      }
      await sleep(2000)
    }
    throw new Stop(name, `the build of ${revision} did not settle within ${options.timeout} s`, { last: status && { status: status.status, sourceRevision: status.sourceRevision, queued: status.queued, phase: status.phase } })
  }
  const pageText = async (name, texBase, file, line) => {
    const map = await call(name, `${options.server}/docs/${encodeURIComponent(options.project)}/${encodeURIComponent(texBase)}-source-map.json`)
    const place = pageForLine(map, file, line)
    if (!place) throw new Stop(name, `the source map lists no line of ${file} at or before line ${line}`, { pages: Object.keys(map?.pages || {}) })
    const svg = await call(name, `${options.server}/docs/${encodeURIComponent(options.project)}/${encodeURIComponent(texBase)}-page-${place.page}.svg`)
    return { page: place.page, mappedLine: place.line, text: svgPageText(svg) }
  }

  try {
    const project = await call('project', api)
    const roots = (project.targets || []).map(t => t.texBase).filter(Boolean)
    const sp = options.span
    const fileQuery = options.file ? `&file=${encodeURIComponent(options.file)}` : ''
    const extracted = await call('extract', `${api}/outline?startLine=${sp.startLine}&startCol=${sp.startCol}&endLine=${sp.endLine}&endCol=${sp.endCol}${fileQuery}`)
    if (!extracted.slug) throw new Stop('extract', 'the outline was returned without a token model (no slug)', { extracted })
    const model = await call('model', `${api}/outline-model?slug=${encodeURIComponent(extracted.slug)}`)
    const file = model.file
    const texBase = roots[0] || String(file).replace(/\.tex$/, '').split('/').pop()
    const open = { ...options.open }
    if (open.row !== undefined && open.leaf === undefined) {
      if (!model.displays?.length) throw new Stop('model', 'the outline has no display to open a row of')
      open.leaf = model.displays[0].leaf
    }
    step('extract', { slug: extracted.slug, file, texBase, revision: model.revision, open })

    await settled('build-before', model.revision)
    const preview = await post('preview', '/outline-apply', { slug: extracted.slug, open, text: options.text, mode: 'preview', expectedRevision: model.revision })
    const source = await call('source', `${api}/source/${encodeURIComponent(file)}?revision=${encodeURIComponent(model.revision)}`)
    const line = lineAt(typeof source === 'string' ? source : String(source?.content ?? ''), preview.span.start)
    const before = await pageText('page-before', texBase, file, line)
    step('before', { line, page: before.page, mappedLine: before.mappedLine, opened: preview.before })

    const applied = await post('apply', '/outline-apply', { slug: extracted.slug, open, text: options.text, mode: 'apply', expectedRevision: model.revision })
    // The apply answer's top-level `revision` is the revision it was pinned to
    // (server/routes/projects.mjs spreads its own fields over the submission's);
    // the revision the apply wrote is the one its undo is pinned to.
    const appliedRevision = applied.undo?.expectedRevision
    if (typeof appliedRevision !== 'string') throw new Stop('apply', 'the apply answer carries no undo.expectedRevision, so the revision it wrote is unknown', { applied })
    await settled('build-after', appliedRevision)
    const after = await pageText('page-after', texBase, file, line)
    step('after', { revision: appliedRevision, page: after.page })

    let undone = null
    if (options.undo) {
      const reverted = await post('undo', '/outline-apply', { undo: applied.undo, mode: 'apply' })
      await settled('build-undo', reverted.revision)
      undone = await pageText('page-undo', texBase, file, line)
      step('undo', { revision: reverted.revision, page: undone.page })
    }
    const verdict = judgeBuiltPage({ before: before.text, after: after.text, undone: undone?.text ?? null, oldText: preview.before, newText: options.text })
    return { ...report, verdict, pages: { before: before.text, after: after.text, undone: undone?.text ?? null }, exit: verdict.ok ? 0 : 1 }
  } catch (error) {
    if (!(error instanceof Stop)) throw error
    return { ...report, stopped: { step: error.step, error: error.message, ...error.detail }, exit: 2 }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  let options
  try { options = parseArgs(process.argv.slice(2)) } catch (e) { console.error(e.message); process.exit(2) }
  if (options.help) { console.log(USAGE); process.exit(0) }
  const report = await run(options, { log: line => console.error(line) })
  console.log(JSON.stringify(report, null, 2))
  process.exit(report.exit)
}
