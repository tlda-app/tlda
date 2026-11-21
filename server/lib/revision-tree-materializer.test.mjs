import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { materializeAcceptedRevision } from './revision-tree-materializer.mjs'
import { createSourceGitStore } from './source-git-store.mjs'
import { cloneTree } from './build-instance.mjs'

function fixture(files) {
  const rows = files.map(([path, mode, content]) => ({ path, mode, content: Buffer.from(content) }))
  return {
    revision: { id: 'a'.repeat(40), files: rows.map(({ path, mode, content }) => ({
      path, mode, sha256: createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex'),
    })) },
    // Matches the real store's contract: many blobs per call, a Map back, null
    // for a path the tree does not hold. Only the fixture changed here -- every
    // assertion below is the one written against the per-file implementation,
    // which is the point: they are the specification of what must not change.
    lifecycle: {
      async readRevisionFiles(_id, paths) {
        return new Map(paths.map(path => [path, rows.find(row => row.path === path)?.content || null]))
      },
    },
  }
}

test('reads repeated native Git blobs once while writing independent files and counting every copy', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-revision-repeated-'))
  try {
    const gitDir = join(root, 'repo.git')
    execFileSync('git', ['init', '--bare', '--quiet', gitDir])
    const store = createSourceGitStore({ gitDir })
    const binary = Buffer.from([0, 255, 10, 13, 128])
    const id = await store.acceptRevision({
      project: 'example',
      files: [
        { path: 'data/a.bin', content: binary },
        { path: 'nested/data/b.bin', content: binary },
        { path: 'different.bin', content: Buffer.from([0, 254, 10, 13, 128]) },
        { path: 'empty-a', content: '' },
        { path: 'empty-b', content: '' },
      ],
    })
    const files = await store.readManifest(id)
    const calls = []
    const destination = join(root, 'output')
    const written = await materializeAcceptedRevision({
      revision: { id, files }, destination,
      lifecycle: { async readRevisionFiles(revision, paths) {
        calls.push({ revision, paths })
        return store.readRevisionFiles(revision, paths)
      } },
    })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].revision, id)
    assert.equal(calls[0].paths.length, 3, 'one native read per distinct blob, including the empty blob')
    for (const entry of files) {
      assert.deepEqual(readFileSync(join(destination, entry.path)), await store.readRevisionFile(id, entry.path))
    }
    assert.deepEqual(written, { files: 5, bytes: 15 })
    writeFileSync(join(destination, 'data/a.bin'), 'changed')
    assert.deepEqual(readFileSync(join(destination, 'nested/data/b.bin')), binary, 'outputs are independent files')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('materializes relative file and directory links from admitted revision bytes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-revision-materialize-'))
  try {
    const f = fixture([
      ['bin/tool', '100755', '#!/bin/sh\n'],
      ['data/value.csv', '100644', 'x\n'],
      ['alias.csv', '120000', 'data/value.csv'],
      ['alias-dir', '120000', 'data'],
      ['.mcp.json', '120000', '/outside/private'],
    ])
    await materializeAcceptedRevision({ ...f, destination: root })
    assert.equal(readFileSync(join(root, 'alias.csv'), 'utf8'), 'x\n')
    assert.equal(readFileSync(join(root, 'alias-dir/value.csv'), 'utf8'), 'x\n')
    assert.equal(lstatSync(join(root, 'alias.csv')).isSymbolicLink(), false)
    assert.equal(lstatSync(join(root, 'bin/tool')).mode & 0o777, 0o755)
    assert.throws(() => lstatSync(join(root, '.mcp.json')), /ENOENT/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('shared blob bytes retain each path mode and relative link interpretation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-revision-blob-modes-'))
  try {
    const f = fixture([
      ['script', '100755', 'value.csv'],
      ['a/link', '120000', 'value.csv'],
      ['b/link', '120000', 'value.csv'],
      ['a/value.csv', '100644', 'first\n'],
      ['b/value.csv', '100644', 'second\n'],
    ])
    await materializeAcceptedRevision({ ...f, destination: root })
    assert.equal(readFileSync(join(root, 'script'), 'utf8'), 'value.csv')
    assert.equal(lstatSync(join(root, 'script')).mode & 0o777, 0o755)
    assert.equal(readFileSync(join(root, 'a/link'), 'utf8'), 'first\n')
    assert.equal(readFileSync(join(root, 'b/link'), 'utf8'), 'second\n')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

// A link whose dereferenced materialization would itself contain a kept link —
// a directory alias, or a file alias chained onto one — must be kept whole too.
// Otherwise the copy carries a spelling whose target is generated once,
// through the canonical path, and the copy's spelling resolves to a directory
// nothing writes. Measured on the course book: `chapters/shared -> ../shared`
// copied the whole subtree, and `chapters/shared/shared-code-webr.qmd` could
// not see the file `bin/generate-shared-code.py` produced under `shared/`.
test('keeps a link whole when its subtree depends on build-generated content', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-revision-alias-'))
  try {
    const f = fixture([
      ['shared/shared-code.qmd', '100644', 'code\n'],
      // Generated during the build; deliberately not carried. Kept as a link,
      // so generation beside it resolves.
      ['shared/shared-code-webr.qmd', '120000', 'generated/shared-code-webr.qmd'],
      // The aliases: a directory link and a file link whose materializations
      // would each contain the kept link above.
      ['chapters/shared', '120000', '../shared'],
      ['chapters/shared-code-webr.qmd', '120000', '../shared/shared-code-webr.qmd'],
    ])
    await materializeAcceptedRevision({ ...f, destination: root })
    // Generation writes through the canonical path; every alias must see it.
    mkdirSync(join(root, 'shared/generated'), { recursive: true })
    writeFileSync(join(root, 'shared/generated/shared-code-webr.qmd'), 'generated\n')
    assert.equal(lstatSync(join(root, 'shared/shared-code-webr.qmd')).isSymbolicLink(), true)
    assert.equal(lstatSync(join(root, 'chapters/shared')).isSymbolicLink(), true)
    assert.equal(lstatSync(join(root, 'chapters/shared-code-webr.qmd')).isSymbolicLink(), true)
    assert.equal(readFileSync(join(root, 'chapters/shared/shared-code.qmd'), 'utf8'), 'code\n')
    assert.equal(readFileSync(join(root, 'chapters/shared/shared-code-webr.qmd'), 'utf8'), 'generated\n')
    assert.equal(readFileSync(join(root, 'chapters/shared-code-webr.qmd'), 'utf8'), 'generated\n')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('refuses escaping, external, cyclic, and special link targets', async () => {
  // `['link', '120000', 'missing']` was in this list until it was measured
  // against the committed materializer: a link to content the revision does
  // not carry is PRESERVED as a link since the 2026-10-02 ruling ("A LINK TO
  // SOMETHING THE REVISION DOES NOT CARRY IS NOT A REFUSAL"), so its rejection
  // had been failing since that landed. The preserved form is asserted in the
  // alias test above.
  for (const files of [
    [['link', '120000', '../outside']],
    [['link', '120000', '/outside']],
    [['a', '120000', 'b'], ['b', '120000', 'a']],
    [['link', '120000', 'target'], ['target', '160000', 'gitlink']],
  ]) {
    const root = mkdtempSync(join(tmpdir(), 'tlda-revision-refuse-'))
    try { await assert.rejects(materializeAcceptedRevision({ ...fixture(files), destination: root })) }
    finally { rmSync(root, { recursive: true, force: true }) }
  }
})

// The counts are the denominator for the build-instance timing: milliseconds
// with nothing to divide them by cannot separate a slow copy from a big one.
// Asserted against a hand-counted fixture rather than against the function's
// own arithmetic, so the check can fail for a wrong count. Every resolved link
// counts as the FILE IT WRITES, because that is what the copy actually costs.
test('reports the files and bytes it wrote, counting each resolved link once', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-revision-counts-'))
  try {
    const written = await materializeAcceptedRevision({
      ...fixture([
        ['bin/tool', '100755', '#!/bin/sh\n'],   // 10 bytes, written once
        ['data/value.csv', '100644', 'x\n'],     //  2 bytes, written once
        ['alias.csv', '120000', 'data/value.csv'], // resolves -> writes 2 bytes
        ['alias-dir', '120000', 'data'],           // dir link -> writes 2 bytes
        ['.mcp.json', '120000', '/outside/private'], // omitted, counts as nothing
      ]),
      destination: root,
    })
    assert.deepEqual(written, { files: 4, bytes: 16 })
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('clones repeated self-contained directory aliases independently within one materialization', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-revision-directory-clone-'))
  try {
    const f = fixture([
      ['a/data', '120000', '../data'],
      ['b/data', '120000', '../data'],
      ['data/value.csv', '100644', 'value\n'],
      ['data/tool', '100755', '#!/bin/sh\n'],
      ['c/shared', '120000', '../shared'],
      ['d/shared', '120000', '../shared'],
      ['shared/code.qmd', '120000', 'generated/code.qmd'],
    ])
    const clones = []
    const result = await materializeAcceptedRevision({ ...f, destination: root,
      cloneDirectory: async (from, to) => { clones.push([from, to]); await cloneTree(from, to) },
    })
    assert.deepEqual(clones, [[join(root, 'a/data'), join(root, 'b/data')]])
    for (const path of ['a/data', 'b/data', 'data']) {
      assert.equal(lstatSync(join(root, path)).isSymbolicLink(), false)
      assert.equal(readFileSync(join(root, path, 'value.csv'), 'utf8'), 'value\n')
      assert.equal(lstatSync(join(root, path, 'tool')).mode & 0o777, 0o755)
    }
    writeFileSync(join(root, 'b/data/value.csv'), 'changed')
    assert.equal(readFileSync(join(root, 'a/data/value.csv'), 'utf8'), 'value\n')
    assert.equal(readFileSync(join(root, 'data/value.csv'), 'utf8'), 'value\n')
    mkdirSync(join(root, 'shared/generated'), { recursive: true })
    writeFileSync(join(root, 'shared/generated/code.qmd'), 'generated')
    for (const path of ['c/shared', 'd/shared']) {
      assert.equal(lstatSync(join(root, path)).isSymbolicLink(), true)
      assert.equal(readFileSync(join(root, path, 'code.qmd'), 'utf8'), 'generated')
    }
    assert.deepEqual(result, { files: 9, bytes: 48 + 9 + 9 + 18 })
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('a directory clone failure remains a materialization failure', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-revision-clone-failure-'))
  try {
    await assert.rejects(materializeAcceptedRevision({
      ...fixture([['a', '120000', 'data'], ['b', '120000', 'data'], ['data/x', '100644', 'x']]),
      destination: root, cloneDirectory: async () => { throw new Error('clone refused') },
    }), /clone refused/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('pre-seeded directories neither receive nested clones nor seed unrelated cache files into aliases', async () => {
  for (const seeded of ['a', 'b']) {
    const root = mkdtempSync(join(tmpdir(), 'tlda-revision-clone-seeded-'))
    try {
      mkdirSync(join(root, seeded, 'cache'), { recursive: true })
      writeFileSync(join(root, seeded, 'cache/kept'), 'cache')
      const result = await materializeAcceptedRevision({
        ...fixture([['a', '120000', 'data'], ['b', '120000', 'data'], ['data/x', '100644', 'x']]),
        destination: root, cloneDirectory: async () => { assert.fail('seeded directories cannot be clone inputs or outputs') },
      })
      assert.equal(readFileSync(join(root, seeded, 'cache/kept'), 'utf8'), 'cache')
      assert.throws(() => lstatSync(join(root, seeded === 'a' ? 'b' : 'a', 'cache')), /ENOENT/)
      assert.equal(readFileSync(join(root, 'b/x'), 'utf8'), 'x')
      assert.deepEqual(result, { files: 3, bytes: 3 })
    } finally { rmSync(root, { recursive: true, force: true }) }
  }
})
