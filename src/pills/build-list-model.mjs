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

// A project's state is its latest revision's recorded build outcome, the
// `buildStatus` /api/projects serves. Not a comparison of `lastBuild` with
// `lastBuildSuccess`: `lastBuild` is set when a build STARTS, so a running
// build would read as failed. `partial` left some documents unbuilt, which is
// a failure to report.
function projectState(project) {
  const status = project?.buildStatus
  const state = status === 'error' || status === 'partial' ? 'failed'
    : status === 'building' ? 'building'
      : status === 'success' || status === 'not_required' ? 'built'
        : 'unknown'
  return { state, at: time(project?.lastBuild) }
}

// Which declared root an error belongs to: its own path, or the root whose
// file name it carries. Anything else is the paper the build made, else the
// first declared root's.
function rootForError(error, roots, paper) {
  const file = String(error?.file || '').replace(/^\.\//, '')
  if (file) {
    const exact = roots.find(root => root === file || file.endsWith(`/${root}`))
    if (exact) return exact
    const leaf = file.split('/').pop()
    const byLeaf = roots.find(root => root.split('/').pop() === leaf)
    if (byLeaf) return byLeaf
  }
  return paper && roots.includes(paper) ? paper : roots[0] || null
}

/**
 * @typedef {{ file?: string, line?: number | null, message: string }} ListedError
 * @typedef {{ name: string, title?: string, targets?: Array<{ mainFile?: string }>, archived?: boolean | null,
 *   documentRoots?: Array<string | { path: string }>, lastBuild?: string | null,
 *   buildStatus?: string | null }} ListedProject
 * @param {{ projectName: string, projects?: ListedProject[], errors?: ListedError[],
 *   building?: boolean, now?: number }} input
 */
export function buildListModel({ projectName, projects = [], errors = [], building = false, now = Date.now() }) {
  const project = projects.find(item => item?.name === projectName) || { name: projectName }
  const declared = (project.documentRoots || []).map(rootPath).filter(Boolean)
  const roots = declared
  const errorsByRoot = new Map(roots.map(root => [root, []]))
  for (const error of errors) {
    const root = rootForError(error, roots, project.targets?.[0]?.mainFile)
    if (root) errorsByRoot.get(root).push(error)
  }
  const { state, at } = projectState(project)
  // A document is built only when the project's last build succeeded. In a
  // failed build, a document with no error of its own is not known to have
  // built: the errors may not have arrived, or may not name a file.
  const documents = roots.map(root => {
    const rootErrors = errorsByRoot.get(root) || []
    return {
      key: root,
      label: documentLabel(root),
      path: root,
      state: building || state === 'building' ? 'building' : rootErrors.length ? 'failed' : state === 'built' ? 'built' : 'unknown',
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
    thisProject: { name: projectName, label: project.title || projectName, state, at, documents },
    others,
  }
}

// The pill's line when no build signal is live and this project's latest
// build failed, by the outcome the server records: Skip asked to be alerted to his own
// project's failed builds (chat#10328178). A project whose last build
// succeeded, or that never built, shows no pill.
/** @param {ReturnType<typeof buildListModel>} model @param {number} [now] */
export function projectFailureLabel(model, now = Date.now()) {
  const project = model?.thisProject
  if (project?.state !== 'failed') return null
  const failed = project.documents.filter(row => row.state === 'failed').map(row => row.label)
  return `Last: failed · ${failed.length ? failed.join(', ') : project.label} · ${agoLabel(project.at, now)}`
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
