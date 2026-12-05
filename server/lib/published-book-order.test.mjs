// A post publishes the book's current membership and order: the posted book
// manifest follows the declared `book.chapters` entries, and pages no entry
// declares stay openable after the members, outside the book's order.
import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { refreshPublishedSiteReader } from './publish-copy.mjs'

const page = (title, h1 = title) => `<!doctype html><html><head><meta name="generator" content="quarto-1.9.38">`
  + `<title>${title} – The Course</title></head><body><header><h1 class="title">${h1}</h1></header><p>Text.</p></body></html>`
const deck = title => `<!doctype html><html><head><meta name="generator" content="quarto-1.9.38"><title>${title}</title></head>`
  + `<body><div class="reveal"><div class="slides"><section id="title-slide"><h1 class="title">${title}</h1></section>`
  + '<section id="one" class="slide level2"><h2>One</h2></section></div></div></body></html>'

async function site(files) {
  const root = await mkdtemp(join(tmpdir(), 'published-book-order-'))
  for (const [rel, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, rel)), { recursive: true })
    await writeFile(join(root, rel), content)
  }
  execFileSync('git', ['init', root], { stdio: 'ignore' })
  execFileSync('git', ['-C', root, 'add', '.'])
  return root
}

const source = file => ({ type: 'project-source', format: 'qmd', file })
const files = {
  'app.html': 'installed app',
  'manifest.json': JSON.stringify({ documents: { course: { classroomCourseId: 'course', pages: 1, pageFiles: [] } } }),
  'static/index.html': page('The Course'),
  'static/book/index.html': page('The Course'),
  'static/book/part2.html': page('Two-Sample Problems'),
  'static/book/chapters/comparing.html': page('Comparing Two Groups', '<span class="chapter-number">9</span>&nbsp; <span class="chapter-title">Comparing Two Groups</span>'),
  'static/book/chapters/why.html': page('Why Randomization Works'),
  'static/book/chapters/precision.html': page('Precision and Power'),
  'static/book/homework/hw6.html': page('HW6'),
  'static/book/homework/hw6-solutions.html': page('HW6'),
  'static/book/decks/nov03.html': deck('Why Randomization Works'),
  'static/book/chapters/retired.html': page('A Retired Chapter', '<span class="chapter-number">4</span>&nbsp; <span class="chapter-title">A Retired Chapter</span>'),
  // The last full render's manifest: an old order, a retired chapter, no WRW.
  'static/book/tlda-manifest.json': JSON.stringify({ version: 1, kind: 'tlda', pages: [
    { file: 'index.html', title: 'The Course', source: source('index.qmd') },
    { file: 'chapters/retired.html', title: 'A Retired Chapter', source: source('chapters/retired.qmd') },
    { file: 'chapters/precision.html', title: 'Precision and Power', source: source('chapters/precision.qmd') },
    { file: 'homework/hw6.html', title: 'HW6', source: source('homework/hw6.qmd') },
    { file: 'homework/hw6-solutions.html', title: 'HW6 solutions', variant: 'solutions', source: source('homework/hw6.qmd') },
  ] }),
}
// `declaredEntriesOfRevision`'s answer for the current `book.chapters`; one
// declared root (`chapters/unposted.qmd`) has no posted page.
const bookEntries = [
  { path: 'index.qmd', level: 'part' },
  { path: 'part2.qmd', level: 'part' },
  { path: 'chapters/comparing.qmd' },
  { path: 'chapters/why.qmd' },
  { path: 'chapters/precision.qmd' },
  { path: 'chapters/unposted.qmd' },
  { path: 'homework/hw6.qmd' },
  { path: 'decks/nov03.qmd' },
]

test('a post rewrites the book manifest in declared order and keeps retired pages openable after it', async () => {
  const root = await site(files)
  try {
    const refreshed = await refreshPublishedSiteReader(root, { decorateFiles: ['static/book/chapters/why.html'], bookEntries })
    assert.ok(refreshed.files.includes('static/book/tlda-manifest.json'))
    const manifest = JSON.parse(await readFile(join(root, 'static/book/tlda-manifest.json'), 'utf8'))
    assert.deepEqual(manifest.pages.map(entry => entry.file), [
      'index.html', 'part2.html', 'chapters/comparing.html', 'chapters/why.html', 'chapters/precision.html',
      'homework/hw6.html', 'homework/hw6-solutions.html', 'decks/nov03.html',
    ])
    const byFile = Object.fromEntries(manifest.pages.map(entry => [entry.file, entry]))
    // Existing entries are kept as they were; new ones are titled from their own title block.
    assert.deepEqual(byFile['homework/hw6-solutions.html'], { file: 'homework/hw6-solutions.html', title: 'HW6 solutions', variant: 'solutions', source: source('homework/hw6.qmd') })
    assert.equal(byFile['chapters/comparing.html'].title, 'Comparing Two Groups')
    assert.deepEqual(byFile['chapters/why.html'], { file: 'chapters/why.html', title: 'Why Randomization Works', source: source('chapters/why.qmd') })
    assert.equal(byFile['decks/nov03.html'].variant, 'slides')

    const pages = JSON.parse(await readFile(join(root, 'page-info.json'), 'utf8'))
    assert.deepEqual(pages.map(entry => entry.file), [
      'static/index.html', ...manifest.pages.map(entry => `static/book/${entry.file}`), 'static/book/chapters/retired.html',
    ])
    assert.equal(pages.at(-1).title, 'A Retired Chapter')
    assert.ok(Array.isArray(pages.find(entry => entry.file === 'static/book/decks/nov03.html').slides))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('without the book entries the manifest is left as the last render wrote it', async () => {
  const root = await site(files)
  try {
    const refreshed = await refreshPublishedSiteReader(root, { decorateFiles: ['static/book/chapters/why.html'] })
    assert.ok(!refreshed.files.includes('static/book/tlda-manifest.json'))
    assert.equal(await readFile(join(root, 'static/book/tlda-manifest.json'), 'utf8'), files['static/book/tlda-manifest.json'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('book entries none of which is posted leave the manifest alone and say so', async () => {
  const root = await site(files)
  try {
    await assert.rejects(refreshPublishedSiteReader(root, { bookEntries: [{ path: 'chapters/unposted.qmd' }] }),
      /None of the book's 1 declared entries has a posted page under static\/book/)
    assert.equal(await readFile(join(root, 'static/book/tlda-manifest.json'), 'utf8'), files['static/book/tlda-manifest.json'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
