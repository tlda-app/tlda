// Historical document search over a real socket against a real server, with a
// project whose shadow history removed a passage:
//   - `type:document` answers NOW and REMOVED places, each with its pinned
//     version link;
//   - a plain search with no `type:` answers exactly what it answered before
//     the index existed.
import './test-support/wire-env.mjs'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import WebSocket from 'ws'

import { buildFleetSearchFilters, parseSearchQuery } from '../../shared/fleet-search-query.mjs'
import { FleetStore } from './fleet-store.mjs'
import { removeTempDir } from './test-support/remove-temp-dir.mjs'

const PROJECT = 'nsw-precision-nov05'
const DECK = 'decks/nsw-precision-nov05.qmd'
const DECK_V1 = `# Potential outcomes: two distributions

The potential outcome distributions overlap, so the effect is small.

## Interpretation

What the potential outcome distributions look like tells us the spread.
`
const DECK_V2 = `# Potential outcomes: two distributions

## Interpretation

What the potential outcome distributions look like tells us the spread.
`

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' }

function commitBuild(repo, files, when) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true })
    writeFileSync(join(repo, path), text)
  }
  execFileSync('git', ['add', '-A'], { cwd: repo })
  execFileSync('git', ['commit', '-q', '-m', `Build at ${when}`], { cwd: repo, env: { ...GIT_ENV, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when } })
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()
}

async function unusedPort() {
  const server = createServer()
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}

function serverUsesTls() {
  try {
    readFileSync(process.env.TLDA_TLS_CERT || join(homedir(), '.config/tlda/localhost+2.pem'))
    readFileSync(process.env.TLDA_TLS_KEY || join(homedir(), '.config/tlda/localhost+2-key.pem'))
    return true
  } catch {
    return false
  }
}

function request(ws, id, type, payload) {
  return new Promise((resolve, reject) => {
    const onMessage = raw => {
      const message = JSON.parse(String(raw))
      if (message.id !== id) return
      ws.off('message', onMessage)
      if (message.error) reject(new Error(message.error)); else resolve(message.result)
    }
    ws.on('message', onMessage)
    ws.send(JSON.stringify({ id, type, ...payload }))
  })
}

// A server with the project, its shadow history, and (when `index`) that
// history in the document index. Everything lives in one temp directory
// outside the checkout, its config included.
async function withServer({ index, projectAgent = false, competition = false, staleDiskFile = false }, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-doc-history-wire-'))
  const configDir = join(dir, 'config')
  mkdirSync(configDir)
  writeFileSync(join(configDir, 'server.yaml'), '{}\n')
  writeFileSync(join(configDir, 'daemon.yaml'), JSON.stringify({
    environments: { default: 'test', values: { test: { database: 'http://127.0.0.1:1', store: 'http://127.0.0.1:1', licenseKey: '' } } },
  }))
  const projectDir = join(dir, 'projects', PROJECT)
  mkdirSync(join(projectDir, '.source-lifecycle'), { recursive: true })
  mkdirSync(join(projectDir, 'source', 'decks'), { recursive: true })
  writeFileSync(join(projectDir, 'project.json'), JSON.stringify({ name: PROJECT, title: PROJECT, format: 'quarto', mainFile: DECK, createdAt: '2026-11-10T16:00:00.000Z' }))
  writeFileSync(join(projectDir, 'source', DECK), DECK_V2)
  // A file left in the live source tree that no build committed: on testing
  // (2026-11-29) such files are served from the disk fallback with no source
  // revision, and the head manifest does not list them.
  if (staleDiskFile) writeFileSync(join(projectDir, 'source', 'stale-notes.md'), 'The potential outcome distributions, in a file no build committed.\n')
  const repo = join(projectDir, 'shadow-repo')
  mkdirSync(repo)
  execFileSync('git', ['init', '-q'], { cwd: repo })
  const c1 = commitBuild(repo, { [DECK]: DECK_V1 }, '2026-11-10T16:05:00Z')
  const c2 = commitBuild(repo, { [DECK]: DECK_V2 }, '2026-11-10T20:42:00Z')
  const competitors = []
  if (competition) {
    for (const name of ['000-excluded', 'second-project']) {
      const root = join(dir, 'projects', name)
      mkdirSync(join(root, '.source-lifecycle'), { recursive: true })
      mkdirSync(join(root, 'source'), { recursive: true })
      const files = name === '000-excluded'
        ? Object.fromEntries(Array.from({ length: 30 }, (_, f) => [`part-${f}.qmd`, Array.from({ length: 70 }, (_, p) => `The potential outcome distributions overlap in excluded passage ${f}-${p}.`).join('\n\n')]))
        : { [DECK]: DECK_V2.replace('What the potential', 'Second project: what the potential') }
      writeFileSync(join(root, 'project.json'), JSON.stringify({ name, title: name, format: 'quarto', mainFile: Object.keys(files)[0], createdAt: name === '000-excluded' ? '2026-11-24T00:00:00.000Z' : '2026-11-10T16:00:00.000Z' }))
      for (const [file, text] of Object.entries(files)) {
        mkdirSync(dirname(join(root, 'source', file)), { recursive: true })
        writeFileSync(join(root, 'source', file), text)
      }
      const shadow = join(root, 'shadow-repo')
      mkdirSync(shadow)
      execFileSync('git', ['init', '-q'], { cwd: shadow })
      commitBuild(shadow, files, '2026-11-24T00:00:00Z')
      competitors.push({ project: name, repoDir: shadow })
    }
  }

  const dbPath = join(dir, 'fleet.db')
  const store = new FleetStore(dbPath, { taskDoc: false })
  await store.upsertAgent({ id: 'fleet:skip', friendly_name: 'skip', registered_at: '2026-09-20T00:00:00.000Z' })
  if (projectAgent) await store.upsertAgent({ id: 'fleet:project-worker', friendly_name: 'project-worker', labels: [`project:${PROJECT}`] })
  if (index) {
    const { backfillShadowRepo } = await import('./doc-history-index.mjs')
    const { DocHistoryStore, docHistoryDbPath } = await import('./doc-history-store.mjs')
    const docHistory = new DocHistoryStore(docHistoryDbPath(dbPath))
    if (competition) await backfillShadowRepo({ ...competitors[0], store: docHistory })
    await backfillShadowRepo({ project: PROJECT, repoDir: repo, store: docHistory })
    if (competition) await backfillShadowRepo({ ...competitors[1], store: docHistory })
    docHistory.close()
  }
  await store.close()

  const port = await unusedPort()
  const child = spawn(process.execPath, ['server/unified-server.mjs', '--i-am-tlda-cli'], {
    cwd: join(import.meta.dirname, '..', '..'),
    env: {
      ...process.env,
      TLDA_ENV: 'test',
      TLDA_CONFIG_DIR: configDir,
      HOST: '127.0.0.1', PORT: String(port), PROJECTS_DIR: join(dir, 'projects'),
      TLDA_FLEET_DB: dbPath, TLDA_DEV_SERVER: '1', TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let ws
  try {
    let output = ''
    child.stdout.on('data', c => { output += c })
    child.stderr.on('data', c => { output += c })
    const deadline = Date.now() + 90_000
    while (!output.includes('Unified server running')) {
      if (child.exitCode != null) throw new Error(`server exited ${child.exitCode}: ${output}`)
      if (Date.now() >= deadline) throw new Error(`server did not start: ${output}`)
      await new Promise(r => setTimeout(r, 25))
    }
    ws = new WebSocket(`${serverUsesTls() ? 'wss' : 'ws'}://127.0.0.1:${port}/ws/fleet`, { rejectUnauthorized: false })
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
    await fn(ws, { c1, c2, dbPath })
  } finally {
    ws?.close()
    child.kill('SIGTERM')
    if (child.exitCode == null && child.signalCode == null) await new Promise(resolve => child.once('exit', resolve))
    removeTempDir(dir)
  }
}

let seq = 0
async function search(ws, text) {
  const parsed = parseSearchQuery(text, { autoConjoin: true })
  const result = await request(ws, `q${++seq}`, 'fleet-search', {
    me: 'fleet:skip', limit: 50, ...buildFleetSearchFilters(parsed.filters), query: parsed.query,
  })
  return result.results
}

test('server startup indexes earlier versions without a version-committed event', { timeout: 180_000 }, async () => {
  await withServer({ index: false }, async (ws, { c1 }) => {
    let rows = []
    const deadline = Date.now() + 10_000
    do {
      rows = await search(ws, 'type:document potential outcome distributions overlap')
      if (rows.some(row => row.versionStatus === 'removed')) break
      await new Promise(resolve => setTimeout(resolve, 50))
    } while (Date.now() < deadline)
    assert.ok(rows.some(row => row.versionStatus === 'removed' && row.lastVersion.hash === c1), JSON.stringify(rows))
  })
})

test('`type:document` answers NOW and REMOVED places, each with its pinned version link', { timeout: 180_000 }, async () => {
  await withServer({ index: true }, async (ws, { c1, c2 }) => {
    const rows = await search(ws, 'type:document potential outcome distributions')
    const removed = rows.filter(row => row.versionStatus === 'removed')
    const now = rows.filter(row => row.versionStatus === 'now')
    assert.equal(removed.length, 1, JSON.stringify(rows, null, 2))
    assert.equal(removed[0].file, DECK)
    assert.equal(removed[0].line, 3)
    assert.equal(removed[0].removedIn.hash, c2)
    assert.equal(removed[0].historyUrl, `/docs/${PROJECT}/history/shadow-${c1.slice(0, 7)}/quarto/decks/${PROJECT}.html#L3`)
    assert.match(removed[0].snippet, /potential outcome distributions overlap/)
    assert.ok(now.length >= 1, JSON.stringify(rows, null, 2))
    for (const row of now) {
      assert.equal(row.historyUrl, `/docs/${PROJECT}/history/shadow-${c2.slice(0, 7)}/quarto/decks/${PROJECT}.html#L${row.line}`)
      assert.match(row.label, /NOW/)
    }
    assert.ok(rows.every(row => row.type === 'document_content'))
  })
})

test('document project filters select places without requiring a matching project agent', { timeout: 180_000 }, async () => {
  await withServer({ index: true }, async ws => {
    for (const query of [
      `type:document project:${PROJECT} potential outcome distributions`,
      `project:${PROJECT} type:document potential outcome distributions`,
      `type:document (project:other | project:${PROJECT}) potential outcome distributions`,
      `type:document !project:other potential outcome distributions`,
    ]) {
      const rows = await search(ws, query)
      assert.ok(rows.length > 0, `${query}: no documents`)
      assert.ok(rows.every(row => row.type === 'document_content' && row.project === PROJECT), query)
      assert.ok(rows.some(row => row.versionStatus === 'removed'), `${query}: removed place missing`)
      assert.ok(rows.every(row => row.historyUrl), `${query}: pinned links missing`)
    }
    assert.deepEqual(await search(ws, 'type:document project:other potential outcome distributions'), [])
    assert.deepEqual(await search(ws, `type:document project:${PROJECT}`), [])
    assert.deepEqual(await search(ws, `type:document project:${PROJECT} since:2027-01-01 potential outcome distributions`), [])
    assert.deepEqual(await search(ws, `type:document project:${PROJECT} from:skip potential outcome distributions`), [])
  })
})

test('an empty document query cannot leak the project agents that an untyped query finds', { timeout: 180_000 }, async () => {
  await withServer({ index: false, projectAgent: true }, async ws => {
    const identities = await search(ws, `project:${PROJECT}`)
    assert.ok(identities.some(row => row.type === 'project_agent' && row.id === 'fleet:project-worker'), JSON.stringify(identities))
    assert.deepEqual(await search(ws, `type:document project:${PROJECT}`), [])
  })
})

test('project OR and NOT filter before source result and historical candidate limits', { timeout: 180_000 }, async t => {
  await withServer({ index: true, competition: true }, async (ws, { dbPath }) => {
    const phrase = 'potential outcome distributions'
    const sourceControl = await search(ws, phrase)
    assert.equal(sourceControl.length, 50)
    assert.ok(sourceControl.every(row => row.project === '000-excluded' && row.sourceKind === 'source'))
    const { DocHistoryStore, docHistoryDbPath } = await import('./doc-history-store.mjs')
    const historyStore = new DocHistoryStore(docHistoryDbPath(dbPath))
    const historyControl = historyStore.searchDocHistory(phrase, { limit: 50 })
    historyStore.close()
    assert.equal(historyControl.candidates, 2000)
    assert.ok(historyControl.rows.every(row => row.project === '000-excluded'))
    const queries = [
      `type:document (project:${PROJECT} | project:second-project) ${phrase}`,
      `type:document !project:000-excluded ${phrase}`,
    ]
    const results = []
    for (const query of queries) results.push({ query, rows: await search(ws, query) })
    t.diagnostic(JSON.stringify({ sourceControl: sourceControl.length, historyCandidates: historyControl.candidates,
      queries: results.map(({ query, rows }) => ({ query, rows: rows.length, sourceRows: rows.filter(row => row.sourceKind === 'source').length,
        removedRows: rows.filter(row => row.versionStatus === 'removed').length, projects: [...new Set(rows.map(row => row.project))] })) }))
    for (const { query, rows } of results) {
      assert.deepEqual([...new Set(rows.map(row => row.project))].sort(), [PROJECT, 'second-project'].sort(), query)
      for (const name of [PROJECT, 'second-project']) {
        assert.ok(rows.some(row => row.project === name && row.sourceKind === 'source'), `${query}: current-source places missing from ${name}`)
      }
      assert.ok(rows.some(row => row.versionStatus === 'removed'), `${query}: historical place missing`)
    }
  })
})

// What a plain search for the lost-picture words answers, pinned field by
// field from the server before the index existed. Only the fields that say
// what was found and where; nothing a version index adds.
const PLAIN_FIELDS = ['source', 'type', 'id', 'project', 'file', 'line', 'endLine', 'label', 'snippet', 'cardUrl', 'sourceKind']
const pick = row => Object.fromEntries(PLAIN_FIELDS.map(key => [key, row[key] ?? null]))
const plainRow = (line, endLine, snippet) => ({
  source: 'project',
  type: 'document_content',
  id: `document:${PROJECT}:source:${DECK}:${line}`,
  project: PROJECT,
  file: DECK,
  line,
  endLine,
  label: `${DECK}:${line}`,
  snippet,
  cardUrl: null,
  sourceKind: 'source',
})
const PLAIN_EXPECTED = [
  plainRow(5, 5, 'What the potential outcome distributions look like tells us the spread.'),
  plainRow(1, 1, '# Potential outcomes: two distributions'),
]

async function assertPlainSearchUnchanged(ws) {
  const rows = await search(ws, 'potential outcome distributions')
  assert.deepEqual(rows.map(pick), PLAIN_EXPECTED)
  for (const row of rows) {
    for (const key of ['versionStatus', 'historyUrl', 'removedIn', 'lastVersion', 'firstVersion', 'builds']) {
      assert.equal(Object.hasOwn(row, key), false, `plain search row carries ${key}: ${JSON.stringify(row)}`)
    }
  }
}

// The documents are what the builds committed. A disk scan answered the
// stale file as well; the index never held it.
test('a file in the live source tree that no build committed is not a document', { timeout: 180_000 }, async () => {
  await withServer({ index: true, staleDiskFile: true }, assertPlainSearchUnchanged)
})

test('a plain search with no `type:` is unchanged by the index', { timeout: 180_000 }, async () => {
  await withServer({ index: true }, assertPlainSearchUnchanged)
})

test('a slow search logs the time each leg took, joined to its store calls by request id', { timeout: 180_000 }, async () => {
  const saved = { HOME: process.env.HOME, TLDA_SEARCH_REQUEST_LOG_MS: process.env.TLDA_SEARCH_REQUEST_LOG_MS }
  const home = mkdtempSync(join(tmpdir(), 'tlda-search-legs-'))
  mkdirSync(join(home, '.config', 'tlda'), { recursive: true })
  // Every search is "slow" at 0 ms, so the one below is logged.
  process.env.HOME = home
  process.env.TLDA_SEARCH_REQUEST_LOG_MS = '0'
  try {
    await withServer({ index: true }, async ws => {
      await search(ws, 'potential outcome distributions')
      const read = () => readFileSync(join(home, '.config', 'tlda', 'slowquery.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
      let lines = []
      for (let i = 0; i < 50 && !lines.some(e => e.kind === 'fleet-search'); i++) {
        try { lines = read() } catch { lines = [] }
        await new Promise(r => setTimeout(r, 20))
      }
      const legs = lines.find(e => e.kind === 'fleet-search')
      assert.ok(legs, `a fleet-search line: ${JSON.stringify(lines)}`)
      assert.equal(legs.ok, true)
      for (const phase of ['prepare', 'fleet', 'documents', 'stampNames', 'reply']) assert.equal(typeof legs.phases[phase], 'number', phase)
      const total = Object.values(legs.phases).reduce((a, b) => a + b, 0)
      assert.ok(Math.abs(total - legs.ms) <= Object.keys(legs.phases).length + 1, `legs ${total} ms cover the search's ${legs.ms} ms`)
      assert.match(legs.requestId, /^search:/)
      assert.ok(lines.some(e => e.kind === 'fleet-search-request' && e.context?.requestId === legs.requestId), 'its store calls carry the same request id')
    })
  } finally {
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value
    rmSync(home, { recursive: true, force: true })
  }
})
