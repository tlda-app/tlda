import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, posix, relative, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { zipSync, unzipSync } from 'fflate'
import YAML from 'yaml'
import { createHash } from 'node:crypto'
import { getServerUrl } from '../../shared/config.mjs'
import { findQuartoProjectConfigSync, QUARTO_NAMES, BOOK_NAMES } from '../../shared/quarto-project-config.mjs'
import { promotionExportHeaders, validatePromotionSourceOrigin } from './promotion-source.mjs'
import { sourceLifecycleStore } from './project-store.mjs'
import { materializeBuildInstance } from './build-instance.mjs'
import { resolveRevisionLinkTarget } from './revision-tree-materializer.mjs'
import { parseBuildTreeTrailer } from '../../shared/build-tree-trailers.mjs'
import { FRONT_MATTER_BLOCK, handoutDocumentReferences } from './classroom-handout-references.mjs'

const execFileAsync = promisify(execFile)

export async function frozenClassroomSource(sourceDocKey, sourceVersion, loadLifecycle = sourceLifecycleStore) {
  const lifecycle = await loadLifecycle(sourceDocKey)
  const git = await lifecycle.gitRepository()
  const commit = await git.readCommitMeta(sourceVersion)
  const buildTree = parseBuildTreeTrailer(commit?.message)
  if (!buildTree) throw new Error(`${sourceDocKey}: frozen revision ${sourceVersion} lacks Tlda-Build-Tree`)
  return { lifecycle, buildTree }
}

export async function frozenClassroomTemplate(sourceDocKey, sourceVersion, templateFile, loadLifecycle = sourceLifecycleStore) {
  const { lifecycle, buildTree } = await frozenClassroomSource(sourceDocKey, sourceVersion, loadLifecycle)
  const content = await lifecycle.readRevisionFile(buildTree, templateFile)
  if (content == null) throw new Error(`${sourceDocKey}: cannot read template ${templateFile} from build tree ${buildTree} named by frozen revision ${sourceVersion}`)
  return content.toString('utf8')
}

function issuedPath(value, label) {
  if (typeof value !== 'string' || !value || value.startsWith('/') || value.includes('\\')
    || value.includes('\0') || value.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error(`${label} must be an exact relative path`)
  }
  return value
}

function validateIssuedTemplate(tuple) {
  const { templateVersion, templateFile, templateArchiveFile, templateSha256, templateBuildTree } = tuple
  if (!/^[a-f0-9]{40}$/i.test(templateVersion || '')) throw new Error('issued template needs its exact source revision')
  issuedPath(templateArchiveFile, 'issued archive')
  issuedPath(templateFile, 'issued member')
  if (!/^[a-f0-9]{64}$/.test(templateSha256 || '')) throw new Error('issued member SHA256 is required')
  if (templateBuildTree && !/^[a-f0-9]{40}$/i.test(templateBuildTree)) throw new Error('issued template build tree must be an exact Git tree')
}

/** The issued member, read from the original source commit's immutable ZIP. */
export async function frozenClassroomArchiveTemplate(tuple, loadLifecycle = sourceLifecycleStore) {
  validateIssuedTemplate(tuple)
  const { templateDocKey, templateVersion, templateFile, templateArchiveFile, templateSha256, templateBuildTree = null } = tuple
  const { lifecycle, buildTree } = await frozenClassroomSource(templateDocKey, templateVersion, loadLifecycle)
  if (templateBuildTree && templateBuildTree !== buildTree) throw new Error(`${templateDocKey}@${templateVersion}: build tree ${buildTree} differs from frozen ${templateBuildTree}`)
  const archive = await lifecycle.readRevisionFile(buildTree, templateArchiveFile)
  if (archive == null) throw new Error(`${templateDocKey}@${templateVersion}: archive ${templateArchiveFile} is absent from build tree ${buildTree}`)
  let members
  try { members = unzipSync(new Uint8Array(archive), { filter: entry => entry.name === templateFile }) }
  catch (error) { throw new Error(`${templateDocKey}@${templateVersion}: cannot read archive ${templateArchiveFile} in build tree ${buildTree}: ${error.message}`) }
  const member = members[templateFile]
  if (!member) throw new Error(`${templateDocKey}@${templateVersion}: archive ${templateArchiveFile} has no member ${templateFile}`)
  const sha256 = createHash('sha256').update(member).digest('hex')
  if (sha256 !== templateSha256) throw new Error(`${templateDocKey}@${templateVersion}: issued member ${templateFile} SHA256 ${sha256} differs from expected ${templateSha256}`)
  return { sourceProject: templateDocKey, sourceRevision: templateVersion, buildTree, archiveFile: templateArchiveFile, templateFile, sha256,
    archiveSha256: createHash('sha256').update(archive).digest('hex'),
    content: Buffer.from(member).toString('base64'), archive: Buffer.from(archive) }
}

/** Read through the existing named-environment server-to-server authority. */
export async function remoteFrozenClassroomTemplate(tuple, { includeArchive = false, fetchImpl = fetch } = {}) {
  validateIssuedTemplate(tuple)
  const env = tuple.templateSourceEnvironment
  if (typeof env !== 'string' || !env || /[:/]/.test(env)) throw new Error('issued template needs a configured source environment key')
  const origin = validatePromotionSourceOrigin(getServerUrl(env))
  const url = new URL(`/api/projects/${encodeURIComponent(tuple.templateDocKey)}/issued-template/${encodeURIComponent(tuple.templateVersion)}`, origin)
  for (const key of ['templateFile', 'templateArchiveFile', 'templateSha256', 'templateBuildTree']) {
    if (tuple[key]) url.searchParams.set(key, tuple[key])
  }
  if (includeArchive) url.searchParams.set('includeArchive', '1')
  const response = await fetchImpl(url, { headers: promotionExportHeaders(), signal: AbortSignal.timeout(30000) })
  if (!response.ok) {
    const failure = await response.json().catch(() => ({}))
    throw new Error(`issued template source ${env} (${origin}), ${tuple.templateDocKey}@${tuple.templateVersion}: ${failure.error || `HTTP ${response.status}`}`)
  }
  const result = await response.json()
  if (result.sourceEnvironment !== env || result.sourceProject !== tuple.templateDocKey || result.sourceRevision !== tuple.templateVersion
    || result.archiveFile !== tuple.templateArchiveFile || result.templateFile !== tuple.templateFile
    || result.sha256 !== tuple.templateSha256 || !/^[a-f0-9]{40}$/i.test(result.buildTree || '')
    || (tuple.templateBuildTree && result.buildTree !== tuple.templateBuildTree)) throw new Error(`issued template source ${env} returned a different frozen tuple`)
  const bytes = Buffer.from(result.content || '', 'base64')
  if (createHash('sha256').update(bytes).digest('hex') !== tuple.templateSha256) throw new Error(`issued template source ${env} returned content with the wrong issued-member digest`)
  if (includeArchive && typeof result.archive !== 'string') throw new Error(`issued template source ${env} returned no issued archive`)
  if (includeArchive) {
    const archive = Buffer.from(result.archive, 'base64')
    if (createHash('sha256').update(archive).digest('hex') !== result.archiveSha256) throw new Error(`issued template source ${env} returned an archive with the wrong digest`)
    const member = unzipSync(archive, { filter: entry => entry.name === tuple.templateFile })[tuple.templateFile]
    if (!member || !Buffer.from(member).equals(bytes)) throw new Error(`issued template source ${env} returned an archive with a different issued member`)
  }
  return { ...result, content: bytes.toString('utf8'), ...(includeArchive ? { archive: Buffer.from(result.archive, 'base64') } : {}) }
}

async function filesUnder(root, dir = root) {
  const files = {}
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) Object.assign(files, await filesUnder(root, path))
    else files[relative(dirname(root), path)] = new Uint8Array(await readFile(path))
  }
  return files
}

function within(root, candidate) {
  return candidate === root || candidate.startsWith(`${root}${sep}`)
}

async function copyHandoutReferences({ source, output, checkout, handoutRoot }) {
  const pending = [{ source, output }]
  const copied = new Set()
  const carryFile = async (sourceDependency, outputDependency, ref, { allowStaged = false, wrapJavaScript = false } = {}) => {
    if (!within(checkout, sourceDependency) || !within(handoutRoot, outputDependency)) {
      throw new Error(`handout dependency escapes the assignment source: ${ref}`)
    }
    if (!existsSync(sourceDependency)) {
      if (allowStaged && existsSync(outputDependency)) return
      throw new Error(`handout dependency is absent from the assignment source: ${ref}`)
    }
    const key = `${sourceDependency}\0${outputDependency}`
    if (copied.has(key)) return
    copied.add(key)
    await mkdir(dirname(outputDependency), { recursive: true })
    if (wrapJavaScript && /\.js$/i.test(ref)) {
      // A declared JavaScript header is wrapped in script tags in this derived
      // archive copy only, so its definitions execute instead of printing as
      // page text. An already-wrapped file stays byte-identical.
      const content = await readFile(sourceDependency, 'utf8')
      await writeFile(outputDependency, content.trimStart().startsWith('<')
        ? content
        : `<script>\n${content}${content.endsWith('\n') ? '' : '\n'}</script>\n`)
      return
    }
    await copyFile(sourceDependency, outputDependency)
  }
  while (pending.length) {
    const current = pending.shift()
    const text = await readFile(current.output, 'utf8')
    const { images, includes, filters, headers, rFiles, rDirectories } = handoutDocumentReferences(text)
    for (const ref of [...new Set([...images, ...includes])]) {
      // A leading slash names the Quarto project root: the source checkout
      // here, and the handout directory in the archive.
      const rootRelative = ref.startsWith('/')
      const sourceDependency = rootRelative ? resolve(checkout, `.${ref}`) : resolve(dirname(current.source), ref)
      const outputDependency = rootRelative ? resolve(handoutRoot, `.${ref}`) : resolve(dirname(current.output), ref)
      if (!within(checkout, sourceDependency) || !within(handoutRoot, outputDependency)) {
        throw new Error(`handout dependency escapes the assignment source: ${ref}`)
      }
      const key = `${sourceDependency}\0${outputDependency}`
      if (copied.has(key)) continue
      copied.add(key)
      await mkdir(dirname(outputDependency), { recursive: true })
      await copyFile(sourceDependency, outputDependency)
      if (includes.includes(ref) && /\.qmd$/i.test(outputDependency)) {
        pending.push({ source: sourceDependency, output: outputDependency })
      }
    }
    // Header files resolve against the project root, which the archive's
    // handout directory stands in for. Filters resolve beside the document;
    // one the generator already staged beside the handout needs no carry.
    for (const ref of [...new Set(headers)]) {
      await carryFile(resolve(checkout, ref), resolve(handoutRoot, ref), ref, { wrapJavaScript: true })
    }
    for (const ref of [...new Set(filters)]) {
      await carryFile(resolve(dirname(current.source), ref), resolve(dirname(current.output), ref), ref, { allowStaged: true })
    }
    for (const ref of [...new Set(rFiles)]) {
      await carryFile(resolve(dirname(current.source), ref), resolve(dirname(current.output), ref), ref)
    }
    for (const selection of rDirectories) {
      const sourceDir = resolve(dirname(current.source), selection.dir)
      const outputDir = resolve(dirname(current.output), selection.dir)
      if (!within(checkout, sourceDir) || !within(handoutRoot, outputDir)) {
        throw new Error(`handout dependency escapes the assignment source: ${selection.dir}`)
      }
      // An absent directory selects nothing here; the chunk's own guard
      // reports the empty selection when the handout renders.
      if (!existsSync(sourceDir)) continue
      const carries = name => (selection.allFiles || !name.startsWith('.')) && (!selection.pattern || selection.pattern.test(name))
      const walk = async (from, to) => {
        for (const entry of await readdir(from, { withFileTypes: true })) {
          if (entry.isDirectory()) {
            if (selection.recursive && (selection.allFiles || !entry.name.startsWith('.'))) {
              await walk(join(from, entry.name), join(to, entry.name))
            }
            continue
          }
          if (!carries(entry.name)) continue
          await carryFile(join(from, entry.name), join(to, entry.name), `${selection.dir}/${entry.name}`)
        }
      }
      await walk(sourceDir, outputDir)
    }
  }
}

// Resources are declared from the project root. Like the flattened master,
// resources under its directory move beside the handout; other project paths
// keep their root-relative location. Copy only explicitly named files.
async function copyHandoutResources({ source, checkout, handoutRoot, lifecycle, buildTree }) {
  const config = findQuartoProjectConfigSync(checkout, { fallback: true })
  const resources = config?.parsed?.project?.resources
  if (resources == null) return
  const entries = typeof resources === 'string' ? [resources] : resources
  if (!Array.isArray(entries)) throw new Error('handout project.resources must name literal files')
  // materializeLinks may replace a Git link with a regular copy. Resolve the
  // frozen tree, including directory links, before classifying that copy.
  const frozen = await lifecycle.readRevision(buildTree)
  if (!frozen) throw new Error(`handout resources cannot read frozen build tree ${buildTree}`)
  const links = frozen.files.filter(entry => entry.mode === '120000').map(entry => entry.path)
  const linkSet = new Set(links)
  const blobs = links.length ? await lifecycle.readRevisionFiles(buildTree, links) : new Map()
  const provenance = file => {
    let current = posix.normalize(file.split(sep).join('/'))
    const paths = []
    for (;;) {
      if (paths.includes(current)) throw new Error(`handout resource link cycle: ${paths.join(' -> ')} -> ${current}`)
      paths.push(current)
      const parts = current.split('/')
      const index = parts.findIndex((_, i) => linkSet.has(parts.slice(0, i + 1).join('/')))
      if (index < 0) return { file: current, paths }
      const link = parts.slice(0, index + 1).join('/')
      current = posix.join(resolveRevisionLinkTarget(link, blobs.get(link)), ...parts.slice(index + 1))
    }
  }
  const masterProvenance = provenance(relative(checkout, source)).file
  const projectRoot = await realpath(checkout)
  const master = await realpath(source)
  const masterDir = dirname(source)
  for (const ref of new Set(entries)) {
    if (typeof ref !== 'string' || !ref || ref.startsWith('/') || ref.includes('\\')
      || ref.includes('\0') || /^[a-z][a-z0-9+.-]*:/i.test(ref) || /[*?\[\]{}!]/.test(ref)) {
      throw new Error(`handout resource must name a literal project file: ${ref}`)
    }
    const from = resolve(checkout, ref)
    if (!within(checkout, from)) throw new Error(`handout resource escapes the assignment source: ${ref}`)
    if (!existsSync(from)) throw new Error(`handout resource is absent from the assignment source: ${ref}`)
    const actual = await realpath(from)
    if (!within(projectRoot, actual)) throw new Error(`handout resource escapes the assignment source: ${ref}`)
    if (!(await stat(actual)).isFile()) throw new Error(`handout resource must name a literal project file: ${ref}`)
    const origin = provenance(relative(checkout, from))
    if (actual === master || origin.file === masterProvenance
      || origin.paths.some(file => /(?:^|[/. _-])solutions?(?:[/. _-]|$)/i.test(file))) {
      throw new Error(`handout resource names an authored master or solution: ${ref}`)
    }
    const bytes = await readFile(actual)
    if ([ref, ...origin.paths].some(file => /\.(?:qmd|md|rmd|html?)$/i.test(file))
      && /(?:^\s*:::+[^\n]*\b(?:callout-solution|solution)\b|\bclass\s*=\s*["'][^"']*\b(?:callout-solution|solution)\b)/mi.test(bytes.toString('utf8'))) {
      throw new Error(`handout resource contains solution blocks: ${ref}`)
    }
    const to = resolve(handoutRoot, relative(within(masterDir, from) ? masterDir : checkout, from))
    if (!within(handoutRoot, to)) throw new Error(`handout resource escapes the handout directory: ${ref}`)
    if (existsSync(to)) {
      if (!(await stat(to)).isFile() || !(await readFile(to)).equals(bytes)) {
        throw new Error(`handout resource collides with a generated handout file: ${ref}`)
      }
      continue
    }
    await mkdir(dirname(to), { recursive: true })
    await writeFile(to, bytes)
  }
}

// Bind the portable routing the generated handout declares to the
// assignment this archive is generated for. The baseline the document
// names stays byte-identical to the handout it mirrors.
function bindRoutingKeys(text, { server, assignmentId }) {
  const front = text.match(FRONT_MATTER_BLOCK)?.[0]
  if (!front) return text
  const bound = front
    .replace(/^tlda-classroom-server[ \t]*:.*$/m, `tlda-classroom-server: "${server}"`)
    .replace(/^tlda-classroom-assignment[ \t]*:.*$/m, `tlda-classroom-assignment: "${assignmentId}"`)
  return bound === front ? text : bound + text.slice(front.length)
}

async function bindHandoutRouting({ output, handoutRoot, server, assignmentId }) {
  const text = await readFile(output, 'utf8')
  const bound = bindRoutingKeys(text, { server, assignmentId })
  if (bound === text) return
  await writeFile(output, bound)
  const declared = text.match(FRONT_MATTER_BLOCK)?.[1]
    ?.match(/^[ \t]*tlda-answer-baseline[ \t]*:[ \t]*(['"]?)([^'"\n]+)\1[ \t]*$/m)?.[2]?.trim()
  if (!declared) return
  const baseline = resolve(dirname(output), declared)
  if (!within(handoutRoot, baseline)) {
    throw new Error(`handout baseline escapes the handout directory: ${declared}`)
  }
  if (existsSync(baseline) && (await readFile(baseline, 'utf8')) !== bound) {
    await writeFile(baseline, bound)
  }
}

// The generated handout is its own Quarto project, rendered by the student
// outside the source project's configuration. Carry the frozen source
// project's declared `execute.echo` default into its local config, so the
// chunks render with the code visibility they were authored against.
// Document and cell settings still override a project default. An existing
// local config keeps its own file and settings: it is edited in place only
// when it declares no echo of its own (an echo declared in any form the
// cell-code schema accepts, not only a boolean), and an unparseable config
// is reported by the shared discovery rather than silently replaced. No
// declaration in the source carries nothing — no policy is invented here.
async function carryDeclaredEchoDefault({ checkout, handoutRoot }) {
  const sourceConfig = findQuartoProjectConfigSync(checkout, { fallback: true })
  const declared = sourceConfig?.parsed?.execute?.echo
  if (typeof declared !== 'boolean') return
  const existingName = [...QUARTO_NAMES, ...BOOK_NAMES].find(name => existsSync(join(handoutRoot, name)))
  if (!existingName) {
    await writeFile(join(handoutRoot, '_quarto.yml'), YAML.stringify({ execute: { echo: declared } }))
    return
  }
  const configPath = join(handoutRoot, existingName)
  let config
  try {
    config = YAML.parse(await readFile(configPath, 'utf8')) || {}
  } catch (error) {
    throw new Error(`${configPath}: unparseable YAML: ${error.message}`, { cause: error })
  }
  const execute = config.execute && typeof config.execute === 'object' && !Array.isArray(config.execute)
    ? config.execute
    : {}
  if (Object.hasOwn(execute, 'echo')) return
  config.execute = { ...execute, echo: declared }
  await writeFile(configPath, YAML.stringify(config))
}

export async function deriveClassroomHandout(
  { sourceDocKey, sourceVersion, handoutFilter, templateSourceFile, assignmentId = null },
  { loadLifecycle = sourceLifecycleStore, assemble = materializeBuildInstance } = {},
) {
  if (!sourceDocKey || !sourceVersion || !handoutFilter) throw new Error('assignment source, frozen revision, and handout filter are required')
  if (!templateSourceFile) throw new Error(`${sourceDocKey}: frozen revision ${sourceVersion} names no frozen master file`)
  // The master path is frozen with the template. Current project metadata must
  // not select a different file, and the generated comparison QMD is not input
  // to the generator: generating it again duplicates its portable metadata.
  const file = templateSourceFile
  let instance = null
  let staging = null
  try {
    const { lifecycle, buildTree } = await frozenClassroomSource(sourceDocKey, sourceVersion, loadLifecycle)
    instance = await assemble({ name: sourceDocKey, sourceRevision: sourceVersion, buildTree, lifecycle, materializeLinks: true })
    const checkout = instance.source
    staging = await mkdtemp(join(tmpdir(), 'tlda-classroom-handout-'))
    const generator = resolve(checkout, handoutFilter)
    if (!within(checkout, generator)) throw new Error('handout filter escapes the assignment source')
    const source = resolve(checkout, file)
    if (!within(checkout, source)) throw new Error('assignment source path escapes its project')
    const handoutRoot = join(staging, basename(file, extname(file)))
    const output = join(handoutRoot, basename(file))
    await mkdir(handoutRoot, { recursive: true })
    await execFileAsync('python3', [generator, source, output], { cwd: checkout, timeout: 30000, maxBuffer: 10 * 1024 * 1024 })
    await copyHandoutReferences({ source, output, checkout, handoutRoot })
    await carryDeclaredEchoDefault({ checkout, handoutRoot })
    await copyHandoutResources({ source, checkout, handoutRoot, lifecycle, buildTree })
    if (assignmentId) {
      await bindHandoutRouting({
        output, handoutRoot,
        server: getServerUrl().replace(/\/+$/, ''),
        assignmentId: String(assignmentId),
      })
    }
    return Buffer.from(zipSync(await filesUnder(handoutRoot)))
  } finally {
    await Promise.all([
      instance ? rm(instance.root, { recursive: true, force: true }) : null,
      staging ? rm(staging, { recursive: true, force: true }) : null,
    ])
  }
}
