import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { exactTmuxWindowTarget } from '../shared/tmux-target.mjs'

const execFileP = promisify(execFile)
const quote = value => `'${String(value).replaceAll("'", "'\\''")}'`

// Each conditional has its own command queue: a vanished pane aborts only
// that capture. Its missing end marker means no reading, never an empty pane.
// One tmux client serves the whole scan instead of one process per agent.
export async function captureTmuxPanes(sessions, { tmuxArgs = [], lines = 80, escapes = false, run = execFileP } = {}) {
  const names = [...new Set(sessions)]
  const panes = new Map()
  if (!names.length) return panes
  const nonce = `tlda-pane-${randomUUID()}`
  const args = [...tmuxArgs]
  names.forEach((session, index) => {
    if (index) args.push(';')
    const begin = `${nonce}:${index}:begin`
    const end = `${nonce}:${index}:end`
    const capture = ['capture-pane', '-p', ...(escapes ? ['-e'] : []), '-S', `-${lines}`, '-t', exactTmuxWindowTarget(session)]
    args.push('if-shell', '-F', '1',
      `display-message -p ${quote(begin)}; ${capture.map(quote).join(' ')}; display-message -p ${quote(end)}`)
  })
  let stdout
  try {
    ;({ stdout } = await run('tmux', args, { timeout: 5000, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }))
  } catch (error) {
    // tmux reports a failed target through the exit status while completing
    // the other conditional queues. Partial/truncated captures lack an end.
    if (typeof error.stdout !== 'string') throw error
    stdout = error.stdout
  }
  names.forEach((session, index) => {
    const begin = `${nonce}:${index}:begin\n`
    const end = `${nonce}:${index}:end\n`
    const start = stdout.indexOf(begin)
    if (start < 0) return
    const stop = stdout.indexOf(end, start + begin.length)
    const next = stdout.indexOf(`${nonce}:`, start + begin.length)
    if (stop < 0 || next !== stop) return
    panes.set(session, stdout.slice(start + begin.length, stop))
  })
  return panes
}
