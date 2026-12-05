import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { changedLineRecords, positionedPage, renderedSpan } from '../server/lib/history-rendered-text.mjs'

// Synthetic one-rectangle font, 500-unit advances in a 1000-unit em.
// No paper fonts or text are needed to exercise real WOFF2 metrics.
const font = readFileSync(new URL('./fixtures/history-test-advance.woff2', import.meta.url)).toString('base64')
function svg(runs) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-72 -72 612 792"><style>
@font-face{font-family:Probe;src:url(data:application/x-font-woff2;base64,${font}) format('woff2');}
text.f1 {font-family:Probe;font-size:10px}</style><g id="page">${runs.map(([x,y,word]) =>
    `<text class="f1" x="${x}" y="${y}">${word}</text>`).join('')}</g></svg>`
}
function span(page, line, word, ys, source = line) {
  const colStart = line.indexOf(word)
  return renderedSpan(positionedPage(page), source, line, { colStart, colEnd: colStart + word.length },
    ys.map(y => ({ y: y * 72.27 / 72 })))
}

test('a uniquely invoked title uses its measured substring, including the advance inside a text run', () => {
  const line = '\\title{First, copper, orbit}'
  const lines = [line, '\\maketitle']
  const info = { lineNum: 1, colStart: 12, colEnd: 20 }
  const records = [{ inputId: 7, page: 1, line: 2, y: 18 * 72.27 / 72 }]
  const map = { records }
  assert.deepEqual(changedLineRecords(map, 7, lines, info), records)
  assert.deepEqual(span(svg([[12,18,'First,'],[45,18,'copper,'],[84,18,'orbit']]),line,', copper,',[18]),
    [{ y:18, xStart:37, xEnd:80 }])
  assert.throws(() => changedLineRecords(map, 7, [...lines, '\\maketitle'], info), /no SyncTeX/)
  assert.throws(() => changedLineRecords(map, 9, lines, info), /no SyncTeX/)
})

test('a repeated deletion is identified by its unique context and split at the actual wrap', () => {
  const source = 'north on it again\nsouth on it once'
  const page = svg([[10,8,'north'],[39,8,'on'],[-9,20,'it'],[5,20,'again'],
    [10,40,'south'],[39,40,'on'],[52,40,'it'],[66,40,'once']])
  assert.deepEqual(span(page,source.split('\n')[0],'on it',[8,20],source),
    [{y:8,xStart:39,xEnd:49},{y:20,xStart:-9,xEnd:1}])
  assert.throws(() => span(page,'on it','on it',[8,20],source), /unique/)
})

test('same words in two renders retain their own horizontal position and baseline', () => {
  for (const [x,y] of [[11,27],[63,42]]) {
    const page = svg([[x,y,'added'],[x+29,y,'piece']])
    assert.deepEqual(span(page,'added piece','added',[y]),[{ y,xStart:x,xEnd:x+25 }])
    assert.throws(() => span(page,'added piece','added',[100]), /baseline/)
  }
})

test('missing words, ambiguous rendering and a missing word break cannot yield a mark', () => {
  const pg = svg([[0,0,'a'],[10,0,'rat'],[0,20,'a'],[10,20,'rat']])
  assert.throws(() => span(pg,'a rat','rat',[0,20]), /unique/)
  assert.throws(() => span(pg,'a cat','cat',[0,20]), /unique/)
  assert.throws(() => span(svg([[0,0,'a'],[300,0,'rat']]),'a rat','a rat',[0]), /unique/)
  const covered = svg([[0,0,'rat']]).replace('</g>', '<rect x="0" y="-10" width="50" height="15"/></g>')
  assert.throws(() => span(covered,'rat','rat',[0]), /intersects/)
  assert.throws(() => span(svg([[0,0,'muskrat']]),'rat','rat',[0]), /unique/)
  assert.throws(() => span(svg([[0,0,'arat']]),'a rat','rat',[0]), /unique/)
})

test('unsupported transforms, competing font styles and absent font data refuse geometry', () => {
  const page = svg([[12,12,'abc']])
  for (const invalid of [page.replace('<g id', '<g transform="scale(2)" id'),
    page.replace('</style>','text.f1 {font-family:Probe;font-size:18px}</style>'),
    page.replace('font-family:Probe;src:', 'font-family:Other;src:')]) assert.throws(() => positionedPage(invalid))
})

test('measured typeset punctuation, complete ligatures and a discretionary hyphen keep their original glyph boxes', () => {
  const line = "Calf's shelf---a gift from saffron."
  const pg = svg([[10,8,'Calf’s'],[44,8,'shelf—a'],[84,8,'gift'],[108,8,'from'],[132,8,'saﬀ-'],[10,20,'ron.']])
  assert.deepEqual(span(pg,line,line,[8,20]),[
    {y:8,xStart:10,xEnd:152},{y:20,xStart:10,xEnd:30},
  ])
  assert.throws(() => span(pg,line,'saf',[8,20]), /unique/)
  assert.throws(() => span(pg.replace('saﬀ-', 'saﬀ,'),line,line,[8,20]), /unique/)
  assert.throws(() => span(pg,line,line,[8]), /baseline/)
})

test('the owning native baseline can distinguish two printed copies but a tie refuses both', () => {
  const pg = svg([[10,8,'amber'],[39,8,'box'],[10,24,'amber'],[39,24,'box']])
  assert.deepEqual(span(pg,'amber box','amber',[24]),[{y:24,xStart:10,xEnd:35}])
  assert.throws(() => span(pg,'amber box','amber',[8,24]), /unique/)
  assert.throws(() => span(svg([[10,8,'amber'],[39,8,'box'],[70,8,'amber'],[99,8,'box']]),'amber box','amber',[8]), /unique/)
  const uncertain = svg([[10,8,'amber'],[39,8,'box'],[10,24,'amber'],[37,24,'box']])
  assert.throws(() => span(uncertain,'amber box','amber',[8,24]), /unique/)
  const partial = svg([[10,8,'saffron'],[49,8,'drops'],[10,24,'saﬀron'],[44,24,'drops']])
  assert.throws(() => span(partial,'saffron drops','saf',[8,24]), /unique/)
})

test('a tightly justified row needs complete literal text and a native x anchor in each uncertain gap', () => {
  const line = 'tile pin amber', info = {colStart:5,colEnd:8}
  const runs = [[0,8,'tile'],[22,8,'pin'],[39,8,'amber']]
  const p = positionedPage(svg(runs),1)
  const points = [21,38].map(x=>({page:1,x:x*72.27/72,y:8*72.27/72}))
  assert.deepEqual(renderedSpan(p,line,line,info,points),[{page:1,y:8,xStart:22,xEnd:37}])
  for (const invalid of [points.slice(0,1),points.map(r=>({...r,x:r.x+20})),points.map(r=>({...r,y:r.y+20}))]) {
    assert.throws(() => renderedSpan(p,line,line,info,invalid))
  }
  assert.throws(() => renderedSpan(positionedPage(svg([...runs,[70,8,'extra']]),1),line,line,info,points))
  assert.throws(() => renderedSpan(p,line+'\n'+line,line,info,points))
  const afterUnicode = '🍀{}'+line
  const at = afterUnicode.indexOf('pin')
  assert.deepEqual(renderedSpan(p,afterUnicode,afterUnicode,{colStart:at,colEnd:at+3},points),
    [{page:1,y:8,xStart:22,xEnd:37}])
  const wrapped = 'headtile pin amber'
  const wrappedInfo = {colStart:9,colEnd:12}
  const wrappedPage = word => positionedPage(svg([[10,4,word],...runs]),1)
  assert.deepEqual(renderedSpan(wrappedPage('head-'),wrapped,wrapped,wrappedInfo,points),
    [{page:1,y:8,xStart:22,xEnd:37}])
  assert.throws(() => renderedSpan(wrappedPage('tail-'),wrapped,wrapped,wrappedInfo,points))
})

test('a split source line keeps each measured fragment on its own page', async () => {
  const { renderedSpanOnPages } = await import('../server/lib/history-rendered-text.mjs')
  const line = 'amber box silver tray'
  const pages = [positionedPage(svg([[10,24,'amber'],[39,24,'box']]),1),
    positionedPage(svg([[20,8,'silver'],[54,8,'tray']]),2)]
  const records = [{page:1,y:24*72.27/72},{page:2,y:8*72.27/72}]
  const place = (layouts,info,recs=records) => renderedSpanOnPages(layouts,line,line,info,recs)
  assert.deepEqual(place(pages,{colStart:6,colEnd:16}),[
    {page:1,y:24,xStart:39,xEnd:54},{page:2,y:8,xStart:20,xEnd:50},
  ])
  assert.deepEqual(place(pages,{colStart:17,colEnd:21}),[{page:2,y:8,xStart:54,xEnd:74}])
  assert.throws(() => place(pages.slice(0,1),{colStart:6,colEnd:16}), /missing.*2/)
  assert.throws(() => place([pages[0],positionedPage(svg([[20,8,'silver'],[54,8,'tray']]),3)],
    {colStart:6,colEnd:16},[records[0],{...records[1],page:3}]), /unique/)
  const repeat = [1,2].map(page => positionedPage(svg([[10,8,'amber'],[39,8,'box']]),page))
  const atEight = [1,2].map(page => ({page,y:8*72.27/72}))
  assert.throws(() => renderedSpanOnPages(repeat,'amber box','amber box',{colStart:0,colEnd:5},atEight), /unique/)
})

test('ordinary whole-document request uses the published source and each pane’s cached bytes', async t => {
  const { execFileSync } = await import('node:child_process')
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const { gzipSync } = await import('node:zlib')
  const { createHash } = await import('node:crypto')
  const express = (await import('express')).default
  const store = await import('../server/lib/project-store.mjs')
  const rooms = await import('../server/lib/sync-rooms.mjs')
  const { writeSentinel } = await import('../server/lib/sentinel.mjs')
  const routes = (await import('../server/routes/history.mjs')).default
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'rendered-tex-test-'))
  const oldPath = process.env.PATH
  let server
  t.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve))
    rooms.closeAllRooms()
    await store.closeProjectStore()
    process.env.PATH = oldPath
    rmSync(root,{recursive:true,force:true})
  })
  const projects = join(root,'projects')
  await store.initProjectStore(projects)
  rooms.initSyncRooms(projects)
  const name = 'glyph-control', file = 'notes.tex'
  await store.createProject({ name, documentRoots: [{ path: file, format: 'svg' }] })
  await store.updateProject(name,{targets:[{texBase:'notes',mainFile:file,pages:1}]})
  const src = store.sourceDir(name), out = store.outputDir(name), dir = store.projectDir(name)
  const repo = join(dir,'shadow-repo'), bin = join(root,'bin')
  for (const d of [src,out,repo,bin]) mkdirSync(d,{recursive:true})
  const git = (...args) => execFileSync('git',args,{cwd:repo,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim()
  git('init'); git('config','user.email','test@example.invalid'); git('config','user.name','fixture')
  const commit = text => {
    writeFileSync(join(repo,file),text)
    git('add',file); git('commit','-m','synthetic revision')
    return git('rev-parse','HEAD')
  }
  const oldInput = commit('before copper after\n')
  git('commit','--allow-empty','-m','selected occurrence','-m','Tlda-Build-Tree: '+oldInput)
  const old = git('rev-parse','HEAD')
  const current = commit('before silver after\n')
  const occurrence = {sourceRevision:current,commitHash:current,acceptSeq:41,buildReadyAt:12345}
  await writeSentinel('doc-'+name,{...occurrence,timestamp:12345})
  writeFileSync(join(out,'build.stamp'),'41')
  // An unpublished edit must not masquerade as the displayed source.
  writeFileSync(join(src,file),'unpublished draft\n')
  const oldDir = join(dir,'history','shadow-'+old.slice(0,7))
  mkdirSync(oldDir,{recursive:true})
  const map = (input,y) => gzipSync(`SyncTeX Version:1\nInput:1:${input}\nUnit:1\nMagnification:1000\n{1\nx1,1:0,${Math.round(y*72.27/72*65536)}\n}\n`)
  writeFileSync(join(out,'notes.synctex.gz'),map(join(src,file),18))
  writeFileSync(join(oldDir,'notes.synctex.gz'),map('/tmp/tlda-shadow-'+name+'-'+old.slice(0,7)+'-1730000000000/'+file,27))
  writeFileSync(join(oldDir,'notes.meta.json'),JSON.stringify({pages:1}))
  const oldPage = svg([[2,27,'before'],[36,27,'copper'],[70,27,'after']])
  const newPage = svg([[40,18,'before'],[74,18,'silver'],[108,18,'after']])
  writeFileSync(join(oldDir,'notes-page-1.svg'),oldPage)
  writeFileSync(join(out,'notes-page-1.svg'),newPage)
  // Control semantic classification only; every source/position check uses the real route.
  writeFileSync(join(bin,'latexdiff'), "#!/bin/sh\nprintf '%s\\n' '\\DIFdel{copper}\\DIFadd{silver}'\n",{mode:0o755})
  process.env.PATH = bin+':'+oldPath
  const app=express();app.use(express.json());app.use('/api/projects/:name/history',routes)
  server=app.listen(0,'127.0.0.1')
  await new Promise(resolve=>server.once('listening',resolve))
  const post=async (revision=old, currentOccurrence=occurrence, historicalRevision=revision, page=1, overrides={}) => {
    const resp=await fetch(`http://127.0.0.1:${server.address().port}/api/projects/${name}/history/diff-region`,{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({
        hash7:revision.slice(0,7),historicalRevision,page,pdfYMin:0,pdfYMax:792,triggerId:'whole-doc:'+revision,publish:false,currentOccurrence,...overrides,
      }),
    })
    return [resp.status,await resp.json()]
  }
  // An unloaded history target must not start the DVI/metadata recipes.
  rmSync(join(oldDir,'notes.meta.json'))
  const { readdirSync } = await import('node:fs')
  const before = readdirSync(oldDir)
  const [absentLayout,layoutProblem] = await post()
  assert.equal(absentLayout,422)
  assert.match(layoutProblem.error,/Missing or stale cached/)
  assert.equal(layoutProblem.shapes,undefined)
  assert.deepEqual(readdirSync(oldDir),before)
  writeFileSync(join(oldDir,'notes.meta.json'),JSON.stringify({pages:1}))
  const [status,result]=await post()
  assert.equal(status,200,JSON.stringify(result))
  assert.deepEqual(result.shapes.map(s=>[s.meta.diffType,s.x,s.y]),[
    ['addition',(74+72)*(800/612),(18+72)*(800/612)-3],
    ['deletion',(36+72)*(800/612)+848,(27+72)*(800/612)-3],
  ])
  const digest=s=>createHash('sha256').update(s).digest('hex')
  assert.deepEqual(result.pageProofs,[
    {pane:'current',page:1,sha256:digest(newPage)}, {pane:'historical',page:1,sha256:digest(oldPage)},
  ])
  // The current producer names the extraction directory for the immutable
  // render input. Its selected history revision can have a different SHA.
  const { checkoutHistoricalRenderInput } = await import('../server/lib/shadow-repo.mjs')
  const extracted = await checkoutHistoricalRenderInput(name,old)
  const producer = realpathSync(extracted)
  try { assert.equal(readFileSync(join(producer,file),'utf8'),'before copper after\n') }
  finally { rmSync(extracted,{recursive:true,force:true}) }
  const setHeader = path => writeFileSync(join(oldDir,'notes.synctex.gz'),map(path,27))
  setHeader(join(producer,file))
  await store.updateProject(name,{targets:[{texBase:'notes',mainFile:file,pages:2}]})
  writeFileSync(join(oldDir,'notes.meta.json'),JSON.stringify({pages:2}))
  const splitMap = input => gzipSync(`SyncTeX Version:1\nInput:1:${input}\nUnit:1\nMagnification:1000\n{1\nx1,1:0,0\n}\n{2\nx1,1:0,0\n}\n`)
  const leadPage = svg([[20,0,'before']])
  for (const [dir,input,word] of [[oldDir,join(producer,file),'copper'],[out,join(src,file),'silver']]) {
    writeFileSync(join(dir,'notes.synctex.gz'),splitMap(input))
    writeFileSync(join(dir,'notes-page-1.svg'),leadPage)
    writeFileSync(join(dir,'notes-page-2.svg'),svg([[10,0,word],[44,0,'after']]))
  }
  for (const page of [1,2]) {
    const [splitStatus,body] = await post(old,occurrence,old,page)
    assert.equal(splitStatus,200,JSON.stringify(body))
    assert.deepEqual(body.shapes.map(shape=>shape.meta.diffType),page === 1 ? [] : ['addition','deletion'])
    assert.deepEqual(body.pageProofs,[
      {pane:'current',page:1,sha256:digest(leadPage)},
      {pane:'current',page:2,sha256:digest(svg([[10,0,'silver'],[44,0,'after']]))},
      {pane:'historical',page:1,sha256:digest(leadPage)},
      {pane:'historical',page:2,sha256:digest(svg([[10,0,'copper'],[44,0,'after']]))},
    ])
  }
  // A preceding target has 48 more pages in this publication. The result
  // names each mark's own global display page, including a two-page witness.
  const preceding = {texBase:'preface',mainFile:'preface.tex',pages:71}
  const chapter = {texBase:'notes',mainFile:file,pages:2}
  await store.updateProject(name,{targets:[preceding,chapter]})
  writeFileSync(join(oldDir,'preface.meta.json'),JSON.stringify({pages:23}))
  const [shiftedStatus,shifted] = await post(old,occurrence,old,73)
  assert.equal(shiftedStatus,200,JSON.stringify(shifted))
  assert.deepEqual(shifted.pageProofs.map(p=>[p.pane,p.page]),[
    ['current',72],['current',73],['historical',24],['historical',25],
  ])
  assert.deepEqual(shifted.shapes.map(s=>[s.meta.diffType,s.meta.diffPage]),[
    ['addition',73],['deletion',25],
  ])
  await store.updateProject(name,{targets:[chapter]})
  rmSync(join(out,'notes-page-2.svg'))
  const [missingNeighbor,missingDetail]=await post()
  assert.equal(missingNeighbor,422)
  assert.match(missingDetail.detail,/cached current notes-page-2.svg missing/)
  assert.equal(missingDetail.shapes,undefined)
  await store.updateProject(name,{targets:[{texBase:'notes',mainFile:file,pages:1}]})
  writeFileSync(join(oldDir,'notes.meta.json'),JSON.stringify({pages:1}))
  setHeader(join(producer,file))
  writeFileSync(join(out,'notes.synctex.gz'),map(join(src,file),18))
  writeFileSync(join(oldDir,'notes-page-1.svg'),oldPage)
  writeFileSync(join(out,'notes-page-1.svg'),newPage)
  const [modern,modernResult] = await post()
  assert.equal(modern,200,JSON.stringify(modernResult))
  assert.deepEqual(modernResult,result)
  for (const wrong of [
    join(producer.replace(oldInput.slice(0,7),current.slice(0,7)),file),
    join(producer.replace(name,'other-project'),file),
    join(root,producer.split('/').at(-1),file),
    join(producer,'elsewhere',file),
  ]) {
    setHeader(wrong)
    const [bad,body] = await post()
    assert.equal(bad,422)
    assert.equal(body.shapes,undefined)
  }
  setHeader(join(producer,file))
  // Reading the historical side of the very same SHA cannot replace the current SVG.
  const selfDir=join(dir,'history','shadow-'+current.slice(0,7))
  mkdirSync(selfDir,{recursive:true})
  writeFileSync(join(selfDir,'notes.meta.json'),JSON.stringify({pages:1}))
  writeFileSync(join(selfDir,'notes-page-1.svg'),newPage)
  writeFileSync(join(selfDir,'notes.synctex.gz'),map(join(src,file),18))
  rmSync(join(out,'notes-page-1.svg'))
  const [missing,problem]=await post()
  assert.equal(missing,422);assert.match(problem.detail,/current.*notes\.tex:1.*ENOENT/);assert.equal(problem.shapes,undefined)
  const [same,empty]=await post(current)
  assert.equal(same,200);assert.deepEqual(empty,{shapeIds:[],shapes:[],pageProofs:[],unverified:[]})
  for (const revision of [old, current]) {
    const [status,body] = await post(revision,occurrence,revision,1,{currentOccurrence:undefined,historicalRevision:undefined})
    assert.equal(status,428)
    assert.match(body.error,/reload this tab/i)
    assert.match(body.detail,/displayed.*version/i)
    assert.equal(body.shapes,undefined)
  }
  const [wrongOccurrence,error]=await post(old,{...occurrence,acceptSeq:40})
  assert.equal(wrongOccurrence,422);assert.match(error.detail,/build stamp/)

  const [wrongHistory,historyError]=await post(old,occurrence,current)
  assert.equal(wrongHistory,422);assert.match(historyError.detail,/selected historical revision/)

  const unpaired = `SyncTeX Version:1\nInput:1:${join(src,'other.tex')}\nUnit:1\nMagnification:1000\n{1\nx1,1:0,65536\n}\n`
  writeFileSync(join(selfDir,'notes.synctex.gz'),gzipSync(unpaired))
  const [unpairedStatus,unpairedProblem]=await post(current)
  assert.equal(unpairedStatus,422);assert.match(unpairedProblem.detail,/Unpaired historical input other.tex/)
  assert.equal(unpairedProblem.shapes,undefined)

  // A historical SVG for the accepted revision cannot supply the current BBL.
  const withBbl = `SyncTeX Version:1\nInput:1:${join(src,file)}\nInput:2:${join(out,'notes.bbl')}\nUnit:1\nMagnification:1000\n{1\nx1,1:0,65536\nx2,1:0,65536\n}\n`
  writeFileSync(join(out,'notes.synctex.gz'),gzipSync(withBbl))
  writeFileSync(join(selfDir,'notes.bbl'),'historical bytes')
  const [bblStatus,bblProblem]=await post(current)
  assert.equal(bblStatus,404);assert.equal(bblProblem.unsupported,'bbl-not-published')
  assert.equal(bblProblem.shapes,undefined)
})

test('a change mixing prose and math marks the verified prose and lists the math unverified', async t => {
  const { execFileSync } = await import('node:child_process')
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const { gzipSync } = await import('node:zlib')
  const express = (await import('express')).default
  const store = await import('../server/lib/project-store.mjs')
  const rooms = await import('../server/lib/sync-rooms.mjs')
  const { writeSentinel } = await import('../server/lib/sentinel.mjs')
  const routes = (await import('../server/routes/history.mjs')).default
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'rendered-tex-mixed-'))
  const oldPath = process.env.PATH
  let server
  t.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve))
    rooms.closeAllRooms()
    await store.closeProjectStore()
    process.env.PATH = oldPath
    rmSync(root,{recursive:true,force:true})
  })
  const projects = join(root,'projects')
  await store.initProjectStore(projects)
  rooms.initSyncRooms(projects)
  const name = 'glyph-mixed', file = 'notes.tex'
  await store.createProject({ name, documentRoots: [{ path: file, format: 'svg' }] })
  await store.updateProject(name,{targets:[{texBase:'notes',mainFile:file,pages:1}]})
  const src = store.sourceDir(name), out = store.outputDir(name), dir = store.projectDir(name)
  const repo = join(dir,'shadow-repo'), bin = join(root,'bin')
  for (const d of [src,out,repo,bin]) mkdirSync(d,{recursive:true})
  const git = (...args) => execFileSync('git',args,{cwd:repo,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim()
  git('init'); git('config','user.email','test@example.invalid'); git('config','user.name','fixture')
  const commit = text => {
    writeFileSync(join(repo,file),text)
    git('add',file); git('commit','-m','synthetic revision')
    return git('rev-parse','HEAD')
  }
  const oldInput = commit('before copper after\n')
  git('commit','--allow-empty','-m','selected occurrence','-m','Tlda-Build-Tree: '+oldInput)
  const old = git('rev-parse','HEAD')
  const current = commit('before silver $x$ after\n')
  const occurrence = {sourceRevision:current,commitHash:current,acceptSeq:41,buildReadyAt:12345}
  await writeSentinel('doc-'+name,{...occurrence,timestamp:12345})
  writeFileSync(join(out,'build.stamp'),'41')
  writeFileSync(join(src,file),'before silver $x$ after\n')
  const oldDir = join(dir,'history','shadow-'+old.slice(0,7))
  mkdirSync(oldDir,{recursive:true})
  const { checkoutHistoricalRenderInput } = await import('../server/lib/shadow-repo.mjs')
  const extracted = await checkoutHistoricalRenderInput(name,old)
  const producer = realpathSync(extracted)
  t.after(() => rmSync(extracted,{recursive:true,force:true}))
  const map = (input,y) => gzipSync(`SyncTeX Version:1\nInput:1:${input}\nUnit:1\nMagnification:1000\n{1\nx1,1:0,${Math.round(y*72.27/72*65536)}\n}\n`)
  writeFileSync(join(out,'notes.synctex.gz'),map(join(src,file),18))
  writeFileSync(join(oldDir,'notes.synctex.gz'),map(join(producer,file),27))
  writeFileSync(join(oldDir,'notes.meta.json'),JSON.stringify({pages:1}))
  writeFileSync(join(oldDir,'notes-page-1.svg'),svg([[2,27,'before'],[36,27,'copper'],[70,27,'after']]))
  writeFileSync(join(out,'notes-page-1.svg'),svg([[40,18,'before'],[74,18,'silver'],[108,18,'x'],[118,18,'after']]))
  writeFileSync(join(bin,'latexdiff'), "#!/bin/sh\nprintf '%s\\n' 'before \\DIFdel{copper}\\DIFadd{silver $x$} after'\n",{mode:0o755})
  process.env.PATH = bin+':'+oldPath
  const app=express();app.use(express.json());app.use('/api/projects/:name/history',routes)
  server=app.listen(0,'127.0.0.1')
  await new Promise(resolve=>server.once('listening',resolve))
  const resp=await fetch(`http://127.0.0.1:${server.address().port}/api/projects/${name}/history/diff-region`,{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({
      hash7:old.slice(0,7),historicalRevision:old,page:1,pdfYMin:0,pdfYMax:792,triggerId:'whole-doc:'+old,publish:false,currentOccurrence:occurrence,
    }),
  })
  const body = await resp.json()
  assert.equal(resp.status,200,JSON.stringify(body))
  assert.deepEqual(body.shapes.map(s=>[s.meta.diffType,s.x,s.y]),[
    ['addition',(74+72)*(800/612),(18+72)*(800/612)-3],
    ['deletion',(36+72)*(800/612)+848,(27+72)*(800/612)-3],
  ])
  assert.deepEqual(body.unverified,[
    {pane:'current',file,line:1,pages:[1],text:'$x$',reason:'not literal prose'},
  ])
})

test('hyperref anchor views are admitted only as inert children of the page defs', () => {
  const page = svg([[12,18,'First']])
  const anchored = page.replace('<style>', "<defs><view id='loc7' viewBox='14.3998 56.2154 439.976 646.044'/></defs><style>")
  assert.equal(positionedPage(anchored, 1).glyphs.length, positionedPage(page, 1).glyphs.length)
  assert.throws(() => positionedPage(page.replace('<g id="page">', "<g id=\"page\"><view id='loc7' viewBox='0 0 1 1'/>"), 1), /nesting/)
  assert.throws(() => positionedPage(anchored.replace('</defs>', "<rect x='0' y='0' width='1' height='1'/></defs>"), 1), /nesting/)
  assert.throws(() => positionedPage(anchored.replace("<view id='loc7'", "<view id='loc7' style='x'"), 1), /layout/)
})
