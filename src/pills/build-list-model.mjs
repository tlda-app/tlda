// The build pill's list: this project's documents first, then the other
// projects that built recently. Skip, 2026-11-10 (chat#10328302, relayed):
// "just have the thing pop up a list when you click it like 'This Project'
// like project list frankly same style as agents panel". Each row names its
// document, so a homework failure reads differently from a deck failure.

const OTHER_PROJECT_WINDOW_MS = 24 * 60 * 60 * 1000

function rootPath(root) {
  return typeof root === 'string' ? root : root?.path || null
}

export function documentLabel(filePath) {
  const leaf = String(filePath || '').split('/').pop() || ''
  return leaf.replace(/\.(qmd|md|markdown|tex|html)$/i, '') || leaf
}

function time(value) {
  const at = typeof value === 'number' ? value : Date.parse(value || '')
  return Number.isFinite(at) ? at : null
}

// A build failed when its last build is newer than its last successful one.
function projectState(project) {
  const last = time(project?.lastBuild)
  const success = time(project?.lastBuildSuccess)
  if (last == null) return { state: 'unknown', at: null }
  return { state: success != null && success >= last ? 'built' : 'failed', at: last }
}

// Which declared root an error belongs to: its own path, or the root whose
// file name it carries. Anything else is the main document's.
function rootForError(error, roots, mainFile) {
  const file = String(error?.file || '').replace(/^\.\//, '')
  if (file) {
    const exact = roots.find(root => root === file || file.endsWith(`/${root}`))
    if (exact) return exact
    const leaf = file.split('/').pop()
    const byLeaf = roots.find(root => root.split('/').pop() === leaf)
    if (byLeaf) return byLeaf
  }
  return mainFile && roots.includes(mainFile) ? mainFile : roots[0] || null
}

/**
 * @typedef {{ file?: string, line?: number | null, message: string }} ListedError
 * @typedef {{ name: string, title?: string, mainFile?: string, archived?: boolean | null,
 *   documentRoots?: Array<string | { path: string }>, lastBuild?: string | null,
 *   lastBuildSuccess?: string | null }} ListedProject
 * @param {{ projectName: string, projects?: ListedProject[], errors?: ListedError[],
 *   building?: boolean, now?: number }} input
 */
export function buildListModel({ projectName, projects = [], errors = [], building = false, now = Date.now() }) {
  const project = projects.find(item => item?.name === projectName) || { name: projectName }
  const declared = (project.documentRoots || []).map(rootPath).filter(Boolean)
  const roots = declared.length ? declared : [project.mainFile].filter(Boolean)
  const errorsByRoot = new Map(roots.map(root => [root, []]))
  for (const error of errors) {
    const root = rootForError(error, roots, project.mainFile)
    if (root) errorsByRoot.get(root).push(error)
  }
  const { at } = projectState(project)
  const documents = roots.map(root => {
    const rootErrors = errorsByRoot.get(root) || []
    return {
      key: root,
      label: documentLabel(root),
      path: root,
      state: building ? 'building' : rootErrors.length ? 'failed' : at == null ? 'unknown' : 'built',
      errors: rootErrors,
      at,
    }
  })
  const others = projects
    .filter(item => item?.name && item.name !== projectName && !item.archived)
    .map(item => ({ item, ...projectState(item) }))
    .filter(({ at: built }) => built != null && now - built <= OTHER_PROJECT_WINDOW_MS)
    .sort((a, b) => b.at - a.at)
    .map(({ item, state, at: built }) => ({
      key: item.name,
      label: item.title || item.name,
      name: item.name,
      documents: (item.documentRoots || []).map(rootPath).filter(Boolean).map(documentLabel),
      state,
      at: built,
    }))
  return {
    thisProject: { name: projectName, label: project.title || projectName, documents },
    others,
  }
}

// The pill's line when no build signal is live: this project's own last
// build, as the server records it. A fresh load of a project that had not
// built in the last few minutes showed no pill at all, so there was nothing
// to click (trust review of 3aa7db645). A project that never built has none.
/** @param {ReturnType<typeof buildListModel>} model @param {number} [now] */
export function projectLastLabel(model, now = Date.now()) {
  const documents = model?.thisProject?.documents || []
  const at = documents.find(row => row.at != null)?.at
  if (at == null) return null
  const failed = documents.filter(row => row.state === 'failed').map(row => row.label)
  return failed.length
    ? `Last: failed · ${failed.join(', ')} · ${agoLabel(at, now)}`
    : `Last: built · ${model.thisProject.label} · ${agoLabel(at, now)}`
}

/** @param {number | null} at @param {number} [now] */
export function agoLabel(at, now = Date.now()) {
  if (at == null) return ''
  const seconds = Math.max(0, Math.round((now - at) / 1000))
  if (seconds < 60) return 'now'
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.round(minutes / 60)
  return hours < 24 ? `${hours}h` : `${Math.round(hours / 24)}d`
}
