// ref/label reads resolve through the root that defines the label. Fails on
// main, where ref reads the primary source map only.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createDocumentReader } from './document-reader.mjs'

const PROJECT = 'two-root-paper'
const manuscriptSource = Array.from({ length: 40 }, (_, i) => `manuscript line ${i + 1}`)
manuscriptSource[19] = '\\label{thm:main} main theorem'
const appendixSource = Array.from({ length: 180 }, (_, i) => `appendix line ${i + 1}`)
appendixSource[173] = '\\label{lem:placebo} placebo lemma'

function readerFor({ targets, mainFile = 'manuscript.tex', files = null, pages = null }) {
  const sources = {
    'manuscript.tex': manuscriptSource.join('\n'),
    'appendix_e.tex': appendixSource.join('\n'),
    'supplementary_appendix.tex': '\\documentclass{article}\n\\input{appendix_e}\n',
    'revision/manuscript.tex': manuscriptSource.join('\n'),
    'revision/appendix_folder/appendix_e.tex': appendixSource.join('\n'),
  }
  const maps = {
    'manuscript-source-map.json': {
      labels: [{ label: 'thm:main', type: 'thm', number: '1', page: 2, title: 'Main' }],
      ...(pages?.manuscript ? { pages: pages.manuscript } : {}),
    },
    'supplementary_appendix-source-map.json': {
      labels: [{ label: 'lem:placebo', type: 'lem', number: 'S7.1', page: 2, title: 'Placebo' }],
      ...(pages?.supplementary_appendix ? { pages: pages.supplementary_appendix } : {}),
    },
  }
  const serverFetch = async url => {
    if (url === `/api/projects/${PROJECT}`) {
      return { mainFile, documentRoots: [mainFile], ...(targets ? { targets } : {}) }
    }
    if (url === `/api/projects/${PROJECT}/files`) return { files: files ?? Object.keys(sources) }
    const mapMatch = /^\/docs\/[^/]+\/(.+)$/.exec(url)
    if (mapMatch && maps[mapMatch[1]]) return maps[mapMatch[1]]
    const srcMatch = /^\/api\/projects\/[^/]+\/source\/(.+)$/.exec(url)
    if (srcMatch && sources[decodeURIComponent(srcMatch[1])]) return sources[decodeURIComponent(srcMatch[1])]
    const error = new Error(`HTTP 404 for ${url}`)
    error.status = 404
    throw error
  }
  return createDocumentReader({ serverFetch })
}

const twoTargets = [
  { texBase: 'manuscript', mainFile: 'manuscript.tex', pages: 3 },
  { texBase: 'supplementary_appendix', mainFile: 'supplementary_appendix.tex', pages: 5 },
]

test('an appendix label resolves to the appendix file and line', async () => {
  const reader = readerFor({ targets: twoTargets })
  const result = await reader.readSource({ project: PROJECT, ref: 'lem:placebo' })
  assert.equal(result.isError, undefined)
  assert.match(result.content[0].text, /two-root-paper\/appendix_e\.tex \(ref "lem:placebo" → S7\.1 @ appendix_e\.tex:174\)/)
})

test('a manuscript label still resolves', async () => {
  const reader = readerFor({ targets: twoTargets })
  const result = await reader.readSource({ project: PROJECT, ref: 'thm:main' })
  assert.equal(result.isError, undefined)
  assert.match(result.content[0].text, /two-root-paper\/manuscript\.tex \(ref "thm:main" → 1 @ manuscript\.tex:20\)/)
})

test('an unknown ref names every source map checked', async () => {
  const reader = readerFor({ targets: twoTargets })
  const result = await reader.readSource({ project: PROJECT, ref: 'thm:nope' })
  assert.equal(result.isError, true)
  assert.equal(result.content[0].text,
    'read_project: ref "thm:nope" not found in two-root-paper\'s source maps (checked manuscript, supplementary_appendix).')
})

test('without recorded targets ref keeps the single-map behavior', async () => {
  const reader = readerFor({ targets: null })
  const hit = await reader.readSource({ project: PROJECT, ref: 'thm:main' })
  assert.equal(hit.isError, undefined)
  const miss = await reader.readSource({ project: PROJECT, ref: 'thm:nope' })
  assert.equal(miss.content[0].text, 'read_project: ref "thm:nope" not found in two-root-paper\'s source map.')
})

test('a label in a subdirectory input resolves via the maps page index', async () => {
  // The live paper: sources under revision/, inputs under
  // revision/appendix_folder/, and /files lists none of them.
  const reader = readerFor({
    mainFile: 'revision/manuscript.tex',
    targets: [
      { texBase: 'manuscript', mainFile: 'revision/manuscript.tex', pages: 3 },
      { texBase: 'supplementary_appendix', mainFile: 'revision/supplementary_appendix.tex', pages: 5 },
    ],
    files: [],
    pages: {
      manuscript: { 2: [{ y: 1, file: 'revision/manuscript.tex', line: 20 }] },
      supplementary_appendix: { 2: [{ y: 1, file: 'revision/appendix_folder/appendix_e.tex', line: 174 }] },
    },
  })
  const result = await reader.readSource({ project: PROJECT, ref: 'lem:placebo' })
  assert.equal(result.isError, undefined)
  assert.match(result.content[0].text, /revision\/appendix_folder\/appendix_e\.tex \(ref "lem:placebo" → S7\.1 @ revision\/appendix_folder\/appendix_e\.tex:174\)/)
})
