// Search reads a tag from the project's saved room snapshot, and only a note
// anchored to a source file and line (readProjectNotes in
// server/lib/project-files-store.worker.mjs). The server writes the snapshot 2
// seconds after the room's last change (scheduleSave in
// server/lib/sync-rooms.mjs), and a newly linked project can wait on the
// 60-second projectsWithSource cache. A search run before then finds the
// message that created the tag and not the tag.
export function tagSearchNote(collapsed, line) {
  if (collapsed !== true) return ''
  if (!Number.isFinite(Number(line)) || !Number(line)) {
    return '\n  search will not find this tag: it is placed by page and has no source line to anchor it'
  }
  return '\n  search finds this tag once the room snapshot saves (usually seconds; up to about a minute for a newly linked project), if it was saved with a source file and line on a linked project; tags on HTML pages without a source file, or on unlinked projects, are not indexed'
}
