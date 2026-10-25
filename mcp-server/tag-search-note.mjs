// A tag is read by search from the project's saved room snapshot, which the
// server writes 2 seconds after the room's last change (scheduleSave in
// server/lib/sync-rooms.mjs). A search run before that finds the tag's creating
// message and not the tag.
export function tagSearchNote(collapsed) {
  return collapsed === true
    ? '\n  search finds this tag once the room snapshot saves, about 2 seconds after the last change to the project'
    : ''
}
