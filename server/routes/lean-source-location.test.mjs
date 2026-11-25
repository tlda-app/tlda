import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import test from 'node:test'
import express from 'express'
import { JSDOM } from 'jsdom'
import { createLocalArtifacts } from '../../daemon/local-artifacts.mjs'
import { resolveActivityFileLinks } from '../lib/daemon-activity-ingest.mjs'
import { detectAttachments, missingLocalReferences } from '../../shared/message-processing.mjs'

test('Lean citations use the original owner or the shared upload, each at the cited line', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lean-citation-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.TLDA_CONFIG_DIR = dir
  await writeFile(join(dir, 'server.yaml'), `uploadDir: ${join(dir, 'uploads')}\n`)
  const { createFleetRouter } = await import('./fleet.mjs')
  const sender = 'fleet:fixture'
  const cwd = join(dir, 'agent-project')
  const other = join(dir, 'second-project', 'scratch')
  await mkdir(join(cwd, 'scratch'), { recursive: true })
  await mkdir(other, { recursive: true })
  const file = join(other, 'Example.lean')
  const source = line => [...Array.from({ length: 22 }, () => '-- context'), line, '-- final', ''].join('\n')
  await writeFile(file, source('-- reviewed <fixture>'))
  await writeFile(join(cwd, 'scratch', basename(file)), source('-- wrong project'))

  const app = express()
  const server = createServer(app)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)) })
  const base = `http://127.0.0.1:${server.address().port}`
  const { handlers } = createLocalArtifacts({ getServerUrl: () => base, resolveAgentCwd: id => id === sender && cwd })
  const reads = []
  app.use(createFleetRouter({
    requireOperationRead: (_req, _res, next) => next(),
    fleetStore: {
      getEventById: id => id === 1 ? { id, from: sender, text: '_text', metadata: { tool: '_text',
        arg: `Read *${file}:23* or ${join(other, 'Missing.lean')}:2` } } : id === 2 ? { id, from: 'human', text: 'Other text' } : null,
      getAgent: id => ({ id, human: id === 'human', project: 'agent-project' }),
      getAgentDaemonRoute: id => id === sender && { daemon_key: 'fixture-owner' },
    },
    sendDaemonEphemeral: async (key, op, args) => {
      reads.push({ key, op, args })
      return handlers[op](args)
    },
  }))

  const authored = `Read [declaration](${file}:23).`
  assert.deepEqual(missingLocalReferences(authored, cwd, base), [])
  const result = await resolveActivityFileLinks({ tool: '_text', arg: authored, agent_id: sender }, handlers.rechat)
  assert.equal(result.arg, 'Read {{att:0}}.')
  const [att] = result.inlineAttachments
  assert.equal(att.path, file)
  assert.equal(att.line, 23)
  assert.equal(att.label, 'declaration')
  assert.ok(att.url)
  await writeFile(file, source('-- subsequent version'))
  const readPage = async (url, line = 23) => {
    url.searchParams.set('render', 'lean')
    url.searchParams.set('line', String(line))
    const res = await fetch(url)
    const doc = new JSDOM(await res.text()).window.document
    return { res, doc }
  }
  const ownedUrl = (event, path) => new URL('/api/file-preview?' + new URLSearchParams({ event, path }), base)
  const snapshot = await readPage(new URL(att.url))
  assert.equal(snapshot.res.status, 200)
  assert.equal(snapshot.doc.querySelector('#L23').textContent, '-- reviewed <fixture>')
  assert.equal(snapshot.doc.querySelector('pre').textContent, source('-- reviewed <fixture>'))
  assert.equal(snapshot.doc.querySelector('fixture'), null)
  assert.equal(reads.length, 0)
  const current = await readPage(ownedUrl(1, file))
  assert.equal(current.res.status, 200)
  assert.equal(current.doc.querySelector('#L23').textContent, '-- subsequent version')
  assert.deepEqual(reads, [{ key: 'fixture-owner', op: 'read-document-text', args: { agent_id: sender, path: file } }])
  assert.equal((await readPage(ownedUrl(1, file), 29)).res.status, 404)
  assert.equal((await readPage(ownedUrl(1, join(other, 'Missing.lean')))).res.status, 502)
  const priorReads = reads.length
  assert.equal((await readPage(ownedUrl(1, join(cwd, 'scratch', basename(file))))).res.status, 400)
  assert.equal((await readPage(ownedUrl(2, file))).res.status, 400)
  assert.equal((await readPage(ownedUrl(18, file))).res.status, 404)
  assert.equal((await readPage(ownedUrl(1, join(other, 'notes.txt')))).res.status, 400)
  assert.equal((await readPage(new URL('/api/file?' + new URLSearchParams({ path: file }), base))).res.status, 404)
  assert.equal(reads.length, priorReads)
  await writeFile(file + ':23', 'literal filename')
  const literal = detectAttachments(authored, cwd).inlineAttachments[0]
  assert.equal(literal.path, file + ':23')
  assert.equal(literal.line, undefined)
})
