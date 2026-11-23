import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import vm from 'node:vm'
import { PREVIEW_EYE_BRIDGE } from './html-injector.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const INJECTOR = join(here, 'html-injector.mjs')

/**
 * The legacy slide lock pins embedded per-slide book iframes to their
 * slide -- and must not touch anything else. Two regressions this pins:
 *
 *   1. Standalone decks stranded on slide 1: the snap-back used to fire
 *      whenever deck mode was off, so a bare deck page (no parent to drive
 *      it) ate every key, control, and fragment move. Measured live: real
 *      ArrowRight and Space both stuck at h=0.
 *   2. Embedded legacy iframes unlocked: without the lock, keys inside one
 *      book-viewer frame would walk the whole deck instead of staying on
 *      its slide. That behavior is the lock's whole reason (slides-format
 *      introduction) and must survive.
 *
 * The matrix executes the shipped predicate; the wiring pins only assert
 * both lock sites consult it, so the sites cannot drift apart unnoticed.
 */
function extractBridge() {
  const src = readFileSync(INJECTOR, 'utf8')
  const m = /const SLIDES_BRIDGE_SCRIPT = `/.exec(src)
  assert.ok(m, 'SLIDES_BRIDGE_SCRIPT is gone from html-injector.mjs')
  const open = src.indexOf('`', m.index)
  const end = src.indexOf('\n`\n', open)
  assert.notEqual(end, -1, 'could not find the end of SLIDES_BRIDGE_SCRIPT')
  const text = new vm.Script('`' + src.slice(open + 1, end) + '`').runInNewContext({
    RENDERED_LINE_MEASUREMENT_BRIDGE: '', PREVIEW_EYE_BRIDGE,
  })
  return text.replace(/^\s*<script>/, '').replace(/<\/script>\s*$/, '')
}

function extractFunction(src, name) {
  const start = src.indexOf('function ' + name + '(')
  assert.notEqual(start, -1, name + ' is gone from the bridge script')
  const brace = src.indexOf('{', start)
  let depth = 0
  for (let i = brace; i < src.length; i++) {
    if (src[i] === '{') depth++
    if (src[i] === '}') {
      depth--
      if (depth === 0) return src.slice(start, i + 1)
    }
  }
  assert.fail('unbalanced braces in ' + name)
}

function lockApplies(deckModeFlag, isEmbedded) {
  const bridge = extractBridge()
  const src = extractFunction(bridge, 'legacySlideLockApplies')
  return vm.runInNewContext(`${src}\nlegacySlideLockApplies(${deckModeFlag}, ${isEmbedded});`, {})
}

test('embedded legacy iframe locks (book-viewer behavior preserved)', () => {
  assert.equal(lockApplies(false, true), true)
})

test('standalone deck does not lock (native navigation works)', () => {
  assert.equal(lockApplies(false, false), false)
})

test('deck mode never locks, embedded or standalone', () => {
  assert.equal(lockApplies(true, true), false)
  assert.equal(lockApplies(true, false), false)
})

test('both lock sites consult the one predicate', () => {
  const bridge = extractBridge()
  assert.ok(
    bridge.includes('if (legacySlideLock) Reveal.slide(indexh, indexv, 0);'),
    'init pin must consult legacySlideLock',
  )
  assert.ok(
    bridge.includes('if (legacySlideLock && (ev.indexh !== indexh || ev.indexv !== indexv)) {'),
    'slidechanged snap-back must consult legacySlideLock',
  )
  assert.ok(
    bridge.includes('legacySlideLockApplies(deckMode, window.parent !== window)'),
    'the lock value must derive from deck mode and embeddedness',
  )
})
