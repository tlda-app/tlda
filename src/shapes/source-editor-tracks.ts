import { MapMode, StateEffect, StateField, type EditorState, type Range, type Text } from '@codemirror/state'
import { Decoration, EditorView, WidgetType } from '@codemirror/view'
import { foldLayoutChange } from './source-editor-fold'

type Track = 'slides' | 'prose'
export type TrackFocus = 'both' | Track
export type TrackBlock = { kind: Track; open: number; close: number; from: number; to: number }
export type TrackGroup = TrackBlock[]

/** Only whitespace may separate paired siblings. A closing column fence, another
 * opener, or shared content between the two makes each a standalone block. */
export function groupTracks(doc: Text, divs: readonly { kind: string; open: number; close: number }[]): TrackGroup[] {
  const blocks = new Map<number, TrackBlock>()
  for (const div of divs) {
    if (div.kind === 'slides' || div.kind === 'prose') {
      blocks.set(div.open, { kind: div.kind, open: div.open, close: div.close, from: doc.line(div.open).from, to: doc.line(div.close).to })
    }
  }
  const groups: TrackGroup[] = []
  for (const block of blocks.values()) {
    const group = [block]
    if (block.kind === 'slides') {
      let next = block.close + 1
      while (next <= doc.lines && !doc.line(next).text.trim()) next++
      const prose = blocks.get(next)
      if (prose?.kind === 'prose') {
        group.push(prose)
        blocks.delete(next)
      }
    }
    groups.push(group)
  }
  return groups
}

type Visibility = { focus: TrackFocus; overrides: ReadonlyMap<number, boolean> }
const focusTrack = StateEffect.define<TrackFocus>()
const toggleBlock = StateEffect.define<{ from: number; open: boolean }>()

export function isTrackOpen(value: Visibility, block: TrackBlock) {
  return value.overrides.get(block.from) ?? (value.focus === 'both' || value.focus === block.kind)
}

/** Keep these folds independent of native heading, list, and chunk folds. An
 * individual override follows its opening fence through local and remote edits. */
export function trackVisibility(groups: (state: EditorState) => TrackGroup[]) {
  return StateField.define<Visibility>({
    create: () => ({ focus: 'both', overrides: new Map() }),
    update(value, tr) {
      let next = value
      if (tr.docChanged && value.overrides.size) {
        const offsets = new Set(groups(tr.state).flat().map(block => block.from))
        const mapped = new Map<number, boolean>()
        for (const [from, open] of value.overrides) {
          const pos = tr.changes.mapPos(from, 1, MapMode.TrackAfter)
          if (pos !== null && offsets.has(pos)) mapped.set(pos, open)
        }
        next = { ...next, overrides: mapped }
      }
      for (const effect of tr.effects) {
        if (effect.is(focusTrack)) next = { focus: effect.value, overrides: new Map() }
        if (effect.is(toggleBlock)) next = { ...next, overrides: new Map(next.overrides).set(effect.value.from, effect.value.open) }
      }
      // A selected passage, or a jump to source inside a folded side, remains editable.
      if (next.focus !== 'both' || next.overrides.size) {
        if (tr.selection || next !== value || tr.docChanged) {
          for (const block of groups(tr.state).flat()) {
            if (!isTrackOpen(next, block) && tr.newSelection.ranges.some(r => r.to > block.from && r.from < block.to)) {
              next = { ...next, overrides: new Map(next.overrides).set(block.from, true) }
            }
          }
        }
      }
      return next
    },
  })
}

function pivot(view: EditorView, effect: StateEffect<unknown>, bar?: HTMLElement, selection?: { anchor: number }) {
  const rect = view.scrollDOM.getBoundingClientRect()
  const visible = bar ?? [...view.contentDOM.querySelectorAll<HTMLElement>('.cm-track-seam')].find(el => {
    const y = el.getBoundingClientRect().top
    return y >= rect.top && y < rect.bottom
  })
  const from = visible?.dataset.trackFrom
  const top = visible?.getBoundingClientRect().top
  view.dispatch({ effects: [effect, view.scrollSnapshot()], selection, annotations: foldLayoutChange.of(true) })
  if (from !== undefined && top !== undefined) {
    view.requestMeasure({
      read: () => view.contentDOM.querySelector<HTMLElement>(`.cm-track-seam[data-track-from="${from}"]`)?.getBoundingClientRect().top,
      write: (after) => { if (after !== undefined) view.scrollDOM.scrollTop += after - top },
    })
  }
}

export function chooseTrackFocus(view: EditorView, focus: TrackFocus) {
  pivot(view, focusTrack.of(focus))
}

class TrackSeam extends WidgetType {
  readonly sides: { block: TrackBlock; open: boolean }[]
  constructor(sides: { block: TrackBlock; open: boolean }[]) { super(); this.sides = sides }
  override eq(other: TrackSeam) {
    return this.sides.length === other.sides.length && this.sides.every(({ block, open }, i) => {
      const side = other.sides[i]
      return open === side.open && block.kind === side.block.kind && block.from === side.block.from && block.to === side.block.to
    })
  }
  override toDOM(view: EditorView) {
    const bar = document.createElement('div')
    bar.className = 'cm-track-seam'
    bar.dataset.trackFrom = String(this.sides[0].block.from)
    for (const { block, open } of this.sides) {
      const button = document.createElement('button')
      button.type = 'button'
      const label = block.kind === 'slides' ? 'Slide outline' : 'Chapter prose'
      button.textContent = label
      button.dataset.track = block.kind
      button.setAttribute('aria-expanded', String(open))
      button.title = `${open ? 'Fold' : 'Open'} ${label.toLowerCase()}`
      button.onmousedown = event => event.preventDefault()
      button.onclick = () => {
        // An explicit close parks a caret in this body at its fold boundary.
        const inside = view.state.selection.ranges.some(r => r.to > block.from && r.from < block.to)
        const anchor = this.sides.length === 2 && block.kind === 'slides' ? block.to : block.from
        pivot(view, toggleBlock.of({ from: block.from, open: !open }), bar, open && inside ? { anchor } : undefined)
      }
      bar.append(button)
    }
    return bar
  }
  override ignoreEvent() { return true }
}

/** Replace the two inner fences with one divider. Folding extends that same
 * replacement upward over slide text or downward over prose. Source is untouched. */
export function decorateTrackGroup(doc: Text, group: TrackGroup, visibility: Visibility, hiddenLine: WidgetType): Range<Decoration>[] {
  const sides = group.map(block => ({ block, open: isTrackOpen(visibility, block) }))
  const [first, second] = sides
  const hide = (n: number) => {
    const line = doc.line(n)
    return Decoration.replace({ block: true, widget: hiddenLine }).range(line.from, line.to)
  }
  const ranges: Range<Decoration>[] = []
  let from = first.block.from
  let to = first.open ? doc.line(first.block.open).to : first.block.to
  if (second) {
    if (first.open) {
      ranges.push(hide(first.block.open))
      from = doc.line(first.block.close).from
    }
    to = second.open ? doc.line(second.block.open).to : second.block.to
    if (second.open) ranges.push(hide(second.block.close))
  } else if (first.open) {
    ranges.push(hide(first.block.close))
  }
  ranges.push(Decoration.replace({ block: true, chapterSeam: true, widget: new TrackSeam(sides) }).range(from, to))
  return ranges
}
