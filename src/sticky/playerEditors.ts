import type { Editor, TLUiOverrides } from 'tldraw'

// A saved player is display-only. hideUi still mounts tldraw's body-level
// shortcut listeners, and readonly allows camera actions. Do not register
// actions/tools for this nested editor; the outer canvas owns keyboard input.
export const STICKY_PLAYER_OVERRIDES: TLUiOverrides = {
  actions: () => ({}),
  tools: () => ({}),
}

// A whole submitted page or recording is embedded in one strict export pass;
// tldraw's 5 s default deadline fails it for a full homework page.
export const PDF_EXPORT_OPTIONS = { maxExportDelayMs: 60000 }

// A sticky's already-mounted, read-only player. Parent editor is part of the
// key: returned copies and nested players may carry the same recorded ids.
const players = new WeakMap<Editor, Map<string, { editor: Editor; ready: boolean }>>()

export function registerStickyPlayer(parent: Editor, shapeId: string, player: Editor, ready: boolean): () => void {
  let held = players.get(parent)
  if (!held) { held = new Map(); players.set(parent, held) }
  const entry = { editor: player, ready }
  held.set(shapeId, entry)
  return () => { if (held.get(shapeId) === entry) held.delete(shapeId) }
}

export function stickyPlayer(parent: Editor, shapeId: string): Editor {
  const player = players.get(parent)?.get(shapeId)
  if (!player?.ready || player.editor.isDisposed) throw new Error(`Marked recording ${shapeId} is still loading or not at its recorded position; no PDF was produced.`)
  return player.editor
}

/** The same backdrop under the complete ink plane in reading and SVG export. */
export function stickyPlayerBackground(player: Editor): string {
  return player.getCurrentTheme().colors[player.getColorMode()].background
}

export function requireReadyPlayers(editor: Editor): void {
  requireSvgShapes(editor)
  for (const shape of editor.getCurrentPageShapes()) {
    if ((shape.type as string) === 'av-sticky') requireReadyPlayers(stickyPlayer(editor, shape.id))
  }
}

export function requireSvgShapes(editor: Editor): void {
  const shapes = editor.getCurrentPageShapes()
  if (!shapes.length) throw new Error('The marked work has no loaded shapes; no PDF was produced.')
  const unsupported = [...new Set(shapes.filter(shape => !editor.getShapeUtil(shape).toSvg).map(shape => shape.type))]
  if (unsupported.length) throw new Error(`PDF export cannot yet render these marks: ${unsupported.join(', ')}. No PDF was produced.`)
}
