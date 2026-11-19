import { realpath } from 'node:fs/promises'
import { join, relative, isAbsolute } from 'node:path'
import { configuredArtifactStoreRoot, readArtifact } from './build-artifacts.mjs'

// Exact retained bytes only: neither the mutable selection nor a rerender is
// an answer to a request naming one build. Missing/reclaimed bytes stay missing.
export async function retainedBuildFile({ project, root, branch, buildId, file, storeRoot = configuredArtifactStoreRoot() }) {
  if (!project || !root || !branch || !/^[A-Za-z0-9_-]+$/.test(buildId || '') ||
      !file || file.includes('\\') || file.split('/').some(part => part === '..') || isAbsolute(file)) {
    throw new Error('Invalid retained build file identity')
  }
  const held = readArtifact(project, root, branch, { buildId, storeRoot })
  if (!held || held.provenance.project !== project || held.provenance.root !== root ||
      held.provenance.branch !== branch || held.provenance.buildId !== buildId) {
    throw new Error('Requested retained build does not match its recorded provenance')
  }
  const output = await realpath(held.output)
  const path = await realpath(join(output, file))
  const rel = relative(output, path)
  if (rel.startsWith('..') || isAbsolute(rel)) throw new Error('Retained file escapes its build output')
  return { path, provenance: held.provenance }
}
