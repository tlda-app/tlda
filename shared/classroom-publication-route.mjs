/** Existing assignment book paths within the one static publication. */
export function classroomPublicationLocation(bookPageFile) {
  const page = bookPageFile.replace(/^_book\//, '')
  return page.startsWith('book/') ? page : `book/${page}`
}
