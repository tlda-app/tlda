import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { zipSync } from 'fflate'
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
