import assert from 'node:assert/strict'
import { lstatSync, mkdtempSync, mkdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { cloneTree, copyTreeFallback, linkTree, overlayTree } from './tree-clone.mjs'

// A publication-shaped tree: a real file, a relative symlink to a twin (the
// static/app de-dupe shape), and a nested directory. The link must arrive as
// a link — dereferencing it would inflate the copy and change the publish.
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'tlda-clone-test-'))
  const src = join(root, 'src')
  mkdirSync(join(src, 'app', 'book'), { recursive: true })
  mkdirSync(join(src, 'static', 'book'), { recursive: true })
  writeFileSync(join(src, 'app', 'book', 'page.html'), '<p>the twin</p>')
  symlinkSync('../../app/book/page.html', join(src, 'static', 'book', 'page.html'))
  writeFileSync(join(src, 'top.txt'), 'top')
  return { root, src }
}

test('cloneTree copies content and preserves symlinks as links', async () => {
  const { root, src } = fixture()
  try {
    const dest = join(root, 'dest')
    const result = await cloneTree(src, dest)
    assert.ok(['clone', 'copy'].includes(result.method))
    assert.equal(readFileSync(join(dest, 'top.txt'), 'utf8'), 'top')
    assert.equal(readFileSync(join(dest, 'app', 'book', 'page.html'), 'utf8'), '<p>the twin</p>')
    const link = join(dest, 'static', 'book', 'page.html')
    assert.equal(lstatSync(link).isSymbolicLink(), true, 'the de-dupe link must stay a link')
    assert.equal(readlinkSync(link), '../../app/book/page.html')
    if (result.method === 'copy') assert.ok(result.fallbackReason, 'a fallback names its reason')
    else assert.equal(result.fallbackReason, null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('cloneTree refuses an existing destination rather than nesting inside it', async () => {
  const { root, src } = fixture()
  try {
    const dest = join(root, 'dest')
    mkdirSync(dest)
    await assert.rejects(() => cloneTree(src, dest), /refuses to copy over an existing path/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// Production, 2026-09-29: a thin staging held `output/static/page-info.json`
// as a link to an app twin that end assembly never wrote, and the clone
// died dereferencing it — three dead recovery builds. The fallback tier is
// pinned directly because the suite cannot run the Node that threw (Node
// 24's `cp` stats link targets where Node 26's does not, same flags); the
// contract below has no version surface for that to hide behind.
test('copyTreeFallback copies content and carries links — including dangling ones — verbatim', async () => {
  const { root, src } = fixture()
  try {
    const dangling = join(src, 'static', 'page-info.json')
    symlinkSync('../app/page-info.json', dangling)
    const dest = join(root, 'dest')
    const result = await copyTreeFallback(src, dest)
    assert.equal(result, undefined)
    assert.equal(readFileSync(join(dest, 'top.txt'), 'utf8'), 'top')
    const carried = join(dest, 'static', 'page-info.json')
    assert.equal(lstatSync(carried).isSymbolicLink(), true, 'the dangling link must arrive as a link')
    assert.equal(readlinkSync(carried), '../app/page-info.json')
    assert.equal(lstatSync(join(dest, 'static', 'book', 'page.html')).isSymbolicLink(), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('cloneTree preserves a dangling link without dereferencing it', async () => {
  const { root, src } = fixture()
  try {
    symlinkSync('../app/page-info.json', join(src, 'static', 'page-info.json'))
    const dest = join(root, 'dest')
    await cloneTree(src, dest)
    const carried = join(dest, 'static', 'page-info.json')
    assert.equal(lstatSync(carried).isSymbolicLink(), true)
    assert.equal(readlinkSync(carried), '../app/page-info.json')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// The unit-publish merge: one document's bytes land on the live tree and
// the live-only remainder — manifests, decks, other units — stands.
// 2026-09-29 wholesale-per-unit deleted whole directories this way.
test('overlayTree merges staged bytes and leaves live-only paths standing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-overlay-test-'))
  try {
    const live = join(root, 'live')
    const staged = join(root, 'staged')
    mkdirSync(join(live, 'book'), { recursive: true })
    mkdirSync(join(live, 'decks'), { recursive: true })
    mkdirSync(join(staged, 'book'), { recursive: true })
    writeFileSync(join(live, 'book', 'unit-one.html'), 'unit one')
    writeFileSync(join(live, 'page-info.json'), '[{"file":"unit-one"}]')
    writeFileSync(join(live, 'decks', 'talk.html'), 'talk')
    writeFileSync(join(staged, 'book', 'unit-two.html'), 'unit two')
    writeFileSync(join(staged, 'book', 'unit-one.html'), 'unit one revised')
    symlinkSync('../app/page-info.json', join(staged, 'dangling.json'))
    await overlayTree(staged, live)
    assert.equal(readFileSync(join(live, 'book', 'unit-two.html'), 'utf8'), 'unit two')
    assert.equal(readFileSync(join(live, 'book', 'unit-one.html'), 'utf8'), 'unit one revised')
    assert.equal(readFileSync(join(live, 'page-info.json'), 'utf8'), '[{"file":"unit-one"}]')
    assert.equal(readFileSync(join(live, 'decks', 'talk.html'), 'utf8'), 'talk')
    assert.equal(lstatSync(join(live, 'dangling.json')).isSymbolicLink(), true)
    assert.equal(readlinkSync(join(live, 'dangling.json')), '../app/page-info.json')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('linkTree seeds hard links and re-creates symlinks', async () => {
  const { root, src } = fixture()
  try {
    const dest = join(root, 'dest')
    mkdirSync(dest)
    await linkTree(src, dest)
    // Same inode, shared blocks: the seed costs metadata, not bytes.
    assert.equal(lstatSync(join(dest, 'top.txt')).ino, lstatSync(join(src, 'top.txt')).ino)
    assert.equal(lstatSync(join(dest, 'app', 'book', 'page.html')).ino, lstatSync(join(src, 'app', 'book', 'page.html')).ino)
    const link = join(dest, 'static', 'book', 'page.html')
    assert.equal(lstatSync(link).isSymbolicLink(), true)
    assert.equal(readlinkSync(link), '../../app/book/page.html')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// A page SVG is stale for ensure() when its DVI is newer. A clone that stamps
// every file with the copy time can invert that order and re-render every page.
function producedInOrder() {
  const root = mkdtempSync(join(tmpdir(), 'tree-clone-mtime-'))
  const src = join(root, 'src')
  mkdirSync(src)
  writeFileSync(join(src, 'paper.dvi'), 'dvi')
  for (let page = 1; page <= 40; page++) writeFileSync(join(src, `paper-page-${page}.svg`), `page ${page}`)
  const dvi = new Date('2026-01-01T00:00:00Z'), svg = new Date('2026-01-01T00:00:05Z')
  utimesSync(join(src, 'paper.dvi'), dvi, dvi)
  for (let page = 1; page <= 40; page++) utimesSync(join(src, `paper-page-${page}.svg`), svg, svg)
  return { root, src }
}
function staleClonedPages(dest) {
  const dvi = statSync(join(dest, 'paper.dvi')).mtimeMs
  return Array.from({ length: 40 }, (_, i) => statSync(join(dest, `paper-page-${i + 1}.svg`)).mtimeMs).filter(t => t < dvi).length
}

test('cloneTree and copyTreeFallback keep each file\'s mtime, so cloned pages stay newer than their DVI', async () => {
  const { root, src } = producedInOrder()
  try {
    for (const [name, copy] of [['cloneTree', cloneTree], ['copyTreeFallback', copyTreeFallback]]) {
      const dest = join(root, name)
      await copy(src, dest)
      assert.equal(statSync(join(dest, 'paper.dvi')).mtimeMs, statSync(join(src, 'paper.dvi')).mtimeMs, name)
      assert.equal(staleClonedPages(dest), 0, `${name}: no cloned page is older than its DVI`)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
