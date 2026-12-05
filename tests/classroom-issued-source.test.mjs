import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import express from 'express'
import { zipSync } from 'fflate'

// Wire diagnostics use reserved origins; real course acceptance runs separately.
const root = mkdtempSync(join(tmpdir(), 'classroom-issued-source-'))
const previous = { config: process.env.TLDA_CONFIG_DIR, environment: process.env.TLDA_ENV, token: process.env.TLDA_PROMOTION_EXPORT_TOKEN }
process.env.TLDA_CONFIG_DIR = root
process.env.TLDA_ENV = 'source'
process.env.TLDA_PROMOTION_EXPORT_TOKEN = 'export-only'
writeFileSync(join(root, 'daemon.yaml'), `environments:
  default: source
  values:
    source:
      database: https://source.example.test
      store: https://source.example.test
      licenseKey: ""
`)
writeFileSync(join(root, 'server.yaml'), '{}\n')
const { remoteFrozenClassroomTemplate } = await import('../server/lib/classroom-handout.mjs')
const { default: projectRoutes } = await import('../server/routes/projects.mjs')
const { initProjectStore, closeProjectStore, createProject, sourceLifecycleStore } = await import('../server/lib/project-store.mjs')
after(async () => {
  await closeProjectStore()
  for (const [key, value] of Object.entries({ TLDA_CONFIG_DIR: previous.config, TLDA_ENV: previous.environment, TLDA_PROMOTION_EXPORT_TOKEN: previous.token })) {
    if (value == null) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(root, { recursive: true, force: true })
})

const content = Buffer.from('The issued template')
const tuple = { templateSourceEnvironment: 'source', templateDocKey: 'course-index', templateVersion: 'a'.repeat(40),
  templateFile: 'master/master.qmd', templateArchiveFile: 'handouts/master.zip',
  templateSha256: createHash('sha256').update(content).digest('hex') }
const reply = { sourceEnvironment: 'source', sourceProject: tuple.templateDocKey, sourceRevision: tuple.templateVersion,
  buildTree: 'c'.repeat(40), archiveFile: tuple.templateArchiveFile, templateFile: tuple.templateFile,
  sha256: tuple.templateSha256, content: content.toString('base64') }

test('remote reader uses the named origin and export credential and rejects every identity mismatch', async () => {
  const read = body => remoteFrozenClassroomTemplate(tuple, { fetchImpl: async (url, init) => {
    assert.equal(url.origin, 'https://source.example.test')
    assert.equal(init.headers.authorization, 'Bearer export-only')
    assert.equal(url.pathname, `/api/projects/course-index/issued-template/${tuple.templateVersion}`)
    assert.equal(url.searchParams.get('templateFile'), tuple.templateFile)
    return Response.json(body)
  } })
  assert.equal((await read(reply)).content, content.toString())
  const archive = Buffer.from(zipSync({ [tuple.templateFile]: content }))
  const archiveReply = { ...reply, archive: archive.toString('base64'), archiveSha256: createHash('sha256').update(archive).digest('hex') }
  const readArchive = body => remoteFrozenClassroomTemplate(tuple, { includeArchive: true, fetchImpl: async () => Response.json(body) })
  assert.deepEqual((await readArchive(archiveReply)).archive, archive)
  await assert.rejects(readArchive({ ...archiveReply, archiveSha256: '0'.repeat(64) }), /wrong digest/)
  const differentMember = Buffer.from(zipSync({ [tuple.templateFile]: Buffer.from('different issued content') }))
  await assert.rejects(readArchive({ ...archiveReply, archive: differentMember.toString('base64'),
    archiveSha256: createHash('sha256').update(differentMember).digest('hex') }), /different issued member/)
  for (const key of ['sourceEnvironment', 'sourceProject', 'sourceRevision', 'archiveFile', 'templateFile', 'sha256', 'buildTree']) {
    await assert.rejects(read({ ...reply, [key]: 'different' }), /different frozen tuple/)
  }
  await assert.rejects(read({ ...reply, content: Buffer.from('changed content').toString('base64') }), /wrong issued-member digest/)
  await assert.rejects(remoteFrozenClassroomTemplate({ ...tuple, templateBuildTree: 'd'.repeat(40) }, {
    fetchImpl: async () => Response.json(reply),
  }), /different frozen tuple/)
  delete process.env.TLDA_PROMOTION_EXPORT_TOKEN
  try {
    await assert.rejects(remoteFrozenClassroomTemplate(tuple, { fetchImpl: async () => {
      assert.fail('a request without an export credential must not be sent')
    } }), /dedicated export token/)
  } finally { process.env.TLDA_PROMOTION_EXPORT_TOKEN = 'export-only' }
  await assert.rejects(remoteFrozenClassroomTemplate(tuple, { fetchImpl: async () => Response.json({ error: 'Unauthorized' }, { status: 401 }) }), /source.*Unauthorized/)
})

test('authenticated issued endpoint returns verified immutable bytes and refuses missing or wrong credentials', async t => {
  await initProjectStore(join(root, 'projects'))
  await createProject({ name: tuple.templateDocKey, documentRoots: [{ path: 'homework/master.qmd', format: 'qmd' }] })
  const lifecycle = await sourceLifecycleStore(tuple.templateDocKey)
  const git = await lifecycle.gitRepository()
  const archive = Buffer.from(zipSync({ [tuple.templateFile]: content }))
  const tree = await git.acceptRevision({ project: tuple.templateDocKey, files: [{ path: tuple.templateArchiveFile, content: archive }] })
  const revision = await git.acceptRevision({ project: tuple.templateDocKey, files: [{ path: 'homework/master.qmd', content: 'master' }], message: `source\n\nTlda-Build-Tree: ${tree}` })
  const app = express()
  app.use('/api/projects', projectRoutes)
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  t.after(() => new Promise(resolve => server.close(resolve)))
  const url = new URL(`/api/projects/${tuple.templateDocKey}/issued-template/${revision}`, `http://127.0.0.1:${server.address().port}`)
  for (const key of ['templateFile', 'templateArchiveFile', 'templateSha256']) url.searchParams.set(key, tuple[key])
  url.searchParams.set('includeArchive', '1')
  for (const token of [null, 'rw-token']) {
    const response = await fetch(url, { headers: token ? { authorization: `Bearer ${token}` } : {} })
    assert.equal(response.status, 401)
  }
  const response = await fetch(url, { headers: { authorization: 'Bearer export-only' } })
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.sourceEnvironment, 'source')
  assert.equal(body.sourceRevision, revision)
  assert.equal(body.buildTree, tree)
  assert.equal(body.sha256, tuple.templateSha256)
  assert.deepEqual(Buffer.from(body.archive, 'base64'), archive)
  url.searchParams.set('templateSha256', 'b'.repeat(64))
  const wrongDigest = await fetch(url, { headers: { authorization: 'Bearer export-only' } })
  assert.equal(wrongDigest.status, 409)
  assert.match((await wrongDigest.json()).error, /differs from expected/)
})
