import assert from 'node:assert/strict'
import test from 'node:test'
import { createDocumentReader } from './document-reader.mjs'

const revision = 'a'.repeat(40), input = 'b'.repeat(40), version = 'c'.repeat(40)
function fixture({ historicalFile } = {}) {
  const targets = [{ mainFile: 'paper.tex', texBase: 'paper', pages: 7 },
    { mainFile: 'supp.tex', texBase: 'supp', pages: 13 }]
  const maps = targets.map(({ mainFile: root, texBase: target, pages }, i) => ({
    publication: { project: 'demo', root, target, pages, roots: targets.map(t => t.mainFile),
      sourceRevision: revision, input, acceptSeq: 9 },
    pages: i ? { 3: [{ file: 'part.tex', line: 2 }] } : {},
    labels: i ? [{ label: 'lem:sample', number: '1', page: 3 }] : [],
  }))
  const files = { 'paper.tex': '', 'supp.tex': '', 'part.tex': '% \\label{lem:sample}\n\\label{lem:sample}' }
  const history = { version, sourceRevision: revision, input, producerAcceptSeq: 9 }
  const calls = []
  const reader = createDocumentReader({ serverFetch: async (url, opts) => {
    calls.push(url)
    const { pathname, searchParams } = new URL(url, 'http://fixture.invalid')
    if (pathname === '/api/projects/demo') return { mainFile: 'paper.tex', targets }
    if (pathname.endsWith('/files')) return { files: Object.keys(files) }
    if (pathname.startsWith('/docs/')) {
      const map = maps[targets.findIndex(t => pathname.endsWith('/' + t.texBase + '-source-map.json'))]
      if (map) return map
      throw new Error('map unavailable')
    }
    if (historicalFile && pathname.endsWith('/shadow/source')) return historicalFile(searchParams.get('file'), history)
    if (pathname.endsWith('/shadow/source')) return { ...history, content: files[searchParams.get('file')] }
    const text = files[pathname.split('/').pop()]
    return opts?.raw ? new Response(text, { headers: { 'X-TLDA-Source-Revision': revision } }) : text
  } })
  const read = async (args = {}) => {
    const result = await reader.readSource({ project: 'demo', ref: 'lem:sample', include: 'location', ...args })
    return result.isError ? result.content[0].text : JSON.parse(result.content[0].text)
  }
  return { maps, files, history, read, calls, reader }
}

test('ref keeps local pages and derives viewer pages from the same producer in target order', async () => {
  const { maps, read } = fixture()
  for (const args of [{}, { version }, { sourceRevision: revision }]) {
    const r = await read(args)
    assert.deepEqual([r.target,r.root,r.pageConvention,r.page,r.localPage,r.viewerPage,r.line,r.sourceRevision],
      ['supp','supp.tex','target-local',3,3,10,2,revision])
  }
  maps[0].publication.acceptSeq--
  assert.equal((await read()).viewerPage, null)
  maps.shift()
  assert.equal((await read()).viewerPage, null)
})

test('skewed or missing map never supplies compiled facts for a pinned source line', async () => {
  const { maps, history, read } = fixture()
  history.producerAcceptSeq++
  assert.equal((await read({ version })).compiledPageStatus, 'unavailable')
  maps[1].publication.sourceRevision = 'd'.repeat(40)
  for (const selector of [{}, { version }, { sourceRevision: revision }]) {
    const r = await read(selector)
    assert.deepEqual([r.page,r.viewerPage,r.number,r.file,r.line],[null,null,null,'part.tex',2])
    assert.match(await read({ ...selector, ref: '1' }), /no verified compiled match/)
  }
  maps.length = 0
  assert.equal((await read({ version })).line, 2)
})

test('legacy local page is marked and ambiguity never produces a verified location', async () => {
  const { maps, files, read } = fixture()
  delete maps[1].publication
  const r = await read()
  assert.deepEqual([r.page,r.viewerPage,r.compiledPageStatus],[3,null,'legacy-unverified'])
  assert.equal((await read({ version })).page, null)
  maps[0].labels.push(...maps[1].labels)
  assert.match(await read(), /ambiguous compiled label/)
  maps[0].labels.length = 0
  files['paper.tex'] = files['part.tex']
  assert.match(await read(), /ambiguous source declaration/)
})

test('duplicate declarations require a choice and each selector keeps its own publication and source', async () => {
  const { maps, files, history, read, reader } = fixture()
  files['paper.tex'] = '\\label{lem:sample}'
  maps[0].labels = [{ label: 'lem:sample', number: 'A', page: 5 }]
  const request = { project: 'demo', ref: 'lem:sample', include: 'location', version }
  const ambiguous = async () => {
    const result = await reader.readSource(request)
    assert.equal(result.isError, true)
    return result.structuredContent.candidates
  }
  const choices = await ambiguous()
  assert.deepEqual(choices.map(c => [c.target,c.file,c.line,c.number,c.localPage,c.producer.acceptSeq]),
    [['paper','paper.tex',1,'A',5,9], ['supp','part.tex',2,'1',3,9]])
  for (const selector of [{ file: 'paper.tex' }, { target: 'paper' }, { target: 'paper', file: 'paper.tex' }]) {
    const hit = await read({ version, ...selector })
    assert.deepEqual([hit.root,hit.line,hit.page,hit.viewerPage], ['paper.tex',1,5,5])
  }
  const supplement = await read({ version, target: 'supp' })
  assert.deepEqual([supplement.file,supplement.page,supplement.viewerPage], ['part.tex',3,10])
  assert.match(await read({ file:'part.tex', target:'paper' }), /not recorded/)
  maps[0].publication.acceptSeq++
  assert.deepEqual((await ambiguous()).map(c => c.compiledPageStatus), ['unavailable','verified'])
  const stale = await read({ version, file:'paper.tex' })
  assert.equal(stale.line, 1)
  assert.equal(stale.page, null)
  assert.equal((await read({ version, target:'supp' })).viewerPage, null)
  history.input = 'f'.repeat(40)
  assert.deepEqual((await ambiguous()).map(c => c.compiledPageStatus), ['unavailable','unavailable'])
})

test('selectors cannot authorize unrelated or escaping source reads', async () => {
  const { read, calls, maps } = fixture()
  maps[1].pages[3].push({ file:'../private.tex', line:1 })
  for (const file of ['../private.tex', '/private.tex', 'C:/private.tex', 'outside.tex']) {
    assert.equal(typeof await read({file}), 'string')
  }
  assert.match(await read({ target:'../private' }), /unknown target/)
  await read({ target:'supp' })
  assert.equal(calls.some(url => /private|outside/.test(url)), false)
})

test('unstamped targets offer source-backed choices without compiled claims', async () => {
  const { reader, maps, files } = fixture()
  for (const map of maps) delete map.publication
  files['paper.tex'] = '\\label{lem:sample}'
  maps[0].labels.push({ label:'lem:sample', page:11, number:'stale' })
  const lookup = () => reader.readSource({project:'demo', ref:'lem:sample', include:'location'})
  const choices = (await lookup()).structuredContent.candidates
  assert.deepEqual(choices.map(c => [c.target,c.file,c.line,c.compiledPageStatus]), [
    ['paper','paper.tex',1,'unavailable'], ['supp','part.tex',2,'unavailable']])
  for (const c of choices) for (const field of ['localPage','number','producer']) assert.equal(field in c, false)
  files['paper.tex'] = 'no declaration'
  assert.deepEqual((await lookup()).structuredContent.candidates.map(c => c.target), ['supp'])
})

test('removed explicit file is read only through the selected history authority', async () => {
  const removed = 'retired/part.tex'
  const { read, calls } = fixture({ historicalFile(file, history) {
    if (file === removed) return { ...history, content:'older source\n\\label{lem:sample}' }
    throw Object.assign(new Error('historical read denied'), {status:403})
  } })
  const hit = await read({ file:removed, version })
  assert.deepEqual([hit.file,hit.line,hit.page,hit.compiledPageStatus],[removed,2,null,'unavailable'])
  assert.match(await read({file:'blocked.tex',version}), /historical read denied/)
  assert.match(await read({file:removed,target:'supp',version}), /not recorded/)
  assert.match(await read({file:'../escape.tex',version}), /project-relative/)
  assert.equal(calls.some(url => url.endsWith('/files') || url.includes('/source/') || url.includes('escape.tex')), false)
})

test('a removed file at a checkout pin uses the revision-specific source response', async () => {
  const calls = []
  const reader = createDocumentReader({serverFetch: async (url, options) => {
    calls.push(url)
    if (url === '/api/projects/demo') return {mainFile:'paper.tex'}
    if (url.endsWith('-source-map.json')) throw new Error('no map')
    assert.equal(options.raw, true)
    if (url.includes('denied.tex')) return new Response('', {status:403})
    assert.equal(url, '/api/projects/demo/source/retired%2Fpart.tex?revision=' + revision)
    return new Response('\\label{lem:sample}', {headers:{'X-TLDA-Source-Revision':revision}})
  }})
  const read = file => reader.readSource({project:'demo',file,ref:'lem:sample',sourceRevision:revision,include:'location'})
  const hit = JSON.parse((await read('retired/part.tex')).content[0].text)
  assert.deepEqual([hit.sourceRevision,hit.line,hit.page],[revision,1,null])
  assert.match((await read('denied.tex')).content[0].text,/HTTP 403/)
  assert.equal(calls.some(url => url.endsWith('/files') || url.endsWith('.tex')), false)
})
