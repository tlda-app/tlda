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
// 2D zone grid (ghost zone slider only — the button slider still uses HL_SLOTS
// as a 1D list, untouched).
//
// Columns are tools, rows are colors. Eraser and browse are rows present in
// BOTH columns ("colors" on both pencil and highlighter). The origin column
// is always rendered at the cursor with the other tool one step left, so
// moving left always switches tool while keeping the color.
// ======================

export type ZoneToolCol = 'highlight' | 'pencil'

/** Row model: every HL_SLOT except draw (draw is a column now, not a row). */
export const ZONE_ROWS: HlSlot[] = HL_SLOTS.filter(s => s.id !== 'draw')

export const ZONE_PENCIL_MASK_URL = `${TLDRAW_ICON_BASE}#tool-pencil`

/** Origin row for editor state. Falls back to the yellow row, as before. */
export function zoneOriginRow(toolId: string, colorName: string): number {
  if (toolId === 'eraser') return ZONE_ROWS.findIndex(s => s.id === 'eraser')
  if (toolId === 'browse' || toolId === 'select') return ZONE_ROWS.findIndex(s => s.id === 'select')
  const idx = ZONE_ROWS.findIndex(s => s.id === colorName)
  return idx >= 0 ? idx : ZONE_ROWS.findIndex(s => s.id === 'yellow')
}

/** Origin column for editor state: draw is the pencil column, everything else
 *  (including eraser/browse, which exist in both columns) is highlight. */
export function zoneOriginCol(toolId: string): ZoneToolCol {
  return toolId === 'draw' ? 'pencil' : 'highlight'
}

export function zoneOtherCol(col: ZoneToolCol): ZoneToolCol {
  return col === 'highlight' ? 'pencil' : 'highlight'
}

/** Row for a drag point. `top` is the grid top with the origin row centered on
 *  the drag start (same anchoring the 1D slider used). */
export function zoneRowForY(clientY: number, top: number, step: number): number {
  const relY = clientY - top
  return Math.max(0, Math.min(ZONE_ROWS.length - 1, Math.floor(relY / step)))
}

/** Column for a drag point. The origin column is centered on the drag start;
 *  past the midpoint between columns (to the left) is the other tool. */
export function zoneColForX(
  clientX: number, originX: number, originCol: ZoneToolCol, colStep: number
): ZoneToolCol {
  return clientX < originX - colStep / 2 ? zoneOtherCol(originCol) : originCol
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
