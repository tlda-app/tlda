/** Find the final body close without allocating a lowercased copy of the page. */
export function lastBodyCloseIndex(html) {
  let at = -1
  for (const match of html.matchAll(/<\/body>/gi)) at = match.index
  return at
}
