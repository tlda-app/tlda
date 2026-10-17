// A historical Quarto page that is already cached on disk is served with the
// bridge, as the page is when it is first rendered. Boots the worktree server
// isolated (temp DB and projects dir, test port), seeds a cached deck page, a
// cached chapter page, a cached non-root html resource and a cached non-page
// resource under
// history/shadow-<hash7>/quarto/, and requests each over HTTP.
//
// Not covered: the Markdown dispatch path. A cached Markdown page is routed
// through the dispatcher only when the project record names the Markdown
// renderer, and this fixture has no project record, so that branch is never
// taken here.
//
// Positive control: the injectors themselves put each marker into the same
// fixture, so a missing marker in a history response is the route, not the
// marker. The resource must come back byte-for-byte unchanged.
import { spawn } from 'child_process'
import { accessSync, constants, mkdirSync, rmSync, writeFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, join } from 'path'
import { injectBridge, injectSlidesBridge } from '../server/lib/html-injector.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dirname, '..')
const PORT = Number(process.env.PORT || (5194 + (process.pid % 1000)))
const DB = `/tmp/history-cached-bridge-${process.pid}.db`
const PROJECTS = `/tmp/history-cached-bridge-projects-${process.pid}`
// The server serves TLS only when it can read the certificate, so ask the same question.
const useTls = (() => { try { accessSync(`${process.env.HOME}/.config/tlda/localhost+2.pem`, constants.R_OK); return true } catch { return false } })()
if (useTls) process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
const base = `${useTls ? 'https' : 'http'}://localhost:${PORT}`

const NAME = 'cached-history-bridge'
const HASH = 'abcdef0'
const DECK = '<html><body><div class="reveal"><div class="slides"><section id="a"><h2>A</h2></section></div></div></body></html>'
const CHAPTER = '<html><body><main><h1 id="c">Chapter</h1></main></body></html>'
const RESOURCE = 'a staged non-page resource'
const FRAME = '<html><body><p>a staged non-root html resource</p></body></html>'
const SLIDES_MARKER = 'legacySlideLockApplies'
const CHAPTER_MARKER = '_tldaShape'

const seed = (rel, text) => {
  const path = join(PROJECTS, NAME, rel)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}
seed(`history/shadow-${HASH}/quarto/decks/deck.html`, DECK)
seed(`history/shadow-${HASH}/quarto/chapters/chapter.html`, CHAPTER)
seed(`history/shadow-${HASH}/quarto/site_libs/resource.txt`, RESOURCE)
seed(`history/shadow-${HASH}/quarto/site_libs/frame.html`, FRAME)

const srv = spawn('node', ['server/unified-server.mjs', '--i-am-tlda-cli'], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), TLDA_FLEET_DB: DB, PROJECTS_DIR: PROJECTS, TLDA_DEV_SERVER: '1' },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let log = ''
srv.stdout.on('data', d => { log += d }); srv.stderr.on('data', d => { log += d })

function cleanup(code) {
  srv.kill('SIGKILL')
  for (const f of [DB, `${DB}-wal`, `${DB}-shm`]) rmSync(f, { force: true })
  rmSync(PROJECTS, { recursive: true, force: true })
  process.exit(code)
}
const failures = []
const check = (ok, label) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`); if (!ok) failures.push(label) }
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function waitHealth() {
  for (let i = 0; i < 90; i++) {
    // A refused connection before the server listens is the expected wait.
    try { if ((await fetch(`${base}/api/health`)).ok) return true } catch { /* not listening yet, retry */ }
    await sleep(500)
  }
  return false
}
const get = async path => {
  const r = await fetch(`${base}/docs/${NAME}/${path}`)
  return { status: r.status, text: await r.text() }
}

try {
  if (!await waitHealth()) { console.error(`server never healthy.\n${log}`); cleanup(1) }
  check(injectSlidesBridge(DECK).includes(SLIDES_MARKER), 'positive control: the slides injector adds its marker to the deck fixture')
  check(injectBridge(CHAPTER, `/docs/${NAME}/`).includes(CHAPTER_MARKER), 'positive control: the chapter injector adds its marker to the chapter fixture')
  check(injectBridge(FRAME, `/docs/${NAME}/`).includes(CHAPTER_MARKER) && !FRAME.includes(CHAPTER_MARKER), 'positive control: the chapter injector adds its marker to the non-root html fixture')
  check(!DECK.includes(SLIDES_MARKER) && !CHAPTER.includes(CHAPTER_MARKER), 'positive control: neither fixture carries a marker before injection')
  const deck = await get(`history/shadow-${HASH}/quarto/decks/deck.html`)
  check(deck.status === 200 && deck.text.includes(SLIDES_MARKER), `a cached historical deck page carries the slides bridge (status ${deck.status})`)
  const chapter = await get(`history/shadow-${HASH}/quarto/chapters/chapter.html`)
  check(chapter.status === 200 && chapter.text.includes(CHAPTER_MARKER), `a cached historical chapter page carries the chapter bridge (status ${chapter.status})`)
  check(chapter.status === 200 && !chapter.text.includes(SLIDES_MARKER), 'a cached historical chapter page does not get the slides bridge')
  const frame = await get(`history/shadow-${HASH}/quarto/site_libs/frame.html`)
  check(frame.status === 200 && frame.text.includes(CHAPTER_MARKER), `a cached non-root html resource is bridged (status ${frame.status})`)
  const resource = await get(`history/shadow-${HASH}/quarto/site_libs/resource.txt`)
  check(resource.status === 200 && resource.text === RESOURCE, 'a cached non-page resource is served unchanged')
} catch (e) {
  failures.push(`threw: ${e.message}`)
  console.error(log.split('\n').slice(-20).join('\n'))
}
console.log(failures.length ? `${failures.length} FAILED` : 'history-cached-quarto-page-bridge: all ok')
cleanup(failures.length ? 1 : 0)
