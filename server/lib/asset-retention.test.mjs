import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, mkdir, writeFile, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { sweepSupersededAssets } from './asset-retention.mjs'

const id = (ms, n = 0) => `${ms.toString(36)}-${n}`
const now = Date.parse('2026-11-10T12:00:00Z')
const hours = h => now - h * 3600 * 1000

async function project(root, name, { served, trees, pageInfo = served.map(buildId => ({ build: { buildId } })) }) {
  const output = join(root, name, 'output')
  for (const tree of trees) await mkdir(join(output, '_assets', tree, 'lib'), { recursive: true })
  await writeFile(join(output, 'page-info.json'), JSON.stringify(pageInfo))
  return join(output, '_assets')
}

test('removes only unserved trees older than the floor, under the publication lock', async () => {
  const root = await mkdtemp(join(tmpdir(), 'asset-sweep-'))
  try {
    const served = id(hours(1))
    const old = id(hours(72)), recent = id(hours(30)), newer = id(hours(0.5))
    const assets = await project(root, 'deck', { served: [served], trees: [served, old, recent, newer, 'not-a-build'] })
    const unjudged = await project(root, 'legacy', { served: [], trees: [old], pageInfo: [{ build: { buildId: 'build-legacy' } }] })
    const locked = []
    const { removed, skippedProjects } = await sweepSupersededAssets(root, {
      now, serialize: (name, operation) => { locked.push(name); return operation() },
    })
    assert.deepEqual(removed, [`deck/${old}`])
    assert.deepEqual((await readdir(assets)).sort(), [served, recent, newer, 'not-a-build'].sort())
    assert.deepEqual(await readdir(unjudged), [old], 'a project whose pages are not all time-keyed keeps everything')
    assert.equal(skippedProjects, 1)
    assert.deepEqual(locked.sort(), ['deck', 'legacy'])
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('a dry run removes nothing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'asset-sweep-'))
  try {
    const served = id(hours(1)), old = id(hours(72))
    const assets = await project(root, 'deck', { served: [served], trees: [served, old] })
    const { removed } = await sweepSupersededAssets(root, { now, apply: false })
    assert.deepEqual(removed, [`deck/${old}`])
    assert.equal((await readdir(assets)).length, 2)
  } finally { await rm(root, { recursive: true, force: true }) }
})
