// The reverse index of source Parts: which destination projects hold a live
// window onto a source `{project, path}`. In memory only, rebuilt from every
// project's parts manifest at start and kept current on Part create and
// delete. When a source project's head advances, it answers which open
// windows that changed path feeds, so they can be told to reload.
//
// The manifests are the record; this is only their inverse.

const key = (project, path) => `${project}\0${path}`

export function createSourcePartsIndex() {
  // key(source project, path) -> Map(partKey(destination, partId) -> { destination, partId, outputFile })
  const windows = new Map()
  // key(source project, path) -> last blob seen at that source's head
  const blobs = new Map()

  function add(destination, part) {
    const storage = part?.storage
    if (storage?.type !== 'source' || !storage.project || !storage.path) return
    const k = key(storage.project, storage.path)
    if (!windows.has(k)) windows.set(k, new Map())
    windows.get(k).set(`${destination}\0${part.id}`, { destination, partId: part.id, outputFile: sourcePartOutputFile(part.id) })
  }

  function remove(destination, partId) {
    for (const [k, entries] of windows) {
      entries.delete(`${destination}\0${partId}`)
      if (!entries.size) { windows.delete(k); blobs.delete(k) }
    }
  }

  /** Replace one destination's entries from its manifest's parts. */
  function load(destination, parts) {
    for (const entries of windows.values()) {
      for (const [entryKey, entry] of entries) if (entry.destination === destination) entries.delete(entryKey)
    }
    for (const [k, entries] of windows) if (!entries.size) { windows.delete(k); blobs.delete(k) }
    for (const part of parts || []) add(destination, part)
  }

  /** The indexed paths of one source project. */
  function pathsOf(project) {
    const prefix = `${project}\0`
    return [...windows.keys()].filter(k => k.startsWith(prefix)).map(k => k.slice(prefix.length))
  }

  /**
   * The windows whose source path changed at a new head, given that head's
   * blob for each indexed path (null when the path is gone). A path whose
   * blob was never seen counts as changed: a reload of a window that is
   * already current costs one render, a missed one leaves a stale page.
   */
  function changed(project, headBlobs) {
    const out = []
    for (const path of pathsOf(project)) {
      const k = key(project, path)
      const blob = headBlobs.get(path) ?? null
      if (blobs.has(k) && blobs.get(k) === blob) continue
      blobs.set(k, blob)
      out.push(...windows.get(k).values())
    }
    return out
  }

  return { add, remove, load, pathsOf, changed, size: () => windows.size }
}

/** The page a source Part is served at, in its destination project. */
export function sourcePartOutputFile(partId) {
  return `sources/${partId}.html`
}

/** This server's index: routes keep it current, the head notifier reads it. */
export const sourcePartsIndex = createSourcePartsIndex()
