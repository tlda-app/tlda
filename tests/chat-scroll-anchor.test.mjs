// The anchored list owns positioning (sensor pinned at MID, slice transform
// carries the anchor-derived alignment). If browser scroll anchoring is ever re-enabled on the
// scroller, every layout shift above the viewport becomes a native scrollTop
// adjustment that onScroll reads as his hand — phantom gestures that move the
// model and flip follow intent: hands-free down-up-down forever (Skip, 9/30:
// "it thrashes all the time"). jsdom performs no anchoring, so this locks the
// rule itself; the behavior proof is the live surface.
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const css = readFileSync(join(here, '..', 'src', 'shapes', 'fleet-chat.css'), 'utf8')

test('anchored chat scroller disables browser scroll anchoring', () => {
  const start = css.indexOf('.fleet-chat-log-anchored {')
  assert.ok(start >= 0, '.fleet-chat-log-anchored block not found')
  const end = css.indexOf('}', start)
  const block = css.slice(start, end)
  assert.match(block, /overflow-anchor:\s*none/, 'scroller must carry overflow-anchor: none')
})
