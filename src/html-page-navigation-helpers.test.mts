/**
 * Reload-token-insensitive document comparison for slide-shape reconcile.
 *
 * The served shape URL carries the last reload's token; the loader's page
 * src is canonical. The token is the reloader's nonce, never a document
 * address, so a token-only difference must compare same: rewriting it would
 * navigate the frame to a URL the reloader immediately supersedes.
 */
import {
  withoutReloadToken,
  sameDocumentIgnoringReloadToken,
  htmlPageReloadUrl,
} from './html-page-navigation-helpers'

function equal(actual: unknown, expected: unknown, label: string) {
  if (actual !== expected) throw new Error(`${label}: expected ${String(expected)}, got ${String(actual)}`)
}

const CANONICAL: string = '/docs/deck/decks/deck.html?_tldaDeck=1&view=scroll'
const SERVED: string = '/docs/deck/decks/deck.html?_tldaDeck=1&view=scroll&_tldaReload=1791487438493'

// 1. Token stripped wherever it sits; every other param survives.
equal(
  withoutReloadToken(SERVED),
  CANONICAL,
  'strips a trailing reload token',
)
equal(
  withoutReloadToken('/docs/d/f.html?_tldaReload=1&_tldaDeck=1&view=scroll'),
  '/docs/d/f.html?_tldaDeck=1&view=scroll',
  'strips a leading reload token',
)
equal(
  withoutReloadToken('/docs/d/f.html?_tldaDeck=1&_tldaReload=7&view=scroll#s2'),
  '/docs/d/f.html?_tldaDeck=1&view=scroll#s2',
  'strips a middle reload token and keeps the hash',
)
equal(
  withoutReloadToken('/docs/d/f.html?_tldaDeck=1&_tldaH=3&_tldaV=0&_tldaReload=9'),
  '/docs/d/f.html?_tldaDeck=1&_tldaH=3&_tldaV=0',
  'keeps slide coordinates and shape params',
)
equal(withoutReloadToken(CANONICAL), CANONICAL, 'canonical URL passes through')
equal(withoutReloadToken('/docs/d/f.html'), '/docs/d/f.html', 'queryless URL passes through')
equal(withoutReloadToken(''), '', 'empty URL passes through')

// 2. Document identity ignores the token and nothing else.
equal(
  sameDocumentIgnoringReloadToken(SERVED, CANONICAL),
  true,
  'tokened served URL names the canonical document',
)
equal(
  sameDocumentIgnoringReloadToken(
    htmlPageReloadUrl(CANONICAL, 111),
    htmlPageReloadUrl(CANONICAL, 222),
  ),
  true,
  'two reloads of the same document are the same document',
)
equal(
  sameDocumentIgnoringReloadToken(SERVED, '/docs/deck/decks/other.html?_tldaDeck=1&view=scroll'),
  false,
  'a renamed file still rewrites',
)
equal(
  sameDocumentIgnoringReloadToken(SERVED, '/docs/deck/decks/deck.html?_tldaDeck=1&view=print'),
  false,
  'a changed view still rewrites',
)

// 3. THE DISTINCTION the reconcile rests on. A raw comparison reports the
// tokened served URL different from the canonical src — that is what made
// the old predicate rewrite. The document comparison reports same, so the
// rewrite is skipped and reloadHtmlPages issues the only navigation.
equal(SERVED !== CANONICAL, true, 'raw comparison reports different: what the old predicate saw')
equal(
  sameDocumentIgnoringReloadToken(SERVED, CANONICAL),
  true,
  'token-insensitive comparison reports same: the rewrite is skipped',
)

// 4. The fragment-restore arming rule. A reload of the document on screen
// must arm the restore even when the frame carries no reload token on either
// side of the change: a reader whose stored URL has none still reloads the
// same document, and its fragment step must come back.
import { isSameDocumentReload } from './html-page-navigation-helpers'
const DOC_A = '/docs/deck/decks/deck.html?_tldaDeck=1&view=scroll'
const prevNoToken = { token: null as string | null, document: DOC_A }
const prevToken = { token: '111', document: DOC_A }
equal(isSameDocumentReload(undefined, '222', `${DOC_A}&_tldaReload=222`), false, 'a first load restores nothing')
equal(isSameDocumentReload(prevToken, '222', `${DOC_A}&_tldaReload=222`), true, 'a token that moved on the same document is a reload')
equal(isSameDocumentReload(prevToken, '111', `${DOC_A}&_tldaReload=111`), false, 'an unchanged token is not a reload')
equal(isSameDocumentReload(prevNoToken, '222', `${DOC_A}&_tldaReload=222`), true, 'a first token after none is a reload of the same document')
equal(isSameDocumentReload(prevToken, null, DOC_A), true, 'a reload that drops the token is still a reload of the same document')
equal(isSameDocumentReload(prevNoToken, null, DOC_A), false, 'no token on either side and no change is not a reload')
equal(isSameDocumentReload(prevToken, '222', '/docs/deck/decks/other.html?_tldaDeck=1&view=scroll&_tldaReload=222'), false, 'a different document is a navigation, not a reload')
console.log('isSameDocumentReload: 7/7 ok')
