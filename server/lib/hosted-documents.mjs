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
import { deriveBookCollections } from './book-collections.mjs'

const readOnly = { readOnlyHint: true, openWorldHint: false, destructiveHint: false }
const sourceKeys = ['project', 'file', 'startLine', 'endLine', 'lines']
export const HOSTED_DOCUMENT_TOOLS = [
  { name: 'documents', description: 'Find permitted TLDA projects, or list one project’s current source files and rendered pages. Results identify source revisions and build status; no local file upload is needed.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {
      project: { type: 'string' }, query: { type: 'string' }, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 100 },
    } }, annotations: readOnly },
  { ...SOURCE_TOOL, description: 'Read current synchronized TLDA source with its exact revision, filename and paginated line window. Find project and file names with documents. This never reads an arbitrary machine file.',
    inputSchema: { type: 'object', additionalProperties: false,
      properties: Object.fromEntries(sourceKeys.map(key => [key, SOURCE_TOOL.inputSchema.properties[key]])), required: ['project'] }, annotations: readOnly },
  { ...VIEW_TOOL, inputSchema: { ...VIEW_TOOL.inputSchema, additionalProperties: false }, annotations: readOnly },
]
const toolKeys = new Map(HOSTED_DOCUMENT_TOOLS.map(tool => [tool.name, Object.keys(tool.inputSchema.properties)]))
export const hasHostedDocumentScope = binding => Boolean(binding.documentProjects?.length || binding.documentCollections?.length)
const restrictedFile = value => /(?:^|\/)submission-|\.solutions\.(?:qmd|html)$/i.test(String(value || ''))
const relative = value => typeof value === 'string' && value.length > 0 && !path.posix.isAbsolute(value.replaceAll('\\', '/'))
  && !value.replaceAll('\\', '/').split('/').includes('..') && !value.includes('\0')
const restrictedPage = page => page?.variant === 'solutions' || restrictedFile(page?.file) || restrictedFile(page?.source?.file)
function invalid(message) { const error = new Error(message); error.code = -32602; error.status = 400; throw error }

export function createHostedDocuments({ serverUrl, configDir, environment,
  projectRoot = fileURLToPath(new URL('../../', import.meta.url)), uploadsDir,
  serverFetch = (url, options = {}) => tldaFetch(url, { ...options, server: serverUrl }),
  collections = deriveBookCollections, sendChat, upload = (bytes, name) => uploadBufferToServer(bytes, name, serverUrl),
} = {}) {
  async function permitted(binding) {
    const names = new Set(binding.documentProjects || [])
    if (binding.documentCollections?.length) {
      const resolved = await collections()
      for (const owner of binding.documentCollections) {
        const collection = resolved.collections.find(row => row.owner === owner)
        if (!collection) throw new Error(`Document collection ${owner} is unavailable at its accepted revision`)
        for (const member of collection.members) if (member.state === 'linked') names.add(member.name)
      }
    }
    return new Set([...names].filter(name => !/^submission-/i.test(name)))
  }
  async function admit(binding, project, active, names) {
    if (!hasHostedDocumentScope(binding) || !await active() || !(names || await permitted(binding)).has(project)) invalid('Document access is not authorized for this project')
  }
  async function tool(binding, name, args, { active }) {
    const keys = toolKeys.get(name)
    if (!keys || !args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(key => !keys.includes(key))) invalid('Invalid document arguments')
    if (!hasHostedDocumentScope(binding)) invalid('Document access is not configured for this binding')
    for (const key of ['project', 'file', 'deckFile', 'query', 'heading', 'lines', 'range', 'title', 'slideId', 'fragments', 'resolution']) {
      if (args[key] !== undefined && (typeof args[key] !== 'string' && !(name === 'ref' && key === 'lines'))) invalid(`Invalid ${key}`)
    }
    for (const key of ['file', 'deckFile']) if (args[key] !== undefined && (!relative(args[key]) || restrictedFile(args[key]))) invalid('File must name a permitted project-relative document')
    const names = await permitted(binding)
    if (name === 'documents') {
      const offset = args.offset ?? 0, limit = args.limit ?? 50
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) invalid('Invalid document page')
      let rows
      if (args.project) {
        await admit(binding, args.project, active, names)
        const base = `/api/projects/${encodeURIComponent(args.project)}`
        const [info, inventory] = await Promise.all([serverFetch(base + '?include=page-info'), serverFetch(base + '/files')])
        rows = [
          ...(inventory.files || []).filter(file => !restrictedFile(file)).map(file => ({ kind: 'source', file })),
          ...(info.pageInfo || []).filter(page => !restrictedPage(page)).map(page => ({ kind: 'rendered', file: page.file, source: page.source, build: page.build, variant: page.variant })),
        ]
        rows = rows.filter(row => !args.query || row.file.toLowerCase().includes(args.query.toLowerCase()))
        return { project: args.project, sourceRevision: info.sourceRevision, buildStatus: info.buildStatus, documents: rows.slice(offset, offset + limit), total: rows.length, nextOffset: offset + limit < rows.length ? offset + limit : null }
      }
      if (!await active()) invalid('Recipient access was revoked')
      const inventory = await serverFetch('/api/projects')
      rows = inventory.projects.filter(project => names.has(project.name) && !project.archived
        && (!args.query || `${project.name} ${project.title || ''}`.toLowerCase().includes(args.query.toLowerCase())))
        .map(project => ({ project: project.name, title: project.title, mainFile: project.mainFile, format: project.format, sourceRevision: project.sourceRevision, buildStatus: project.buildStatus }))
      return { projects: rows.slice(offset, offset + limit), total: rows.length, nextOffset: offset + limit < rows.length ? offset + limit : null }
    }
    if (!args.project) invalid('project is required')
    await admit(binding, args.project, active, names)
    let currentSourceRevision = null
    const checkedFetch = async (url, options) => {
      await admit(binding, args.project, active, names)
      const result = await serverFetch(url, options)
      if (url === `/api/projects/${encodeURIComponent(args.project)}?include=page-info`) {
        currentSourceRevision = result.sourceRevision
        return { ...result, pageInfo: result.pageInfo?.filter(page => !restrictedPage(page)) }
      }
      return result
    }
    const reader = createDocumentReader({ serverFetch: checkedFetch, serverUrl, configDir, environment, projectRoot, pinRenderedRevision: true })
    if (name === 'ref') {
      for (const key of ['startLine', 'endLine', 'lines']) if (args[key] !== undefined && (!Number.isSafeInteger(args[key]) || args[key] < 1)) invalid(`Invalid ${key}`)
      if ((args.lines ?? 400) > 400 || (args.endLine !== undefined && (args.endLine < (args.startLine ?? 1) || args.endLine - (args.startLine ?? 1) >= 400))) invalid('Source window must contain at most 400 lines')
      const base = `/api/projects/${encodeURIComponent(args.project)}`
      const [info, inventory] = await Promise.all([checkedFetch(base), checkedFetch(base + '/files')])
      const file = args.file || info.mainFile || info.main
      if (!relative(file) || restrictedFile(file) || !inventory.files.includes(file)) invalid('Source file is not part of this permitted project')
      return reader.readSource({ ...args, file }, { withIdentity: true })
    }
    return startViewPreparation({ args, scope: { binding: binding.key, environment },
      start: () => createOperationMailbox(binding.recipientId, 'document-view', { label: args.project, project: args.project }, { timeoutMs: 15 * 60_000 }),
      receipt: mailbox => operationMailboxStartedResult(mailbox),
      prepare: async () => {
        await admit(binding, args.project, active, names)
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
          eventId: event.id, sourceAgent: event.from, alts: extractImageRefAlts(event.text),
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
