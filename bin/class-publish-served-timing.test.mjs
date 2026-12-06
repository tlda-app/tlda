// A one-deck `class-publish <remote> --refresh <deck> --dry-run` stays inside a
// time budget when each request to the server costs a round trip.
//
// The dry run is the posting path up to placement: served inventory, the
// destination check, the fetch and hash check of every file the deck's build
// serves, and the recheck. A real deck serves about 160 files (its page, ~60
// figures and the reveal libraries). Fetched one at a time, a 50 ms round trip
// makes that fetch 8 s alone, and longer links scale it linearly.
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import test from 'node:test'

const SERVED_SCRIPT = fileURLToPath(new URL('./class-publish-served.mjs', import.meta.url))
const DECK_FILES = 160
const ROUND_TRIP_MS = 50
const BUDGET_S = 3

test(`one-deck dry-run refresh of ${DECK_FILES} served files at ${ROUND_TRIP_MS} ms per request finishes within ${BUDGET_S} s`, async t => {
  const scratch = mkdtempSync(join(tmpdir(), 'served-publish-timing-'))
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  const project = 'timing-deck'
  const files = new Map([[`decks/${project}.html`, Buffer.from('<!doctype html><html><head><title>Deck</title></head><body><div class="reveal"></div></body></html>')]])
  for (let i = 1; i < DECK_FILES; i++) files.set(`decks/${project}_files/figure-revealjs/plot-${i}.png`, Buffer.alloc(20000, i % 251))
  const inventory = {
    files: [...files].map(([path, bytes]) => ({ path, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') })),
    homeworkInputs: [],
  }
  let fileRequests = 0
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    setTimeout(() => {
      if (url.pathname === `/api/projects/${project}`) {
        return res.end(JSON.stringify({ name: project, documentRoots: [{ path: `decks/${project}.qmd`, format: 'qmd' }] }))
      }
      if (url.pathname === `/api/projects/${project}/published-tree`) return res.end(JSON.stringify(inventory))
      const bytes = files.get(decodeURIComponent(url.pathname.slice(`/docs/${project}/`.length)))
      if (bytes) { fileRequests++; return res.end(bytes) }
      res.writeHead(404).end('not found')
    }, ROUND_TRIP_MS)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const port = server.address().port

  const configDir = join(scratch, 'config')
  mkdirSync(configDir, { recursive: true })
  writeFileSync(join(configDir, 'daemon.yaml'), ['machineId: test', 'environments:', '  default: testing', '  values:', '    testing:',
    `      database: http://127.0.0.1:${port}`, `      store: http://127.0.0.1:${port}`, '      licenseKey: ""'].join('\n'))
  writeFileSync(join(configDir, 'source-bindings.testing.json'), JSON.stringify({
    [project]: { sourceDir: join(scratch, 'project'), documentRoots: [`decks/${project}.qmd`] },
  }))
  const bare = join(scratch, 'remote.git')
  const site = join(scratch, 'site')
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()
  execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch', 'main', bare])
  execFileSync('git', ['init', '--quiet', '--initial-branch', 'main', site])
  mkdirSync(join(site, 'static/book'), { recursive: true })
  writeFileSync(join(site, 'static/book/index.html'), '<!doctype html><title>Book</title>')
  git(site, 'add', '.')
  git(site, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--quiet', '-m', 'site')
  git(site, 'remote', 'add', 'live', bare)
  git(site, 'push', '--quiet', '-u', 'live', 'main')

  const started = performance.now()
  const { stdout, stderr } = await promisify(execFile)(process.execPath,
    [SERVED_SCRIPT, site, 'live', 'refs/heads/main', bare, project, '--dry-run'],
    { env: { ...process.env, TLDA_CONFIG_DIR: configDir, TLDA_ENV: 'testing', TLDA_TOKEN_READ: 'test-token' } })
  const seconds = (performance.now() - started) / 1000
  const phases = stderr.split('\n').filter(line => line.startsWith('timing ')).join('; ')

  assert.match(stdout, /dry run: served files fetched and verified/)
  assert.equal(fileRequests, DECK_FILES, 'every served file was fetched and hash-checked')
  assert.ok(seconds < BUDGET_S,
    `one-deck dry run took ${seconds.toFixed(2)} s against a ${BUDGET_S} s budget at ${ROUND_TRIP_MS} ms per request (${phases})`)
})
