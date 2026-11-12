import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { collectHtmlArtifactPaths, isSupportedRenderDependency } from './html-artifact-files.mjs'

// Parser-level cases for dependency kinds not present in the retained course
// render used by the HTTP test. This is not a rendered-app acceptance surface.
test('render closure follows embedded HTML and media but excludes navigation and downloads', () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-render-dependencies-'))
  const put = (file, text = file) => {
    const target = join(root, file)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, text)
  }
  try {
    const refused = ['master.qmd', 'document.tex', 'analysis.R', 'analyze.py', 'notebook.ipynb', 'notes.md', 'master.Rmd', 'answers.zip', 'bundle.tar', 'bundle.tar.gz', 'bundle.tgz', 'part.gz', 'bundle.tar.xz']
    put('private.html', '<iframe src="widget/plot.html"></iframe><object data="widget/object.html"></object><audio src="audio.ogg"></audio><video poster="poster.png"><source src="video.mp4"></video><link rel="stylesheet" href="style.css"><object data="state.json"></object><a href="ordinary.html">Course</a><a href="master.qmd">Source</a><a href="answers.zip">Download</a><link rel="next" href="ordinary.html">'
      + refused.map(file => `<iframe src="${file}"></iframe><object data="${file}"></object>`).join(''))
    put('widget/plot.html', '<img src="plot.png"><iframe src="nested.html"></iframe><a href="../ordinary.html">Navigate</a>')
    put('widget/nested.html', '<audio src="nested.wav"></audio>')
    put('widget/object.html', '<video src="object.webm"></video>')
    put('style.css', '@import"compact.css"; @import "more.css"; @import url("url-import.css"); body { background: url(bg.webp) }')
    put('compact.css', '@import\'nested.css\';')
    put('nested.css', '@font-face { src: url(compact.woff2) }')
    put('url-import.css', '')
    put('more.css', '@font-face { src: url(font.woff2) }')
    for (const file of ['widget/plot.png', 'widget/nested.wav', 'widget/object.webm', 'audio.ogg', 'video.mp4', 'poster.png', 'bg.webp', 'font.woff2', 'compact.woff2', 'state.json', 'ordinary.html', ...refused]) put(file)
    const options = { mainFiles: ['private.html'], followHtmlLinks: false, renderDependenciesOnly: true }
    const closure = collectHtmlArtifactPaths(root, options)
    assert.deepEqual(closure.missing, [])
    for (const file of ['compact.css', 'nested.css', 'url-import.css', 'compact.woff2']) assert.ok(closure.paths.includes(file), file)
    for (const file of ['widget/plot.html', 'widget/object.html', 'widget/nested.html', 'widget/plot.png', 'widget/nested.wav', 'widget/object.webm', 'audio.ogg', 'video.mp4', 'poster.png', 'style.css', 'more.css', 'bg.webp', 'font.woff2', 'state.json']) assert.ok(closure.paths.includes(file), file)
    for (const file of ['ordinary.html', ...refused]) assert.ok(!closure.paths.includes(file), file)
    for (const file of refused) assert.equal(isSupportedRenderDependency(file), false, file)
    const previous = collectHtmlArtifactPaths(root, { mainFiles: ['private.html'], followHtmlLinks: false })
    assert.ok(!previous.paths.includes('widget/plot.html'), 'existing callers keep their HTML-link policy')
    for (const file of refused) assert.ok(previous.paths.includes(file), `existing collector positive control: ${file}`)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
