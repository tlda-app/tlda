/**
 * FleetSourceEditorShape — the editor inside the HUD fleet source-editor shape.
 * Its shape util is FleetSourceEditorShapeUtil, which loads this module (and
 * CodeMirror with it) the first time a source editor renders.
 *
 * Edits bind to the server-side source room. The room is the browser
 * participant and pushes checkpoints through the normal project authority path.
 */
import { firstDeclaredRootPath } from '../projectRoots'
import {
  stopEventPropagation,
  useEditor,
  type TLViewportId,
} from 'tldraw'
import { normalizeSourceManifest, referencedRootsFromPaths } from '../../shared/source-manifest.mjs'
import { resolveBrowserEditorActor } from '../../shared/browser-editor-actor.mjs'
import { selectionOutlineSpan, outlineSpanLines, type OutlineSelectionSpan } from './source-editor-extract-outline'
import { extractToOutline } from '../highlighterSnap'
import { remoteEditsStayOutOfHistory, undoPreservingRedoSelection as undo, viewSelectionGuard, vimEscapeBeforeCompletion, vimUndoRedoKeepingMode } from './source-editor-history'
import { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react'
import { ChangeSet, Compartment, EditorState, Prec, RangeSetBuilder, StateEffect, StateField, Text, type Extension, type RangeValue } from '@codemirror/state'
import { Decoration, EditorView, GutterMarker, gutterLineClass, keymap, lineNumbers, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, redo } from '@codemirror/commands'
import { getOriginalDoc, unifiedMergeView, updateOriginalDoc } from '@codemirror/merge'
import { conflictNotice, heldConflictRegions, markerConflictRegions, type ConflictMode, type ConflictRegion, type ServerConflictRow } from './source-conflict-regions'
import * as Y from 'yjs'
// @ts-expect-error — sync-core exports this at runtime but omits its internal API from declarations.
import { ReconnectManager } from '@tldraw/sync-core'
import { yCollab } from 'y-codemirror.next'
import { vim, getCM, Vim, CodeMirror as CM5 } from '@replit/codemirror-vim'
import { latex } from 'codemirror-lang-latex'
import { foldRChunks, quartoEditing } from './source-editor-quarto'
import { anchorLineForOutlineDepth, foldStillness, foldToDepth, unfoldOutlineToRaw, unfoldToFull } from './source-editor-fold'
import { quartoLockExtension, toggleHeadingLockInView } from './source-editor-lock'
import { DeckOutlinePreviewFace, type PreviewOutlineDepth } from './DeckOutlinePreviewFace'
import { outlineReading } from './source-editor-reading'
import { chooseTrackFocus, type TrackFocus } from './source-editor-tracks'
import { cursorLaserPoints } from './source-cursor-laser'
import { hasConflictMarkers, conflictMarkersAfterChanges } from './source-editor-conflict-markers'
import { useProjectPreambleMacros } from '../fleet/useProjectPreambleMacros'
import { getActiveMacros } from '../katexMacros'
import { parseDeckOutline } from '../../shared/deck-outline.mjs'
import { deckSlideHref } from '../deckOutlineSources'
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { tags } from '@lezer/highlight'

// The languages only tag tokens; this is what colors them. Without it the
// editor showed every file as plain text (Skip, chat#9257369).
const sourceHighlightStyle = HighlightStyle.define([
  { tag: tags.heading, fontWeight: 'bold', color: '#6aa0e0' },
  { tag: [tags.emphasis], fontStyle: 'italic' },
  { tag: [tags.strong], fontWeight: 'bold' },
  { tag: [tags.link, tags.url], color: '#5fa8a0' },
  { tag: [tags.monospace, tags.string], color: '#c08a3e' },
  { tag: [tags.comment, tags.lineComment, tags.blockComment], color: '#8a8f98', fontStyle: 'italic' },
  { tag: [tags.keyword, tags.tagName, tags.macroName], color: '#c0607a' },
  { tag: [tags.meta, tags.processingInstruction, tags.contentSeparator], color: '#9a7fd1' },
  { tag: [tags.bracket, tags.punctuation], color: '#8a8f98' },
])

// The LaTeX language (and its checker) only for LaTeX files. It was loaded for
// every file, so a .qmd was parsed as broken LaTeX and every line carried an
// orange squiggle (Skip's screenshot, 2026-10-10). Quarto and Markdown files
// get the Markdown language; anything else stays plain text.
function sourceLanguageFor(file: string | null | undefined) {
  const name = String(file || '')
  if (/\.(tex|sty|cls|bib|ltx)$/i.test(name)) return [latex(), syntaxHighlighting(sourceHighlightStyle)]
  if (/\.(qmd|md|markdown|rmd)$/i.test(name)) return [quartoEditing(), syntaxHighlighting(sourceHighlightStyle)]
  return []
}

// Put the cursor on a source place and bring it into view.
function placeCursor(view: EditorView, target: SourceJump) {
  const line = view.state.doc.line(Math.max(1, Math.min(Math.floor(target.line), view.state.doc.lines)))
  const column = target.column && target.column > 0 ? Math.min(target.column - 1, line.length) : 0
  view.dispatch({
    selection: { anchor: line.from + column },
    effects: EditorView.scrollIntoView(line.from + column, { y: 'center' }),
  })
  view.focus()
}

// The rendered element under the reader's pointer, shown in the editor as the
// source block it came from: a band over those lines and their gutter. The
// canvas half of the source cursor laser, for pages that mark their blocks.
const setPointedBlock = StateEffect.define<{ from: number; to: number } | null>()
const pointedGutterMarker = new (class extends GutterMarker { elementClass = 'cm-source-pointed-gutter' })()
const pointedLine = Decoration.line({ class: 'cm-source-pointed' })
const pointedBlock = StateField.define<{ from: number; to: number } | null>({
  create: () => null,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setPointedBlock)) value = effect.value
    if (value && tr.docChanged) value = null
    return value
  },
})
function pointedRanges<T extends RangeValue>(state: EditorState, value: T) {
  const block = state.field(pointedBlock, false)
  const builder = new RangeSetBuilder<T>()
  if (!block) return builder.finish()
  const last = Math.min(block.to, state.doc.lines)
  for (let n = Math.max(1, block.from); n <= last; n++) {
    const from = state.doc.line(n).from
    builder.add(from, from, value)
  }
  return builder.finish()
}
const sourcePointer = [
  pointedBlock,
  EditorView.decorations.compute([pointedBlock], state => pointedRanges(state, pointedLine) as DecorationSet),
  gutterLineClass.compute([pointedBlock], state => pointedRanges(state, pointedGutterMarker)),
]
// The lines of a held conflict's regions, marked with the pointed-block band and
// gutter bar. `initial` seeds a freshly built editor with the regions already
// known. The main update listener keeps an active notice's text current.
const setConflictLines = StateEffect.define<{ from: number; to: number }[]>()
function conflictRegionMarks(initial: () => { from: number; to: number }[]) {
  const field = StateField.define<{ from: number; to: number }[]>({
    create: initial,
    update(value, tr) {
      for (const effect of tr.effects) if (effect.is(setConflictLines)) value = effect.value
      return value
    },
  })
  const ranges = <T extends RangeValue>(state: EditorState, value: T) => {
    const builder = new RangeSetBuilder<T>()
    let last = 0
    for (const block of state.field(field)) {
      const end = Math.min(block.to, state.doc.lines)
      for (let n = Math.max(1, block.from, last + 1); n <= end; n++) {
        const from = state.doc.line(n).from
        builder.add(from, from, value)
        last = n
      }
    }
    return builder.finish()
  }
  return [
    field,
    EditorView.decorations.compute([field], state => ranges(state, pointedLine) as DecorationSet),
    gutterLineClass.compute([field], state => ranges(state, pointedGutterMarker)),
  ]
}
function showPointedBlock(view: EditorView | null, block: { from: number; to: number } | null) {
  if (!view) return
  const now = view.state.field(pointedBlock, false)
  if (now === block || (now && block && now.from === block.from && now.to === block.to)) return
  view.dispatch({ effects: setPointedBlock.of(block) })
}

const SLIDE_PEEK_SETTLE_MS = 260
const SLIDE_HEADING_LINE_RE = /^#{1,2}\s/

/**
 * A small icon at the end of each `#` and `##` heading shows that section or
 * slide in the annotation viewer, live, as chat's reference hovers do: rest on
 * the icon or click it. Passing over the rest of a line shows nothing. A
 * slide's title shows the step the cursor is at when the cursor is inside one
 * of that slide's fragments.
 */
function slidePeek(currentFile: () => string, currentProject: () => string | null) {
  const show = (view: EditorView, lineNumber: number, near: DOMRect) => {
    const line = view.state.doc.line(lineNumber)
    const found = slideForSourceLine(currentFile(), line.number)
    if (found) {
      const cursor = slideForSourceLine(currentFile(), view.state.doc.lineAt(view.state.selection.main.head).number)
      const sameSlide = cursor && cursor.box.shapeId === found.box.shapeId
        && cursor.box.indexh === found.box.indexh && cursor.box.indexv === found.box.indexv
      void showSlide(sameSlide && cursor.step !== null ? { ...found, step: cursor.step } : found, near, 'source-editor')
      return
    }
    const proj = currentProject()
    const file = currentFile()
    if (!proj) return
    const outline = parseDeckOutline({ source: view.state.doc.toString() })
    const entry = [
      ...outline.orphanSlides,
      ...outline.sections.flatMap(sec => sec.slides),
      ...outline.librarySlides,
      ...outline.sections,
      ...outline.library.filter(e => e.kind === 'section'),
    ].find(item => item.sourceLine === line.number)
    if (entry) void showAnySlidePreview(deckSlideHref(proj, file, entry.id), near, 'source-editor')
  }

  class PeekWidget extends WidgetType {
    override eq() { return true }
    override toDOM(view: EditorView) {
      const icon = document.createElement('span')
      icon.className = 'cm-slide-peek'
      icon.textContent = '👁'
      icon.title = 'Preview this slide'
      icon.setAttribute('aria-label', 'Preview this slide')
      let timer: number | null = null
      const open = (delayMs: number) => {
        if (timer !== null) window.clearTimeout(timer)
        timer = window.setTimeout(() => {
          timer = null
          if (!icon.isConnected) return
          show(view, view.state.doc.lineAt(view.posAtDOM(icon)).number, icon.getBoundingClientRect())
        }, delayMs)
      }
      icon.addEventListener('mouseenter', () => open(SLIDE_PEEK_SETTLE_MS))
      icon.addEventListener('mouseleave', event => {
        if (timer !== null) window.clearTimeout(timer)
        timer = null
        hideSlideUnlessIntoViewer(event)
      })
      // The icon is not text: pressing it must not move the cursor.
      icon.addEventListener('mousedown', event => event.preventDefault())
      icon.addEventListener('click', event => {
        event.preventDefault()
        event.stopPropagation()
        open(0)
      })
      return icon
    }
    override ignoreEvent() { return true }
  }
  const peek = Decoration.widget({ widget: new PeekWidget(), side: -1 })
  const decorate = (view: EditorView): DecorationSet => {
    if (!/\.qmd$/i.test(currentFile())) return Decoration.none
    const builder = new RangeSetBuilder<Decoration>()
    for (const { from, to } of view.visibleRanges) {
      for (let pos = from; pos <= to;) {
        const line = view.state.doc.lineAt(pos)
        if (SLIDE_HEADING_LINE_RE.test(line.text)) builder.add(line.to, line.to, peek)
        pos = line.to + 1
      }
    }
    return builder.finish()
  }
  return [
    ViewPlugin.fromClass(class {
      decorations: DecorationSet
      constructor(view: EditorView) { this.decorations = decorate(view) }
      update(update: ViewUpdate) {
        if (update.docChanged || update.viewportChanged) this.decorations = decorate(update.view)
      }
    }, { decorations: plugin => plugin.decorations }),
    EditorView.domEventHandlers({ keydown() { hideSlide(); return false } }),
    EditorView.theme({
      '.cm-slide-peek': {
        cursor: 'pointer',
        fontSize: '10px',
        marginLeft: '6px',
        opacity: '0',
        transition: 'opacity 120ms ease',
        userSelect: 'none',
      },
      '.cm-line:hover .cm-slide-peek': { opacity: '0.55' },
      '.cm-slide-peek:hover': { opacity: '1' },
    }),
  ]
}

// R chunks start folded in Quarto and R Markdown sources.
function foldChunksOnOpen(view: EditorView, file: string | null | undefined) {
  if (/\.(qmd|rmd)$/i.test(String(file || ''))) foldRChunks(view)
}
import { ProjectContext } from '../PanelContext'
import { STORE_HTTP } from '../activeConfig'
import { openTexOutline } from '../TexOutlineView'
import { appendToken } from '../authToken'
import { clearChromeCondition, setChromeCondition } from '../chrome/conditions'
import { htmlIframeElements } from '../htmlIframeRegistry'
import { htmlDocumentHasSourceFile, htmlMarkedElementNear, htmlRenderedElementForSourceLine, htmlSourceBlockAtCanvasPoint, htmlSourceBlockOfTarget, htmlSourceLineAnchorAtCanvasPoint, htmlSourceLineCanvasPosition, type HtmlSourceBlock, type HtmlSourceLineAnchor } from '../htmlSourceAnchors'
import { PDF_HEIGHT, PDF_WIDTH } from '../layoutConstants'
import { getPref, setPref, subscribePref } from '../preferences'
import { readabilityStyleVars } from '../readabilityProfile'
import { loadLookup, type LookupData } from '../synctexLookup'
import {
  SYNCTEX_MAX_Y,
  SYNCTEX_VIEWBOX_OFFSET,
  isUsableLookupEntry,
  parseLookupLineKey,
  sourceLineToEditorCanvas,
} from '../synctexAnchor'
import { classifyCanvasPointerForSourceTrack, createSourceCameraTrackScheduler, editorWheelLineDelta, htmlShapeForSourceFile, shouldReuseTrackedSourceAnchor, shouldScrollEditorForAnchor } from '../sourceCursorTracking'
import { getVimMode, setVimMode, subscribeVimMode } from '../vimMode'
import { registerBrowserSourceEditor, type SourceJump } from '../sourceEditorJump'
import { deckFragmentsKey, hideSlide, hideSlideUnlessIntoViewer, showAnySlidePreview, showSlide, slideForSourceLine } from '../sourceSlideHover'
import { cameraIsAppMade, cameraKeyOf } from '../appCameraMoves'
import { clearVoiceAccumulator, notifyAccumulatorCursorMoved, setVoiceAccumulator } from '../voice.mjs'
import { getHudEditor, getMainEditor } from '../wm/editor-host-bridge'
import { FLEET_HUD_VIEWPORT_ID } from '../wm/fleet-hud-layer'
import { frameFromHudPresence } from '../wm/fleet-interaction-frame'
import { FleetPanelButtonGroup } from './FleetPanelChrome'
import { isTwoMarginLayoutShape } from './fleet-layout-plan'
import { createFleetShape, FLEET_TOOL_DIMS, isMyFleetShape, placeFleetShapeAtScreenPoint, selectFleetShapeForLayout } from './fleet-utils'
import './fleet-chat.css'

export type QmdEditorFace = 'raw' | 'outline' | 'preview'
export type OutlineFoldDepth = 1 | 2 | 3 | 4

interface PersistedQmdFaceState {
  face: QmdEditorFace
  outlineDepth: OutlineFoldDepth
  previewDepth: PreviewOutlineDepth
  previewNotes: boolean
  previewPictures: boolean
  prevEditFace: 'raw' | 'outline'
}

const DEFAULT_QMD_FACE_STATE: PersistedQmdFaceState = {
  face: 'raw',
  outlineDepth: 2,
  previewDepth: 2,
  previewNotes: false,
  previewPictures: false,
  prevEditFace: 'outline',
}

function qmdFaceStorageKey(projectName: string | undefined, file: string) {
  return `tlda:qmd-editor-face:${projectName || ''}:${normalizeFile(file)}`
}

function readPersistedQmdFaceState(projectName: string | undefined, file: string): PersistedQmdFaceState {
  if (typeof window === 'undefined') return DEFAULT_QMD_FACE_STATE
  try {
    const raw = window.localStorage.getItem(qmdFaceStorageKey(projectName, file))
    if (!raw) return DEFAULT_QMD_FACE_STATE
    const parsed = JSON.parse(raw) as Partial<PersistedQmdFaceState>
    const face: QmdEditorFace = parsed.face === 'outline' || parsed.face === 'preview' ? parsed.face : 'raw'
    const outlineDepth: OutlineFoldDepth = parsed.outlineDepth === 1 || parsed.outlineDepth === 3 || parsed.outlineDepth === 4 ? parsed.outlineDepth : 2
    const previewDepth: PreviewOutlineDepth =
      parsed.previewDepth === 1 || parsed.previewDepth === 3 || parsed.previewDepth === 4 ? parsed.previewDepth : 2
    const previewNotes = Boolean(parsed.previewNotes)
    const previewPictures = Boolean(parsed.previewPictures)
    const prevEditFace: 'raw' | 'outline' = parsed.prevEditFace === 'raw' ? 'raw' : 'outline'
    return { face, outlineDepth, previewDepth, previewNotes, previewPictures, prevEditFace }
  } catch {
    return DEFAULT_QMD_FACE_STATE
  }
}

import { DEFAULT_LASER_ALPHA, readLaserAlpha, writeLaserAlpha } from './source-editor-laser-alpha'
export { DEFAULT_LASER_ALPHA, readLaserAlpha, writeLaserAlpha }

function writePersistedQmdFaceState(projectName: string | undefined, file: string, state: PersistedQmdFaceState) {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(qmdFaceStorageKey(projectName, file), JSON.stringify(state))
  } catch {
    // Ignore storage quota errors.
  }
}

// Seconds of no typing before the editor commits on its own. This is the
// third write boundary — see AGENTS.md "Project as world". Clamped so a
// bad preference can't turn the editor back into a keystroke stream or
// swallow a write for minutes.
const MIN_IDLE_WRITE_SEC = 1
const MAX_IDLE_WRITE_SEC = 60
function idleWriteMs(): number {
  const sec = Number(getPref('source-write-idle-sec'))
  if (!Number.isFinite(sec)) return 4000
  return Math.min(MAX_IDLE_WRITE_SEC, Math.max(MIN_IDLE_WRITE_SEC, sec)) * 1000
}
// An armed write with no timer: the save trigger is 'leave' or 'manual'.
const HELD_WRITE = -1
const SOURCE_CONTEXT_BEFORE = 28
const SOURCE_CONTEXT_AFTER = 44
const SOURCE_TRACK_LINE_THRESHOLD = 2
const SOURCE_SPLIT_LINE_WINDOW = 90
const STORE_API = STORE_HTTP.replace(/\/$/, '')


// The editor's settings view, shown in place of the editor from its button
// panel, as the DocView shows its sources.
const SETTINGS: Array<{ pref: 'source-editor-motion' | 'source-save-trigger' | 'source-click-target'; title: string; options: Array<{ value: string | boolean; label: string; hint: string }> }> = [
  { pref: 'source-editor-motion', title: 'Follow', options: [
    { value: 'follow', label: 'On', hint: 'The editor follows the document as you scroll it, and the document follows the editor. Never while you type, never on a rebuild.' },
    { value: 'off', label: 'Off', hint: 'Nothing moves on its own. When the editor and the document are apart, the editor names where the document is; click it to rejoin.' },
  ] },
  { pref: 'source-save-trigger', title: 'Send for a build', options: [
    { value: 'pause', label: 'After a typing pause', hint: 'Also when you leave the editor.' },
    { value: 'leave', label: 'When I leave the editor', hint: 'Clicking out, or leaving Vim insert mode. Cmd-S sends at any time.' },
    { value: 'manual', label: 'Only when I say', hint: 'Cmd-S, or click the status line.' },
  ] },
  { pref: 'source-click-target', title: 'Cmd-click on the document opens', options: [
    { value: 'browser-visible', label: 'This editor when it is on screen', hint: 'Otherwise the local editor. Cmd-Shift-click picks the other one.' },
    { value: 'browser', label: 'This editor', hint: 'Cmd-Shift-click opens the local editor.' },
    { value: 'local', label: 'The local editor', hint: 'Through texsync, e.g. Zed. Cmd-Shift-click opens this editor.' },
  ] },
]

// How long after the last key the editor's place is read for the rest of the app:
// a real pause, then the browser's idle time.
const AFTER_INPUT_MS = 500
const AFTER_INPUT_IDLE_TIMEOUT_MS = 500

const sourceEditorHistoryKeymap = Prec.highest(keymap.of([
  { key: 'Mod-z', run: undo, preventDefault: true },
  { key: 'Mod-y', mac: 'Mod-Shift-z', run: redo, preventDefault: true },
  { linux: 'Ctrl-Shift-z', run: redo, preventDefault: true },
]))

// True when Vim was in insert or visual mode and has now handled Escape.
function leaveVimModeWithEscape(view: EditorView): boolean {
  const cm = getCM(view)
  const vimState = cm?.state.vim
  if (!cm || !(vimState?.insertMode || vimState?.visualMode)) return false
  Vim.handleKey(cm, '<Esc>', 'user')
  return true
}

const sourceEditorTheme = EditorView.theme({
  '.cm-source-pointed': { backgroundColor: 'rgba(255, 64, 64, 0.10)' },
  '.cm-gutterElement.cm-source-pointed-gutter': { boxShadow: 'inset -3px 0 0 rgba(255, 64, 64, 0.85)', color: 'rgba(255, 120, 120, 0.95)' },
  '&': {
    height: '100%',
    backgroundColor: 'transparent',
    color: 'var(--text-bright, #c0c0d4)',
  },
  '.cm-scroller': {
    fontFamily: '"SF Mono", Menlo, Monaco, "Courier New", monospace',
    fontSize: 'calc(var(--fleet-base-font, 12px) - 1px)',
    lineHeight: '1.45',
  },
  '.cm-content': {
    padding: '2px 10px',
    caretColor: 'var(--text-bright, #c0c0d4)',
  },
  '.cm-gutters': {
    backgroundColor: 'transparent',
    color: 'var(--text-dim, #8888a0)',
    borderRight: '0',
    opacity: '0.45',
  },
  '.cm-lineNumbers .cm-gutterElement': {
    paddingLeft: '0',
    paddingRight: '8px',
  },
  '.cm-activeLine': {
    backgroundColor: 'transparent',
  },
  '.cm-activeLineGutter': {
    backgroundColor: 'transparent',
    color: 'var(--text-dim, #8888a0)',
    opacity: '0.65',
  },
  '&.cm-focused': {
    outline: 'none',
  },
  '.cm-selectionBackground, ::selection': {
    backgroundColor: 'rgba(122, 158, 200, 0.28) !important',
  },
  '.cm-panels': {
    backgroundColor: 'var(--surface, #161625)',
    color: 'var(--text, #a8a8c0)',
    borderColor: 'var(--glass-5, rgba(255,255,255,0.06))',
  },
  '.cm-panels input': {
    fontFamily: '"SF Mono", Menlo, Monaco, "Courier New", monospace',
    fontSize: '11px',
  },
})

function normalizeFile(file: string) {
  return file.replace(/^\.\//, '') || 'main.tex'
}

function basename(file: string) {
  return normalizeFile(file).replace(/^.*[\\/]/, '')
}

function projectApiPath(projectName: string, path: string) {
  return `${STORE_API}/api/projects/${encodeURIComponent(projectName)}${path}`
}

function browserEditedBy(fallback: string) {
  return resolveBrowserEditorActor({
    search: typeof window !== 'undefined' ? window.location.search : '',
    fallback,
  })
}

function sourceSyncPath(projectName: string, sourceFile: string, editedBy: string) {
  const base = new URL(STORE_API)
  base.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:'
  base.pathname = `/source-sync/${encodeURIComponent(projectName)}/${encodeURIComponent(sourceFile)}`
  base.search = ''
  // Names the editor on the revisions its typing produces. Not `name=`, which
  // sets the opener's identity.
  const actor = browserEditedBy(editedBy)
  if (actor) base.searchParams.set('editedBy', actor)
  return appendToken(base.toString())
}

function uint8ToBase64(update: Uint8Array) {
  let binary = ''
  update.forEach(byte => { binary += String.fromCharCode(byte) })
  return btoa(binary)
}

function base64ToUint8(value: string) {
  return Uint8Array.from(atob(value), char => char.charCodeAt(0))
}

function getFleetStyleVars(): CSSProperties {
  return readabilityStyleVars() as CSSProperties
}

function useFleetStyleVars() {
  const [vars, setVars] = useState(getFleetStyleVars)
  useEffect(() => subscribePref(() => setVars(getFleetStyleVars())), [])
  return vars
}

function sourceWindowForText(text: string, centerLine: number) {
  const lines = text.split('\n')
  const targetLine = Math.max(1, Math.min(Math.floor(centerLine || 1), Math.max(1, lines.length)))
  const startLine = Math.max(1, targetLine - SOURCE_CONTEXT_BEFORE)
  const endLine = Math.min(lines.length, targetLine + SOURCE_CONTEXT_AFTER)
  return {
    startLine,
    endLine,
    targetLine,
    text: lines.slice(startLine - 1, endLine).join('\n'),
  }
}

function lineStatusText(file: string, sourceWindow: { targetLine: number }) {
  void file
  return `L${sourceWindow.targetLine}`
}

type SourceSplit = {
  beforeFile: string
  beforeLine: number
  afterFile: string
  afterLine: number
}

type SourceAnchor = {
  file: string
  line: number
  page: number
  source: 'synctex' | 'html-page'
  anchored: true
}

type TrackedSourceAnchor = {
  shapeId?: string
  file: string
  line: number | null
  page: number
  source?: 'synctex' | 'html-page'
  anchored: boolean
}

type DocumentVersion = {
  remote: string
  branch: string
  commit: string
  selected: boolean
  writable: boolean
}

function documentVersionKey(version: DocumentVersion) {
  return `${version.remote}\0${version.branch}\0${version.commit}`
}

function documentVersionLabel(version: DocumentVersion) {
  return `${version.remote}/${version.branch} @${version.commit.slice(0, 7)}`
}

// Where the source cursor laser can point: synctex spans on a PDF the reader
// is anchored in, or the rendered element of a Quarto page or Reveal deck on
// the canvas that shows this file.
function sourceCursorLaserTarget(anchor: TrackedSourceAnchor | null | undefined, file: string): 'pdf' | 'html' | null {
  if (anchor?.source === 'synctex' && anchor.anchored && anchor.line != null) return 'pdf'
  return htmlPagesShowingFile(file).length ? 'html' : null
}

function sourceSplitForAnchor(lookup: LookupData | null, anchor: SourceAnchor): SourceSplit | null {
  if (!lookup || !anchor.page) return null
  const rows: Array<{ file: string; line: number; y: number }> = []
  for (const [key, entry] of Object.entries(lookup.lines || {})) {
    if (entry.page !== anchor.page) continue
    if (!isUsableLookupEntry(entry)) continue
    const parsed = parseLookupLineKey(key, lookup)
    if (!Number.isFinite(parsed.line)) continue
    rows.push({ ...parsed, y: entry.y })
  }
  rows.sort((a, b) => a.y - b.y)

  let best: { split: SourceSplit; score: number } | null = null
  for (let i = 1; i < rows.length; i += 1) {
    const prev = rows[i - 1]
    const next = rows[i]
    if (prev.file === next.file) continue
    const split = {
      beforeFile: prev.file,
      beforeLine: prev.line,
      afterFile: next.file,
      afterLine: next.line,
    }
    const score = anchor.file === prev.file
      ? Math.abs(anchor.line - prev.line)
      : anchor.file === next.file
        ? Math.abs(anchor.line - next.line)
        : SOURCE_SPLIT_LINE_WINDOW + 1
    if (!best || score < best.score) best = { split, score }
  }
  return best && best.score <= SOURCE_SPLIT_LINE_WINDOW ? best.split : null
}

const VIM_REGEX_HINT_RE = /\s*\((?:set (?:no)?pcre to use (?:Vim|vim) regexps?|(?:JavaScript|Vim) regexp: set (?:no)?pcre)\)/g

function stripVimRegexHints(root: HTMLElement) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const textNodes: Node[] = []
  while (walker.nextNode()) textNodes.push(walker.currentNode)
  for (const node of textNodes) {
    const next = node.textContent?.replace(VIM_REGEX_HINT_RE, '') ?? ''
    if (next !== node.textContent) node.textContent = next
  }
}

// Pull this file's conflicted text out of a stale-base rejection. The server
// stores each file's three-way merge on the evidence record as base64; a status
// of 'conflict' means the merged text carries real git markers.
function conflictedTextFor(payload: any, sourcePath: string): string | null {
  const status = payload?.status ?? payload?.lifecycleStatus
  if (status !== 'stale-base') return null
  const classifications = payload?.evidence?.classifications
  if (!Array.isArray(classifications)) return null
  const match = classifications.find((c: any) => c?.path === sourcePath && c?.status === 'conflict' && c?.merged)
  if (!match) return null
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(match.merged), (c) => c.charCodeAt(0)))
  } catch {
    return null
  }
}

type ConflictSide = 'ours' | 'theirs'

function replaceConflictMarkers(text: string, side: ConflictSide) {
  return text.replace(
    /^<<<<<<<[^\n]*(?:\n|$)([\s\S]*?)^=======(?:\n|$)([\s\S]*?)^>>>>>>>[^\n]*(?:\n|$)/gm,
    (_match, ours, theirs) => side === 'ours' ? ours : theirs,
  )
}

function conflictMergeDocs(text: string, side: ConflictSide) {
  if (!hasConflictMarkers(text)) return null
  const otherSide = side === 'ours' ? 'theirs' : 'ours'
  return {
    currentText: replaceConflictMarkers(text, side),
    originalText: replaceConflictMarkers(text, otherSide),
  }
}

function boundsValue(bounds: any, key: 'x' | 'y' | 'w' | 'h') {
  if (!bounds) return 0
  if (key === 'x') return Number(bounds.x ?? bounds.minX ?? 0)
  if (key === 'y') return Number(bounds.y ?? bounds.minY ?? 0)
  if (key === 'w') return Number(bounds.w ?? bounds.width ?? 0)
  return Number(bounds.h ?? bounds.height ?? 0)
}

function viewportValue(viewport: any, key: 'minX' | 'minY' | 'maxX' | 'maxY' | 'width' | 'height') {
  if (!viewport) return 0
  if (key === 'minX') return Number(viewport.minX ?? viewport.x ?? 0)
  if (key === 'minY') return Number(viewport.minY ?? viewport.y ?? 0)
  if (key === 'maxX') return Number(viewport.maxX ?? ((viewport.x ?? viewport.minX ?? 0) + (viewport.w ?? viewport.width ?? 0)))
  if (key === 'maxY') return Number(viewport.maxY ?? ((viewport.y ?? viewport.minY ?? 0) + (viewport.h ?? viewport.height ?? 0)))
  if (key === 'width') return Number(viewport.width ?? viewport.w ?? ((viewport.maxX ?? 0) - (viewport.minX ?? 0)))
  return Number(viewport.height ?? viewport.h ?? ((viewport.maxY ?? 0) - (viewport.minY ?? 0)))
}

function sourceAnchorForViewport(mainEditor: any, lookup: LookupData | null): SourceAnchor | null {
  if (!mainEditor || !lookup) return null
  const viewport = mainEditor.getViewportPageBounds?.()
  if (!viewport) return null
  const minX = viewportValue(viewport, 'minX')
  const minY = viewportValue(viewport, 'minY')
  const maxX = viewportValue(viewport, 'maxX')
  const maxY = viewportValue(viewport, 'maxY')
  const centerX = minX + viewportValue(viewport, 'width') / 2
  const centerY = minY + viewportValue(viewport, 'height') / 2
  const pageShapes = (mainEditor.getCurrentPageShapes?.() || [])
    .filter((s: any) => s?.type === 'svg-page' && typeof s?.props?.pageIndex === 'number')

  let bestPage: { shape: any; bounds: any; score: number } | null = null
  for (const shape of pageShapes) {
    const bounds = mainEditor.getShapePageBounds?.(shape.id)
    const x = boundsValue(bounds, 'x')
    const y = boundsValue(bounds, 'y')
    const w = boundsValue(bounds, 'w')
    const h = boundsValue(bounds, 'h')
    if (!w || !h) continue
    const intersects = x + w > minX && x < maxX && y + h > minY && y < maxY
    if (!intersects) continue
    const clampedX = Math.max(x, Math.min(centerX, x + w))
    const clampedY = Math.max(y, Math.min(centerY, y + h))
    const score = Math.hypot(centerX - clampedX, centerY - clampedY)
    if (!bestPage || score < bestPage.score) bestPage = { shape, bounds, score }
  }
  if (!bestPage) return null

  const pageNum = bestPage.shape.props.pageIndex + 1
  const pageY = boundsValue(bestPage.bounds, 'y')
  const pageH = boundsValue(bestPage.bounds, 'h')
  const localY = Math.max(0, Math.min(centerY - pageY, pageH))
  const pdfY = Math.max(0, Math.min(SYNCTEX_MAX_Y, localY / (pageH / PDF_HEIGHT) - SYNCTEX_VIEWBOX_OFFSET))
  let bestLine: { file: string; line: number; dist: number } | null = null
  for (const [key, entry] of Object.entries(lookup.lines || {})) {
    if (entry.page !== pageNum) continue
    if (!isUsableLookupEntry(entry)) continue
    const parsed = parseLookupLineKey(key, lookup)
    if (!Number.isFinite(parsed.line)) continue
    const dist = Math.abs(entry.y - pdfY)
    if (!bestLine || dist < bestLine.dist) bestLine = { ...parsed, dist }
  }
  return bestLine ? { file: bestLine.file, line: bestLine.line, page: pageNum, source: 'synctex' as const, anchored: true } : null
}

function htmlSourceAnchorForViewport(mainEditor: any): (HtmlSourceLineAnchor & { source: 'html-page' }) | null {
  if (!mainEditor) return null
  const viewport = mainEditor.getViewportPageBounds?.()
  if (!viewport) return null
  const minX = viewportValue(viewport, 'minX')
  const minY = viewportValue(viewport, 'minY')
  const maxX = viewportValue(viewport, 'maxX')
  const maxY = viewportValue(viewport, 'maxY')
  const centerX = minX + viewportValue(viewport, 'width') / 2
  const centerY = minY + viewportValue(viewport, 'height') / 2
  const pageShapes = (mainEditor.getCurrentPageShapes?.() || [])
    .filter((s: any) => s?.type === 'html-page' && typeof s?.props?.source === 'string' && s.props.source)

  let bestPage: { shape: any; bounds: any; score: number } | null = null
  for (const shape of pageShapes) {
    const bounds = mainEditor.getShapePageBounds?.(shape.id)
    const x = boundsValue(bounds, 'x')
    const y = boundsValue(bounds, 'y')
    const w = boundsValue(bounds, 'w')
    const h = boundsValue(bounds, 'h')
    if (!w || !h) continue
    const intersects = x + w > minX && x < maxX && y + h > minY && y < maxY
    if (!intersects) continue
    const clampedX = Math.max(x, Math.min(centerX, x + w))
    const clampedY = Math.max(y, Math.min(centerY, y + h))
    const score = Math.hypot(centerX - clampedX, centerY - clampedY)
    if (!bestPage || score < bestPage.score) bestPage = { shape, bounds, score }
  }
  if (!bestPage) return null
  const anchor = htmlSourceLineAnchorAtCanvasPoint(bestPage.shape, bestPage.bounds, { x: centerX, y: centerY })
  return anchor ? { ...anchor, source: 'html-page' as const } : null
}

// Whether `file` is part of the document the anchor came from: the page's own
// source or a file its render includes. TeX anchors carry no page shape; their
// included files are followed as before.
function fileBelongsToAnchorDocument(file: string, anchor: { shapeId?: string; source?: string }) {
  if (anchor.source !== 'html-page' || !anchor.shapeId) return true
  const mainEditor = typeof window === 'undefined' ? undefined
    : (window as Window & { __tldraw_editor__?: { getShape?: (id: string) => { props?: { source?: string } } | undefined } }).__tldraw_editor__
  const page = mainEditor?.getShape?.(anchor.shapeId)
  if (normalizeFile(page?.props?.source || '') === normalizeFile(file)) return true
  const doc = htmlIframeElements.get(anchor.shapeId)?.contentDocument
  return !!doc && htmlDocumentHasSourceFile(doc, file)
}

// The rendered pages on the canvas that show `file`: the page's own source or
// a file its render includes.
function htmlPagesShowingFile(file: string): Array<{ shape: { id: string; type?: string; props?: { source?: string; url?: string; h?: number } }; doc: Document; pageFile: string }> {
  const mainEditor = typeof window === 'undefined' ? undefined
    : (window as Window & { __tldraw_editor__?: HtmlCenteringEditor }).__tldraw_editor__
  const wanted = normalizeFile(file)
  const pages: Array<{ shape: { id: string; type?: string; props?: { source?: string; url?: string; h?: number } }; doc: Document; pageFile: string }> = []
  for (const shape of mainEditor?.getCurrentPageShapes?.() || []) {
    if (shape?.type !== 'html-page') continue
    let doc: Document | null = null
    try { doc = htmlIframeElements.get(String(shape.id))?.contentDocument || null } catch { doc = null }
    if (!doc) continue
    const pageFile = normalizeFile(shape.props?.source || '')
    if (pageFile === wanted || htmlDocumentHasSourceFile(doc, wanted)) pages.push({ shape, doc, pageFile })
  }
  return pages
}

const HEADING_SELECTOR = ':scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > h5, :scope > h6'

/**
 * What a reader calls the place a source line is in: the slide's or section's
 * title as the rendered page shows it, or for TeX the nearest sectioning or
 * frame title above the line. Null when nothing names it.
 */
function placeTitleForSourceLine(file: string, line: number, sourceText: string): string | null {
  for (const { doc, pageFile } of htmlPagesShowingFile(file)) {
    let section: Element | null | undefined = htmlMarkedElementNear(doc, pageFile, normalizeFile(file), line)?.closest('section')
    while (section) {
      const heading = section.querySelector(HEADING_SELECTOR)
      const text = (heading?.textContent || '').replace(/\s+/g, ' ').trim()
      if (text) return text
      section = section.parentElement?.closest('section')
    }
  }
  if (/\.(tex|ltx)$/i.test(file)) {
    const lines = sourceText.split('\n')
    for (let i = Math.min(line, lines.length) - 1; i >= 0; i--) {
      const title = lines[i].match(/\\(?:frametitle|(?:sub)*section|chapter)\*?\{([^}]*)\}/)?.[1]?.trim()
      if (title) return title
    }
  }
  return null
}

// Each deck frame's shown fragments, by shape.
function deckFragmentsByShape(mainEditor: any): Map<string, string> {
  return new Map((mainEditor.getCurrentPageShapes?.() || [])
    .filter((shape: any) => shape.type === 'html-page')
    .map((shape: any) => [String(shape.id), deckFragmentsKey(String(shape.id))]))
}

// Where the reader has put themselves: the camera and the fragments they have
// stepped to. Only a change here moves the editor. A rebuild is not on it: it
// swaps every frame's URL and re-measures the slides, and when it counted as
// navigation, each save scrolled the line being typed out of the editor.
function readerPositionKey(mainEditor: any): string {
  const camera = mainEditor.getCamera?.()
  return JSON.stringify([camera?.x, camera?.y, camera?.z,
    ...(mainEditor.getCurrentPageShapes?.() || [])
      .filter((shape: any) => shape.type === 'html-page')
      .map((shape: any) => [shape.id,
        Array.from(htmlIframeElements.get(shape.id)?.contentDocument?.querySelectorAll('.fragment.visible') || [])
          .map(el => `${el.closest('section')?.id}:${el.getAttribute('data-fragment-index')}`)]),
  ])
}

function centerDocumentOnSourceLine(mainEditor: any, lookup: LookupData | null, file: string, line: number) {
  if (mainEditor?.getCameraOptions?.().isLocked) return null
  const entry = sourceLineToEditorCanvas(mainEditor, lookup, file, line)
  if (!mainEditor || !entry) return null
  const camera = mainEditor.getCamera?.() || { x: 0, y: 0, z: 1 }
  const viewport = mainEditor.getViewportScreenBounds?.()
  const viewportH = Number(viewport?.h ?? viewport?.height ?? window.innerHeight)
  mainEditor.setCamera?.({
    x: camera.x,
    y: -entry.canvasY + viewportH / (2 * camera.z),
    z: camera.z,
  }, { animation: { duration: 0 } })
  return entry
}

// The html-page equivalent of the synctex centering above: same camera move,
// same instant animation, sourced from the rendered block's source-line
// anchor instead of the synctex lookup. Where the render carries no anchors
// (a Quarto page with no `line-N` / `data-source-line` blocks) this resolves
// to null and the wheel is a no-op — the same degradation the synctex path
// has where the lookup has no entry.
type HtmlCenteringEditor = {
  getCurrentPageShapes?: () => Array<{ id: string; type?: string; props?: { source?: string; url?: string } }>
  getShapePageBounds?: (id: string) => unknown
  getCamera?: () => { x: number; y: number; z: number }
  getCameraOptions?: () => { isLocked?: boolean }
  getViewportScreenBounds?: () => { w?: number; width?: number; h?: number; height?: number } | undefined
  setCamera?: (camera: { x: number; y: number; z: number }, options?: { animation?: { duration: number } }) => void
}

// Most source lines carry no marker in the rendered page (blank lines, code,
// tables, display math). Asking for exactly the wanted line stalled editor
// scrolling on the first unmarked one, so step from it in the scroll direction
// to the nearest marked line.
const HTML_LINE_SEARCH = 60

function centerDocumentOnHtmlSourceLine(mainEditor: HtmlCenteringEditor | null | undefined, file: string, line: number, direction = 1, preferredShapeId?: string, followedSlide?: { current: string | null }) {
  if (!mainEditor || mainEditor.getCameraOptions?.().isLocked) return null
  const shapes = [...(mainEditor.getCurrentPageShapes?.() || [])]
  if (preferredShapeId) shapes.sort((a, b) => Number(b.id === preferredShapeId) - Number(a.id === preferredShapeId))
  // A file the page includes has no shape of its own: it is shown by the page
  // whose render carries its blocks.
  const shape = htmlShapeForSourceFile(shapes, file, preferredShapeId)
    || shapes.find((s) => {
      if (s?.type !== 'html-page') return false
      const doc = htmlIframeElements.get(String(s.id))?.contentDocument
      return !!doc && htmlDocumentHasSourceFile(doc, file)
    })
    || null
  if (!shape) return null
  const bounds = mainEditor.getShapePageBounds?.((shape as { id: string }).id)
  const step = direction < 0 ? -1 : 1
  let positioned: ReturnType<typeof htmlSourceLineCanvasPosition> = null
  for (let i = 0; i <= HTML_LINE_SEARCH; i++) {
    const candidate = line + i * step
    if (candidate < 1) break
    const hit = htmlSourceLineCanvasPosition(shape, bounds, candidate, file)
    if (!hit) break
    if (hit.anchored) { positioned = hit; break }
  }
  if (!positioned || !positioned.anchored) return null
  const camera = mainEditor.getCamera?.() || { x: 0, y: 0, z: 1 }
  const viewport = mainEditor.getViewportScreenBounds?.()
  const viewportH = Number(viewport?.h ?? viewport?.height ?? window.innerHeight)
  const viewportW = Number(viewport?.w ?? viewport?.width ?? window.innerWidth)
  const deck = shape.props?.url?.includes('_tldaDeck=1')
  const horizontalDeck = deck && !shape.props?.url?.includes('_tldaWriting=1')
  if (deck && positioned.slide) {
    const { indexh, indexv } = positioned.slide
    const target = htmlIframeElements.get(shape.id)?.contentWindow
    const key = `${shape.id}:${indexh}:${indexv}`
    // Moving within one slide must preserve both its framing and the manual
    // fragment position. Follow changes slides only at a source boundary.
    if (followedSlide?.current === key) return positioned
    if (followedSlide) followedSlide.current = key
    target?.postMessage({ type: 'tlda-slide-goto', indexh, indexv }, '*')
  }
  mainEditor.setCamera?.({
    x: horizontalDeck ? -positioned.canvasX + viewportW / (2 * camera.z) : camera.x,
    y: deck && positioned.slide
      ? -positioned.slide.canvasTop + 40 / camera.z
      : -positioned.canvasY + viewportH / (2 * camera.z),
    z: camera.z,
  }, { animation: { duration: 0 } })
  return positioned
}

type SourceCursorLaserMark = {
  // `start` begins a separate scribble, so two outlines are not joined by a line.
  strokes: Array<{ x1: number; y1: number; x2: number; y2: number; start?: boolean }>
  line: number
}

type SourceCursorPdfSpan = {
  page: number
  line: number
  xStart: number
  xEnd: number
  y: number
}

type SourceCursorPageShape = {
  id: string
  type?: string
  props?: { pageIndex?: number }
}

type SourceCursorEditor = {
  getCurrentPageShapes?: () => SourceCursorPageShape[]
  getShapePageBounds?: (id: string) => unknown
  scribbles?: {
    startSession: (options: Record<string, unknown>) => string
    addScribbleToSession: (sessionId: string, options: Record<string, unknown>) => { id: string }
    clearSession?: (sessionId: string) => void
    complete?: (scribbleId: string) => void
    extendSession?: (sessionId: string) => void
    tick?: (ms: number) => void
  }
}

function sourceCursorEditor(fallback: unknown): SourceCursorEditor {
  return ((typeof window !== 'undefined' && (window as Window & { __tldraw_editor__?: SourceCursorEditor }).__tldraw_editor__) || fallback || {}) as SourceCursorEditor
}

export function FleetSourceEditorComponent({ shape }: { shape: any }) {
  const editor = useEditor()
  const doc = useContext(ProjectContext)
  const styleVars = useFleetStyleVars()
  const useVim = useSyncExternalStore(subscribeVimMode, getVimMode)
  const motion = useSyncExternalStore(subscribePref, () => getPref('source-editor-motion'))
  const followSource = motion === 'follow'
  const motionRef = useRef(motion)
  motionRef.current = motion
  const saveTrigger = useSyncExternalStore(subscribePref, () => getPref('source-save-trigger'))
  const saveTriggerRef = useRef(saveTrigger)
  saveTriggerRef.current = saveTrigger
  // The settings view's other choices, so its radios redraw when they change.
  useSyncExternalStore(subscribePref, () => getPref('source-click-target'))
  const lastReaderKeyRef = useRef<string | null>(null)
  const lastReaderPartsRef = useRef<{ camera: string; fragments: Map<string, string> } | null>(null)
  // Follow off: where the deck is, and which lines the editor shows.
  const [deckAnchor, setDeckAnchor] = useState<{ file: string; line: number | null; title: string | null } | null>(null)
  const [editorLines, setEditorLines] = useState<{ first: number; last: number; cursor: number } | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  // How far, in the shape's own pixels, its right edge runs past the window.
  // The button panel and the status line's offers sit at that edge, so they
  // move in by this much rather than sit off-screen.
  const [offscreenRight, setOffscreenRight] = useState(0)
  // A Cmd-click that names another file waits here for that file to load.
  const pendingJumpRef = useRef<SourceJump | null>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const cmHostRef = useRef<HTMLDivElement>(null)
  const cmViewRef = useRef<EditorView | null>(null)
  // The editor selection "Extract to outline" would take (TeX sources only).
  const [outlineSelection, setOutlineSelection] = useState<OutlineSelectionSpan | null>(null)
  const [outlineExtractError, setOutlineExtractError] = useState('')
  const readingCompartment = useRef(new Compartment())
  const readingExtensionRef = useRef<Extension>([])
  const incomingEditabilityRef = useRef(new Compartment())
  const sourceLoadGenerationRef = useRef(0)
  const secondaryCmHostRef = useRef<HTMLDivElement>(null)
  const secondaryCmViewRef = useRef<EditorView | null>(null)
  const cmKeydownCleanupRef = useRef<(() => void) | null>(null)
  const cmPanelCleanupRef = useRef<(() => void) | null>(null)
  const writeTimerRef = useRef<number | null>(null)
  const secondaryWriteTimerRef = useRef<number | null>(null)
  const saveSeqRef = useRef(0)
  const secondarySaveSeqRef = useRef(0)
  const [file, setFile] = useState(() => normalizeFile(shape.props.file))
  const fileRef = useRef(file)
  fileRef.current = file
  const isQmd = /\.qmd$/i.test(file || '')
  const initialFaceState = useMemo(() => readPersistedQmdFaceState(doc?.projectName, file), [doc?.projectName, file])
  const [qmdFace, setQmdFace] = useState<QmdEditorFace>(initialFaceState.face)
  const [outlineDepth, setOutlineDepth] = useState<OutlineFoldDepth>(initialFaceState.outlineDepth)
  const [trackFocus, setTrackFocus] = useState<TrackFocus | null>(null)
  const [previewDepth, setPreviewDepth] = useState<PreviewOutlineDepth>(initialFaceState.previewDepth)
  const [previewNotes, setPreviewNotes] = useState<boolean>(initialFaceState.previewNotes)
  const [previewPictures, setPreviewPictures] = useState<boolean>(initialFaceState.previewPictures)
  const [prevEditFace, setPrevEditFace] = useState<'raw' | 'outline'>(initialFaceState.prevEditFace)
  const [previewSourceText, setPreviewSourceText] = useState('')
  const [previewActiveLine, setPreviewActiveLine] = useState<number>(() => Math.max(1, Number(shape.props.line || 1)))
  const [lockNotice, setLockNotice] = useState<string | null>(null)
  const lockNoticeTimerRef = useRef<number | null>(null)
  const [laserAlpha, setLaserAlpha] = useState(() => readLaserAlpha())
  const laserAlphaRef = useRef(laserAlpha)
  laserAlphaRef.current = laserAlpha
  const qmdFaceRef = useRef(qmdFace)
  qmdFaceRef.current = qmdFace
  const outlineDepthRef = useRef(outlineDepth)
  outlineDepthRef.current = outlineDepth
  const outlineNotesRef = useRef(previewNotes)
  useEffect(() => { outlineNotesRef.current = previewNotes }, [previewNotes])
  const projectMacros = useProjectPreambleMacros(doc?.projectName || '')

  const showLockNotice = (msg: string) => {
    setLockNotice(msg)
    if (lockNoticeTimerRef.current !== null) window.clearTimeout(lockNoticeTimerRef.current)
    lockNoticeTimerRef.current = window.setTimeout(() => {
      lockNoticeTimerRef.current = null
      setLockNotice(null)
    }, 3200)
  }
  useEffect(() => () => {
    if (lockNoticeTimerRef.current !== null) window.clearTimeout(lockNoticeTimerRef.current)
  }, [])

  useEffect(() => {
    const hydrated = readPersistedQmdFaceState(doc?.projectName, file)
    setQmdFace(hydrated.face)
    setOutlineDepth(hydrated.outlineDepth)
    setPreviewDepth(hydrated.previewDepth)
    setPreviewNotes(hydrated.previewNotes)
    setPreviewPictures(hydrated.previewPictures)
    setPrevEditFace(hydrated.prevEditFace)
  }, [doc?.projectName, file])

  useEffect(() => {
    if (!isQmd) return
    writePersistedQmdFaceState(doc?.projectName, file, {
      face: qmdFace,
      outlineDepth,
      previewDepth,
      previewNotes,
      previewPictures,
      prevEditFace,
    })
  }, [isQmd, doc?.projectName, file, qmdFace, outlineDepth, previewDepth, previewNotes, previewPictures, prevEditFace])
  const [documentVersions, setDocumentVersions] = useState<DocumentVersion[]>([])
  const [activeDocumentVersion, setActiveDocumentVersion] = useState<DocumentVersion | null>(null)
  const [versionPickerBusy, setVersionPickerBusy] = useState(false)
  const [sourceSplit, setSourceSplit] = useState<SourceSplit | null>(null)
  const [trackedAnchor, setTrackedAnchor] = useState(() => ({
    file: normalizeFile(shape.props.file),
    line: Math.max(1, Number(shape.props.line || 1)),
    page: 0,
    anchored: true,
  } as TrackedSourceAnchor))
  const trackedAnchorRef = useRef(trackedAnchor)
  const sourceScrollUntilRef = useRef(0)
  const followedSlideRef = useRef<string | null>(null)
  const sourceScrollRafRef = useRef<number | null>(null)
  const sourceDrivenPositionRef = useRef<string | null>(null)
  const [vimMode, setVimModeState] = useState('normal')
  const [status, setStatus] = useState<'loading' | 'ready' | 'dirty' | 'syncing' | 'synced' | 'error'>('loading')
  const [statusText, setStatusText] = useState('Loading source...')
  const [sourceConnectionNotice, setSourceConnectionNotice] = useState('')
  const sourceErrorConditionId = useMemo(() => `source-editor:${shape.id}`, [shape.id])
  // Conflicts have a source. `serverConflictFiles` is what the project reports
  // (today: Overleaf's); `heldConflictFile` is the one this editor is holding
  // right now from its own rejected write. They are separate because the project
  // poll replaces its own list wholesale and would otherwise wipe ours. When the
  // server represents conflicts per peer, the second collapses into the first.
  const [serverConflictFiles, setServerConflictFiles] = useState<string[]>([])
  const [heldConflictFile, setHeldConflictFile] = useState<string | null>(null)
  const conflictFiles = useMemo(
    () => (heldConflictFile && !serverConflictFiles.includes(heldConflictFile)
      ? [...serverConflictFiles, heldConflictFile]
      : serverConflictFiles),
    [serverConflictFiles, heldConflictFile],
  )
  const [sourceHasConflictMarkers, setSourceHasConflictMarkers] = useState(false)
  const [conflictMergeActive, setConflictMergeActive] = useState(false)
  // What the notice says about a held conflict: the server's rows for the
  // project, the accepted text a marker-free hold is held against, the editor's
  // text, the marker text behind a merge view and the side it shows, the head a
  // stale-base rejection named, and a tick bumped on each held-conflict status.
  const [serverConflictRows, setServerConflictRows] = useState<ServerConflictRow[]>([])
  const [conflictAccepted, setConflictAccepted] = useState<{ key: string; text: string | null; revision: string | null; error: string | null } | null>(null)
  const [conflictDocText, setConflictDocText] = useState('')
  const [conflictRaw, setConflictRaw] = useState<{ text: string; side: ConflictSide }>({ text: '', side: 'ours' })
  const [conflictRevision, setConflictRevision] = useState<string | null>(null)
  const [conflictHeldTick, setConflictHeldTick] = useState(0)
  const conflictLinesRef = useRef<{ from: number; to: number }[]>([])
  const conflictScrolledRef = useRef<string | null>(null)
  const [choosingIncoming, setChoosingIncoming] = useState(false)
  const statusRef = useRef(status)
  const statusTextRef = useRef(statusText)
  const lookupRef = useRef<LookupData | null>(null)
  const conflictFilesRef = useRef<string[]>([])
  const conflictRawTextRef = useRef('')
  const conflictSideRef = useRef<ConflictSide>('ours')
  const savedTextRef = useRef('')
  const secondarySavedTextRef = useRef('')
  const fullSourceRef = useRef('')
  const secondaryFullSourceRef = useRef('')
  const loadedSourceRevisionRef = useRef<string | null>(null)
  const secondaryLoadedSourceRevisionRef = useRef<string | null>(null)
  const sourceFilesRef = useRef<string[] | null>(null)
  const sourceFilesPromiseRef = useRef<Promise<string[]> | null>(null)
  const projectInfoRef = useRef<any | null>(null)
  const sourceWindowRef = useRef({ startLine: 1, endLine: 1, targetLine: 1, text: '' })
  const vimModeRef = useRef(vimMode)
  const laserSessionRef = useRef<string | null>(null)
  const cursorLaserSeqRef = useRef(0)
  const voiceSessionRef = useRef<{ view: EditorView } | null>(null)
  const voiceApplyingRef = useRef(false)
  const voiceUpdateRef = useRef<((from: number, to: number, text: string) => void) | null>(null)
  const voiceStopRef = useRef<(() => void) | null>(null)
  const queueWriteRef = useRef<((text: string) => void) | null>(null)
  const flushWriteRef = useRef<(() => void) | null>(null)
  // The open file's room socket. A send asked for while it is unreachable is
  // owed to that room (flushOwed), sent when it reconnects, and gone with it.
  const sourceRoomSocketRef = useRef<{ send: (data: string) => boolean; close: () => void; readonly readyState: number; flushOwed: boolean } | null>(null)
  const sourceRoomDisconnectReasonRef = useRef('Source room is not connected')
  // Where reconnecting is now: 'Attempting now.' or the next attempt's time.
  const sourceRoomReconnectRef = useRef('')
  // True only while a collaborator's update is being applied to the Y.Doc, which
  // dispatches it into the editor synchronously.
  const sourceRoomRemoteUpdateRef = useRef(false)

  // One edit, computed by voice.mjs, applied here. This used to carry its own
  // from/to session span and replace all of it with the entire spoken text on
  // every update — the same shape that let finalized words be rewritten in a note.
  if (!voiceUpdateRef.current) {
    voiceUpdateRef.current = (from: number, to: number, text: string) => {
      const session = voiceSessionRef.current
      if (!session) return
      const view = session.view
      const insert = String(text || '')
      const len = view.state.doc.length
      const f = Math.max(0, Math.min(from, len))
      const t = Math.max(f, Math.min(to, len))
      voiceApplyingRef.current = true
      try {
        // The reader's own dictation: typed input, not another editor's edit.
        view.dispatch({ changes: { from: f, to: t, insert }, selection: { anchor: f + insert.length }, userEvent: 'input.type' })
      } finally {
        requestAnimationFrame(() => { voiceApplyingRef.current = false })
      }
    }
  }
  if (!voiceStopRef.current) {
    voiceStopRef.current = () => {
      voiceSessionRef.current = null
    }
  }

  const activateVoiceEditor = (view: EditorView | null, label = 'editor') => {
    if (!getPref('source-editor-voice-target') || !view || view.state.readOnly) return
    voiceSessionRef.current = { view }
    // Vim search owns an input inside this view. Keep that input focused while
    // updating the voice target instead of closing it by refocusing content.
    if (!view.dom.contains(document.activeElement)) view.focus()
    setVoiceAccumulator({
      applyEdit: voiceUpdateRef.current!,
      getCursor: () => voiceSessionRef.current?.view.state.selection.main.head ?? 0,
      onStop: voiceStopRef.current!,
      label,
    })
  }

  useEffect(() => {
    const onUpdate = voiceUpdateRef.current
    const unsubscribe = subscribePref(() => {
      if (!getPref('source-editor-voice-target')) {
        voiceSessionRef.current = null
        if (onUpdate) clearVoiceAccumulator(onUpdate)
      }
    })
    return () => {
      unsubscribe()
      if (onUpdate) clearVoiceAccumulator(onUpdate)
    }
  }, [])

  useEffect(() => { statusRef.current = status }, [status])
  useEffect(() => { statusTextRef.current = statusText }, [statusText])
  useEffect(() => { trackedAnchorRef.current = trackedAnchor }, [trackedAnchor])
  useEffect(() => { vimModeRef.current = vimMode }, [vimMode])
  useEffect(() => {
    conflictFilesRef.current = conflictFiles
    // A hold can arrive without a document transaction. Start its notice with
    // the current buffer, then keep it current only while the hold is active.
    if (conflictFiles.includes(normalizeFile(file))) setConflictDocText(fullSourceRef.current)
  }, [conflictFiles, file])
  useEffect(() => {
    if (status !== 'error' && !sourceConnectionNotice) {
      clearChromeCondition(sourceErrorConditionId)
      return
    }
    // Transport loss must not replace a rejected save or clear it on reconnect.
    setChromeCondition({
      id: sourceErrorConditionId,
      topic: 'input',
      severity: status === 'error' ? 'error' : 'warning',
      text: status === 'error' ? statusText || 'Source editor failed' : sourceConnectionNotice,
    })
    return () => clearChromeCondition(sourceErrorConditionId)
  }, [sourceErrorConditionId, status, statusText, sourceConnectionNotice])
  useEffect(() => {
    sourceFilesRef.current = null
    sourceFilesPromiseRef.current = null
    setActiveDocumentVersion(null)
  }, [doc?.projectName])

  useEffect(() => {
    if (!doc?.projectName) return
    let cancelled = false
    void fetch(projectApiPath(doc.projectName, '/remotes'))
      .then(async res => {
        if (!res.ok) throw new Error(`remotes ${res.status}`)
        const payload = await res.json()
        const versions: DocumentVersion[] = Array.isArray(payload?.remotes)
          ? payload.remotes.flatMap((remote: any) => Array.isArray(remote?.branches)
              ? remote.branches.flatMap((branch: any) => (
                  typeof remote?.name === 'string'
                  && typeof branch?.name === 'string'
                  && typeof branch?.commit === 'string'
                    ? [{
                        remote: remote.name,
                        branch: branch.name,
                        commit: branch.commit,
                        selected: branch.selected === true,
                        writable: branch.writable === true || remote.writable === true,
                      }]
                    : []
                ))
              : [])
          : []
        if (!cancelled) {
          setDocumentVersions(versions)
          setActiveDocumentVersion(current => current ?? versions.find(version => version.selected) ?? null)
        }
      })
      .catch(() => {
        if (!cancelled) setDocumentVersions([])
      })
    return () => { cancelled = true }
  }, [doc?.projectName])

  const pdfSpansToCanvasMark = (spans: SourceCursorPdfSpan[], sourceLine: number): SourceCursorLaserMark | null => {
    const mainEditor = sourceCursorEditor(editor)
    const strokes: SourceCursorLaserMark['strokes'] = []
    const pageShapes = (mainEditor?.getCurrentPageShapes?.() || [])
      .filter((s) => s?.type === 'svg-page' && typeof s?.props?.pageIndex === 'number')
    for (const span of spans) {
      const pageShape = pageShapes.find((s) => Number(s.props?.pageIndex) + 1 === span.page)
      if (!pageShape) continue
      const bounds = mainEditor.getShapePageBounds?.(pageShape.id)
      const pageX = boundsValue(bounds, 'x')
      const pageY = boundsValue(bounds, 'y')
      const pageW = boundsValue(bounds, 'w')
      const pageH = boundsValue(bounds, 'h')
      if (!pageW || !pageH) continue
      const scaleX = pageW / PDF_WIDTH
      const scaleY = pageH / PDF_HEIGHT
      const x1 = pageX + (span.xStart + SYNCTEX_VIEWBOX_OFFSET) * scaleX
      const x2Raw = pageX + (span.xEnd + SYNCTEX_VIEWBOX_OFFSET) * scaleX
      const minW = 8 * scaleX
      const x2 = Math.abs(x2Raw - x1) < minW ? x1 + minW : x2Raw
      const y = pageY + (span.y + SYNCTEX_VIEWBOX_OFFSET) * scaleY + 4 * scaleY
      strokes.push({
        x1,
        x2,
        y1: y,
        y2: y,
      })
    }
    if (strokes.length === 0) return null
    return { strokes, line: sourceLine }
  }

  // An outline around the rendered element each page shows for the line.
  const htmlElementsToCanvasMark = (sourceFile: string, sourceLine: number): SourceCursorLaserMark | null => {
    const strokes: SourceCursorLaserMark['strokes'] = []
    for (const { shape } of htmlPagesShowingFile(sourceFile)) {
      const box = htmlRenderedElementForSourceLine(shape, sourceFile, sourceLine)
      if (!box) continue
      const pad = 3
      const x1 = box.x - pad, y1 = box.y - pad, x2 = box.x + box.w + pad, y2 = box.y + box.h + pad
      strokes.push({ x1, y1, x2, y2: y1, start: true }, { x1: x2, y1, x2, y2 }, { x1: x2, y1: y2, x2: x1, y2 }, { x1, y1: y2, x2: x1, y2: y1 })
    }
    return strokes.length ? { strokes, line: sourceLine } : null
  }

  const computeCursorLaserMark = async (sourceFile: string, sourceLine: number, sourceColumn: number, seq: number) => {
    if (!doc?.projectName) return null
    const res = await fetch(projectApiPath(doc.projectName, '/source-cursor'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file: sourceFile, line: sourceLine, column: sourceColumn }),
    })
    if (seq !== cursorLaserSeqRef.current) return null
    if (!res.ok) return null
    const payload = await res.json()
    if (!Array.isArray(payload?.pdfSpans)) return null
    return pdfSpansToCanvasMark(payload.pdfSpans, sourceLine)
  }

  const clearCursorLaser = () => {
    const mainEditor = sourceCursorEditor(editor)
    const sessionId = laserSessionRef.current
    if (!sessionId) return
    laserSessionRef.current = null
    try {
      mainEditor?.scribbles?.clearSession?.(sessionId)
      mainEditor?.scribbles?.tick?.(16)
    } catch {
      laserSessionRef.current = null
    }
  }

  const emitCursorLaser = (mark: SourceCursorLaserMark | null) => {
    const mainEditor = sourceCursorEditor(editor)
    clearCursorLaser()
    const alpha = laserAlphaRef.current
    if (!mainEditor?.scribbles || !mark || !(alpha > 0)) return
    try {
      const sessionId = mainEditor.scribbles.startSession({
        selfConsume: false,
        idleTimeoutMs: 5000,
        fadeMode: 'grouped',
        fadeEasing: 'ease-in',
        fadeDurationMs: 900,
      })
      for (const points of cursorLaserPoints(mark.strokes)) {
        const scribble = mainEditor.scribbles.addScribbleToSession(sessionId, {
          color: 'laser', opacity: alpha, size: 6, taper: false, points,
        })
        mainEditor.scribbles.complete?.(scribble.id)
      }
      mainEditor.scribbles.tick?.(16)
      mainEditor.scribbles.extendSession?.(sessionId)
      laserSessionRef.current = sessionId
    } catch {
      clearCursorLaser()
    }
  }

  const updateCursorLaserFromView = (view: EditorView) => {
    try {
      const target = sourceCursorLaserTarget(trackedAnchorRef.current, file)
      const seq = cursorLaserSeqRef.current + 1
      cursorLaserSeqRef.current = seq
      if (!target) {
        clearCursorLaser()
        return
      }
      const docLine = view.state.doc.lineAt(view.state.selection.main.head)
      const sourceLine = docLine.number
      const sourceColumn = view.state.selection.main.head - docLine.from
      if (target === 'html') {
        emitCursorLaser(htmlElementsToCanvasMark(file, sourceLine))
        return
      }
      void computeCursorLaserMark(file, sourceLine, sourceColumn, seq)
        .then(mark => {
          if (seq === cursorLaserSeqRef.current) emitCursorLaser(mark)
        })
        .catch(() => {
          if (seq === cursorLaserSeqRef.current) clearCursorLaser()
        })
    } catch {
      clearCursorLaser()
    }
  }

  useEffect(() => {
    return () => clearCursorLaser()
  }, [])

  // The laser's other direction: the rendered element under the reader's
  // pointer marks its source block in the editor. Read from the canvas pointer
  // where a page lets the canvas take it, and from inside the page's frame
  // where the frame takes it itself.
  useEffect(() => {
    if (typeof window === 'undefined') return
    let frame: number | null = null
    let pending: (() => HtmlSourceBlock | null) | null = null
    let pointedActive = false
    const attached = new Map<Document, () => void>()
    const apply = (block: HtmlSourceBlock | null) => {
      const ours = !!block && normalizeFile(block.file) === normalizeFile(fileRef.current)
      pointedActive = ours
      showPointedBlock(cmViewRef.current, ours ? { from: block!.startLine, to: block!.endLine } : null)
    }
    const schedule = (read: () => HtmlSourceBlock | null) => {
      pending = read
      if (frame !== null) return
      frame = requestAnimationFrame(() => {
        frame = null
        const next = pending
        pending = null
        if (next) apply(next())
      })
    }
    const onCanvasPointer = (event: PointerEvent) => {
      const mode = classifyCanvasPointerForSourceTrack(event, containerRef.current)
      if (mode === 'ignore') return
      if (mode === 'clear') {
        if (pointedActive) schedule(() => null)
        return
      }
      if (!cmViewRef.current) return
      const mainEditor = (window as Window & { __tldraw_editor__?: { screenToPage?: (p: { x: number; y: number }) => { x: number; y: number } } }).__tldraw_editor__
      if (!mainEditor?.screenToPage) return
      const { clientX, clientY } = event
      schedule(() => {
        const point = mainEditor.screenToPage!({ x: clientX, y: clientY })
        for (const { shape } of htmlPagesShowingFile(fileRef.current)) {
          const block = htmlSourceBlockAtCanvasPoint(shape, point)
          if (block) return block
        }
        return null
      })
    }
    const attach = () => {
      const live = new Set<Document>()
      for (const { doc, pageFile } of htmlPagesShowingFile(fileRef.current)) {
        live.add(doc)
        if (attached.has(doc)) continue
        const onMove = (event: Event) => schedule(() => htmlSourceBlockOfTarget(event.target as Element, pageFile))
        const onLeave = () => schedule(() => null)
        doc.addEventListener('pointermove', onMove, { passive: true })
        doc.addEventListener('pointerleave', onLeave)
        attached.set(doc, () => {
          doc.removeEventListener('pointermove', onMove)
          doc.removeEventListener('pointerleave', onLeave)
        })
      }
      for (const [doc, detach] of attached) {
        if (!live.has(doc)) { detach(); attached.delete(doc) }
      }
    }
    attach()
    // Frames load and are replaced on rebuilds; a new document is picked up here.
    const interval = window.setInterval(attach, 1000)
    window.addEventListener('pointermove', onCanvasPointer, { capture: true, passive: true })
    return () => {
      window.clearInterval(interval)
      window.removeEventListener('pointermove', onCanvasPointer, { capture: true })
      if (frame !== null) cancelAnimationFrame(frame)
      for (const detach of attached.values()) detach()
      attached.clear()
    }
  }, [])

  useEffect(() => registerBrowserSourceEditor({
    projectName: () => doc?.projectName || null,
    onScreen: () => {
      const el = containerRef.current
      if (!el || !el.getClientRects().length) return false
      const rect = el.getBoundingClientRect()
      return rect.right > 0 && rect.bottom > 0 && rect.left < window.innerWidth && rect.top < window.innerHeight
        && getComputedStyle(el).visibility !== 'hidden'
    },
    jump: (target) => {
      const targetFile = normalizeFile(target.file)
      const view = cmViewRef.current
      if (view && targetFile === normalizeFile(file)) {
        placeCursor(view, target)
        return
      }
      pendingJumpRef.current = { ...target, file: targetFile }
      setFile(targetFile)
    },
  }), [doc?.projectName, file])

  useEffect(() => {
    const measure = () => {
      const el = containerRef.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      const scale = rect.width / (el.offsetWidth || rect.width || 1)
      const past = Math.max(0, Math.min(rect.right - window.innerWidth, rect.width - 48))
      const next = Math.round(past / (scale || 1))
      setOffscreenRight(prev => (Math.abs(prev - next) < 4 ? prev : next))
    }
    // Measured when something that can move the panel happens: the main
    // canvas's camera, this panel's own size, the window. Nothing at rest.
    let frame: number | null = null
    const schedule = () => {
      if (frame !== null) return
      frame = requestAnimationFrame(() => { frame = null; measure() })
    }
    measure()
    const mainEditor = typeof window === 'undefined' ? undefined
      : (window as Window & { __tldraw_editor__?: { store?: { listen: (fn: () => void, filter: { scope: 'session'; source: 'all' }) => () => void } } }).__tldraw_editor__
    const unlisten = mainEditor?.store?.listen(schedule, { scope: 'session', source: 'all' })
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule)
    if (containerRef.current) resize?.observe(containerRef.current)
    window.addEventListener('resize', schedule)
    return () => {
      if (frame !== null) cancelAnimationFrame(frame)
      unlisten?.()
      resize?.disconnect()
      window.removeEventListener('resize', schedule)
    }
  }, [])

  useEffect(() => {
    lastReaderKeyRef.current = null; lastReaderPartsRef.current = null
    if (motion !== 'follow' && cmViewRef.current) noteEditorLines(cmViewRef.current)
    if (motion === 'follow') setDeckAnchor(null)
  }, [motion])

  useEffect(() => {
    sourceDrivenPositionRef.current = null
    sourceScrollUntilRef.current = 0
    return () => {
      if (sourceScrollRafRef.current !== null) cancelAnimationFrame(sourceScrollRafRef.current)
    }
  }, [doc?.projectName, file, activeDocumentVersion])

  useEffect(() => {
    if (!doc?.projectName) return
    let cancelled = false
    async function resolveFile() {
      if (shape.props.file) {
        setFile(normalizeFile(shape.props.file))
        return
      }
      try {
        const res = await fetch(projectApiPath(doc!.projectName, ''))
        if (!res.ok) throw new Error(`project ${res.status}`)
        const info = await res.json()
        projectInfoRef.current = info
        // The paper the last build made, else the project's first declared root.
        const nextFile = normalizeFile(info?.targets?.[0]?.mainFile || firstDeclaredRootPath(info) || 'main.tex')
        if (cancelled) return
        setFile(nextFile)
        setTrackedAnchor(prev => ({ ...prev, file: nextFile }))
        editor.updateShape({
          id: shape.id,
          type: 'fleet-source-editor' as any,
          props: { file: nextFile, title: nextFile },
        })
      } catch {
        if (!cancelled) {
          setFile('main.tex')
          setTrackedAnchor(prev => ({ ...prev, file: 'main.tex' }))
        }
      }
    }
    resolveFile()
    return () => { cancelled = true }
  }, [doc?.projectName, editor, shape.id, shape.props.file])

  useEffect(() => {
    if (!doc?.projectName) return
    let cancelled = false
    async function loadProjectConflictState() {
      try {
        const res = await fetch(projectApiPath(doc!.projectName, ''))
        if (!res.ok) throw new Error(`project ${res.status}`)
        const info = await res.json()
        projectInfoRef.current = info
        if (cancelled) return
        const files = Array.isArray(info?.sourceSyncConflicts)
          ? info.sourceSyncConflicts.map((conflict: any) => conflict?.file).filter(Boolean).map(normalizeFile)
          : []
        setServerConflictFiles(files)
        setServerConflictRows(Array.isArray(info?.sourceSyncConflicts) ? info.sourceSyncConflicts : [])
        setHeldConflictFile((held) => {
          const normalizedCurrent = normalizeFile(file)
          if (files.includes(normalizedCurrent)) return normalizedCurrent
          return held
        })
      } catch {
        if (!cancelled) setServerConflictFiles([])
      }
    }
    void loadProjectConflictState()
    const interval = window.setInterval(loadProjectConflictState, 5000)
    return () => {
      cancelled = true
      window.clearInterval(interval)
    }
  }, [doc?.projectName, file])

  useEffect(() => {
    if (!doc?.projectName) return
    let cancelled = false
    let lookup: LookupData | null = null
    void loadLookup(doc.projectName).then((data) => {
      lookup = data
      lookupRef.current = data
      if (!cancelled) scheduler.onFrameChange()
    })
    const currentMainEditor = () =>
      (typeof window !== 'undefined' && (window as Window & { __tldraw_editor__?: typeof editor }).__tldraw_editor__) || editor
    const track = () => {
      if (cancelled) return
      const mainEditor = (typeof window !== 'undefined' && (window as any).__tldraw_editor__) || editor
      const readerKey = readerPositionKey(mainEditor)
      // Nothing changed, or only a rebuild, a re-measure, an edit arriving.
      if (readerKey === lastReaderKeyRef.current) return
      // What changed, and whose it was: a camera the app set (a deck holding
      // its slide still) or fragments a slide hover stepped are the app's;
      // anything else is the reader's, even in the same tick.
      const camera = mainEditor.getCamera?.()
      const parts = { camera: camera ? cameraKeyOf(camera) : '', fragments: deckFragmentsByShape(mainEditor) }
      const seen = lastReaderPartsRef.current
      const readerMoved = !seen
        || (parts.camera !== seen.camera && !(camera && cameraIsAppMade(mainEditor, camera)))
        || [...parts.fragments].some(([id, key]) => seen.fragments.get(id) !== key)
      if (!readerMoved) {
        lastReaderKeyRef.current = readerKey
        lastReaderPartsRef.current = parts
        return
      }
      const noteSeen = () => { lastReaderKeyRef.current = readerKey; lastReaderPartsRef.current = parts }
      if (motionRef.current !== 'follow') {
        // Nothing moves; just note where the deck is, for the cue to rejoin.
        const at = htmlSourceAnchorForViewport(mainEditor) || sourceAnchorForViewport(mainEditor, lookup)
        noteSeen()
        setDeckAnchor(at?.anchored
          ? { file: normalizeFile(at.file), line: at.line, title: placeTitleForSourceLine(at.file, at.line, fullSourceRef.current) }
          : null)
        return
      }
      // While the person types, their place in the editor is theirs. Whatever
      // the deck did meanwhile is absorbed, not replayed when they stop.
      if (cmViewRef.current?.hasFocus || statusRef.current === 'dirty' || statusRef.current === 'syncing'
        || Date.now() < sourceScrollUntilRef.current) {
        noteSeen()
        return
      }
      if (sourceDrivenPositionRef.current === readerKey) return
      sourceDrivenPositionRef.current = null
      const next = sourceAnchorForViewport(mainEditor, lookup) || htmlSourceAnchorForViewport(mainEditor)
      if (!next) return
      noteSeen()
      setSourceSplit(next.source === 'synctex' && next.anchored ? sourceSplitForAnchor(lookup, next) : null)
      setTrackedAnchor(prev => {
        const nextLine = next.anchored ? next.line : null
        const resolved = { file: next.file, line: nextLine, source: next.source, anchored: next.anchored,
          shapeId: 'shapeId' in next ? next.shapeId : undefined }
        const threshold = next.source === 'html-page' ? 1 : SOURCE_TRACK_LINE_THRESHOLD
        if (shouldReuseTrackedSourceAnchor(prev, resolved, threshold)) return prev
        return { ...resolved, page: next.page }
      })
    }
    const scheduler = createSourceCameraTrackScheduler({
      getCameraKey: () => {
        const camera = currentMainEditor()?.getCamera?.()
        return camera ? cameraKeyOf(camera) : ''
      },
      isAppCameraMove: () => {
        const mainEditor = currentMainEditor()
        const camera = mainEditor?.getCamera?.()
        return !!(camera && cameraIsAppMade(mainEditor, camera))
      },
      getSeenParts: () => (lastReaderKeyRef.current !== null ? lastReaderPartsRef.current : null),
      noteAppCameraMove: (cameraKey, fragments) => {
        lastReaderPartsRef.current = { camera: cameraKey, fragments }
        lastReaderKeyRef.current = readerPositionKey(currentMainEditor())
      },
      runTrack: track,
    })
    // Camera changes already arrive through the store. Fragment steps and
    // loaded HTML anchors arrive from the registered document frame itself.
    const onFrameChange = (event: MessageEvent) => {
      if (!['tlda-fragment-state', 'tlda-slide-ready', 'tlda-headings', 'tlda-deck-extent'].includes(event.data?.type)) return
      const frame = htmlIframeElements.get(event.data?.shapeId)
      if (!frame?.contentWindow || event.source !== frame.contentWindow) return
      scheduler.onFrameChange()
    }
    window.addEventListener('message', onFrameChange)
    const unsubscribe = currentMainEditor()?.store?.listen?.(() => scheduler.onStoreChange(), { source: 'all', scope: 'all' }) || undefined
    const raf = window.requestAnimationFrame(track)
    return () => {
      cancelled = true
      scheduler.dispose()
      window.removeEventListener('message', onFrameChange)
      window.cancelAnimationFrame(raf)
      if (typeof unsubscribe === 'function') unsubscribe()
    }
  }, [doc?.projectName, editor])

  useEffect(() => {
    return () => {
      if (writeTimerRef.current) window.clearTimeout(writeTimerRef.current)
      if (secondaryWriteTimerRef.current) window.clearTimeout(secondaryWriteTimerRef.current)
    }
  }, [])

  const loadSourceFiles = async () => {
    if (!doc?.projectName) return []
    if (sourceFilesRef.current) return sourceFilesRef.current
    if (!sourceFilesPromiseRef.current) {
      sourceFilesPromiseRef.current = fetch(projectApiPath(doc.projectName, '/files'))
        .then(async (res) => {
          if (!res.ok) throw new Error(`files ${res.status}`)
          const payload = await res.json()
          const files = Array.isArray(payload?.files) ? payload.files.map(normalizeFile) : []
          sourceFilesRef.current = files
          return files
        })
        .catch(() => {
          sourceFilesRef.current = []
          return []
        })
    }
    return sourceFilesPromiseRef.current
  }

  const resolveSourceFilePath = async (sourceFile: string) => {
    const normalized = normalizeFile(sourceFile)
    // Document roots and include anchors already supply project-relative paths.
    // Do not block opening one on the whole project's document inventory.
    if (normalized.includes('/')) return normalized
    const files = await loadSourceFiles()
    if (files.includes(normalized)) return normalized
    const base = basename(normalized)
    const matches = files.filter(candidate => basename(candidate) === base)
    return matches.length === 1 ? matches[0] : normalized
  }

  const writeSourceFile = async (sourceFile: string, nextFullText: string, expectedRevision: string | null, resolveHeld?: 'accepted') => {
    if (!doc?.projectName || !sourceFile) return null
    const sourcePath = await resolveSourceFilePath(sourceFile)
    if (!projectInfoRef.current) {
      const infoRes = await fetch(projectApiPath(doc.projectName, ''))
      if (infoRes.ok) projectInfoRef.current = await infoRes.json()
    }
    const manifestPaths = [...await loadSourceFiles(), sourcePath]
    const projectInfo = projectInfoRef.current || {}
    const sourceManifest = normalizeSourceManifest(manifestPaths, {
      ...projectInfo,
      referencedRoots: referencedRootsFromPaths(projectInfo.referencedSourcePaths, manifestPaths),
    })
    // The JSON accept carrier. A browser has no repository and no git objects,
    // so it cannot propose a bundle — it hands over the bytes and the server
    // writes the blob. Only the changed file travels: every other path in the
    // manifest is carried forward by reference from the current revision, which
    // is what keeps an edit's payload the size of the edit.
    const res = await fetch(projectApiPath(doc.projectName, '/source-room/files'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        files: [{ path: sourcePath, content: nextFullText }],
        sourceManifest,
        editedBy: browserEditedBy(shape.props.userId || shape.props.deviceId || 'fleet-source-editor'),
        expectedRevision,
        ...(resolveHeld ? { resolveHeld } : {}),
      }),
    })
    const payload = await res.json().catch(() => ({}))
    if (!res.ok || payload?.ok === false) {
      // A stale-base rejection already carries a real three-way merge for every
      // file — the server ran `git merge-file -p`. Hand this file's conflicted
      // text back so the editor can put the markers in front of the person
      // instead of showing them "Sync failed".
      const merged = conflictedTextFor(payload, sourcePath)
      if (merged !== null) {
        const conflict = new Error('Conflict — resolve the markers, then it syncs') as Error & {
          conflictText?: string
          sourceRevision?: string
        }
        conflict.conflictText = merged
        // The head we were refused against, which becomes this editor's
        // `expectedRevision` for the resolved write. The carrier returns it at
        // the top level; the old route nested it under `authority`. Read the
        // wrong one and it is `undefined`, the editor keeps the stale revision
        // it already had, and the resolved write is refused for the same reason
        // as the first — a conflict a person cannot get out of by resolving it.
        conflict.sourceRevision = payload?.currentRevision
        throw conflict
      }
      throw new Error(payload?.error || `sync ${res.status}`)
    }
    return payload
  }

  const trackedAnchorStatusText = (sourceWindow: { targetLine: number }) => {
    const anchor = trackedAnchorRef.current
    if (!anchor.anchored || anchor.line == null) return 'Unanchored'
    const pageText = anchor.page ? ` p${anchor.page}` : ''
    return `${lineStatusText(file, sourceWindow)}${pageText}`
  }

  const writeSource = async (nextFullText: string, seq: number) => {
    if (!doc?.projectName || !file) return
    // A reopened room initializes this ref from its retained draft, which can
    // still be held. An explicit conflict choice must reach the pinned write.
    if (nextFullText === savedTextRef.current && !conflictFiles.includes(normalizeFile(file))) {
      setStatus('ready')
      setStatusText(trackedAnchorStatusText(sourceWindowRef.current))
      return
    }
    setStatus('syncing')
    setStatusText('Syncing...')
    try {
      const payload = await writeSourceFile(file, nextFullText, loadedSourceRevisionRef.current)
      if (seq !== saveSeqRef.current) return
      // The write landed, so whatever this editor was holding is resolved.
      setHeldConflictFile((held) => (held === normalizeFile(file) ? null : held))
      conflictRawTextRef.current = ''
      setConflictRaw((raw) => ({ ...raw, text: '' }))
      savedTextRef.current = nextFullText
      fullSourceRef.current = nextFullText
      if (typeof payload?.sourceRevision === 'string') loadedSourceRevisionRef.current = payload.sourceRevision
      setSourceHasConflictMarkers(hasConflictMarkers(nextFullText))
      sourceWindowRef.current = sourceWindowForText(nextFullText, sourceWindowRef.current.targetLine)
      setStatus('synced')
      // This said 'Synced; build queued' when `postAcceptEffects` named a build,
      // and it could not since `ef85eceb7` "Delete parallel server source
      // authority" (2026-08-20) removed the route that returned the field. Two
      // consumers, no producer — so the condition was always false and the
      // person editing was told 'Synced' whether or not a build followed.
      //
      // Its own comment predicted this exactly, which is why it is deleted
      // rather than left: a branch that cannot be true reads as a thing that
      // reports, and the next person to wonder whether their save built will
      // trust it the way three of us trusted the CLI's equivalent.
      setStatusText('Synced')
    } catch (err: any) {
      // The sequence guard decides whether this response may touch the BUFFER.
      // It must not decide whether the person is told the save failed.
      //
      // It used to be one `return` covering both, so typing a single character
      // while a save was in flight discarded the server's refusal along with the
      // rest of the response — and nothing then updated the status, which had
      // been set to 'Syncing...' on the way out and stayed there. The write did
      // not land, and the editor said it was syncing. You close the tab believing
      // your writing went up.
      //
      // Not being told what changed costs a stale read, which you find out about.
      // Not being told you were REFUSED costs the writing.
      const superseded = seq !== saveSeqRef.current
      // A conflict is not an error to report — it is work to do. Put the merged
      // text with its git markers into the buffer; that lights the resolve UI
      // that already exists, and the write stays held until it is resolved.
      if (typeof err?.conflictText === 'string') {
        // Superseded: say so, and do not load the merge. The person has typed
        // since, and replacing their buffer with the server's three-way merge
        // would take those keystrokes away — which is the one thing worse than
        // the silence being fixed here. The next save carries the conflict again.
        if (superseded) {
          setStatus('dirty')
          setStatusText('Not saved — this file changed elsewhere')
          return
        }
        if (typeof err?.sourceRevision === 'string') loadedSourceRevisionRef.current = err.sourceRevision
        setConflictRevision(typeof err?.sourceRevision === 'string' ? err.sourceRevision : null)
        loadConflictIntoEditor(err.conflictText)
        setStatus('dirty')
        setStatusText('Conflict — resolve the markers, then it syncs')
        return
      }
      setStatus('error')
      setStatusText(err?.message || 'Sync failed')
    }
  }

  // Replace the buffer with the server's three-way merge. Not an edit of the
  // person's text: their side is inside the markers, and resolving is how they
  // get it back. `conflictFiles` is what stops the next write from firing.
  const loadConflictIntoEditor = (conflictText: string) => {
    fullSourceRef.current = conflictText
    conflictRawTextRef.current = conflictText
    setConflictRaw((raw) => ({ ...raw, text: conflictText }))
    setSourceHasConflictMarkers(true)
    const conflictFile = normalizeFile(file)
    // The CodeMirror dispatch below runs its update listener synchronously,
    // before React commits heldConflictFile. Put the same fact in the listener's
    // ref first so conflict text cannot be queued as an ordinary save.
    if (!conflictFilesRef.current.includes(conflictFile)) {
      conflictFilesRef.current = [...conflictFilesRef.current, conflictFile]
    }
    setHeldConflictFile(conflictFile)
    const view = cmViewRef.current
    if (!view) return
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: conflictText } })
  }

  // Writes are checkpoints, not a stream. Typing arms the idle boundary; the
  // click-out and leave-insert-mode boundaries flush it immediately.
  const showSourceRoomDisconnected = () => {
    setSourceConnectionNotice(`Not connected — new edits remain in this editor until it reconnects. ${sourceRoomDisconnectReasonRef.current}. ${sourceRoomReconnectRef.current}`.trim())
  }
  const flushSourceRoom = () => {
    const room = sourceRoomSocketRef.current
    if (!room?.send(JSON.stringify({ type: 'flush' }))) {
      if (room) room.flushOwed = true
      showSourceRoomDisconnected()
      return
    }
    room.flushOwed = false
    setStatus('syncing')
    setStatusText('Syncing...')
  }
  const queueWrite = () => {
    saveSeqRef.current += 1
    if (writeTimerRef.current) window.clearTimeout(writeTimerRef.current)
    const pause = saveTriggerRef.current === 'pause'
    if (statusRef.current !== 'dirty') setStatus('dirty')
    const message = pause ? 'Sync pending...' : 'Not sent for a build yet'
    if (statusTextRef.current !== message) setStatusText(message)
    if (sourceRoomSocketRef.current?.readyState !== WebSocket.OPEN) showSourceRoomDisconnected()
    // Without the pause trigger the write waits, armed, for a boundary.
    writeTimerRef.current = pause
      ? window.setTimeout(() => {
          writeTimerRef.current = null
          flushSourceRoom()
        }, idleWriteMs())
      : HELD_WRITE
  }
  queueWriteRef.current = queueWrite

  // A boundary was reached — commit now instead of waiting out the idle timer.
  const flushWrite = () => {
    if (!writeTimerRef.current) return
    window.clearTimeout(writeTimerRef.current)
    writeTimerRef.current = null
    const text = fullSourceRef.current
    if (text === undefined) return
    saveSeqRef.current += 1
    flushSourceRoom()
  }
  flushWriteRef.current = flushWrite

  const queueSecondaryWrite = (sourceFile: string, text: string) => {
    secondarySaveSeqRef.current += 1
    const seq = secondarySaveSeqRef.current
    if (secondaryWriteTimerRef.current) window.clearTimeout(secondaryWriteTimerRef.current)
    secondaryWriteTimerRef.current = window.setTimeout(() => {
      secondaryWriteTimerRef.current = null
      void writeSourceFile(sourceFile, text, secondaryLoadedSourceRevisionRef.current)
        .then((payload) => {
          if (seq !== secondarySaveSeqRef.current) return
          secondarySavedTextRef.current = text
          secondaryFullSourceRef.current = text
          if (typeof payload?.sourceRevision === 'string') secondaryLoadedSourceRevisionRef.current = payload.sourceRevision
        })
        .catch((err: any) => {
          if (seq !== secondarySaveSeqRef.current) return
          if (typeof err?.sourceRevision === 'string') secondaryLoadedSourceRevisionRef.current = err.sourceRevision
          setStatus('error')
          setStatusText(`${sourceFile}: ${err?.message || 'Sync failed'}`)
        })
    }, idleWriteMs())
  }

  const runEditorUndoRedo = (view: EditorView, redoRequested: boolean) => {
    if (useVim) {
      const cm = getCM(view)
      if (!cm) return false
      vimUndoRedoKeepingMode((key) => Vim.handleKey(cm, key, 'user'), vimModeRef.current === 'insert', redoRequested, viewSelectionGuard(view))
      const currentText = view.state.doc.toString()
      fullSourceRef.current = currentText
      setSourceHasConflictMarkers(hasConflictMarkers(currentText))
      return true
    }

    const didRun = redoRequested ? redo(view) : undo(view)
    if (!didRun) return false
    const currentText = view.state.doc.toString()
    fullSourceRef.current = currentText
    setSourceHasConflictMarkers(hasConflictMarkers(currentText))
    return true
  }

  // A fold is the app changing the layout, not the reader scrolling: close
  // the wheel window and drop any queued follow, so nothing the fold scrolls
  // is followed. The reader's next wheel opens the window again.
  const cancelFollowForFold = () => {
    sourceScrollUntilRef.current = 0
    if (sourceScrollRafRef.current !== null) {
      cancelAnimationFrame(sourceScrollRafRef.current)
      sourceScrollRafRef.current = null
    }
  }

  useEffect(() => {
    if (!doc?.projectName || !cmHostRef.current || !file) return
    let cancelled = false
    let roomSocket: typeof sourceRoomSocketRef.current = null
    let roomDoc: Y.Doc | null = null

    async function loadSource() {
      sourceLoadGenerationRef.current += 1
      setChoosingIncoming(false)
      if (writeTimerRef.current) window.clearTimeout(writeTimerRef.current)
      writeTimerRef.current = null
      setStatus('loading')
      setStatusText(`Loading ${file}...`)
      setSourceConnectionNotice('')
      try {
        const sourcePath = await resolveSourceFilePath(file)
        if (cancelled || !cmHostRef.current) return
        if (activeDocumentVersion && !activeDocumentVersion.writable) {
          const query = `?revision=${encodeURIComponent(activeDocumentVersion.commit)}`
          const response = await fetch(projectApiPath(doc!.projectName, `/source/${encodeURIComponent(sourcePath)}${query}`))
          if (!response.ok) throw new Error(`source ${response.status}`)
          const text = await response.text()
          if (cancelled || !cmHostRef.current) return

          cmKeydownCleanupRef.current?.()
          cmKeydownCleanupRef.current = null
          cmPanelCleanupRef.current?.()
          cmPanelCleanupRef.current = null
          cmViewRef.current?.destroy()
          fullSourceRef.current = text
          savedTextRef.current = text
          setPreviewSourceText(text)
          loadedSourceRevisionRef.current = response.headers.get('X-TLDA-Source-Revision')
          const sourceWindow = sourceWindowForText(text, Math.max(1, Number(trackedAnchorRef.current.line || shape.props.line || 1)))
          sourceWindowRef.current = sourceWindow
          const view = new EditorView({
            parent: cmHostRef.current,
            state: EditorState.create({
              doc: text,
              extensions: [
                lineNumbers(),
                readingCompartment.current.of([]),
                ...sourceLanguageFor(file),
                quartoLockExtension({
                  enabled: () => /\.qmd$/i.test(fileRef.current),
                  onLockedRefusal: msg => showLockNotice(msg),
                }),
                EditorState.readOnly.of(true),
                EditorView.editable.of(false),
                EditorView.lineWrapping,
                sourceEditorTheme,
                foldStillness(cancelFollowForFold),
              ],
            }),
          })
          cmViewRef.current = view
          foldChunksOnOpen(view, file)
          if (/\.qmd$/i.test(file) && qmdFaceRef.current === 'outline') {
            foldToDepth(view, outlineDepthRef.current, { separateNotes: true, showNotes: outlineNotesRef.current })
          }
          setVimModeState('')
          setStatus('ready')
          setStatusText(`${documentVersionLabel(activeDocumentVersion)} · view only`)
          const targetLine = Math.max(1, Math.min(sourceWindow.targetLine, view.state.doc.lines))
          const line = view.state.doc.line(targetLine)
          view.dispatch({
            selection: { anchor: line.from },
            effects: EditorView.scrollIntoView(line.from, { y: 'center' }),
          })
          return
        }
        const ydoc = new Y.Doc()
        const ytext = ydoc.getText('source')
        roomDoc = ydoc
        let synced = false
        let initialized = false
        let initialBlocked = false
        const handleRoomMessage = (event: MessageEvent) => {
          let message: any
          try { message = JSON.parse(String(event.data)) } catch { return }
          if (message?.type === 'error' && typeof message.message === 'string') {
            setStatus('error')
            setStatusText(message.message)
          } else if (message?.type === 'update' && typeof message.update === 'string') {
            sourceRoomRemoteUpdateRef.current = true
            try {
              Y.applyUpdate(ydoc, base64ToUint8(message.update), 'source-room')
            } finally {
              sourceRoomRemoteUpdateRef.current = false
            }
          } else if (message?.type === 'status') {
            if (typeof message.sourceRevision === 'string') loadedSourceRevisionRef.current = message.sourceRevision
            if (message.status === 'synced' || message.status === 'queued') {
              initialBlocked = false
              savedTextRef.current = ytext.toString()
              setHeldConflictFile((held) => (held === normalizeFile(file) ? null : held))
              setServerConflictFiles((prev) => prev.filter((candidate) => candidate !== normalizeFile(file)))
              // An armed write is text the room has not been sent; the room
              // announcing what it holds does not acknowledge it.
              if (writeTimerRef.current) {
                setStatus('dirty')
                setStatusText(saveTriggerRef.current === 'pause' ? 'Sync pending...' : 'Not sent for a build yet')
              } else {
                setStatus('synced')
                setStatusText(message.building || message.status === 'queued' ? 'Synced; build queued' : 'Synced')
              }
            } else if (message.status === 'conflict') {
              // MARK THE FILE. The room is holding this edit because the
              // accepted source changed the same lines, and the document
              // deliberately does NOT carry conflict markers any more -- so the
              // old text, which told the person to resolve markers that are not
              // there, would have been an instruction to do the impossible.
              initialBlocked = true
              setHeldConflictFile(normalizeFile(typeof message.file === 'string' ? message.file : file))
              setConflictHeldTick((n) => n + 1)
              setStatus('dirty')
              setStatusText('Held — someone else changed the same lines. Your text is safe here.')
            } else if (message.status === 'waiting') {
              // Another write to this file is on its way in; the room holds this
              // text until it lands, then merges or reports the conflict.
              setStatus('dirty')
              setStatusText(`Not published yet — ${typeof message.error === 'string' ? message.error : 'waiting for another write to this file'}`)
            } else if (message.status === 'error') {
              const reason = typeof message.error === 'string' && message.error.trim() ? ` ${message.error.trim()}` : ''
              setStatus('error')
              setStatusText(`Not published — your text is saved here.${reason}`)
            }
          }
        }
        let resolveInitial: (revision: string | null) => void
        let rejectInitial: (error: Error) => void
        const initialSync = new Promise<string | null>((resolve, reject) => {
          resolveInitial = resolve
          rejectInitial = reject
        })
        const timeout = window.setTimeout(() => {
          if (!cancelled && !initialized) setStatusText(`Waiting for source room: ${file}...`)
        }, 10000)
        const disconnected = (reason: string) => {
          synced = false
          sourceRoomDisconnectReasonRef.current = `${reason} at ${new Date().toLocaleTimeString()}`
        }
        // After reconnect.disconnected(): say when it tries next, from its own schedule.
        const reconnectScheduled = (wasOpen: boolean) => {
          const manager = reconnect as unknown as { state: string; lastAttemptStart: number | null; intendedDelay: number }
          const at = manager.state !== 'delay' ? null
            : (wasOpen || manager.lastAttemptStart === null ? Date.now() : manager.lastAttemptStart) + manager.intendedDelay
          sourceRoomReconnectRef.current = at === null || at <= Date.now() ? 'Attempting now.' : `Next attempt at ${new Date(at).toLocaleTimeString()}.`
          if (!cancelled) showSourceRoomDisconnected()
        }
        // Reuse the browser's existing reconnect policy. The room protocol is
        // plain JSON, so it must not use the tldraw adapter's chunked framing.
        const socket = {
          _ws: null as WebSocket | null,
          flushOwed: false,
          get readyState() { return synced ? this._ws?.readyState ?? WebSocket.CLOSED : WebSocket.CONNECTING },
          send(data: string) {
            if (!synced || this._ws?.readyState !== WebSocket.OPEN) return false
            this._ws.send(data)
            return true
          },
          close() {
            reconnect.close()
            window.clearTimeout(timeout)
            this._ws?.close()
            this._ws = null
            rejectInitial(new Error('Source room closed'))
          },
          _closeSocket() {
            const wasOpen = this._ws?.readyState === WebSocket.OPEN
            this._ws?.close()
            this._ws = null
            disconnected('Source connection interrupted')
            reconnect.disconnected()
            reconnectScheduled(wasOpen)
          },
          _setNewSocket(ws: WebSocket) {
            this._ws = ws
            synced = false
            let roomError: string | null = null
            let opened = false
            if (initialized && !cancelled) {
              sourceRoomReconnectRef.current = 'Attempting now.'
              showSourceRoomDisconnected()
            }
            ws.addEventListener('open', () => { opened = true; reconnect.connected() })
            ws.addEventListener('close', event => {
              if (cancelled || this._ws !== ws) return
              disconnected(`${roomError ? `${roomError}. ` : ''}Source socket closed (${event.code})${event.reason ? `: ${event.reason}` : ''}`)
              reconnect.disconnected()
              reconnectScheduled(opened)
            })
            ws.addEventListener('error', () => {
              if (cancelled || this._ws !== ws) return
              disconnected('Source connection failed')
              ws.close()
              reconnect.disconnected()
              reconnectScheduled(opened)
            })
            ws.addEventListener('message', event => {
              if (cancelled || this._ws !== ws) return
              let message: any
              try { message = JSON.parse(String(event.data)) } catch { return }
              if (message?.type === 'error' && typeof message.message === 'string') roomError = message.message
              if (message?.type === 'error' && !initialized) {
                window.clearTimeout(timeout)
                rejectInitial(new Error(typeof message.message === 'string' ? message.message : 'source room unavailable'))
                socket.close()
                return
              }
              if (message?.type !== 'sync' || typeof message.update !== 'string') {
                handleRoomMessage(event)
                return
              }
              window.clearTimeout(timeout)
              const update = base64ToUint8(message.update)
              const serverVector = Y.encodeStateVectorFromUpdate(update)
              sourceRoomRemoteUpdateRef.current = true
              try { Y.applyUpdate(ydoc, update, 'source-room') } finally {
                sourceRoomRemoteUpdateRef.current = false
              }
              synced = true
              setSourceConnectionNotice('')
              if (!initialized) {
                initialized = true
                if (message.blocked) {
                  initialBlocked = true
                  setHeldConflictFile(normalizeFile(file))
                }
                resolveInitial(typeof message.sourceRevision === 'string' ? message.sourceRevision : null)
              } else {
                // The same Y.Doc retains offline edits, including deletions.
                // Exchange its missing state after merging the room snapshot;
                // replacing the buffer here would lose local work and undo.
                socket.send(JSON.stringify({ type: 'update', update: uint8ToBase64(Y.encodeStateAsUpdate(ydoc, serverVector)) }))
                // Reconnecting is not a request to build. Send only the flush
                // the person asked of this room while it was down; a send owed
                // to a file the editor has left went with that file's room.
                if (socket.flushOwed && sourceRoomSocketRef.current === socket) flushSourceRoom()
              }
            })
          },
        }
        const reconnect = new ReconnectManager(socket, () => sourceSyncPath(doc!.projectName, sourcePath, shape.props.userId || shape.props.deviceId || ''))
        roomSocket = socket
        sourceRoomSocketRef.current?.close()
        sourceRoomSocketRef.current = socket
        ydoc.on('update', (update: Uint8Array, origin: unknown) => {
          if (origin === 'source-room') return
          if (!socket.send(JSON.stringify({ type: 'update', update: uint8ToBase64(update) }))) showSourceRoomDisconnected()
        })
        const sourceRevision = await initialSync
        const text = ytext.toString()
        if (cancelled || !cmHostRef.current) {
          socket.close()
          ydoc.destroy()
          return
        }
	
	        cmKeydownCleanupRef.current?.()
	        cmKeydownCleanupRef.current = null
	        cmPanelCleanupRef.current?.()
	        cmPanelCleanupRef.current = null
	        cmViewRef.current?.destroy()
        const mergeDocs = conflictMergeDocs(text, conflictSideRef.current)
        const editorText = mergeDocs?.currentText ?? text
        conflictRawTextRef.current = mergeDocs ? text : ''
        setConflictMergeActive(!!mergeDocs)
        setConflictRaw({ text: mergeDocs ? text : '', side: conflictSideRef.current })
        setConflictDocText(editorText)
        const sourceWindow = sourceWindowForText(editorText, Math.max(1, Number(trackedAnchorRef.current.line || shape.props.line || 1)))
        fullSourceRef.current = editorText
        setPreviewSourceText(editorText)
        sourceWindowRef.current = sourceWindow
        savedTextRef.current = text
        loadedSourceRevisionRef.current = sourceRevision
        let currentHasConflictMarkers = hasConflictMarkers(editorText)
        setSourceHasConflictMarkers(currentHasConflictMarkers)
        const afterInput = { timer: null as ReturnType<typeof setTimeout> | null, lines: false, laser: false, outline: false }
        const startState = EditorState.create({
          doc: editorText,
          extensions: [
            sourceEditorHistoryKeymap,
            Prec.highest(keymap.of([{ key: 'Mod-s', run: () => { flushWriteRef.current?.(); return true }, preventDefault: true }])),
            incomingEditabilityRef.current.of([]),
            ...(useVim ? [vim(), vimEscapeBeforeCompletion(leaveVimModeWithEscape)] : []),
            lineNumbers(),
            readingCompartment.current.of([]),
            quartoLockExtension({
              enabled: () => /\.qmd$/i.test(fileRef.current),
              isRemoteSync: () => sourceRoomRemoteUpdateRef.current,
              onLockedRefusal: msg => showLockNotice(msg),
            }),
            history({ minDepth: 10000 }),
            remoteEditsStayOutOfHistory(() => sourceRoomRemoteUpdateRef.current),
            ...sourceLanguageFor(file),
            yCollab(ytext, null),
            slidePeek(() => fileRef.current, () => doc?.projectName ?? null),
            sourcePointer,
            conflictRegionMarks(() => conflictLinesRef.current),
            ...(mergeDocs
              ? [unifiedMergeView({
                  original: mergeDocs.originalText,
                  mergeControls: false,
                  gutter: true,
                  allowInlineDiffs: true,
                  syntaxHighlightDeletions: false,
                  diffConfig: { scanLimit: 1000, timeout: 100 },
                })]
              : []),
            EditorView.lineWrapping,
            sourceEditorTheme,
            foldStillness(cancelFollowForFold),
	            EditorView.updateListener.of((update) => {
	              // The editor's place for the rest of the app -- the visible
	              // line band, the cursor laser on the document, the span
	              // "Extract to outline" would take -- is read once keys pause,
	              // never inside the keystroke: CodeMirror owns the key.
	              const lines = (update.viewportChanged || update.selectionSet || update.docChanged) && motionRef.current !== 'follow'
	              if (lines) afterInput.lines = true
	              if (update.selectionSet) afterInput.laser = true
	              if (update.selectionSet || update.docChanged) afterInput.outline = true
	              if (afterInput.lines || afterInput.laser || afterInput.outline) {
	                if (afterInput.timer) clearTimeout(afterInput.timer)
	                const view = update.view
	                afterInput.timer = setTimeout(() => {
	                  afterInput.timer = null
	                  const read = () => {
	                    const { lines, laser, outline } = afterInput
	                    afterInput.lines = afterInput.laser = afterInput.outline = false
	                    if (lines) noteEditorLines(view)
	                    if (laser) updateCursorLaserFromView(view)
	                    if (outline) {
	                      setOutlineSelection(selectionOutlineSpan(view.state, fileRef.current))
	                      setOutlineExtractError('')
	                    }
	                  }
	                  if (typeof requestIdleCallback === 'function') requestIdleCallback(read, { timeout: AFTER_INPUT_IDLE_TIMEOUT_MS })
	                  else read()
	                }, AFTER_INPUT_MS)
	              }
	              if (update.selectionSet && !voiceApplyingRef.current && voiceSessionRef.current?.view === update.view) {
	                voiceSessionRef.current = { view: update.view }
	                notifyAccumulatorCursorMoved()
	              }
	              if (!update.docChanged) return
	              const currentText = update.state.doc.toString()
	              fullSourceRef.current = currentText
	              if (qmdFaceRef.current === 'preview') setPreviewSourceText(currentText)
              if (conflictFilesRef.current.includes(normalizeFile(file))) setConflictDocText(currentText)
              currentHasConflictMarkers = conflictMarkersAfterChanges(currentHasConflictMarkers, update.changes, update.state.doc)
              setSourceHasConflictMarkers(currentHasConflictMarkers)
              if (sourceRoomRemoteUpdateRef.current) {
                if (!currentHasConflictMarkers) savedTextRef.current = currentText
                setStatus(currentHasConflictMarkers ? 'dirty' : 'ready')
                setStatusText(currentHasConflictMarkers ? 'Resolve conflict markers' : trackedAnchorStatusText(sourceWindowRef.current))
                return
              }
	              // An armed write stays armed. `savedTextRef` is what the room last
	              // announced, and a room holding unsent text announces it as
	              // `queued` too, so matching it does not show the text was sent.
	              if (currentText === savedTextRef.current) {
	                if (writeTimerRef.current) {
	                  setStatus('dirty')
	                  setStatusText(saveTriggerRef.current === 'pause' ? 'Sync pending...' : 'Not sent for a build yet')
	                } else {
	                  setStatus('ready')
	                  setStatusText(trackedAnchorStatusText(sourceWindowRef.current))
	                }
	                return
	              }
              if (conflictFilesRef.current.includes(normalizeFile(file))) {
                if (writeTimerRef.current) window.clearTimeout(writeTimerRef.current)
                writeTimerRef.current = null
                setStatus('dirty')
                setStatusText(currentHasConflictMarkers ? 'Resolve conflict markers' : 'Ready to resolve')
                return
              }
              queueWrite()
            }),
            keymap.of([...defaultKeymap, ...historyKeymap]),
          ],
        })
        const view = new EditorView({ state: startState, parent: cmHostRef.current })
        foldChunksOnOpen(view, file)
        if (/\.qmd$/i.test(file) && qmdFaceRef.current === 'outline') {
          foldToDepth(view, outlineDepthRef.current, { separateNotes: true, showNotes: outlineNotesRef.current })
        }
        const handleNativeKeydown = (event: KeyboardEvent) => {
          const key = String(event.key || '').toLowerCase()
          const mod = event.metaKey || event.ctrlKey
          if (!mod || event.altKey || (key !== 'z' && key !== 'y')) return
          event.preventDefault()
          event.stopPropagation()
          runEditorUndoRedo(view, key === 'y' || event.shiftKey)
        }
        view.dom.addEventListener('keydown', handleNativeKeydown, { capture: true })
        const handleVoiceFocus = () => activateVoiceEditor(view)
        view.dom.addEventListener('focusin', handleVoiceFocus)
        // Write boundary: clicking out commits. `focusout` fires for moves
        // within the editor too, so only commit once focus has actually left.
        const handleWriteOnBlur = (event: FocusEvent) => {
          const next = event.relatedTarget as Node | null
          if (next && view.dom.contains(next)) return
          if (saveTriggerRef.current !== 'manual') flushWriteRef.current?.()
        }
        view.dom.addEventListener('focusout', handleWriteOnBlur)
	        cmKeydownCleanupRef.current = () => {
	          if (afterInput.timer) clearTimeout(afterInput.timer)
	          view.dom.removeEventListener('keydown', handleNativeKeydown, { capture: true })
	          view.dom.removeEventListener('focusin', handleVoiceFocus)
	          view.dom.removeEventListener('focusout', handleWriteOnBlur)
	        }
	        stripVimRegexHints(view.dom)
	        const panelObserver = new MutationObserver(() => stripVimRegexHints(view.dom))
	        panelObserver.observe(view.dom, { childList: true, subtree: true, characterData: true })
	        cmPanelCleanupRef.current = () => panelObserver.disconnect()
	        cmViewRef.current = view
        setVimModeState(useVim ? 'normal' : '')
        const cm = useVim ? getCM(view) : null
        if (cm) {
          cm.setOption('pcre', true)
          CM5.on(cm, 'vim-mode-change', (e: any) => {
            const nextMode = e.mode || 'normal'
            // Write boundary: leaving insert mode commits.
            if (vimModeRef.current === 'insert' && nextMode !== 'insert' && saveTriggerRef.current !== 'manual') flushWriteRef.current?.()
            setVimModeState(nextMode)
          })
          Vim.defineEx('write', 'w', () => {
            const current = cmViewRef.current?.state.doc.toString()
            if (current === undefined) return
            queueWriteRef.current?.(current)
            flushWriteRef.current?.()
          })
        }
        if (initialBlocked || conflictFilesRef.current.includes(normalizeFile(file)) || hasConflictMarkers(editorText)) {
          setStatus('dirty')
          setStatusText(hasConflictMarkers(editorText) ? 'Resolve conflict markers' : 'Held — someone else changed the same lines. Your text is safe here.')
        } else {
          setStatus('ready')
          setStatusText(trackedAnchorStatusText(sourceWindow))
        }
	        const pendingJump = pendingJumpRef.current
	        if (pendingJump && normalizeFile(pendingJump.file) === normalizeFile(file)) {
	          pendingJumpRef.current = null
	          placeCursor(view, pendingJump)
	          return
	        }
	        // Same gate as the follow effect: a Quarto (html-page) anchor scrolls
	        // the editor on load too. This was the one place still LaTeX-only, so
	        // opening a .qmd left the editor at the top instead of at the reader's
	        // place.
	        if (!shouldScrollEditorForAnchor(trackedAnchor)) {
	          clearCursorLaser()
	          return
	        }
	        try {
	          const targetLine = Math.max(1, Math.min(sourceWindow.targetLine, view.state.doc.lines))
	          const line = view.state.doc.line(targetLine)
	          view.dispatch({
	            selection: { anchor: line.from },
	            effects: EditorView.scrollIntoView(line.from, { y: 'center' }),
	          })
	          updateCursorLaserFromView(view)
	        } catch {
	          clearCursorLaser()
	        }
	      } catch (err: any) {
	        if (cancelled) return
	        cmKeydownCleanupRef.current?.()
	        cmKeydownCleanupRef.current = null
	        cmPanelCleanupRef.current?.()
	        cmPanelCleanupRef.current = null
	        cmViewRef.current?.destroy()
        cmViewRef.current = null
        setStatus('error')
        setStatusText(err?.message || 'Failed to load source')
      }
    }

	    loadSource()
		    return () => {
		      cancelled = true
      // Write boundary: leaving the file commits, as clicking out does.
      if (sourceRoomSocketRef.current === roomSocket && saveTriggerRef.current !== 'manual') flushWriteRef.current?.()
      if (sourceRoomSocketRef.current === roomSocket) sourceRoomSocketRef.current = null
      roomSocket?.close()
      roomDoc?.destroy()
		      cmKeydownCleanupRef.current?.()
	      cmKeydownCleanupRef.current = null
	      cmPanelCleanupRef.current?.()
	      cmPanelCleanupRef.current = null
	      cmViewRef.current?.destroy()
      cmViewRef.current = null
    }
  }, [doc?.projectName, file, useVim, activeDocumentVersion?.remote, activeDocumentVersion?.branch, activeDocumentVersion?.commit, activeDocumentVersion?.writable])

	  useEffect(() => {
	    const view = cmViewRef.current
    if (!view || !fullSourceRef.current || statusRef.current === 'dirty' || statusRef.current === 'syncing' || statusRef.current === 'error'
        || sourceConnectionNotice || Date.now() < sourceScrollUntilRef.current || sourceDrivenPositionRef.current !== null) return
    if (motionRef.current !== 'follow' || normalizeFile(trackedAnchor.file) !== normalizeFile(file)) return
    const sourceWindow = sourceWindowForText(fullSourceRef.current, trackedAnchor.line || shape.props.line || 1)
    sourceWindowRef.current = sourceWindow
    setStatusText(trackedAnchorStatusText(sourceWindow))
    if (qmdFaceRef.current === 'preview' && trackedAnchor.anchored && trackedAnchor.line != null) {
      setPreviewActiveLine(trackedAnchor.line)
    }
    // Canvas-to-editor follow: the editor scrolls to any anchored anchor,
    // synctex or html-page, and the cursor laser below points at the place:
    // PDF spans from `/source-cursor`, or the rendered element of an html page.
    if (!shouldScrollEditorForAnchor(trackedAnchor)) {
      clearCursorLaser()
      return
    }
    try {
      const targetLine = Math.max(1, Math.min(sourceWindow.targetLine, view.state.doc.lines))
      const line = view.state.doc.line(targetLine)
      view.dispatch({
        effects: EditorView.scrollIntoView(line.from, { y: 'center' }),
      })
      updateCursorLaserFromView(view)
    } catch {
      clearCursorLaser()
    }
	  }, [file, shape.props.line, trackedAnchor.line, trackedAnchor.page, trackedAnchor.anchored, trackedAnchor.source])

  const switchQmdFace = (
    nextFace: QmdEditorFace,
    opts?: { line?: number; outlineDepth?: OutlineFoldDepth },
  ) => {
    const view = cmViewRef.current
    const currentLine =
      opts?.line ??
      (qmdFace === 'preview'
        ? previewActiveLine
        : view
          ? view.state.doc.lineAt(view.state.selection.main.head).number
          : Math.max(1, Number(shape.props.line || 1)))

    if (nextFace === 'preview') {
      if (qmdFace === 'raw' || qmdFace === 'outline') {
        setPrevEditFace(qmdFace)
      }
      setPreviewActiveLine(currentLine)
      setPreviewSourceText(view ? view.state.doc.toString() : fullSourceRef.current)
      setQmdFace('preview')
      return
    }

    const positionCaret = (v: EditorView, targetLine: number) => {
      const row = v.state.doc.line(Math.max(1, Math.min(targetLine, v.state.doc.lines)))
      const head = v.state.selection.main.head
      // A preview jump or a folded-away line opens at the target row's start.
      const keepHead = qmdFace !== 'preview' && opts?.line === undefined && head >= row.from && head <= row.to
      const anchor = keepHead ? head : row.from
      v.dispatch({ selection: { anchor }, effects: EditorView.scrollIntoView(anchor, { y: 'center' }) })
    }

    if (nextFace === 'outline') {
      const targetDepth = opts?.outlineDepth ?? outlineDepth
      if (opts?.outlineDepth) setOutlineDepth(targetDepth)
      setPrevEditFace('outline')
      setQmdFace('outline')
      requestAnimationFrame(() => {
        const v = cmViewRef.current
        if (!v) return
        const anchorLine = anchorLineForOutlineDepth(v.state, currentLine, targetDepth)
        positionCaret(v, anchorLine)
        foldToDepth(v, targetDepth, { separateNotes: true, showNotes: previewNotes })
        v.focus()
      })
      return
    }

    setPrevEditFace('raw')
    setQmdFace('raw')
    requestAnimationFrame(() => {
      const v = cmViewRef.current
      if (!v) return
      unfoldOutlineToRaw(v)
      positionCaret(v, currentLine)
      v.focus()
    })
  }

  const changeOutlineDepth = (nextDepth: OutlineFoldDepth) => {
    setOutlineDepth(nextDepth)
    const view = cmViewRef.current
    if (!view) return
    const curLine = view.state.doc.lineAt(view.state.selection.main.head).number
    const anchorLine = anchorLineForOutlineDepth(view.state, curLine, nextDepth)
    const safeLine = Math.max(1, Math.min(anchorLine, view.state.doc.lines))
    const docLine = view.state.doc.line(safeLine)
    view.dispatch({
      selection: { anchor: docLine.from },
      effects: EditorView.scrollIntoView(docLine.from, { y: 'center' }),
    })
    foldToDepth(view, nextDepth, { separateNotes: true, showNotes: previewNotes })
    view.focus()
  }

  const handleToggleLockFromPreview = (lineNumber: number) => {
    const view = cmViewRef.current
    if (!view || view.state.readOnly) return
    toggleHeadingLockInView(view, lineNumber)
    setPreviewSourceText(view.state.doc.toString())
  }

  const handleLibraryIconPointerDown = (e: ReactPointerEvent<HTMLButtonElement>) => {
    stopEventPropagation(e)
    if (e.button !== 0) return
    const btnEl = e.currentTarget
    const startX = e.clientX
    const startY = e.clientY
    const pointerId = e.pointerId
    let dragging = false
    let badge: HTMLDivElement | null = null

    const removeBadge = () => {
      if (badge) {
        badge.remove()
        badge = null
      }
    }

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return
      if (!dragging && Math.hypot(ev.clientX - startX, ev.clientY - startY) >= 8) {
        dragging = true
        badge = document.createElement('div')
        badge.className = 'fleet-source-editor-lib-drag-ghost'
        badge.textContent = 'Library'
        document.body.appendChild(badge)
      }
      if (badge) {
        badge.style.left = `${ev.clientX + 10}px`
        badge.style.top = `${ev.clientY + 10}px`
      }
    }

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove, true)
      window.removeEventListener('pointerup', onUp, true)
      window.removeEventListener('pointercancel', onCancel, true)
      removeBadge()
    }

    const onCancel = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return
      cleanup()
    }

    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return
      cleanup()
      const mainEd = getMainEditor(editor) || editor
      const dims = FLEET_TOOL_DIMS['fleet-deck-library'] || { w: 480, h: 540 }
      if (dragging) {
        const btnRect = btnEl.getBoundingClientRect()
        const insideButton =
          ev.clientX >= btnRect.left &&
          ev.clientX <= btnRect.right &&
          ev.clientY >= btnRect.top &&
          ev.clientY <= btnRect.bottom
        if (!insideButton) {
          void placeFleetShapeAtScreenPoint(
            mainEd,
            'fleet-deck-library',
            ev.clientX,
            ev.clientY,
            dims.w,
            dims.h,
            { layout: 'tiles', showNotes: true },
            { frame: frameFromHudPresence(mainEd, FLEET_HUD_VIEWPORT_ID as TLViewportId, !!getHudEditor()) },
          )
        }
        return
      }
      const existing = mainEd.getCurrentPageShapes().find(
        s => String(s.type) === 'fleet-deck-library' && isMyFleetShape(s),
      )
      if (existing) {
        void selectFleetShapeForLayout(mainEd, existing)
      } else {
        void createFleetShape(
          mainEd,
          'fleet-deck-library',
          shape.x,
          shape.y + Number(shape.props.h || 520) + 16,
          {
            w: Math.max(380, Number(shape.props.w || dims.w)),
            h: dims.h,
            layout: 'tiles',
            showNotes: true,
          },
        )
      }
    }

    window.addEventListener('pointermove', onMove, true)
    window.addEventListener('pointerup', onUp, true)
    window.addEventListener('pointercancel', onCancel, true)
  }

  useEffect(() => {
    const nextFile = normalizeFile(trackedAnchor.file)
    // Follow into another file only between the files of the document being
    // read (a root and its includes). A file opened for its own sake, such as
    // a transcript beside the deck, stays open.
    if (nextFile && nextFile !== file && motionRef.current === 'follow' && fileBelongsToAnchorDocument(file, trackedAnchor)
      && statusRef.current !== 'dirty' && statusRef.current !== 'syncing' && statusRef.current !== 'error' && !sourceConnectionNotice) {
      setFile(nextFile)
    }
  }, [file, trackedAnchor.file])

  const noteEditorLines = (view: EditorView) => {
    const ranges = view.visibleRanges
    if (!ranges.length) return
    const first = view.state.doc.lineAt(ranges[0].from).number
    const last = view.state.doc.lineAt(ranges[ranges.length - 1].to).number
    const cursor = view.state.doc.lineAt(view.state.selection.main.head).number
    setEditorLines(prev => prev && prev.first === first && prev.last === last && prev.cursor === cursor ? prev : { first, last, cursor })
  }
  const scrollEditorToLine = (lineNumber: number) => {
    const view = cmViewRef.current
    if (!view) return
    const line = view.state.doc.line(Math.max(1, Math.min(lineNumber, view.state.doc.lines)))
    view.dispatch({ effects: EditorView.scrollIntoView(line.from, { y: 'center' }) })
  }
  const showLineInDocument = useCallback((lineNumber: number) => {
    const mainEditor = typeof window === 'undefined' ? undefined
      : (window as Window & { __tldraw_editor__?: HtmlCenteringEditor }).__tldraw_editor__
    if (!mainEditor) return
    const originatingShapeId = htmlSourceAnchorForViewport(mainEditor)?.shapeId || trackedAnchorRef.current.shapeId
    if (!centerDocumentOnHtmlSourceLine(mainEditor, file, lineNumber, 1, originatingShapeId, { current: null })) {
      centerDocumentOnSourceLine(mainEditor, lookupRef.current, file, lineNumber)
    }
  }, [file])

  useEffect(() => {
    const extension = isQmd && qmdFace === 'outline'
      ? outlineReading({ project: doc?.projectName || '', file, pictures: previewPictures, notes: previewNotes,
        macros: { ...getActiveMacros(), ...projectMacros }, jump: showLineInDocument, onTrackFocus: setTrackFocus })
      : []
    readingExtensionRef.current = extension
    const view = cmViewRef.current
    if (view) view.dispatch({ effects: readingCompartment.current.reconfigure(extension) })
  }, [isQmd, qmdFace, doc?.projectName, file, previewPictures, previewNotes, projectMacros, showLineInDocument])
  useEffect(() => {
    const view = cmViewRef.current
    if (view) view.dispatch({ effects: readingCompartment.current.reconfigure(readingExtensionRef.current) })
  }, [status])

  const handlePointerDown = (e: any) => {
    stopEventPropagation(e)
    const target = e.target as Node
    if (!cmHostRef.current?.contains(target) && !secondaryCmHostRef.current?.contains(target)) return
    requestAnimationFrame(() => {
      if (secondaryCmHostRef.current?.contains(target)) activateVoiceEditor(secondaryCmViewRef.current)
      else activateVoiceEditor(cmViewRef.current)
    })
  }
  const handleKeyDown = (e: any) => {
    const target = e.target as Node
    if (!cmHostRef.current?.contains(target) && !secondaryCmHostRef.current?.contains(target)) return
    stopEventPropagation(e)
  }
  const handleWheel = (e: any) => {
    stopEventPropagation(e)
    if (isQmd && qmdFace === 'preview') return
    if (!followSource) return
    if (e.ctrlKey || !e.deltaY) return
    const mainEditor = (typeof window !== 'undefined' && (window as any).__tldraw_editor__) || editor
    const currentLine = trackedAnchor.line || sourceWindowRef.current.targetLine || shape.props.line || 1
    const pdfEntry = centerDocumentOnSourceLine(mainEditor, lookupRef.current, file, currentLine + editorWheelLineDelta(e.deltaY))
    if (pdfEntry) {
      setTrackedAnchor({ file: pdfEntry.file, line: pdfEntry.line, page: pdfEntry.page, source: 'synctex', anchored: true })
      return
    }
    // Let CodeMirror perform the user's scroll. Follow the line it actually
    // reveals; deriving another scroll from wheel deltas double-counts native
    // movement and makes small trackpad deltas jump whole source blocks.
    sourceScrollUntilRef.current = Date.now() + 500
  }
  const handleSourceScroll = (e: any) => {
    if (!followSource) return
    const view = cmViewRef.current
    if (!view || e.target !== view.scrollDOM || Date.now() >= sourceScrollUntilRef.current) return
    if (sourceScrollRafRef.current !== null) cancelAnimationFrame(sourceScrollRafRef.current)
    sourceScrollRafRef.current = requestAnimationFrame(() => {
      sourceScrollRafRef.current = null
      if (getPref('source-editor-motion') !== 'follow') return
      const view = cmViewRef.current
      if (!view || statusRef.current === 'dirty' || statusRef.current === 'syncing') return
      const rect = view.scrollDOM.getBoundingClientRect()
      const block = view.lineBlockAtHeight(rect.top + rect.height / 2 - view.documentTop)
      const atEnd = view.scrollDOM.scrollTop + view.scrollDOM.clientHeight >= view.scrollDOM.scrollHeight - 1
      const line = atEnd ? view.state.doc.lines : view.state.doc.lineAt(block.from).number
      const mainEditor = (typeof window !== 'undefined' && (window as any).__tldraw_editor__) || editor
      const originatingShapeId = htmlSourceAnchorForViewport(mainEditor)?.shapeId || trackedAnchorRef.current.shapeId
      const htmlEntry = centerDocumentOnHtmlSourceLine(mainEditor, file, line, atEnd ? -1 : 1, originatingShapeId, followedSlideRef)
      if (!htmlEntry) return
      // Do not feed this camera move back through scrollIntoView. The user's
      // native scroll (and selection) remains authoritative.
      sourceDrivenPositionRef.current = readerPositionKey(mainEditor)
      sourceScrollRafRef.current = requestAnimationFrame(() => {
        sourceScrollRafRef.current = null
        sourceDrivenPositionRef.current = readerPositionKey(mainEditor)
      })
    })
  }
  const currentFileConflicted = conflictFiles.includes(normalizeFile(file))
  const canResolveConflict = currentFileConflicted && !sourceHasConflictMarkers && status !== 'syncing'
  // Where the held conflict is. Markers in the editor are read directly; a merge
  // view's markers are in the room text it split; a marker-free hold is the
  // editor's text against the accepted text it is held against.
  const conflictMode: ConflictMode = sourceHasConflictMarkers
    ? 'markers'
    : conflictMergeActive && hasConflictMarkers(conflictRaw.text) ? 'merge-view' : 'held'
  // The accepted text read for this hold; a later hold or file reads it again.
  const conflictAcceptedKey = `${normalizeFile(file)}:${conflictHeldTick}`
  const heldAccepted = conflictAccepted?.key === conflictAcceptedKey ? conflictAccepted : null
  const conflictRegions = useMemo<ConflictRegion[] | null>(() => {
    if (!currentFileConflicted) return []
    if (conflictMode === 'markers') return markerConflictRegions(conflictDocText)
    if (conflictMode === 'merge-view') return markerConflictRegions(conflictRaw.text, conflictRaw.side)
    if (!heldAccepted || heldAccepted.text === null) return null
    return heldConflictRegions(conflictDocText, heldAccepted.text)
  }, [currentFileConflicted, conflictMode, heldAccepted, conflictDocText, conflictRaw])
  useEffect(() => {
    if (!currentFileConflicted || conflictMode !== 'held' || !doc?.projectName || !file) return
    let cancelled = false
    const key = conflictAcceptedKey
    void (async () => {
      try {
        const sourcePath = await resolveSourceFilePath(file)
        const response = await fetch(projectApiPath(doc.projectName, `/source/${encodeURIComponent(sourcePath)}`))
        const body = await response.text()
        if (cancelled) return
        if (!response.ok) throw new Error(`GET source/${sourcePath} answered ${response.status}: ${body.slice(0, 200)}`)
        setConflictAccepted({ key, text: body, revision: response.headers.get('X-TLDA-Source-Revision'), error: null })
      } catch (error: unknown) {
        if (!cancelled) setConflictAccepted({ key, text: null, revision: null, error: error instanceof Error ? error.message : String(error) })
      }
    })()
    return () => { cancelled = true }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentFileConflicted, conflictMode, doc?.projectName, file, conflictAcceptedKey])
  useEffect(() => {
    const lines = (conflictRegions || []).map((region) => ({ from: region.line, to: region.endLine }))
    conflictLinesRef.current = lines
    const view = cmViewRef.current
    if (view) view.dispatch({ effects: setConflictLines.of(lines) })
    // A conflict that has just appeared is scrolled to once, at its first region.
    if (!currentFileConflicted) { conflictScrolledRef.current = null; return }
    const key = `${normalizeFile(file)}:${conflictMode}`
    if (view && lines.length && conflictScrolledRef.current !== key) {
      conflictScrolledRef.current = key
      const line = view.state.doc.line(Math.max(1, Math.min(lines[0].from, view.state.doc.lines)))
      view.dispatch({ effects: EditorView.scrollIntoView(line.from, { y: 'center' }) })
    }
  }, [conflictRegions, currentFileConflicted, conflictMode, file])
  const jumpToConflictLine = (lineNumber: number) => {
    const view = cmViewRef.current
    if (!view) return
    const line = view.state.doc.line(Math.max(1, Math.min(lineNumber, view.state.doc.lines)))
    view.dispatch({ selection: { anchor: line.from }, effects: EditorView.scrollIntoView(line.from, { y: 'center' }) })
    view.focus()
  }
  const notice = currentFileConflicted
    ? conflictNotice({
        file: normalizeFile(file),
        mode: conflictMode,
        regions: conflictRegions,
        acceptedRevision: conflictMode === 'held' ? heldAccepted?.revision : conflictRevision,
        serverRows: serverConflictRows.map((row) => ({ ...row, file: row?.file ? normalizeFile(row.file) : row?.file })),
        acceptedError: heldAccepted?.error ?? null,
      })
    : null
  const secondaryFile = sourceSplit
    ? normalizeFile(file) === normalizeFile(sourceSplit.beforeFile)
      ? normalizeFile(sourceSplit.afterFile)
      : normalizeFile(file) === normalizeFile(sourceSplit.afterFile)
        ? normalizeFile(sourceSplit.beforeFile)
        : null
    : null
  const primaryOnTop = !sourceSplit || normalizeFile(file) === normalizeFile(sourceSplit.beforeFile)

  useEffect(() => {
    if (!doc?.projectName || !secondaryFile || !secondaryCmHostRef.current) {
      secondaryCmViewRef.current?.destroy()
      secondaryCmViewRef.current = null
      secondarySavedTextRef.current = ''
      secondaryFullSourceRef.current = ''
      secondaryLoadedSourceRevisionRef.current = null
      return
    }

    const projectName = doc.projectName
    const activeSecondaryFile = secondaryFile
    const activeSplit = sourceSplit
    let cancelled = false
    let keydownCleanup: (() => void) | null = null
    let panelCleanup: (() => void) | null = null

    async function loadSecondarySource() {
      if (secondaryWriteTimerRef.current) window.clearTimeout(secondaryWriteTimerRef.current)
      secondaryWriteTimerRef.current = null
      try {
        const sourcePath = await resolveSourceFilePath(activeSecondaryFile)
        const res = await fetch(projectApiPath(projectName, `/source/${encodeURIComponent(sourcePath)}`))
        if (!res.ok) throw new Error(`source ${res.status}`)
        const text = await res.text()
        const sourceRevision = res.headers.get('X-TLDA-Source-Revision')
        if (cancelled || !secondaryCmHostRef.current) return

        keydownCleanup?.()
        panelCleanup?.()
        secondaryCmViewRef.current?.destroy()
        secondarySavedTextRef.current = text
        secondaryFullSourceRef.current = text
        secondaryLoadedSourceRevisionRef.current = sourceRevision
        const startState = EditorState.create({
          doc: text,
          extensions: [
            sourceEditorHistoryKeymap,
            ...(useVim ? [vim(), vimEscapeBeforeCompletion(leaveVimModeWithEscape)] : []),
            lineNumbers(),
            history({ minDepth: 10000 }),
            ...sourceLanguageFor(activeSecondaryFile),
            EditorView.lineWrapping,
            sourceEditorTheme,
            EditorView.updateListener.of((update) => {
              if (update.selectionSet && !voiceApplyingRef.current && voiceSessionRef.current?.view === update.view) {
                voiceSessionRef.current = { view: update.view }
                notifyAccumulatorCursorMoved()
              }
              if (!update.docChanged) return
              const currentText = update.state.doc.toString()
              secondaryFullSourceRef.current = currentText
              if (currentText === secondarySavedTextRef.current) {
                if (secondaryWriteTimerRef.current) window.clearTimeout(secondaryWriteTimerRef.current)
                secondaryWriteTimerRef.current = null
                return
              }
              queueSecondaryWrite(activeSecondaryFile, currentText)
            }),
            keymap.of([...defaultKeymap, ...historyKeymap]),
          ],
        })
        const view = new EditorView({ state: startState, parent: secondaryCmHostRef.current })
        foldChunksOnOpen(view, activeSecondaryFile)
        const handleNativeKeydown = (event: KeyboardEvent) => {
          const key = String(event.key || '').toLowerCase()
          const mod = event.metaKey || event.ctrlKey
          if (!mod || event.altKey || (key !== 'z' && key !== 'y')) return
          event.preventDefault()
          event.stopPropagation()
          if (useVim) {
            const cm = getCM(view)
            if (!cm) return
            vimUndoRedoKeepingMode((vimKey) => Vim.handleKey(cm, vimKey, 'user'), !!cm.state.vim?.insertMode, key === 'y' || event.shiftKey, viewSelectionGuard(view))
            return
          }
          if (key === 'y' || event.shiftKey) redo(view)
          else undo(view)
        }
        view.dom.addEventListener('keydown', handleNativeKeydown, { capture: true })
        const handleVoiceFocus = () => activateVoiceEditor(view)
        view.dom.addEventListener('focusin', handleVoiceFocus)
        keydownCleanup = () => view.dom.removeEventListener('keydown', handleNativeKeydown, { capture: true })
        const previousKeydownCleanup = keydownCleanup
        keydownCleanup = () => {
          previousKeydownCleanup?.()
          view.dom.removeEventListener('focusin', handleVoiceFocus)
        }
        stripVimRegexHints(view.dom)
        const panelObserver = new MutationObserver(() => stripVimRegexHints(view.dom))
        panelObserver.observe(view.dom, { childList: true, subtree: true, characterData: true })
        panelCleanup = () => panelObserver.disconnect()
        const cm = useVim ? getCM(view) : null
        if (cm) cm.setOption('pcre', true)
        secondaryCmViewRef.current = view
        const targetLine = Math.max(1, Math.min(
          activeSplit && normalizeFile(activeSecondaryFile) === normalizeFile(activeSplit.beforeFile)
            ? activeSplit.beforeLine
            : activeSplit?.afterLine || 1,
          view.state.doc.lines,
        ))
        const line = view.state.doc.line(targetLine)
        view.dispatch({
          selection: { anchor: line.from },
          effects: EditorView.scrollIntoView(line.from, { y: 'center' }),
        })
      } catch (err: unknown) {
        if (cancelled) return
        secondaryCmViewRef.current?.destroy()
        secondaryCmViewRef.current = null
        setStatus('error')
        const message = err instanceof Error ? err.message : 'Failed to load source'
        setStatusText(`${activeSecondaryFile}: ${message}`)
      }
    }

    void loadSecondarySource()
    return () => {
      cancelled = true
      keydownCleanup?.()
      panelCleanup?.()
      secondaryCmViewRef.current?.destroy()
      secondaryCmViewRef.current = null
    }
  }, [doc?.projectName, secondaryFile, sourceSplit?.beforeFile, sourceSplit?.beforeLine, sourceSplit?.afterFile, sourceSplit?.afterLine, useVim])

  const applyConflictSide = (side: ConflictSide) => {
    const view = cmViewRef.current
    if (!view) return
    const rawText = conflictRawTextRef.current || view.state.doc.toString()
    const mergeDocs = conflictMergeDocs(rawText, side)
    if (!mergeDocs) {
      // Held, with no markers in the document: there are no sides to split, so
      // 'ours' is the plain statement "keep what I have" — publish this text
      // against the head the room is holding against, which is what the
      // 'resolved' control does. Without this the button did nothing at all:
      // it fell through to the 'theirs' branch below and returned on the first
      // test.
      if (side === 'ours' && heldConflictFile === normalizeFile(file) && !choosingIncoming) {
        resolveConflict()
        return
      }
      if (side !== 'theirs' || heldConflictFile !== normalizeFile(file) || choosingIncoming || !doc?.projectName) return
      const heldText = view.state.doc.toString()
      const generation = sourceLoadGenerationRef.current
      const isCurrentPane = () => cmViewRef.current === view && sourceLoadGenerationRef.current === generation
      view.contentDOM.blur()
      voiceSessionRef.current = null
      if (voiceUpdateRef.current) clearVoiceAccumulator(voiceUpdateRef.current)
      if (writeTimerRef.current) window.clearTimeout(writeTimerRef.current)
      writeTimerRef.current = null
      view.dispatch({ effects: incomingEditabilityRef.current.reconfigure([
        EditorState.readOnly.of(true), EditorView.editable.of(false),
      ]) })
      setChoosingIncoming(true)
      setStatus('syncing')
      setStatusText('Choosing incoming version...')
      void (async () => {
        try {
          const sourcePath = await resolveSourceFilePath(file)
          const response = await fetch(projectApiPath(doc.projectName, `/source/${encodeURIComponent(sourcePath)}`))
          if (!response.ok) throw new Error(`source ${response.status}`)
          const revision = response.headers.get('X-TLDA-Source-Revision')
          if (!revision || !/^[0-9a-f]{40}$/i.test(revision)) throw new Error('Incoming source has no revision')
          const incomingText = await response.text()
          if (!isCurrentPane()) return
          if (view.state.doc.toString() !== heldText) {
            setStatus('dirty')
            setStatusText('Incoming version not chosen — your held text changed while it was loading. Your text is retained.')
            return
          }
          // The room transaction preserves held text in its baseline parent,
          // adopts the requested bytes, and refuses if this accepted head moved.
          // Its room updates, rather than a local buffer replacement, show the result.
          await writeSourceFile(sourcePath, incomingText, revision, 'accepted')
        } catch (error: unknown) {
          if (!isCurrentPane()) return
          setStatus('dirty')
          const message = error instanceof Error ? error.message : 'Could not choose incoming version'
          setStatusText(`Incoming version not chosen — ${message}`)
        } finally {
          if (isCurrentPane()) {
            view.dispatch({ effects: incomingEditabilityRef.current.reconfigure([]) })
            setChoosingIncoming(false)
          }
        }
      })()
      return
    }
    conflictSideRef.current = side
    setConflictRaw((raw) => ({ ...raw, side }))
    const original = getOriginalDoc(view.state)
    const originalChanges = ChangeSet.of(
      { from: 0, to: original.length, insert: mergeDocs.originalText },
      original.length,
    )
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: mergeDocs.currentText },
      effects: updateOriginalDoc.of({
        doc: Text.of(mergeDocs.originalText.split(/\r?\n/)),
        changes: originalChanges,
      }),
    })
  }
  const resolveConflict = () => {
    const view = cmViewRef.current
    if (!view || !canResolveConflict) return
    const currentText = view.state.doc.toString()
    if (hasConflictMarkers(currentText)) return
    setServerConflictFiles((prev) => prev.filter((candidate) => candidate !== normalizeFile(file)))
    saveSeqRef.current += 1
    const seq = saveSeqRef.current
    if (writeTimerRef.current) window.clearTimeout(writeTimerRef.current)
    writeTimerRef.current = null
    void writeSource(currentText, seq)
  }
  const chooseDocumentVersion = async (value: string) => {
    if (status === 'dirty' || status === 'syncing' || versionPickerBusy) return
    if (!value) {
      setActiveDocumentVersion(null)
      return
    }
    const version = documentVersions.find(candidate => documentVersionKey(candidate) === value)
    if (!version || !doc?.projectName) return
    if (!version.writable) {
      setActiveDocumentVersion(version)
      return
    }
    cmViewRef.current?.contentDOM.blur()
    voiceSessionRef.current = null
    if (voiceUpdateRef.current) clearVoiceAccumulator(voiceUpdateRef.current)
    setVersionPickerBusy(true)
    setStatus('loading')
    setStatusText(`Opening ${documentVersionLabel(version)}...`)
    try {
      const response = await fetch(projectApiPath(doc.projectName, '/remotes'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          operation: 'checkout',
          name: version.remote,
          branch: version.branch,
          revision: version.commit,
        }),
      })
      const payload = await response.json().catch(() => ({}))
      if (!response.ok || payload?.ok === false) throw new Error(payload?.error || `checkout ${response.status}`)
      setActiveDocumentVersion(version)
    } catch (error: unknown) {
      setStatus('error')
      setStatusText(error instanceof Error ? error.message : 'Could not open document version')
    } finally {
      setVersionPickerBusy(false)
    }
  }
  // Follow off: the deck's place is off the editor's screen. A quiet cue names
  // it (the slide or section, not a line number); clicking rejoins. It sits
  // over the editor's corner and takes no room, so nothing moves when it comes
  // and goes.
  const following = motion === 'follow'
  const apart = !following && !!deckAnchor?.line && !!editorLines
    && deckAnchor.file === normalizeFile(file)
    && (deckAnchor.line < editorLines.first || deckAnchor.line > editorLines.last)
  const rejoinTitle = deckAnchor?.title || `line ${deckAnchor?.line}`
  const writeHeld = status === 'dirty' && saveTrigger !== 'pause' && !currentFileConflicted && !sourceConnectionNotice
  const showStatusBar = status === 'loading' || status === 'dirty' || status === 'syncing' || status === 'error' || !!sourceConnectionNotice
  const reserveStatusBar = useVim || showStatusBar
  const showVersionPicker = documentVersions.length > 0
  const showFacebar = isQmd && !settingsOpen
  const isWritablePane = !activeDocumentVersion || activeDocumentVersion.writable

	  return (
	    <div
	      ref={containerRef}
	      className={`fleet-shape fleet-source-editor fleet-chat-shape${reserveStatusBar ? ' fleet-source-editor-with-status' : ''}${showVersionPicker ? ' fleet-source-editor-with-version-picker' : ''}${versionPickerBusy ? ' fleet-source-editor-version-busy' : ''}${showFacebar ? ' fleet-source-editor-with-facebar' : ''}`}
      data-fleet-layout={isTwoMarginLayoutShape(shape) ? 'both-margins' : undefined}
      style={{ width: shape.props.w, height: shape.props.h, ...styleVars, ['--source-editor-offscreen-right' as string]: `${offscreenRight}px` }}
      onPointerDown={handlePointerDown}
      onPointerMove={stopEventPropagation}
      onKeyDown={handleKeyDown}
      onWheel={handleWheel}
      onScrollCapture={handleSourceScroll}
    >
      <FleetPanelButtonGroup editor={editor} shape={shape}>
        {/\.tex$/i.test(file) && doc?.projectName && !activeDocumentVersion && <button
          type="button" className="fleet-layout-btn" title="Edit the accepted TeX source as an outline"
          aria-label="Open TeX outline" disabled={status === 'dirty' || status === 'syncing' || currentFileConflicted}
          onClick={() => openTexOutline({ endpoint: projectApiPath(doc.projectName, '/tex-outline'), file,
            editedBy: browserEditedBy(shape.props.userId || shape.props.deviceId || 'fleet-source-editor') })}
        >¶</button>}
        <button
          type="button"
          className={`fleet-layout-btn${following ? ' active' : ''}`}
          aria-label="Follow"
          aria-pressed={following}
          onPointerDown={event => {
            stopEventPropagation(event)
            // Toggling Follow mid-edit must leave the next key with the same Vim pane.
            if (cmViewRef.current?.hasFocus || secondaryCmViewRef.current?.hasFocus) event.preventDefault()
          }}
          onTouchStart={stopEventPropagation}
          onTouchEnd={stopEventPropagation}
          onClick={() => {
            followedSlideRef.current = null
            lastReaderKeyRef.current = null; lastReaderPartsRef.current = null
            setPref('source-editor-motion', following ? 'off' : 'follow')
          }}
          title={following ? 'Follow: on — click to turn it off' : 'Follow: off — click to turn it on'}
        >↳</button>
        <button
          type="button"
          className={`fleet-layout-btn${settingsOpen ? ' active' : ''}`}
          aria-label="Editor settings"
          aria-pressed={settingsOpen}
          onPointerDown={stopEventPropagation}
          onTouchStart={stopEventPropagation}
          onTouchEnd={stopEventPropagation}
          onClick={() => setSettingsOpen(open => !open)}
          title={settingsOpen ? 'Back to the editor' : 'Editor settings'}
        >{settingsOpen ? '▢' : '⊛'}</button>
      </FleetPanelButtonGroup>
      {settingsOpen && (
        <div className="fleet-source-editor-settings" onPointerDown={stopEventPropagation} onTouchStart={stopEventPropagation} onTouchEnd={stopEventPropagation}>
          <fieldset>
            <legend>Keyboard</legend>
            <label>
              <input type="checkbox" checked={useVim} onChange={event => setVimMode(event.currentTarget.checked)} />
              Vim mode
            </label>
          </fieldset>
          {SETTINGS.map(group => (
            <fieldset key={group.pref}>
              <legend>{group.title}</legend>
              {group.options.map(option => (
                <label key={String(option.value)} title={option.hint}>
                  <input
                    type="radio"
                    name={`${shape.id}-${group.pref}`}
                    checked={getPref(group.pref) === option.value}
                    onChange={() => { lastReaderKeyRef.current = null; lastReaderPartsRef.current = null; setPref(group.pref, option.value as never) }}
                  />
                  {option.label}
                </label>
              ))}
            </fieldset>
          ))}
          <fieldset>
            <legend>Highlight alpha ({Math.round(laserAlpha * 100)}%)</legend>
            <div className="fleet-source-editor-alpha-row">
              <input
                type="range"
                aria-label="Highlight alpha"
                min={0}
                max={100}
                step={5}
                value={Math.round(laserAlpha * 100)}
                onChange={event => {
                  const next = Math.max(0, Math.min(1, Number(event.currentTarget.value) / 100))
                  laserAlphaRef.current = next
                  setLaserAlpha(next)
                  writeLaserAlpha(next)
                  if (next <= 0) clearCursorLaser()
                  else if (cmViewRef.current) updateCursorLaserFromView(cmViewRef.current)
                }}
              />
              {Math.round(laserAlpha * 100) !== 85 && (
                <button
                  type="button"
                  onClick={() => {
                    laserAlphaRef.current = DEFAULT_LASER_ALPHA
                    setLaserAlpha(DEFAULT_LASER_ALPHA)
                    writeLaserAlpha(DEFAULT_LASER_ALPHA)
                    if (cmViewRef.current) updateCursorLaserFromView(cmViewRef.current)
                  }}
                >
                  Reset (85%)
                </button>
              )}
            </div>
          </fieldset>
          {/\.(qmd|md|markdown|rmd)$/i.test(file || '') && (
            <fieldset>
              <legend>Fold the source</legend>
              {([[1, 'Sections', 'Ctrl-Alt-1'], [2, 'Slides', 'Ctrl-Alt-2'], [3, 'Top bullets', 'Ctrl-Alt-3'], [0, 'Unfold all', 'Ctrl-Alt-0']] as const).map(([depth, label, key]) => (
                <button key={depth} type="button" title={key} onClick={() => {
                  const view = cmViewRef.current
                  if (view && depth) foldToDepth(view, depth, { separateNotes: isQmd })
                  else if (view) unfoldToFull(view)
                  setSettingsOpen(false)
                }}>{label}</button>
              ))}
            </fieldset>
          )}
        </div>
      )}
      {showVersionPicker && (
        <label
          className="fleet-source-editor-version-picker"
          onPointerDown={stopEventPropagation}
          title={activeDocumentVersion ? documentVersionLabel(activeDocumentVersion) : 'Current document'}
        >
          {/* A small branch icon; the native select sits invisibly over it so a click opens the list. */}
          <svg className="fleet-source-editor-branch-icon" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
            <circle cx="4" cy="3" r="1.6" fill="none" stroke="currentColor" strokeWidth="1.3" />
            <circle cx="4" cy="13" r="1.6" fill="none" stroke="currentColor" strokeWidth="1.3" />
            <circle cx="12" cy="5" r="1.6" fill="none" stroke="currentColor" strokeWidth="1.3" />
            <path d="M4 4.6v6.8M12 6.6c0 3-8 2.4-8 4.8" fill="none" stroke="currentColor" strokeWidth="1.3" />
          </svg>
          <select
            aria-label="Document version"
            value={activeDocumentVersion ? documentVersionKey(activeDocumentVersion) : ''}
            disabled={status === 'dirty' || status === 'syncing' || versionPickerBusy}
            onChange={(event) => { void chooseDocumentVersion(event.currentTarget.value) }}
          >
            <option value="">Current document</option>
            {documentVersions.map(version => (
              <option key={documentVersionKey(version)} value={documentVersionKey(version)}>
                {documentVersionLabel(version)}{version.writable ? '' : ' · view only'}
              </option>
            ))}
          </select>
        </label>
      )}
      {currentFileConflicted && notice && (
        <div className="fleet-source-editor-conflict" onPointerDown={stopEventPropagation}>
          <div className="fleet-source-editor-conflict-notice" role="status">
            <div>{notice.title}</div>
            <div>{notice.regionsLine}</div>
            {notice.regions.map((region) => (
              <div key={region.line}>
                <button type="button" onClick={() => jumpToConflictLine(region.line)} title={`Go to line ${region.line}`}>{region.label}</button>
                {' '}{notice.yoursName}: {region.yours} · {notice.theirsName}: {region.theirs}
              </div>
            ))}
            {notice.reported && <div>{notice.reported}</div>}
            <div>{notice.choice}</div>
          </div>
          {/* Enabled in the held state too, where there are no markers to split
              and 'ours' means "publish what is in front of me" — the same
              condition 'theirs' already uses. Measured on 2026-10-22 in the real
              editor, held on a real collision: ours:disabled, theirs:enabled,
              resolved:enabled. Skip, the same morning: "the 'ours' button is
              unresponsive". */}
          <button type="button" onClick={() => applyConflictSide('ours')} disabled={choosingIncoming || (!sourceHasConflictMarkers && !conflictMergeActive && !currentFileConflicted)}>{conflictMode === 'held' ? 'keep' : 'use'} {notice.yoursName}</button>
          <button type="button" onClick={() => applyConflictSide('theirs')} disabled={choosingIncoming || (!sourceHasConflictMarkers && !conflictMergeActive && !currentFileConflicted)}>{conflictMode === 'held' ? 'take' : 'use'} {notice.theirsName}</button>
          <button type="button" onClick={resolveConflict} disabled={choosingIncoming || !canResolveConflict}>resolved</button>
        </div>
      )}
      {showStatusBar && (
        <div className={`fleet-source-editor-status fleet-source-editor-status-${sourceConnectionNotice && status !== 'error' ? 'dirty' : status}`}>
          {writeHeld
            ? <button type="button" onPointerDown={stopEventPropagation} onClick={() => flushWriteRef.current?.()} title="Send for a build (Cmd-S)">{statusText} · send</button>
            : <span role={status === 'error' ? 'alert' : 'status'}>{status === 'error' ? statusText : sourceConnectionNotice || (status === 'ready' || status === 'synced' ? '' : statusText)}</span>}
        </div>
      )}
      {apart && deckAnchor?.line && editorLines && (
        <div className="fleet-source-editor-rejoin" onPointerDown={stopEventPropagation}>
          <button type="button" onClick={() => scrollEditorToLine(deckAnchor.line!)} title="Scroll the editor to where the document is">
            {deckAnchor.line < editorLines.first ? '↑' : '↓'} {rejoinTitle}
          </button>
          <button type="button" onClick={() => showLineInDocument(editorLines.cursor)} title="Move the document to the editor's cursor" aria-label="Move the document to the editor's cursor">⇱</button>
        </div>
      )}
      {/* The conflict notice takes the same corner; it is answered first. */}
      {outlineSelection && doc?.projectName && !(currentFileConflicted && notice) && (
        <div className="fleet-source-editor-extract" onPointerDown={stopEventPropagation}>
          <button type="button" title="Extract the selected passage to an outline you can open at a chosen depth"
            onClick={() => {
              const bounds = editor.getShapePageBounds(shape.id)
              if (!bounds) return
              const status = document.createElement('span')
              void extractToOutline(editor, doc.projectName, fileRef.current, outlineSpanLines(outlineSelection), bounds, status)
                .then(id => { if (!id) setOutlineExtractError(status.textContent || 'Extract to outline failed') })
            }}>Extract to outline</button>
          {outlineExtractError && <span role="alert">{outlineExtractError}</span>}
        </div>
      )}
      <div className="fleet-source-editor-body">
        {showFacebar && (
          <div className="fleet-source-editor-facebar" onPointerDown={stopEventPropagation}>
            <div className="fleet-source-editor-faces" role="tablist" aria-label="Editor face">
              {(['raw', 'outline'] as const).map(face => (
                <button
                  key={face}
                  type="button"
                  role="tab"
                  aria-selected={qmdFace === face}
                  className={`fleet-source-editor-face-btn${qmdFace === face ? ' is-active' : ''}`}
                  onClick={() => switchQmdFace(face)}
                >
                  {face === 'raw' ? 'Raw' : 'Outline'}
                </button>
              ))}
              <details className="fleet-source-editor-reading-options">
                <summary title="More reading options">⋯</summary>
                <button type="button" onClick={event => {
                  event.currentTarget.closest('details')?.removeAttribute('open')
                  switchQmdFace('preview')
                }}>
                  Read-only preview
                </button>
              </details>
            </div>
            {qmdFace === 'outline' && (
              <>
                {trackFocus !== null && (
                  <div className="fleet-source-editor-depths" role="group" aria-label="Editing focus">
                    {(['both', 'prose', 'slides'] as const).map(focus => (
                      <button type="button" key={focus} aria-pressed={trackFocus === focus}
                        className={`fleet-source-editor-depth-btn${trackFocus === focus ? ' is-active' : ''}`}
                        onMouseDown={event => event.preventDefault()}
                        onClick={() => { if (cmViewRef.current) chooseTrackFocus(cmViewRef.current, focus) }}>
                        {{ both: 'Both', prose: 'Prose', slides: 'Slides' }[focus]}
                      </button>
                    ))}
                  </div>
                )}
                <button type="button" className={`fleet-source-editor-notes-btn${previewPictures ? ' is-active' : ''}`}
                  aria-pressed={previewPictures} onClick={() => setPreviewPictures(value => !value)}>
                  Pictures
                </button>
                <div className="fleet-source-editor-depths" role="group" aria-label="Outline depth">
                  {([
                    [1, '1', '1: Sections'],
                    [2, '2', '2: Slides'],
                    [3, '3', '3: Top bullets'],
                    [4, '4', '4: Sub-bullets'],
                  ] as const).map(([d, label, tip]) => (
                    <button
                      key={d}
                      type="button"
                      className={`fleet-source-editor-depth-btn${outlineDepth === d ? ' is-active' : ''}`}
                      aria-pressed={outlineDepth === d}
                      title={tip}
                      onClick={() => changeOutlineDepth(d)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <button type="button" className={`fleet-source-editor-notes-btn${previewNotes ? ' is-active' : ''}`}
                  aria-pressed={previewNotes} onClick={() => {
                    const next = !previewNotes
                    setPreviewNotes(next)
                    const view = cmViewRef.current
                    if (view) foldToDepth(view, outlineDepth, { separateNotes: true, showNotes: next })
                  }}>
                  Notes
                </button>
                <button
                  type="button"
                  className="fleet-source-editor-lib-btn"
                  title="Drag onto canvas to place a Library panel, or click to open"
                  aria-label="Deck library"
                  onPointerDown={handleLibraryIconPointerDown}
                >
                  <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
                    <rect x="2" y="3.5" width="8.5" height="9.5" rx="1.3" fill="none" stroke="currentColor" strokeWidth="1.3" />
                    <path d="M5.5 2h7.2A1.3 1.3 0 0 1 14 3.3v8.2" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
                  </svg>
                  <span>Library</span>
                </button>
              </>
            )}
            {qmdFace === 'preview' && (
              <>
                <div className="fleet-source-editor-depths" role="group" aria-label="Preview depth">
                  {([
                    [1, '1', '1: Sections'],
                    [2, '2', '2: Slides'],
                    [3, '3', '3: Main beats'],
                    [4, '4', '4: Sub-bullets'],
                  ] as const).map(([d, label, tip]) => (
                    <button
                      key={d}
                      type="button"
                      className={`fleet-source-editor-depth-btn${previewDepth === d ? ' is-active' : ''}`}
                      aria-pressed={previewDepth === d}
                      title={tip}
                      onClick={() => setPreviewDepth(d)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  className={`fleet-source-editor-notes-btn${previewNotes ? ' is-active' : ''}`}
                  aria-pressed={previewNotes}
                  title="Show speaker notes and .discussion provenance under slides"
                  onClick={() => setPreviewNotes(prev => !prev)}
                >
                  Notes
                </button>
                <button
                  type="button"
                  className={`fleet-source-editor-notes-btn${previewPictures ? ' is-active' : ''}`}
                  aria-pressed={previewPictures}
                  title="Show each slide's picture under its title; click a picture to go to that slide"
                  onClick={() => setPreviewPictures(prev => !prev)}
                >
                  Pictures
                </button>
              </>
            )}
          </div>
        )}
        <div
          className={`fleet-source-editor-split${secondaryFile && sourceSplit ? ' fleet-source-editor-split-active' : ''}`}
          style={showFacebar && qmdFace === 'preview' ? { display: 'none' } : undefined}
        >
          <div
            ref={cmHostRef}
            className="fleet-source-editor-cm fleet-source-editor-pane"
            style={{ order: primaryOnTop ? 0 : 2 }}
          />
          {secondaryFile && sourceSplit && (
            <>
              <div className="fleet-source-editor-seam" aria-hidden="true" style={{ order: 1 }}>
                <span>{basename(sourceSplit.beforeFile)}</span>
                <div />
                <span>{basename(sourceSplit.afterFile)}</span>
              </div>
              <div
                ref={secondaryCmHostRef}
                className="fleet-source-editor-cm fleet-source-editor-pane"
                style={{ order: primaryOnTop ? 2 : 0 }}
              />
            </>
          )}
        </div>
        {showFacebar && qmdFace === 'preview' && (
          <DeckOutlinePreviewFace
            projectName={doc?.projectName || ''}
            sourceFile={file}
            source={previewSourceText || fullSourceRef.current}
            editorState={cmViewRef.current?.state ?? null}
            depth={previewDepth}
            showNotes={previewNotes}
            showPictures={previewPictures}
            activeLine={previewActiveLine}
            writable={isWritablePane}
            onEscape={line => switchQmdFace(prevEditFace, { line })}
            onEnterEditAtLine={(line, reqDepth) => {
              if (reqDepth === 'raw') switchQmdFace('raw', { line })
              else switchQmdFace('outline', { line, outlineDepth: reqDepth })
            }}
            onToggleLockLine={handleToggleLockFromPreview}
            onJumpToDeckLine={line => showLineInDocument(line)}
          />
        )}
        {lockNotice && (
          <div className="fleet-source-editor-lock-notice" role="status" onPointerDown={stopEventPropagation}>
            {lockNotice}
          </div>
        )}
	      </div>
    </div>
  )
}
