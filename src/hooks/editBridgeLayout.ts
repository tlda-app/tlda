/**
 * Edit bridge layout and hand-off payload — the parts with no React and no
 * browser in them.
 *
 * Separated from the hook so the arithmetic that decides where a card sits,
 * and the brief that carries a person's judgment to an agent, can be exercised
 * directly. Inside the hook they could only be reached by importing the shape
 * modules, which need a served page to load at all.
 */

import { EDIT_CARD_H, EDIT_CARD_W } from '../../shared/edit-card-metrics.mjs'

const CARD_GAP_X = 40
const CARD_GAP_Y = 24

export { CARD_GAP_X, CARD_GAP_Y }

export interface BridgeEditor {
  agentId: string
  name: string | null
  taskId: string | null
  files: string[]
}

/** What an edit did to the writing, summarised by the server. */
export interface BridgeChange {
  kind: 'addition' | 'deletion' | 'replacement'
  addedWords: number
  removedWords: number
  rewordedWords: number
  hunkCount: number
  excerpt: {
    file: string | null
    before: string
    after: string
    beforeParts?: { text: string; changed: boolean }[]
    afterParts?: { text: string; changed: boolean }[]
  } | null
}

export interface BridgeBuild {
  hash: string
  timestamp: number
  message: string
  files: string[]
  editors: BridgeEditor[]
  change: BridgeChange | null
}

/**
 * Where the bridge's cards go, in the gap the widened compare opens up.
 *
 * ONE COLUMN, in order. Consecutive builds are always neighbours, and that is
 * the property the layout exists to have: §7 asks a person to perceive
 * "repeated attempts", "corrections", and "places where later edits partially
 * undo earlier ones", and none of those can be seen if the two cards are not
 * next to each other.
 *
 * This wrapped every six cards until a photographer checked it. On a
 * seven-build interval the revert pair was builds six and seven -- the bottom
 * of the first column and the top of the second, about 1,460px apart
 * diagonally -- so the one relationship in that history worth seeing was the
 * one the layout had pulled apart. The wrap was mine and it was for
 * compactness; the spec's own picture of a bridge is a line, not a grid.
 */
export function cardLayout(index: number, originX: number, originY: number) {
  return {
    x: originX,
    y: originY + index * (EDIT_CARD_H + CARD_GAP_Y),
  }
}

/**
 * Where a deck bridge's cards go: ONE ROW, left to right, in the gap between
 * the live deck and the old deck below it. A deck compares top to bottom with
 * its slides aligned by id, so the gap that opens is vertical and the cards
 * stay in line with the slides they describe.
 */
export function deckCardLayout(index: number, originX: number, originY: number) {
  return {
    x: originX + index * (EDIT_CARD_W + CARD_GAP_X),
    y: originY,
  }
}

/**
 * Where a deck bridge's row of cards starts: just under the live deck, at the
 * left edge of what the reader is looking at when the bridge opens.
 */
export function deckCardOrigin(liveBottom: number, viewportLeft: number) {
  return { x: viewportLeft + CARD_GAP_X, y: liveBottom + CARD_GAP_Y }
}

/**
 * The vertical gap between the live deck and the old deck while the bridge is
 * open: one card high, with a margin above and below. Zero when there is
 * nothing to show.
 */
export function deckBridgeGapHeight(count: number): number {
  if (count <= 0) return 0
  return EDIT_CARD_H + CARD_GAP_Y * 2
}

/**
 * Whether a deck's gap between the two decks has to stay open. It does while
 * the bridge shows cards, and also while any edit card exists in the room: a
 * card from an earlier session, or one an agent created, sits at the bridge's
 * row, and with the gap shut it would lie over the old deck. Nothing is
 * deleted to avoid that.
 */
export function deckGapHeightNeeded(bridgeOpenWithBuilds: boolean, editCardCount: number): number {
  return deckBridgeGapHeight(bridgeOpenWithBuilds || editCardCount > 0 ? 1 : 0)
}

/** The few editor calls the card placement needs, so it can run without tldraw. */
export interface CardEditor {
  getShape(id: string): { props?: { note?: string; noteAuthor?: string } } | undefined
  updateShape(partial: Record<string, unknown>): void
  createShape(shape: Record<string, unknown>): void
}

/**
 * Put a card at its place in the row or column for each build, keyed on the
 * build hash. A card that already exists, from an earlier session or created by
 * an agent at the origin, is moved to its place with its note and author
 * carried across untouched; a missing one is created. Nothing is deleted here.
 * Returns the ids it placed and, separately, the ones it created: only those
 * are the bridge's own scaffolding to take down again.
 */
export function placeBridgeCards(
  editor: CardEditor,
  builds: BridgeBuild[],
  idOf: (hash: string) => string,
  place: (index: number) => { x: number; y: number },
): { placed: Set<string>; created: Set<string> } {
  const wanted = new Set<string>()
  const created = new Set<string>()
  builds.forEach((build, index) => {
    const id = idOf(build.hash)
    wanted.add(id)
    const { x, y } = place(index)
    const props = {
      w: EDIT_CARD_W,
      h: EDIT_CARD_H,
      hash: build.hash,
      timestamp: build.timestamp,
      filesJson: JSON.stringify(build.files),
      editorsJson: JSON.stringify(build.editors),
      changeJson: build.change ? JSON.stringify(build.change) : '',
    }
    const existing = editor.getShape(id)
    if (existing) {
      // The note is whoever wrote it's, not ours: an agent may have written it
      // while the bridge was closed, and re-reading the interval must not unsign it.
      editor.updateShape({
        id, type: 'edit-card', x, y,
        props: { ...props, note: existing.props?.note ?? '', noteAuthor: existing.props?.noteAuthor ?? '' },
      })
    } else {
      editor.createShape({ id, type: 'edit-card', x, y, props: { ...props, note: '', noteAuthor: '' } })
      created.add(id)
    }
  })
  return { placed: wanted, created }
}

/** The extra width the compare column moves out by to make room for cards. */
export function bridgeGapWidth(count: number): number {
  if (count <= 0) return 0
  return EDIT_CARD_W + CARD_GAP_X * 2
}

/**
 * The cleanup brief: the interval, and what a person said about it.
 *
 * This is the payload the whole feature exists to produce -- the point is that
 * a person supplies judgment cheaply and an agent does the integration, so
 * what leaves here has to carry the judgment and enough context to act on it:
 * which versions, which builds, which files, who edited them, and the note.
 *
 * Builds nobody annotated are listed without commentary rather than dropped.
 * An interval is a sequence, and an agent told only about the annotated builds
 * would be reading a different history from the one the person looked at.
 */
export function buildCleanupBrief(
  from: string,
  to: string,
  builds: BridgeBuild[],
  notes: Map<string, string>,
): string {
  const lines = [
    `Clean up the interval \`${from.slice(0, 7)}..${to.slice(0, 7)}\` using these annotations.`,
    '',
    `${builds.length} build${builds.length === 1 ? '' : 's'} between the two versions, oldest first.`,
    '',
  ]
  for (const build of builds) {
    const who = build.editors.length
      ? build.editors.map(e => e.name || e.agentId).join(', ')
      : 'no recorded author'
    lines.push(`- \`${build.hash.slice(0, 7)}\` ${new Date(build.timestamp).toISOString()} — ${who}`)
    if (build.files.length) lines.push(`  files: ${build.files.join(', ')}`)
    // What it did, not only where. An agent asked to clean up an interval from
    // a list of filenames has to go and diff every build itself, which is the
    // bookkeeping this feature exists to take off a person -- handing it
    // straight back to the agent is no better.
    if (build.change) {
      const c = build.change
      lines.push(c.kind === 'replacement'
        ? `  rewrote ~${c.rewordedWords} words (+${c.addedWords}/-${c.removedWords})`
        : `  ${c.kind}: +${c.addedWords}/-${c.removedWords} words`)
      if (c.excerpt?.before) lines.push(`    was: ${c.excerpt.before}`)
      if (c.excerpt?.after) lines.push(`    now: ${c.excerpt.after}`)
    }
    const note = notes.get(build.hash)?.trim()
    if (note) lines.push(`  note: ${note}`)
  }
  return lines.join('\n')
}

