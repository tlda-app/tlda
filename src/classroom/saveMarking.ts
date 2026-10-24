/** Save the selected student's feedback before grading or leaving their work. */
export async function saveMarking({ save, hasSavedMarking, grade, advance }: {
  save: () => Promise<boolean>
  hasSavedMarking: () => boolean
  grade: () => Promise<unknown>
  advance?: () => Promise<unknown>
}): Promise<boolean> {
  if (!await save()) return false
  if (!hasSavedMarking()) throw new Error('Feedback was not placed; this student is still selected.')
  await grade()
  await advance?.()
  return true
}

export function markingSaveAction(index: number, total: number, canSave: boolean) {
  const hasNext = index >= 0 && index < total - 1
  return { label: hasNext ? 'Save & next' : 'Save', disabled: !canSave || index < 0 || total === 0, hasNext }
}
