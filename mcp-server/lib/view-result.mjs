import { createHash } from 'node:crypto'
import { outputPath, writeOutputText } from './tool-output.mjs'

// Pending work only: completed requests resolve the current document again.
// The delivered result itself contains immutable uploaded bytes and provenance.
const pending = new Map()

export function pendingViewsFor(ownerId) {
  return [...pending.values()].filter(mailbox => ownerId && mailbox.ownerId === ownerId)
}

function stable(value) {
  if (Array.isArray(value)) return value.map(stable)
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(k => [k, stable(value[k])]))
  return value
}

export async function uploadViewResult(result, upload) {
  if (result.isError) throw new Error(result.content.filter(b => b.type === 'text').map(b => b.text).join('\n'))
  const attachments = []
  const parts = []
  const urls = result.uploadCache?.read() || {}
  // Bound upload concurrency and preserve reading order. These bytes are the
  // exact image blocks returned by the capture reader, never a fresh render.
  for (const block of result.content) {
    if (block.type === 'text') parts.push(block.text)
    if (block.type !== 'image') continue
    const bytes = Buffer.from(block.data, 'base64')
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const name = `view-${sha256}.png`
    const url = urls[sha256] || (await upload(bytes, name)).url
    if (!url) throw new Error(`view upload returned no URL for ${sha256}`)
    urls[sha256] = url
    attachments.push({ type: 'file', id: attachments.length, name, url,
      mimeType: block.mimeType, size: bytes.length, sha256,
      caption: parts.at(-1)?.split('\n')[0] || 'View capture' })
  }
  if (!attachments.length) throw new Error('view completed without capture images')
  result.uploadCache?.write(urls)
  // Images lead so the activity card's text fold cannot hide them.
  const resultId = createHash('sha256').update(JSON.stringify(stable({
    provenance: result.provenance, text: parts, images: attachments.map(a => a.sha256),
  }))).digest('hex')
  return { ...result.provenance, resultId, attachments,
    // The existing photo-slot reference makes browsers resolve the attachment
    // URL and inbox readers consume its verified bytes. A second raw URL here
    // would let the legacy markdown resolver bypass a failed hash check.
    message: [...attachments.map(a => `![${a.caption.replace(/[\[\]]/g, '')}](image#${a.id})`), ...parts].join('\n\n') }
}

export function startViewPreparation({ args, scope, start, receipt, prepare, upload, deliver }) {
  const key = JSON.stringify(stable({ scope, args }))
  const existing = pending.get(key)
  if (existing) return receipt(existing)
  const mailbox = start()
  if (!mailbox) return { isError: true, content: [{ type: 'text', text: 'view: no active agent; mailbox preparation unavailable.' }] }
  pending.set(key, mailbox)
  // Defer metadata fetch, capture and uploads until AFTER the receipt is built.
  void Promise.resolve().then(prepare).then(result => uploadViewResult(result, upload))
    .then(async detail => {
      const destination = outputPath(args?.output)
      if (destination) {
        await writeOutputText(destination, detail.message)
        detail = { ...detail, message: destination }
      }
      return deliver(mailbox, 'completed', detail)
    })
    .catch(error => deliver(mailbox, 'failed', { error: error.message || String(error) }))
    .catch(error => process.stderr.write(`[view] completion delivery failed for ${mailbox.id}: ${error.message || String(error)}\n`))
    .finally(() => pending.delete(key))
  return receipt(mailbox)
}
