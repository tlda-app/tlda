import assert from 'node:assert/strict'
import test from 'node:test'

import {
  BACKGROUND_BUILD_OS_PRIORITY,
  SMALL_BUILD_MAX_FILES,
  UTILITY_BUILD_OS_PRIORITY,
  VIEWED_BUILD_OS_PRIORITY,
  isSmallBuild,
  isSmallFileChange,
  osPriorityForViewed,
  priorityMode,
  smallUtilityHold,
} from './build-priority.mjs'

test('viewed mapping is unchanged: 0 foreground, 19 background', () => {
  assert.equal(osPriorityForViewed(true), VIEWED_BUILD_OS_PRIORITY)
  assert.equal(osPriorityForViewed(false), BACKGROUND_BUILD_OS_PRIORITY)
  assert.equal(VIEWED_BUILD_OS_PRIORITY, 0)
  assert.equal(BACKGROUND_BUILD_OS_PRIORITY, 19)
})

test('utility rung is a value no current producer emits', () => {
  assert.ok(![VIEWED_BUILD_OS_PRIORITY, BACKGROUND_BUILD_OS_PRIORITY, 10].includes(UTILITY_BUILD_OS_PRIORITY),
    'utility must not collide with viewed, background, or the queue default')
})

test('smallness keys on file count: one-word edits qualify, bulk does not', () => {
  assert.equal(isSmallFileChange(-1), false)
  assert.equal(isSmallFileChange(0), false)
  assert.equal(isSmallFileChange(1), true)
  assert.equal(isSmallFileChange(SMALL_BUILD_MAX_FILES), true)
  assert.equal(isSmallFileChange(SMALL_BUILD_MAX_FILES + 1), false)
  assert.equal(isSmallFileChange(1.5), false)
  assert.equal(isSmallFileChange(NaN), false)
})

test('isSmallBuild delegates the live-root snapshot to the file count', () => {
  assert.equal(isSmallBuild(null), false)
  assert.equal(isSmallBuild(undefined), false)
  assert.equal(isSmallBuild('chapters/a.qmd'), false)
  assert.equal(isSmallBuild([]), false)
  assert.equal(isSmallBuild(['index.qmd']), true)
  assert.equal(isSmallBuild(new Array(SMALL_BUILD_MAX_FILES).fill('r.qmd')), true)
  assert.equal(isSmallBuild(new Array(SMALL_BUILD_MAX_FILES + 1).fill('r.qmd')), false)
})

test('smallUtilityHold keeps measured utility against background, yields otherwise', () => {
  const held = { held: true, hasHandle: true }
  assert.equal(smallUtilityHold({ ...held, value: BACKGROUND_BUILD_OS_PRIORITY }), 'hold')
  assert.equal(smallUtilityHold({ ...held, value: 10 }), 'hold')
  // Foreground promotions (viewed) always apply, even while held.
  assert.equal(smallUtilityHold({ ...held, value: VIEWED_BUILD_OS_PRIORITY }), 'apply')
  assert.equal(smallUtilityHold({ ...held, value: UTILITY_BUILD_OS_PRIORITY }), 'apply')
  // Unhandled pre-spawn frames defer; unheld builds apply.
  assert.equal(smallUtilityHold({ held: true, hasHandle: false, value: 19 }), 'defer')
  assert.equal(smallUtilityHold({ held: false, hasHandle: true, value: 19 }), 'apply')
})

test('priorityMode maps the three lanes and preserves legacy background', () => {
  assert.equal(priorityMode(0), 'foreground')
  assert.equal(priorityMode(null), 'foreground')
  assert.equal(priorityMode(undefined), 'foreground')
  assert.equal(priorityMode(UTILITY_BUILD_OS_PRIORITY), 'utility')
  assert.equal(priorityMode(BACKGROUND_BUILD_OS_PRIORITY), 'background')
  // The queue default and any other nonzero value keep meaning background,
  // so introducing the rung changes no existing producer's behavior.
  assert.equal(priorityMode(10), 'background')
  assert.equal(priorityMode(1), 'background')
})
