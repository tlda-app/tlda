import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import express from 'express'
import { hasDocumentBridge, injectBridge, injectSlidesBridge } from './html-injector.mjs'
import { createStaticPublicationRouter } from './static-publication-router.mjs'
import { removeTempDir } from './test-support/remove-temp-dir.mjs'

const htmlInput = process.env.TLDA_PUBLICATION_HTML_INPUT
const slidesInput = process.env.TLDA_PUBLICATION_SLIDES_INPUT
const digest = bytes => createHash('sha256').update(bytes).digest('hex')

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
