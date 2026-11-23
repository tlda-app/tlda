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
  /** Today's hover-open path for this link. */
  open(link: HTMLElement, eye: HTMLElement): void
  /** Today's leave path, for the pointer leaving the eye toward `related`. */
  close(link: HTMLElement, eye: HTMLElement, related: Element | null): void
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
  const onOver = (e: Event) => {
    const hit = eyeAndLink(e.target)
    if (!hit) return
    const related = (e as MouseEvent).relatedTarget as Node | null
    if (related && hit.eye.contains(related)) return
    if (eyeTriggerOpens('hover', mode())) handlers.open(hit.link, hit.eye)
  }
  const onOut = (e: Event) => {
    const hit = eyeAndLink(e.target)
    if (!hit) return
    const related = (e as MouseEvent).relatedTarget as Element | null
    if (related && hit.eye.contains(related)) return
    handlers.close(hit.link, hit.eye, related)
  }
  const onDown = (e: Event) => {
    if (!eyeAndLink(e.target)) return
    // Not a drag, a text selection, or a press on the link beside it.
    e.preventDefault()
    e.stopPropagation()
  }
  const onClick = (e: Event) => {
    const hit = eyeAndLink(e.target)
    if (!hit) return
    e.preventDefault()
    e.stopPropagation()
    if (eyeTriggerOpens('click', mode())) handlers.open(hit.link, hit.eye)
  }
  root.addEventListener('mouseover', onOver)
  root.addEventListener('mouseout', onOut)
  root.addEventListener('pointerdown', onDown, true)
  root.addEventListener('click', onClick, true)
  return () => {
    root.removeEventListener('mouseover', onOver)
    root.removeEventListener('mouseout', onOut)
    root.removeEventListener('pointerdown', onDown, true)
    root.removeEventListener('click', onClick, true)
  }
}
