// A PDF 1.5+ figure may keep its page dictionaries, MediaBox included, in a
// compressed object stream (/ObjStm) indexed by a cross-reference stream. The
// byte scan for /MediaBox finds nothing in such a file, no .bb was written, and
// LaTeX failed with "File <figure>.bb not found" (fine-balance: 15 errors, from
// PDF-1.7 figures with exactly this structure). The file below is built with
// that structure; TeX's own extractbb, the parser LaTeX's driver uses, is the
// check that it is a valid PDF of that size.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { deflateSync } from 'node:zlib'

import { extractbbBoundingBox, generateRasterBoundingBoxes, pdfBoundingBox } from './build-runner.mjs'

// 252 x 201.6 bp, the size of fine-balance's scratch/gap-1d-easy.pdf.
function objectStreamPdf() {
  const inStream = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 252 201.6] /Contents 4 0 R /Resources << >> >>',
  ]
  let header = ''
  let body = ''
  inStream.forEach((object, i) => { header += `${i + 1} ${body.length} `; body += `${object}\n` })
  const objStm = deflateSync(Buffer.from(header + body, 'latin1'))
  const content = Buffer.from('0 0 m 252 201.6 l S\n', 'latin1')

  const parts = [Buffer.from('%PDF-1.5\n%\xe2\xe3\xcf\xd3\n', 'latin1')]
  const offsets = {}
  const at = () => parts.reduce((n, b) => n + b.length, 0)
  offsets[4] = at()
  parts.push(Buffer.from(`4 0 obj\n<< /Length ${content.length} >>\nstream\n`, 'latin1'), content, Buffer.from('endstream\nendobj\n', 'latin1'))
  offsets[5] = at()
  parts.push(Buffer.from(`5 0 obj\n<< /Type /ObjStm /N 3 /First ${header.length} /Filter /FlateDecode /Length ${objStm.length} >>\nstream\n`, 'latin1'), objStm, Buffer.from('\nendstream\nendobj\n', 'latin1'))
  offsets[6] = at()
  // Cross-reference stream: W [1 4 2]. Type 2 entries place 1-3 in stream 5.
  const row = (type, field2, field3) => {
    const b = Buffer.alloc(7)
    b.writeUInt8(type, 0); b.writeUInt32BE(field2, 1); b.writeUInt16BE(field3, 5)
    return b
  }
  const xref = Buffer.concat([
    row(0, 0, 65535), row(2, 5, 0), row(2, 5, 1), row(2, 5, 2),
    row(1, offsets[4], 0), row(1, offsets[5], 0), row(1, offsets[6], 0),
  ])
  parts.push(Buffer.from(`6 0 obj\n<< /Type /XRef /Size 7 /W [1 4 2] /Root 1 0 R /Length ${xref.length} >>\nstream\n`, 'latin1'), xref, Buffer.from('\nendstream\nendobj\n', 'latin1'))
  parts.push(Buffer.from(`startxref\n${offsets[6]}\n%%EOF\n`, 'latin1'))
  return Buffer.concat(parts)
}

let extractbbAvailable = true
try { execFileSync('extractbb', ['--version'], { stdio: 'ignore' }) } catch { extractbbAvailable = false }
const skipWithoutExtractbb = extractbbAvailable ? false : 'extractbb (TeX Live) not on PATH'

function figureDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'figure-objstm-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'gap.pdf'), objectStreamPdf())
  return dir
}

test('the byte scan cannot see a MediaBox kept in an object stream', () => {
  const pdf = objectStreamPdf()
  assert.equal(pdf.toString('latin1').includes('/MediaBox'), false)
  assert.equal(pdfBoundingBox(pdf), null)
})

test('extractbb sizes it, so the figure gets its .bb', { skip: skipWithoutExtractbb }, t => {
  const dir = figureDir(t)
  assert.deepEqual(extractbbBoundingBox(join(dir, 'gap.pdf')), { w: 252, h: 201.6 })
  const log = []
  generateRasterBoundingBoxes(dir, line => log.push(line))
  assert.equal(existsSync(join(dir, 'gap.bb')), true, JSON.stringify(log))
  assert.equal(readFileSync(join(dir, 'gap.bb'), 'utf8'), '%%BoundingBox: 0 0 252 202\n%%HiResBoundingBox: 0.0 0.0 252 201.6\n')
})

test('a figure that cannot be sized is named in the build log, with why', t => {
  const dir = figureDir(t)
  const log = []
  generateRasterBoundingBoxes(dir, line => log.push(line), { pdfFallback: () => { throw new Error('extractbb is not on PATH') } })
  assert.equal(existsSync(join(dir, 'gap.bb')), false)
  assert.deepEqual(log, [
    'Could not size 1 figure(s); LaTeX will report their .bb as not found: gap.pdf (no /MediaBox in its plain bytes, and extractbb is not on PATH)',
  ])
})
