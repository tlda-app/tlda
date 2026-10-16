import { snapshotResources } from '../../shared/html-snapshot-resources.mjs'
import { serializePrivatePage, installPrivatePageCapture, sameCaptureIdentity } from '../../shared/private-page-capture.mjs'

/** Optional private instrumentation; admission/configuration belongs to caller. */
export function privatePageCaptureScript(policy) {
  if (!policy) return ''
  const identity = policy.identity
  if (!Array.isArray(policy.parentOrigins) || !policy.parentOrigins.length
    || policy.parentOrigins.some(origin => typeof origin !== 'string' || new URL(origin).origin !== origin || !/^https?:/.test(origin))
    || !identity || !identity.documentKey || !identity.file || !identity.resolvedFile || !/^[0-9a-f]{64}$/.test(identity.pageSha256)
    || !Object.hasOwn(identity, 'build')) throw new Error('Invalid private page capture policy')
  const json = JSON.stringify({ parentOrigins: policy.parentOrigins, identity }).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
  return `<script>(${installPrivatePageCapture.toString()})(${json},${serializePrivatePage.toString()},${snapshotResources.toString()},${sameCaptureIdentity.toString()});</script>`
}
