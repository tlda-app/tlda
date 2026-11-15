// A foreground caller must remain the OS parent until waitpid has reaped its
// child. Detaching another supervisor would only transfer the zombie to PID 1.
export function retainPreviewChild(child, { graceMs = 5000 } = {}) {
  child.ref()
  let finished = false
  let timer
  const signal = () => {
    if (finished) return
    child.kill('SIGTERM')
    timer ??= setTimeout(() => { if (!finished) child.kill('SIGKILL') }, graceMs)
  }
  const exited = new Promise(resolve => {
    const done = result => {
      finished = true
      clearTimeout(timer)
      process.removeListener('SIGTERM', signal)
      process.removeListener('SIGINT', signal)
      resolve(result)
    }
    child.once('exit', (code, signal) => done({ code, signal }))
    child.once('error', error => done({ error }))
  })
  process.on('SIGTERM', signal)
  process.on('SIGINT', signal)
  return { exited, async stop() { signal(); await exited } }
}
