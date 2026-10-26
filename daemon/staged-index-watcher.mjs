import fs from 'node:fs'
import path from 'node:path'

const watchParent = (directory, onChange) => fs.watch(directory, { persistent: true }, onChange)

// Git replaces the index by rename. Watching its parent survives replacement,
// including when a linked worktree keeps the index outside the source tree.
export function createStagedIndexWatcher({ indexPath, hasStagedChanges, onStaged, quietMs = 250, watch = watchParent }) {
  let closed = false
  let checking = false
  let pending = false
  let timer = null
  const watcher = watch(path.dirname(indexPath), (_event, filename) => {
    if (closed || (filename != null && String(filename) !== path.basename(indexPath))) return
    pending = true
    if (!checking) arm()
  })

  function arm() {
    if (timer) clearTimeout(timer)
    timer = setTimeout(check, quietMs)
    timer.unref?.()
  }

  async function check() {
    timer = null
    if (closed) return
    checking = true
    pending = false
    try {
      // A daemon settle resets the real index too. Only an actual staged
      // difference may feed another edit cluster; a read failure stays an error.
      if (await hasStagedChanges() && !closed) onStaged()
    } catch (error) {
      if (!closed) watcher.emit('error', error)
    } finally {
      checking = false
      if (pending && !closed) arm()
    }
  }

  const close = watcher.close.bind(watcher)
  watcher.close = () => {
    closed = true
    pending = false
    if (timer) clearTimeout(timer)
    timer = null
    return close()
  }
  return watcher
}
