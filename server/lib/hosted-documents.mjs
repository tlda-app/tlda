import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createDocumentReader } from '../../mcp-server/lib/document-reader.mjs'
import { SOURCE_TOOL, VIEW_TOOL } from '../../mcp-server/lib/document-tools.mjs'
import { startViewPreparation } from '../../mcp-server/lib/view-result.mjs'
import { createOperationMailbox, operationMailboxStartedResult, operationMailboxCompletion } from '../../shared/operation-mailbox.mjs'
import { resolveEventImages, extractImageRefAlts, THREAD_HYDRATE_MAX_IMAGES, IMAGE_DELIVERY_MAX_BYTES } from '../../shared/image-attachments.mjs'
import { uploadBufferToServer } from '../../shared/chat-file-processing.mjs'
import { tldaFetch } from '../../shared/http-client.mjs'
import { formatNote, formatHighlight } from '../../mcp-server/format-annotation.mjs'

const readOnly = { readOnlyHint: true, openWorldHint: false, destructiveHint: false }
const sourceKeys = ['project', 'file', 'startLine', 'endLine', 'lines', 'version', 'sourceRevision']
export const HOSTED_DOCUMENT_TOOLS = [
  { name: 'documents', description: 'Find permitted TLDA projects, or list one project’s current source files and rendered pages. Results identify source revisions and build status; no local file upload is needed.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {
      project: { type: 'string' }, query: { type: 'string' }, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 100 },
    } }, annotations: readOnly },
  { ...SOURCE_TOOL, description: 'Read current or explicitly versioned TLDA source with its exact identity, filename and paginated line window. version names project history; sourceRevision names source Git history. Find project and file names with documents. This never reads an arbitrary machine file.',
    inputSchema: { type: 'object', additionalProperties: false,
      properties: Object.fromEntries(sourceKeys.map(key => [key, SOURCE_TOOL.inputSchema.properties[key]])), required: ['project'] }, annotations: readOnly },
  { ...VIEW_TOOL, inputSchema: { ...VIEW_TOOL.inputSchema, additionalProperties: false }, annotations: readOnly },
  { name: 'annotations', description: 'Read current project annotations and their recorded source/slide locations. Does not resolve arbitrary links or modify marks. Embedded-project marks require that project to be readable too.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { project: { type: 'string' }, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 100 } }, required: ['project'] }, annotations: readOnly },
  { name: 'document_search', description: 'Literal text search within a paginated source window of one permitted document. Reuses ref identity/version semantics. Follow nextLine to search the remainder; results are not a whole-project completeness claim.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { ...Object.fromEntries(sourceKeys.map(key => [key, SOURCE_TOOL.inputSchema.properties[key]])), query: { type: 'string', minLength: 2, maxLength: 200 } }, required: ['project', 'query'] }, annotations: readOnly },
]
const toolKeys = new Map(HOSTED_DOCUMENT_TOOLS.map(tool => [tool.name, Object.keys(tool.inputSchema.properties)]))
export const hasHostedDocumentScope = binding => binding.documentRead === true
const relative = value => typeof value === 'string' && value.length > 0 && !path.posix.isAbsolute(value.replaceAll('\\', '/'))
  && !value.replaceAll('\\', '/').split('/').includes('..') && !value.includes('\0')
function invalid(message) { const error = new Error(message); error.code = -32602; error.status = 400; throw error }

export function createHostedDocuments({ serverUrl, configDir, environment,
  projectRoot = fileURLToPath(new URL('../../', import.meta.url)), uploadsDir,
  serverFetch = (url, options = {}) => tldaFetch(url, { ...options, server: serverUrl }),
  sendChat, upload = (bytes, name) => uploadBufferToServer(bytes, name, serverUrl),
} = {}) {
  async function admit(binding, project, active) {
    if (!hasHostedDocumentScope(binding) || !await active()) invalid('Document access is not authorized')
    if (typeof project !== 'string' || !project || /[\/\\?#\0]/.test(project) || ['.', '..'].includes(project)) invalid('Invalid project name')
  }
  async function tool(binding, name, args, { active }) {
    const keys = toolKeys.get(name)
    if (!keys || !args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(key => !keys.includes(key))) invalid('Invalid document arguments')
    if (!hasHostedDocumentScope(binding)) invalid('Document access is not configured for this binding')
    for (const key of ['project', 'file', 'deckFile', 'query', 'heading', 'lines', 'range', 'title', 'slideId', 'fragments', 'resolution']) {
      if (args[key] !== undefined && (typeof args[key] !== 'string' && !(['ref', 'document_search'].includes(name) && key === 'lines'))) invalid(`Invalid ${key}`)
    }
    for (const key of ['file', 'deckFile']) if (args[key] !== undefined && !relative(args[key])) invalid('File must name a project-relative document')
    if (name === 'documents') {
      const offset = args.offset ?? 0, limit = args.limit ?? 50
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) invalid('Invalid document page')
      let rows
      if (args.project) {
        await admit(binding, args.project, active)
        const base = `/api/projects/${encodeURIComponent(args.project)}`
        // Source rows are the accepted revision's files: what ref reads, with
        // a revision identity. A checkout listing is both narrower (empty for a
        // project held by the revision store) and wider (files ref refuses).
        const [info, accepted] = await Promise.all([serverFetch(base + '?include=page-info'), serverFetch(base + '/source-files')])
        rows = [
          ...(accepted.files || []).map(file => ({ kind: 'source', file })),
          ...(info.pageInfo || []).map(page => ({ kind: 'rendered', file: page.file, source: page.source, build: page.build, variant: page.variant })),
        ]
        rows = rows.filter(row => !args.query || row.file.toLowerCase().includes(args.query.toLowerCase()))
        return { project: args.project, sourceRevision: accepted.sourceRevision, buildStatus: info.buildStatus, documents: rows.slice(offset, offset + limit), total: rows.length, nextOffset: offset + limit < rows.length ? offset + limit : null }
      }
      if (!await active()) invalid('Recipient access was revoked')
      const inventory = await serverFetch('/api/projects')
      rows = inventory.projects.filter(project => !args.query || `${project.name} ${project.title || ''}`.toLowerCase().includes(args.query.toLowerCase()))
        .map(project => ({ project: project.name, title: project.title, mainFile: project.mainFile, format: project.format, sourceRevision: project.sourceRevision, buildStatus: project.buildStatus }))
      return { projects: rows.slice(offset, offset + limit), total: rows.length, nextOffset: offset + limit < rows.length ? offset + limit : null }
    }
    if (!args.project) invalid('project is required')
    await admit(binding, args.project, active)
    if (name === 'annotations') {
      const offset = args.offset ?? 0, limit = args.limit ?? 50
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) invalid('Invalid annotation page')
      await serverFetch(`/api/projects/${encodeURIComponent(args.project)}`)
      const records = await serverFetch(`/api/projects/${encodeURIComponent(args.project)}/shapes`)
      const items = []
      for (const shape of records) {
        if (!shape || shape.typeName !== 'shape' || !['math-note', 'highlight', 'draw', 'arrow', 'geo', 'text', 'line'].includes(shape.type)) continue
        const embedded = shape.meta?.onEmbedded
        const referencedProjects = new Set([embedded?.project, shape.meta?.sourceAnchor?.project].filter(Boolean))
        let readable = true
        for (const project of referencedProjects) {
          await admit(binding, project, active)
          try { await serverFetch(`/api/projects/${encodeURIComponent(project)}`) }
          catch (error) { if (![403, 404].includes(error.status)) throw error; readable = false; break }
        }
        if (!readable) continue
        const item = { id: shape.id, type: shape.type, text: shape.props?.text || '', color: shape.props?.color,
          file: shape.meta?.sourceAnchor?.file, sortLine: shape.meta?.sourceAnchor?.line,
          deckSlide: shape.meta?.deckSlide, highlightedText: shape.meta?.highlightedText || shape.meta?.highlightText,
          ...(embedded && { embedded: { project: embedded.project, file: embedded.file, line: embedded.line, version: embedded.version } }) }
        items.push({ ...item, display: shape.type === 'math-note' ? formatNote(item) : shape.type === 'highlight' ? formatHighlight(item) : `[${shape.type}] ${item.text}` })
      }
      await admit(binding, args.project, active)
      return { project: args.project, annotations: items.slice(offset, offset + limit), nextOffset: offset + limit < items.length ? offset + limit : null }
    }
    let currentSourceRevision = null
    const checkedFetch = async (url, options) => {
      await admit(binding, args.project, active)
      const parsed = new URL(url, serverUrl)
      let decoded
      try { decoded = decodeURIComponent(parsed.pathname).replaceAll('\\', '/') } catch { invalid('Invalid document reference encoding') }
      if (decoded.split('/').includes('..') || decoded.includes('\0')) invalid('Document reference leaves the requested project')
      const api = `/api/projects/${encodeURIComponent(args.project)}`
      const docs = `/docs/${encodeURIComponent(args.project)}/`
      if (parsed.origin !== new URL(serverUrl).origin || !(parsed.pathname === api || parsed.pathname.startsWith(api + '/') || parsed.pathname.startsWith(docs))) invalid('Document reference leaves the requested project')
      const result = await serverFetch(url, options)
      if (url === `/api/projects/${encodeURIComponent(args.project)}?include=page-info`) {
        currentSourceRevision = result.sourceRevision
      }
      return result
    }
    const reader = createDocumentReader({ serverFetch: checkedFetch, serverUrl, configDir, environment, projectRoot, pinRenderedRevision: true })
    if (name === 'ref' || name === 'document_search') {
      if (name === 'document_search' && (typeof args.query !== 'string' || args.query.length < 2 || args.query.length > 200)) invalid('query must contain 2–200 characters')
      for (const key of ['version', 'sourceRevision']) if (args[key] !== undefined && (typeof args[key] !== 'string' || !/^[a-f0-9]{7,40}$/i.test(args[key]))) invalid(`Invalid ${key}`)
      if (args.version !== undefined && args.sourceRevision !== undefined) invalid('Choose version or sourceRevision, not both')
      for (const key of ['startLine', 'endLine', 'lines']) if (args[key] !== undefined && (!Number.isSafeInteger(args[key]) || args[key] < 1)) invalid(`Invalid ${key}`)
      if ((args.lines ?? 400) > 400 || (args.endLine !== undefined && (args.endLine < (args.startLine ?? 1) || args.endLine - (args.startLine ?? 1) >= 400))) invalid('Source window must contain at most 400 lines')
      const base = `/api/projects/${encodeURIComponent(args.project)}`
      const info = await checkedFetch(base)
      // The first declared root exactly as the record holds it, so the
      // boundary check below sees the path unnormalized.
      const firstRoot = Array.isArray(info.documentRoots) ? info.documentRoots[0] : null
      const file = args.file || (typeof firstRoot === 'string' ? firstRoot : firstRoot?.path)
      if (!relative(file)) invalid('File must name a project-relative source file')
      // Only the project's documents and what they reach, at any version: an
      // older revision can still hold a file the project no longer publishes.
      const readable = await checkedFetch(base + '/source-files')
      if (!readable.files?.includes(file)) {
        return { content: [{ type: 'text', text: `${name}: ${args.project} has no readable file ${file}. At accepted source revision ${readable.sourceRevision ?? '(none)'}, the project's documents and the files they reach are ${readable.files?.length ?? 0} files, which documents({ project: '${args.project}' }) lists.` }], isError: true }
      }
      // The normal source endpoint reads accepted revision bytes and enforces
      // its own refusals. /files enumerates a checkout and can be empty for a
      // project whose current source is held by the revision store.
      const result = await reader.readSource({ ...args, file }, { withIdentity: true })
      await admit(binding, args.project, active)
      if (name === 'ref' || result.isError) return result
      const page = result.structuredContent
      const hits = page.content.split('\n').flatMap((text, index) => text.toLowerCase().includes(args.query.toLowerCase()) ? [{ line: page.startLine + index, text }] : [])
      return { project: page.project, file: page.file, sourceRevision: page.sourceRevision, version: page.version,
        startLine: page.startLine, endLine: page.endLine, matches: hits, nextLine: page.hasMore ? page.endLine + 1 : null }
    }
    if (name === 'view' && args?.outline === true) {
      return reader.runDeckOutline(args)
    }
    return startViewPreparation({ args, scope: { binding: binding.key, environment },
      start: () => createOperationMailbox(binding.recipientId, 'document-view', { label: args.project, project: args.project }, { timeoutMs: 15 * 60_000 }),
      receipt: mailbox => operationMailboxStartedResult(mailbox),
      prepare: async () => {
        await admit(binding, args.project, active)
        const result = await reader.runView(args)
        if (result.provenance) {
          result.provenance.currentSourceRevision = currentSourceRevision
          result.content.push({ type: 'text', text: `Current accepted source revision: ${currentSourceRevision}; captured rendered revision: ${result.provenance.identity.sourceRevision}.` })
        }
        return result
      }, upload,
      deliver: async (mailbox, status, detail) => {
        await admit(binding, args.project, active)
        const body = operationMailboxCompletion(mailbox, status, { ...detail, origin: 'hosted-document-view', project: args.project })
        if (body) await sendChat({ ...body, from: binding.recipientId, max_recipients: 1 })
      },
    })
  }
  async function inboxImages(binding, messages, { active }) {
    const content = []
    let imageCount = 0, imageBytes = 0
    if (!hasHostedDocumentScope(binding)) return content
    for (const event of messages) {
      const metadata = event.metadata || {}, detail = metadata.detail
      if (event.from !== binding.recipientId || metadata.type !== 'mailbox_complete' || detail?.origin !== 'hosted-document-view') continue
      try { await admit(binding, detail.project, active) }
      catch { content.push({ type: 'text', text: 'View images withheld: document access is no longer authorized.' }); continue }
      try { await serverFetch(`/api/projects/${encodeURIComponent(detail.project)}`) }
      catch { content.push({ type: 'text', text: `View images withheld: project ${detail.project} is no longer readable.` }); continue }
      for (const attachment of metadata.inline_attachments || []) {
        const reject = reason => content.push({ type: 'text', text: `View image ${attachment.name || attachment.id} unavailable: ${reason}` })
        if (imageCount >= THREAD_HYDRATE_MAX_IMAGES || imageBytes + (attachment.size || 0) > IMAGE_DELIVERY_MAX_BYTES) {
          reject(`delivery budget reached (${imageCount} images, ${imageBytes} bytes already included; limits ${THREAD_HYDRATE_MAX_IMAGES} images and ${IMAGE_DELIVERY_MAX_BYTES} bytes)`); continue
        }
        let url, file
        try {
          url = new URL(attachment.url)
          file = fs.realpathSync(url.searchParams.get('path'))
          const root = fs.realpathSync(uploadsDir)
          if (url.origin !== new URL(serverUrl).origin || url.pathname !== '/api/file' || !file.startsWith(root + path.sep) || !/^[a-f0-9]{64}$/.test(attachment.sha256 || '')) throw new Error('not a verified view upload')
        } catch { reject('not a verified view upload'); continue }
        let size
        try { size = fs.statSync(file).size }
        catch { reject('verified upload is no longer readable'); continue }
        if (imageBytes + size > IMAGE_DELIVERY_MAX_BYTES) { reject('verified image bytes exceed the remaining delivery budget'); continue }
        const images = await resolveEventImages([attachment], { deliver: true, readerId: binding.recipientId,
          eventId: event.id, eventTimestamp: event.timestamp, sourceAgent: event.from, alts: extractImageRefAlts(event.text),
          root: path.join(configDir, 'inbox-refs'), fsImpl: { ...fs, existsSync: () => false },
          fetcher: async requested => {
            if (requested !== attachment.url) throw new Error('Unexpected view upload URL')
            return new Response(fs.readFileSync(file))
          },
        })
        content.push(...images.blocks, ...images.failures.map(text => ({ type: 'text', text })))
        for (const block of images.blocks) { imageCount++; imageBytes += Buffer.byteLength(block.data, 'base64') }
      }
    }
    return content
  }
  return { tool, inboxImages, tools: binding => hasHostedDocumentScope(binding) ? HOSTED_DOCUMENT_TOOLS : [] }
}
