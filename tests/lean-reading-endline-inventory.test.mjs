// The end-line inventory reads three existing routes with GET only, prints
// metadata only, and marks a citation affected exactly when its end line is
// past the companion's last line.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { endLineInventory, physicalLines } from '../scripts/lean-reading-endline-inventory.mjs'

const REV = 'a'.repeat(40)
const SECRET = 'theorem secret_body : True := trivial'
const companion = `-- companion\n${SECRET}\n`
const sha256 = createHash('sha256').update(companion).digest('hex')
const entry = (label, endLine) => ({ path: 'Proofs.lean', sha256, label, startLine: 1, endLine })
const maps = {
  // Built by the parser that counts the empty piece after the final newline.
  'old-paper': { leanReading: { project: 'old-paper', revision: REV, input: REV, pages: { 2: [entry('thm:a', 3)] } } },
  'new-paper': { leanReading: { project: 'new-paper', revision: REV, input: REV, pages: { 1: [entry('thm:a', 2)] } } },
}

function server() {
  const requests = []
  const fetchImpl = async (url, init) => {
    requests.push({ url, method: init?.method || 'GET', authorization: init?.headers?.authorization })
    const { pathname, searchParams } = new URL(url)
    const json = body => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
    if (pathname === '/api/projects') {
      return json({ projects: [
        { name: 'old-paper', targets: [{ texBase: 'main' }] },
        { name: 'new-paper', targets: [{ texBase: 'main' }] },
        { name: 'notes', format: 'markdown' },
      ] })
    }
    const map = pathname.match(/^\/docs\/([^/]+)\/main-source-map\.json$/)
    if (map) return maps[map[1]] ? json(maps[map[1]]) : new Response('{}', { status: 404 })
    const source = pathname.match(/^\/api\/projects\/([^/]+)\/history\/shadow\/source$/)
    if (source && searchParams.get('version') === REV && searchParams.get('file') === 'Proofs.lean') {
      return json({ project: source[1], version: REV, sourceRevision: REV, input: REV, file: 'Proofs.lean', content: companion })
    }
    return new Response('{"error":"not found"}', { status: 404 })
  }
  return { requests, fetchImpl }
}

test('physical lines: a final newline ends the last line', () => {
  assert.equal(physicalLines(''), 0)
  assert.equal(physicalLines('a'), 1)
  assert.equal(physicalLines('a\n'), 1)
  assert.equal(physicalLines('a\nb'), 2)
  assert.equal(physicalLines('a\nb\n'), 2)
  assert.equal(physicalLines('a\n\n'), 2)
})

test('one affected project and one unaffected, metadata only, GET only', async () => {
  const { requests, fetchImpl } = server()
  const result = await endLineInventory({ serverUrl: 'http://sandbox.example/', headers: { authorization: 'Bearer t' }, fetchImpl })
  assert.deepEqual(result.rows, [
    { project: 'old-paper', target: 'main', page: 2, label: 'thm:a', path: 'Proofs.lean', startLine: 1, endLine: 3, physicalLines: 2, affected: true },
    { project: 'new-paper', target: 'main', page: 1, label: 'thm:a', path: 'Proofs.lean', startLine: 1, endLine: 2, physicalLines: 2, affected: false },
  ])
  assert.deepEqual(result.notes, [])
  assert.equal(JSON.stringify(result).includes('secret_body'), false, 'no source text in the output')
  assert.ok(requests.every(request => request.method === 'GET' && request.authorization === 'Bearer t'))
  assert.deepEqual(requests.map(request => new URL(request.url).pathname), [
    '/api/projects',
    '/docs/old-paper/main-source-map.json',
    '/api/projects/old-paper/history/shadow/source',
    '/docs/new-paper/main-source-map.json',
    '/api/projects/new-paper/history/shadow/source',
  ])
})

test('a companion that differs from the cited bytes is reported, not judged silently', async () => {
  const { fetchImpl } = server()
  const saved = maps['new-paper']
  maps['new-paper'] = { leanReading: { ...saved.leanReading, pages: { 1: [{ ...entry('thm:a', 2), sha256: 'f'.repeat(64) }] } } }
  try {
    const { rows } = await endLineInventory({ serverUrl: 'http://sandbox.example', fetchImpl, projects: ['new-paper'] })
    assert.equal(rows.length, 1)
    assert.equal(rows[0].error, 'companion bytes differ from the bytes the map cites')
    assert.equal(rows[0].affected, null, 'a row with an error carries no verdict')
  } finally { maps['new-paper'] = saved }
})

test('an unreadable companion is an error row with no verdict', async () => {
  const { fetchImpl } = server()
  const saved = maps['old-paper']
  maps['old-paper'] = { leanReading: { ...saved.leanReading, pages: { 2: [{ ...entry('thm:a', 3), path: 'Missing.lean' }] } } }
  try {
    const { rows } = await endLineInventory({ serverUrl: 'http://sandbox.example', fetchImpl, projects: ['old-paper'] })
    assert.equal(rows.length, 1)
    assert.equal(rows[0].error, `companion unreadable at ${REV} (HTTP 404)`)
    assert.equal(rows[0].affected, null)
    assert.equal(rows[0].physicalLines, null)
  } finally { maps['old-paper'] = saved }
})
