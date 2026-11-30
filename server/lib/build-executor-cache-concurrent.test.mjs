import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import test from 'node:test'

import * as cache from './build-executor-cache.mjs'
import * as instance from './build-instance.mjs'

// survival-balancing, 2026-11-30 12:51Z: one build cloned the project's
// `.biber-par-cache` from the shared executor workspace while a concurrent
// build's publication refreshed it, and `cp` failed on dozens of files that
// vanished mid-walk. Namespace imports, so a revision without these fails on
// the assertion rather than at load.

function files(root) {
  const out = []
  const walk = dir => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) walk(path)
      else out.push(`${relative(root, path)}=${readFileSync(path, 'utf8')}`)
    }
  }
  walk(root)
  return out
}

// A workspace whose `.biber-par-cache` holds revision `old`, and an instance
// that produced revision `new` with a different file set.
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-executor-cache-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const workspace = join(root, 'workspace')
  const produced = join(root, 'instance')
  const write = (base, names, tag) => {
    for (const name of names) {
      mkdirSync(dirname(join(base, '.biber-par-cache', name)), { recursive: true })
      writeFileSync(join(base, '.biber-par-cache', name), tag)
    }
  }
  write(workspace, ['inc/lib/Locale/as.pl', 'inc/lib/Locale/cs.pl', 'inc/lib/Locale/de.pl', 'inc/lib/Locale/eo.pl'], 'old')
  write(produced, ['inc/lib/Locale/as.pl', 'inc/lib/Locale/cs.pl', 'inc/lib/Locale/fo.pl'], 'new')
  const tree = join(workspace, '.biber-par-cache')
  return { root, workspace, produced, tree, oldFiles: files(tree), newFiles: files(join(produced, '.biber-par-cache')) }
}

const copyInto = (from, to) => cpSync(from, to, { recursive: true })

test('while a refresh builds the new tree, the cached path still holds the whole old one', async t => {
  const { workspace, produced, tree, oldFiles } = fixture(t)
  const seen = []
  await cache.cacheFromInstanceAsync(workspace, produced, 'new', {
    async cloneImpl(from, to) {
      if (from.endsWith('.biber-par-cache')) seen.push(files(tree))
      copyInto(from, to)
    },
  })
  assert.deepEqual(seen, [oldFiles], 'a concurrent clone at this moment reads the whole old tree')
})

test('a clone that walks the tree while a refresh replaces it carries one whole tree, never a missing file', async t => {
  const { workspace, produced, tree, oldFiles, newFiles } = fixture(t)
  const into = join(workspace, '..', 'carried')
  let refreshed = false
  // `cp -R` walks by path: list a directory, then copy each entry by name. Half
  // way through, a concurrent publication refreshes the cache to completion.
  async function walkingClone(from, to) {
    const walk = async dir => {
      mkdirSync(join(to, relative(from, dir)), { recursive: true })
      const names = readdirSync(dir).sort()
      for (const [index, name] of names.entries()) {
        if (!refreshed && dir.endsWith('Locale') && index === 2) {
          refreshed = true
          await cache.cacheFromInstanceAsync(workspace, produced, 'new', { cloneImpl: async (a, b) => copyInto(a, b) })
        }
        const path = join(dir, name)
        if (statSync(path).isDirectory()) await walk(path)
        else writeFileSync(join(to, relative(from, path)), readFileSync(path))
      }
    }
    await walk(from)
  }

  assert.equal(typeof instance.carryWhole, 'function')
  const lines = []
  assert.equal(await instance.carryWhole(tree, into, { clone: walkingClone, log: line => lines.push(line) }), true)
  assert.ok(refreshed, 'the refresh ran during the clone')
  assert.deepEqual(files(into), newFiles, 'the carried tree is the whole new tree, not a mix')
  assert.notDeepEqual(newFiles, oldFiles)
  assert.equal(lines.length, 1, JSON.stringify(lines))
  assert.match(lines[0], /replaced during the clone/)
})

test('a clone that fails while the tree stays put reports its own failure', async t => {
  const { tree } = fixture(t)
  await assert.rejects(
    instance.carryWhole(tree, join(tree, '..', 'carried'), { clone: async () => { throw new Error('No space left on device') } }),
    /No space left on device/,
  )
})
