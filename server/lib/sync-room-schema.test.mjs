import assert from 'node:assert/strict'
import test from 'node:test'

import { syncSchema } from './sync-rooms.mjs'

function figureRecord(extraProps) {
  return {
    id: 'shape:fig-test',
    typeName: 'shape',
    type: 'svg-figure',
    x: 0,
    y: 0,
    rotation: 0,
    isLocked: true,
    opacity: 1,
    parentId: 'page:page',
    index: 'a1',
    meta: {},
    props: {
      w: 672,
      h: 400,
      svgUrl: 'u',
      parentShapeId: 'shape:page',
      offsetY: 0,
      ...extraProps,
    },
  }
}

// 2026-10-06: old clients hold absent figure optionals as present-undefined;
// the JSON diff codec turns ['put', undefined] into ["put", null] on the wire,
// and T.optional(T.string) rejects null — INVALID_RECORD, socket 4099, session
// killed, and the client re-pushes the same record on reconnect (kill loop).
// Seven rejections measured (4x paneId, 3x group). The schema must accept what
// the wire produces, so old tabs heal without a refresh they cannot afford.
test('svg-figure schema accepts null figure optionals from the JSON wire', () => {
  for (const props of [{ paneId: null }, { group: null }, { caption: null }, { figureIdx: null }]) {
    assert.doesNotThrow(
      () => syncSchema.types.shape.validate(figureRecord(props)),
      `must accept ${JSON.stringify(props)}`,
    )
  }
})

test('svg-figure schema still accepts absent and valued optionals', () => {
  assert.doesNotThrow(() => syncSchema.types.shape.validate(figureRecord({})))
  assert.doesNotThrow(() => syncSchema.types.shape.validate(
    figureRecord({ paneId: 'pane-1', group: 'g', caption: 'c', figureIdx: 3 }),
  ))
})
