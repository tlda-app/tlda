import { log } from './logger'

/**
 * One client-log line each time a text field gains focus: which field, what the
 * last press landed on, with which pointer, how long before, and the stack of
 * whatever moved focus. A tablet's on-screen keyboard opens on exactly this
 * event, and nothing else records it (Skip's S11, 2026-12-02: the keyboard
 * "pops up on some but not all canvas taps").
 */
export function isTextEntry(el: Element | null): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false
  if (el.isContentEditable) return true
  if (el instanceof HTMLTextAreaElement) return !el.readOnly
  if (el instanceof HTMLInputElement) {
    return !el.readOnly && !['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit'].includes(el.type)
  }
  return false
}

function describe(el: Element | null, depth = 4): string {
  const parts: string[] = []
  for (let e = el; e && parts.length < depth; e = e.parentElement) {
    const cls = typeof e.className === 'string' ? e.className.split(/\s+/).filter(Boolean).slice(0, 2).join('.') : ''
    parts.push(`${e.tagName.toLowerCase()}${cls ? '.' + cls : ''}`)
  }
  return parts.join(' < ')
}

export function installEditableFocusLog(win: Window = window) {
  let press: { at: number; pointerType: string; target: string; onField: boolean } | null = null
  win.addEventListener('pointerdown', e => {
    const target = e.target as Element | null
    press = { at: performance.now(), pointerType: e.pointerType, target: describe(target), onField: isTextEntry(target) || !!target?.closest?.('[contenteditable=""], [contenteditable="true"], textarea, input') }
  }, true)
  win.document.addEventListener('focusin', e => {
    const field = e.target as Element | null
    if (!isTextEntry(field)) return
    log.metric('editable-focus', 'text field focused', {
      field: describe(field),
      press: press ? { ...press, msBefore: Math.round(performance.now() - press.at) } : null,
      stack: (new Error().stack || '').split('\n').slice(2, 10).map(s => s.trim()),
    })
  }, true)
}
