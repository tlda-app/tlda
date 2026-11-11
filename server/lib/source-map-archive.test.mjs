import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { archiveServedSourceMaps, pruneSourceMapArchive } from './source-map-archive.mjs'

const A = 'a'.repeat(40)
const B = 'b'.repeat(40)
const C = 'c'.repeat(40)
const D = 'd'.repeat(40)

function dist(root, label) {
  const assets = join(root, 'assets')
  mkdirSync(assets, { recursive: true })
  writeFileSync(join(assets, `app-${label}.js`), `console.log(${JSON.stringify(label)})`)
  writeFileSync(join(assets, `app-${label}.js.map`), JSON.stringify({ version: 3, sources: [`src/${label}.ts`], mappings: 'AAAA' }))
  return root
}

test('archives the served build maps with bundle and map hashes, idempotently', async () => {
  const root = mkdtempSync(join(tmpdir(), 'maps-'))
  try {
    const d = dist(join(root, 'dist'), 'x1')
    const archive = join(root, 'archive')
    const first = await archiveServedSourceMaps({ distDir: d, archiveDir: archive, buildSha: A, now: () => new Date('2026-11-11T01:00:00Z') })
    assert.deepEqual([first.archived, first.maps, first.skipped], [1, 1, null])
    const manifest = JSON.parse(readFileSync(join(archive, A, 'manifest.json'), 'utf8'))
    assert.equal(manifest.assets['app-x1.js'].map, 'app-x1.js.map')
    assert.equal(manifest.assets['app-x1.js'].bundleSha256, createHash('sha256').update(readFileSync(join(d, 'assets', 'app-x1.js'))).digest('hex'))
    const again = await archiveServedSourceMaps({ distDir: d, archiveDir: archive, buildSha: A, now: () => new Date('2026-11-12T01:00:00Z') })
    assert.deepEqual([again.archived, again.alreadyPresent], [0, 1])
    assert.equal(JSON.parse(readFileSync(join(archive, A, 'manifest.json'), 'utf8')).firstServedAt, '2026-11-11T01:00:00.000Z')
    assert.match((await archiveServedSourceMaps({ distDir: d, archiveDir: archive, buildSha: 'nope' })).skipped, /not a 40-hex git sha/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

async function archiveOf(root) {
  const archive = join(root, 'archive')
  for (const [sha, label] of [[A, 'a'], [B, 'b'], [C, 'c']]) {
    // All "served" long ago: time must not matter to pruning.
    await archiveServedSourceMaps({ distDir: dist(join(root, `d${label}`), label), archiveDir: archive, buildSha: sha, now: () => new Date('2020-01-01T00:00:00Z') })
  }
  mkdirSync(join(archive, D), { recursive: true }) // no manifest: unknown provenance
  return archive
}

const clean = { shortShas: new Set([B.slice(0, 9)]), unattributed: 0, complete: true }

test('prune deletes only builds no retained evidence names; never by time; unknown provenance kept', async () => {
  const root = mkdtempSync(join(tmpdir(), 'maps-'))
  try {
    const archive = await archiveOf(root)
    const result = await pruneSourceMapArchive({ archiveDir: archive, references: clean, currentSha: C })
    assert.deepEqual(result.deleted, [A])
    assert.ok(!existsSync(join(archive, A)) && existsSync(join(archive, B)) && existsSync(join(archive, C)))
    assert.deepEqual(result.unknownProvenance, [D])
    assert.ok(existsSync(join(archive, D)))
  } finally { rmSync(root, { recursive: true, force: true }) }
})

for (const [label, input] of [
  ['an unattributed (nosha) retained file', { references: { ...clean, unattributed: 2 } }],
  ['an incomplete evidence scan', { references: { ...clean, complete: false } }],
  ['legacy evidence on disk', { references: clean, legacy: true }],
]) {
  test(`prune deletes nothing while there is ${label}`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'maps-'))
    try {
      const archive = await archiveOf(root)
      const legacy = join(root, 'client-profiles')
      if (input.legacy) { mkdirSync(legacy); writeFileSync(join(legacy, 'profile-old.cpuprofile'), '{}') }
      const result = await pruneSourceMapArchive({ archiveDir: archive, references: input.references, legacyEvidence: [legacy, join(root, 'client.log')], currentSha: C })
      assert.deepEqual(result.deleted, [])
      assert.ok(result.blockedBy.length > 0)
      assert.ok(existsSync(join(archive, A)))
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
}
