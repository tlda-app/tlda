#!/usr/bin/env node
// Does the reader's "Class layer / Mine" control cover the page heading, or a
// book page's breadcrumb, that a student or teacher sees? Run from the tlda
// tree under test (its dist/ built):
//   node tests/classroom-layer-control-clears-heading.browser.mjs <port> <config dir> <out dir> <label> [page dir] [page file]
// READER_TOKEN=tok-prof checks the teacher view instead of the student's.
// The page is made in this run's own server through the app's own API: with
// a page dir, an HTML project of that directory's files (as classroom setup
// links a handout), opened at its page file; without one, a markdown page with
// a "Homework 1" heading. The overlap is measured on screen: the
// control's box against the heading text's box, mapped out of the page iframe
// through its rendered scale. Desktop 1440x900 and phone 390x844.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { chromium } from 'playwright'

const APP = process.cwd()
const [port, configDir, outDir, label, pageDir, pageFile] = process.argv.slice(2)
if (pageDir && !pageFile) { console.error(`a page dir (${pageDir}) needs the page file to open in it`); process.exit(2) }
fs.mkdirSync(outDir, { recursive: true })
const origin = `http://127.0.0.1:${port}`
const COURSE = 'heading-check', TOKEN = process.env.READER_TOKEN || 'tok-bea'
const { ClassroomStore } = await import(path.join(APP, 'server/lib/classroom-store.mjs'))
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'heading-overlap-'))
for (const dir of ['projects', 'home', 'tmp']) fs.mkdirSync(path.join(root, dir), { recursive: true })
const classroomDb = path.join(root, 'classroom.db')
const store = new ClassroomStore(classroomDb)
store.upsertCourse({ id: COURSE, title: 'Heading check', preferredName: 'Instructor' })
store.registerInstructor({ courseId: COURSE, displayName: 'Prof', universityLogin: 'prof', token: 'tok-prof' })
store.registerStudent({ courseId: COURSE, preferredName: 'Bea', universityLogin: 'bea', enrollmentToken: 'tok-bea' })
store.db.close?.()

const child = spawn(process.execPath, ['server/unified-server.mjs', '--i-am-tlda-cli'], { cwd: APP, stdio: ['ignore', 'pipe', 'pipe'],
  env: { PATH: process.env.PATH, HOME: path.join(root, 'home'), TMPDIR: path.join(root, 'tmp'), HOST: '127.0.0.1', PORT: String(port),
    PROJECTS_DIR: path.join(root, 'projects'), TLDA_FLEET_DB: path.join(root, 'fleet.db'), TLDA_CLASSROOM_DB: classroomDb, TLDA_DEV_SERVER: '1',
    TLDA_ENV: 'rt', TLDA_CONFIG_DIR: configDir, TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1', GIT_CEILING_DIRECTORIES: root,
    TLDA_TLS_CERT: path.join(root, 'no-tls/c'), TLDA_TLS_KEY: path.join(root, 'no-tls/k'),
    TLDA_TLS_CERT_TAILNET: path.join(root, 'no-tls/tc'), TLDA_TLS_KEY_TAILNET: path.join(root, 'no-tls/tk'),
    TLDA_FLEET_SERVER: origin, TLDA_SELF_BASE_URL: origin } })
let serverLog = ''
child.stdout.on('data', c => { serverLog += c }); child.stderr.on('data', c => { serverLog += c })
const finish = code => { if (child.exitCode == null) child.kill('SIGTERM'); fs.writeFileSync(path.join(outDir, `server-${label}.log`), serverLog); fs.rmSync(root, { recursive: true, force: true }); process.exit(code) }
for (const deadline = Date.now() + 90_000; !serverLog.includes('Unified server running');) {
  if (child.exitCode != null || Date.now() > deadline) { console.error(serverLog.slice(-3000)); finish(2) }
  await new Promise(r => setTimeout(r, 50))
}
const api = async (method, route, body) => {
  const r = await fetch(origin + route, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body && JSON.stringify(body) })
  return { status: r.status, text: await r.text() }
}

const filesOf = (dir, prefix = '') => fs.readdirSync(path.join(dir, prefix), { withFileTypes: true }).flatMap(entry => {
  const rel = prefix ? `${prefix}/${entry.name}` : entry.name
  return entry.isDirectory() ? filesOf(dir, rel) : [rel]
})
let project, file
{
  let created, pushed
  if (pageDir) {
    project = 'heading-check-page'; file = pageFile
    const paths = filesOf(pageDir)
    if (!paths.includes(file)) { console.error(`${file} is not in ${pageDir}`); finish(2) }
    created = await api('POST', '/api/projects', { name: project, title: project, mainFile: file, format: 'html', documentRoots: [file] })
    pushed = await api('POST', `/api/projects/${project}/source-room/files`, { sourceManifest: paths, expectedRevision: null, editedBy: 'heading-check',
      files: paths.map(rel => ({ path: rel, encoding: 'base64', content: fs.readFileSync(path.join(pageDir, rel)).toString('base64') })) })
  } else {
    project = 'heading-check-md'; file = 'main.html'
    created = await api('POST', '/api/projects', { name: project, title: 'Homework 1', mainFile: 'main.md', format: 'markdown', documentRoots: ['main.md'] })
    const content = '# Homework 1\n\nAnswer both exercises. Show your work.\n\n**Exercise 1** Add the first ten positive integers.\n'
    pushed = await api('POST', `/api/projects/${project}/source-room/files`, { sourceManifest: ['main.md'], expectedRevision: null, editedBy: 'heading-check',
      files: [{ path: 'main.md', encoding: 'base64', content: Buffer.from(content).toString('base64') }] })
  }
  console.log('# project', project, created.status, pushed.status, pushed.text.slice(0, 160))
  let built = null
  for (const deadline = Date.now() + 300_000; Date.now() < deadline;) {
    const p = JSON.parse((await api('GET', `/api/projects/${project}`)).text)
    if (['success', 'failed', 'error'].includes(p.buildStatus)) { built = p; break }
    await new Promise(r => setTimeout(r, 1000))
  }
  console.log('# build', built?.buildStatus, JSON.stringify(built?.pages || null).slice(0, 200))
  if (!pageDir) {
    const info = JSON.parse((await api('GET', `/docs/${project}/page-info.json`)).text || '[]')
    file = info[0]?.file || file
  }
  if (built?.buildStatus !== 'success') { console.error(serverLog.slice(-3000)); finish(3) }
}

const browser = await chromium.launch()
const results = []
for (const [name, viewport] of [['desktop', { width: 1440, height: 900 }], ['phone', { width: 390, height: 844 }]]) {
  const context = await browser.newContext({ viewport, serviceWorkers: 'block' })
  const page = await context.newPage()
  await page.goto(`${origin}/classroom.html?course=${COURSE}&classroomToken=${TOKEN}`)
  await page.waitForSelector('table', { timeout: 30000 }).catch(() => {})
  await page.goto(`${origin}/classroom.html?course=${COURSE}&project=${project}&document=${project}&file=${encodeURIComponent(file)}`)
  await page.waitForSelector('.classroom-layer-controls', { timeout: 30000 })
  await page.waitForSelector('.tl-shape[data-shape-type="html-page"] iframe', { timeout: 30000 })
  await page.waitForTimeout(4000)
  const frame = page.frames().find(f => f.url().includes(`/docs/${project}/`))
  const control = await page.locator('.classroom-layer-controls').boundingBox()
  const iframe = page.locator('.tl-shape[data-shape-type="html-page"] iframe').first()
  const box = await iframe.boundingBox()
  const inner = await iframe.evaluate(el => ({ w: el.clientWidth, h: el.clientHeight }))
  // Every heading the page shows, and its breadcrumb: the title block, each
  // h1-h3, and a Quarto book page's breadcrumb trail, as the boxes of their
  // text.
  const texts = await frame.evaluate(() => [...document.querySelectorAll('h1, h2, h3, .title, .quarto-page-breadcrumbs, nav[aria-label="breadcrumb"]')].map(h => {
    const range = document.createRange(); range.selectNodeContents(h)
    const r = range.getBoundingClientRect()
    return { text: h.textContent.trim().replace(/\s+/g, ' '), left: r.left, top: r.top, width: r.width, height: r.height }
  }).filter(r => r.width > 0 && r.height > 0))
  const scale = box.width / inner.w
  const headings = texts.map(t => {
    const b = { x: box.x + t.left * scale, y: box.y + t.top * scale, width: t.width * scale, height: t.height * scale }
    const overlap = Math.max(0, Math.min(control.x + control.width, b.x + b.width) - Math.max(control.x, b.x))
      * Math.max(0, Math.min(control.y + control.height, b.y + b.height) - Math.max(control.y, b.y))
    return { text: t.text, box: b, overlapPx2: overlap }
  })
  const overlap = headings.length ? headings.reduce((sum, h) => sum + h.overlapPx2, 0) : null
  await page.screenshot({ path: path.join(outDir, `${label}-${name}.png`) })
  const toolbar = (await page.locator('.classroom-toolbar').first().innerText().catch(() => '')).replace(/\s+/g, ' ')
  const me = await page.evaluate(async course => {
    const token = new URLSearchParams(location.search).get('classroomToken') || localStorage.getItem('classroomToken') || null
    const r = await fetch(`/api/classroom/me?course=${course}`, { credentials: 'include' })
    return { status: r.status, body: (await r.text()).slice(0, 200), storage: Object.keys(localStorage).filter(k => /token|classroom/i.test(k)) }
  }, COURSE)
  const row = { label, viewport: name, toolbar, me, control, headings, overlapPx2: overlap, covered: overlap > 0 }
  results.push(row)
  console.log(JSON.stringify(row))
  await context.close()
}
await browser.close()
fs.writeFileSync(path.join(outDir, `${label}.json`), JSON.stringify(results, null, 1))
finish(results.every(row => row.overlapPx2 === 0) ? 0 : 1)
