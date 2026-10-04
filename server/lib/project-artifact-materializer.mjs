// Resolve exact project-branch document paths. Imported attachments and checkout
// files both use the same live document surface; neither creates a frozen part.
import { existsSync, realpathSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { homedir } from 'node:os'

import { readProject, listProjects, projectPartsRoot, projectDocumentRoots } from './project-store.mjs'

export async function resolveLiveProjectDocument({ project = null, sourcePath = null, projectPath = null, title = null, provenance = null } = {}) {
  const resolved = await resolveArtifactProject({ project })
  if (!resolved) {
    return {
      kind: 'project-document',
      title: title || null,
      state: 'failed',
      status: 'no project resolved',
      project: project || null,
      projectArtifactId: null,
      sourcePath: sourcePath || null,
      provenance,
      error: `no project resolved for ${project || '(none)'}`,
      ready: false,
    }
  }
  const livePath = await liveProjectDocumentPath(resolved.name, projectPath)
  if (livePath) {
    return liveDocumentPayload({ project: resolved.name, projectPath: livePath, title, provenance })
  }
  return {
    kind: 'project-document',
    title: title || null,
    state: 'failed',
    status: 'not a live document',
    project: resolved.name,
    projectArtifactId: null,
    sourcePath: sourcePath || null,
    provenance,
    error: `not a live document of ${resolved.name}: ${sourcePath || '(no path)'}`,
    ready: false,
  }
}

export async function resolveArtifactProject({ project = null, cwd = null, projectsProvider = listProjects } = {}) {
  const projects = (await projectsProvider()).map(p => ({
    ...p,
    partsRoot: p.partsRoot || projectPartsRoot(p.name),
    sourceRoot: p.sourceDir || null,
  })).filter(p => p.name)

  if (project) {
    const match = projects.find(p => p.name === project) || (await readProject(project) ? { name: project, partsRoot: projectPartsRoot(project) } : null)
    return match ? { name: match.name, root: match.partsRoot } : null
  }

  const root = resolveProjectCwd(cwd)
  if (!root) return null
  const rootReal = safeRealpath(root)
  let best = null
  for (const candidate of projects) {
    for (const base of [candidate.partsRoot, candidate.sourceRoot].filter(Boolean)) {
      const baseReal = safeRealpath(base)
      if (
        isSameOrInside(root, base) ||
        (rootReal && isSameOrInside(rootReal, base)) ||
        (baseReal && isSameOrInside(root, baseReal)) ||
        (rootReal && baseReal && isSameOrInside(rootReal, baseReal))
      ) {
        const score = String(base).length
        if (!best || score > best.score) best = { name: candidate.name, root: candidate.partsRoot, score }
      }
    }
  }
  return best ? { name: best.name, root: best.root } : null
}

export function resolveProjectCwd(cwd) {
  if (!cwd) return null
  const abs = resolve(expandHome(cwd))
  const parts = abs.split(sep)
  const worktreeIdx = parts.lastIndexOf('.worktrees')
  if (worktreeIdx > 0) return parts.slice(0, worktreeIdx).join(sep) || sep
  const claudeIdx = parts.lastIndexOf('.claude')
  if (claudeIdx > 0 && parts[claudeIdx + 1] === 'worktrees') {
    return parts.slice(0, claudeIdx).join(sep) || sep
  }
  return gitTopLevel(abs) || abs
}

// The caller establishes the exact branch-relative path, either through the
// checkout daemon or the attachment's stored upload identity. Suffix matching
// cannot establish which document was clicked.
async function liveProjectDocumentPath(projectName, projectPath) {
  const normalized = String(projectPath || '').replace(/\\/g, '/')
  if (!normalized || normalized.startsWith('/') || normalized.split('/').includes('..')) return null
  const roots = await projectDocumentRoots(projectName)
  return roots.some(root => root.format === 'markdown' && root.path === normalized) ? normalized : null
}

/**
 * The response for a click that resolved to the live document.
 *
 * `projectPath` is the whole contract: the route maps it through
 * `markdownColumnFileForSource` into `outputFile`. The shape that comes out is
 * the one the Projects tab already builds for a live document -- same
 * `/docs/<p>/<f>` url, same `materializedDoc`/`materializedFile` meta -- and
 * `props.source` resolves to the real source file rather than to a part
 * under `parts/`.
 */
function liveDocumentPayload({ project, projectPath, title, provenance }) {
  return {
    kind: 'project-document',
    live: true,
    title: title || null,
    state: 'available',
    status: 'ready',
    project,
    projectArtifactId: null,
    projectPath,
    localPath: null,
    localPathVerified: false,
    contentType: 'text/markdown',
    provenance,
    error: null,
    render: { kind: 'markdown', project, projectPath },
    ready: true,
    recipientRef: null,
  }
}

function safeRealpath(path) {
  try {
    if (!path) return null
    return realpathSync(path)
  } catch {
    return null
  }
}

function isSameOrInside(child, parent) {
  if (!child || !parent) return false
  const a = resolve(child)
  const b = resolve(parent)
  return a === b || a.startsWith(`${b}${sep}`)
}

function expandHome(path) {
  if (!path) return path
  return path.startsWith('~/') ? join(homedir(), path.slice(2)) : path
}

// Filesystem checks, not subprocesses -- identical reasoning and measurements to
// task-doc-materializer: a `git rev-parse` to answer "is this a repo / where is
// its root" cost ~47ms of blocked event loop per call. `.git` is a directory in
// a clone and a FILE in a linked worktree, so existsSync is the correct test.
function gitTopLevel(cwd) {
  let dir = resolve(cwd)
  for (;;) {
    if (existsSync(join(dir, '.git'))) return dir
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}
