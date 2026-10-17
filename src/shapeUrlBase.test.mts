/**
 * One room, every copy: a shape url carries its author's base, so a copy on
 * a project-pages subpath must re-root same-origin urls from other bases to
 * its own — render-locally, never synced back. Cross-origin asset urls and
 * urls already under the local base pass through untouched.
 */
function equal(actual: unknown, expected: unknown, label: string) {
  if (actual !== expected) throw new Error(`${label}: expected ${String(expected)}, got ${String(actual)}`)
}

const { resolveShapeUrlForCurrentPage, resolveShapeUrlForServeBase } = await import('./shapeUrlBase')

const BASE = '/pages-topology-test/'
const ORIGIN = 'https://qtm285.github.io'

// The walk's 404: foreign-base copy path re-roots to the local base.
equal(
  resolveShapeUrlForServeBase('/app/book/part1-one-sample.html', BASE, ORIGIN),
  '/pages-topology-test/app/book/part1-one-sample.html',
  'foreign base re-roots',
)
equal(
  resolveShapeUrlForServeBase('/app/book/x.html?_tldaH=2&_tldaV=0#frag', BASE, ORIGIN),
  '/pages-topology-test/app/book/x.html?_tldaH=2&_tldaV=0#frag',
  'query and hash survive the re-root',
)
equal(
  resolveShapeUrlForServeBase(`${ORIGIN}/app/book/x.html`, BASE, ORIGIN),
  `${ORIGIN}/pages-topology-test/app/book/x.html`,
  'same-origin absolute keeps its absolute shape',
)

// Everything already right passes through.
equal(
  resolveShapeUrlForServeBase('/pages-topology-test/app/book/x.html?a=1', BASE, ORIGIN),
  '/pages-topology-test/app/book/x.html?a=1',
  'local base passes through',
)
equal(
  resolveShapeUrlForServeBase('app/book/x.html', BASE, ORIGIN),
  'app/book/x.html',
  'base-relative passes through',
)
equal(
  resolveShapeUrlForServeBase('https://assets.example.net/docs/paper/x.html', BASE, ORIGIN),
  'https://assets.example.net/docs/paper/x.html',
  'cross-origin passes through',
)
equal(
  resolveShapeUrlForServeBase('//assets.example.net/docs/paper/x.html', BASE, ORIGIN),
  '//assets.example.net/docs/paper/x.html',
  'protocol-relative cross-origin passes through',
)
equal(
  resolveShapeUrlForServeBase('/app/book/x.html', '/', ORIGIN),
  '/app/book/x.html',
  'root-served copy passes through',
)
equal(
  resolveShapeUrlForServeBase('/app/book/x.html', null, ORIGIN),
  '/app/book/x.html',
  'missing base is identity',
)
equal(resolveShapeUrlForServeBase('', BASE, ORIGIN), '', 'empty is identity')
equal(
  resolveShapeUrlForServeBase('http://[::1', BASE, ORIGIN),
  'http://[::1',
  'unparseable passes through',
)

console.log('shapeUrlBase: 11/11 ok')

const CURRENT_ORIGIN = 'https://preview.example.test:8792'
const CURRENT_PAGE = `${CURRENT_ORIGIN}/docs/history-project/chapters/current.html`
const STALE_PAGE = 'http://127.0.0.1:5190/docs/history-project/chapters/current.html'
equal(
  resolveShapeUrlForServeBase(STALE_PAGE, null, CURRENT_ORIGIN),
  STALE_PAGE,
  'unchanged store-mode resolver reproduces the stale-loopback failure',
)
equal(resolveShapeUrlForCurrentPage(STALE_PAGE, CURRENT_PAGE, CURRENT_ORIGIN), CURRENT_PAGE, 'owned current page uses loader origin')
equal(
  resolveShapeUrlForCurrentPage(`${STALE_PAGE}?_tldaReload=123&_tldaH=2&_tldaV=1&_tldaDeck=1&view=scroll&course=example#step`, CURRENT_PAGE, CURRENT_ORIGIN),
  `${CURRENT_PAGE}?_tldaReload=123&_tldaH=2&_tldaV=1&_tldaDeck=1&view=scroll&course=example#step`,
  'reload, deck navigation, course and fragment survive',
)
equal(
  resolveShapeUrlForCurrentPage(`${STALE_PAGE}?token=old&token=other&classroomToken=old-person&name=old-name&_tldaReload=123#step`, CURRENT_PAGE, CURRENT_ORIGIN),
  `${CURRENT_PAGE}?_tldaReload=123#step`,
  'old credentials and fleet identity do not cross origins',
)
equal(resolveShapeUrlForCurrentPage(STALE_PAGE, undefined, CURRENT_ORIGIN), STALE_PAGE, 'unmatched or missing page context is unchanged')
equal(resolveShapeUrlForCurrentPage('', CURRENT_PAGE, CURRENT_ORIGIN), '', 'missing stored URL is unchanged')
equal(resolveShapeUrlForCurrentPage(CURRENT_PAGE + '?token=current#step', CURRENT_PAGE, CURRENT_ORIGIN), CURRENT_PAGE + '?token=current#step', 'already-current URL is unchanged')
equal(resolveShapeUrlForCurrentPage('/docs/history-project/chapters/current.html#step', CURRENT_PAGE, CURRENT_ORIGIN), '/docs/history-project/chapters/current.html#step', 'current relative URL is unchanged')
for (const unrelated of [
  'https://assets.example.test/figures/current.html',
  'http://127.0.0.1:5190/docs/other-project/chapters/current.html',
  'http://127.0.0.1:5190/docs/history-project/history/shadow-old/quarto/chapters/current.html',
  'http://[::1',
  'data:text/html,current',
  'http://person:secret@127.0.0.1:5190/docs/history-project/chapters/current.html',
]) equal(resolveShapeUrlForCurrentPage(unrelated, CURRENT_PAGE, CURRENT_ORIGIN), unrelated, 'unrelated, historical or invalid URL is unchanged')
equal(resolveShapeUrlForCurrentPage(STALE_PAGE, 'https://person:secret@preview.example.test:8792/docs/history-project/chapters/current.html', CURRENT_ORIGIN), STALE_PAGE, 'loader URL with embedded credentials is refused')
console.log('current-page URL: 15/15 controls passed')
