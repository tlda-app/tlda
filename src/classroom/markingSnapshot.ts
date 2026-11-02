/** Only a complete, unambiguous solution/answer pair identifies a copy to hide or move. */
export function markingSolutionSnapshot<T extends { type?: unknown; props?: unknown }>(records: T[], exerciseId: string): T | null {
  const snapshots = records.filter(shape => shape.type === 'html-snapshot')
  if (snapshots.length !== 2) return null
  const solutions = snapshots.filter(shape => (shape.props as { label?: unknown } | undefined)?.label === `Solution ${exerciseId}`)
  return solutions.length === 1 ? solutions[0] : null
}

/** Recover only a known automatic wrap position, never a deliberate drag. */
export function solutionOffsetForSavedMarking(currentX: number, originX: number, records: Array<{ type?: unknown; x?: unknown; props?: unknown }>, exerciseId: string): number | null {
  const snapshots = records.filter(record => record.type === 'html-snapshot')
  const solution = markingSolutionSnapshot(snapshots, exerciseId)
  const answers = snapshots.filter(record => record !== solution)
  if (!solution || answers.length !== 1) return null
  const solutionX = solution.x
  const answerX = answers[0].x
  if (typeof solutionX !== 'number' || !Number.isFinite(solutionX)
    || typeof answerX !== 'number' || !Number.isFinite(answerX)
    || !Number.isFinite(currentX) || !Number.isFinite(originX)) return null
  // A native page settling can shift the automatic position by a fraction of
  // a page unit. Keep deliberate moves beyond one unit out of this recovery.
  return Math.abs(currentX - answerX) <= 1 || Math.abs(currentX - originX) <= 1
    ? originX - solutionX
    : null
}
