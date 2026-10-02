import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { zipSync } from 'fflate'
import { readProject } from './project-store.mjs'
import { checkoutSource } from './shadow-repo.mjs'
import { parseQmdReferences } from './classroom-submission.mjs'

const execFileAsync = promisify(execFile)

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
  { sourceDocKey, sourceVersion, handoutFilter, templateFile = null },
  { loadProject = readProject, checkoutRevision = checkoutSource } = {},
) {
  if (!sourceDocKey || !sourceVersion || !handoutFilter) throw new Error('assignment source, frozen revision, and handout filter are required')
  const project = await loadProject(sourceDocKey)
  if (!project?.mainFile) throw new Error('assignment source document not found')
  // The named frozen QMD, not whatever mainFile currently renders: a handout
  // project's mainFile is its rendered HTML. The mainFile fallback serves only
  // records frozen before templateFile existed, where it names the master.
  if (!templateFile && /\.html?$/i.test(project.mainFile)) {
    throw new Error('assignment template names no QMD file; freeze the template with its file')
  }
  const file = templateFile || project.mainFile
  // Both temp trees are created inside the guarded region: a staging failure
  // after a successful checkout must still release the checkout.
  let checkout = null
  let staging = null
  try {
    checkout = await checkoutRevision(sourceDocKey, sourceVersion)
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
      checkout ? rm(checkout, { recursive: true, force: true }) : null,
      staging ? rm(staging, { recursive: true, force: true }) : null,
    ])
  }
}
