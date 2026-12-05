// A project's own PDF came back from the source route destroyed rather than
// mislabelled: read as UTF-8, every byte that is not valid UTF-8 becomes a
// three-byte replacement character. Measured on 2026-10-30 against the frozen
// Refine PDF tracked in `idiosyncratic-randomization`: 3,011,384 bytes in
// source, 5,116,755 bytes out of the route, SHA-256 `8a175dae…` in against
// `ea757d34…` out, under `Content-Type: text/plain; charset=utf-8`.
//
// These cases pin both halves: the bytes a binary read must return, and that
// the text path is untouched, because every existing caller of that route
// reads text and the editor depends on exactly what it returns today.
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import projectsRouter, { sourceBinaryContentType } from '../routes/projects.mjs'
import { closeProjectStore, createProject, initProjectStore, readSourceFileAsync, readSourceFileBytesAsync, setProjectPathOverride, sourceLifecycleStore } from './project-store.mjs'

// Bytes no UTF-8 decoder can round-trip: a PDF header, a lone 0x80
// continuation byte, 0xFF 0xFE, and a NUL.
const BINARY = Buffer.from([
  0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a,
  0x80, 0xff, 0xfe, 0x00, 0x01, 0x02, 0xc3, 0x28,
])

function project(t) {
  const dir = mkdtempSync(join(tmpdir(), 'source-binary-'))
  // The store resolves this project to a root of our own, so the cases read
  // real files without an initialised project store.
  setProjectPathOverride('proj', join(dir, 'proj'))
  const source = join(dir, 'proj', 'source', 'revision')
  mkdirSync(source, { recursive: true })
  writeFileSync(join(source, 'frozen.pdf'), BINARY)
  writeFileSync(join(source, 'notes.md'), '# heading\n\nsome text\n')
  t.after(() => { setProjectPathOverride('proj', null); rmSync(dir, { recursive: true, force: true }) })
  return 'proj'
}

test('a binary source file reads back byte for byte', async t => {
  const name = project(t)
  const bytes = await readSourceFileBytesAsync(name, 'revision/frozen.pdf')
  assert.ok(Buffer.isBuffer(bytes), 'returns a Buffer, not a string')
  assert.deepEqual(bytes, BINARY, 'every byte survives')
  assert.equal(bytes.length, BINARY.length)
})

test('the same file read as text is the corruption this exists to avoid', async t => {
  const name = project(t)
  const text = await readSourceFileAsync(name, 'revision/frozen.pdf')
  assert.equal(typeof text, 'string')
  // The control: reading as UTF-8 inflates the file and loses the bytes, which
  // is why a binary caller must not use this path. If this assertion ever
  // fails because the text read became lossless, the binary path can go.
  assert.notDeepEqual(Buffer.from(text, 'utf8'), BINARY)
  assert.ok(Buffer.byteLength(text, 'utf8') > BINARY.length,
    'UTF-8 replacement makes the file bigger, which is what was served')
})

test('text source files still read as text', async t => {
  const name = project(t)
  assert.equal(await readSourceFileAsync(name, 'revision/notes.md'), '# heading\n\nsome text\n')
  assert.equal(await readSourceFileBytesAsync(name, 'revision/missing.pdf'), null)
  assert.equal(await readSourceFileAsync(name, 'revision/missing.md'), null)
})

test('the content type is chosen by extension, and only for types it knows', () => {
  assert.equal(sourceBinaryContentType('revision/frozen.pdf'), 'application/pdf')
  assert.equal(sourceBinaryContentType('figures/Figure2.PNG'), 'image/png')
  assert.equal(sourceBinaryContentType('data/sample.parquet'), 'application/vnd.apache.parquet')
  // Text and unknown extensions stay on the text path they have always used.
  for (const text of ['notes.md', 'main.tex', 'paper.qmd', 'data.csv', 'config.json', 'Makefile', 'script.R']) {
    assert.equal(sourceBinaryContentType(text), null, text)
  }
  assert.equal(sourceBinaryContentType(''), null)
  assert.equal(sourceBinaryContentType(undefined), null)
})

// A handler-level control, in the style of
// tests/project-parts-batch-delete-contract.test.mjs: the cases above exercise
// the store function and stayed green when only the route was disabled, which
// pic-route-reviewer caught in 10016037. These assert the route itself, so
// disabling its branch turns them red.
test('the route serves binary bytes from accepted source before disk', () => {
  const source = readFileSync(new URL('../routes/projects.mjs', import.meta.url), 'utf8')
  const start = source.indexOf("router.get('/:name/source/:file'")
  const end = source.indexOf("router.post('/:name/synctex-path'", start)
  assert.ok(start >= 0 && end > start, 'the source-file route is where this expects it')
  const route = source.slice(start, end)

  // The binary branch exists, and is taken before anything decodes the file.
  const binaryAt = route.indexOf('sourceBinaryContentType(req.params.file)')
  const textAt = route.indexOf("Content-Type', 'text/plain")
  assert.ok(binaryAt >= 0, 'the route chooses a binary type by extension')
  assert.ok(textAt > binaryAt, 'the binary branch comes before the text path')

  // Accepted source is consulted first, with disk as the fallback, and the
  // revision it came from is reported exactly as the text path reports it.
  const branch = route.slice(binaryAt, textAt)
  assert.match(branch, /readCurrentFile\(req\.params\.file\)/)
  assert.match(branch, /readSourceFileBytesAsync\(req\.params\.name, req\.params\.file\)/)
  assert.ok(branch.indexOf('readCurrentFile') < branch.indexOf('readSourceFileBytesAsync'),
    'accepted source is read before disk')
  assert.match(branch, /X-TLDA-Source-Revision/)

  // Bytes, with the type and length, and a filename header that survives a
  // non-Latin-1 basename.
  assert.match(branch, /res\.set\('Content-Type', binaryType\)/)
  assert.match(branch, /Content-Length/)
  assert.match(branch, /filename\*=UTF-8''\$\{encodeURIComponent\(basename\(/)
  assert.doesNotMatch(branch, /filename="/, 'a bare filename= cannot carry a Greek name')

  // The revision branch keeps its existing behaviour.
  assert.match(branch, /!req\.query\.revision/)
})

test('GET /:name/source/:file?revision= serves accepted revisions from sourceLifecycleStore before asking a source daemon', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'source-revision-route-'))
  await initProjectStore(join(dir, 'projects'))
  t.after(async () => {
    await closeProjectStore()
    rmSync(dir, { recursive: true, force: true })
  })

  createProject({ name: 'classroom-workflow-check', documentRoots: [{ path: 'decks/conditioning-nov12.qmd', format: 'slides' }] })
  const lifecycle = await sourceLifecycleStore('classroom-workflow-check')
  const gitStore = await lifecycle.gitRepository()
  const acceptedRev = await gitStore.acceptRevision({
    project: 'classroom-workflow-check',
    files: [{ path: 'decks/conditioning-nov12.qmd', content: '---\ntitle: "Ordinary Sampling"\n---\n\nAccepted room revision.\n' }],
  })

  const layer = projectsRouter.stack.find(l => l.route?.path === '/:name/source/:file' && l.route?.methods?.get)
  assert.ok(layer, 'GET /:name/source/:file route exists')
  const handler = layer.route.stack.at(-1).handle

  async function invoke(queryRevision, sendProjectSourceDaemon, download = false) {
    const headers = {}
    let statusCode = 200
    let body = null
    const req = {
      params: { name: 'classroom-workflow-check', file: 'decks/conditioning-nov12.qmd' },
      query: { ...(queryRevision ? { revision: queryRevision } : {}), ...(download ? { download: '1' } : {}) },
      app: { locals: { sendProjectSourceDaemon } },
    }
    const res = {
      status(code) { statusCode = code; return this },
      attachment(filename) { headers['Content-Disposition'] = `attachment; filename="${filename}"`; return this },
      set(k, v) { headers[k] = v; return this },
      json(payload) { body = payload; return this },
      send(payload) { body = Buffer.isBuffer(payload) ? payload.toString('utf8') : payload; return this },
    }
    await handler(req, res)
    return { statusCode, headers, body }
  }

  let daemonCalls = 0
  const fromAccepted = await invoke(acceptedRev, async () => {
    daemonCalls++
    throw new Error('checkout has not mirrored acceptedRev yet')
  })
  assert.equal(fromAccepted.statusCode, 200)
  assert.equal(daemonCalls, 0, 'accepted revision is served from sourceLifecycleStore without calling sendProjectSourceDaemon')
  assert.equal(fromAccepted.headers['X-TLDA-Source-Revision'], acceptedRev)
  assert.equal(fromAccepted.headers['Content-Type'], 'text/plain; charset=utf-8')
  assert.equal(fromAccepted.body, '---\ntitle: "Ordinary Sampling"\n---\n\nAccepted room revision.\n')

  const attachment = await invoke(acceptedRev, null, true)
  assert.equal(attachment.headers['Content-Disposition'], 'attachment; filename="conditioning-nov12.qmd"')
  assert.equal(attachment.body, fromAccepted.body)
  assert.equal(attachment.headers['X-TLDA-Source-Revision'], acceptedRev)

  const unmirroredCheckoutRev = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef'
  const fromDaemon = await invoke(unmirroredCheckoutRev, async (project, op, params) => {
    daemonCalls++
    assert.equal(project, 'classroom-workflow-check')
    assert.equal(op, 'project-git-remote')
    assert.deepEqual(params, {
      operation: 'read-file',
      revision: unmirroredCheckoutRev,
      file: 'decks/conditioning-nov12.qmd',
    })
    return { revision: unmirroredCheckoutRev, content: 'Checkout-only commit content.\n' }
  })
  assert.equal(fromDaemon.statusCode, 200)
  assert.equal(daemonCalls, 1, 'unknown revision falls back to sendProjectSourceDaemon')
  assert.equal(fromDaemon.headers['X-TLDA-Source-Revision'], unmirroredCheckoutRev)
  assert.equal(fromDaemon.body, 'Checkout-only commit content.\n')
})
