/**
 * Paths the SPA catch-all must refuse rather than answer with index.html.
 *
 * The shell is the right answer for a client-side route and the wrong answer
 * for anything a caller will parse. Answering a parseable request with HTML
 * at 200 does not merely fail — it hides the failure, because the status says
 * success and the error surfaces later as a parser exception somewhere else.
 *
 * Measured on the preview store, 2026-10-25: the instructor gradebook's
 * `GET /page-info.json` returned 200 `text/html`, so the marking surface
 * displayed `Unexpected token '<', "<!doctype "... is not valid JSON` in the
 * slot where "No unique published solution is recorded for this assignment."
 * belongs. The same shape as the content-hashed asset case already guarded
 * in the route: a gone thing must be gone.
 *
 * @param {string} path a request path, already without query
 * @returns {string | null} why it is refused, or null to serve the shell
 */
export function spaFallbackRefusal(path) {
  const clean = String(path || '').split('?')[0]
  if (clean.startsWith('/api/') || clean.startsWith('/docs/')) return 'api-or-docs'
  // A tab opened before a deploy still requests its own content-hashed
  // chunks; answering those with the shell makes the browser parse HTML as a
  // module and throw uncaught.
  if (clean.startsWith('/assets/')) return 'built-asset'
  // Only the extension is matched, so ordinary app routes still get the shell.
  if (clean.toLowerCase().endsWith('.json')) return 'json-document'
  return null
}
