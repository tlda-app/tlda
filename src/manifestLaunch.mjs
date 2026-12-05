/**
 * What the app shows at `/` once it has the project manifest: the one project
 * to resume or open, otherwise the index. A server with no projects is not an
 * error: a fresh self-hosted install has none. It shows the index, empty,
 * once the retries a starting server may need are spent.
 *
 * @param {string[]} docs the manifest's project names
 * @param {string | null} last the project a reader launch would resume
 * @param {boolean} finalAttempt whether this is the last manifest read
 * @returns {{ open: string } | { index: true } | { retry: true }}
 */
export function manifestLaunch(docs, last, finalAttempt) {
  if (docs.length > 0) {
    const name = last && docs.includes(last) ? last : docs.length === 1 ? docs[0] : null
    return name ? { open: name } : { index: true }
  }
  return finalAttempt ? { index: true } : { retry: true }
}
