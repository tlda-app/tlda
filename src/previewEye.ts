/**
 * The preview eye: the only place a link's preview is triggered from.
 *
 * Skip, 2026-11-22: "have a little eye icon next to currently hoverable links
 * that we click instead of hovering the link. or like an option whether to
 * hover or click the eye in settings." And 2026-11-23: put the eye before the
 * link; nothing else about what happens changes. The eye opens exactly the
 * preview hovering the link used to open, in the same place; clicking the
 * link's words does what it always did.
 *
 * Each surface keeps its own open and close paths. This module only decides
 * when they run: resting on the eye (Hover) or clicking it (Click), chosen per
 * device in Preferences → Input → Link previews. Clicking the eye opens the
 * preview in either mode, as the source editor's and deck outline's eyes
 * always have.
 */
import { getReadabilityProfile } from './readabilityProfile'

export type LinkPreviewMode = 'click' | 'hover'

export const PREVIEW_EYE_CLASS = 'tlda-preview-eye'

/** The current device's choice. The default lives in DEFAULT_READABILITY_PROFILE. */
export function linkPreviewMode(): LinkPreviewMode {
  return getReadabilityProfile().linkPreview
}

/**
 * How long an eye trigger waits before its preview opens. Resting on the eye
 * waits `hoverMs`, so a pointer passing over it opens nothing; a click or a
 * tap is the reader asking, so it opens at once.
 */
export function eyeOpenDelayMs(trigger: unknown, hoverMs: number): number {
  return trigger === 'hover' ? hoverMs : 0
}

/** Whether a trigger of this kind opens a preview under `mode`. */
export function eyeTriggerOpens(trigger: unknown, mode: LinkPreviewMode): boolean {
  return trigger === 'click' || (trigger === 'hover' && mode === 'hover')
}

/** The link an eye stands before. */
export function previewEyeLink(eye: Element | null | undefined): HTMLElement | null {
  const next = eye?.nextElementSibling
  return next instanceof Element ? next as HTMLElement : null
}

function makeEye(doc: Document): HTMLElement {
  // Empty: the glyph is CSS, so the eye adds no text to messages, copies,
  // labels or mark offsets.
  const eye = doc.createElement('span')
  eye.className = PREVIEW_EYE_CLASS
  eye.setAttribute('role', 'button')
  eye.setAttribute('aria-label', 'Preview')
  eye.setAttribute('title', 'Preview')
  return eye
}

/**
 * Put an eye immediately before each outermost element at or under `root` that
 * matches `selector` (and `accept`, when given) and does not already have one.
 * Returns how many it added.
 */
export function insertPreviewEyes(
  root: ParentNode,
  selector: string,
  accept: (link: HTMLElement) => boolean = () => true,
): number {
  let added = 0
  const links = Array.from(root.querySelectorAll<HTMLElement>(selector))
  if (root instanceof Element && root.matches(selector)) links.unshift(root as HTMLElement)
  for (const link of links) {
    if (link.parentElement?.closest(selector)) continue
    if (!accept(link)) continue
    if (link.previousElementSibling?.classList.contains(PREVIEW_EYE_CLASS)) continue
    link.before(makeEye(link.ownerDocument))
    added++
  }
  return added
}

export type PreviewEyeHandlers = {
  /** Today's hover-open path for this link, told what triggered it. */
  open(link: HTMLElement, eye: HTMLElement, trigger: 'hover' | 'click'): void
  /**
   * Today's leave path, for the pointer leaving the eye toward `related`, or
   * for a dismissal: a press on `related` outside the eye, or Esc (`related`
   * null). Returns false when it keeps the preview because `related` is inside
   * it.
   */
  close(link: HTMLElement, eye: HTMLElement, related: Element | null, dismiss: boolean): void | boolean
}

/**
 * Delegate eye triggers under `root` to `handlers` for eyes whose link matches
 * `selector`. Resting on a link's words does nothing. Returns the unbind.
 */
export function bindPreviewEyes(
  root: HTMLElement | Document,
  selector: string,
  handlers: PreviewEyeHandlers,
  mode: () => LinkPreviewMode = linkPreviewMode,
): () => void {
  const eyeAndLink = (target: EventTarget | null) => {
    const eye = (target as Element | null)?.closest?.(`.${PREVIEW_EYE_CLASS}`) as HTMLElement | null
    const link = previewEyeLink(eye)
    return eye && link?.matches(selector) ? { eye, link } : null
  }
  // The eye whose preview is open, so a tap elsewhere or Esc can close it. On a
  // touch screen nothing else does: the leave path runs on `mouseout`, which a
  // phone sends only when the next tap lands on something it thinks clickable.
  let opened: { eye: HTMLElement; link: HTMLElement } | null = null
  const open = (hit: { eye: HTMLElement; link: HTMLElement }, trigger: 'hover' | 'click') => {
    opened = hit
    handlers.open(hit.link, hit.eye, trigger)
  }
  const dismiss = (related: Element | null) => {
    if (!opened) return
    const { link, eye } = opened
    if (handlers.close(link, eye, related, true) !== false) opened = null
  }
  const onOver = (e: Event) => {
    const hit = eyeAndLink(e.target)
    if (!hit) return
    const related = (e as MouseEvent).relatedTarget as Node | null
    if (related && hit.eye.contains(related)) return
    if (eyeTriggerOpens('hover', mode())) open(hit, 'hover')
  }
  const onOut = (e: Event) => {
    const hit = eyeAndLink(e.target)
    if (!hit) return
    const related = (e as MouseEvent).relatedTarget as Element | null
    if (related && hit.eye.contains(related)) return
    handlers.close(hit.link, hit.eye, related, false)
  }
  let touchDown: { eye: HTMLElement; x: number; y: number } | null = null
  let touchOpenedAt = -Infinity
  const onDown = (e: Event) => {
    const hit = eyeAndLink(e.target)
    if (!hit) return
    const pointer = e as PointerEvent
    touchDown = pointer.pointerType === 'touch' || pointer.pointerType === 'pen'
      ? { eye: hit.eye, x: pointer.clientX, y: pointer.clientY }
      : null
    // Not a drag, a text selection, or a press on the link beside it.
    e.preventDefault()
    e.stopPropagation()
  }
  // A tap is the touch click. The chat cancels the click a tap would make
  // (its own chips open from pointerup for the same reason), so the eye opens
  // on the lift, unless the finger moved: that was a scroll.
  const onUp = (e: Event) => {
    const down = touchDown
    touchDown = null
    const hit = eyeAndLink(e.target)
    if (!down || !hit || hit.eye !== down.eye) return
    const pointer = e as PointerEvent
    if (Math.abs(pointer.clientX - down.x) > 16 || Math.abs(pointer.clientY - down.y) > 16) return
    e.stopPropagation()
    touchOpenedAt = e.timeStamp
    if (eyeTriggerOpens('click', mode())) open(hit, 'click')
  }
  const onClick = (e: Event) => {
    const hit = eyeAndLink(e.target)
    if (!hit) return
    e.preventDefault()
    e.stopPropagation()
    if (e.timeStamp - touchOpenedAt < 700) return
    if (eyeTriggerOpens('click', mode())) open(hit, 'click')
  }
  // A press outside the eye closes its preview through the surface's own leave
  // path, given what was pressed, so a press inside the preview keeps it.
  const onOutsideDown = (e: Event) => {
    if (!opened) return
    const target = e.target instanceof Element ? e.target : null
    if (target && opened.eye.contains(target)) return
    dismiss(target)
  }
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') dismiss(null)
  }
  const doc = root.ownerDocument ?? (root as Document)
  root.addEventListener('mouseover', onOver)
  root.addEventListener('mouseout', onOut)
  root.addEventListener('pointerdown', onDown, true)
  root.addEventListener('pointerup', onUp, true)
  root.addEventListener('click', onClick, true)
  doc.addEventListener('pointerdown', onOutsideDown, true)
  doc.addEventListener('keydown', onKey, true)
  return () => {
    root.removeEventListener('mouseover', onOver)
    root.removeEventListener('mouseout', onOut)
    root.removeEventListener('pointerdown', onDown, true)
    root.removeEventListener('pointerup', onUp, true)
    root.removeEventListener('click', onClick, true)
    doc.removeEventListener('pointerdown', onOutsideDown, true)
    doc.removeEventListener('keydown', onKey, true)
  }
}
