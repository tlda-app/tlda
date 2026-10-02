/**
 * 0-page documents must compute mount-time camera bounds instead of throwing.
 *
 * setupSvgEditor seeded the page-bounds union from pages[0] unguarded, so
 * viewing a 0-page document (e.g. wiped output) threw TypeError "Cannot read
 * properties of undefined (reading 'bounds')" into the error boundary, and
 * refresh re-crashed. initialCameraBounds falls back to a default page-sized
 * box for [] and preserves exact union semantics for non-empty input.
 */
import assert from 'node:assert/strict'
import test, { after } from 'node:test'

// tldraw opens an internal MessagePort when its runtime is imported. Capture
// only the handles introduced by this test's dynamic imports, then close them
// so the Node test worker can finish naturally instead of timing out.
const handlesBeforeTldraw = new Set(process._getActiveHandles())
const { Box } = await import('tldraw')
const { initialCameraBounds } = await import('../src/loaders/pageLayout')
const { TARGET_WIDTH, PAGE_HEIGHT } = await import('../src/layoutConstants')
const tldrawHandles = process._getActiveHandles().filter((handle) => !handlesBeforeTldraw.has(handle))
after(() => {
  for (const handle of tldrawHandles) {
    if (handle.constructor?.name === 'MessagePort' && 'close' in handle) {
      handle.close()
    }
  }
})

const coords = (b) => [b.x, b.y, b.w, b.h]

test('zero pages returns the default page box without throwing', () => {
  const bounds = initialCameraBounds([])
  assert.ok(bounds instanceof Box)
  assert.deepEqual(coords(bounds), [0, 0, TARGET_WIDTH, PAGE_HEIGHT])
})

test('single page returns its own bounds', () => {
  const pages = [{ bounds: new Box(0, 0, 800, 1035) }]
  assert.deepEqual(coords(initialCameraBounds(pages)), [0, 0, 800, 1035])
})

test('multi-page union matches the unguarded expression exactly', () => {
  const pages = [
    { bounds: new Box(0, 0, 800, 1035) },
    { bounds: new Box(0, 1067, 800, 1035) },
    { bounds: new Box(0, 2134, 800, 900) },
  ]
  // The pre-fix expression, valid here because pages is non-empty.
  const expected = pages.reduce(
    (acc, page) => acc.union(page.bounds),
    pages[0].bounds.clone()
  )
  assert.deepEqual(coords(initialCameraBounds(pages)), coords(expected))
})
