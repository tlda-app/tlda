/** The saved solution stays in the recording; the book displays its native callout. */
export function isMarkingSolutionSnapshot(shape: { type?: unknown; props?: unknown }, exerciseId: string): boolean {
  return shape.type === 'html-snapshot'
    && (shape.props as { label?: unknown } | undefined)?.label === `Solution ${exerciseId}`
}

/** Recover only a known automatic wrap position, never a deliberate drag. */
export function solutionOffsetForSavedMarking(currentX: number, originX: number, records: Array<{ type?: unknown; x?: unknown; props?: unknown }>, exerciseId: string): number | null {
  const snapshots = records.filter(record => record.type === 'html-snapshot')
  const solutions = snapshots.filter(record => isMarkingSolutionSnapshot(record, exerciseId))
  const answers = snapshots.filter(record => !isMarkingSolutionSnapshot(record, exerciseId))
  if (solutions.length !== 1 || answers.length !== 1) return null
  const solutionX = solutions[0].x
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
