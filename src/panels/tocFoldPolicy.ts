// The ranks a TOC row can sit at, top-down. `divider` is deliberately not a
// rank: it is a visual separator that never folds and never counts toward
// any level's multiplicity.
export const TOC_LEVEL_RANK: Record<string, number> = {
  part: 0,
  chapter: 1,
  section: 2,
  subsection: 3,
  subsubsection: 4,
}

// Which ranks can sit directly under a row of a given rank. A row is a
// parent exactly when the next row's rank is one of these — in a well-formed
// outline the next row after a parent is its first child or a non-child.
export const TOC_CHILDREN: Record<string, string[]> = {
  part: ['chapter', 'section', 'subsection', 'subsubsection'],
  chapter: ['section', 'subsection', 'subsubsection'],
  section: ['subsection', 'subsubsection'],
  subsection: ['subsubsection'],
}

// Skip, 2026-10-02: "2 real levels, starting from the first level that has
// more than one thing, open" — no matter what the root is. A real level is a
// rank with more than one row; lone wrapper ranks never consume the budget.
// Ranks at or above the last open real level start expanded (their children
// show); parents below it start folded. With fewer real levels than the
// budget there is no multiplicity worth folding, so everything starts open.
//
// The budget is 2 on single-document paths, his rule where he stated it. A
// whole-book TOC carries three real levels (part/chapter/section), so two
// open shows every section of every chapter; the book path passes 1.
export function computeRealLevelFolded(items: Array<{ level: string }>, levelsOpen = 2): Set<number> {
  const counts = [0, 0, 0, 0, 0]
  for (const item of items) {
    const rank = TOC_LEVEL_RANK[item.level]
    if (rank !== undefined) counts[rank]++
  }
  let openThrough = -1
  let found = 0
  for (let rank = 0; rank < counts.length; rank++) {
    if (counts[rank] > 1) {
      found++
      openThrough = rank
      if (found >= levelsOpen) break
    }
  }
  if (found < levelsOpen) return new Set<number>()
  const set = new Set<number>()
  for (let i = 0; i < items.length; i++) {
    const rank = TOC_LEVEL_RANK[items[i].level]
    if (rank === undefined || rank <= openThrough) continue
    const next = items[i + 1]
    if (!next) continue
    const children = TOC_CHILDREN[items[i].level]
    if (children && children.includes(next.level)) {
      set.add(i)
    }
  }
  return set
}
