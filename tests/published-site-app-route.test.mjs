// The published site's reader route, mounted by the unified server.
//
// With `pages: files` and TLDA_STATIC_DIR, the server mounts a published site
// at /publication/. A reader link /publication/app/<page> redirects to the
// site's shell with the page as `location`, and the reader's canvas then loads
// <base><location> as its page. The site's own reader stubs and its document
// manifest name pages from the site root (`static/book/...`), so the route's
// `location` must too, or the canvas asks for a page that does not exist.
//
// The site here holds only the files this route reads: the shell, one chapter,
// and the stub the publisher writes for that chapter.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import net from 'node:net'
import { publishedAppRedirects } from '../shared/publication-redirects.mjs'

const ROOT = join(import.meta.dirname, '..')
const CHAPTER = 'book/chapters/chapter-one.html'
const HEADING = 'One chapter of the course'
const COURSE = 'sandbox'

async function unusedPort() {
  return new Promise(resolve => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

test('the mounted /app/ route gives the reader the page the site names, and that page is served', { timeout: 120_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-published-app-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const site = join(dir, 'site')
  mkdirSync(join(site, 'static/book/chapters'), { recursive: true })
  mkdirSync(join(site, 'app/book/chapters'), { recursive: true })
  writeFileSync(join(site, 'app.html'), '<!doctype html><html><head><title>Reader</title></head><body><div id="root"></div></body></html>\n')
  writeFileSync(join(site, 'static', CHAPTER), `<!doctype html><html><head><title>${HEADING}</title></head><body><main><h1>${HEADING}</h1><p>Its text.</p></main></body></html>\n`)
  // The publisher's own stub for that chapter, written by the function the
  // publisher writes it with. It names the page from the site root.
  const stub = publishedAppRedirects([`static/${CHAPTER}`], { courseId: COURSE }).get(`app/${CHAPTER}`)
  assert.ok(stub, `the publisher writes a stub for app/${CHAPTER}`)
  writeFileSync(join(site, 'app', CHAPTER), stub)
  const stubHref = /<meta http-equiv="refresh" content="0; url=([^"]*)">/.exec(stub)?.[1]?.replace(/&quot;/g, '"').replace(/&amp;/g, '&')
  assert.ok(stubHref, `the stub names where it goes: ${stub}`)
  const stubTarget = new URL(stubHref, `http://site/app/${CHAPTER}`)
  const stubLocation = stubTarget.searchParams.get('location')

  const port = await unusedPort()
  const config = join(dir, 'config')
  mkdirSync(config)
  writeFileSync(join(config, 'server.yaml'), '{}\n')
  writeFileSync(join(config, 'daemon.yaml'), ['environments:', '  default: local', '  values:', '    local:',
    `      database: http://127.0.0.1:${port}`, `      store: http://127.0.0.1:${port}`, '      pages: files', '      licenseKey: ""', ''].join('\n'))
  const child = spawn(process.execPath, ['server/unified-server.mjs', '--i-am-tlda-cli'], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      PROJECTS_DIR: join(dir, 'projects'),
      TLDA_FLEET_DB: join(dir, 'fleet.db'),
      TLDA_CLASSROOM_DB: join(dir, 'classroom.db'),
      TLDA_SOURCE_BINDING_REGISTRY_PATH: join(dir, 'bindings.json'),
      TLDA_CONFIG_DIR: config,
      TLDA_ENV: 'local',
      TLDA_STATIC_DIR: site,
      TLDA_DEV_SERVER: '1',
      TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1',
      // Plain HTTP, whatever the host holds: the server serves HTTPS when it
      // can read a certificate pair, by default the mkcert pair under HOME,
      // and this test speaks http:// to 127.0.0.1. On a machine with that pair
      // (the Mini) every request failed with "fetch failed". These paths never
      // exist, so no pair is found.
      TLDA_TLS_CERT: join(dir, 'no-tls', 'cert.pem'),
      TLDA_TLS_KEY: join(dir, 'no-tls', 'key.pem'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  t.after(() => new Promise(resolve => { child.once('exit', resolve); child.kill('SIGTERM') }))
  for (const deadline = Date.now() + 90_000; !output.includes('Unified server running');) {
    if (child.exitCode != null || Date.now() > deadline) throw new Error(`server did not start: ${output.slice(-3000)}`)
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  const base = `http://127.0.0.1:${port}/publication/`

  const route = await fetch(`${base}app/${CHAPTER}?course=${COURSE}`, { redirect: 'manual' })
  assert.equal(route.status, 302, `the /app/ route redirects to the shell: ${route.status} ${await route.text()}\n${output.slice(-2000)}`)
  const shell = new URL(route.headers.get('location'), base)
  assert.equal(shell.pathname, '/publication/app.html')
  assert.equal(shell.pathname, `/publication${stubTarget.pathname}`, 'the route goes to the shell the stub goes to')
  assert.equal(shell.searchParams.get('course'), COURSE, 'the reader keeps its course')
  assert.equal(shell.searchParams.get('course'), stubTarget.searchParams.get('course'), 'as the stub does')
  const location = shell.searchParams.get('location')

  // What the reader's canvas then loads as its page.
  const page = await fetch(`${base}${location}?_tldaShape=shape:published-page`)
  const text = await page.text()
  assert.equal(page.status, 200, `the page the route names is served: location=${location}, ${base}${location} gave ${page.status} ${text.slice(0, 300)}`)
  assert.match(text, new RegExp(`<h1>${HEADING}</h1>`), 'and it is the chapter')
  assert.equal(location, stubLocation, 'the route names the page as the site\'s own stub does')
})
