import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { retainArtifact } from './build-artifacts.mjs'
import { linkBook, linkBookOffLoop } from './book-link.mjs'

for (const [execution, link] of [['inline', linkBook], ['off loop', linkBookOffLoop]]) {
  test(`selected homework carries referenced assets without following solution navigation (${execution})`, async t => {
    const root = mkdtempSync(join(tmpdir(), 'tlda-selected-assets-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const rendered = join(root, 'rendered')
    const assets = join(rendered, 'homework/hw.handout_files')
    mkdirSync(join(assets, 'figure-html'), { recursive: true })
    mkdirSync(join(assets, 'fonts'), { recursive: true })
    const figure = '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"><rect width="80" height="40"/></svg>'
    writeFileSync(join(assets, 'figure-html/plot.svg'), figure)
    writeFileSync(join(assets, 'style.css'), '@font-face{src:url(fonts/test.woff2)}')
    writeFileSync(join(assets, 'fonts/test.woff2'), 'retained font bytes')
    writeFileSync(join(rendered, 'homework/hw.html'), '<html><head><title>Homework</title><link rel="stylesheet" href="hw.handout_files/style.css"></head><body><h1>Homework</h1><img src="hw.handout_files/figure-html/plot.svg"><a href="hw-solutions.html">Solutions</a><a href="hw.qmd">Source</a></body></html>')
    writeFileSync(join(rendered, 'homework/hw-solutions.html'), '<h1>Private solutions</h1>')
    writeFileSync(join(rendered, 'homework/hw.qmd'), 'Authored source')
    const storeRoot = join(root, 'store')
    await retainArtifact({ project: 'hw', root: 'homework/hw.qmd', branch: 'main', fromDir: rendered,
      sourceRevision: 'a'.repeat(40), storeRoot, buildId: 'handout-build' })
    const into = join(root, 'linked')
    const logs = []
    const options = { project: 'course-publication', items: [{ project: 'hw', root: 'homework/hw.qmd', branch: 'main', buildId: 'handout-build' }],
      declaredRoots: ['homework/hw.qmd'], outputs: [{ source: 'homework/hw.qmd', file: 'homework/hw.html' }],
      into, storeRoot, log: line => logs.push(line) }
    const linked = await link(options)
    assert.equal(readFileSync(join(into, 'homework/hw.handout_files/figure-html/plot.svg'), 'utf8'), figure)
    assert.equal(readFileSync(join(into, 'homework/hw.handout_files/fonts/test.woff2'), 'utf8'), 'retained font bytes')
    assert.equal(existsSync(join(into, 'homework/hw-solutions.html')), false)
    assert.equal(existsSync(join(into, 'homework/hw.qmd')), false)
    assert.deepEqual(linked.pages.map(page => page.file), ['homework/hw.html'])
    assert.equal(linked.pages[0].build.project, 'hw')
    assert.equal(linked.pages[0].build.branch, 'main')
    if (execution === 'off loop') {
      const inlineLogs = []
      const inline = linkBook({ ...options, into: join(root, 'inline-reference'), log: line => inlineLogs.push(line) })
      const { linkedAt: workerTime, ...workerReport } = linked
      const { linkedAt: inlineTime, ...inlineReport } = inline
      assert.ok(workerTime && inlineTime)
      assert.deepEqual(workerReport, inlineReport)
      assert.deepEqual(logs, inlineLogs)
    }

    const outside = join(root, 'outside')
    mkdirSync(outside)
    writeFileSync(join(outside, 'private.svg'), 'outside retained output')
    symlinkSync(outside, join(rendered, 'homework/alias'))
    writeFileSync(join(rendered, 'homework/hw.html'), '<h1>Homework</h1><img src="alias/private.svg">')
    await retainArtifact({ project: 'hw', root: 'homework/hw.qmd', branch: 'main', fromDir: rendered,
      sourceRevision: 'b'.repeat(40), storeRoot, buildId: 'escaped-build' })
    const rejected = join(root, 'rejected')
    await assert.rejects(async () => link({ project: 'course-publication',
      items: [{ project: 'hw', root: 'homework/hw.qmd', branch: 'main', buildId: 'escaped-build' }],
      declaredRoots: ['homework/hw.qmd'], outputs: [{ source: 'homework/hw.qmd', file: 'homework/hw.html' }],
      into: rejected, storeRoot, log: () => {} }), /Invalid file path/)
    assert.equal(existsSync(join(rejected, 'homework/alias/private.svg')), false)
  })
}

test('a derived student page carries its download alongside an immutable master-only artifact', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-selected-downloads-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const rendered = join(root, 'rendered')
  mkdirSync(join(rendered, 'homework/handouts'), { recursive: true })
  writeFileSync(join(rendered, 'homework/hw.html'), '<h1>Homework</h1><a href="handouts/hw-handout.zip" download="hw-handout.zip">Download</a><a href="hw-solutions.html">Solutions</a>')
  writeFileSync(join(rendered, 'homework/hw-solutions.html'), '<h1>Private solutions</h1><a href="handouts/hw-key.pdf">Key</a>')
  writeFileSync(join(rendered, 'homework/handouts/hw-handout.zip'), 'starter archive')
  writeFileSync(join(rendered, 'homework/handouts/hw-key.pdf'), 'answer key')
  const deliveryOutput = join(root, 'delivery')
  mkdirSync(join(deliveryOutput, 'homework/handouts'), { recursive: true })
  renameSync(join(rendered, 'homework/hw.html'), join(deliveryOutput, 'homework/hw.html'))
  renameSync(join(rendered, 'homework/handouts/hw-handout.zip'), join(deliveryOutput, 'homework/handouts/hw-handout.zip'))
  const storeRoot = join(root, 'store')
  await retainArtifact({ project: 'hw', root: 'homework/hw.qmd', branch: 'main', fromDir: rendered,
    sourceRevision: 'c'.repeat(40), storeRoot, buildId: 'download-build' })
  const into = join(root, 'linked')
  await linkBookOffLoop({ project: 'course-preview', items: [{ project: 'hw', root: 'homework/hw.qmd', branch: 'main', buildId: 'download-build', deliveryOutput }],
    declaredRoots: ['homework/hw.qmd'], outputs: [{ source: 'homework/hw.qmd', file: 'homework/hw.html' }, { source: 'homework/hw.qmd', file: 'homework/hw-solutions.html' }],
    into, storeRoot, log: () => {} })
  assert.equal(readFileSync(join(into, 'homework/handouts/hw-handout.zip'), 'utf8'), 'starter archive')
  assert.equal(existsSync(join(into, 'homework/hw-solutions.html')), true)
  assert.equal(existsSync(join(into, 'homework/handouts/hw-key.pdf')), false)
})
