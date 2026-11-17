import type { DeckOutlineSectionNode, DeckOutlineSlideNode, ParsedDeckOutline } from '../shared/deck-outline.mjs'
import type { SlideCopyableBlock } from './deckLibraryCopy'
import type { CaptureSourceBox } from './linearizeDeckExport'

const emptyBacking = () => ({ subBulletCount: 0, deepBulletCount: 0, figureCount: 0, tableCount: 0,
  setupChunkCount: 0, hasNotes: false, notePreview: null, byId: {}, entries: [] })

export function sectionPictureNode(section: DeckOutlineSectionNode, source: string): DeckOutlineSlideNode {
  // A section picture owns only its heading/epigraph/notes, never the slides
  // beneath it. Copying it must not silently copy that whole section.
  const endLine = section.slides[0] ? section.slides[0].sourceLine - 1 : section.endLine
  return { ...section, kind: 'slide', sectionTitle: null, sectionId: null, endLine,
    rawSource: source.split('\n').slice(section.sourceLine - 1, endLine).join('\n'),
    frames: 1, empty: false, items: section.epigraphItems, backing: emptyBacking() }
}

export function titlePictureNode(title: NonNullable<ParsedDeckOutline['titleSlide']>): DeckOutlineSlideNode {
  return { ...title, kind: 'slide', explicitId: title.id, rawTitle: title.title,
    sectionTitle: null, sectionId: null, sourceLine: 0, endLine: 0, rawSource: '', frames: 1,
    locked: false, library: false, unplaced: false, empty: false, items: [], notes: [], backing: emptyBacking() }
}

/** A capture's own source stamps, matched only to blocks from that revision. */
export function pictureCopyBoxes(boxes: CaptureSourceBox[], file: string, blocks: SlideCopyableBlock[]) {
  const normalized = file.replace(/^\.\//, '')
  return blocks.flatMap(block => {
    const matching = boxes.filter(box => (!box.file || box.file.replace(/^\.\//, '') === normalized)
      && box.line >= block.sourceLine && box.line <= block.endLine)
    if (!matching.length) return []
    const left = Math.min(...matching.map(box => box.left))
    const top = Math.min(...matching.map(box => box.top))
    const right = Math.max(...matching.map(box => box.left + box.width))
    const bottom = Math.max(...matching.map(box => box.top + box.height))
    return [{ block, left, top, width: right - left, height: bottom - top }]
  })
}
