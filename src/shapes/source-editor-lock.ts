import { Annotation, EditorState, RangeSet, RangeSetBuilder, StateField, type Extension } from '@codemirror/state'
import { EditorView, GutterMarker, gutter } from '@codemirror/view'
import { parsePandocAttrs } from '../../shared/deck-outline.mjs'

/**
 * Explicit annotation carried ONLY by a trusted human click on the gutter (or
 * Preview face) lock glyph to add or remove `.locked` on a `#` or `##` heading.
 */
export const allowLockToggleAnnotation = Annotation.define<boolean>()

export interface ScannedHeadingLock {
  lineNumber: number
  endLineNumber: number
  level: 1 | 2
  title: string
  ownLocked: boolean
  inheritedLocked: boolean
  locked: boolean
  sectionLineNumber: number | null
  sectionTitle: string | null
  from: number
  to: number
}

const HEADING_RE = /^(#{1,2})[ \t]+(.+?)\s*$/
const TRAILING_ATTRS_RE = /^(#{1,2}[ \t]+)(.*?)([ \t]*\{([^{}\n]*)\})?[ \t]*$/

function isLockedAttrSet(classes: Set<string>, attrs: Record<string, string>): boolean {
  return (
    classes.has('locked') ||
    attrs.locked === 'true' ||
    attrs['data-locked'] === 'true'
  )
}

function tokenizeAttrInner(inner: string): string[] {
  const tokens: string[] = []
  const re = /([A-Za-z_:][A-Za-z0-9_.:-]*=(?:"[^"]*"|'[^']*'|[^\s"'}]+)|#[A-Za-z0-9_.:-]+|\.[A-Za-z0-9_:-]+|[^\s]+)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(inner)) !== null) {
    tokens.push(m[1])
  }
  return tokens
}

function isLockToken(token: string): boolean {
  if (token === '.locked') return true
  const kv = token.match(/^([A-Za-z_:][A-Za-z0-9_.:-]*)=(.*)$/)
  if (!kv) return false
  const key = kv[1]
  const val = kv[2].replace(/^["']|["']$/g, '')
  return (key === 'locked' || key === 'data-locked') && val === 'true'
}

/**
 * Pure line-level toggle of `.locked` on a `#` or `##` heading line.
 * Preserves `#id`, `.library`, `from=`, `rev=`, and any other attributes,
 * and removes `{}` completely when no attributes remain.
 */
export function toggleHeadingLockLine(lineText: string): { nextLine: string; locked: boolean } | null {
  const m = TRAILING_ATTRS_RE.exec(lineText)
  if (!m) return null
  const prefix = m[1]
  const rawTitle = m[2].trimEnd()
  if (!rawTitle) return null
  const attrInner = m[4] ?? ''
  const parsed = parsePandocAttrs(attrInner)
  const currentlyLocked = isLockedAttrSet(parsed.classes, parsed.attrs)
  const existingTokens = attrInner.trim() ? tokenizeAttrInner(attrInner) : []

  if (currentlyLocked) {
    const kept = existingTokens.filter(tok => !isLockToken(tok))
    const suffix = kept.length > 0 ? ` {${kept.join(' ')}}` : ''
    return { nextLine: `${prefix}${rawTitle}${suffix}`, locked: false }
  }

  const nextTokens = [...existingTokens, '.locked']
  return { nextLine: `${prefix}${rawTitle} {${nextTokens.join(' ')}}`, locked: true }
}

/**
 * Scan `#` and `##` headings and their locked spans across `state.doc`,
 * ignoring YAML frontmatter and fenced code blocks.
 */
export function scanHeadingLocks(state: EditorState): ScannedHeadingLock[] {
  const doc = state.doc
  const totalLines = doc.lines
  const rawHeadings: Array<{
    lineNumber: number
    level: 1 | 2
    title: string
    ownLocked: boolean
  }> = []

  let lineNo = 1
  if (totalLines >= 1 && doc.line(1).text.trim() === '---') {
    lineNo = 2
    while (lineNo <= totalLines) {
      const t = doc.line(lineNo).text.trim()
      lineNo++
      if (t === '---' || t === '...') break
    }
  }

  let codeFence: { char: string; len: number } | null = null
  for (; lineNo <= totalLines; lineNo++) {
    const text = doc.line(lineNo).text
    if (!codeFence) {
      const open = text.match(/^[ \t]*(`{3,}|~{3,})/)
      if (open) {
        codeFence = { char: open[1][0], len: open[1].length }
        continue
      }
    } else {
      const closeRe = new RegExp(`^[ \\t]*${codeFence.char}{${codeFence.len},}[ \\t]*$`)
      if (closeRe.test(text)) codeFence = null
      continue
    }

    const hm = HEADING_RE.exec(text)
    if (!hm) continue
    const level = hm[1].length as 1 | 2
    const attrMatch = TRAILING_ATTRS_RE.exec(text)
    const rawTitle = (attrMatch ? attrMatch[2] : hm[2]).trim()
    const attrInner = attrMatch?.[4] ?? ''
    const parsed = parsePandocAttrs(attrInner)
    const ownLocked = isLockedAttrSet(parsed.classes, parsed.attrs)
    rawHeadings.push({ lineNumber: lineNo, level, title: rawTitle, ownLocked })
  }

  const result: ScannedHeadingLock[] = []
  let currentSection: { lineNumber: number; title: string; ownLocked: boolean } | null = null

  for (let i = 0; i < rawHeadings.length; i++) {
    const cur = rawHeadings[i]
    let endLineNumber = totalLines
    for (let j = i + 1; j < rawHeadings.length; j++) {
      if (cur.level === 1 ? rawHeadings[j].level === 1 : rawHeadings[j].level <= 2) {
        endLineNumber = rawHeadings[j].lineNumber - 1
        break
      }
    }
    if (cur.level === 1) {
      currentSection = { lineNumber: cur.lineNumber, title: cur.title, ownLocked: cur.ownLocked }
    }
    const inheritedLocked = cur.level === 2 && Boolean(currentSection?.ownLocked)
    const locked = cur.ownLocked || inheritedLocked
    const startLine = doc.line(cur.lineNumber)
    const endLine = doc.line(Math.max(cur.lineNumber, endLineNumber))
    result.push({
      lineNumber: cur.lineNumber,
      endLineNumber: Math.max(cur.lineNumber, endLineNumber),
      level: cur.level,
      title: cur.title,
      ownLocked: cur.ownLocked,
      inheritedLocked,
      locked,
      sectionLineNumber: cur.level === 2 && currentSection ? currentSection.lineNumber : null,
      sectionTitle: cur.level === 2 && currentSection ? currentSection.title : null,
      from: startLine.from,
      to: endLine.to,
    })
  }

  return result
}

const headingLocksField = StateField.define<ScannedHeadingLock[]>({
  create: state => scanHeadingLocks(state),
  update(value, tr) {
    if (!tr.docChanged) return value
    let rescan = false
    tr.changes.iterChanges((from, to, fromNew, _toNew, inserted) => {
      const oldLine = tr.startState.doc.lineAt(from)
      const newLine = tr.newDoc.lineAt(fromNew)
      // No heading, fence, attribute or frontmatter boundary can change here.
      // Line numbers and titles are unchanged; only the absolute spans move.
      if (to > oldLine.to || inserted.lines !== 1
        || /[#{}`~]|---|\.\.\./.test(oldLine.text + newLine.text)) rescan = true
    })
    return rescan ? scanHeadingLocks(tr.state) : value.map(lock => ({
      ...lock, from: tr.changes.mapPos(lock.from, 1), to: tr.changes.mapPos(lock.to, 1),
    }))
  },
})

export function getHeadingLocks(state: EditorState): ScannedHeadingLock[] {
  return state.field(headingLocksField, false) ?? scanHeadingLocks(state)
}

/**
 * Toggle `.locked` on the `#` or `##` heading at `lineNumber` in `view`.
 * Refuses if `lineNumber` is a `##` slide locked only via its enclosing `#` section.
 */
export function toggleHeadingLockInView(
  view: EditorView,
  lineNumber: number,
): { ok: boolean; locked?: boolean; reason?: string } {
  if (lineNumber < 1 || lineNumber > view.state.doc.lines) {
    return { ok: false, reason: 'Line out of range' }
  }
  const locks = getHeadingLocks(view.state)
  const entry = locks.find(h => h.lineNumber === lineNumber)
  if (entry && entry.inheritedLocked && !entry.ownLocked) {
    const secName = entry.sectionTitle ? `“${entry.sectionTitle}”` : 'the enclosing section'
    return {
      ok: false,
      locked: true,
      reason: `Locked by section ${secName} — click 🔒 on the # section heading to unlock`,
    }
  }
  const line = view.state.doc.line(lineNumber)
  const toggled = toggleHeadingLockLine(line.text)
  if (!toggled) {
    return { ok: false, reason: 'Only # and ## headings can be locked' }
  }
  view.dispatch({
    changes: { from: line.from, to: line.to, insert: toggled.nextLine },
    annotations: [
      allowLockToggleAnnotation.of(true),
      TransactionUserEventToggle,
    ],
  })
  return { ok: true, locked: toggled.locked }
}

import { Transaction } from '@codemirror/state'
const TransactionUserEventToggle = Transaction.userEvent.of('input.lock-toggle')

class HeadingLockMarker extends GutterMarker {
  readonly kind: 'locked' | 'inherited' | 'unlocked'
  readonly label: string
  constructor(kind: 'locked' | 'inherited' | 'unlocked', label: string) {
    super()
    this.kind = kind
    this.label = label
  }
  override eq(other: HeadingLockMarker) {
    return this.kind === other.kind && this.label === other.label
  }
  override toDOM() {
    const span = document.createElement('span')
    span.className = `cm-quarto-lock-glyph cm-quarto-lock-glyph--${this.kind}`
    span.textContent = this.kind === 'unlocked' ? '🔓' : '🔒'
    span.title = this.label
    span.setAttribute('aria-label', this.label)
    return span
  }
}

const SPACER_MARKER = new HeadingLockMarker('unlocked', '')

const quartoLockTheme = EditorView.theme({
  '.cm-gutters .cm-quarto-lock-gutter': {
    width: '16px',
    minWidth: '16px',
    padding: '0 2px 0 0',
  },
  '.cm-quarto-lock-gutter .cm-gutterElement': {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    cursor: 'pointer',
    userSelect: 'none',
    fontSize: '10px',
    lineHeight: '1',
  },
  '.cm-quarto-lock-glyph--locked': {
    opacity: '0.92',
  },
  '.cm-quarto-lock-glyph--inherited': {
    opacity: '0.48',
  },
  '.cm-quarto-lock-glyph--unlocked': {
    opacity: '0',
    transition: 'opacity 120ms ease',
  },
  '.cm-quarto-lock-gutter .cm-gutterElement:hover .cm-quarto-lock-glyph--unlocked': {
    opacity: '0.72',
  },
})

export interface QuartoLockExtensionOptions {
  /** Whether lock enforcement is active for the current file (e.g. `.qmd`). */
  enabled?: () => boolean
  /** True while applying remote Yjs updates so remote sync is never blocked locally. */
  isRemoteSync?: () => boolean
  /** Fired when an edit inside a locked `#` section or `##` slide is refused. */
  onLockedRefusal?: (message: string) => void
  /** Fired after a heading's `.locked` attribute is toggled via the gutter. */
  onLockToggled?: (locked: boolean, title: string) => void
}

/**
 * CodeMirror extension for `.qmd` files:
 * - Gutter lock glyph (`🔒` on locked `#`/`##` headings, subtle `🔓` on hover for unlocked headings)
 * - `EditorState.changeFilter` refusing any non-toggle local edit inside a locked section or slide.
 */
export function quartoLockExtension(options: QuartoLockExtensionOptions = {}): Extension {
  const isEnabled = options.enabled ?? (() => true)
  const isRemote = options.isRemoteSync ?? (() => false)

  const lockFilter = EditorState.changeFilter.of(tr => {
    if (!tr.docChanged) return true
    if (!isEnabled()) return true
    if (isRemote()) return true
    if (tr.annotation(allowLockToggleAnnotation)) return true

    const locks = getHeadingLocks(tr.startState).filter(h => h.ownLocked)
    if (locks.length === 0) return true

    let violated: ScannedHeadingLock | null = null
    tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
      if (violated) return
      for (const lock of locks) {
        if (toA < lock.from || fromA > lock.to) continue
        // Allow inserting a pure newline right before a locked heading (e.g. `O` above it)
        // so long as the insertion point itself is not inside an enclosing locked `#` section.
        if (
          fromA === lock.from &&
          toA === lock.from &&
          inserted.length > 0 &&
          inserted.toString().endsWith('\n')
        ) {
          continue
        }
        violated = lock
        return
      }
    })

    if (violated) {
      const found = violated as ScannedHeadingLock
      const kind = found.level === 1 ? 'Section' : 'Slide'
      options.onLockedRefusal?.(
        `${kind} “${found.title}” is locked — click 🔒 in the gutter to unlock`,
      )
      return false
    }
    return true
  })

  const lockGutter = gutter({
    class: 'cm-quarto-lock-gutter',
    initialSpacer: () => SPACER_MARKER,
    markers(view) {
      if (!isEnabled()) return RangeSet.empty
      const builder = new RangeSetBuilder<GutterMarker>()
      const locks = getHeadingLocks(view.state)
      for (const h of locks) {
        const line = view.state.doc.line(h.lineNumber)
        const kind = h.ownLocked ? 'locked' : h.inheritedLocked ? 'inherited' : 'unlocked'
        const label = h.ownLocked
          ? `Locked “${h.title}” — click to unlock`
          : h.inheritedLocked
            ? `Locked by section “${h.sectionTitle || 'section'}” — click the # section's 🔒 to unlock`
            : `Click to lock “${h.title}”`
        builder.add(line.from, line.from, new HeadingLockMarker(kind, label))
      }
      return builder.finish()
    },
    domEventHandlers: {
      mousedown(_view, _line, event) {
        if (!isEnabled()) return false
        event.preventDefault()
        return true
      },
      click(view, line, event) {
        if (!isEnabled()) return false
        if (!event.isTrusted) return false
        const lineNo = view.state.doc.lineAt(line.from).number
        const locks = getHeadingLocks(view.state)
        const entry = locks.find(h => h.lineNumber === lineNo)
        if (!entry) return false
        event.preventDefault()
        event.stopPropagation()
        const outcome = toggleHeadingLockInView(view, lineNo)
        if (!outcome.ok) {
          if (outcome.reason) options.onLockedRefusal?.(outcome.reason)
          return true
        }
        options.onLockToggled?.(Boolean(outcome.locked), entry.title)
        return true
      },
    },
  })

  return [headingLocksField, lockFilter, lockGutter, quartoLockTheme]
}
