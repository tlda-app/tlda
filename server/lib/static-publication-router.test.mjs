import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import express from 'express'
import { hasDocumentBridge, injectBridge, injectSlidesBridge } from './html-injector.mjs'
import { createStaticPublicationRouter } from './static-publication-router.mjs'
import { previewManifest } from './publish-copy.mjs'
import { removeTempDir } from './test-support/remove-temp-dir.mjs'

const htmlInput = process.env.TLDA_PUBLICATION_HTML_INPUT
const slidesInput = process.env.TLDA_PUBLICATION_SLIDES_INPUT
const digest = bytes => createHash('sha256').update(bytes).digest('hex')

test('real prepared publication exposes its complete inventory and raw files without reader rewriting', {
  skip: !process.env.TLDA_PUBLICATION_TREE ? 'requires a real prepared publication tree' : false,
}, async () => {
  const dir = process.env.TLDA_PUBLICATION_TREE
  const complete = await previewManifest(dir)
  const privateFiles = complete.files.filter(file => file.path !== '.nojekyll' && file.path.split('/').some(part => part.startsWith('.')))
  assert.ok(privateFiles.length > 0, 'real input must exercise private-path omission')
  const files = complete.files.filter(file => !privateFiles.includes(file))
  const expected = { ...complete, files, rootSha256: digest(JSON.stringify(files)) }
  assert.ok(expected.files.length > 0)
  const app = express()
  app.use(createStaticPublicationRouter({ dir }))
  const server = app.listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const response = await fetch(`${base}/.tlda-preview-manifest.json`)
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), expected)
    for (const file of privateFiles) {
      assert.equal(expected.files.some(listed => listed.path === file.path), false, file.path)
      assert.equal((await fetch(`${base}/${file.path}?_tldaPublishRaw=1`)).status, 404, file.path)
    }
    for (const path of ['app.html', 'document-manifest.json', '.nojekyll',
      ...expected.files.filter(file => file.path.startsWith('app/') && file.path.endsWith('.html')).slice(0, 2).map(file => file.path)]) {
      const file = expected.files.find(file => file.path === path)
      assert.ok(file, `real publication must carry ${path}`)
      const raw = await fetch(`${base}/${path}?_tldaPublishRaw=1`, { redirect: 'error' })
      assert.equal(raw.status, 200, path)
      assert.equal(digest(Buffer.from(await raw.arrayBuffer())), file.sha256, path)
    }
    const missing = await fetch(`${base}/app/not-in-the-publication.html?_tldaPublishRaw=1`)
    assert.equal(missing.status, 404)
    assert.equal((await fetch(`${base}/.git/config?_tldaPublishRaw=1`)).status, 404)
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
})

test('real publication responses attach the existing bridge only where absent', {
  skip: !htmlInput || !slidesInput ? 'requires real publication HTML and Reveal inputs' : false,
}, async () => {
  const inputs = [
    { name: 'document.html', bytes: readFileSync(htmlInput), inject: html => injectBridge(html, '', '', { publication: true }), deck: false },
    { name: 'deck.html', bytes: readFileSync(slidesInput), inject: html => injectSlidesBridge(html, { publication: true }), deck: true },
  ]
  const dir = mkdtempSync(join(tmpdir(), 'tlda-publication-bridge-'))
  mkdirSync(join(dir, 'static'))
  for (const input of inputs) {
    assert.equal(hasDocumentBridge(input.bytes.toString()), false, 'control must be an uninstrumented real publication')
    assert.match(input.bytes.toString(), /<!DOCTYPE html>/i)
    writeFileSync(join(dir, 'static', input.name), input.bytes)
    writeFileSync(join(dir, 'static', `bridged-${input.name}`), input.inject(input.bytes.toString()))
    const legacy = input.deck ? injectSlidesBridge(input.bytes.toString()) : injectBridge(input.bytes.toString())
    writeFileSync(join(dir, 'static', `server-bridged-${input.name}`), legacy)
  }
  writeFileSync(join(dir, 'static', 'asset.txt'), inputs[0].bytes)
  const app = express()
  app.use(createStaticPublicationRouter({ dir }))
  const server = app.listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    for (const input of inputs) {
      const file = `/static/${input.name}`
      const plain = await fetch(base + file)
      assert.equal(plain.status, 200)
      assert.equal(digest(Buffer.from(await plain.arrayBuffer())), digest(input.bytes))
      const canvas = await fetch(`${base}${file}?_tldaShape=shape:real-publication`)
      assert.equal(canvas.status, 200)
      const html = await canvas.text()
      assert.equal(html, input.inject(input.bytes.toString()), 'must use the existing complete bridge')
      assert.match(html, /type: 'tlda-resize'/)
      if (input.deck) assert.match(html, /tlda-deck-extent/)
      else assert.match(html, /function followMainSize\(/)
      for (const prefix of ['bridged-', 'server-bridged-']) {
        const expected = readFileSync(join(dir, 'static', prefix + input.name), 'utf8')
        assert.equal(hasDocumentBridge(expected), true)
        const response = await fetch(`${base}/static/${prefix}${input.name}?_tldaShape=shape:real-publication`)
        assert.equal(response.status, 200)
        assert.equal(await response.text(), expected, 'existing bridge must remain byte-identical')
      }
      assert.equal(digest(readFileSync(join(dir, 'static', input.name))), digest(input.bytes), 'on-disk publication unchanged')
    }
    const asset = await fetch(`${base}/static/asset.txt?_tldaShape=shape:real-publication`)
    assert.equal(Buffer.from(await asset.arrayBuffer()).equals(inputs[0].bytes), true)
    assert.equal((await fetch(`${base}/static/missing.html?_tldaShape=shape:real-publication`)).status, 404)
    assert.equal((await fetch(`${base}/static/%2ehidden.html?_tldaShape=shape:real-publication`)).status, 404)
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    removeTempDir(dir)
  }
})
