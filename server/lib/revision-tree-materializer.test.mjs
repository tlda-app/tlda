import assert from 'node:assert/strict'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { materializeAcceptedRevision } from './revision-tree-materializer.mjs'

function fixture(files) {
  const rows = files.map(([path, mode, content]) => ({ path, mode, content: Buffer.from(content) }))
  return {
    revision: { id: 'a'.repeat(40), files: rows.map(({ path, mode }) => ({ path, mode })) },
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
