export const TLDRAW_ICON_BASE = 'https://cdn.tldraw.com/4.3.1/icons/icon/0_merged.svg'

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

// ======================
// Cross zone picker (ghost zone slider only — the button slider still uses
// HL_SLOTS as a 1D list, untouched).
//
// A cross, not a grid: a vertical color axis crossed by a horizontal tool
// axis, ghosted under the cursor with the current tool x color at the
// intersection. Only pen and highlighter have color — eraser and browse are
// tools on the tool axis and no longer ride the color axis. The tool axis
// intersects the color axis wherever the cursor is (the current color).
// ======================

export type ZoneToolCol = 'highlight' | 'pencil'

/** Row universe for cell actions: every HL_SLOT except draw. Color-axis and
 *  tool-axis picks both resolve into (col, row) cells in this universe, so
 *  activation and HUD labels keep the one shared implementation. */
export const ZONE_ROWS: HlSlot[] = HL_SLOTS.filter(s => s.id !== 'draw')

export const ZONE_PENCIL_MASK_URL = `${TLDRAW_ICON_BASE}#tool-pencil`
export const ZONE_HIGHLIGHT_MASK_URL = `${TLDRAW_ICON_BASE}#tool-highlight`

export type CrossTool = 'highlight' | 'pencil' | 'eraser' | 'select'

/** Tool-axis order. The pen/highlighter pair sits adjacent in the middle;
 *  eraser and browse are the far ends. The current tool is centered at the
 *  cursor with the rest laid out relative to it. */
export const CROSS_TOOL_ORDER: CrossTool[] = ['eraser', 'highlight', 'pencil', 'select']

/** Color-axis members: colors only — no tool rows. */
export const CROSS_COLORS: HlSlot[] = ZONE_ROWS.filter(s => !s.svgIcon)

/** Origin color for editor state: index into CROSS_COLORS. Falls back to the
 *  yellow cell, as before. */
export function crossOriginColorIdx(colorName: string): number {
  const idx = CROSS_COLORS.findIndex(s => s.id === colorName)
  return idx >= 0 ? idx : CROSS_COLORS.findIndex(s => s.id === 'yellow')
}

/** Origin tool for editor state. Tools outside the axis (hand, text-select,
 *  math-note, …) center on highlighter, as the grid did. */
export function crossOriginTool(toolId: string): CrossTool {
  if (toolId === 'draw') return 'pencil'
  if (toolId === 'highlight') return 'highlight'
  if (toolId === 'eraser') return 'eraser'
  if (toolId === 'select' || toolId === 'browse') return 'select'
  return 'highlight'
}

/** Color-axis index for a drag point. `top` is the axis top with the origin
 *  color centered on the drag start. */
export function crossColorIdxForY(clientY: number, top: number, step: number): number {
  const relY = clientY - top
  return Math.max(0, Math.min(CROSS_COLORS.length - 1, Math.floor(relY / step)))
}

/** Tool-axis index for a drag point. The origin tool is centered on the drag
 *  start; each pitch step moves one tool. */
export function crossToolIdxForX(
  clientX: number, originX: number, originIdx: number, colStep: number
): number {
  const idx = originIdx + Math.round((clientX - originX) / colStep)
  return Math.max(0, Math.min(CROSS_TOOL_ORDER.length - 1, idx))
}

/** A cross has no off-axis cells, so a drag commits to one axis: the
 *  dominant displacement from the pen-down point. Ties go vertical (color),
 *  preserving the old slider's feel for straight-down drags. */
export function crossDominantAxis(dx: number, dy: number): 'color' | 'tool' {
  return Math.abs(dx) > Math.abs(dy) ? 'tool' : 'color'
}

function zoneRowForColorId(colorId: string): number {
  const idx = ZONE_ROWS.findIndex(s => s.id === colorId)
  return idx >= 0 ? idx : ZONE_ROWS.findIndex(s => s.id === 'yellow')
}

/** Cell for a color-axis pick. Colors keep pen-ness: pencil stays pencil,
 *  everything else (including eraser/browse) becomes highlighter. */
export function crossColorCell(
  colorId: string, currentIsDraw: boolean
): { col: ZoneToolCol; row: number } {
  return {
    col: currentIsDraw ? 'pencil' : 'highlight',
    row: zoneRowForColorId(colorId),
  }
}

/** Cell for a tool-axis pick. Pen/highlighter take the current color;
 *  eraser/browse ignore it (their rows ignore the column). */
export function crossToolCell(
  tool: CrossTool, colorId: string
): { col: ZoneToolCol; row: number } {
  if (tool === 'eraser') return { col: 'highlight', row: ZONE_ROWS.findIndex(s => s.id === 'eraser') }
  if (tool === 'select') return { col: 'highlight', row: ZONE_ROWS.findIndex(s => s.id === 'select') }
  return {
    col: tool === 'pencil' ? 'pencil' : 'highlight',
    row: zoneRowForColorId(colorId),
  }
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
