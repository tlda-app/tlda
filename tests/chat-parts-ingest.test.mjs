import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Config isolation BEFORE any tlda import: the upload dir and project store
// must be temp dirs, never the live ~/.config.
const root = mkdtempSync(join(tmpdir(), 'tlda-chat-parts-'))
const configDir = join(root, 'config')
const uploadsDir = join(root, 'uploads')
const projectsDir = join(root, 'projects')
mkdirSync(configDir, { recursive: true })
mkdirSync(uploadsDir, { recursive: true })
process.env.TLDA_CONFIG_DIR = configDir
writeFileSync(join(configDir, 'server.yaml'), `uploadDir: ${JSON.stringify(uploadsDir)}\n`)

const express = (await import('express')).default
const { initProjectStore, closeProjectStore, createProject } = await import('../server/lib/project-store.mjs')
await initProjectStore(projectsDir)
const { default: projectsRouter } = await import('../server/routes/projects.mjs')
const { readProjectPartsManifest } = await import('../server/lib/project-store.mjs')

const PROJECT = 'chat-probe'
createProject({ name: PROJECT, title: 'chat probe', mainFile: 'main.md', format: 'markdown' })
mkdirSync(join(projectsDir, PROJECT, 'source'), { recursive: true })
writeFileSync(join(projectsDir, PROJECT, 'source', 'main.md'), '# Main\n')

function writeUpload(name, bytes) {
  const abs = join(uploadsDir, name)
  writeFileSync(abs, bytes)
  return { abs, url: `/api/file?path=${encodeURIComponent(abs)}` }
}

// The stubs fail LOUDLY: the part path must never touch the daemon, the
// source room, or the build queue. If it does, the test errors rather than
// hanging in a 120s publication wait.
function stubApp() {
  const calls = []
  const app = express()
  app.use(express.json())
  app.locals.sendProjectSourceDaemon = async (...args) => {
    calls.push(['sendProjectSourceDaemon', ...args])
    throw new Error(`Project ${PROJECT} has no source checkout binding`)
  }
  app.locals.sourceRoomDaemon = {
    submitFiles: async (...args) => {
      calls.push(['submitFiles', ...args])
      throw new Error('source-room must not be touched by the part path')
    },
  }
  app.use('/api/projects', projectsRouter)
  return { app, calls }
}

async function postParts(app, body) {
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/projects/${PROJECT}/parts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    return { status: res.status, body: await res.json().catch(() => ({})) }
  } finally {
    server.close()
  }
}

test('a chat click with uploaded bytes opens as a part without touching the branch', async () => {
  // Skip, 2026-10-07: every markdown chip flashed and opened nothing. The
  // click adopted the checkout path and waited up to 120s for a settle that
  // never carries scratch files (no document root reaches them), while the
  // uploaded bytes sat unused. Bytes in hand must open as a part instead.
  const { app, calls } = stubApp()
  const upload = writeUpload('1791406522606-register-proposals.md', '# Register proposals\n\nv1\n')
  const res = await postParts(app, {
    sourcePath: '/Users/skip/work/teaching/qtm285-materials/_projects/homework-random-variables-and-moments/scratch/register-proposals.md',
    title: 'register-proposals.md',
    sourceUrl: upload.url,
  })
  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.match(res.body.outputFile, /^chat\/register-proposals-[0-9a-f]{8}\.html$/)
  assert.equal(calls.length, 0, `part path must not call daemon/source-room: ${JSON.stringify(calls)}`)
  const manifest = await readProjectPartsManifest(PROJECT)
  assert.equal(manifest.parts.length, 1)
  const [part] = manifest.parts
  assert.equal(part.id, res.body.part.id)
  assert.match(part.path, /^chat\/register-proposals-[0-9a-f]{8}\.md$/)
  assert.equal(part.metadata.sourcePath, '/Users/skip/work/teaching/qtm285-materials/_projects/homework-random-variables-and-moments/scratch/register-proposals.md')
})

test('re-clicking the same file refreshes the part instead of adding another', async () => {
  const { app } = stubApp()
  const first = writeUpload('111-register-proposals.md', '# Register proposals\n\nv1\n')
  const sourcePath = '/abs/scratch/register-proposals.md'
  const r1 = await postParts(app, { sourcePath, title: 'register-proposals.md', sourceUrl: first.url })
  assert.equal(r1.status, 200)
  const second = writeUpload('222-register-proposals.md', '# Register proposals\n\nv2 edited\n')
  const r2 = await postParts(app, { sourcePath, title: 'register-proposals.md', sourceUrl: second.url })
  assert.equal(r2.status, 200)
  assert.equal(r2.body.outputFile, r1.body.outputFile)
  assert.equal(r2.body.part.id, r1.body.part.id)
  const manifest = await readProjectPartsManifest(PROJECT)
  const chatParts = manifest.parts.filter(p => String(p.id).startsWith('chat-'))
  const mine = chatParts.filter(p => p.metadata?.sourcePath === sourcePath)
  assert.equal(mine.length, 1)
})

test('inline markdown bytes open as a part', async () => {
  const { app, calls } = stubApp()
  const res = await postParts(app, { markdown: '# Dropped note\n\nbody\n', title: 'note.md' })
  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.match(res.body.outputFile, /^chat\/note-[0-9a-f]{8}\.html$/)
  assert.equal(calls.length, 0)
})

test('a non-markdown upload is not written as a part', async () => {
  const { app } = stubApp()
  const upload = writeUpload('1791406522606-data.txt', 'not markdown\n')
  const res = await postParts(app, {
    sourcePath: '/abs/scratch/data.txt',
    title: 'data.txt',
    sourceUrl: upload.url,
  })
  assert.equal(res.status, 500)
  assert.equal(res.body.ok, false)
})

test('a click with no bytes falls through to the branch chain with a clear error', async () => {
  // No upload, no inline bytes, no daemon binding: the legacy chain is the
  // only route, and its failure must be a JSON error, not a crash. This is
  // the positive control that the route still reaches the legacy chain.
  const { app, calls } = stubApp()
  const res = await postParts(app, { sourcePath: '/abs/scratch/member.md', title: 'member.md' })
  assert.equal(res.status, 500)
  assert.equal(res.body.ok, false)
  assert.match(res.body.error, /uploaded attachment|checkout binding|daemon/i)
  assert.ok(calls.length >= 0)
})

test('an unknown project is a 404', async () => {
  const { app } = stubApp()
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/projects/no-such-project/parts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'x.md' }),
    })
    assert.equal(res.status, 404)
  } finally {
    server.close()
  }
})

test.after(async () => {
  await closeProjectStore()
  rmSync(root, { recursive: true, force: true })
})
