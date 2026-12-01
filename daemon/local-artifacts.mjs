import fs from 'fs'
import path from 'path'
import { setTimeout as delay } from 'node:timers/promises'
import { assertChatAttachmentPathAllowed, resolveFilePath, uploadFileToServer } from '../shared/chat-file-processing.mjs'
import { checkChatRender } from '../shared/chat-render-check.mjs'
import { MATERIALIZATION_MAX_BYTES, materializeAttachmentBytes } from '../shared/inbox-reference-materialization.mjs'
import { processMessageText } from '../shared/message-processing.mjs'

export function createLocalArtifacts({ getServerUrl, getFleetServerUrl, resolveAgentCwd }) {
  // With agent_id, the path is the agent's, relative to its working directory.
  // Without one it is a person's, from a message they sent: a person has no
  // working directory here, so only an absolute or home path names a file.
  async function readDocumentText({ path: filePath, agent_id }) {
    const cwd = agent_id ? resolveAgentCwd?.(agent_id) : null
    if (agent_id && !cwd) throw new Error(`agent cwd unavailable for ${agent_id}`)
    if (!agent_id && !path.isAbsolute(filePath) && !filePath.startsWith('~/')) {
      throw new Error(`${filePath} is not an absolute path, and a person's path has no working directory to resolve it against`)
    }
    const abs = resolveFilePath(filePath, cwd)
    // A path named in chat is read for whoever opens the message, so the
    // credential stores a chat attachment may not carry are refused here too.
    assertChatAttachmentPathAllowed(abs)
    const stat = await fs.promises.stat(abs)
    if (!stat.isFile()) throw new Error(`Document is not a file: ${abs}`)
    // `path` is where the file was found, so a server can tell a file of a
    // bound checkout from the sender's own.
    return { text: await fs.promises.readFile(abs, 'utf8'), path: abs }
  }

  async function resolveFile({ path: filePath, cwd, server_url }) {
    const abs = resolveFilePath(filePath, cwd)
    if (!fs.existsSync(abs)) throw new Error(`File not found: ${abs}`)
    const serverBase = server_url || getServerUrl()
    return await uploadFileToServer(abs, serverBase)
  }

  // No `server_url` parameter. The only sender — server/routes/fleet.mjs — has
  // never passed one, so `server_url || getServerUrl()` always took the
  // fallback: a field that existed to be ignored. Which server this daemon
  // talks to is the daemon's own configuration, not something the server tells
  // it, so the fallback was the real behaviour and the parameter was the lie.
  async function rechat({ text, agent_id }) {
    const cwd = resolveAgentCwd?.(agent_id)
    if (!cwd) throw new Error(`agent cwd unavailable for ${agent_id || 'unknown agent'}`)
    const serverBase = getServerUrl()
    const result = await processMessageText(text, cwd, serverBase)
    const markdownRenderIssues = []
    for (const att of result.inlineAttachments || []) {
      const name = String(att?.name || att?.path || '')
      if (att?.broken || !att?.path || !/\.(?:md|markdown)$/i.test(name)) continue
      try {
        const body = fs.readFileSync(att.path, 'utf8')
        const { validity } = checkChatRender(body)
        if (validity.length) {
          markdownRenderIssues.push({
            id: att.id,
            name: att.name || path.basename(att.path),
            path: att.path,
            issues: validity,
          })
        }
      } catch (e) {
        markdownRenderIssues.push({
          id: att.id,
          name: att.name || path.basename(att.path),
          path: att.path,
          issues: [`Could not read markdown file for render check: ${e.message}`],
        })
      }
    }
    return { ...result, markdownRenderIssues }
  }

  async function materializeAttachment({ event_id, event_timestamp, attachment_id, source_agent, server_url, url, name, size, sha256 }) {
    if (!url) throw new Error('attachment url required')
    if (Number.isFinite(Number(size)) && Number(size) > MATERIALIZATION_MAX_BYTES) {
      throw new Error(`attachment exceeds max size (${size} > ${MATERIALIZATION_MAX_BYTES})`)
    }
    const serverBase = server_url || getFleetServerUrl()
    const target = new URL(url, serverBase).toString()
    const deadline = performance.now() + 300000
    let attempts = 0
    let lastError = 'no response'
    // Keep transport failures inside this execution: throwing would persist a
    // terminal RPC reply, which a same-id durable retry would merely replay.
    let retryDelayMs = 0
    while (performance.now() < deadline) {
      if (retryDelayMs) await delay(Math.min(retryDelayMs, deadline - performance.now()))
      const remaining = deadline - performance.now()
      if (remaining <= 0) break
      retryDelayMs = Math.min(retryDelayMs ? retryDelayMs * 2 : 1000, 10000)
      let res
      attempts++
      try {
        res = await fetch(target, { signal: AbortSignal.timeout(Math.min(10000, Math.ceil(remaining))) })
      } catch (error) {
        lastError = `${error.name}: ${error.message}`
        continue // No bytes were materialized; retry after yielding above.
      }
      const len = Number(res.headers.get('content-length') || 0)
      if (!res.ok || len > MATERIALIZATION_MAX_BYTES) {
        // Release an unused body. A failed cancellation cannot change the
        // HTTP/size verdict or turn a retryable response into a terminal one.
        await res.body?.cancel().catch(() => {})
        if (!res.ok) {
          lastError = `HTTP ${res.status}`
          if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
            throw new Error(`attachment fetch failed: ${lastError}`)
          }
          continue
        }
        throw new Error(`attachment exceeds max size (${len} > ${MATERIALIZATION_MAX_BYTES})`)
      }
      let bytes
      try {
        bytes = Buffer.from(await res.arrayBuffer())
      } catch (error) {
        lastError = `${error.name}: ${error.message}`
        continue // A timeout or interrupted body is still a transport failure.
      }
      if (size != null && Number.isFinite(Number(size)) && bytes.length !== Number(size)) {
        throw new Error(`attachment size mismatch (expected ${Number(size)} bytes, received ${bytes.length})`)
      }
      // Integrity checks and filesystem effects are outside the retry catches.
      return await materializeAttachmentBytes({
        bytes,
        eventId: event_id,
        eventTimestamp: event_timestamp,
        attachmentId: attachment_id,
        sourceAgent: source_agent,
        name,
        expectedSha256: sha256 || null,
        expectedSize: size,
      })
    }
    throw new Error(`attachment download deadline exceeded after 5 minutes and ${attempts} attempts; last error: ${lastError}`)
  }

  return {
    handlers: {
      'resolve-file': resolveFile,
      'read-document-text': readDocumentText,
      'rechat': rechat,
      'materialize-attachment': materializeAttachment,
    },
  }
}
