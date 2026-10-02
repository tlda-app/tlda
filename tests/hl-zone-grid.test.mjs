import assert from 'node:assert/strict'
import test from 'node:test'
import {
  HL_SLOTS,
  ZONE_ROWS,
  zoneOriginRow,
  zoneOriginCol,
  zoneOtherCol,
  zoneRowForY,
  zoneColForX,
  zoneCellAction,
  zoneCellLabel,
  applyZoneCell,
  zoneTopForMode,
} from '../src/highlighterSlots.ts'

const rowOf = (id) => ZONE_ROWS.findIndex((s) => s.id === id)

test('ZONE_ROWS is HL_SLOTS minus draw, order preserved', () => {
  assert.equal(ZONE_ROWS.length, HL_SLOTS.length - 1)
  assert.ok(!ZONE_ROWS.some((s) => s.id === 'draw'))
  assert.equal(ZONE_ROWS[0].id, 'eraser')
  assert.equal(ZONE_ROWS[ZONE_ROWS.length - 1].id, 'select')
  assert.deepEqual(
    ZONE_ROWS.map((s) => s.id),
    HL_SLOTS.filter((s) => s.id !== 'draw').map((s) => s.id)
  )
})

test('zoneOriginRow maps editor state to rows', () => {
  assert.equal(zoneOriginRow('eraser', 'yellow'), rowOf('eraser'))
  assert.equal(zoneOriginRow('select', 'yellow'), rowOf('select'))
  assert.equal(zoneOriginRow('browse', 'yellow'), rowOf('select'))
  assert.equal(zoneOriginRow('highlight', 'violet'), rowOf('violet'))
  // draw has no row of its own — it lands on its color row
  assert.equal(zoneOriginRow('draw', 'violet'), rowOf('violet'))
  // unknown tool still resolves the color
  assert.equal(zoneOriginRow('hand', 'orange'), rowOf('orange'))
  // unknown color falls back to yellow, as the 1D slider did
  assert.equal(zoneOriginRow('highlight', 'nope'), rowOf('yellow'))
})

test('zoneOriginCol: draw is pencil, everything else is highlight', () => {
  assert.equal(zoneOriginCol('draw'), 'pencil')
  for (const tool of ['highlight', 'eraser', 'select', 'browse', 'hand']) {
    assert.equal(zoneOriginCol(tool), 'highlight')
  }
  assert.equal(zoneOtherCol('highlight'), 'pencil')
  assert.equal(zoneOtherCol('pencil'), 'highlight')
})

test('zoneRowForY anchors the origin row on the drag start', () => {
  const step = 20
  const originRow = 4
  const startY = 500
  const top = startY - originRow * step - 7 // sliderTop mirror: DOT_SIZE/2 = 7
  assert.equal(zoneRowForY(startY, top, step), originRow)
  assert.equal(zoneRowForY(startY + 21, top, step), originRow + 1)
  assert.equal(zoneRowForY(startY - 21, top, step), originRow - 1)
  assert.equal(zoneRowForY(-1000, top, step), 0)
  assert.equal(zoneRowForY(100000, top, step), ZONE_ROWS.length - 1)
})

test('zoneColForX: left of midpoint switches tool, otherwise stays', () => {
  const originX = 500
  const colStep = 30
  // origin highlight
  assert.equal(zoneColForX(500, originX, 'highlight', colStep), 'highlight')
  assert.equal(zoneColForX(486, originX, 'highlight', colStep), 'highlight')
  assert.equal(zoneColForX(484, originX, 'highlight', colStep), 'pencil')
  assert.equal(zoneColForX(100, originX, 'highlight', colStep), 'pencil')
  assert.equal(zoneColForX(900, originX, 'highlight', colStep), 'highlight')
  // origin pencil is symmetric
  assert.equal(zoneColForX(500, originX, 'pencil', colStep), 'pencil')
  assert.equal(zoneColForX(484, originX, 'pencil', colStep), 'highlight')
})

test('zoneCellAction: eraser/browse ignore the column, colors follow it', () => {
  const violet = rowOf('violet')
  assert.deepEqual(zoneCellAction('highlight', violet), { tool: 'highlight', colorId: 'violet' })
  assert.deepEqual(zoneCellAction('pencil', violet), { tool: 'draw', colorId: 'violet' })
  for (const col of ['highlight', 'pencil']) {
    assert.deepEqual(zoneCellAction(col, rowOf('eraser')), { tool: 'eraser', colorId: null })
    assert.deepEqual(zoneCellAction(col, rowOf('select')), { tool: 'select', colorId: null })
  }
  assert.deepEqual(zoneCellAction('highlight', 999), { tool: 'highlight', colorId: 'yellow' })
})

test("zoneCellLabel: pencil colors read '<label> pen'", () => {
  const violet = rowOf('violet')
  assert.equal(zoneCellLabel('highlight', violet), 'personal')
  assert.equal(zoneCellLabel('pencil', violet), 'personal pen')
  assert.equal(zoneCellLabel('pencil', rowOf('eraser')), 'eraser')
  assert.equal(zoneCellLabel('pencil', rowOf('select')), 'browse')
})

test("Skip's scenario: purple highlighter, move left, purple pencil", () => {
  const originRow = zoneOriginRow('highlight', 'violet')
  const originCol = zoneOriginCol('highlight')
  assert.equal(originCol, 'highlight')
  const col = zoneColForX(480, 500, originCol, 30)
  assert.equal(col, 'pencil')
  assert.deepEqual(zoneCellAction(col, originRow), { tool: 'draw', colorId: 'violet' })
})

test('applyZoneCell: colors set color then tool, eraser/browse only switch tool', () => {
  const calls = []
  const setColor = (id) => calls.push(['color', id])
  const setTool = (t) => calls.push(['tool', t])
  applyZoneCell('pencil', rowOf('violet'), setColor, setTool)
  assert.deepEqual(calls, [['color', 'violet'], ['tool', 'draw']])
  calls.length = 0
  applyZoneCell('highlight', rowOf('violet'), setColor, setTool)
  assert.deepEqual(calls, [['color', 'violet'], ['tool', 'highlight']])
  calls.length = 0
  applyZoneCell('pencil', rowOf('eraser'), setColor, setTool)
  assert.deepEqual(calls, [['tool', 'eraser']])
  calls.length = 0
  applyZoneCell('highlight', rowOf('select'), setColor, setTool)
  assert.deepEqual(calls, [['tool', 'select']])
})

test('zoneTopForMode: full height in button mode, below TOC in hover mode', () => {
  assert.equal(zoneTopForMode(true, 0), 0)
  assert.equal(zoneTopForMode(true, 600), 0)
  assert.equal(zoneTopForMode(false, 600), 600)
  assert.equal(zoneTopForMode(false, 0), '10%')
})

test('reverse: purple pencil, move left, purple highlighter', () => {
  const originRow = zoneOriginRow('draw', 'violet')
  const originCol = zoneOriginCol('draw')
  assert.equal(originCol, 'pencil')
  const col = zoneColForX(480, 500, originCol, 30)
  assert.equal(col, 'highlight')
  assert.deepEqual(zoneCellAction(col, originRow), { tool: 'highlight', colorId: 'violet' })
})
