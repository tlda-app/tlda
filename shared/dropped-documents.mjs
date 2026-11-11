// Why a tracked document is left out of a revision, said accurately.
//
// A document is dropped for one of two reasons. Most are simply not reached by
// any document root. But a file under a book-owned path (`_quarto.yml`, `bin/`,
// `shared/`, `_extensions/`) enters an item revision only from the item's base
// commit; one the item authored or edited after that base is dropped even when a root
// includes it (daemon/git-project-sync.mjs, `isBookLevelPath`). Calling that
// second kind "unreached" sends the author looking for a missing include.

export const BOOK_OWNED_PATHS = '`_quarto.yml`, `bin/`, `shared/`, `_extensions/`'

export function isBookOwnedPath(file) {
  return file === '_quarto.yml' || file.startsWith('bin/') || file.startsWith('shared/') || file.startsWith('_extensions/')
}

export function partitionDropped(dropped) {
  const bookOwned = []
  const unreached = []
  for (const file of dropped || []) (isBookOwnedPath(file) ? bookOwned : unreached).push(file)
  return { bookOwned, unreached }
}

export const BOOK_OWNED_REASON = `book-owned path (${BOOK_OWNED_PATHS}) absent from, or differing from, the item's base commit`
export const BOOK_OWNED_REMEDY = 'Land it in the book base, then relink.'

// One sentence for chat-style reporting (the daemon's `daemon-warning`).
export function describeDropped(dropped) {
  const { bookOwned, unreached } = partitionDropped(dropped)
  const parts = []
  if (unreached.length) {
    const them = unreached.length === 1 ? 'it' : 'them'
    parts.push(`not in the revision — tracked in the checkout, but no document root reaches ${them}: ${unreached.join(', ')}. Reference ${them} from a document root, or add ${them} to the project's document roots.`)
  }
  if (bookOwned.length) {
    parts.push(`not in the revision — ${BOOK_OWNED_REASON}: ${bookOwned.join(', ')}. ${BOOK_OWNED_REMEDY}`)
  }
  return parts.join(' ')
}

// Which dropped files are worth telling anyone. A file no document root
// reaches is outside the project by design, so it is logged and not reported:
// after a deploy on 2026-11-11 every project's startup settle reported its
// scratch notes and neighbouring decks, about 20 notices with nothing wrong.
// A book-owned file is different: an author's edit to it was left out.
export function reportableDropped(dropped) {
  return partitionDropped(dropped).bookOwned
}
