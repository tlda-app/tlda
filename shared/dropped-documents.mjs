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

function pathSample(files) {
  const sample = files.slice(0, 5).join(', ')
  return files.length > 5 ? `${sample}, … (${files.length - 5} more)` : sample
}

// One sentence for chat-style reporting (the daemon's `daemon-warning`).
export function describeDropped(dropped) {
  const { bookOwned, unreached } = partitionDropped(dropped)
  const parts = []
  if (unreached.length) {
    const them = unreached.length === 1 ? 'it' : 'them'
    parts.push(`not in the revision — ${unreached.length} tracked file${unreached.length === 1 ? '' : 's'} in the checkout, but no document root reaches ${them}: ${pathSample(unreached)}. If intended as document content, reference ${them} from a document root or add ${them} to the project's document roots. Local guidance need not be included.`)
  }
  if (bookOwned.length) {
    parts.push(`not in the revision — ${bookOwned.length} file${bookOwned.length === 1 ? '' : 's'} on a ${BOOK_OWNED_REASON}: ${pathSample(bookOwned)}. ${BOOK_OWNED_REMEDY}`)
  }
  return parts.join(' ')
}
