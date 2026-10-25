import { extractToken, may, resolveIdentity } from './auth.mjs'

export function mayUseFleetSocket(request) {
  try {
    return may(resolveIdentity(extractToken(request)), { type: 'fleet' }, 'read')
  } catch (error) {
    if (error instanceof URIError) return false
    throw error
  }
}

export function mayPushFleetSocket(ws) {
  const access = ws._fleetAccess
  return !access || !access.required || (access.active && mayUseFleetSocket(access.request))
}

export function sendFleetPush(ws, frame) {
  if (ws?.readyState !== 1 || !mayPushFleetSocket(ws)) return false
  ws.send(typeof frame === 'string' ? frame : JSON.stringify(frame))
  return true
}
