// The built-page check's parts that need no server: reading a dvisvgm page's
// glyph text, what TeX source should show, the source map's page for a line,
// the verdict, and the run's flow against a recorded server. One test builds
// the synthetic paper with latex and dvisvgm (the flags server/lib/ensure.mjs
// uses) and is skipped, saying why, where those are missing.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { svgPageText, glyphKey, texGlyphKey, pageForLine, lineAt, changedPart, judgeBuiltPage, parseArgs, run } from './chosen-depth-built-page.mjs'
import { CHOSEN_DEPTH_PAPER, CHAIN } from '../server/lib/outline/chosen-depth-paper.fixture.mjs'

test('svgPageText reads text and tspan character data in order, decoding entities', () => {
  const svg = `<svg><text class='f5' x='1' y='2'>W<tspan x='3'>e</tspan><tspan x='4'>bound</tspan></text><path d='M0'/>
    <text x='5' y='6'>a&amp;b&#x2212;c&lt;</text></svg>`
  assert.equal(svgPageText(svg), 'Webounda&b−c<')
  assert.equal(glyphKey('Theﬁrst-order µ (1)'), 'thefirstorderμ1')
})

test('texGlyphKey: prose keeps its letters; math drops markup, keeps Greek and named operators; keys and comments print nothing', () => {
  assert.equal(texGlyphKey('We bound the bias first.'), 'weboundthebiasfirst')
  assert.equal(texGlyphKey("\\tfrac{h^2}{2}\\mu_2(K) f''(x)"), 'h22μ2kfx')
  assert.equal(texGlyphKey('\\label{eq:bias} \\mathbb{E}[\\hat f(x)] - f(x)'), 'efxfx')
  assert.equal(texGlyphKey('\\sin x + \\int_0^1 g % a note'), 'sinx01g')
  assert.equal(texGlyphKey('see \\eqref{eq:bias} and \\emph{this}'), 'seeandthis')
  assert.equal(texGlyphKey('100\\% sure'), '100sure')
})

test('pageForLine: an exact line, else the nearest recorded line before it in the same file', () => {
  const map = { pages: { 1: [{ file: 'main.tex', line: 5, y: 1 }, { file: 'main.tex', line: 9, y: 2 }], 2: [{ file: 'main.tex', line: 14, y: 1 }, { file: 'sec/a.tex', line: 3, y: 2 }] } }
  assert.deepEqual(pageForLine(map, 'main.tex', 9), { page: 1, line: 9 })
  assert.deepEqual(pageForLine(map, 'main.tex', 12), { page: 1, line: 9 })
  assert.deepEqual(pageForLine(map, 'main.tex', 20), { page: 2, line: 14 })
  assert.deepEqual(pageForLine(map, 'sec/a.tex', 7), { page: 2, line: 3 })
  assert.equal(pageForLine(map, 'main.tex', 2), null)
  assert.equal(lineAt('a\nb\nc', 4), 3)
  assert.deepEqual(changedPart('abcXYdef', 'abcZdef'), { prefix: 3, suffix: 3, before: 'XY', after: 'Z' })
})

const tools = (() => {
  try { execFileSync('latex', ['--version'], { stdio: 'ignore' }); execFileSync('dvisvgm', ['--version'], { stdio: 'ignore' }); return null } catch { return 'latex and dvisvgm are needed to build the synthetic paper' }
})()

// Page 1 of the paper as the server's build draws it: latex to DVI, then dvisvgm.
function builtPage(tex) {
  const dir = mkdtempSync(join(tmpdir(), 'chosen-depth-page-'))
  try {
    writeFileSync(join(dir, 'main.tex'), tex)
    try {
      execFileSync('latex', ['-interaction=nonstopmode', '-halt-on-error', '-synctex=1', 'main.tex'], { cwd: dir, stdio: 'pipe' })
    } catch (error) {
      const log = readFileSync(join(dir, 'main.log'), 'utf8')
      throw new Error(`latex failed: ${log.split('\n').filter(l => l.startsWith('!')).join('; ') || error.message}`)
    }
    execFileSync('dvisvgm', ['--page=1', '--font-format=woff2', '--bbox=papersize', '--linkmark=none', '--output=p1.svg', 'main.dvi'], { cwd: dir, stdio: 'pipe' })
    return svgPageText(readFileSync(join(dir, 'p1.svg'), 'utf8'))
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

test('on the synthetic paper built with latex and dvisvgm: a sentence and a summand edit show on the page, and undo restores it; the counterfactuals fail', { skip: tools || false }, () => {
  const src = CHOSEN_DEPTH_PAPER['main.tex']
  const before = builtPage(src)
  const sentence = 'We bound the bias of the local estimator before turning to its variance.'
  const term = "\\tfrac{h^2}{2} f''(x)\\int u^2K(u)\\,du"
  assert.ok(src.includes(term) && src.includes(sentence))

  for (const [oldText, newText, kind] of [[sentence, 'We bound the bias first.', 'exact'], [term, "\\tfrac{h^2}{2}\\mu_2(K) f''(x)", 'exact'], [CHAIN[4], 'o(h^3)', 'exact']]) {
    const after = builtPage(src.replace(oldText, newText))
    const verdict = judgeBuiltPage({ before, after, undone: builtPage(src), oldText, newText })
    assert.equal(verdict.ok, true, `${newText}: ${verdict.failures.join('; ')}`)
    assert.equal(verdict.applied, kind, newText)
    assert.equal(verdict.undone, 'identical')

    // Counterfactuals: the build did not pick the change up; it shows other text; undo did not restore.
    assert.match(judgeBuiltPage({ before, after: before, undone: before, oldText, newText }).failures.join('\n'), /identical to the page before/)
    const wrong = builtPage(src.replace(oldText, 'Something else entirely.'))
    assert.match(judgeBuiltPage({ before, after: wrong, undone: before, oldText, newText }).failures.join('\n'), /does not show the new text/)
    assert.match(judgeBuiltPage({ before, after, undone: after, oldText, newText }).failures.join('\n'), /after the undo differs/)
  }
})

test('parseArgs: required arguments, the span and the open spec', () => {
  const o = parseArgs(['--project', 'p', '--span', '6:0-11:14', '--open', '{"paragraph":0}', '--text', 'x'])
  assert.deepEqual(o.span, { startLine: 6, startCol: 0, endLine: 11, endCol: 14 })
  assert.deepEqual(o.open, { paragraph: 0 })
  assert.equal(o.undo, true)
  assert.throws(() => parseArgs(['--project', 'p']), /--span is required/)
  assert.throws(() => parseArgs(['--project', 'p', '--span', '6-11', '--open', '{}', '--text', 'x']), /--span must be L:C-L:C/)
  assert.throws(() => parseArgs(['--bogus']), /unknown argument "--bogus"/)
})

// A recorded server: the routes the run calls, answering from a script of revisions.
function recordedServer({ pages, buildEnds = 'success', settleAfter = 1 }) {
  const calls = []
  let head = 'r0'
  let polls = 0
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url)
    const path = u.pathname
    calls.push(`${init.method || 'GET'} ${path}`)
    if (path === '/api/projects/p') return json({ targets: [{ texBase: 'main' }] })
    if (path === '/api/projects/p/outline') return json({ slug: 's1' })
    if (path === '/api/projects/p/outline-model') return json({ file: 'main.tex', revision: 'r0', displays: [{ leaf: 'l9' }] })
    if (path === '/api/projects/p/build/status') {
      polls++
      const settled = polls % (settleAfter + 1) === 0 || settleAfter === 0
      return json({ sourceRevision: head, status: settled ? (head === 'r0' ? 'success' : buildEnds) : 'building', queued: false })
    }
    if (path === '/api/projects/p/source/main.tex') return new Response('a\nb\nThe old text.\n', { headers: { 'content-type': 'text/plain' } })
    if (path === '/api/projects/p/outline-apply') {
      const body = JSON.parse(init.body)
      if (body.mode === 'preview') return json({ span: { start: 4, end: 17 }, before: 'The old text.' })
      if (body.undo) { head = 'r2'; return json({ ok: true, revision: 'r2' }, 202) }
      // As the real route answers: its own `revision` (the pin) over the submission's.
      head = 'r1'
      return json({ ok: true, revision: body.expectedRevision, undo: { file: 'main.tex', expectedRevision: 'r1' } }, 202)
    }
    if (path === '/docs/p/main-source-map.json') return json({ pages: { 1: [{ file: 'main.tex', line: 1, y: 1 }] } })
    if (path === '/docs/p/main-page-1.svg') return new Response(`<svg><text>${pages[head]}</text></svg>`, { headers: { 'content-type': 'image/svg+xml' } })
    return json({ error: `unrecorded ${path}` }, 404)
  }
  return { fetchImpl, calls }
}
const options = { server: 'http://server.test', project: 'p', span: { startLine: 3, startCol: 0, endLine: 3, endCol: 13 }, open: { row: 0, part: 'rhs' }, text: 'The new text.', undo: true, timeout: 5 }
const sleep = async () => {}

test('run: extract, wait for each build, read the mapped page before, after and after undo, and judge', async () => {
  const { fetchImpl, calls } = recordedServer({ pages: { r0: 'Header The old text. Footer', r1: 'Header The new text. Footer', r2: 'Header The old text. Footer' } })
  const report = await run(options, { fetchImpl, sleep })
  assert.equal(report.exit, 0, JSON.stringify(report))
  assert.equal(report.verdict.applied, 'exact')
  assert.equal(report.steps[0].open.leaf, 'l9', 'a row with no leaf opens the outline\'s first display')
  assert.equal(report.steps[1].line, 3)
  assert.deepEqual(calls.filter(c => c.startsWith('POST')), ['POST /api/projects/p/outline-apply', 'POST /api/projects/p/outline-apply', 'POST /api/projects/p/outline-apply'])
})

test('run: a page that never shows the change is a failed verdict (exit 1); a failed build stops the run (exit 2) at the step it reached', async () => {
  const stale = await run(options, { fetchImpl: recordedServer({ pages: { r0: 'The old text.', r1: 'The old text.', r2: 'The old text.' } }).fetchImpl, sleep })
  assert.equal(stale.exit, 1)
  assert.match(stale.verdict.failures.join('\n'), /identical to the page before/)
  const broken = await run(options, { fetchImpl: recordedServer({ pages: { r0: 'The old text.' }, buildEnds: 'error' }).fetchImpl, sleep })
  assert.equal(broken.exit, 2)
  assert.equal(broken.stopped.step, 'build-after')
  assert.match(broken.stopped.error, /the build of r1 ended error/)
  const slow = await run({ ...options, timeout: 0.001 }, { fetchImpl: recordedServer({ pages: { r0: 'x' }, settleAfter: 1e9 }).fetchImpl, sleep: () => new Promise(r => setTimeout(r, 5)) })
  assert.equal(slow.exit, 2)
  assert.match(slow.stopped.error, /did not settle within/)
  const unreachable = await run(options, { fetchImpl: async () => { throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }) }, sleep })
  assert.deepEqual([unreachable.exit, unreachable.stopped.step], [2, 'project'])
  assert.match(unreachable.stopped.error, /GET http:\/\/server\.test\/api\/projects\/p could not be sent: ECONNREFUSED/)
})
