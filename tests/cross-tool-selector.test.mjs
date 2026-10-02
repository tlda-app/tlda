/**
 * Cross tool selector model: the zone picker is a cross, not a grid.
 *
 * Color axis (vertical): the 9 colors only — eraser/browse are tools, not
 * colors, so they no longer ride the color axis. Tool axis (horizontal):
 * eraser, highlighter, pencil, browse, with the current tool centered at
 * the cursor. Only pen and highlighter carry color; eraser/browse ignore it.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CROSS_COLORS,
  CROSS_TOOL_ORDER,
  applyZoneCell,
  crossColorCell,
  crossColorIdxForY,
  crossDominantAxis,
  crossOriginColorIdx,
  crossOriginTool,
  crossToolCell,
  crossToolIdxForX,
  zoneCellAction,
  zoneCellLabel,
} from '../src/highlighterSlots'

test('color axis carries colors only, no tool rows', () => {
  assert.equal(CROSS_COLORS.length, 9)
  assert.ok(CROSS_COLORS.every((s) => !s.svgIcon))
  const ids = CROSS_COLORS.map((s) => s.id)
  assert.ok(!ids.includes('eraser') && !ids.includes('select') && !ids.includes('draw'))
  assert.ok(ids.includes('yellow'))
})

test('tool axis order keeps the pen/highlighter pair adjacent in the middle', () => {
  assert.deepEqual(CROSS_TOOL_ORDER, ['eraser', 'highlight', 'pencil', 'select'])
})

test('origin mapping centers the cross on current tool x color', () => {
  assert.equal(crossOriginTool('draw'), 'pencil')
  assert.equal(crossOriginTool('highlight'), 'highlight')
  assert.equal(crossOriginTool('eraser'), 'eraser')
  assert.equal(crossOriginTool('select'), 'select')
  assert.equal(crossOriginTool('browse'), 'select')
  const yellow = CROSS_COLORS.findIndex((s) => s.id === 'yellow')
  assert.equal(crossOriginColorIdx('yellow'), yellow)
  assert.equal(crossOriginColorIdx('no-such-color'), yellow)
})

test('color index tracks Y, clamped to the axis', () => {
  // top=100, step=20: rows span 100..280
  assert.equal(crossColorIdxForY(110, 100, 20), 0)
  assert.equal(crossColorIdxForY(150, 100, 20), 2)
  assert.equal(crossColorIdxForY(-500, 100, 20), 0)
  assert.equal(crossColorIdxForY(9999, 100, 20), CROSS_COLORS.length - 1)
})

test('tool index is origin-centered on X, clamped to the axis', () => {
  // origin highlight (index 1) at x=500, pitch 30
  assert.equal(crossToolIdxForX(500, 500, 1, 30), 1)
  assert.equal(crossToolIdxForX(500 - 29, 500, 1, 30), 0) // one step left
  assert.equal(crossToolIdxForX(500 + 31, 500, 1, 30), 2) // one step right
  assert.equal(crossToolIdxForX(-9999, 500, 1, 30), 0)
  assert.equal(crossToolIdxForX(9999, 500, 1, 30), 3)
})

test('drag axis follows dominant displacement, ties go vertical (color)', () => {
  assert.equal(crossDominantAxis(40, 10), 'tool')
  assert.equal(crossDominantAxis(10, 40), 'color')
  assert.equal(crossDominantAxis(20, 20), 'color')
  assert.equal(crossDominantAxis(0, 0), 'color')
})

test('color-axis cells keep pen-ness, defaulting to highlighter', () => {
  // From pencil: pencil in orange
  assert.deepEqual(zoneCellAction(...cellArgs(crossColorCell('orange', true))), {
    tool: 'draw', colorId: 'orange',
  })
  // From highlighter: highlighter in orange
  assert.deepEqual(zoneCellAction(...cellArgs(crossColorCell('orange', false))), {
    tool: 'highlight', colorId: 'orange',
  })
  assert.equal(zoneCellLabel(...cellArgs(crossColorCell('yellow', true))), 'question pen')
  assert.equal(zoneCellLabel(...cellArgs(crossColorCell('yellow', false))), 'question')
})

test('tool-axis cells: pen/highlighter take the color, eraser/browse ignore it', () => {
  assert.deepEqual(zoneCellAction(...cellArgs(crossToolCell('pencil', 'violet'))), {
    tool: 'draw', colorId: 'violet',
  })
  assert.deepEqual(zoneCellAction(...cellArgs(crossToolCell('highlight', 'violet'))), {
    tool: 'highlight', colorId: 'violet',
  })
  assert.deepEqual(zoneCellAction(...cellArgs(crossToolCell('eraser', 'violet'))), {
    tool: 'eraser', colorId: null,
  })
  assert.deepEqual(zoneCellAction(...cellArgs(crossToolCell('select', 'violet'))), {
    tool: 'select', colorId: null,
  })
  assert.equal(zoneCellLabel(...cellArgs(crossToolCell('eraser', 'violet'))), 'eraser')
})

test('applying the origin cell is a no-op for current tool x color', () => {
  const calls = []
  applyZoneCell(
    ...cellArgs(crossToolCell('highlight', 'yellow')),
    (colorId) => calls.push(['color', colorId]),
    (tool) => calls.push(['tool', tool]),
  )
  assert.deepEqual(calls, [['color', 'yellow'], ['tool', 'highlight']])
})

function cellArgs(cell) {
  return [cell.col, cell.row]
}
