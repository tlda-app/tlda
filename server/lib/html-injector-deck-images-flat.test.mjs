import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const injector = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'html-injector.mjs'), 'utf8')

// Skip, presenting: pressing the pen on a line drawn over a plot in Browse made
// the browser drag the plot's <img> instead. Deck images are flat page content.
test('deck images are not natively draggable or selectable inside the deck frame', () => {
  const rule = /'(\.reveal-viewport\.reveal-scroll img)\{([^']*)\}'/.exec(injector)
  assert.ok(rule, 'the deck layout styles have no rule for slide images')
  assert.match(rule[2], /-webkit-user-drag:none!important/)
  assert.match(rule[2], /user-select:none!important/)
  assert.doesNotMatch(rule[2], /pointer-events/, 'images must keep pointer events: hover and clicks inside figures depend on them')
})
