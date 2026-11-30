import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import test from 'node:test'
import { PAPER_SNAPSHOT_FILE, pageReading, stagePaperSnapshot } from '../cli/lib/publish-paper-snapshot.mjs'

const sha = text => createHash('sha256').update(text).digest('hex')
const revision = 'b'.repeat(40), input = 'c'.repeat(40)
const lean = '-- ---- \\ref{lem:x} (statement) ----\n-- > A sentence, as in \\Cref{sec:only}.\ntheorem t : True := trivial\n'

function server({ lean: served = lean, revisions = [revision, revision], extra = {}, secondInput = input, endLine = 3, buildDuring = null, mappings = null, supplement = false } = {}) {
  const entry = { path: 'checks/main/reading.lean', sha256: sha(lean), label: 'lem:x', part: '(statement)', startLine: 1, endLine,
    file: 'main.tex', paperSha256: 'd'.repeat(64), paperLine: 2, y: 10, anchor: 'lemma.1', status: 'matched',
    ...(mappings ? { check: { status: 'checked', name: 't', mappings } } : {}) }
  const svgFor = (page, pageInput) => {
    const reading = { project: 'paper', root: 'main.tex', target: 'main', page, revision, sourceRevision: revision, input: pageInput, dvi: 'e'.repeat(64), entries: [{ ...entry, label: `lem:${page}` }] }
    return `<svg viewBox="0 0 612 792"><metadata id="tlda-lean-reading">${JSON.stringify(reading).replaceAll('&', '&amp;').replaceAll('<', '&lt;')}</metadata><text>page</text></svg>`
  }
  const records = revisions.map(sourceRevision => ({ name: 'paper', title: 'Paper', mainFile: 'main.tex', format: 'svg', pages: 2,
    targets: [{ texBase: 'main', mainFile: 'main.tex', pages: 2, internal: { builder: 'private' } },
      ...(supplement ? [{ texBase: 'supp', mainFile: 'supp.tex', pages: 1 }] : [])], sourceFormat: 'tex', renderer: 'latex', documentFormat: 'paged',
    buildStatus: 'success', sourceRevision, lastBuild: '2026-11-26T10:00:00.000Z', builtSaves: [{ private: 'not published' }], directory: '/private/path' }))
  const routes = {
    // Fields a build records beyond the reader's page list, nested ones included.
    '/docs/paper/document-manifest.json': JSON.stringify({ version: 1, kind: 'tlda-document', source: { format: 'tex', root: 'main.tex' }, sourceMapping: 'synctex', internal: '/private/build',
      pages: [{ file: 'main-page-1.svg', width: 612, height: 792, text: 'private extraction' }, { file: 'main-page-2.svg', width: 612, height: 792 },
        ...(supplement ? [{ file: 'supp-page-1.svg', width: 612, height: 792 }] : [])],
      view: { kind: 'svg-pages', capabilities: { sourceMapping: true } } }),
    '/docs/paper/main-page-1.svg': svgFor(1, input),
    '/docs/paper/main-page-2.svg': svgFor(2, secondInput),
    '/docs/paper/main.pdf': '%PDF-1.5 fixture',
    '/docs/paper/supp-page-1.svg': '<svg viewBox="0 0 612 792"><text>the supplement</text></svg>',
    '/docs/paper/supp.pdf': '%PDF-1.5 supplement',
    '/docs/paper/supp-theorem-map.json': '{}',
    // The build's theorem map: one cited label with a cleveref record, one
    // without, and an uncited label whose details must not be published.
    '/docs/paper/main-theorem-map.json': JSON.stringify({
      'lem:1': { label: 'lem:1', type: 'lem', number: '1', page: 1, cref: 'lemma', file: 'main.tex', line: 9 },
      'lem:2': { label: 'lem:2', type: 'lem', number: '2', page: 2, file: 'main.tex', line: 12 },
      'sec:only': { label: 'sec:only', type: 'sec', number: '2', page: 2, cref: 'section', file: 'main.tex', line: 4 },
      'thm:private': { label: 'thm:private', type: 'thm', number: '3', page: 2, cref: 'theorem', crefName: 'Secret', file: 'main.tex', line: 20 },
    }),
    [`/api/projects/paper/history/shadow/source?version=${revision}&file=checks%2Fmain%2Freading.lean`]: JSON.stringify({ project: 'paper', version: revision, sourceRevision: revision, input, file: 'checks/main/reading.lean', content: served }),
    ...extra,
  }
  const requested = []
  let reads = 0
  let landed = null
  const fetchImpl = async url => {
    const path = url.replace('http://server', '')
    requested.push(path)
    if (path === '/api/projects/paper') return new Response(JSON.stringify(landed || records[Math.min(reads++, records.length - 1)]))
    // A build lands while this file is read: every later read of the project
    // record sees it.
    if (buildDuring && path === buildDuring.path) landed = buildDuring.record
    return path in routes ? new Response(routes[path]) : new Response('missing', { status: 404 })
  }
  return { fetchImpl, requested }
}

function dist() {
  const dir = mkdtempSync(join(tmpdir(), 'paper-dist-'))
  mkdirSync(join(dir, 'assets'))
  writeFileSync(join(dir, 'classroom.html'), '<html><head><script type="module" src="/assets/classroom-a1.js"></script></head><body></body></html>')
  writeFileSync(join(dir, 'index.html'), '<script type="module" src="/assets/app-b2.js"></script>')
  // Vite's preload list names its chunks from the build root.
  writeFileSync(join(dir, 'assets', 'classroom-a1.js'), 'import "./shared-c3.js"; const deps = ["assets/lazy-e5.js"]; reader')
  writeFileSync(join(dir, 'assets', 'lazy-e5.js'), 'the preloaded chunk')
  writeFileSync(join(dir, 'assets', 'shared-c3.js'), 'url("font-d4.woff2")')
  writeFileSync(join(dir, 'assets', 'font-d4.woff2'), 'font')
  writeFileSync(join(dir, 'assets', 'app-b2.js'), 'the writing app')
  writeFileSync(join(dir, 'assets', 'classroom-a1.js.map'), 'map')
  // Built files that share a name with reached ones but sit elsewhere.
  mkdirSync(join(dir, 'assets', 'old'))
  writeFileSync(join(dir, 'assets', 'old', 'shared-c3.js'), 'an unrelated build file')
  // The same reference read against the naming file's directory: other bytes.
  mkdirSync(join(dir, 'assets', 'assets'))
  writeFileSync(join(dir, 'assets', 'assets', 'lazy-e5.js'), 'unrelated bytes at the directory-relative path')
  mkdirSync(join(dir, 'legacy'))
  writeFileSync(join(dir, 'legacy', 'font-d4.woff2'), 'an unrelated font')
  return dir
}

const files = root => {
  const out = []
  const walk = dir => { for (const entry of readdirSync(dir, { withFileTypes: true })) { const path = join(dir, entry.name); if (entry.isDirectory()) walk(path); else out.push(relative(root, path)) } }
  walk(root)
  return out.sort()
}

test('stages exactly the pages, PDF, cited Lean source, manifests and reader shell', async t => {
  const distDir = dist()
  const { fetchImpl, requested } = server()
  const parent = mkdtempSync(join(tmpdir(), 'paper-into-'))
  const { staging, snapshot } = await stagePaperSnapshot({ serverUrl: 'http://server', project: 'paper', revision, basePath: '/papers/paper/x/', distDir, fetchImpl, into: join(parent, 'snapshot') })
  t.after(() => { rmSync(parent, { recursive: true, force: true }); rmSync(distDir, { recursive: true, force: true }) })
  assert.deepEqual(readdirSync(parent), ['snapshot'], 'the complete snapshot lands at --into')
  assert.deepEqual(files(staging), ['app.html', 'assets/classroom-a1.js', 'assets/font-d4.woff2', 'assets/lazy-e5.js', 'assets/shared-c3.js', 'document-manifest.json',
    'main-page-1.svg', 'main-page-2.svg', 'main.pdf', 'manifest.json', 'page-info.json', PAPER_SNAPSHOT_FILE, 'references.json', 'source/checks/main/reading.lean', 'upstream.json'])
  assert.deepEqual(JSON.parse(readFileSync(join(staging, 'upstream.json'), 'utf8')), [], 'no other project is staged unless named')
  assert.deepEqual(JSON.parse(readFileSync(join(staging, 'references.json'), 'utf8')), {
    'lem:1': { page: 1, name: 'Lemma 1' }, 'lem:2': { page: 2 }, 'sec:only': { page: 2, name: 'Section 2' },
  }, 'cited labels and labels the Lean refers to: their page, and what \\Cref prints where cleveref names them; nothing for uncited, unreferred labels')
  assert.equal(readFileSync(join(staging, 'source/checks/main/reading.lean'), 'utf8'), lean)
  assert.equal(readFileSync(join(staging, 'assets/lazy-e5.js'), 'utf8'), 'the preloaded chunk', 'the build-root chunk, not the directory-relative one')
  const manifest = JSON.parse(readFileSync(join(staging, 'manifest.json'), 'utf8'))
  assert.deepEqual(JSON.parse(readFileSync(join(staging, 'document-manifest.json'), 'utf8')), { version: 1, kind: 'tlda-document',
    pages: [{ file: 'main-page-1.svg', width: 612, height: 792 }, { file: 'main-page-2.svg', width: 612, height: 792 }], view: { kind: 'svg-pages' } }, 'only the page list and view kind')
  assert.deepEqual(manifest.documents.paper, { name: 'paper', title: 'Paper', format: 'svg', sourceFormat: 'tex', renderer: 'latex', documentFormat: 'paged',
    pages: 2, targets: [{ texBase: 'main', pages: 2 }], sourceRevision: revision }, 'only explicitly published fields, nested ones included')
  const shell = readFileSync(join(staging, 'app.html'), 'utf8')
  assert.match(shell, /"publication":"paper"/)
  assert.match(shell, /"pages":"files"/)
  assert.match(shell, /src="\/papers\/paper\/x\/assets\/classroom-a1\.js"/)
  assert.equal(snapshot.files.find(file => file.path === 'main.pdf').sha256, sha('%PDF-1.5 fixture'))
  assert.equal(snapshot.rootSha256, sha(JSON.stringify(snapshot.files)))
  assert.equal(requested.filter(path => path.includes('/history/shadow/source')).length, 1, 'one published file for the path both pages cite, read once')
  assert.deepEqual(requested.filter(path => !path.startsWith('/docs/') && path !== '/api/projects/paper' && !path.includes('/history/shadow/source')), [])
})

test('refuses a revision the server is not serving, a moved revision and a Lean file that differs from the citation', async () => {
  const distDir = dist()
  try {
    await assert.rejects(stagePaperSnapshot({ serverUrl: 'http://server', project: 'paper', revision: 'a'.repeat(40), basePath: '/p/', distDir, fetchImpl: server().fetchImpl }), /serves revision b{40}.*not the requested a{40}/)
    await assert.rejects(stagePaperSnapshot({ serverUrl: 'http://server', project: 'paper', revision, basePath: '/p/', distDir, fetchImpl: server({ revisions: [revision, 'f'.repeat(40)] }).fetchImpl }), /moved from b{40} to f{40} while staging/)
    await assert.rejects(stagePaperSnapshot({ serverUrl: 'http://server', project: 'paper', revision, basePath: '/p/', distDir, fetchImpl: server({ lean: lean + '-- changed\n' }).fetchImpl }), /has SHA-256 .* but the paper cites/)
    await assert.rejects(stagePaperSnapshot({ serverUrl: 'http://server', project: 'paper', revision, basePath: '/p/', distDir, fetchImpl: server({ secondInput: '9'.repeat(40) }).fetchImpl }),
      /checks\/main\/reading\.lean is cited as input c{40} .*main-page-1\.svg lem:1.* and as input 9{40} .*main-page-2\.svg lem:2/, 'two producers of one path refuse; neither is kept')
    await assert.rejects(stagePaperSnapshot({ serverUrl: 'http://server', project: 'paper', revision, basePath: '/p/', distDir, fetchImpl: server({ endLine: 4 }).fetchImpl }),
      /main-page-1\.svg lem:1 cites lines 1–4 of checks\/main\/reading\.lean, which has 3 lines; nothing staged/, 'a range past the file is a build fault')
  } finally { rmSync(distDir, { recursive: true, force: true }) }
})

test('refuses a preload the build root does not hold, even when the directory-relative path exists', async () => {
  const distDir = dist()
  try {
    rmSync(join(distDir, 'assets', 'lazy-e5.js'))
    // Pages, PDF and source are written before the shell step refuses; an
    // explicit destination must still hold nothing afterwards.
    const parent = mkdtempSync(join(tmpdir(), 'paper-into-'))
    const into = join(parent, 'snapshot')
    try {
      await assert.rejects(stagePaperSnapshot({ serverUrl: 'http://server', project: 'paper', revision, basePath: '/p/', distDir, into, fetchImpl: server().fetchImpl }),
        /assets\/classroom-a1\.js preloads assets\/lazy-e5\.js, which the build root does not hold/)
      assert.deepEqual(readdirSync(parent), [], 'no partial snapshot and no staging directory left behind')
    } finally { rmSync(parent, { recursive: true, force: true }) }
  } finally { rmSync(distDir, { recursive: true, force: true }) }
})

test('reads the reading record a rendered page carries', () => {
  assert.equal(pageReading('<svg></svg>'), null)
  assert.deepEqual(pageReading('<svg><metadata id="tlda-lean-reading">{"a":"x &lt; y &amp; z"}</metadata></svg>'), { a: 'x < y & z' })
})

test('a build that lands while staging reads the theorem map refuses, and prior output is kept', async () => {
  const distDir = dist()
  const parent = mkdtempSync(join(tmpdir(), 'paper-into-'))
  try {
    const later = { name: 'paper', title: 'Paper', mainFile: 'main.tex', format: 'svg', pages: 2, targets: [{ texBase: 'main', pages: 2 }], sourceFormat: 'tex',
      renderer: 'latex', documentFormat: 'paged', buildStatus: 'success', lastBuild: '2026-11-26T10:05:00.000Z' }
    // Another revision, and the same revision rebuilt: both refuse.
    for (const record of [{ ...later, sourceRevision: 'f'.repeat(40) }, { ...later, sourceRevision: revision }]) {
      await assert.rejects(stagePaperSnapshot({ serverUrl: 'http://server', project: 'paper', revision, basePath: '/p/', distDir, into: join(parent, 'fresh'),
        fetchImpl: server({ buildDuring: { path: '/docs/paper/main-theorem-map.json', record } }).fetchImpl }), /moved from b{40} to f{40}|was rebuilt while staging/)
    }
    assert.deepEqual(readdirSync(parent), [], 'nothing staged')
    // A destination that already holds a snapshot is left exactly as it was.
    const prior = join(parent, 'prior')
    mkdirSync(prior)
    writeFileSync(join(prior, 'paper-snapshot.json'), 'earlier snapshot')
    await assert.rejects(stagePaperSnapshot({ serverUrl: 'http://server', project: 'paper', revision, basePath: '/p/', distDir, into: prior, fetchImpl: server().fetchImpl }), /is not empty/)
    assert.deepEqual(readdirSync(prior), ['paper-snapshot.json'])
    assert.equal(readFileSync(join(prior, 'paper-snapshot.json'), 'utf8'), 'earlier snapshot')
  } finally { rmSync(parent, { recursive: true, force: true }); rmSync(distDir, { recursive: true, force: true }) }
})

// Read-in-place: another project's page a cited claim's author mapping names.
const UP = '7'.repeat(40), UP_NEXT = '8'.repeat(40)
const upstreamRoutes = ({ head = () => new Response(JSON.stringify({ revision: UP })), labels = [{ label: 'thm:base', number: '2', page: 2, yTop: 74.9, yBottom: 104.9 }] } = {}) => ({
  '/api/projects/up-proj/source-head': head,
  [`/api/projects/up-proj/history/shadow/${UP.slice(0, 7)}/meta`]: JSON.stringify({ targets: [{ texBase: 'main', labels }] }),
  [`/docs/up-proj/history/shadow-${UP.slice(0, 7)}/main-page-2.svg`]: '<svg viewBox="0 0 612 792"><metadata id="tlda-lean-reading">{"private":"upstream build detail"}</metadata><text>upstream page two</text></svg>',
})
const MAPPINGS = [{ project: 'up-proj', label: 'thm:base', declaration: 'Up.base' }, { project: 'other-proj', label: 'thm:x', declaration: null }]

async function stageWith(t, { includeUpstream, routes }) {
  const distDir = dist()
  const parent = mkdtempSync(join(tmpdir(), 'paper-upstream-'))
  t.after(() => { rmSync(parent, { recursive: true, force: true }); rmSync(distDir, { recursive: true, force: true }) })
  const base = server({ mappings: MAPPINGS })
  const requested = []
  const fetchImpl = async (url, init) => {
    const path = url.replace('http://server', '')
    if (path in routes) { requested.push(path); const route = routes[path]; return typeof route === 'function' ? route() : new Response(route) }
    if (/\/(?:up-proj|other-proj)\b/.test(path)) { requested.push(path); return new Response('missing', { status: 404 }) }
    return base.fetchImpl(url, init)
  }
  const result = await stagePaperSnapshot({ serverUrl: 'http://server', project: 'paper', revision, basePath: '/papers/paper/x/', distDir, fetchImpl, into: join(parent, 'snapshot'), includeUpstream })
  const everything = files(result.staging).map(path => readFileSync(join(result.staging, path), 'utf8')).join('\n')
  return { ...result, requested, everything }
}

test('a named upstream stages only the one page its mapping cites, pinned at its revision, and the receipt names it', async t => {
  const { staging, upstream, upstreamSkipped, requested, snapshot } = await stageWith(t, { includeUpstream: ['up-proj'], routes: upstreamRoutes() })
  const file = `upstream/up-proj@${UP.slice(0, 7)}/main-page-2.svg`
  assert.deepEqual(files(staging).filter(path => path.startsWith('upstream')), ['upstream.json', file])
  const svg = readFileSync(join(staging, file), 'utf8')
  assert.equal(svg, '<svg viewBox="0 0 612 792"><text>upstream page two</text></svg>', 'the page as drawn, without the build metadata')
  const row = { project: 'up-proj', label: 'thm:base', revision: UP, number: '2', page: 2, file, sha256: sha(svg), yTop: 74.9, yBottom: 104.9 }
  assert.deepEqual(JSON.parse(readFileSync(join(staging, 'upstream.json'), 'utf8')), [row])
  assert.deepEqual(upstream, [row], 'the receipt names the page and its revision')
  assert.ok(snapshot.files.some(entry => entry.path === file && entry.sha256 === sha(svg)), 'in the snapshot digest')
  assert.deepEqual(upstreamSkipped, [{ project: 'other-proj', label: 'thm:x', reason: 'not included (--include-upstream)' }])
  assert.ok(!requested.some(path => path.includes('other-proj')), 'a project not named is not read at all')
})

test('without --include-upstream nothing of another project is read or staged', async t => {
  const { staging, requested, everything } = await stageWith(t, { includeUpstream: [], routes: upstreamRoutes() })
  assert.deepEqual(requested, [])
  assert.deepEqual(JSON.parse(readFileSync(join(staging, 'upstream.json'), 'utf8')), [])
  assert.ok(!files(staging).some(path => path.startsWith('upstream/')))
  assert.ok(!everything.includes(UP.slice(0, 7)))
})

for (const [what, routes, reason] of [
  ['a refused read', upstreamRoutes({ head: () => new Response('{"error":"Unauthorized"}', { status: 401 }) }), 'source-head answered HTTP 401'],
  ['a forbidden read', upstreamRoutes({ head: () => new Response('{"error":"Forbidden"}', { status: 403 }) }), 'source-head answered HTTP 403'],
  ['a label defined twice', upstreamRoutes({ labels: [{ label: 'thm:base', page: 1 }, { label: 'thm:base', page: 2 }] }), 'the label is defined 2 times at the head'],
  ['a label not at the head', upstreamRoutes({ labels: [{ label: 'thm:other', page: 1 }] }), 'the label is not at the head'],
]) {
  test(`${what} stages nothing for the mapping: no row, no file, no revision`, async t => {
    const { staging, upstream, upstreamSkipped, everything } = await stageWith(t, { includeUpstream: ['up-proj'], routes })
    assert.deepEqual(upstream, [])
    assert.deepEqual(JSON.parse(readFileSync(join(staging, 'upstream.json'), 'utf8')), [])
    assert.ok(!files(staging).some(path => path.startsWith('upstream/')))
    assert.ok(!everything.includes(UP.slice(0, 7)) && !everything.includes('upstream page two'))
    assert.deepEqual(upstreamSkipped.find(entry => entry.project === 'up-proj'), { project: 'up-proj', label: 'thm:base', reason })
  })
}

test('--include-upstream refuses the paper itself or an invalid name', async t => {
  for (const name of ['paper', '../x', 'Up']) {
    await assert.rejects(stageWith(t, { includeUpstream: [name], routes: upstreamRoutes() }), /is not another project's name; nothing staged/)
  }
})

test('a project that builds several documents stages the one --target names, and only with a name', async t => {
  const distDir = dist()
  t.after(() => rmSync(distDir, { recursive: true, force: true }))
  const at = () => ({ serverUrl: 'http://server', project: 'paper', revision, basePath: '/papers/paper/', distDir })
  await assert.rejects(stagePaperSnapshot({ ...at(), fetchImpl: server({ supplement: true }).fetchImpl }),
    /paper builds 2 documents \(main, supp\); name one with --target; nothing staged/)
  await assert.rejects(stagePaperSnapshot({ ...at(), target: 'appendix', fetchImpl: server({ supplement: true }).fetchImpl }),
    /paper builds no target "appendix"; its targets are main, supp; nothing staged/)

  const supp = server({ supplement: true })
  const { staging, snapshot } = await stagePaperSnapshot({ ...at(), target: 'supp', fetchImpl: supp.fetchImpl })
  t.after(() => rmSync(staging, { recursive: true, force: true }))
  assert.equal(snapshot.target, 'supp')
  const staged = files(staging).filter(path => !path.startsWith('assets/'))
  assert.ok(staged.includes('supp-page-1.svg') && staged.includes('supp.pdf'), 'the named document')
  assert.ok(!staged.some(path => path.startsWith('main')), 'nothing of the other document')
  assert.ok(!supp.requested.some(path => /main-page|main\.pdf|main-theorem-map/.test(path)), 'the other document is not read')
  const record = JSON.parse(readFileSync(join(staging, 'manifest.json'), 'utf8')).documents.paper
  assert.deepEqual([record.pages, record.targets], [1, [{ texBase: 'supp', pages: 1 }]])
  assert.deepEqual(JSON.parse(readFileSync(join(staging, 'document-manifest.json'), 'utf8')).pages.map(page => page.file), ['supp-page-1.svg'])

  const main = await stagePaperSnapshot({ ...at(), target: 'main', fetchImpl: server({ supplement: true }).fetchImpl })
  t.after(() => rmSync(main.staging, { recursive: true, force: true }))
  assert.deepEqual(main.snapshot.files.map(file => file.path).filter(path => /\.svg$|\.pdf$/.test(path)), ['main-page-1.svg', 'main-page-2.svg', 'main.pdf'])
})

test('a claim the paper names without cleveref is named by its own environment and number; cleveref still wins', async t => {
  const distDir = dist()
  t.after(() => rmSync(distDir, { recursive: true, force: true }))
  const map = JSON.stringify({
    'lem:1': { label: 'lem:1', type: 'lem', number: '1', page: 1, cref: 'lemma', envName: 'Claim' },
    'lem:2': { label: 'lem:2', type: 'prop', number: '5.1', page: 2, envName: 'Proposition' },
    'sec:only': { label: 'sec:only', type: 'sec', number: '2', page: 2 },
  })
  const { fetchImpl } = server({ extra: { '/docs/paper/main-theorem-map.json': map } })
  const { staging } = await stagePaperSnapshot({ serverUrl: 'http://server', project: 'paper', revision, basePath: '/papers/paper/', distDir, fetchImpl })
  t.after(() => rmSync(staging, { recursive: true, force: true }))
  assert.deepEqual(JSON.parse(readFileSync(join(staging, 'references.json'), 'utf8')), {
    'lem:1': { page: 1, name: 'Lemma 1' }, 'lem:2': { page: 2, name: 'Proposition 5.1' }, 'sec:only': { page: 2 },
  })
})
