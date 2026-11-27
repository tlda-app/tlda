import { chmodSync, copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parse as parseYaml } from 'yaml'

// The input is the existing materialized build source, never a checkout or a
// link-selected filesystem root. Do not carry private metadata or seeded
// compiler/output state into the reader's independent render.
const OMIT = new Set(['.git', '.hg', '.svn', '.github', '.gitmodules', '.gitconfig', '.git-credentials', '.gitignore', '.gitattributes',
  '.ssh', '.aws', '.config', '.codex', '.claude', '.agents', '.mcp.json', '.npmrc', '.netrc',
  '.Renviron', '.Rhistory', '.RData', '.quarto', '.worktrees', 'node_modules',
  '_projects', '_book', '_reader', '_site', '_freeze', 'output', 'build-cache', '.biber-par-cache'])

// A link whose target does not exist is skipped with one warning naming it
// (`warn`); a deck that needs it fails in its own render. Every other refusal
// stands: a link out of the tree, into excluded input, or round a cycle.
export function copyReaderInputs(sourceDir, destination, { warn = () => {} } = {}) {
  const base = realpathSync(sourceDir)
  const outputDirs = new Set()
  const relativePath = path => relative(base, path)
  const inside = path => {
    const rel = relativePath(path)
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new Error(`reader input link escapes build source: ${path}`)
    }
    return rel
  }
  const omitted = rel => rel.split(sep).some(part => OMIT.has(part) || /^\.env(?:\.|$)/.test(part)
      || part.endsWith('_cache') || part.endsWith('_files'))
    || [...outputDirs].some(dir => rel === dir || rel.startsWith(`${dir}${sep}`))

  // Check both the literal hop and the final real path. An apparently local
  // link may cross a parent-directory link; no target bytes are copied until
  // both checks pass. Link chains and directory recursion have separate cycle
  // checks so a legitimate alias used twice is not mistaken for a cycle.
  const checked = (path, links = []) => {
    const rel = inside(path)
    if (omitted(rel)) throw new Error(`reader input link targets excluded input: ${rel}`)
    if (links.includes(path)) throw new Error(`reader input link cycle: ${[...links, path].join(' -> ')}`)
    let stat
    try { stat = lstatSync(path) }
    catch (error) {
      if (error.code === 'ELOOP') throw new Error(`reader input link cycle: ${rel}`, { cause: error })
      if (error.code === 'ENOENT' && links.length) {
        throw Object.assign(new Error(`reader input link target does not exist: ${relativePath(links[0])} -> ${rel}`, { cause: error }), { dangling: true })
      }
      throw new Error(`reader input cannot be resolved: ${rel}: ${error.message}`, { cause: error })
    }
    if (stat.isSymbolicLink()) {
      return checked(resolve(dirname(path), readlinkSync(path)), [...links, path])
    }
    const real = realpathSync(path)
    const realRel = inside(real)
    if (omitted(realRel)) throw new Error(`reader input link targets excluded input: ${realRel}`)
    return { real, stat }
  }

  // Profiles can choose a nonstandard render directory. Read only contained
  // project configs, and omit their output directories too (never '.' itself).
  for (const name of readdirSync(base)) {
    if (!/^_quarto(?:[-_][^.]+)?\.ya?ml$/.test(name)) continue
    const { real, stat } = checked(join(base, name))
    if (!stat.isFile()) throw new Error(`reader input config is not a file: ${name}`)
    const value = parseYaml(readFileSync(real, 'utf8'))?.project?.['output-dir']
    if (typeof value === 'string' && value && value !== '.') {
      const rel = inside(resolve(base, value))
      if (rel) {
        outputDirs.add(rel)
        // The configured spelling may itself be an alias. Exclude its
        // contained target too, including other aliases into that target.
        let canonical
        try { canonical = realpathSync(join(base, rel)) }
        catch (error) {
          if (error.code === 'ENOENT') continue // first build: no output yet
          if (error.code === 'ELOOP') throw new Error(`reader output directory link cycle: ${rel}`, { cause: error })
          throw error
        }
        const target = inside(canonical)
        if (!target) throw new Error(`reader output directory resolves to the build source itself: ${rel}`)
        outputDirs.add(target)
      }
    }
  }

  const copy = (from, into, ancestors = []) => {
    let resolved
    try { resolved = checked(from) }
    catch (error) {
      if (!error.dangling) throw error
      warn(`${error.message}; not copied for the reader render`)
      return
    }
    const { real, stat } = resolved
    if (stat.isDirectory()) {
      if (ancestors.includes(real)) throw new Error(`reader input directory cycle: ${relativePath(from)}`)
      mkdirSync(into, { recursive: true })
      for (const name of readdirSync(real)) {
        const child = join(real, name)
        if (!omitted(relativePath(child))) copy(child, join(into, name), [...ancestors, real])
      }
    } else if (stat.isFile()) {
      mkdirSync(dirname(into), { recursive: true })
      copyFileSync(real, into)
      chmodSync(into, stat.mode & 0o777)
    } else {
      throw new Error(`reader input is not a regular file or directory: ${relativePath(from)}`)
    }
  }
  copy(base, destination)
}
