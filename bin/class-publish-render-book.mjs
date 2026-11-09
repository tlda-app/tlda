// Internal step of class-publish: render a book page in a disposable copy of
// its checkout. A book member that lives in its own project is absent from
// that copy, and Quarto refuses a book whose chapter file is missing, so each
// absent member gets the app's render-only stand-in (its title, first heading
// and release mark, read from its live source) for the length of the render.
// Usage: node class-publish-render-book.mjs <render-copy> <plan.json> <root> -- <command...>
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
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
await withBookRenderMetadata(dir, [root], inputs, () => new Promise((resolve, reject) => {
  const child = spawn(command[0], command.slice(1), { cwd: dir, stdio: 'inherit' })
  child.on('error', reject)
  child.on('exit', code => code === 0 ? resolve() : reject(new Error(`${command.join(' ')} exited ${code}`)))
}))
