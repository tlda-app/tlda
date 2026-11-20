import { esc, renderChatLine, chatMessageVersion } from './chat-render.mjs'
import { convertChatEvent } from './convert-chat-event.mjs'
import { parseDocPlace } from '../../shared/doc-place.mjs'
import { CANONICAL_RANGE_REFERENCE_SOURCE, CANONICAL_REFERENCE_SOURCE } from '../../shared/canonical-references.mjs'
import { GUIDANCE_PROJECT, guidanceSkillPath, skillNamesFromManifest } from '../../shared/guidance-project.mjs'
import { isTldaUrl } from './tldaUrl.mjs'

/** A native chat reference used as a link, on this instance only. */
export function chatLinkReference(href, baseUrl) {
  let value = String(href || '')
  if (!/^\/?chat#\d+$/.test(value)) {
    try {
      const target = new URL(value, baseUrl)
      const base = baseUrl ? new URL(baseUrl) : null
      if (!/^https?:$/.test(target.protocol) || target.username || target.password
        || (target.origin !== base?.origin && !isTldaUrl(target.href))
        || target.pathname !== '/chat' || target.search) return null
      value = `chat${target.hash}`
    } catch { return null }
  }
  const match = /^\/?chat#(\d+)$/.exec(value)
  const id = Number(match?.[1])
  return Number.isSafeInteger(id) && id > 0 ? `chat#${id}` : null
}

// Content can show the current amendment; the reference still names the
// original recorded message. Keep its own date and time visible.
export function referenceTimeHtml(event) {
  const date = event?.timestamp ? new Date(event.timestamp) : null
  if (!date || Number.isNaN(date.getTime())) {
    return '<div class="reference-preview-time">Time unavailable</div>'
  }
  const label = date.toLocaleString([], {
    year: 'numeric', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit', second: '2-digit', timeZoneName: 'short',
  })
  return `<div class="reference-preview-time"><time datetime="${date.toISOString()}" title="${date.toISOString()}">${esc(label)}</time></div>`
}

export function renderReferencePreview(event, ctx) {
  const line = ctx
    ? autoDereferenceChatHtml(renderChatLine(event, ctx), {
      agents: typeof ctx.getAgents === 'function' ? ctx.getAgents() : [],
      getNickClass: ctx.getNickClass,
    })
    : `<div class="chat-line">${esc(event.text || '(no content)')}</div>`
  return referenceTimeHtml(event) + line
}

export async function loadReferencePreview(eventRef, searchRef, liveEvents, ctx, fetcher = fetch) {
  const reference = eventRef || searchRef
  try {
    let event = eventRef && (liveEvents || []).find(ev =>
      Number(ev._dbId ?? ev.id) === eventRef.id && (!eventRef.type || ev.type === eventRef.type))
    // A loaded original does not prove its amendments are loaded. Resolve the
    // current version from the record read even when the original is held.
    if (!event || event.type === 'chat') {
      const url = eventRef
        ? (eventRef.type ? `/api/events/${encodeURIComponent(eventRef.type)}/${eventRef.id}?versions=1` : `/api/events/by-id/${eventRef.id}?versions=1`)
        : `/api/search-results/${searchRef.source}/${searchRef.id}${searchRef.source === 'msg' ? '?versions=1' : ''}`
      const response = await fetcher(url)
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const data = await response.json()
      const row = eventRef ? data.event : data.result
      if (!row || Number(row.id) !== reference.id || (eventRef?.type && row.type !== eventRef.type)) {
        throw new Error('record unavailable')
      }
      event = convertChatEvent(searchRef?.source === 'session'
        ? { ...row, type: row.role === 'user' ? 'terminal_user' : 'terminal_assistant', from: row.agentId }
        : row)
      if (event.type === 'chat') {
        event = chatMessageVersion(event, (data.amendments || []).map(convertChatEvent), undefined, false)
      }
    }
    return renderReferencePreview(event, ctx)
  } catch (error) {
    return `<div class="reference-preview-unavailable">Reference ${esc(reference.canonical)} unavailable (${esc(error.message)}).</div>`
  }
}


// Each preview below reads the one record its reference names. When it cannot,
// the card says which record and what the server answered.
function unavailableHtml(what, error) {
  return `<div class="reference-preview-unavailable">${esc(what)} unavailable (${esc(error?.message || String(error))}).</div>`
}

async function fetchOk(fetcher, url) {
  const response = await fetcher(url)
  if (response.ok) return response
  let detail = ''
  try { detail = (await response.json())?.error || '' } catch { /* the body is not JSON */ }
  throw new Error(`HTTP ${response.status}${detail ? `: ${detail}` : ''}`)
}

function excerpt(text, limit) {
  const value = String(text || '').trim()
  return value.length > limit ? `${value.slice(0, limit)}…` : value
}

function agentName(id, agents) {
  const agent = findReferencedAgent(id, agents)
  return agent?.friendly_name || id
}

export async function loadRangeReferencePreview(rangeRef, ctx, fetcher = fetch) {
  try {
    const params = new URLSearchParams({ start: String(rangeRef.startId), end: String(rangeRef.endId) })
    if (rangeRef.type) params.set('type', rangeRef.type)
    const data = await (await fetchOk(fetcher, `/api/events/range?${params}`)).json()
    const rows = Array.isArray(data?.events) ? data.events : []
    if (!rows.length) throw new Error(`no events between #${rangeRef.startId} and #${rangeRef.endId}`)
    const note = data.truncated
      ? `<div class="reference-preview-time">The first ${rows.length} events of ${esc(rangeRef.canonical)}</div>`
      : ''
    return note + rows.map(row => renderReferencePreview(convertChatEvent(row), ctx)).join('<hr class="reference-preview-divider">')
  } catch (error) {
    return unavailableHtml(`Range ${rangeRef.canonical}`, error)
  }
}

export async function loadTaskReferencePreview(taskId, agents = [], fetcher = fetch) {
  try {
    const data = await (await fetchOk(fetcher, `/api/fleet/task-preview/${encodeURIComponent(taskId)}`)).json()
    const task = data.task || {}
    const title = task.description || '(untitled task)'
    const brief = String(data.brief || '').trim()
    const report = data.latestReport
    const from = task.delegated_by ? ` · from ${esc(agentName(task.delegated_by, agents))}` : ''
    return `<div class="reference-preview-task">`
      + `<div class="reference-preview-time">Task ${esc(task.id || taskId)} · ${esc(task.status || 'pending')} · ${esc(task.agent ? agentName(task.agent, agents) : 'unassigned')}${from}</div>`
      + `<div class="chat-line"><strong>${esc(title)}</strong></div>`
      + (brief && brief !== title ? `<div class="reference-preview-excerpt">${esc(excerpt(brief, 600))}</div>` : '')
      + (report
        ? `<div class="reference-preview-time">Latest ${esc(report.type)} #${esc(String(report.id))}${report.from ? ` from ${esc(agentName(report.from, agents))}` : ''}</div>`
          + `<div class="reference-preview-excerpt">${esc(excerpt(report.text, 400))}</div>`
        : '')
      + `</div>`
  } catch (error) {
    return unavailableHtml(`Task ${taskId}`, error)
  }
}

/** The roster agent a reference names: its fleet id, `fleet:<name>`, or its name. */
export function findReferencedAgent(ref, agents = []) {
  const q = String(ref || '').trim()
  if (!q) return null
  return (agents || []).find(a => a && (a.id === q || a.friendly_name === q || `fleet:${a.friendly_name}` === q)) || null
}

function splitFrontMatter(raw) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw)
  if (!match) return { name: '', description: '', body: raw }
  const field = key => (new RegExp(`^${key}:\\s*(.+)$`, 'm').exec(match[1])?.[1] || '').trim().replace(/^["']|["']$/g, '')
  return { name: field('name'), description: field('description'), body: raw.slice(match[0].length) }
}

let skillNamesRequest = null

/**
 * The skill names in the guidance project's current source, read once per page.
 * @returns {Promise<string[]>}
 */
export function loadGuidanceSkillNames(fetcher = fetch) {
  skillNamesRequest ||= fetchOk(fetcher, `/api/projects/${encodeURIComponent(GUIDANCE_PROJECT)}/source-files`)
    .then(response => response.json())
    .then(data => skillNamesFromManifest(data?.files))
    .catch(error => {
      skillNamesRequest = null
      throw error
    })
  return skillNamesRequest
}

export async function loadSkillReferencePreview(slug, renderMarkdown, fetcher = fetch) {
  const file = guidanceSkillPath(slug)
  try {
    const raw = await (await fetchOk(fetcher, `/api/projects/${encodeURIComponent(GUIDANCE_PROJECT)}/source/${encodeURIComponent(file)}`)).text()
    const { name, description, body } = splitFrontMatter(raw)
    return `<div class="reference-preview-skill">`
      + `<div class="reference-preview-time">Skill <strong>${esc(name || slug)}</strong>${description ? ` — ${esc(description)}` : ''}</div>`
      + `<div class="chat-line">${renderMarkdown(excerpt(body, 3000))}</div>`
      + `</div>`
  } catch (error) {
    return unavailableHtml(`Skill ${slug} (${GUIDANCE_PROJECT}/${file})`, error)
  }
}

/** Split `path:12` or `path:12-20` into its path and line span. */
export function parseFileReference(value) {
  const text = String(value || '').trim()
  const match = /^(.*?):(\d+)(?:-(\d+))?$/.exec(text)
  if (!match) return { path: text, line: null, endLine: null }
  return { path: match[1], line: Number(match[2]), endLine: match[3] ? Number(match[3]) : null }
}

/**
 * A file named in a message, read through the daemon of the agent who sent it,
 * relative to that agent's working directory: the path means what it meant to
 * its author.
 * @param {{ eventId: number | null, path: string, line?: number | null, endLine?: number | null }} ref
 */
export async function loadFileReferencePreview({ eventId, path, line = null, endLine = null }, fetcher = fetch) {
  const label = `${path}${line ? `:${line}${endLine ? `-${endLine}` : ''}` : ''}`
  try {
    if (!eventId) throw new Error('the reference is not in a recorded message')
    const params = new URLSearchParams({ event: String(eventId), path })
    if (line) params.set('line', String(line))
    if (endLine) params.set('endLine', String(endLine))
    const data = await (await fetchOk(fetcher, `/api/file-preview?${params}`)).json()
    const first = Number(data.startLine) || 1
    const lines = String(data.content || '').split('\n').map((text, index) => {
      const number = first + index
      const marked = line && number >= line && number <= (endLine || line)
      return `<div class="reference-preview-file-line${marked ? ' marked' : ''}"><span class="reference-preview-file-number">${number}</span><span>${esc(text)}</span></div>`
    }).join('')
    return `<div class="reference-preview-file">`
      + `<div class="reference-preview-time">${esc(data.path || label)} · lines ${first}–${esc(String(data.endLineShown))} of ${esc(String(data.totalLines))}</div>`
      + `<div class="reference-preview-file-body">${lines}</div>`
      + `</div>`
  } catch (error) {
    return unavailableHtml(`File ${label}`, error)
  }
}

export async function loadCommitReferencePreview(commitRef, fetcher = fetch) {
  try {
    const data = await (await fetchOk(fetcher, `/api/ref-commit/${encodeURIComponent(commitRef)}`)).json()
    const filesHtml = files => files?.length
      ? `<div class="reference-preview-excerpt">${esc(files.slice(0, 10).join(', '))}${files.length > 10 ? ` and ${files.length - 10} more` : ''}</div>`
      : ''
    if (data.isRange) {
      return `<div class="reference-preview-commit">`
        + `<div class="reference-preview-time">${esc(data.repo)} · ${(data.commits || []).length} commits in ${esc(commitRef)}</div>`
        + (data.commits || []).map(c => `<div class="chat-line">${esc(c.subject || '')} <span class="reference-preview-time">${esc(formatCommitTime(c.isoDate))} · ${esc(c.author || '')}</span></div>`).join('')
        + filesHtml(data.files)
        + `</div>`
    }
    const rendered = data.shadowPreviewUrl
      ? `<div><a class="chat-link" href="${esc(data.shadowPreviewUrl)}" target="_blank" data-doc-url="${esc(data.shadowPreviewUrl)}">The rendered ${esc(data.project)} at this version</a></div>`
      : ''
    return `<div class="reference-preview-commit">`
      + `<div class="reference-preview-time">${esc(formatCommitTime(data.isoDate))} · ${esc(data.author || '')} · ${esc(data.repo || '')}</div>`
      + `<div class="chat-line"><strong>${esc(data.subject || '(no commit message)')}</strong></div>`
      + filesHtml(data.files)
      + rendered
      + `</div>`
  } catch (error) {
    return unavailableHtml(`Version ${commitRef}`, error)
  }
}

function formatCommitTime(iso) {
  const date = iso ? new Date(iso) : null
  if (!date || Number.isNaN(date.getTime())) return iso || 'time unknown'
  return date.toLocaleString([], { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' })
}

/** Check only a hovered current document, never a writer/rendering endpoint. */
export function documentLinkTarget(value, baseUrl) {
  try {
    const base = new URL(baseUrl)
    const target = new URL(value, base)
    if (target.origin !== base.origin || !/^https?:$/.test(target.protocol)
      || !target.pathname.startsWith('/docs/')
      || target.username || target.password || target.search) return null
    return target.href
  } catch { return null }
}

export async function loadDocumentLinkPreview(value, baseUrl, fetcher = fetch) {
  const destination = documentLinkTarget(value, baseUrl)
  if (!destination) return { state: 'unknown', html: '<div>Document availability cannot be checked here.</div>' }
  const result = (state, label) => ({ state, destination, label,
    html: `<div class="document-link-destination">${esc(destination)}</div><div${state === 'unavailable' ? ' class="reference-preview-unavailable"' : ''}>${esc(label)}</div>` })
  let path
  try { path = decodeURIComponent(new URL(destination).pathname) }
  catch { return result('unknown', 'Document address could not be decoded.') }
  if (path.includes('/history/'))
    return result('unknown', 'Historical document availability was not checked.')
  let state = 'unknown'
  let label = 'Could not check document availability.'
  try {
    const response = await fetcher(destination, {
      method: 'HEAD', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      signal: AbortSignal.timeout(5000),
    })
    state = response.ok ? 'available' : 'unavailable'
    label = response.ok ? 'Document available.' : `Document unavailable (HTTP ${response.status}).`
  } catch (error) {
    label = `Availability check failed: ${error?.name === 'TimeoutError' ? 'request timed out after 5 seconds' : error?.message || 'network request failed'}.`
  }
  return result(state, label)
}

/** Show where an ordinary link goes, without requesting or changing it. */
export function renderLinkDestinationPreview(value, baseUrl) {
  if (!value || value.startsWith('#')) return null
  let destination
  try { destination = new URL(value, baseUrl) } catch { return null }
  if (!/^https?:$/.test(destination.protocol)) return null
  destination.username = ''
  destination.password = ''
  const hideCredentials = params => {
    let changed = false
    for (const key of [...params.keys()]) {
      if (!/^(token|classroomToken|access_token|refresh_token)$/i.test(key)) continue
      params.set(key, '[hidden]')
      changed = true
    }
    return changed
  }
  hideCredentials(destination.searchParams)
  const fragment = new URLSearchParams(destination.hash.slice(1))
  if (hideCredentials(fragment)) destination.hash = fragment.toString()
  return `<div class="document-link-destination">${esc(destination.href)}</div>`
}

/**
 * A deck place a slide preview may show in a frame: this origin's `/docs/`
 * page route (a past build's `/docs/<project>/history/shadow-<hash>/quarto/`
 * route included, and the app route `/docs/<project>/app/<file>.html` read as
 * its page) with a fragment naming a slide, a heading or a line, written
 * relative or as an absolute URL of this origin. Never another
 * origin, a URL carrying credentials, or one with a query, which is where
 * tokens travel. Null for anything else.
 */
export function slidePreviewTarget(value, baseUrl) {
  let base
  let target
  try {
    base = new URL(baseUrl)
    target = new URL(value, base)
  } catch { return null }
  if (target.origin !== base.origin || !/^https?:$/.test(target.protocol)
    || target.username || target.password || target.search) return null
  const place = parseDocPlace(`${target.pathname}${target.hash}`)
  if (!place?.place) return null
  // The app route (`/docs/<project>/app/<file>.html`) is the editing
  // workspace around the page `/docs/<project>/<file>.html`: the frame shows
  // that page, and the link itself still opens the workspace.
  const app = !place.version && place.file.startsWith('app/')
  const file = app ? place.file.slice('app/'.length) : place.file
  const path = app ? `/docs/${place.project}/${file}` : place.url
  return { path, project: place.project, version: place.version, file, place: place.place,
    href: `${target.origin}${place.url}#${place.fragment}` }
}

/**
 * A whole document named without a place: this origin's
 * `/docs/<project>/(app/)?<file>.html`, a past build's
 * `/docs/<project>/history/shadow-<hash>/quarto/<file>.html`, with no query
 * and no fragment. It previews at its top: a deck's first slide, a page's
 * opening. Null for anything else.
 * @returns {{ path: string, project: string, version: string | null, file: string, place: import('../../shared/doc-place.mjs').DocSlidePlace, href: string } | null}
 */
export function documentPreviewTarget(value, baseUrl) {
  let base
  let target
  try {
    base = new URL(baseUrl)
    target = new URL(value, base)
  } catch { return null }
  if (target.origin !== base.origin || !/^https?:$/.test(target.protocol)
    || target.username || target.password || target.search || target.hash) return null
  const match = /^\/docs\/([A-Za-z0-9_-]+)\/(?:history\/shadow-([0-9a-f]{7,40})\/quarto\/)?((?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.html)$/.exec(target.pathname)
  if (!match) return null
  const [, project, version = null, rawFile] = match
  const app = !version && rawFile.startsWith('app/')
  const file = app ? rawFile.slice('app/'.length) : rawFile
  const path = version ? `/docs/${project}/history/shadow-${version}/quarto/${file}` : `/docs/${project}/${file}`
  return { path, project, version, file, place: { kind: /** @type {const} */ ('slide'), slideId: '' }, href: `${target.origin}${target.pathname}` }
}

/** A viewer link `/?project=<name>(&page=N)` on this origin, or null. */
export function projectLinkTarget(value, baseUrl) {
  if (!value) return null
  try {
    const base = new URL(baseUrl)
    const target = new URL(value, base)
    if (target.origin !== base.origin || target.username || target.password) return null
    if (target.pathname !== '/' && target.pathname !== '/index.html') return null
    const project = target.searchParams.get('project') || ''
    if (!/^[A-Za-z0-9_-]+$/.test(project)) return null
    const page = Number(target.searchParams.get('page'))
    return { project, page: Number.isSafeInteger(page) && page > 0 ? page : null }
  } catch { return null }
}

/** The project a viewer link opens, as the server records it. */
export async function loadProjectLinkPreview({ project, page }, fetcher = fetch) {
  try {
    const data = await (await fetchOk(fetcher, `/api/projects/${encodeURIComponent(project)}`)).json()
    const facts = [data.format || data.type, data.mainFile, data.buildStatus ? `build ${data.buildStatus}` : '', page ? `page ${page}` : '']
      .filter(Boolean).map(fact => esc(String(fact))).join(' · ')
    return `<div class="reference-preview-project">`
      + `<div class="reference-preview-time">${facts}</div>`
      + `<div class="chat-line"><strong>${esc(data.title || data.name || project)}</strong></div>`
      + `</div>`
  } catch (error) {
    return unavailableHtml(`Project ${project}`, error)
  }
}

// Bare forms that only mean a reference when they are all of an inline code
// span, the way agents write identifiers: `talking-to-people`, `#exr-2`,
// `README.md`. Inside longer code, or in prose, they stay as written.
const WHOLE_CODE_SKILL_RE = /^([a-z0-9][a-z0-9_-]*)$/
const WHOLE_CODE_ANCHOR_RE = /^#([A-Za-z][\w-]{2,})$/
const WHOLE_CODE_FILE_RE = /^([\w.-]+\.(?:mjs|cjs|js|jsx|ts|tsx|json|md|qmd|rmd|tex|bib|py|r|sh|yaml|yml|toml|css|html))(?::\d+(?:-\d+)?)?$/i

const FILE_EXT = 'mjs|cjs|js|jsx|ts|tsx|json|jsonl|md|qmd|rmd|tex|bib|sty|cls|py|r|sh|zsh|yaml|yml|toml|css|scss|html|svg|sql'
const FILE_PATH_RE = new RegExp(String.raw`(?<![\w/:.~&#@;"'-])((?:~\/|\/)?(?:[\w.-]+\/)+[\w.-]+\.(?:${FILE_EXT})(?::\d+(?:-\d+)?)?)(?![\w/-])`, 'g')
const TASK_ID_RE = /(?<![\w:-])fleet:[0-9a-f]{4}-[0-9a-z]{6,12}(?![\w-])/g
const FLEET_HANDLE_RE = /(?<![\w:-])fleet:[A-Za-z0-9][\w-]*(?![\w-])/g
const HEX = '(?=[0-9a-f]*[0-9])(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}'
const PROJECT_VERSION_RE = new RegExp(String.raw`(?<![\w/-])[a-z0-9][\w-]*@${HEX}(?![\w-])`, 'gi')
const COMMIT_RANGE_RE = new RegExp(String.raw`(?<![\w/.-])${HEX}\.\.${HEX}(?![\w.-])`, 'g')
const AT_VERSION_RE = new RegExp(String.raw`(?<![\w/@-])@${HEX}(?![\w-])`, 'g')
const BARE_COMMIT_RE = new RegExp(String.raw`(?<![\w#@/.:&;-])${HEX}(?![\w./-])`, 'g')
const DOC_ANCHOR_RE = /(?<![\w/&#@-])[@#]((?:exr|sec|thm|lem|prop|cor|def|eq|fig|tbl)-[\w:-]+)/g
const NAME_RE = /(?<![\w@./:-])[A-Za-z0-9][\w-]*(?![\w-])/g

const DEFAULT_NICK_CLASSES = ['nick-agent-0', 'nick-agent-1', 'nick-agent-2', 'nick-agent-3', 'nick-agent-4', 'nick-agent-5']

function defaultAgentNickClass(agent) {
  if (agent?.human) return 'nick-human'
  const id = String(agent?.id || '')
  if (id === 'keepalive') return 'nick-keepalive'
  let h = 0
  for (let i = 0; i < id.length; i++) h = ((h << 5) - h + id.charCodeAt(i)) | 0
  return DEFAULT_NICK_CLASSES[Math.abs(h) % DEFAULT_NICK_CLASSES.length]
}

const chip = (attrs, label) => `<span class="ref-chip" ${attrs}>${label}</span>`
const eventChip = (ref, label = ref) => chip(`data-canonical-event-ref="${ref}" data-token="${ref}"`, label)
const agentNick = (agent, label, getNickClass) => {
  const cls = agent?.human
    ? 'nick-human'
    : (typeof getNickClass === 'function' ? getNickClass(agent.id) : '') || defaultAgentNickClass(agent)
  const exactName = agent?.friendly_name || agent?.id || ''
  return `<span class="agent-nick ${esc(cls)}" data-agent-id="${esc(agent.id)}" data-agent-name="${esc(exactName)}">${label}</span>`
}
const skillChip = (name, label) => chip(`data-skill-ref="${name}" data-token="skill:${name}"`, label)
const fileChip = label => chip(`data-file-ref="${label}" data-token="file:${label}"`, label)
const commitChip = label => chip(`data-commit-ref="${label}" data-token="commit:${label}"`, label)
const placeChip = (ref, label) => chip(`data-canvas-place-ref="${ref}" data-token="place:${ref}"`, label)

/**
 * Mark every reference in one run of message text. `mode` is 'code' inside a
 * longer inline code span (only forms that cannot be ordinary code), 'prose'
 * for message text, and 'whole' for a code span that may be one bare
 * reference.
 */
function dereferenceText(text, mode, { agentsByName, agents, skills, getNickClass }) {
  const parked = []
  const park = markup => `\u0000${String.fromCharCode(0xE000 + parked.push(markup) - 1)}\u0000`
  const prose = mode !== 'code'
  let out = text
  out = out.replace(new RegExp(`(?<!["'])${CANONICAL_RANGE_REFERENCE_SOURCE}`, 'g'), m =>
    park(chip(`data-canonical-range-ref="${m}" data-token="${m}"`, m)))
  out = out.replace(new RegExp(`(?<!["'])${CANONICAL_REFERENCE_SOURCE}`, 'g'), m => park(eventChip(m)))
  out = out.replace(TASK_ID_RE, m => park(chip(`data-task-ref="${m}" data-token="task:${m}"`, m)))
  out = out.replace(FLEET_HANDLE_RE, m => {
    const agent = findReferencedAgent(m, agents)
    return agent ? park(agentNick(agent, m, getNickClass)) : m
  })
  out = out.replace(/\[\[([a-z0-9][\w-]*)\]\]/gi, (m, name) => park(skillChip(name, m)))
  out = out.replace(/(?<![\w/-])(?:skills\/)?([a-z0-9][\w-]*)\/SKILL\.md(?![\w/])/gi, (m, name) => park(skillChip(name, m)))
  out = out.replace(PROJECT_VERSION_RE, m => park(commitChip(m)))
  out = out.replace(COMMIT_RANGE_RE, m => park(commitChip(m)))
  out = out.replace(FILE_PATH_RE, m => park(fileChip(m)))
  out = out.replace(DOC_ANCHOR_RE, (m, id) => park(placeChip(`anchor:${id}`, m)))
  if (prose) {
    out = out.replace(/(?<![\w&#])#(\d{7,8})(?!\d)/g, (m, id) => park(eventChip(`#${id}`, m)))
    out = out.replace(/\b(messages?\s+)(\d{7,8})\b/gi, (m, words, id) => `${words}${park(eventChip(`#${id}`, id))}`)
    out = out.replace(/\((\d{7,8})\)/g, (m, id) => `(${park(eventChip(`#${id}`, id))})`)
    out = out.replace(AT_VERSION_RE, m => park(commitChip(m)))
    out = out.replace(BARE_COMMIT_RE, m => park(commitChip(m)))
    out = out.replace(/\b[Ss]lide\s+(\d+)(?:,?\s*frame\s+(\d+))?\b/g, (m, slide, frame) =>
      park(placeChip(`slide-num:${slide}${frame ? `:${frame}` : ''}`, m)))
    out = out.replace(NAME_RE, m => {
      const agent = agentsByName.get(m)
      return agent && (mode !== 'prose' || !agent.human) ? park(agentNick(agent, m, getNickClass)) : m
    })
  }
  if (mode === 'whole' && !parked.length) {
    let match
    if ((match = WHOLE_CODE_SKILL_RE.exec(out)) && skills.has(match[1])) out = park(skillChip(match[1], out))
    else if ((match = WHOLE_CODE_ANCHOR_RE.exec(out))) out = park(placeChip(`anchor:${match[1]}`, out))
    else if (WHOLE_CODE_FILE_RE.test(out)) out = park(fileChip(out))
  }
  const whole = parked.length === 1 && /^\u0000.\u0000$/u.test(out)
  return { html: out.replace(/\u0000(.)\u0000/gu, (_, c) => parked[c.charCodeAt(0) - 0xE000]), whole }
}

/**
 * Turn the references in rendered chat HTML into hoverable references. Message
 * text and inline code are read; fenced blocks, external links, templates and existing
 * references are left alone. An inline code span that is nothing but one
 * reference is that reference: the code formatting is dropped and the markdown
 * it came from rides on the reference as `data-md-src`, so yanking it returns
 * the backticks.
 * @param {string} html
 * @param {{ agents?: any[], skills?: string[], getNickClass?: (id: string) => string, baseUrl?: string }} [options]
 */
export function autoDereferenceChatHtml(html, { agents = [], skills = [], getNickClass, baseUrl = typeof window === 'undefined' ? undefined : window.location.href } = {}) {
  const agentsByName = new Map()
  for (const agent of agents || []) {
    const name = agent?.friendly_name
    if (typeof name === 'string' && name.length >= 3 && /^[A-Za-z0-9][\w-]*$/.test(name)) agentsByName.set(name, agent)
  }
  const ctx = { agentsByName, agents, skills: new Set(skills || []), getNickClass }
  const parts = String(html).match(/<[^>]*>|[^<]+/g) || []
  const out = []
  let pre = 0
  let code = 0
  let skip = 0
  for (let i = 0; i < parts.length; i++) {
    let part = parts[i]
    if (part.startsWith('<')) {
      // Markdown's URL slot and an autolink name the same record as chat#N
      // in prose. Keep the authored address, label and browser link behavior;
      // the existing reference handlers provide hover, click and drag.
      if (pre === 0 && skip === 0 && /^<a\b/i.test(part) && !/\bdata-token=/.test(part)) {
        const href = /\bhref="([^"]*)"/.exec(part)?.[1]
        const reference = chatLinkReference(href, baseUrl)
        if (reference) {
          // Generic URL activation precedes record activation on keyboard
          // clicks. A recognized record uses the existing reference path.
          part = /\bclass="([^"]*)"/.test(part)
            ? part.replace(/\bclass="([^"]*)"/, (_, classes) => {
              const names = classes.split(/\s+/).filter(name => name && name !== 'chat-link' && name !== 'ref-chip')
              return `class="${[...names, 'ref-chip'].join(' ')}"`
            })
            : part.replace(/^<a\b/, '<a class="ref-chip"')
          part = part.replace(/>$/, ` data-canonical-event-ref="${reference}" data-token="${reference}">`)
        }
      }
      if (/^<pre\b/i.test(part)) pre++
      else if (/^<\/pre>/i.test(part)) pre = Math.max(0, pre - 1)
      if (/^<code\b/i.test(part)) code++
      else if (/^<\/code>/i.test(part)) code = Math.max(0, code - 1)
      if (skip > 0) {
        if (/^<(a|template|span)\b/i.test(part)) skip++
        else if (/^<\/(a|template|span)>/i.test(part)) skip--
      } else if (/^<(a|template)\b/i.test(part)
        || /^<span\b[^>]*(?:class="[^"]*\b(?:ref-chip|doc-link|file-line-ref|md-file-card|katex|agent-nick|chat-ts)\b|data-md-src=)/i.test(part)) {
        skip = 1
      } else if (pre === 0 && /^<code>$/i.test(part) && parts[i + 2] && /^<\/code>$/i.test(parts[i + 2]) && !parts[i + 1].startsWith('<')) {
        const text = parts[i + 1]
        const whole = dereferenceText(text, 'whole', ctx)
        if (whole.whole) {
          out.push(whole.html.replace(/^<span class="([^"]+)" /, `<span class="$1" data-md-src="\`${text}\`" `))
        } else {
          out.push(part, dereferenceText(text, 'code', ctx).html, parts[i + 2])
        }
        code = Math.max(0, code - 1)
        i += 2
        continue
      }
      out.push(part)
      continue
    }
    out.push(pre > 0 || skip > 0 ? part : dereferenceText(part, code > 0 ? 'code' : 'prose', ctx).html)
  }
  return out.join('')
}
