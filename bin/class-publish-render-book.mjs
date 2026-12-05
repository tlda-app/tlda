// Internal step of class-publish: render a book page in a disposable copy of
// its checkout. A book member that lives in its own project is absent from
// that copy, and Quarto refuses a book whose chapter file is missing, so each
// absent member gets the app's render-only stand-in (its title, first heading
// and release mark, read from its live source) for the length of the render.
// Usage: node class-publish-render-book.mjs <render-copy> <plan.json> <root> -- <command...>
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { bookRenderMetadata, withBookRenderMetadata } from '../server/lib/book-render-metadata.mjs'
import { bookRootsFrom, findQuartoProjectConfigSync, isAnyProjectConfig } from '../shared/quarto-project-config.mjs'

const [dir, planFile, root, separator, ...command] = process.argv.slice(2)
if (!dir || !planFile || !root || separator !== '--' || !command.length) {
  throw new Error('usage: class-publish-render-book.mjs <render-copy> <plan.json> <root> -- <command...>')
}
const { sourcePaths } = JSON.parse(readFileSync(planFile, 'utf8'))
const config = findQuartoProjectConfigSync(dir, { eligible: isAnyProjectConfig, fallback: true })
const inputs = []
for (const path of bookRootsFrom(config?.parsed)) {
  if (path === root || existsSync(join(dir, path))) continue
  const source = sourcePaths?.[path]
  if (!source || !existsSync(source)) {
    throw new Error(`Book member ${path} is absent from ${dir} and has no live source in the publication plan (${source || 'none recorded'})`)
  }
  inputs.push({ path, ...bookRenderMetadata(readFileSync(source, 'utf8'), source) })
}
if (inputs.length) console.log(`book stand-ins for absent members: ${inputs.map(input => input.path).join(', ')}`)
// The render's own output still streams as it runs; the end of each stream is
// also kept, because a failure must carry what the render said, not only its
// exit code (a pre-render check reports on stdout, Quarto on stderr).
const TAIL_CHARS = 4000
function tail() {
  let text = ''
  return { add(chunk) { text = (text + chunk).slice(-TAIL_CHARS) }, get text() { return text.trimEnd() } }
}
// A stopped publish must not leave its stand-ins behind: renders run in place
// in the course checkout, and the next render refuses a stand-in it finds
// there. The render is its own process group (Quarto is a shell script over
// Deno over R), so a stop signal goes to the whole render; when it has ended,
// the stand-ins are removed as after any render, and the stop is reported.
const STOP_SIGNALS = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 }
let render = null
let stoppedBy = null
for (const name of Object.keys(STOP_SIGNALS)) {
  process.on(name, () => {
    stoppedBy ??= name
    if (render && render.exitCode === null && render.signalCode === null) {
      try { process.kill(-render.pid, name) } catch { render.kill(name) }
    }
  })
}
// knitr writes `<item>.rmarkdown` beside the item while it runs and removes it
// when the render finishes, so a stopped render leaves it behind. It is the
// stopped run's to remove only when that run made it: absent when the run
// began, and not a file the checkout tracks.
const intermediate = join(dir, root.replace(/\.qmd$/i, '.rmarkdown'))
const intermediateExisted = existsSync(intermediate)
function tracked(path) {
  const result = spawnSync('git', ['-C', dir, 'ls-files', '--error-unmatch', '--', path], { stdio: 'ignore' })
  return result.status === 0
}
function removeStoppedIntermediate() {
  if (intermediate === join(dir, root) || intermediateExisted || !existsSync(intermediate)) return false
  if (tracked(intermediate)) return false
  rmSync(intermediate)
  return true
}
const started = new Date()
try {
  await withBookRenderMetadata(dir, [root], inputs, () => new Promise((resolve, reject) => {
    const out = tail(), err = tail()
    const child = spawn(command[0], command.slice(1), { cwd: dir, stdio: ['inherit', 'pipe', 'pipe'], detached: true })
    render = child
    if (stoppedBy) process.kill(-child.pid, stoppedBy)
    child.stdout.on('data', chunk => { process.stdout.write(chunk); out.add(chunk.toString()) })
    child.stderr.on('data', chunk => { process.stderr.write(chunk); err.add(chunk.toString()) })
    child.on('error', reject)
    child.on('close', (code, signal) => {
      if (code === 0) return resolve()
      const ended = new Date()
      const section = (name, text) => `--- last ${name} ---\n${text || '(none)'}`
      reject(new Error(`${command.join(' ')} ${signal ? `was killed by ${signal}` : `exited ${code}`} in ${dir} `
        + `(started ${started.toISOString()}, ended ${ended.toISOString()}; book stand-ins: ${inputs.length})\n`
        + `${section('stderr', err.text)}\n${section('stdout', out.text)}`))
    })
  }))
} catch (error) {
  console.error(`class-publish-render-book: ${error?.message || error}`)
  if (stoppedBy) {
    const removedIntermediate = removeStoppedIntermediate()
    console.error(`class-publish-render-book: stopped by ${stoppedBy}; ${inputs.length} book stand-in(s) removed from ${dir}`
      + (removedIntermediate ? `; removed the stopped run's ${intermediate}` : ''))
    process.exit(128 + STOP_SIGNALS[stoppedBy])
  }
  process.exit(1)
}
