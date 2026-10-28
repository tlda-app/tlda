import { effectiveDepth } from '../shared/deck-workflow.mjs'

export type Depth = 2 | 3 | 4
export type DepthSelection = { depth: Depth; source: Record<string, string | null>; revision?: string }
export type DeckDepthChoice = { global?: DepthSelection; slides?: Record<string, DepthSelection> }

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
