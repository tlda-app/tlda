import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, posix } from 'node:path'
import MarkdownIt from 'markdown-it'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import { bookRootsFrom, findQuartoProjectConfigSync, isAnyProjectConfig } from '../../shared/quarto-project-config.mjs'
import { boundProjectSet, deriveBookCollections, hasRetainedBookPage, resolveBookMember } from './book-collections.mjs'
import { listProjects, readProject, readQuartoConfigAtRevision, sourceLifecycleStore } from './project-store.mjs'
import { projectRevisionStatus } from './source-lifecycle.mjs'
import { parseBuildTreeTrailer } from '../../shared/build-tree-trailers.mjs'
import { resolveContainedPath } from './path-containment.mjs'

const markdown = new MarkdownIt()
const NATIVE_METADATA_KEYS = ['title', 'number-sections', 'number-offset', 'output-file']
// Not a Quarto key: the course's release mark, which a book's own pre-render
// reads to decide whether to link a member (qtm285's `generate-index.py`
// withholds every schedule link whose document lacks `ready: true`). An absent
// member is present in the render only as this stand-in, so without the mark
// it reads as never released -- measured 2026-11-06 on `index`: Homework 6,
// an active item on its own branch, could not be linked however it was
// marked. Carried as authored; an unmarked member stays unmarked.
const RELEASE_METADATA_KEYS = ['ready']

function checkedPath(path) {
  if (typeof path !== 'string' || !path || path.startsWith('/') || path.includes('\\')
      || path.includes('\0') || posix.normalize(path) !== path || path.split('/').includes('..')) {
    throw new Error(`[quarto] invalid book metadata path ${JSON.stringify(path)}`)
  }
  return path
}

/** Only the native book index's title/heading/numbering/target inputs and the release mark, never a lesson body. */
export function bookRenderMetadata(source, label) {
  const text = String(source)
  const front = text.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/)
  const authored = front ? parseYaml(front[1]) : {}
  const metadata = {}
  for (const key of [...NATIVE_METADATA_KEYS, ...RELEASE_METADATA_KEYS]) {
    if (authored?.[key] !== undefined) metadata[key] = authored[key]
  }
  // A format-specific output-file is not a document-wide output-file. Preserve
  // the nesting, and omit all execution, includes and extension configuration.
  if (authored?.format && typeof authored.format === 'object') {
    for (const [format, options] of Object.entries(authored.format)) {
      const kept = Object.fromEntries(NATIVE_METADATA_KEYS
        .filter(key => options?.[key] !== undefined).map(key => [key, options[key]]))
      if (Object.keys(kept).length) (metadata.format ??= {})[format] = kept
    }
  }
  const body = front ? text.slice(front[0].length) : text
  const headingToken = markdown.parse(body, {}).find(token => token.type === 'heading_open' && token.tag === 'h1')
  const heading = headingToken ? body.split(/\r?\n/).slice(...headingToken.map).join('\n') : ''
  const titles = [metadata.title, ...Object.values(metadata.format || {}).map(options => options.title)]
  if (!titles.some(title => typeof title === 'string' && title.trim()) && !heading) {
    throw new Error(`[quarto] ${label}: accepted source has no readable title or first H1 for native book metadata`)
  }
  return { metadata, heading }
}

/** Server-side read, bound by the RPC relay to this carrier's build job. */
export async function readLinkedBookRenderMetadata(name, sourceRevision, paths, { primary: primaryOverride } = {}) {
  if (!Array.isArray(paths)) throw new Error(`[quarto] ${name}: book metadata paths must be an array`)
  if (!paths.length) return []
  const lifecycle = await sourceLifecycleStore(name)
  const config = await readQuartoConfigAtRevision(name, sourceRevision)
  const members = new Set(bookRootsFrom(config?.parsed))
  const project = await readProject(name)
  const row = lifecycle.listRevisionLifecycles(name).find(row => row.sourceRevision === sourceRevision)
  const declared = row?.liveRoots ?? (project.documentRoots?.length ? project.documentRoots : [project.mainFile])
  const roots = new Set(declared.map(entry => typeof entry === 'string' ? entry : entry?.path))
  const meta = await (await lifecycle.gitRepository()).readCommitMeta(sourceRevision)
  const buildTree = parseBuildTreeTrailer(meta?.message)
  const revision = buildTree && await lifecycle.readRevision(buildTree)
  if (!revision) throw new Error(`[quarto] ${name} at ${sourceRevision}: named build tree is unavailable for book metadata`)
  const present = new Set(revision.files.map(entry => entry.path))
  for (const path of paths) {
    checkedPath(path)
    if (!members.has(path) || roots.has(path) || present.has(path)) {
      throw new Error(`[quarto] ${name} at ${sourceRevision}: ${path} is not an absent, independently linked book member`)
    }
  }
  const records = new Map((await listProjects()).map(record => [record.name, record]))
  const boundProjects = boundProjectSet()
  let primary = null
  const result = []
  for (const path of new Set(paths)) {
    let member = resolveBookMember(path, { records, boundProjects })
    if (member.record?.archived && member.record.completedBook) {
      primary ??= (await deriveBookCollections({ primary: primaryOverride })).collections.find(collection => collection.primary) || { members: [] }
      if (name === primary.owner && primary.members.some(entry => entry.item === path && entry.name === member.name && entry.completed)) {
        member = resolveBookMember(path, { records, boundProjects, owner: name, primary: primary.owner })
      }
    }
    // A closed editing checkout retains its page and accepted source. The
    // member's own root identity and accepted revision supply this metadata;
    // a machine-local checkout binding supplies neither.
    if (member.state !== 'linked'
      || (!boundProjects?.has(member.name) && !hasRetainedBookPage(member.name, path))) {
      throw new Error(`[quarto] ${name}: ${path} has no readable, root-matching linked project (${member.state})`)
    }
    const memberStore = await sourceLifecycleStore(member.name)
    const accepted = projectRevisionStatus(memberStore.listRevisionLifecycles(member.name)).sourceRevision
    const source = accepted && (await memberStore.readRevisionFiles(accepted, [path])).get(path)
    if (!source) throw new Error(`[quarto] ${name}: ${member.name}/${path} accepted metadata is unavailable at ${accepted || 'no accepted revision'}`)
    result.push({ path, project: member.name, sourceRevision: accepted,
      ...bookRenderMetadata(source.toString('utf8'), `${member.name} at ${accepted}`) })
  }
  return result
}

/** Render-only files. Every exit removes them before staging or source publication. */
export async function withBookRenderMetadata(projectDir, declaredRoots, inputs, render) {
  if (!inputs.length) return render()
  const config = findQuartoProjectConfigSync(projectDir, { eligible: isAnyProjectConfig, fallback: true })
  const members = new Set(bookRootsFrom(config?.parsed))
  const created = []
  try {
    for (const input of inputs) {
      const path = checkedPath(input.path)
      if (!members.has(path) || declaredRoots.includes(path)) {
        throw new Error(`[quarto] ${path}: metadata cannot replace a declared/compiled root or an undeclared member`)
      }
      const full = resolveContainedPath(projectDir, path)
      if (existsSync(full)) throw new Error(`[quarto] ${path}: refusing to replace existing source with book metadata`)
      mkdirSync(dirname(full), { recursive: true })
      writeFileSync(full, `---\n${stringifyYaml(input.metadata)}---\n${input.heading || ''}\n`, { flag: 'wx' })
      created.push(full)
    }
    return await render()
  } finally {
    const failures = []
    for (const path of created) {
      try { rmSync(path) } catch (error) { failures.push(error) }
    }
    if (failures.length) throw new AggregateError(failures, `[quarto] failed to remove temporary book metadata: ${failures.map(error => error.message).join('; ')}`)
  }
}
