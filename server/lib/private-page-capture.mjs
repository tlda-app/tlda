import { snapshotResources } from '../../shared/html-snapshot-resources.mjs'
import { serializePrivatePage, installPrivatePageCapture, installPrivateExercisePreparation, sameCaptureIdentity } from '../../shared/private-page-capture.mjs'

/** Optional private instrumentation; admission/configuration belongs to caller. */
export function privatePageCaptureScript(policy) {
  if (!policy) return ''
  const identity = policy.identity
  if (!Array.isArray(policy.parentOrigins) || !policy.parentOrigins.length
    || policy.parentOrigins.some(origin => typeof origin !== 'string' || new URL(origin).origin !== origin || !/^https?:/.test(origin))
    || !identity || !identity.documentKey || !identity.file || !identity.resolvedFile || !/^[0-9a-f]{64}$/.test(identity.pageSha256)
    || !Object.hasOwn(identity, 'build')) throw new Error('Invalid private page capture policy')
  const json = JSON.stringify({ parentOrigins: policy.parentOrigins, identity }).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
  const dependencies = `${json},${serializePrivatePage.toString()},${snapshotResources.toString()},${sameCaptureIdentity.toString()}`
  return `<script>${policy.exerciseOnly ? '' : `(${installPrivatePageCapture.toString()})(${dependencies});`}(${installPrivateExercisePreparation.toString()})(${dependencies});</script>`
}

/** Report a denied navigation through the same capture error response, never a snapshot. */
function installPrivatePageRefusal(policy) {
  function receive(event) {
    const message = event.data
    if (event.source !== window.parent || !policy.parentOrigins.includes(event.origin)
      || message?.type !== 'tlda-private-page-capture' || message.version !== 1
      || typeof message.requestId !== 'string' || !/^[0-9a-f-]{36}$/i.test(message.requestId)
      || message.identity?.documentKey !== policy.documentKey || message.identity?.file !== policy.file) return
    window.removeEventListener('message', receive)
    window.removeEventListener('pagehide', stop)
    // Echoing the requested identity correlates only this error. No page bytes
    // were admitted, and this response cannot satisfy a successful capture.
    event.source.postMessage({ type: 'tlda-private-page-captured', version: 1,
      requestId: message.requestId, identity: message.identity, ok: false, error: policy.error }, event.origin)
  }
  const stop = () => window.removeEventListener('message', receive)
  window.addEventListener('message', receive)
  window.addEventListener('pagehide', stop, { once: true })
}

export function privatePageRefusalScript(policy) {
  const json = JSON.stringify(policy).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
  return `<script>(${installPrivatePageRefusal.toString()})(${json});</script>`
}
