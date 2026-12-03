import { effectiveDepth, sourceAtDepth, sourceSlideOrder } from '../shared/deck-workflow.mjs'

export type Depth = 2 | 3 | 4
export type DepthSelection = { depth: Depth; source: Record<string, string | null>; revision?: string; order?: string[] }
export type DeckDepthChoice = { global?: DepthSelection; slides?: Record<string, DepthSelection> }

export function depthSelections(choice: DeckDepthChoice): DepthSelection[] {
  return [choice.global, ...Object.values(choice.slides || {})].filter(Boolean) as DepthSelection[]
}

export function depthContentNotices(choice: DeckDepthChoice, sources: Record<string, string | null>, slides: Array<{ id?: string }>) {
  const changed: string[] = []
  const unavailable: string[] = []
  slides.forEach((slide, index) => {
    const id = slide.id || ''
    const selected = choice.slides?.[id] || choice.global
    if (!selected) return
    const label = `${index + 1} (depth ${selected.depth})`
    // Generated slides (including Quarto's title slide) may have no source
    // heading. Missing attribution is not evidence that content changed.
    if (sources[id] == null || selected.source[id] == null) {
      const missing = [
        ...(sources[id] == null ? ['current source mapping'] : []),
        ...(selected.source[id] == null ? ['saved baseline'] : []),
      ]
      unavailable.push(`${label}: ${missing.join(' and ')} missing`)
    } else if (selected.source[id] !== sourceAtDepth(sources[id], selected.depth)) changed.push(label)
  })
  return [
    ...(changed.length ? [`Content changed at or above your selected depth: slide ${changed.join(', ')}.`] : []),
    ...(unavailable.length ? [`Slide source comparison unavailable: slide ${unavailable.join('; slide ')}.`] : []),
  ]
}

export function depthSequenceNotices(choice: DeckDepthChoice, source: string, slides: Array<{ id?: string; title?: string; sourceLine?: number }>) {
  const selections = depthSelections(choice)
  if (!selections.length) return []
  const current = sourceSlideOrder(source, slides) as string[]
  const notices = new Set<string>()
  for (const selection of selections) {
    if (!selection.order) {
      notices.add('Prior slide order unavailable for this depth selection.')
      continue
    }
    const removed = selection.order.filter(id => !current.includes(id))
    if (removed.length) {
      const names = removed.map(id => selection.source[id]?.match(/^#{1,2}\s+(.+?)(?:\s*\{[^}]*\})?$/m)?.[1] || id)
      notices.add(`Reviewed slides removed since your depth selection: ${names.join(', ')}.`)
    }
    const retained = selection.order.filter(id => current.includes(id))
    if (JSON.stringify(retained) !== JSON.stringify(current.filter(id => retained.includes(id)))) notices.add('Reviewed slide order changed since your depth selection.')
  }
  return [...notices]
}

/**
 * Bounded on purpose: this joins names into one sentence, so without a limit
 * it gets less readable the more it has to say, and a comparison against an
 * old revision could hand the reader a sentence of a thousand filenames. The
 * count is the part that carries at any size; the names help only while they
 * can still be read.
 */
const NOTICE_NAMES = 12

export function dependencyChangeNotice(root: string, changes: Array<{ changed: string[]; deleted: string[] }>) {
  const paths = [...new Set(changes.flatMap(diff => [...diff.changed, ...diff.deleted]))].filter(path => path !== root).sort()
  if (!paths.length) return ''
  const shown = paths.slice(0, NOTICE_NAMES).join(', ')
  const rest = paths.length - NOTICE_NAMES
  const listed = rest > 0 ? `${paths.length} source dependencies changed since your depth selection, including ${shown}, and ${rest} more` : `Source dependencies changed since your depth selection: ${shown}`
  return `${listed}. Figures or other visible content may have changed; slide attribution is unavailable.`
}

/** Presentation CSS only. Source, descriptions and reader content stay intact. */
export function applyDeckDepths(doc: Document, choice: DeckDepthChoice) {
  if (!doc.querySelector('.reveal')) return
  let style = doc.getElementById('tlda-display-depth') as HTMLStyleElement | null
  if (!style) {
    style = doc.createElement('style')
    style.id = 'tlda-display-depth'
    style.textContent = `
      section[data-tlda-depth="2"] :is(ul,ol):not(.figure-description):not(:where(.figure-description *,figure *,aside.notes *)) { display:none!important }
      section[data-tlda-depth="3"] li > :is(ul,ol):not(.figure-description):not(:where(.figure-description *,figure *,aside.notes *)) { display:none!important }
    `
    doc.head.appendChild(style)
  }
  for (const section of doc.querySelectorAll<HTMLElement>('.reveal section.slide, .reveal section.quarto-title-block, .reveal section.footnotes')) {
    section.dataset.tldaDepth = String(effectiveDepth(choice, section.id))
  }
}

export function clearDeckDepths(doc: Document) {
  doc.getElementById('tlda-display-depth')?.remove()
  doc.querySelectorAll('[data-tlda-depth]').forEach(section => section.removeAttribute('data-tlda-depth'))
}
