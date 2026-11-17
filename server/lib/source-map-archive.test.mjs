import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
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

function assertManifestResolves(archive, sha) {
  const manifest = JSON.parse(readFileSync(join(archive, sha, 'manifest.json'), 'utf8'))
  for (const asset of Object.values(manifest.assets)) {
    assert.equal(createHash('sha256').update(readFileSync(join(archive, sha, asset.map))).digest('hex'), asset.mapSha256)
  }
}

function inode(path) {
  const { dev, ino } = statSync(path)
  return [dev, ino]
}

test('consecutive releases share carried map storage while both manifests resolve', async () => {
  const root = mkdtempSync(join(tmpdir(), 'maps-'))
  try {
    const archive = join(root, 'archive')
    const firstDist = dist(join(root, 'first'), 'old')
    await archiveServedSourceMaps({ distDir: firstDist, archiveDir: archive, buildSha: A })
    const secondDist = dist(join(root, 'second'), 'new')
    for (const file of ['app-old.js', 'app-old.js.map']) {
      copyFileSync(join(firstDist, 'assets', file), join(secondDist, 'assets', file))
    }
    await archiveServedSourceMaps({ distDir: secondDist, archiveDir: archive, buildSha: B })
    const oldA = join(archive, A, 'app-old.js.map')
    const oldB = join(archive, B, 'app-old.js.map')
    assert.deepEqual(inode(oldB), inode(oldA), 'carried map must not allocate another archive copy')
    assert.notDeepEqual(inode(oldA), inode(join(firstDist, 'assets', 'app-old.js.map')))
    assert.notDeepEqual(inode(oldB), inode(join(secondDist, 'assets', 'app-old.js.map')))
    assert.notDeepEqual(inode(oldB), inode(join(archive, B, 'app-new.js.map')))
    writeFileSync(join(firstDist, 'assets', 'app-old.js.map'), 'served assets may change')
    writeFileSync(join(secondDist, 'assets', 'app-old.js.map'), 'served assets may change')
    assertManifestResolves(archive, A)
    assertManifestResolves(archive, B)
    const legacy = join(root, 'client.log')
    writeFileSync(legacy, 'legacy profile evidence')
    const blocked = await pruneSourceMapArchive({ archiveDir: archive, references: clean, legacyEvidence: [legacy], currentSha: B })
    assert.deepEqual(blocked.deleted, [])
    assert.ok(blocked.blockedBy.some(reason => reason.includes('legacy evidence')))
    // If retention later permits deleting A, B's identical map remains readable.
    rmSync(legacy)
    const pruned = await pruneSourceMapArchive({ archiveDir: archive, references: clean, currentSha: B })
    assert.deepEqual(pruned.deleted, [A])
    assertManifestResolves(archive, B)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

for (const scenario of ['changed incoming map', 'corrupt archived candidate']) {
  test(`copies fresh bytes for a ${scenario}`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'maps-'))
    try {
      const archive = join(root, 'archive')
      const firstDist = dist(join(root, 'first'), 'same')
      const secondDist = dist(join(root, 'second'), 'same')
      await archiveServedSourceMaps({ distDir: firstDist, archiveDir: archive, buildSha: A })
      const oldMap = join(archive, A, 'app-same.js.map')
      const incomingMap = join(secondDist, 'assets', 'app-same.js.map')
      writeFileSync(scenario === 'changed incoming map' ? incomingMap : oldMap, 'different bytes')
      const oldBytes = readFileSync(oldMap)
      await archiveServedSourceMaps({ distDir: secondDist, archiveDir: archive, buildSha: B })
      const newMap = join(archive, B, 'app-same.js.map')
      assert.notDeepEqual(inode(newMap), inode(oldMap))
      assert.notDeepEqual(inode(newMap), inode(incomingMap))
      assert.deepEqual(readFileSync(newMap), readFileSync(incomingMap))
      assert.deepEqual(readFileSync(oldMap), oldBytes)
      assertManifestResolves(archive, B)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
}

test('a linked partial from an interrupted archive cannot overwrite an older map', async () => {
  const root = mkdtempSync(join(tmpdir(), 'maps-'))
  try {
    const archive = join(root, 'archive')
    const firstDist = dist(join(root, 'first'), 'same')
    await archiveServedSourceMaps({ distDir: firstDist, archiveDir: archive, buildSha: A })
    mkdirSync(join(archive, B))
    const oldMap = join(archive, A, 'app-same.js.map')
    linkSync(oldMap, join(archive, B, 'app-same.js.map.partial'))
    const secondDist = dist(join(root, 'second'), 'same')
    writeFileSync(join(secondDist, 'assets', 'app-same.js.map'), 'changed after interruption')
    await archiveServedSourceMaps({ distDir: secondDist, archiveDir: archive, buildSha: B })
    assertManifestResolves(archive, A)
    assertManifestResolves(archive, B)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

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
