// Verify the inherited installation; never installs or publishes an environment.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { createRequire } from 'node:module'
import { repo, sessionEnv } from './session.mjs'
import { readRuntime } from './runtime.mjs'

const { values } = parseArgs({ options: {
  'require-fresh': { type: 'boolean' },
  'baseline-status': { type: 'string' },
  'status-file': { type: 'string' },
  'published-version': { type: 'string' },
} })
let status = null
if (values['require-fresh']) {
  assert(values['baseline-status'] && values['status-file'] && values['published-version'], 'Fresh verification requires provider baseline/current status files and published version')
  const baseline = JSON.parse(readFileSync(values['baseline-status'], 'utf8'))
  status = JSON.parse(readFileSync(values['status-file'], 'utf8'))
  assert.notEqual(status.environment_id, baseline.environment_id, 'This is the original environment, not a fresh worker')
  assert.equal(status.source_config_id, baseline.source_config_id)
  assert.equal(status.source_config_version_id, values['published-version'])
  assert.equal(status.observations_current, true)
  assert.equal(status.observed_phase, 'running')
}
const runtime = readRuntime(repo)
assert(runtime, 'Pinned runtime missing or stale: verification does not run install automatically')
// Native Node modules must be loaded by the installed Node, not the bootstrap.
if (process.execPath !== runtime.node) {
  const child = spawnSync(runtime.node, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], { env: sessionEnv(repo), stdio: 'inherit' })
  if (child.error) throw child.error
  process.exit(child.status ?? 1)
}
const env = sessionEnv(repo)
const pins = JSON.parse(readFileSync(new URL('./runtime.lock.json', import.meta.url), 'utf8'))
assert.equal(process.version, `v${pins.node.version}`)
const run = (command, args) => {
  const result = spawnSync(command, args, { env, encoding: 'utf8', timeout: 120_000 })
  if (result.error) throw result.error
  assert.equal(result.status, 0, `${command}: ${result.stderr || result.stdout}`)
  return result.stdout.trim()
}
const require = createRequire(import.meta.url)
const Database = require('better-sqlite3')
const db = new Database(':memory:')
assert.equal(db.prepare('SELECT 6 * 7 AS answer').get().answer, 42)
db.close()
const pty = require('node-pty')
await new Promise((resolve, reject) => {
  const child = pty.spawn('sh', ['-c', 'printf NATIVE_PTY_OK'], { env })
  let output = ''
  const timer = setTimeout(() => { child.kill(); reject(new Error('PTY timeout')) }, 5000)
  child.onData(data => { output += data })
  child.onExit(() => { clearTimeout(timer); try { assert.match(output, /NATIVE_PTY_OK/); resolve() } catch (error) { reject(error) } })
})
const { chromium } = require('playwright')
const browser = await chromium.launch({ executablePath: runtime.env.CHROMIUM_PATH, headless: true })
try {
  assert.equal(browser.version(), pins.chromium.version)
  const page = await browser.newPage()
  await page.setContent('<title>Cloud runtime</title><button>Verified</button>')
  assert.equal(await page.title(), 'Cloud runtime')
  assert.equal(await page.getByRole('button').innerText(), 'Verified')
  const response = await page.goto('https://cdn.jsdelivr.net/npm/react@19.2.0/package.json')
  assert.equal(response.status(), 200)
  assert.equal((await response.json()).version, '19.2.0')
} finally { await browser.close() }
assert.equal(run('quarto', ['--version']), pins.quarto.version)
run('Rscript', ['--vanilla', '-e', `stopifnot(getRversion()=="${pins.rVersion}");pins<-jsonlite::fromJSON(commandArgs(TRUE)[1])$rPackages;actual<-installed.packages();stopifnot(all(vapply(seq_len(nrow(pins)),function(i) pins$name[i] %in% rownames(actual) && actual[pins$name[i],"Version"]==pins$version[i],logical(1))))`, fileURLToPath(new URL('./runtime.lock.json', import.meta.url))])
const directory = mkdtempSync(join(tmpdir(), 'tlda-runtime-render-'))
try {
  writeFileSync(join(directory, 'check.qmd'), '---\ntitle: R execution check\nformat: html\n---\n\n```{r}\nstopifnot(sum(1:10)==55,as.numeric(Matrix::Matrix(diag(2))[1,1])==1)\ncat("R_EXECUTION_VERIFIED sum=55\\n")\nplot(1:5,(1:5)^2)\n```\n')
  run('quarto', ['render', join(directory, 'check.qmd'), '--to', 'html'])
  assert.match(readFileSync(join(directory, 'check.html'), 'utf8'), /R_EXECUTION_VERIFIED sum=55/)
  assert(readdirSync(directory, { recursive: true }).some(path => path.endsWith('.png')), 'R plot missing')
} finally { rmSync(directory, { recursive: true, force: true }) }
console.log(JSON.stringify({ node: process.version, nodePath: process.execPath, chromium: pins.chromium.version,
  chromiumPath: runtime.env.CHROMIUM_PATH, r: pins.rVersion, quarto: pins.quarto.version,
  sqlite: 'PASS', pty: 'PASS', browserCdnTls: 'PASS', quartoRChunkAndPlot: 'PASS',
  freshWorkerStatusGate: Boolean(status), environmentId: status?.environment_id || null,
  fullCourseBuild: 'NOT TESTED' }, null, 2))
