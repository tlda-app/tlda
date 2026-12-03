export type SourceCursorAnchorKind = 'synctex' | 'html-page'

export type TrackedSourceCursorAnchor = {
  shapeId?: string
  file: string
  line: number | null
  source?: SourceCursorAnchorKind
  anchored: boolean
}

export type ResolvedSourceCursorAnchor = {
  shapeId?: string
  file: string
  line: number | null
  source: SourceCursorAnchorKind
  anchored: boolean
}

export type ScrollFollowAnchor = {
  file: string
  line: number | null
  source?: SourceCursorAnchorKind
  anchored: boolean
}

// Whether the CodeMirror editor scrolls to follow a canvas-tracked anchor.
//
// Pipeline-neutral on purpose: the canvas tracker resolves `synctex` anchors
// for TeX documents and `html-page` anchors for qmd/markdown ones, and the
// editor follows either. The canvas laser stays synctex-only (it needs
// `/source-cursor` PDF spans); scrolling does not, it only needs a line.
export function shouldScrollEditorForAnchor(
  anchor: ScrollFollowAnchor | null | undefined,
) {
  return !!anchor && anchor.anchored === true && anchor.line != null
}

// Whole source lines for an editor wheel delta. Shared by both pipelines so
// the TeX wheel feel is the definition, not a parallel derivation.
export function editorWheelLineDelta(deltaY: number, pxPerLine = 18): number {
  const delta = Number(deltaY)
  if (!Number.isFinite(delta) || delta === 0) return 0
  const stepped = Math.trunc(delta / pxPerLine)
  return stepped || (delta > 0 ? 1 : -1)
}

function normalizeScrollFile(file: string): string {
  return String(file || '').replace(/^\.\//, '') || 'main.tex'
}

// The canvas shape showing a source file: the wheel target for html
// documents, mirroring how the synctex path centers on a lookup entry.
export function htmlShapeForSourceFile<T extends { id?: unknown; type?: unknown; props?: { source?: unknown } }>(
  shapes: readonly T[] | null | undefined,
  file: string,
  preferredShapeId?: string,
): T | null {
  const wanted = normalizeScrollFile(file)
  if (!wanted) return null
  const candidates = [...(shapes || [])]
  if (preferredShapeId) candidates.sort((a, b) => Number(b.id === preferredShapeId) - Number(a.id === preferredShapeId))
  for (const shape of candidates) {
    if (shape?.type !== 'html-page') continue
    const source = shape?.props?.source
    if (typeof source !== 'string' || !source) continue
    if (normalizeScrollFile(source) === wanted) return shape
  }
  return null
}

export function shouldReuseTrackedSourceAnchor(
  prev: TrackedSourceCursorAnchor,
  next: ResolvedSourceCursorAnchor,
  lineThreshold: number,
) {
  if (prev.source !== next.source) return false
  if (prev.shapeId !== next.shapeId) return false
  if (prev.file === next.file && prev.line === next.line && prev.anchored === next.anchored) return true
  return !!(
    next.anchored &&
    prev.anchored &&
    prev.file === next.file &&
    prev.line != null &&
    next.line != null &&
    Math.abs(prev.line - next.line) < lineThreshold
  )
}

export const SOURCE_CAMERA_SETTLE_MS = 120

export type ReaderPositionParts<TFragments = string> = {
  camera: string
  fragments: TFragments
}

// Coalesces 60fps camera pan store mutations before running iframe DOM
// queries (deckFragmentsKey + htmlSourceAnchorForViewport), and skips
// non-camera store updates (pointer moves, shape edits) once initial reader
// position is established.
export function createSourceCameraTrackScheduler<TFragments = string>({
  getCameraKey,
  isAppCameraMove,
  getSeenParts,
  noteAppCameraMove,
  runTrack,
  settleMs = SOURCE_CAMERA_SETTLE_MS,
  setTimer = (fn: () => void, ms: number) => setTimeout(fn, ms),
  clearTimer = (id: any) => clearTimeout(id),
}: {
  getCameraKey: () => string
  isAppCameraMove: () => boolean
  getSeenParts: () => ReaderPositionParts<TFragments> | null
  noteAppCameraMove: (cameraKey: string, fragmentsKey: TFragments) => void
  runTrack: () => void
  settleMs?: number
  setTimer?: (fn: () => void, ms: number) => any
  clearTimer?: (id: any) => void
}) {
  let settleTimer: any = null

  const cancelSettle = () => {
    if (settleTimer !== null) {
      clearTimer(settleTimer)
      settleTimer = null
    }
  }

  return {
    onStoreChange() {
      const seen = getSeenParts()
      if (!seen) {
        cancelSettle()
        runTrack()
        return
      }
      const nextCameraKey = getCameraKey()
      if (nextCameraKey === seen.camera) return
      if (isAppCameraMove()) {
        cancelSettle()
        noteAppCameraMove(nextCameraKey, seen.fragments)
        return
      }
      cancelSettle()
      settleTimer = setTimer(() => {
        settleTimer = null
        runTrack()
      }, settleMs)
    },
    onFrameChange() {
      if (settleTimer !== null) return
      runTrack()
    },
    dispose() {
      cancelSettle()
    },
  }
}

// Decide whether a window pointermove event should probe main-canvas html-page
// iframes for source-block highlighting. Skipping active drags, pan mode, wheel
// scroll, and HUD hover avoids forced iframe getBoundingClientRect() +
// elementFromPoint() layouts on every pan frame.
export function classifyCanvasPointerForSourceTrack(
  event: { buttons?: number; target?: EventTarget | null },
  container: { contains?: (node: any) => boolean } | null | undefined,
  doc: { body?: { classList?: { contains: (cls: string) => boolean } } | null; documentElement?: { classList?: { contains: (cls: string) => boolean } } | null } | null | undefined =
    typeof document === 'undefined' ? null : document,
): 'ignore' | 'clear' | 'track' {
  const target = event.target as (Element & { closest?: (sel: string) => Element | null }) | null | undefined
  if (container?.contains && target && container.contains(target)) return 'ignore'
  if (event.buttons && event.buttons !== 0) return 'ignore'
  if (doc?.body?.classList?.contains('tlda-pan-mode') || doc?.documentElement?.classList?.contains('is-scrolling')) {
    return 'ignore'
  }
  if (typeof target?.closest === 'function' && target.closest('.fleet-hud-wrap, .fleet-hud-chrome-strip, .tlui-layout')) {
    return 'clear'
  }
  return 'track'
}
