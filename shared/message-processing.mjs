// message-processing.mjs — shared pipeline for chat message text processing.
// Used by MCP chat()/compose(), daemon rechat RPC, and server unquote-file.
import { describeFetchError } from './fetch-error.mjs'
import { parseLeanLineReference } from './lean-line-reference.mjs'
import fs from 'fs'
import path from 'path'
import { assertChatAttachmentPathAllowed, guessMimeType, resolveFilePath, uploadBufferToServer, uploadFileToServer } from './chat-file-processing.mjs'
import { sha256Buffer } from './inbox-reference-materialization.mjs'
import { rewriteMarkdownDepsToUrls } from './markdown-deps.mjs'

const PATH_EXT = 'md|R|qmd|py|mjs|js|ts|tsx|jsx|css|html|tex|bib|rds|csv|tsv|txt|sh|yml|yaml|json|toml|cfg|log|svg|png|jpg|jpeg|gif|webp|pdf|sql|xml|rs|go|c|h|cpp|hpp|lua|rb|jl|rmd|lean'
const pathRe = new RegExp(
  `(?<![\\/\\w])((?:~?\\/|\\.\\.?\\/|\\.[\\w\\-]+\\/|[\\w])[\\w.\\-\\/]*\\.(?:${PATH_EXT}))(?!\\w)`,
  'g'
)

// A page of a tlda document, `/docs/<project>/<file>.html#L420`, is an app
// route, not a file on this machine: it names a place for the reader's chat to
// render as a chip. Only when nothing exists at that path.
const DOC_ROUTE_RE = /(?<![\w/.])\/docs\/[^\s)<>"']+\.html(?:\?[^\s#)<>"']*)?(?:#[^\s)<>"']*)?/g
function isDocRoute(target) {
  const bare = String(target || '').split(/[?#]/)[0]
  return /^\/docs\/[^\s]+\.html$/.test(bare) && !fs.existsSync(bare)
}

function isRelativeAppRoute(target) {
  const raw = String(target || '').trim()
  if (!raw) return false
  if (raw === '/' || raw.startsWith('/?') || raw.startsWith('?')) return true
  const bare = raw.split(/[?#]/)[0]
  if (/^\/(?:docs|app|classroom)(?:\/|$)/.test(bare) && !fs.existsSync(bare)) return true
  return false
}

function markdownHrefToLocalPath(href, agentCwd) {
  let target = String(href || '').trim()
  if (!target) return null
  if (target.startsWith('<') && target.endsWith('>')) target = target.slice(1, -1)
  try {
    target = decodeURIComponent(target)
  } catch (err) {
    if (!(err instanceof URIError)) throw err
  }
  try {
    const url = new URL(target)
    if (url.protocol !== 'file:') return null
    return url.pathname
  } catch (err) {
    if (!(err instanceof TypeError)) throw err
  }
  if (isDocRoute(target) || isRelativeAppRoute(target)) return null
  if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(target) || target.startsWith('//') || target.startsWith('#')) {
    return null
  }
  const hasLocalPrefix = /^(?:~?\/|\.{1,2}\/|\.[\w-]+\/)/.test(target)
  const resolved = resolveFilePath(target, agentCwd)
  if (hasLocalPrefix || fs.existsSync(resolved)) return resolved
  return null
}

function apiFileUrlToLocalPath(raw, serverBaseUrl = null) {
  const target = String(raw || '').trim()
  if (!target) return null
  let url
  try {
    url = new URL(target, 'http://localhost')
  } catch {
    return null
  }
  if (url.pathname !== '/api/file') return null
  const filePath = url.searchParams.get('path')
  if (!filePath) return null
  const isRelative = target.startsWith('/api/file?')
  const isLocalhost = url.hostname === 'localhost' || url.hostname === '127.0.0.1'
  let isConfiguredServer = false
  if (serverBaseUrl) {
    try {
      isConfiguredServer = url.origin === new URL(serverBaseUrl).origin
    } catch {
      isConfiguredServer = false
    }
  }
  if (!isRelative && !isLocalhost && (!isConfiguredServer || !fs.existsSync(filePath))) return null
  return filePath
}

// Detect file paths in message text and replace with {{att:N}} placeholders.
// Backtick-quoted spans/blocks are skipped (they are "quotes" per Skip's rule).
// Returns { resolvedMessage, inlineAttachments } where inlineAttachments entries
// have { type: 'file', id, path, name } — no url yet (call uploadAttachments next).
export function detectAttachments(message, agentCwd, serverBaseUrl = null, options = {}) {
  const inlineAttachments = []
  const masked = []
  const maskToken = (kind, raw) => {
    const i = masked.length
    masked.push(raw)
    return `\x00${kind}${i}\x00`
  }
  // 1. Triple-backtick fenced code blocks (may contain newlines)
  let working = message.replace(/```[\s\S]*?```/g, (m) => maskToken('F', m))
  // 2. Single-backtick inline spans (no newlines, non-empty interior)
  working = working.replace(/`[^`\n]+`/g, (m) => maskToken('I', m))
  let attIdx = 0
  // 2b. Markdown links with local file targets are attachment requests. Remote
  // or non-file authored links are masked before bare-path detection so labels
  // like [docs/report.md](https://...) are not validated as files.
  working = working.replace(/(?<!!)\[([^\]\n]*)\]\(((?:\\.|[^)\\\n])+)\)/g, (m, label, href) => {
    const apiPath = apiFileUrlToLocalPath(href, serverBaseUrl)
    let filePath = apiPath || markdownHrefToLocalPath(href, agentCwd)
    // The explicit link still shares a snapshot. Upload the file, and carry
    // the source location separately. Ordinary files (including literal
    // colon-named files) keep their existing attachment semantics.
    let location = null
    if (!apiPath && (!filePath || !fs.existsSync(filePath))) {
      const ref = parseLeanLineReference(filePath || href)
      const source = ref && (filePath ? ref.path : markdownHrefToLocalPath(ref.path, agentCwd))
      if (source) {
        filePath = source
        location = { line: ref.line, ...(ref.endLine ? { endLine: ref.endLine } : {}) }
      }
    }
    if (!filePath) return maskToken('L', m)
    const id = attIdx++
    const attachment = { type: 'file', id, path: filePath, name: path.basename(filePath), label, ...location }
    if (!fs.existsSync(filePath)) attachment.broken = true
    inlineAttachments.push(attachment)
    return `{{att:${id}}}`
  })
  // 3a. Markdown image syntax is the explicit request to render an image.
  // Keep that wrapper while materializing a local target as an attachment.
  working = working.replace(/!\[([^\]\n]*)\]\(((?:\\.|[^)\\\n])+)\)/g, (match, alt, href) => {
    const filePath = apiFileUrlToLocalPath(href, serverBaseUrl) || markdownHrefToLocalPath(href, agentCwd)
    if (!filePath) return maskToken('L', match)
    if (fs.existsSync(filePath)) {
      const id = attIdx++
      inlineAttachments.push({ type: 'file', id, path: filePath, name: path.basename(filePath) })
      return `![${alt}](image#${id})`
    }
    const id = attIdx++
    inlineAttachments.push({ type: 'file', id, path: filePath, name: path.basename(filePath), broken: true })
    return `![${alt}](image#${id})`
  })
  // 3a-bis. Plain local file API URLs are attachment requests too. This catches
  // pasted `/api/file?path=/tmp/...` links before the general URL mask below.
  working = working.replace(/\bhttps?:\/\/[^\s)]+|(?<!["'=])\/api\/file\?[^\s)]+/g, (m) => {
    const filePath = apiFileUrlToLocalPath(m, serverBaseUrl)
    if (!filePath) return maskToken('U', m)
    const id = attIdx++
    if (fs.existsSync(filePath)) {
      inlineAttachments.push({ type: 'file', id, path: filePath, name: path.basename(filePath) })
    } else {
      inlineAttachments.push({ type: 'file', id, path: filePath, name: path.basename(filePath), broken: true })
    }
    return `{{att:${id}}}`
  })
  // 3a-ter. Mask remaining http(s) URLs so the bare-path pass never reads a URL
  // as a file. Without this, a host like `example-tailnet.ts.net` matches the
  // `.ts` extension (pathRe's `(?!\w)` allows the following `.`), mangling the
  // link into `https:{{att:N}}.net/...`. (api-file markdown images were already
  // consumed in 3a above; this only masks plain URLs.)
  working = working.replace(/\bhttps?:\/\/[^\s)]+/g, (m) => maskToken('U', m))
  // 3a-quater. Bare tlda document routes stay as written (see DOC_ROUTE_RE).
  working = working.replace(DOC_ROUTE_RE, (m) => (isDocRoute(m) ? maskToken('U', m) : m))
  // 3b. Bare file paths — any match enters the pipeline; missing files are marked broken.
  working = working.replace(pathRe, (match, filePath) => {
    const resolved = resolveFilePath(filePath, agentCwd)
    options.onBarePath?.(filePath, resolved)
    if (
      fs.existsSync(resolved) &&
      typeof options.preserveBarePath === 'function' &&
      options.preserveBarePath({ raw: match, filePath, resolved, agentCwd })
    ) {
      return match
    }
    const id = attIdx++
    if (fs.existsSync(resolved)) {
      inlineAttachments.push({ type: 'file', id, path: resolved, name: path.basename(resolved) })
    } else {
      inlineAttachments.push({ type: 'file', id, path: resolved, name: path.basename(resolved), broken: true })
    }
    return `{{att:${id}}}`
  })
  // Restore masked regions (inline spans first, then fences — reverse of masking order)
  working = working.replace(/\x00I(\d+)\x00/g, (_, i) => masked[+i])
  working = working.replace(/\x00U(\d+)\x00/g, (_, i) => masked[+i])
  working = working.replace(/\x00L(\d+)\x00/g, (_, i) => masked[+i])
  working = working.replace(/\x00F(\d+)\x00/g, (_, i) => masked[+i])
  return { resolvedMessage: working, inlineAttachments }
}

// The file references in a chat body that name no file on this machine, as
// `{ path }`, resolved against `agentCwd` the way an upload
// resolves it. Prose and Markdown link targets go through detectAttachments,
// the same detector that turns an existing path into an upload; inline code
// spans are read with its path pattern too, bare names included, since a path
// quoted in code still tells the reader a file is there. Fenced blocks (commands, logs) and URLs
// are not checked. Runs where the sender's files are: in the sender's MCP.
export function missingLocalReferences(message, agentCwd, serverBaseUrl = null) {
  const missing = []
  // A bare token in prose counts as a path only when it is shaped like one: it
  // holds a `/` or starts with `./` or `~/`. `node.js` in a sentence is a word.
  const bareWords = new Set()
  const onBarePath = (raw, resolved) => {
    if (!raw.includes('/')) bareWords.add(resolved)
  }
  const { inlineAttachments } = detectAttachments(message, agentCwd, serverBaseUrl, { onBarePath })
  for (const att of inlineAttachments) {
    if (att.broken && !bareWords.has(att.path)) missing.push({ path: att.path })
  }
  const outsideFences = String(message || '').replace(/```[\s\S]*?```/g, '')
  for (const [, span] of outsideFences.matchAll(/`([^`\n]+)`/g)) {
    const quoted = span
      .replace(/\bhttps?:\/\/\S+/g, ' ')
      .replace(DOC_ROUTE_RE, m => (isDocRoute(m) ? ' ' : m))
    for (const [, filePath] of quoted.matchAll(pathRe)) {
      const resolved = resolveFilePath(filePath, agentCwd)
      if (!fs.existsSync(resolved)) missing.push({ path: resolved })
    }
  }
  const seen = new Set()
  return missing.filter(ref => !seen.has(ref.path) && seen.add(ref.path))
}

// The sender-side refusal: each missing file and where it was looked for,
// then the fix.
export function missingLocalReferencesRefusal(missing, agentCwd) {
  return `⚠ Message NOT sent — ${missing.length === 1 ? 'a file it names is' : `${missing.length} files it names are`} not on this machine:\n`
    + missing.map(ref => `- no file at ${ref.path} (resolved against cwd ${agentCwd}); write the file's path relative to your working directory and it uploads`).join('\n')
}

// Upload all attachments to the server. Mutates att.url / att.broken in place.
// If upload fails, marks att.broken = true so the renderer shows a broken-chip style.
export async function uploadAttachments(inlineAttachments, serverBaseUrl) {
  for (const att of inlineAttachments) {
    if (att.path && fs.existsSync(att.path)) {
      try {
        assertChatAttachmentPathAllowed(att.path)
        // A shared markdown file goes up REWRITTEN, not byte-for-byte: its local
        // image/link refs are replaced with uploaded URLs, and those images are
        // uploaded too.
        //
        // Uploading it verbatim left the server's copy pointing at the SENDER's
        // paths. The message body had them rewritten, the file did not, so
        // anything later reading the uploaded file found refs nothing can
        // resolve -- and the server cannot resolve them on the reader's behalf
        // either, because they name a file on another machine and /api/file is
        // confined to the upload directory by design
        // (docs/fleet-chat-artifacts.md §"What /api/file Means").
        //
        // The case that surfaced it: dragging a markdown chip onto the canvas
        // appended "⚠️ Some embedded images couldn't be resolved" and dropped
        // them. Fixing it here rather than there fixes every future reader of
        // the file, not one drag path.
        const isMarkdown = /\.(?:md|markdown)$/i.test(String(att.name || att.path))
        let buf = fs.readFileSync(att.path)
        let rewritten = null
        if (isMarkdown) {
          const original = buf.toString('utf8')
          const result = await rewriteMarkdownDepsToUrls(
            original,
            path.dirname(att.path),
            abs => uploadFileToServer(abs, serverBaseUrl),
          )
          if (result.body !== original) {
            buf = Buffer.from(result.body, 'utf8')
            rewritten = { uploaded: result.uploaded, missing: result.missing }
          } else if (result.missing.length) {
            rewritten = { uploaded: result.uploaded, missing: result.missing }
          }
        }
        const { url } = await uploadBufferToServer(buf, path.basename(att.path), serverBaseUrl)
        att.url = url
        att.size = buf.length
        att.mimeType = guessMimeType(att.name || att.path)
        att.sha256 = sha256Buffer(buf)
        // Named so a reader can tell "this markdown had no local deps" from
        // "its deps could not be found" -- the second is a broken share and the
        // sender should be able to see it.
        if (rewritten) {
          att.depsUploaded = rewritten.uploaded
          if (rewritten.missing.length) att.depsMissing = rewritten.missing
        }
      } catch (err) {
        const reason = describeFetchError(err, serverBaseUrl)
        console.error('[message-processing] upload failed:', att.path, reason)
        att.broken = true
        att.error = `upload to ${serverBaseUrl} failed: ${reason}`
      }
    } else {
      att.broken = true
      att.error = att.path
        ? `no file at ${att.path} as seen from this process (cwd ${process.cwd()})`
        : 'no path'
    }
  }
}

// Full pipeline: detect paths, replace with {{att:N}}, upload files.
// Returns { resolvedMessage, inlineAttachments, brokenPaths } with att.url populated.
// brokenPaths lists files that were referenced but don't exist or failed upload.
export async function processMessageText(message, agentCwd, serverBaseUrl, options = {}) {
  const { resolvedMessage, inlineAttachments } = detectAttachments(message, agentCwd, serverBaseUrl, options)
  await uploadAttachments(inlineAttachments, serverBaseUrl)
  const brokenPaths = inlineAttachments.filter(a => a.broken).map(a => a.path)
  return { resolvedMessage, inlineAttachments, brokenPaths }
}
