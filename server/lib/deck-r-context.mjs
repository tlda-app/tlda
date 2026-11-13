import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'

const MAX_VFS_FILE_BYTES = 2 * 1024 * 1024

function isInsideRoot(root, candidate) {
  const rel = path.relative(root, candidate)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function resolveInside(root, baseDir, relPath) {
  const cleaned = relPath.trim().replace(/^['"]|['"]$/g, '')
  if (!cleaned || cleaned.includes('://')) return null
  const target = cleaned.startsWith('/')
    ? path.resolve(root, cleaned.slice(1))
    : path.resolve(baseDir, cleaned)
  return isInsideRoot(root, target) ? target : null
}

async function safeStat(target) {
  try {
    return await stat(target)
  } catch {
    return null
  }
}

async function isRegularFile(target) {
  const st = await safeStat(target)
  return Boolean(st?.isFile())
}

async function isDirectory(target) {
  const st = await safeStat(target)
  return Boolean(st?.isDirectory())
}

async function expandQuartoIncludes(filePath, sourceRoot, seen = new Set()) {
  const abs = path.resolve(filePath)
  if (seen.has(abs) || !isInsideRoot(sourceRoot, abs) || !(await isRegularFile(abs))) return ''
  seen.add(abs)
  let text = ''
  try {
    text = await readFile(abs, 'utf8')
  } catch {
    return ''
  }
  const dir = path.dirname(abs)
  const includeRegex = /\{\{<\s*include\s+([^>]+?)\s*>\}\}/g
  let result = ''
  let lastIndex = 0
  for (const match of text.matchAll(includeRegex)) {
    const idx = match.index ?? 0
    result += text.slice(lastIndex, idx)
    lastIndex = idx + match[0].length
    const resolved = resolveInside(sourceRoot, dir, String(match[1]))
    if (resolved) {
      result += await expandQuartoIncludes(resolved, sourceRoot, seen)
    }
  }
  result += text.slice(lastIndex)
  return result
}

function transformChunkForWebR(code) {
  let out = code
  out = out.replace(/knitr::current_input\([^)]*\)/g, '"deck.qmd"')
  out = out.replace(/\blibrary\((?:tidyverse|kableExtra|gt)\)/g, 'invisible(NULL)')
  return out
}

function isSetupOrBindingChunk(code) {
  return /(^|\n)[a-zA-Z0-9._]+\s*(<-|=)\s*[^=]|(^|\n)\s*(library|set\.seed|options|theme_)\(/m.test(
    code,
  )
}

async function findSharedImageInDir(dir) {
  try {
    const entries = await readdir(dir)
    const dataFile = entries.find(name => name.endsWith('.data.gz'))
    if (!dataFile) return null
    const stem = dataFile.slice(0, -'.data.gz'.length)
    const metadataFile = `${stem}.js.metadata`
    if (!entries.includes(metadataFile)) return null
    return { dataFile, metadataFile }
  } catch {
    return null
  }
}

async function discoverSharedImage({ projectDir, sourceRoot, docFile = '', mainFile = '' }) {
  const stem = path.basename(String(docFile || mainFile), path.extname(String(docFile || mainFile)))
  const docDir = path.dirname(String(docFile || ''))
  const roots = [projectDir, path.join(projectDir || '', 'output'), sourceRoot].filter(Boolean)
  const candidateDirs = []
  for (const r of roots) {
    if (stem) {
      if (docDir && docDir !== '.') {
        candidateDirs.push(path.join(r, docDir, `${stem}_files`, 'libs', 'quarto-contrib', 'live-runtime'))
      }
      candidateDirs.push(path.join(r, 'decks', `${stem}_files`, 'libs', 'quarto-contrib', 'live-runtime'))
      candidateDirs.push(path.join(r, `${stem}_files`, 'libs', 'quarto-contrib', 'live-runtime'))
    }
    candidateDirs.push(path.join(r, 'site_libs', 'quarto-contrib', 'live-runtime'))
    candidateDirs.push(path.join(r, '_extensions', 'r-wasm', 'live', 'resources'))
  }
  for (const dir of candidateDirs) {
    const found = await findSharedImageInDir(dir)
    if (found) return found
  }
  return null
}

/**
 * Extract setup R chunks and referenced data files from a Quarto deck `.qmd`
 * (and its `{{< include ... >}}` closure) so the Slide R Console can populate
 * `.GlobalEnv` and the WebR VFS even when a deck uses `{r}` chunks instead of `{webr}`.
 */
export async function extractDeckRContext({ sourceRoot, projectDir = '', docFile = '', mainFile = '' }) {
  if (!sourceRoot || !(await isDirectory(sourceRoot))) {
    return { chunks: [], files: [], sharedImage: null }
  }
  let realRoot = sourceRoot
  try {
    realRoot = await realpath(sourceRoot)
  } catch {
    return { chunks: [], files: [], sharedImage: null }
  }
  const stem = path.basename(String(docFile || mainFile), path.extname(String(docFile || mainFile)))
  const relCandidate = String(docFile || '').replace(/\.html?$/i, '.qmd')
  const candidates = [
    relCandidate ? path.resolve(realRoot, relCandidate) : null,
    stem ? path.resolve(realRoot, 'decks', `${stem}.qmd`) : null,
    stem ? path.resolve(realRoot, `${stem}.qmd`) : null,
    mainFile ? path.resolve(realRoot, mainFile) : null,
  ].filter(Boolean)

  let qmdPath = null
  for (const c of candidates) {
    if (isInsideRoot(realRoot, c) && (await isRegularFile(c))) {
      qmdPath = c
      break
    }
  }
  const sharedImage = await discoverSharedImage({
    projectDir: projectDir || realRoot,
    sourceRoot: realRoot,
    docFile,
    mainFile,
  })
  if (!qmdPath) {
    return { chunks: [], files: [], sharedImage }
  }

  const expanded = await expandQuartoIncludes(qmdPath, realRoot)
  const chunkRegex = /```\{(r|webr)[^}]*\}\r?\n([\s\S]*?)```/g
  const chunks = []
  const referencedPaths = new Set()

  for (const match of expanded.matchAll(chunkRegex)) {
    const body = match[2] || ''
    const lines = body.split(/\r?\n/)
    const opts = lines.filter(l => l.trim().startsWith('#|')).map(l => l.trim())
    if (opts.some(o => /\beval:\s*(false|!expr\b)/i.test(o))) {
      continue
    }
    const rawCode = lines
      .filter(l => !l.trim().startsWith('#|'))
      .join('\n')
      .trim()
    if (!rawCode) continue
    if (!isSetupOrBindingChunk(rawCode)) continue

    for (const fileMatch of rawCode.matchAll(
      /\bread(?:\.csv|_csv|RDS|\.delim|\.table)\(\s*(['"])([^'"]+)\1/g,
    )) {
      referencedPaths.add(fileMatch[2])
    }

    chunks.push(transformChunkForWebR(rawCode))
  }

  const qmdDir = path.dirname(qmdPath)
  const files = []
  for (const relPath of referencedPaths) {
    const cleanRel = relPath.replace(/^\.?\//, '')
    if (!cleanRel || cleanRel.startsWith('..') || path.isAbsolute(cleanRel)) continue
    const candidatesForFile = [
      path.resolve(qmdDir, cleanRel),
      path.resolve(realRoot, cleanRel),
    ]
    let found = null
    for (const p of candidatesForFile) {
      if (isInsideRoot(realRoot, p) && (await isRegularFile(p))) {
        found = p
        break
      }
    }
    if (!found) continue
    try {
      const st = await safeStat(found)
      if (!st || st.size > MAX_VFS_FILE_BYTES) continue
      const bytes = await readFile(found)
      files.push({ path: cleanRel, base64: bytes.toString('base64') })
    } catch {
      // Skip unreadable file
    }
  }

  return { chunks, files, sharedImage }
}

export async function resolveProjectDeckRContext({ projectDir, servedFile = '', mainFile = '' }) {
  if (!projectDir) return { chunks: [], files: [], sharedImage: null }
  const sourceSubdir = path.join(projectDir, 'source')
  const sourceRoot = (await isDirectory(sourceSubdir)) ? sourceSubdir : projectDir
  return extractDeckRContext({ sourceRoot, projectDir, docFile: servedFile, mainFile })
}
