import assert from 'node:assert/strict'
import test from 'node:test'
import { createRequire } from 'node:module'
import * as esmState from '@codemirror/state'
import * as esmView from '@codemirror/view'

const require = createRequire(import.meta.url)
for (const [format, state, view] of [
  ['ESM', esmState, esmView],
  ['CommonJS', require('@codemirror/state'), require('@codemirror/view')],
]) {
  const { RangeSet } = state
  const { Decoration, WidgetType } = view
  class Fold extends WidgetType {}
  const fold = Decoration.set([Decoration.replace({ widget: new Fold(), inclusive: false }).range(0, 1)])
  const omitted = Decoration.set([Decoration.replace({ block: true, inclusive: false }).range(0, 4)])
  function points(sets, from, to) {
    const result = []
    RangeSet.spans(sets, from, to, {
      point(start, end, value, active, openStart) {
        result.push({ from: start, to: end, block: value.block, continues: openStart > active.length })
      },
      span() {},
    })
    return result
  }

  test(`${format}: a newly exposed block starts after the clipped inline fold`, () => {
    assert.deepEqual(points([fold, omitted], 1, 4), [
      { from: 1, to: 1, block: false, continues: true },
      { from: 1, to: 4, block: true, continues: false },
    ])
  })

  test(`${format}: starting inside the block preserves genuine continuation`, () => {
    assert.deepEqual(points([fold, omitted], 2, 4), [
      { from: 2, to: 4, block: true, continues: true },
    ])
  })

  test(`${format}: an iteration starting before both widgets opens each one`, () => {
    assert.deepEqual(points([fold, omitted], 0, 4), [
      { from: 0, to: 1, block: false, continues: false },
      { from: 1, to: 4, block: true, continues: false },
    ])
  })
}
