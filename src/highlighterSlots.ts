export const TLDRAW_ICON_BASE = 'https://cdn.tldraw.com/4.3.1/icons/icon/0_merged.svg'

/** Diameter of a small tldraw highlighter dab in page pixels:
 * theme.fontSize × FONT_SIZES.s × the HighlightShapeUtil width multiplier. */
export const SMALL_HIGHLIGHT_WIDTH = 16 * 1.125 * 1.12

const _browseStarburst = (() => {
  const cx = 12.5, cy = 5.5, rOuter = 5, rInner = 1.8, spikes = 8
  const pts = []
  for (let i = 0; i < spikes * 2; i++) {
    const angle = (i * Math.PI) / spikes - Math.PI / 2
    const r = i % 2 === 0 ? rOuter : rInner
    pts.push(`${+(cx + Math.cos(angle) * r).toFixed(1)},${+(cy + Math.sin(angle) * r).toFixed(1)}`)
  }
  return pts.join(' ')
})()

export const BROWSE_ICON_URL = `data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 18 18"><path d="M2 4.5l1 11 2.8-3.5 4.2 1.8L2 4.5z" fill="currentColor"/><polygon points="${_browseStarburst}" fill="currentColor"/></svg>`
)}`

export type HlSlot = { id: string; color: string; label: string; svgIcon?: string }

export function hlMaskUrl(slot: HlSlot): string {
  if (slot.svgIcon) return slot.svgIcon
  return `${TLDRAW_ICON_BASE}#tool-highlight`
}

export const HL_SLOTS: HlSlot[] = [
  { id: 'eraser', color: '#888', label: 'eraser', svgIcon: `${TLDRAW_ICON_BASE}#tool-eraser` },
  { id: 'black', color: '#1d1d1d', label: 'cut' },
  { id: 'light-red', color: '#dc2626', label: 'wrong' },
  { id: 'orange', color: '#ff8c40', label: 'expand' },
  { id: 'yellow', color: '#ffc940', label: 'question' },
  { id: 'grey', color: '#9fa1a4', label: 'compress' },
  { id: 'light-violet', color: '#e0d4f5', label: 'outline' },
  { id: 'light-blue', color: '#4ea2e2', label: 'notation' },
  { id: 'light-green', color: '#65c365', label: 'approve' },
  { id: 'violet', color: '#c77cff', label: 'personal' },
  { id: 'draw', color: '#666', label: 'pen', svgIcon: `${TLDRAW_ICON_BASE}#tool-pencil` },
  { id: 'select', color: '#888', label: 'browse', svgIcon: BROWSE_ICON_URL },
]

/** The popup is anchored at the button: highlighter below, matching pen above.
 * The popup itself never owns input; only a press on the button can start it. */
export function pickButtonHighlightSlot(
  x: number, y: number, button: { left: number; bottom: number; top: number }, indices: number[], current: number,
) {
  const slotPos = Math.round((button.left - x - 17.5) / 29)
  const pos = Math.max(0, Math.min(indices.length - 1, slotPos))
  return { index: x >= button.left ? current : (indices[indices.length - 1 - pos] ?? current), pen: y < button.bottom - 32 }
}

// ======================
// Cross zone picker (ghost zone slider only — the button slider still uses
// HL_SLOTS as a 1D list, untouched).
//
// A cross under the cursor. The vertical axis is the grid's rows, in the
// grid's order: eraser at the top, the nine colors, browse at the bottom. The
// horizontal axis is two columns, pencil on the left and highlighter on the
// right. The pick is the intersection: a color row takes the column's tool in
// that color; the eraser and browse rows ignore the column.
// ======================

export type ZoneToolCol = 'highlight' | 'pencil'

/** Row universe for cell actions: every HL_SLOT except draw. It is also the
 *  cross's vertical axis, so a pick on the axis is already a (col, row) cell in
 *  this universe, and activation and HUD labels keep the one shared
 *  implementation. */
export const ZONE_ROWS: HlSlot[] = HL_SLOTS.filter(s => s.id !== 'draw')

export const ZONE_PENCIL_MASK_URL = `${TLDRAW_ICON_BASE}#tool-pencil`
export const ZONE_HIGHLIGHT_MASK_URL = `${TLDRAW_ICON_BASE}#tool-highlight`

/** The horizontal axis: pen and highlighter only. */
export type CrossTool = 'pencil' | 'highlight'

/** Horizontal-axis order, left to right: pencil, then highlighter. */
export const CROSS_TOOL_ORDER: CrossTool[] = ['pencil', 'highlight']

/** The vertical axis, top to bottom: eraser, the nine colors, browse. The same
 *  rows, in the same order, as `ZONE_ROWS`, so a row index on the axis is a row
 *  index for `zoneCellAction`. */
export const CROSS_ROWS: HlSlot[] = ZONE_ROWS

function zoneRowForColorId(colorId: string): number {
  const idx = ZONE_ROWS.findIndex(s => s.id === colorId)
  return idx >= 0 ? idx : ZONE_ROWS.findIndex(s => s.id === 'yellow')
}

/** Origin row for the editor's current tool and color: the eraser row while
 *  erasing, the browse row while browsing, else the current color's row (the
 *  yellow row for a color the axis does not know). */
export function crossOriginRowIdx(toolId: string, colorName: string): number {
  if (toolId === 'eraser') return ZONE_ROWS.findIndex(s => s.id === 'eraser')
  if (toolId === 'select' || toolId === 'browse') return ZONE_ROWS.findIndex(s => s.id === 'select')
  return zoneRowForColorId(colorName)
}

/** Origin column for the editor's current tool. Pencil is the left column;
 *  every other tool, including the eraser, browse, hand and the rest, centers
 *  on highlighter. */
export function crossOriginTool(toolId: string): CrossTool {
  return toolId === 'draw' ? 'pencil' : 'highlight'
}

/** Row index on the vertical axis for a drag point. `top` is the axis top with
 *  the origin row centered on the drag start. */
export function crossRowIdxForY(clientY: number, top: number, step: number): number {
  const relY = clientY - top
  return Math.max(0, Math.min(CROSS_ROWS.length - 1, Math.floor(relY / step)))
}

/** Column index on the horizontal axis for a drag point. The origin column is
 *  centered on the drag start; each pitch step moves one column. */
export function crossToolIdxForX(
  clientX: number, originX: number, originIdx: number, colStep: number
): number {
  const idx = originIdx + Math.round((clientX - originX) / colStep)
  return Math.max(0, Math.min(CROSS_TOOL_ORDER.length - 1, idx))
}

/** The cell at an intersection: this column's tool on this row. The eraser and
 *  browse rows ignore the column (see `zoneCellAction`). */
export function crossCell(tool: CrossTool, row: number): { col: ZoneToolCol; row: number } {
  return { col: tool === 'pencil' ? 'pencil' : 'highlight', row }
}

export type ZoneCellAction =
  | { tool: 'eraser' | 'select'; colorId: null }
  | { tool: 'highlight' | 'draw'; colorId: string }

/** What activating a grid cell does. Eraser/browse rows ignore the column. */
export function zoneCellAction(col: ZoneToolCol, row: number): ZoneCellAction {
  const slot = ZONE_ROWS[row]
  if (!slot) return { tool: 'highlight', colorId: 'yellow' }
  if (slot.id === 'eraser') return { tool: 'eraser', colorId: null }
  if (slot.id === 'select') return { tool: 'select', colorId: null }
  return { tool: col === 'pencil' ? 'draw' : 'highlight', colorId: slot.id }
}

/** HUD label for a cell. Pencil-column colors read "<label> pen". */
export function zoneCellLabel(col: ZoneToolCol, row: number): string {
  const slot = ZONE_ROWS[row]
  if (!slot) return ''
  if (slot.id === 'eraser' || slot.id === 'select' || col === 'highlight') return slot.label
  return `${slot.label} pen`
}

/** Top edge of the ghost zone. In button mode the hover trigger strip is
 *  inert, so the zone runs its full height; in hover mode it starts below
 *  the TOC panel (or 10% until measured). The TOC button and the open panel
 *  both sit at --tlda-z-top-control (11000), above the zone (999), so they
 *  stay clickable wherever the zone extends. */
export function zoneTopForMode(buttonMode: boolean, tocBottom: number): number | string {
  if (buttonMode) return 0
  return tocBottom || '10%'
}

/** Apply a cell activation to an editor. Colors set the next-shape color then
 *  switch tool; eraser/browse switch tool without touching the color. */
export function applyZoneCell(
  col: ZoneToolCol,
  row: number,
  setColor: (colorId: string) => void,
  setTool: (tool: string) => void,
): void {
  const action = zoneCellAction(col, row)
  if (action.colorId) setColor(action.colorId)
  setTool(action.tool)
}
