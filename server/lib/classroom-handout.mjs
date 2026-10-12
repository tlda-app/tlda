import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { zipSync, unzipSync } from 'fflate'
import { createHash } from 'node:crypto'
import { getServerUrl } from '../../shared/config.mjs'
import { promotionExportHeaders, validatePromotionSourceOrigin } from './promotion-source.mjs'
import { sourceLifecycleStore } from './project-store.mjs'
import { materializeBuildInstance } from './build-instance.mjs'
import { parseBuildTreeTrailer } from '../../shared/build-tree-trailers.mjs'
import { parseQmdReferences } from './classroom-submission.mjs'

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
  while (pending.length) {
    const current = pending.shift()
    const text = await readFile(current.output, 'utf8')
    const { images, includes } = parseQmdReferences(text)
    for (const ref of [...new Set([...images, ...includes])]) {
      const sourceDependency = resolve(dirname(current.source), ref)
      const outputDependency = resolve(dirname(current.output), ref)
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
  }
}

export async function deriveClassroomHandout(
  { sourceDocKey, sourceVersion, handoutFilter, templateSourceFile },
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
    return Buffer.from(zipSync(await filesUnder(handoutRoot)))
  } finally {
    await Promise.all([
      instance ? rm(instance.root, { recursive: true, force: true }) : null,
      staging ? rm(staging, { recursive: true, force: true }) : null,
    ])
  }
}
