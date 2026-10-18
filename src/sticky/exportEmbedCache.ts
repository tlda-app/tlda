/**
 * One export's reuse of the embedded copy of an html-snapshot.
 *
 * A marked PDF is cut into page-height tiles and the editor renders every
 * shape once per tile, so a tall submitted page was embedded again for each of
 * its tiles from identical input, which is where almost all of the export time
 * went. Inside `withEmbedCache` the first tile embeds the snapshot and later
 * tiles take their own clone of that result.
 *
 * The cache belongs to one editor for the length of one `withEmbedCache` call
 * and is dropped when it ends, so a second export always embeds afresh and
 * nothing outside an export (on-screen rendering, other editors) sees it. Every
 * caller receives its own clone, never the stored node, so no tile can change
 * another tile's copy.
 */

type Entries<N> = Map<string, Map<string, Promise<N>>>

const caches = new WeakMap<object, Entries<unknown>>()

/** Run `run` with this editor's embedded snapshots cached. A nested call joins the outer one. */
export async function withEmbedCache<T>(owner: object, run: () => Promise<T>): Promise<T> {
  if (caches.has(owner)) return run()
  caches.set(owner, new Map())
  try {
    return await run()
  } finally {
    caches.delete(owner)
  }
}

/**
 * The embedded copy for `html` under `options`, computed once per cache scope.
 * Outside a scope it just computes, as it always did.
 */
export async function cachedEmbed<N>(
  owner: object,
  html: string,
  options: string,
  compute: () => Promise<N>,
  clone: (node: N) => N,
): Promise<N> {
  const cache = caches.get(owner) as Entries<N> | undefined
  if (!cache) return compute()
  let byOptions = cache.get(html)
  if (!byOptions) cache.set(html, byOptions = new Map())
  let pending = byOptions.get(options)
  if (!pending) {
    pending = compute()
    byOptions.set(options, pending)
    // A failed embed is not remembered: the next tile asks again.
    pending.catch(() => { if (byOptions!.get(options) === pending) byOptions!.delete(options) })
  }
  return clone(await pending)
}
