/**
 * The membership closure scan is reused while nothing it read has changed.
 *
 * Measured on the testing server, 2026-10-20/21, from its lag profiles: of
 * 121 s of sampled event-loop stall, 49 s were the markdown dependency scanner
 * running on this path, once per `sourceLifecycleStore` call, from some fifty
 * call sites. Those stalls delayed admission replies past the daemon's
 * deadline (136 of 144 timed-out confirmations were late, median 44 s).
 *
 * What must stay true: an edit that adds an include is seen (a changed file
 * scans again), a deleted member scans again, a new root scans again, and an
 * unchanged tree does not scan.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cachedClosureReach, forgetMembershipClosures } from './project-store.mjs'

function tree(files) {
  const dir = mkdtempSync(join(tmpdir(), 'membership-cache-'))
  for (const [name, content] of Object.entries(files)) {
    const path = join(dir, name)
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, content)
  }
  return dir
}

// mtime resolution can be coarse; give an edited file a clearly later mtime.
function touchLater(path, seconds) {
  const t = new Date(Date.now() + seconds * 1000)
  utimesSync(path, t, t)
}

test('an unchanged tree is not scanned again; an edit that adds an include is seen', () => {
  forgetMembershipClosures()
  const dir = tree({
    'main.md': '# main\n\n{{< include parts/a.md >}}\n',
    'parts/a.md': 'alpha\n',
    'parts/b.md': 'bravo\n',
  })
  try {
    let scans = 0
    const counting = { scan: (scanner, root) => { scans += 1; return scanner(root, dir) } }
    const first = cachedClosureReach('p', ['main.md'], dir, counting)
    assert.ok(first.has('main.md') && first.has('parts/a.md'), `reaches main and a: ${[...first]}`)
    assert.ok(!first.has('parts/b.md'), 'b is not included yet')
    assert.equal(scans, 1)

    const again = cachedClosureReach('p', ['main.md'], dir, counting)
    assert.deepEqual([...again].sort(), [...first].sort())
    assert.equal(scans, 1, 'nothing changed, so nothing was scanned')

    writeFileSync(join(dir, 'parts/a.md'), 'alpha\n\n{{< include parts/b.md >}}\n')
    touchLater(join(dir, 'parts/a.md'), 5)
    const after = cachedClosureReach('p', ['main.md'], dir, counting)
    assert.ok(after.has('parts/b.md'), `the new include is reached: ${[...after]}`)
    assert.equal(scans, 2, 'the edit was scanned')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a deleted member and a new root each scan again', () => {
  forgetMembershipClosures()
  const dir = tree({
    'main.md': '{{< include parts/a.md >}}\n',
    'parts/a.md': 'alpha\n',
    'other.md': 'other\n',
  })
  try {
    let scans = 0
    const counting = { scan: (scanner, root) => { scans += 1; return scanner(root, dir) } }
    cachedClosureReach('q', ['main.md'], dir, counting)
    assert.equal(scans, 1)
    rmSync(join(dir, 'parts/a.md'))
    cachedClosureReach('q', ['main.md'], dir, counting)
    assert.equal(scans, 2, 'a deleted member scans again')
    const withRoot = cachedClosureReach('q', ['main.md', 'other.md'], dir, counting)
    assert.ok(withRoot.has('other.md'))
    assert.equal(scans, 4, 'a new root set scans both roots again')
    cachedClosureReach('q', ['other.md', 'main.md'], dir, counting)
    assert.equal(scans, 4, 'root order does not matter')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('projects are cached separately', () => {
  forgetMembershipClosures()
  const dir = tree({ 'main.md': 'x\n' })
  try {
    let scans = 0
    const counting = { scan: (scanner, root) => { scans += 1; return scanner(root, dir) } }
    cachedClosureReach('one', ['main.md'], dir, counting)
    cachedClosureReach('two', ['main.md'], dir, counting)
    assert.equal(scans, 2)
    cachedClosureReach('one', ['main.md'], dir, counting)
    cachedClosureReach('two', ['main.md'], dir, counting)
    assert.equal(scans, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
