import { checkDeckSlidePreservation, isQmdDeck } from '../../shared/deck-slide-preservation.mjs'

export async function skipApproval(fleetStore, id) {
  if (!Number.isSafeInteger(Number(id)) || Number(id) <= 0) return false
  const event = await fleetStore?.getEventById(Number(id))
  return event?.type === 'chat' && (event.from_id || event.from) === 'fleet:skip'
}

export async function checkAgentDeckEdits({ fleetStore, editedBy, approvalId, files, readBefore }) {
  // Human browser edits and unattributed local edits keep their existing path.
  // Only positively agent-attributed submissions enter this policy.
  if (!editedBy) return
  const actor = await fleetStore?.findAgent(editedBy)
  if (actor?.human || (!actor && !String(editedBy).startsWith('fleet:'))) return
  const approved = approvalId != null && await skipApproval(fleetStore, approvalId)
  if (approvalId != null && !approved) throw Object.assign(new Error(`approval_id ${approvalId} is not a chat message from fleet:skip. Cite Skip's explicit instruction for this cut.`), { status: 403 })
  for (const file of files) {
    if (!/\.qmd$/i.test(file.path)) continue
    const before = await readBefore(file.path)
    if (!isQmdDeck(before, file.path)) continue
    const verdict = checkDeckSlidePreservation(before, file.content, { approved })
    if (!verdict.allow) throw Object.assign(new Error(`${file.path}: ${verdict.reason}`), { status: 403 })
  }
}
