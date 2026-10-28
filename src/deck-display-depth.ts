import { effectiveDepth, sourceSlideOrder } from '../shared/deck-workflow.mjs'

export type Depth = 2 | 3 | 4
export type DepthSelection = { depth: Depth; source: Record<string, string | null>; revision?: string; order?: string[] }
export type DeckDepthChoice = { global?: DepthSelection; slides?: Record<string, DepthSelection> }

export function depthSelections(choice: DeckDepthChoice): DepthSelection[] {
  return [choice.global, ...Object.values(choice.slides || {})].filter(Boolean) as DepthSelection[]
}

export function depthSequenceNotices(choice: DeckDepthChoice, source: string, slides: Array<{ id?: string; title?: string; sourceLine?: number }>) {
  const current = sourceSlideOrder(source, slides) as string[]
  const notices = new Set<string>()
  for (const selection of depthSelections(choice)) {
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

export function dependencyChangeNotice(root: string, changes: Array<{ changed: string[]; deleted: string[] }>) {
  const paths = [...new Set(changes.flatMap(diff => [...diff.changed, ...diff.deleted]))].filter(path => path !== root).sort()
  return paths.length ? `Source dependencies changed since your depth selection: ${paths.join(', ')}. Figures or other visible content may have changed; slide attribution is unavailable.` : ''
}

/** Presentation CSS only. Source, descriptions and reader content stay intact. */
export function applyDeckDepths(doc: Document, choice: DeckDepthChoice) {
  if (!doc.querySelector('.reveal')) return
  let style = doc.getElementById('tlda-display-depth') as HTMLStyleElement | null
  if (!style) {
    style = doc.createElement('style')
    style.id = 'tlda-display-depth'
    style.textContent = `
      section[data-tlda-depth="2"] :is(ul,ol):not(.figure-description):not(:where(.figure-description *,figure *,.r-stack *)) { display:none!important }
      section[data-tlda-depth="3"] li > :is(ul,ol):not(.figure-description):not(:where(.figure-description *,figure *,.r-stack *)) { display:none!important }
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
