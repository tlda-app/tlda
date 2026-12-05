import '../lib/test-support/wire-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { startServer, stopServer, unusedPort } from '../lib/unified-server-test-harness.mjs'
import { CHOSEN_DEPTH_PAPER } from '../lib/outline/chosen-depth-paper.fixture.mjs'

// Exercise both installed entry points against the same actual source room.
// For a local real-paper check, supply a copy and the exact section title.
test('TeX draft passes between CLI and stdio MCP, commits exact bytes, and rejects the stale second writer', { timeout: 600000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tex-outline-'))
  const port = await unusedPort()
  const url = 'http://127.0.0.1:' + port
  const env = { ...process.env, TLDA_CONFIG_DIR: dir, TLDA_ENV: 'outline', FLEET_HARNESS: 'codex', TLDA_TLS_CERT: join(dir, 'unused.pem'),
    GIT_AUTHOR_NAME: 'Outline test', GIT_AUTHOR_EMAIL: 'outline@example.invalid', GIT_COMMITTER_NAME: 'Outline test', GIT_COMMITTER_EMAIL: 'outline@example.invalid' }
  await writeFile(join(dir, 'daemon.yaml'), 'environments:\n  default: outline\n  values:\n    outline:\n      database: ' + url + '\n      store: ' + url + '\n      licenseKey: ""\n')
  await writeFile(join(dir, 'server.yaml'), 'tokenGating: false\n')
  let server, client
  t.after(async () => { await client?.close(); await stopServer(server); await rm(dir, { recursive: true, force: true }) })
  server = await startServer({ port, projectsDir: join(dir, 'projects'), fleetDb: join(dir, 'fleet.db'), env })
  const api = url + '/api/projects/paper'
  const post = async (endpoint, data) => {
    const response = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) })
    const body = await response.json()
    assert.ok(response.ok, JSON.stringify(body))
    return body
  }
  await post(url + '/api/projects', { name: 'paper', documentRoots: [{ path: 'main.tex', format: 'svg' }] })
  const source = process.env.OUTLINE_TEST_PAPER ? await readFile(process.env.OUTLINE_TEST_PAPER, 'utf8') : CHOSEN_DEPTH_PAPER['main.tex']
  const title = process.env.OUTLINE_TEST_SECTION || 'Bias'
  const first = await post(api + '/source-room/files', { files: [{ path: 'main.tex', content: source }], expectedRevision: null })
  assert.ok(first.revision)
  const head = async () => (await (await fetch(api + '/source-head')).json()).revision
  async function waitAccepted(revision) {
    let current
    const deadline = Date.now() + 180000
    while ((current = await head()) !== revision && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal(current, revision, server.output().slice(-4500))
  }
  await waitAccepted(first.revision)
  const accepted = async revision => (await fetch(api + '/source/main.tex?revision=' + revision)).text()
  const cli = async (...args) => (await promisify(execFile)(process.execPath, ['cli/tlda.mjs', 'outline', ...args], { env })).stdout
  const transport = new StdioClientTransport({ command: process.execPath, args: ['mcp-server/index.mjs'], stderr: 'pipe', env })
  client = new Client({ name: 'outline-test', version: '1' })
  await client.connect(transport)
  assert.ok((await client.listTools()).tools.some(tool => tool.name === 'tex_outline'))
  const call = args => client.callTool({ name: 'tex_outline', arguments: args })
  const draft = join(dir, 'draft.md')
  const opened = await call({ action: 'open', project: 'paper', file: 'main.tex', section: title, output: draft })
  assert.equal(opened.content[0].text, draft)
  const original = await readFile(draft, 'utf8')
  const other = join(dir, 'other.md')
  await cli('open', 'paper', '--file', 'main.tex', '--section', title, '--out', other)
  assert.equal(await readFile(other, 'utf8'), original)
  assert.ok(original.includes('expectedRevision: ' + first.revision))
  assert.ok(original.includes('depth: 4'))
  const depth5 = await cli('open', 'paper', '--file', 'main.tex', '--section', title, '--depth', '5')
  const diagram = await call({ action: 'open', project: 'paper', file: 'main.tex', section: title, depth: 5, output: other })
  assert.equal(diagram.content[0].text, other)
  assert.equal(await readFile(other, 'utf8'), depth5)
  const clause = /^    - (.+?) \{#([\w:]+:c\d+) \.locked\}$/m.exec(depth5)
  assert.ok(clause, 'the selected section has an editable depth-5 clause')
  const changed = depth5.replace(clause[0], () => clause[0].replace('    - ', '    - Indeed, '))
  const denied = await call({ action: 'commit', markdown: changed })
  assert.equal(JSON.parse(denied.content[0].text).lockViolations[0].id, clause[2])
  const unlockedClause = changed.replace('{#' + clause[2] + ' .locked}', '{#' + clause[2] + '}')
  await writeFile(other, unlockedClause)
  assert.equal(JSON.parse(await cli('preview', other)).textEdits[0].id, clause[2])
  await writeFile(other, original)
  const renamed = original.replace('# ' + title + ' {#', '# Revised ' + title + ' {#')
  assert.notEqual(renamed, original)
  await writeFile(draft, renamed)
  for (const action of ['preview', 'commit']) {
    const refused = await call({ action, draft })
    assert.ok(refused.isError)
    const report = JSON.parse(refused.content[0].text)
    assert.equal(report.lockViolations[0].before, title)
    assert.equal(report.written, false)
    assert.equal(await head(), first.revision)
  }
  const unlocked = renamed.replace(/(#+ Revised .*? \{#\w+) \.locked\}/, '$1}')
  await writeFile(draft, unlocked)
  const preview = JSON.parse(await cli('preview', draft))
  assert.equal(preview.textEdits[0].after, 'Revised ' + title)
  assert.equal(await head(), first.revision)
  const commit = JSON.parse((await call({ action: 'commit', draft })).content[0].text)
  assert.equal(commit.status, 'submitted', JSON.stringify(commit))
  await waitAccepted(commit.revision)
  assert.equal(await accepted(commit.revision), source.replace('\\section{' + title + '}', '\\section{Revised ' + title + '}'))
  // Changing depth or scope in an already open browser session still refers
  // to the same file. The old title survives only at the draft's revision.
  const pinned = new URLSearchParams({ editor: '1', revision: first.revision, file: 'main.tex', section: title, depth: '3' })
  const editor = await (await fetch(api + '/tex-outline?' + pinned)).json()
  assert.equal(editor.meta.expectedRevision, first.revision)
  assert.equal(editor.body.split('\n')[0].startsWith('# ' + title + ' {#'), true)
  await assert.rejects(cli('commit', other), error => {
    const result = JSON.parse(error.stdout)
    return result.httpStatus === 409 && result.status === 'stale-base'
  })
  assert.equal(await head(), commit.revision)
  // The other entry point can commit, too. A fresh file pins that new head.
  const updated = await cli('open', 'paper', '--file', 'main.tex', '--section', 'Revised ' + title, '--lock', 'none', '--depth', '5')
  await writeFile(other, updated.replace('# Revised ' + title + ' {#', '# ' + title + ' {#'))
  const restored = JSON.parse(await cli('commit', other))
  assert.equal(restored.status, 'submitted', JSON.stringify(restored))
  await waitAccepted(restored.revision)
  assert.equal(await accepted(restored.revision), source)
})
