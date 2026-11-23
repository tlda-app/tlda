import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Module, { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import express from 'express'
import { JSDOM } from 'jsdom'
import { zipSync, strToU8 } from 'fflate'
import { ClassroomStore } from '../server/lib/classroom-store.mjs'
import { inspectBuiltSubmissionArchive } from '../server/lib/classroom-submission.mjs'
import { createClassroomRouter, serveReceivedClassroomSubmission } from '../server/routes/classroom.mjs'
import { canonicalizeDocsRequest } from '../server/lib/classroom-doc-assets.mjs'
import { createClassroomSubmissionFiles } from '../server/lib/classroom-submission-files.mjs'
import { serializePrivatePage } from '../shared/private-page-capture.mjs'
import { snapshotResources } from '../shared/html-snapshot-resources.mjs'

// A PDF attached to an answer box in Positron must reach the grader as pages.
// This drives the real pieces in order: the extension's insertion into the real
// week 0 handout, a pandoc render of that document, the classroom upload and
// received-file routes, and the marking copy that carries the PDF out of the
// received page. Quarto itself and the browser's PDF rasteriser are not here;
// the rasteriser has its own conversion test (pdf-answer-preparation). Math is
// rendered as MathML because no MathJax runs in this DOM.
const require = createRequire(import.meta.url)
const handout = fs.readFileSync(new URL('./fixtures/week0-homework.handout.qmd', import.meta.url), 'utf8')
const scan = fs.readFileSync(new URL('../bracket-test.pdf', import.meta.url))
let pandoc = true
try { execFileSync('pandoc', ['--version']) } catch { pandoc = false }

function attach(source, line, name) {
  const original = Module._load
  Module._load = function(request, ...rest) { return request === 'vscode' ? {} : original.call(this, request, ...rest) }
  try { return require('../extensions/tlda-classroom-positron/src/attach-pdf.js').pdfInsertion(source, line, name) }
  finally { Module._load = original }
}

test('a PDF attached to an answer box is served to the grader and carried into the marking copy', {
  skip: pandoc ? false : 'pandoc is not on PATH, so the handout cannot be rendered here',
}, async t => {
  const lines = handout.split('\n')
  const line = lines.findIndex(text => text.includes('#ans-exr-properties-1')) + 2
  const insertion = attach(handout, line, 'my scan.pdf')
  assert.equal(insertion.box, 'ans-exr-properties-1')
  lines[line] += insertion.text
  const qmd = lines.join('\n')
  const page = execFileSync('pandoc', ['-f', 'markdown', '-t', 'html', '-s', '--mathml', '--metadata', 'pagetitle=week0'], { input: qmd }).toString()
  const archive = Buffer.from(zipSync({ 'week0.qmd': strToU8(qmd), 'week0.html': strToU8(page), 'my scan.pdf': new Uint8Array(scan) }))
  const inspection = inspectBuiltSubmissionArchive(archive, { pagePath: 'week0.html' })
  assert.ok(inspection.ok, JSON.stringify(inspection.errors))
  assert.ok(inspection.answerIds.includes('ans-exr-properties-1'))

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-pdf-answer-'))
  const store = new ClassroomStore(path.join(directory, 'classroom.db'))
  t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }) })
  store.upsertCourse({ id: 'pdf-course', title: 'PDF course', preferredName: 'Instructor' })
  store.upsertStudent({ id: 'pdf-student', courseId: 'pdf-course', preferredName: 'Student', enrollmentToken: 'enrol-pdf-student' })
  store.upsertStudent({ id: 'pdf-peer', courseId: 'pdf-course', preferredName: 'Peer', enrollmentToken: 'enrol-pdf-peer' })
  const principals = {
    owner: { role: 'student', studentId: 'pdf-student', courseId: 'pdf-course' },
    peer: { role: 'student', studentId: 'pdf-peer', courseId: 'pdf-course' },
  }
  const submissionFiles = createClassroomSubmissionFiles(ref => path.join(directory, 'projects', ref))
  const app = express()
  const resolvePrincipal = req => principals[req.headers['x-check-principal']] || null
  Object.assign(app.locals, { classroomStore: store, classroomSubmissionFiles: submissionFiles, resolveClassroomPrincipal: resolvePrincipal })
  app.use(express.json())
  app.use('/docs', canonicalizeDocsRequest, serveReceivedClassroomSubmission)
  app.use('/api/classroom', createClassroomRouter({ store, submissionFiles, resolvePrincipal,
    readIssuedTemplate: () => assert.fail('Intake asked for a frozen template'),
    resolveSubmissionBuild: async () => ({ buildStatus: 'legacy' }) }))
  const server = await new Promise(resolve => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)) })
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
  const base = `http://127.0.0.1:${server.address().port}`
  const request = (url, who = 'owner', init = {}) => fetch(new URL(url, base), { ...init, headers: { 'x-check-principal': who, ...init.headers } })

  const uploaded = await request('/api/classroom/assignments/week0/mine/upload?pagePath=week0.html', 'owner', {
    method: 'POST', body: archive, headers: { 'Content-Type': 'application/zip' } })
  assert.equal(uploaded.status, 200, await uploaded.clone().text())
  const receipt = await uploaded.json()

  const pageUrl = new URL(receipt.pageUrl, base).href
  const served = await request(pageUrl)
  assert.equal(served.status, 200)
  const html = await served.text()
  const pdfUrl = new URL('my%20scan.pdf', pageUrl).href
  const pdf = await request(pdfUrl)
  assert.equal(pdf.status, 200)
  assert.match(pdf.headers.get('content-type'), /^application\/pdf/)
  assert.deepEqual(Buffer.from(await pdf.arrayBuffer()), scan, 'the grader is served the student\'s own PDF bytes')
  assert.equal((await request(pdfUrl, 'peer')).status, 403, 'another student is refused')

  const host = new JSDOM(html, { url: pageUrl }).window
  t.after(() => host.close())
  // One display formula is beyond pandoc's TeX-to-MathML converter and stays
  // as TeX, which MathJax would typeset in a browser. Mark it typeset; the math
  // wait is not what this test is about, and nothing else on the page changes.
  const untypeset = [...host.document.querySelectorAll('.math')]
  assert.equal(untypeset.length, 1)
  for (const math of untypeset) math.append(host.document.createElement('mjx-container'))
  const box = host.document.getElementById('ans-exr-properties-1')
  assert.equal(box.querySelectorAll('embed').length, 1, 'the rendered answer box holds the PDF')
  box.getBoundingClientRect = () => ({ width: 480, height: 200 })
  // JSDOM has no CSSStyleSheet.replaceSync; parse through its own <style> engine.
  host.CSSStyleSheet.prototype.replaceSync = function (text) {
    const scratch = new JSDOM('').window
    const style = scratch.document.createElement('style')
    style.textContent = text
    scratch.document.head.append(style)
    for (const rule of style.sheet.cssRules) this.insertRule(rule.cssText, this.cssRules.length)
    scratch.close()
  }
  host.fetch = async (url, init) => {
    const response = await request(url, 'owner', init)
    const bytes = await response.arrayBuffer()
    return { ok: response.ok, status: response.status, blob: async () => new host.Blob([bytes], { type: response.headers.get('content-type') }) }
  }
  const copied = await serializePrivatePage(host.document, new AbortController().signal, snapshotResources, box, true)
  assert.equal(copied.pdfs.length, 1)
  assert.deepEqual(Buffer.from(copied.pdfs[0].data.split(',')[1], 'base64'), scan, 'the marking copy carries the PDF to page rendering')
  const marked = new host.DOMParser().parseFromString(copied.html, 'text/html')
  assert.equal(marked.getElementById(copied.pdfs[0].id)?.tagName, 'SPAN', 'the pages will be drawn where the embed sat')
  assert.doesNotMatch(copied.html, /<embed/)
})
