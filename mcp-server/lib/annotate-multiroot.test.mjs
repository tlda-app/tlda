// A two-root paper resolves appendix lines through the supplementary lookup,
// with global pages and the appendix file in the anchor. Fails on main,
// where every reader sees the primary lookup only.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { initDataSource } from '../data-source.mjs'
import {
  lookupLine, lookupLineAsync, resolveProjectLineSync, scanNearbyLines,
  lookupMissError, stageNote,
} from './annotate.mjs'

const PROJECT = 'two-root-paper'
const manuscript = {
  lines: {
    12: { page: 1, x: 10, y: 20, content: 'manuscript line 12' },
    'intro.tex:30': { page: 2, x: 5, y: 6, content: 'intro line 30' },
  },
  meta: { texFile: 'manuscript.tex', inputFiles: ['intro.tex'] },
}
const supplementary = {
  lines: {
    7: { page: 1, x: 11, y: 21, content: 'appendix root line 7' },
    'appendix_e.tex:174': { page: 2, x: 99, y: 367.8, content: 'lemma step' },
  },
  meta: { texFile: 'supplementary_appendix.tex', inputFiles: ['appendix_e.tex'] },
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'tlda-annotate-multi-'))
  const projectDir = join(root, 'server', 'projects', PROJECT)
  mkdirSync(join(projectDir, 'output'), { recursive: true })
  writeFileSync(join(projectDir, 'project.json'), JSON.stringify({
    name: PROJECT,
    mainFile: 'manuscript.tex',
    targets: [
      { texBase: 'manuscript', mainFile: 'manuscript.tex', pages: 3 },
      { texBase: 'supplementary_appendix', mainFile: 'supplementary_appendix.tex', pages: 5 },
    ],
  }))
  writeFileSync(join(projectDir, 'output', 'manuscript-lookup.json'), JSON.stringify(manuscript))
  writeFileSync(join(projectDir, 'output', 'supplementary_appendix-lookup.json'), JSON.stringify(supplementary))
  initDataSource(root, null)
  return root
}

test('an appendix line resolves through the supplementary lookup, sync and async', async t => {
  const root = fixture()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const pos of [lookupLine(PROJECT, 174, 'appendix_e.tex'), await lookupLineAsync(PROJECT, 174, 'appendix_e.tex')]) {
    assert.equal(pos.page, 5, 'global page: 3 manuscript pages + local page 2')
    assert.equal(pos.localPage, 2)
    assert.equal(pos.texBase, 'supplementary_appendix')
    assert.equal(pos.matchedFile, 'appendix_e.tex')
    assert.equal(pos.content, 'lemma step')
  }
})

test('a primary line resolves exactly as before', async t => {
  const root = fixture()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  assert.deepEqual(lookupLine(PROJECT, 12), {
    page: 1, localPage: 1, x: 10, y: 20, content: 'manuscript line 12',
    texFile: 'manuscript.tex', texBase: 'manuscript', targetIndex: 0, matchedFile: null, line: 12,
  })
  assert.equal(lookupLine(PROJECT, 30, 'intro.tex').page, 2)
})

test('a line in no root fails naming every lookup checked', async t => {
  const root = fixture()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const resolved = resolveProjectLineSync(PROJECT, 999, 'appendix_e.tex')
  assert.equal(resolved.pos, null)
  assert.equal(resolved.multi, true)
  assert.equal(resolved.checked, 'manuscript-lookup.json (2 lines); supplementary_appendix-lookup.json (2 lines)')
  assert.equal(lookupMissError(PROJECT, 999, resolved),
    'Line 999 not found in "two-root-paper"\'s source lookups (checked manuscript-lookup.json (2 lines); supplementary_appendix-lookup.json (2 lines))')
  assert.equal(lookupMissError(PROJECT, 999, { multi: false }), 'Line 999 not found in lookup')
})

test('a note on an appendix line lands on the global page anchored to the appendix file', async t => {
  const root = fixture()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const posted = []
  const server = createServer((req, res) => {
    if (req.method === 'GET') return res.end('[]')
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => { posted.push(JSON.parse(body)); res.end('{}') })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const base = `http://127.0.0.1:${server.address().port}`
  const result = await stageNote(PROJECT, 174, 'checked: placebo design', { file: 'appendix_e.tex', server: base })
  assert.equal(result.ok, true)
  assert.equal(result.page, 5)
  assert.equal(posted.length, 1)
  assert.deepEqual(posted[0].meta.sourceAnchor, {
    file: './appendix_e.tex', line: 174, column: -1, content: 'lemma step',
  })
  assert.ok(posted[0].y > 4 * 800, `note y=${posted[0].y} sits on global page 5, below the 3 manuscript pages`)
})

test('a note on a primary line anchors the manuscript file as before', async t => {
  const root = fixture()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const posted = []
  const server = createServer((req, res) => {
    if (req.method === 'GET') return res.end('[]')
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => { posted.push(JSON.parse(body)); res.end('{}') })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const base = `http://127.0.0.1:${server.address().port}`
  const result = await stageNote(PROJECT, 12, 'manuscript note', { server: base })
  assert.equal(result.ok, true)
  assert.equal(posted[0].meta.sourceAnchor.file, './manuscript.tex')
})

test('pen-stroke scan finds appendix lines on the global page with their files', async t => {
  const root = fixture()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  assert.deepEqual(scanNearbyLines(PROJECT, 5), [{
    file: 'appendix_e.tex', line: 174, x: 99, y: 367.8, content: 'lemma step',
    texBase: 'supplementary_appendix', targetIndex: 1, globalPage: 5,
  }])
})
