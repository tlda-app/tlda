// Phase 1 of a project rename, part two (S4): the rows and records outside the
// project directory that name the project. None of these stores has a foreign
// key on the project, so each is rewritten explicitly, one SQL transaction per
// database. Each rewrite touches only rows that still carry the old name, so a
// re-run after a stop finds nothing left and changes nothing.
//
// History stays as it was written: label_history, events and their metadata,
// transcripts. They are records of what happened under the old name, which the
// resolver (S1) still answers for.

const PROJECT_LABEL_PREFIX = 'project:'

// project-files.sqlite: the source files the project tracks.
export function renameProjectFilesRows(db, from, to) {
  return db.transaction(() => db.prepare('UPDATE project_files SET project = ? WHERE project = ?').run(to, from).changes)()
}

// .build-queue.sqlite: submissions, with a book item's work branch.
export function renameBuildSubmissions(db, from, to) {
  return db.transaction(() => db.prepare(`UPDATE build_submissions SET project = ?,
      branch = CASE WHEN branch = ? THEN ? ELSE branch END WHERE project = ?`)
    .run(to, `tlda/${from}`, `tlda/${to}`, from).changes)()
}

// doc-history.db: the versions and presence of the project's documents.
export function renameDocHistory(db, from, to) {
  return db.transaction(() => ['doc_versions', 'doc_presence']
    .reduce((changes, table) => changes + db.prepare(`UPDATE ${table} SET project = ? WHERE project = ?`).run(to, from).changes, 0))()
}

// classroom.db: assignments that name the project as one of their documents.
export function renameClassroomDocKeys(db, from, to) {
  const columns = ['solutions_doc_key', 'template_doc_key', 'source_doc_key', 'handout_doc_key']
    .filter(column => db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name = ?').get('assignments', column))
  return db.transaction(() => columns
    .reduce((changes, column) => changes + db.prepare(`UPDATE assignments SET ${column} = ? WHERE ${column} = ?`).run(to, from).changes, 0))()
}

// The project-keyed values a person keeps in fleet_prefs, by preference key.
// A value that is not the expected JSON shape is left as it is.
const PREF_KEYS = {
  // `${project}\0${document}` → position
  'reading-positions': (key, from, to) => key.startsWith(`${from}\0`) ? `${to}${key.slice(from.length)}` : key,
  // `${project}|${user}|${device}` → guides
  'layout-permanent-guides': (key, from, to) => key.startsWith(`${from}|`) ? `${to}${key.slice(from.length)}` : key,
  // project → depth choice
  'deck-display-depths': (key, from, to) => key === from ? to : key,
}

export function renamePrefValue(prefKey, value, from, to) {
  const rename = PREF_KEYS[prefKey]
  if (!rename) return value
  let parsed
  try { parsed = JSON.parse(value) } catch { return value }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return value
  const entries = Object.entries(parsed)
  const renamed = entries.map(([key, entry]) => [rename(key, from, to), entry])
  if (renamed.every(([key], index) => key === entries[index][0])) return value
  // A key the new name already holds keeps its own value.
  const next = Object.fromEntries(renamed.filter(([key], index) => key === entries[index][0] || !Object.hasOwn(parsed, key)))
  return JSON.stringify(next)
}

// fleet.db: current project labels, `doc:` subscriptions, shared documents and
// project-keyed preferences. label_history is history and is not touched.
export function renameFleetReferences(db, from, to) {
  return db.transaction(() => {
    let changes = 0
    for (const row of db.prepare('SELECT id, labels FROM agents WHERE labels LIKE ?').all(`%"${PROJECT_LABEL_PREFIX}${from}"%`)) {
      let labels
      try { labels = JSON.parse(row.labels) } catch { continue }
      if (!Array.isArray(labels)) continue
      const next = labels.map(label => label === `${PROJECT_LABEL_PREFIX}${from}` ? `${PROJECT_LABEL_PREFIX}${to}` : label)
      changes += db.prepare('UPDATE agents SET labels = ? WHERE id = ?').run(JSON.stringify(next), row.id).changes
    }
    changes += db.prepare('UPDATE subscriptions SET query = ? WHERE query = ?').run(`doc:${to}`, `doc:${from}`).changes
    changes += db.prepare('UPDATE OR IGNORE shared_docs SET doc = ? WHERE doc = ?').run(to, from).changes
    for (const row of db.prepare(`SELECT user_id, key, value FROM fleet_prefs WHERE key IN (${Object.keys(PREF_KEYS).map(() => '?').join(',')})`).all(...Object.keys(PREF_KEYS))) {
      const value = renamePrefValue(row.key, row.value, from, to)
      if (value !== row.value) changes += db.prepare('UPDATE fleet_prefs SET value = ? WHERE user_id = ? AND key = ?').run(value, row.user_id, row.key).changes
    }
    return changes
  })()
}

// Other projects' records that point at this one: a projection's
// `sourceOwner`, a book's completed item `completedBook.branch`, a picker
// child's `pickerParent`. `projects` is every project.json, read under the
// caller's locks; returns the ones to write back.
export function renameProjectCrossReferences(projects, from, to) {
  return projects.flatMap(project => {
    let next = project
    if (project.sourceOwner === from) next = { ...next, sourceOwner: to }
    if (project.pickerParent === from) next = { ...next, pickerParent: to }
    if (project.completedBook?.branch === `tlda/${from}`) next = { ...next, completedBook: { ...project.completedBook, branch: `tlda/${to}` } }
    return next === project ? [] : [next]
  })
}

// server-source-bindings.json: a binding's `project` and `pickerParent`.
export function renameServerBindings(value, from, to) {
  const bindings = value?.bindings || {}
  let changed = false
  const next = Object.fromEntries(Object.entries(bindings).map(([id, binding]) => {
    if (binding?.project !== from && binding?.pickerParent !== from) return [id, binding]
    changed = true
    return [id, { ...binding, ...(binding.project === from ? { project: to } : {}), ...(binding.pickerParent === from ? { pickerParent: to } : {}) }]
  }))
  return changed ? { ...value, bindings: next } : value
}
