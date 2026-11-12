import { readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { execFileSync } from 'node:child_process'

function within(root, path) {
  const rel = relative(root, path)
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

function nfsMounts() {
  if (process.platform !== 'darwin') return []
  return execFileSync('/sbin/mount', [], { encoding: 'utf8' }).split('\n').flatMap(line => {
    const match = line.match(/^.+:(\/.*) on (.+) \(nfs[,)]/)
    return match ? [{ remoteRoot: match[1], mountpoint: match[2] }] : []
  })
}

// Git records the owning machine's paths. Resolve those through an existing
// mount, just as book path resolves the source binding; never make a new copy.
export function localMountedPath(path, { allowMissing = false } = {}) {
  const candidates = [path, ...nfsMounts().filter(mount => within(mount.remoteRoot, path))
    .map(mount => join(mount.mountpoint, relative(mount.remoteRoot, path)))]
  const found = new Set()
  for (const candidate of candidates) {
    try { found.add(realpathSync(candidate)) }
    catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error }
  }
  if (!found.size && allowMissing) return path
  if (found.size !== 1) throw new Error(`Expected one existing path for ${path}; found ${[...found].join(', ') || 'none'}`)
  return [...found][0]
}

// A mounted worktree's .git file still names its owner's absolute gitdir.
// Map it for this invocation without rewriting either machine's metadata.
export function bookGit(root, args) {
  let gitDir = join(root, '.git')
  if (statSync(gitDir).isFile()) {
    const reference = readFileSync(gitDir, 'utf8').match(/^gitdir: (.+)\r?\n?$/)?.[1]
    if (!reference) throw new Error(`Invalid Git worktree pointer: ${gitDir}`)
    gitDir = localMountedPath(resolve(root, reference.trim()))
  }
  return execFileSync('git', ['-C', root, `--git-dir=${gitDir}`, `--work-tree=${root}`, ...args], { encoding: 'utf8' })
}

// Read the existing binding authority, including the same file through an
// already-mounted NFS export. The mount table supplies both sides of the path
// mapping; there are no machine names, guessed home rewrites, or new bindings.
export function bookSourceBindings(configDir, suffix) {
  const sources = [{ configDir, remoteRoot: null, mountpoint: null }]
  for (const { remoteRoot, mountpoint } of nfsMounts()) {
    if (within(remoteRoot, configDir)) {
      sources.push({ configDir: join(mountpoint, relative(remoteRoot, configDir)), remoteRoot, mountpoint })
    }
  }
  const rows = []
  for (const source of sources) {
    const file = join(source.configDir, `source-bindings${suffix}.json`)
    let bindings
    try { bindings = JSON.parse(readFileSync(file, 'utf8')) }
    catch (error) {
      if (error.code === 'ENOENT') continue
      throw new Error(`Cannot read source bindings ${file}: ${error.message}`)
    }
    for (const [name, binding] of Object.entries(bindings)) {
      const sourceDir = typeof binding === 'string' ? binding : binding?.sourceDir
      if (!sourceDir || !isAbsolute(sourceDir)) continue
      if (source.remoteRoot && !within(source.remoteRoot, sourceDir)) continue
      rows.push({
        name,
        sourceDir: source.remoteRoot
          ? join(source.mountpoint, relative(source.remoteRoot, sourceDir)) : sourceDir,
        documentRoots: binding?.documentRoots || [],
      })
    }
  }
  return rows
}

export function resolveBookProject(query, bindings) {
  const names = [...new Set(bindings.map(row => row.name))].sort()
  const matches = names.includes(query) ? [query] : names.filter(name => name.startsWith(query))
  if (!matches.length) throw new Error(`No bound project matches ${JSON.stringify(query)}.`)
  if (matches.length > 1) throw new Error(`Ambiguous project ${JSON.stringify(query)}: ${matches.join(', ')}`)
  return matches[0]
}

export function bookMainDirectory(name, mainFile, bindings) {
  if (typeof mainFile !== 'string' || !/\.qmd$/i.test(mainFile) || isAbsolute(mainFile)) {
    throw new Error(`${name}: project main file is not a relative QMD path (${JSON.stringify(mainFile)}).`)
  }
  const paths = new Set()
  for (const binding of bindings.filter(row => row.name === name)) {
    const file = resolve(binding.sourceDir, mainFile)
    if (!within(binding.sourceDir, file)) throw new Error(`${name}: main QMD escapes source checkout: ${mainFile}`)
    try {
      if (!statSync(file).isFile()) throw new Error('not a regular file')
      paths.add(realpathSync(file))
    } catch (error) {
      throw new Error(`${name}: main QMD is unavailable at ${file}: ${error.message}`)
    }
  }
  if (paths.size !== 1) throw new Error(`${name}: ambiguous source checkouts: ${[...paths].join(', ')}`)
  return dirname([...paths][0])
}
