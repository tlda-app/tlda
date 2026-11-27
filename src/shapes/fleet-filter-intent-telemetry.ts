import type { TLShapeId } from 'tldraw'
import { hashUiIntentState, type UiIntentTransaction } from '../uiIntentTelemetry'

type FleetFilter = [string, string][][]

export type FleetChatShapeRecord = {
  id: TLShapeId
  type: 'fleet-chat'
  isLocked?: boolean
  props?: {
    filter?: FleetFilter
  }
  meta?: {
    sendTargets?: string[] | null
  }
}

type FleetChatUpdate = {
  id: TLShapeId
  type: 'fleet-chat'
  isLocked?: boolean
  props?: { filter?: FleetFilter }
  meta?: { sendTargets?: string[] | null }
}

export type FleetFilterIntentEditor = {
  getShape(id: TLShapeId): unknown
  updateShape(update: FleetChatUpdate): void
}

type RenderScheduler = (check: () => void) => void

const defaultScheduleRenderCheck: RenderScheduler = (check) => {
  if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    window.requestAnimationFrame(check)
  } else {
    check()
  }
}

function filterHash(shape: FleetChatShapeRecord | undefined) {
  return hashUiIntentState(shape?.props?.filter || [])
}

function asFleetChatShape(value: unknown): FleetChatShapeRecord | undefined {
  if (!value || typeof value !== 'object') return undefined
  const shape = value as Partial<FleetChatShapeRecord>
  return shape.type === 'fleet-chat' && shape.id ? shape as FleetChatShapeRecord : undefined
}

export function applyFilterPreviewWithIntent(
  editor: FleetFilterIntentEditor,
  targetChat: FleetChatShapeRecord,
  preview: FleetFilter,
  intent: UiIntentTransaction | null,
  scheduleRenderCheck: RenderScheduler = defaultScheduleRenderCheck,
  opts?: { clearSendTargets?: boolean },
) {
  const wasLocked = targetChat.isLocked
  // GROUP/DM conversation switches reset any explicit send list to derived
  // routing alongside the filter write; the hashes cover the filter prop and
  // the meta list so a reset-only commit is still detected as a real change.
  // The reset writes null, not undefined: shape meta is raw JSON, where an
  // undefined member fails validation and aborts the whole commit.
  const hashState = (filter: FleetFilter | undefined, sendTargets: string[] | null | undefined) =>
    opts?.clearSendTargets
      ? hashUiIntentState({ filter: filter || [], sendTargets: sendTargets ?? null })
      : hashUiIntentState(filter || [])
  const beforeHash = hashState(targetChat.props?.filter, targetChat.meta?.sendTargets)
  const expectedHash = hashState(preview, undefined)
  const target = { shapeId: targetChat.id, type: 'fleet-chat' }
  intent?.mutationRequest({
    target,
    stateHashBefore: beforeHash,
    requestedStateHash: expectedHash,
  })
  if (wasLocked) editor.updateShape({ id: targetChat.id, type: 'fleet-chat', isLocked: false })
  editor.updateShape({
    id: targetChat.id,
    type: 'fleet-chat',
    props: { filter: preview },
    ...(opts?.clearSendTargets ? { meta: { sendTargets: null } } : null),
  })
  if (wasLocked) editor.updateShape({ id: targetChat.id, type: 'fleet-chat', isLocked: true })

  const updated = asFleetChatShape(editor.getShape(targetChat.id))
  const committedHash = opts?.clearSendTargets
    ? hashState(updated?.props?.filter, updated?.meta?.sendTargets)
    : filterHash(updated)
  if (committedHash === beforeHash) {
    intent?.failure('no-state-change', {
      target,
      stateHashBefore: beforeHash,
      stateHashAfter: committedHash,
      expectedStateHash: expectedHash,
    })
    return { committed: false, reason: 'no-state-change', stateHashAfter: committedHash }
  }
  if (committedHash !== expectedHash) {
    intent?.failure('state-mismatch', {
      target,
      stateHashBefore: beforeHash,
      stateHashAfter: committedHash,
      expectedStateHash: expectedHash,
    })
    return { committed: false, reason: 'state-mismatch', stateHashAfter: committedHash }
  }

  intent?.mutationCommit({
    target,
    stateHashBefore: beforeHash,
    stateHashAfter: committedHash,
    changed: true,
  })
  if (intent) {
    scheduleRenderCheck(() => {
      const rendered = asFleetChatShape(editor.getShape(targetChat.id))
      const renderedHash = opts?.clearSendTargets
        ? hashState(rendered?.props?.filter, rendered?.meta?.sendTargets)
        : filterHash(rendered)
      if (renderedHash === expectedHash) {
        intent.renderConfirmed({
          renderCheck: 'fleet-chat.props.filter',
          stateHashAfter: renderedHash,
          expectedStateHash: expectedHash,
        })
      } else {
        intent.failure('render-mismatch', {
          target,
          renderCheck: 'fleet-chat.props.filter',
          stateHashAfter: renderedHash,
          expectedStateHash: expectedHash,
        })
      }
    })
  }
  return { committed: true, stateHashAfter: committedHash }
}

function sendTargetsHash(shape: FleetChatShapeRecord | undefined) {
  return hashUiIntentState(shape?.meta?.sendTargets || [])
}

export function applySendTargetsPreviewWithIntent(
  editor: FleetFilterIntentEditor,
  targetChat: FleetChatShapeRecord,
  sendTargets: string[],
  intent: UiIntentTransaction | null,
  scheduleRenderCheck: RenderScheduler = defaultScheduleRenderCheck,
) {
  const wasLocked = targetChat.isLocked
  const beforeHash = hashUiIntentState(targetChat.meta?.sendTargets || [])
  const expectedHash = hashUiIntentState(sendTargets)
  const target = { shapeId: targetChat.id, type: 'fleet-chat' }
  intent?.mutationRequest({
    target,
    stateHashBefore: beforeHash,
    requestedStateHash: expectedHash,
  })
  if (wasLocked) editor.updateShape({ id: targetChat.id, type: 'fleet-chat', isLocked: false })
  editor.updateShape({ id: targetChat.id, type: 'fleet-chat', meta: { sendTargets } })
  if (wasLocked) editor.updateShape({ id: targetChat.id, type: 'fleet-chat', isLocked: true })

  const updated = asFleetChatShape(editor.getShape(targetChat.id))
  const committedHash = sendTargetsHash(updated)
  if (committedHash === beforeHash) {
    intent?.failure('no-state-change', {
      target,
      stateHashBefore: beforeHash,
      stateHashAfter: committedHash,
      expectedStateHash: expectedHash,
    })
    return { committed: false, reason: 'no-state-change', stateHashAfter: committedHash }
  }
  if (committedHash !== expectedHash) {
    intent?.failure('state-mismatch', {
      target,
      stateHashBefore: beforeHash,
      stateHashAfter: committedHash,
      expectedStateHash: expectedHash,
    })
    return { committed: false, reason: 'state-mismatch', stateHashAfter: committedHash }
  }

  intent?.mutationCommit({
    target,
    stateHashBefore: beforeHash,
    stateHashAfter: committedHash,
    changed: true,
  })
  if (intent) {
    scheduleRenderCheck(() => {
      const rendered = asFleetChatShape(editor.getShape(targetChat.id))
      const renderedHash = sendTargetsHash(rendered)
      if (renderedHash === expectedHash) {
        intent.renderConfirmed({
          renderCheck: 'fleet-chat.meta.sendTargets',
          stateHashAfter: renderedHash,
          expectedStateHash: expectedHash,
        })
      } else {
        intent.failure('render-mismatch', {
          target,
          renderCheck: 'fleet-chat.meta.sendTargets',
          stateHashAfter: renderedHash,
          expectedStateHash: expectedHash,
        })
      }
    })
  }
  return { committed: true, stateHashAfter: committedHash }
}
