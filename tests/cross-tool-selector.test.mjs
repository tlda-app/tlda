/**
 * Cross tool selector model: the zone picker is a cross.
 *
 * Vertical axis: the grid's rows in the grid's order, eraser at the top, the
 * nine colors, browse at the bottom. Horizontal axis: two columns, pencil on
 * the left and highlighter on the right. The pick is the intersection; a color
 * row takes the column's tool in that color, and the eraser and browse rows
 * ignore the column. (Select and browse are one slot: tool id `select`, label
 * "browse".)
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CROSS_ROWS,
  CROSS_TOOL_ORDER,
  ZONE_ROWS,
  applyZoneCell,
  crossCell,
  crossOriginRowIdx,
  crossOriginTool,
  crossRowIdxForY,
  crossToolIdxForX,
  zoneCellAction,
  zoneCellLabel,
} from '../src/highlighterSlots'

const rowOf = (id) => CROSS_ROWS.findIndex((s) => s.id === id)
const cellArgs = (cell) => [cell.col, cell.row]

test('vertical axis: eraser at the top, the nine colors, browse at the bottom', () => {
  assert.equal(CROSS_ROWS.length, 11)
  assert.equal(CROSS_ROWS[0].id, 'eraser')
  assert.equal(CROSS_ROWS[CROSS_ROWS.length - 1].id, 'select')
  assert.equal(CROSS_ROWS[CROSS_ROWS.length - 1].label, 'browse')
  const colors = CROSS_ROWS.slice(1, -1)
  assert.equal(colors.length, 9)
  assert.ok(colors.every((s) => !s.svgIcon), 'the rows between are colors')
  assert.ok(!CROSS_ROWS.some((s) => s.id === 'draw'), 'pencil is a column, not a row')
  assert.ok(colors.some((s) => s.id === 'yellow'))
  assert.deepEqual(CROSS_ROWS.map((s) => s.id), ZONE_ROWS.map((s) => s.id), 'the same rows, in the same order, as the grid')
})

test('horizontal axis: two columns, pencil left of highlighter, no eraser or browse', () => {
  assert.deepEqual(CROSS_TOOL_ORDER, ['pencil', 'highlight'])
  assert.ok(!CROSS_TOOL_ORDER.includes('eraser') && !CROSS_TOOL_ORDER.includes('select'))
})

test('origin: the row is the current color, or the eraser or browse row; the column is pencil or highlighter', () => {
  assert.equal(crossOriginTool('draw'), 'pencil')
  assert.equal(crossOriginTool('highlight'), 'highlight')
  for (const tool of ['eraser', 'select', 'browse', 'hand', 'text-select']) {
    assert.equal(crossOriginTool(tool), 'highlight', `${tool} centers on highlighter`)
  }
  assert.equal(crossOriginRowIdx('highlight', 'yellow'), rowOf('yellow'))
  assert.equal(crossOriginRowIdx('draw', 'violet'), rowOf('violet'))
  assert.equal(crossOriginRowIdx('highlight', 'no-such-color'), rowOf('yellow'))
  assert.equal(crossOriginRowIdx('eraser', 'violet'), 0, 'erasing starts on the top row')
  assert.equal(crossOriginRowIdx('select', 'violet'), CROSS_ROWS.length - 1, 'browsing starts on the bottom row')
  assert.equal(crossOriginRowIdx('browse', 'violet'), CROSS_ROWS.length - 1)
})

test('row index tracks Y, clamped to the axis', () => {
  // top=100, step=20: rows span 100..320 (eleven rows)
  assert.equal(crossRowIdxForY(110, 100, 20), 0)
  assert.equal(crossRowIdxForY(150, 100, 20), 2)
  assert.equal(crossRowIdxForY(-500, 100, 20), 0)
  assert.equal(crossRowIdxForY(9999, 100, 20), CROSS_ROWS.length - 1)
})

test('column index is origin-centered on X, clamped to the two columns', () => {
  // origin highlighter (column 1) at x=500, pitch 30: one step left is pencil
  assert.equal(crossToolIdxForX(500, 500, 1, 30), 1)
  assert.equal(crossToolIdxForX(500 - 29, 500, 1, 30), 0)
  assert.equal(crossToolIdxForX(500 + 31, 500, 1, 30), 1, 'cannot go right of highlighter')
  assert.equal(crossToolIdxForX(-9999, 500, 1, 30), 0)
  assert.equal(crossToolIdxForX(9999, 500, 1, 30), 1)
  // origin pencil (column 0): one step right is highlighter
  assert.equal(crossToolIdxForX(500 + 31, 500, 0, 30), 1)
  assert.equal(crossToolIdxForX(500 - 31, 500, 0, 30), 0, 'cannot go left of pencil')
})

test('a color row takes the column tool in that color', () => {
  assert.deepEqual(zoneCellAction(...cellArgs(crossCell('pencil', rowOf('violet')))), { tool: 'draw', colorId: 'violet' })
  assert.deepEqual(zoneCellAction(...cellArgs(crossCell('highlight', rowOf('violet')))), { tool: 'highlight', colorId: 'violet' })
  assert.equal(zoneCellLabel(...cellArgs(crossCell('pencil', rowOf('yellow')))), 'question pen')
  assert.equal(zoneCellLabel(...cellArgs(crossCell('highlight', rowOf('yellow')))), 'question')
})

test('the eraser and browse rows ignore the column', () => {
  for (const tool of CROSS_TOOL_ORDER) {
    assert.deepEqual(zoneCellAction(...cellArgs(crossCell(tool, rowOf('eraser')))), { tool: 'eraser', colorId: null })
    assert.deepEqual(zoneCellAction(...cellArgs(crossCell(tool, rowOf('select')))), { tool: 'select', colorId: null })
  }
  assert.equal(zoneCellLabel(...cellArgs(crossCell('pencil', rowOf('eraser')))), 'eraser')
  assert.equal(zoneCellLabel(...cellArgs(crossCell('highlight', rowOf('select')))), 'browse')
})

test('applying the origin cell is a no-op for the current tool and color', () => {
  const run = (toolId, colorName) => {
    const calls = []
    applyZoneCell(
      ...cellArgs(crossCell(crossOriginTool(toolId), crossOriginRowIdx(toolId, colorName))),
      (colorId) => calls.push(['color', colorId]),
      (tool) => calls.push(['tool', tool]),
    )
    return calls
  }
  assert.deepEqual(run('highlight', 'yellow'), [['color', 'yellow'], ['tool', 'highlight']])
  assert.deepEqual(run('draw', 'violet'), [['color', 'violet'], ['tool', 'draw']])
  assert.deepEqual(run('eraser', 'violet'), [['tool', 'eraser']], 'erasing stays erasing and sets no color')
  assert.deepEqual(run('select', 'violet'), [['tool', 'select']], 'browsing stays browsing and sets no color')
})

test('a drag from the eraser row to a color row picks the highlighter in that color', () => {
  // origin: erasing, column highlighter, top row. Drag down to orange.
  const col = CROSS_TOOL_ORDER[crossToolIdxForX(500, 500, CROSS_TOOL_ORDER.indexOf(crossOriginTool('eraser')), 30)]
  assert.deepEqual(zoneCellAction(...cellArgs(crossCell(col, rowOf('orange')))), { tool: 'highlight', colorId: 'orange' })
})
