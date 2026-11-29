/**
 * Request the frames the reader can see first, and the rest once those have
 * loaded or their bounded wait has expired.
 *
 * Every reloaded deck frame loads into the same renderer, so starting the
 * hidden arrangement's deck beside the visible one delayed the slide the reader
 * was looking at. With nothing on screen, everything goes at once. A reload that
 * stops being current while it waits leaves the rest to the newer reload, which
 * requests every frame itself.
 */
export async function reloadVisibleFirst<T, W>(
  due: readonly T[],
  { onScreen, put, settled, stillWanted }: {
    onScreen: (entry: T) => boolean
    put: (entry: T) => W
    settled: (watch: W) => Promise<unknown>
    stillWanted: () => boolean
  },
): Promise<void> {
  const visible = due.filter(onScreen)
  if (visible.length === 0) {
    for (const entry of due) put(entry)
    return
  }
  const watches = visible.map(put)
  const later = due.filter(entry => !visible.includes(entry))
  if (later.length === 0) return
  await Promise.allSettled(watches.map(settled))
  if (!stillWanted()) return
  for (const entry of later) put(entry)
}
