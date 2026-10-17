import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import lockfile from 'proper-lockfile'
import { runPreviewIntegration } from './preview-integration.mjs'

function inputs(t, { stateDirectory = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-preview-lock-'))
  const statePath = join(root, 'state.json')
  const base = { statePath, selectionChangeOnly: true, log: () => {} }
  for (const field of ['courseDir', 'projectsDir', 'storeRoot']) {
    base[field] = join(root, field)
    mkdirSync(base[field])
  }
  const original = '{"rootSha256":"held","members":10}\n'
  if (stateDirectory) mkdirSync(statePath)
  else writeFileSync(statePath, original)
  t.after(async () => {
    // Also clean up the old implementation's leaked lock in the red control.
    if (existsSync(`${statePath}.lock`)) await lockfile.unlock(statePath, { realpath: false })
    rmSync(root, { recursive: true, force: true })
  })
  return { base, original }
}

async function assertReleased(statePath) {
  assert.equal(existsSync(`${statePath}.lock`), false, 'the acquired lock is released on exit')
  const release = await lockfile.lock(statePath, { realpath: false, retries: 0 })
  await release()
}

test('preview state lock releases when preparation throws a non-refusal', async t => {
  const { base, original } = inputs(t)
  await assert.rejects(runPreviewIntegration({ ...base, spec: { documents: 17 } }), /iterable/)
  assert.equal(readFileSync(base.statePath, 'utf8'), original)
  await assertReleased(base.statePath)
})

test('preview state lock releases when a preparation log throws', async t => {
  const { base } = inputs(t)
  const log = () => {
    assert.equal(existsSync(`${base.statePath}.lock`), true, 'failure occurs after acquisition')
    throw new Error('preparation logger failed')
  }
  await assert.rejects(runPreviewIntegration({ ...base, spec: { documents: ['missing.qmd'] }, log }), /preparation logger failed/)
  await assertReleased(base.statePath)
})

const refusal = 'refusing rolling selection: linked asset is absent: handouts/issued.pdf'

test('preview refusal still records and returns the named block before releasing', async t => {
  const { base } = inputs(t)
  const messages = []
  let calls = 0
  const result = await runPreviewIntegration({ ...base, spec: { documents: ['missing.qmd'] },
    log: line => { if (++calls === 1) throw new Error(refusal); messages.push(line) } })
  assert.deepEqual(result, { delivered: false, pending: true, blockedOn: 'handouts/issued.pdf',
    reason: 'linked asset is absent: handouts/issued.pdf', members: 0, skipped: [] })
  const state = JSON.parse(readFileSync(base.statePath, 'utf8'))
  assert.equal(state.blockedOn, 'handouts/issued.pdf')
  assert.equal(state.blockedKind, 'asset')
  assert.match(state.blockedAt, /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(state.rootSha256, 'held')
  assert.equal(state.members, 10)
  assert.deepEqual(messages, ['[preview-integration] blocked: linked asset is absent: handouts/issued.pdf; keeping the served tree'])
  await assertReleased(base.statePath)
})

test('preview state lock releases when refusal recording throws', async t => {
  const { base } = inputs(t, { stateDirectory: true })
  await assert.rejects(runPreviewIntegration({ ...base, spec: { documents: ['missing.qmd'] },
    log: () => { throw new Error(refusal) } }), { code: 'EISDIR' })
  await assertReleased(base.statePath)
})

test('preview state lock releases when refusal logging throws, retaining the named state', async t => {
  const { base } = inputs(t)
  let calls = 0
  await assert.rejects(runPreviewIntegration({ ...base, spec: { documents: ['missing.qmd'] },
    log: () => { throw new Error(++calls === 1 ? refusal : 'refusal logger failed') } }), /refusal logger failed/)
  const state = JSON.parse(readFileSync(base.statePath, 'utf8'))
  assert.equal(state.blockedOn, 'handouts/issued.pdf')
  assert.equal(state.blockedKind, 'asset')
  assert.match(state.blockedAt, /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(state.rootSha256, 'held')
  assert.equal(state.members, 10)
  await assertReleased(base.statePath)
})

test('preview state lock releases on the ordinary unknown-baseline pending return', async t => {
  const { base, original } = inputs(t)
  const result = await runPreviewIntegration({ ...base, spec: { documents: [] } })
  assert.equal(result.pending, true)
  assert.match(result.reason, /input baseline unknown/)
  assert.equal(readFileSync(base.statePath, 'utf8'), original)
  await assertReleased(base.statePath)
})
