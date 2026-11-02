import { parse as parseYaml } from 'yaml'
import path from 'node:path'
import { scanMarkdownDeps } from '../../shared/markdown-deps.mjs'

const ALLOWED_THEMES = new Set(['class.theme', 'simplified.theme'])
const HALF_WIDTH_LIMIT = 0.5

function blankStringsAndComments(source) {
  const out = [...String(source || '')]
  let quote = null
  let escaped = false
  let comment = false
  for (let i = 0; i < out.length; i++) {
    const ch = out[i]
    if (comment) {
      if (ch === '\n') comment = false
      else out[i] = ' '
      continue
    }
    if (quote) {
      if (ch !== '\n') out[i] = ' '
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '#') {
      comment = true
      out[i] = ' '
    } else if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch
      out[i] = ' '
    }
  }
  return out.join('')
}

function lineAt(source, offset, baseLine = 1) {
  return baseLine + (String(source).slice(0, offset).match(/\n/g) || []).length
}

export function extractRChunks(file, content) {
  const chunks = []
  const re = /^[ \t]*(`{3,}|~{3,})\s*\{r(?:\s|,|}|$)([^\n]*)\n([\s\S]*?)^[ \t]*\1[ \t]*$/gm
  let match
  while ((match = re.exec(String(content || ''))) !== null) {
    const info = match[2] || ''
    const body = match[3]
    const options = `${info}\n${body.split('\n').filter(line => /^\s*#\|\s*(?:eval|include)\s*:/i.test(line)).join('\n')}`
    if (/\beval\s*[:=]\s*(?:false|FALSE|0)\b/i.test(options)) continue
    chunks.push({
      file,
      line: lineAt(content, match.index),
      offset: match.index,
      endOffset: re.lastIndex,
      code: body,
      include: !/\binclude\s*[:=]\s*(?:false|FALSE|0)\b/i.test(options),
    })
  }
  return chunks
}

function findFunctionDefinitions(clean) {
  const defs = []
  const re = /(^|[^\w.$])([A-Za-z.][\w.]*)\s*(?:<-|=)\s*function\s*\(/gm
  let match
  while ((match = re.exec(clean)) !== null) {
    let paramDepth = 1
    let paramEnd = re.lastIndex
    while (paramEnd < clean.length && paramDepth > 0) {
      if (clean[paramEnd] === '(') paramDepth++
      else if (clean[paramEnd] === ')') paramDepth--
      paramEnd++
    }
    if (paramDepth !== 0) continue
    let open = paramEnd
    while (/\s/.test(clean[open] || '')) open++
    if (clean[open] !== '{') {
      const end = expressionEnd(clean, open)
      if (end <= open) continue
      defs.push({ name: match[2], start: match.index, bodyStart: open, end, body: clean.slice(open, end) })
      re.lastIndex = end
      continue
    }
    let depth = 1
    let end = open + 1
    for (; end < clean.length && depth > 0; end++) {
      if (clean[end] === '{') depth++
      else if (clean[end] === '}') depth--
    }
    if (depth !== 0) continue
    defs.push({ name: match[2], start: match.index, bodyStart: open + 1, end, body: clean.slice(open + 1, end - 1) })
    re.lastIndex = end
  }
  return defs
}

function withoutRanges(source, ranges) {
  const out = [...source]
  for (const { start, end } of ranges) {
    for (let i = start; i < end; i++) if (out[i] !== '\n') out[i] = ' '
  }
  return out.join('')
}

function calledNames(source) {
  return [...String(source).matchAll(/(?<![\w.$:])([A-Za-z.][\w.]*)\s*\(/g)].map(m => ({ name: m[1], at: m.index }))
}

function themeCalls(source) {
  return [...String(source).matchAll(/(?:ggplot2\s*::\s*)?theme_set\s*\(\s*([A-Za-z.][\w.]*)/g)]
    .map(m => ({ theme: m[1], at: m.index }))
}

function hasPlotCall(source) {
  return /(?:ggplot2\s*::\s*)?(?:ggplot|qplot)\s*\(/.test(source)
}

function nestingDepth(source, end) {
  let parens = 0
  let brackets = 0
  let braces = 0
  for (let i = 0; i < end; i++) {
    if (source[i] === '(') parens++
    else if (source[i] === ')') parens--
    else if (source[i] === '[') brackets++
    else if (source[i] === ']') brackets--
    else if (source[i] === '{') braces++
    else if (source[i] === '}') braces--
  }
  return { parens, brackets, braces }
}

function expressionEnd(source, start) {
  const base = nestingDepth(source, start)
  let { parens, brackets, braces } = base
  for (let i = start; i < source.length; i++) {
    if (source[i] === '(') parens++
    else if (source[i] === ')') parens--
    else if (source[i] === '[') brackets++
    else if (source[i] === ']') brackets--
    else if (source[i] === '{') braces++
    else if (source[i] === '}') braces--
    const atBase = parens === base.parens && brackets === base.brackets && braces === base.braces
    if (source[i] === ';' && atBase) return i
    if (source[i] !== '\n' || !atBase) continue
    const previous = source.slice(start, i).trimEnd().at(-1)
    let nextIndex = i + 1
    while (/\s/.test(source[nextIndex] || '')) nextIndex++
    if (['+', '-', '*', '/', '^', ',', '&', '|', '<', '>', '='].includes(previous)
      || ['+', '|>', '%>'].some(operator => source.startsWith(operator, nextIndex))) continue
    return i
  }
  return source.length
}

function plotExpression(source, start) {
  return source.slice(start, expressionEnd(source, start))
}

function plottedCalls(source, initialTheme) {
  const themeSets = themeCalls(source)
  return [...String(source).matchAll(/(?:ggplot2\s*::\s*)?(?:ggplot|qplot)\s*\(/g)].map(call => {
    const active = themeSets.filter(set => set.at < call.index).at(-1)?.theme || initialTheme
    const expression = plotExpression(source, call.index)
    return {
      at: call.index,
      activeTheme: active,
      explicitTheme: /\b(?:class\.theme|simplified\.theme)\b/.test(expression),
    }
  })
}

function findEffectiveThemeIssues(chunks) {
  const issues = []
  let activeTheme = null
  const definitions = []
  const definitionBefore = (name, use) => [...definitions].reverse().find(item => item.name === name
    && (item.order < use.order || (item.order === use.order && item.start < use.at)))
  const isPlotCode = (code, use, seen = new Set()) => {
    if (hasPlotCall(code)) return true
    for (const call of calledNames(code)) {
      const def = definitionBefore(call.name, use)
      if (!def || seen.has(def)) continue
      const nestedSeen = new Set(seen)
      nestedSeen.add(def)
      if (isPlotCode(def.body, use, nestedSeen)) return true
    }
    return false
  }
  const inspectFunction = (name, use, plotContext = false, seen = new Set(), themeAtUse = activeTheme) => {
    if (seen.has(name)) return
    seen.add(name)
    const def = definitionBefore(name, use)
    if (!def) return
    const establishedPlotContext = plotContext || isPlotCode(def.body, { order: def.order, at: def.bodyStart })
    if (/(?:base\s*::\s*)?source\s*\(/.test(def.body)) {
      issues.push({ kind: 'missing-proof', rule: 'plot-theme', where: `${def.file}:${def.line}`, message: `Function ${name} executes source(); its R file is not expanded at the rendered revision.` })
    }
    if (/\bwhitebg\.theme\s*\(/.test(def.body)) {
      issues.push({
        kind: establishedPlotContext ? 'violation' : 'missing-proof',
        rule: 'plot-theme',
        where: `${def.file}:${def.line}`,
        message: establishedPlotContext
          ? `Function ${name} calls whitebg.theme() on a plotted code path used at ${use.file}:${use.line}.`
          : `Function ${name} calls whitebg.theme() and is used at ${use.file}:${use.line}, but the source does not establish that the result is a rendered plot.`,
      })
    }
    for (const call of themeCalls(def.body)) {
      if (call.theme === 'whitebg.theme') {
        issues.push({ kind: 'violation', rule: 'plot-theme', where: `${def.file}:${def.line}`, message: `Function ${name} sets whitebg.theme() and is used at ${use.file}:${use.line}.` })
      }
    }
    for (const plot of plottedCalls(def.body, themeAtUse)) {
      if (plot.explicitTheme || ALLOWED_THEMES.has(plot.activeTheme)) continue
      issues.push({ kind: 'missing-proof', rule: 'plot-theme', where: `${def.file}:${def.line}`, message: `Plot code in ${name} has no class.theme/simplified.theme modifier, and no allowed theme_set() is active when it is called at ${use.file}:${use.line}.` })
    }
    for (const call of calledNames(def.body)) {
      const nested = definitionBefore(call.name, use)
      if (nested) inspectFunction(call.name, use, establishedPlotContext, seen, themeAtUse)
    }
  }

  for (let order = 0; order < chunks.length; order++) {
    const chunk = chunks[order]
    const clean = blankStringsAndComments(chunk.code)
    const defs = findFunctionDefinitions(clean)
    for (const def of defs) definitions.push({ ...def, order, file: chunk.file, line: lineAt(clean, def.start, chunk.line) })
    const top = withoutRanges(clean, defs)
    const plotContext = chunk.include !== false && (hasPlotCall(top) || calledNames(top).some(use => {
      const callSite = { order, at: use.at }
      const def = definitionBefore(use.name, callSite)
      return def && isPlotCode(def.body, callSite)
    }))
    for (const sourceCall of top.matchAll(/(?<![\w.$:])(?:base\s*::\s*)?source\s*\(/g)) {
      issues.push({ kind: 'missing-proof', rule: 'plot-theme', where: `${chunk.file}:${lineAt(top, sourceCall.index, chunk.line)}`, message: 'Executed source() code is not expanded at the rendered revision, so its plot theme cannot be checked.' })
    }
    const whiteCalls = [...top.matchAll(/\bwhitebg\.theme\s*\(/g)]
    for (const call of whiteCalls) {
      issues.push({
        kind: plotContext ? 'violation' : 'missing-proof',
        rule: 'plot-theme',
        where: `${chunk.file}:${lineAt(top, call.index, chunk.line)}`,
        message: plotContext
          ? 'Executed plotted R code calls whitebg.theme().'
          : 'Executed R code calls whitebg.theme(), but its contribution to a rendered plot is not established.',
      })
    }

    const activeBeforeChunk = activeTheme
    const activeCalls = calledNames(top)
    for (const use of activeCalls) {
      const known = definitionBefore(use.name, { order, at: use.at })
      if (known && use.name !== 'whitebg.theme') {
        const themeAtUse = themeCalls(top).filter(set => set.at < use.at).at(-1)?.theme || activeBeforeChunk
        inspectFunction(use.name, { ...chunk, order, at: use.at, line: lineAt(top, use.at, chunk.line) }, plotContext, new Set(), themeAtUse)
      }
    }

    for (const plot of plottedCalls(top, activeBeforeChunk)) {
      if (plot.explicitTheme || ALLOWED_THEMES.has(plot.activeTheme)) continue
      issues.push({ kind: 'missing-proof', rule: 'plot-theme', where: `${chunk.file}:${lineAt(top, plot.at, chunk.line)}`, message: 'A ggplot call has no class.theme/simplified.theme modifier, and no allowed theme_set() is active at that point in the executed source.' })
    }

    const themeSets = themeCalls(top)
    for (const set of themeSets) {
      if (set.theme === 'whitebg.theme') {
        issues.push({ kind: 'violation', rule: 'plot-theme', where: `${chunk.file}:${lineAt(top, set.at, chunk.line)}`, message: 'Executed R code sets whitebg.theme().' })
      }
    }
    if (themeSets.length) activeTheme = themeSets.at(-1).theme
  }
  return issues
}

function revealThemeValues(parsed) {
  const format = parsed?.format
  if (!format || typeof format !== 'object') return []
  return Object.entries(format)
    .filter(([name]) => /revealjs/i.test(name))
    .flatMap(([, settings]) => {
      const value = settings?.theme
      return value == null ? [] : [Array.isArray(value) ? value.map(String) : [String(value)]]
    })
}

function effectiveDeckTheme({ sourceFile, sourceContents, configLayers }) {
  let themes = []
  let origin = sourceFile
  for (const layer of configLayers || []) {
    let parsed
    try { parsed = parseYaml(layer.content) } catch { continue }
    const found = revealThemeValues(parsed)
    if (found.length) {
      themes = found.at(-1)
      origin = layer.file
    }
  }
  const frontMatterSource = (sourceContents || []).find(item => item.file === sourceFile)
  if (frontMatterSource) {
    try {
      const found = revealThemeValues(parseFrontMatter(frontMatterSource.content))
      if (found.length) {
        themes = found.at(-1)
        origin = sourceFile
      }
    } catch { /* parse errors are reported by checkDeckSource */ }
  }
  return { themes, origin }
}

function parseFrontMatter(content) {
  const match = String(content || '').match(/^---\s*\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  return match ? parseYaml(match[1]) : null
}

export function checkDeckSource({ sourceFile, sourceContents, configLayers, rChunks, classScssPresent }) {
  const issues = []
  if (!(sourceContents || []).some(item => item.file === sourceFile)) {
    issues.push({ kind: 'missing-proof', rule: 'source-revision', where: sourceFile || 'deck source', message: 'The authored deck source could not be read at the rendered source revision.' })
  }
  for (const layer of configLayers || []) {
    try { parseYaml(layer.content) } catch (error) {
      issues.push({ kind: 'missing-proof', rule: 'course-css', where: layer.file, message: `Cannot parse the Quarto config: ${error.message}` })
    }
  }
  const frontMatterSource = (sourceContents || []).find(item => item.file === sourceFile)
  if (frontMatterSource) {
    try { parseFrontMatter(frontMatterSource.content) }
    catch (error) { issues.push({ kind: 'missing-proof', rule: 'course-css', where: sourceFile, message: `Cannot parse the deck front matter: ${error.message}` }) }
  }
  const binding = effectiveDeckTheme({ sourceFile, sourceContents, configLayers })
  if (!binding.themes.some(theme => path.posix.basename(String(theme).replace(/[\\"']/g, '')) === 'class.scss')) {
    issues.push({ kind: 'violation', rule: 'course-css', where: configLayers?.at(-1)?.file || sourceFile, message: 'The effective Reveal theme binding does not include class.scss.' })
  } else if (!classScssPresent) {
    issues.push({ kind: 'missing-proof', rule: 'course-css', where: binding.origin, message: 'The bound class.scss source was not readable at the rendered revision.' })
  }

  const chunks = Array.isArray(rChunks) ? rChunks : (sourceContents || []).flatMap(item => /\.(?:qmd|md|markdown)$/i.test(item.file) ? extractRChunks(item.file, item.content) : [])
  issues.push(...findEffectiveThemeIssues(chunks))
  return issues
}

function projectRelativePath(ref, base = '') {
  const raw = String(ref || '').replaceAll('\\', '/').trim().replace(/^(?:"([^"]+)"|'([^']+)')$/, (_, double, single) => double ?? single)
  const rel = raw.startsWith('/') ? raw.slice(1) : path.posix.join(base, raw)
  const normalized = path.posix.normalize(rel).replace(/^\.\//, '')
  return normalized && normalized !== '.' && normalized !== '..' && !normalized.startsWith('../') && !path.posix.isAbsolute(normalized)
    ? normalized
    : null
}

function includedMarkdownEvents(content) {
  const source = String(content || '')
  const prose = source
    .replace(/<!--[\s\S]*?-->/g, match => match.replace(/[^\n]/g, ' '))
    .replace(/^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]*\1[ \t]*$/gm, match => match.replace(/[^\n]/g, ' '))
  const scanned = scanMarkdownDeps(prose, '.', { includeNavigationLinks: false })
  const refs = new Set(scanned.filter(dep => dep.kind === 'include').map(dep => String(dep.ref).trim().replace(/^(?:"([^"]+)"|'([^']+)')$/, (_, double, single) => double ?? single)))
  const events = []
  const re = /\{\{<\s*include\s+(?:"([^"]+)"|'([^']+)'|([^\s>]+))[^>]*>\}\}/g
  let match
  while ((match = re.exec(prose)) !== null) {
    const ref = match[1] || match[2] || match[3]
    if (!refs.has(ref)) continue
    events.push({ type: 'include', ref, offset: match.index })
  }
  return events
}

function ancestorDirectories(file) {
  const dirs = []
  let dir = path.posix.dirname(file)
  for (;;) {
    dirs.push(dir === '.' ? '' : dir)
    if (!dir || dir === '.') break
    dir = path.posix.dirname(dir)
  }
  return dirs
}

/** Read the authored/config source behind a rendered deck at its exact build revision. */
export async function readDeckRuleSources({ serverFetch, project, sourceRevision, sourceFile }) {
  const issues = []
  const sourceContents = new Map()
  const cache = new Map()
  if (!/^[0-9a-f]{7,40}$/i.test(String(sourceRevision || '')) || !sourceFile) {
    return { issues: [{ kind: 'missing-proof', rule: 'source-revision', where: sourceFile || 'deck source', message: 'The rendered page does not identify a source file and immutable Git revision.' }], sourceContents: [], configLayers: [], rChunks: [], classScssPresent: false }
  }
  const read = async (file, optional = false) => {
    const rel = projectRelativePath(file, '')
    if (!rel) throw new Error(`source path escapes the project: ${file}`)
    if (cache.has(rel)) return cache.get(rel)
    const url = `/api/projects/${encodeURIComponent(project)}/source/${encodeURIComponent(rel)}?revision=${encodeURIComponent(sourceRevision)}`
    let response
    try { response = await serverFetch(url, { raw: true }) }
    catch (error) {
      if (optional && error?.status === 404) return null
      throw new Error(`could not read ${rel} at source ${sourceRevision}: ${error.message}`)
    }
    if (response.status === 404 && optional) return null
    if (!response.ok) {
      const body = await response.text()
      const absentAtRevision = response.status === 400
        && /fatal: path ['"].*?(?:does not exist in|exists on disk, but not in) ['"]/s.test(body)
      if (optional && absentAtRevision) return null
      throw new Error(`HTTP ${response.status} reading ${rel} at source ${sourceRevision}`)
    }
    const observedRevision = response.headers?.get?.('X-TLDA-Source-Revision')
    if (observedRevision !== sourceRevision) {
      throw new Error(`${rel} resolved to source ${observedRevision || 'unknown'}, expected ${sourceRevision}`)
    }
    const item = { file: rel, content: await response.text() }
    cache.set(rel, item)
    return item
  }
  const addMissing = (file, message) => issues.push({ kind: 'missing-proof', rule: 'source-revision', where: file, message })

  let configRoot = null
  let configLayers = []
  for (const dir of ancestorDirectories(sourceFile)) {
    const files = dir ? [`${dir}/_quarto.yml`, `${dir}/_quarto.yaml`, `${dir}/_quarto-slides.yml`, `${dir}/_quarto-slides.yaml`]
      : ['_quarto.yml', '_quarto.yaml', '_quarto-slides.yml', '_quarto-slides.yaml']
    const results = await Promise.all(files.map(file => read(file, true).catch(error => {
      addMissing(file, error.message)
      return null
    })))
    if (results.some(Boolean)) {
      configRoot = dir
      const [quartoYml, quartoYaml, slidesYml, slidesYaml] = results
      if (quartoYml && quartoYaml) addMissing(dir || '.', 'Both _quarto.yml and _quarto.yaml exist; the active configuration cannot be established.')
      if (slidesYml && slidesYaml) addMissing(dir || '.', 'Both slides profile YAML spellings exist; the active configuration cannot be established.')
      configLayers = [quartoYml || quartoYaml, slidesYml || slidesYaml].filter(Boolean)
      break
    }
  }
  if (configRoot === null) addMissing(sourceFile, 'No Quarto project or slides profile configuration is present at the rendered revision.')

  const metadataDirs = ancestorDirectories(sourceFile)
  const stopAt = configRoot === null ? metadataDirs.length : metadataDirs.indexOf(configRoot) + 1
  const metadataLayers = []
  for (const dir of metadataDirs.slice(0, stopAt).reverse()) {
    const files = dir ? [`${dir}/_metadata.yml`, `${dir}/_metadata.yaml`] : ['_metadata.yml', '_metadata.yaml']
    const [yml, yaml] = await Promise.all(files.map(file => read(file, true).catch(error => {
      addMissing(file, error.message)
      return null
    })))
    if (yml && yaml) addMissing(dir || '.', 'Both _metadata.yml and _metadata.yaml exist; the active metadata cannot be established.')
    metadataLayers.push(yml || yaml)
  }
  configLayers = [...configLayers, ...metadataLayers.filter(Boolean)]

  const topLevelIncludeBase = path.posix.dirname(sourceFile) === '.' ? '' : path.posix.dirname(sourceFile)
  const active = new Set()
  const rChunks = []
  let expanded = 0
  const visit = async (file) => {
    if (active.has(file)) {
      addMissing(file, 'A cyclic Quarto include prevents establishing executed R source order.')
      return
    }
    if (++expanded > 128) {
      addMissing(file, 'The Quarto include expansion exceeded 128 source documents.')
      return
    }
    let source
    try { source = await read(file) }
    catch (error) { addMissing(file, error.message); return }
    sourceContents.set(file, source)
    active.add(file)
    const chunks = /\.(?:qmd|md|markdown)$/i.test(file) ? extractRChunks(file, source.content) : []
    const includes = includedMarkdownEvents(source.content)
    const events = [...includes, ...chunks.map(chunk => ({ ...chunk, type: 'chunk' }))].sort((a, b) => a.offset - b.offset)
    for (const event of events) {
      if (event.type === 'chunk') {
        rChunks.push(event)
        continue
      }
      // Resolve relative to the top-level source first; some project-wide
      // shared inputs are written from the root, so try the project root next.
      const targets = [...new Set([
        projectRelativePath(event.ref, topLevelIncludeBase),
        projectRelativePath(event.ref, ''),
      ].filter(Boolean))]
      let target = null
      for (const candidate of targets) {
        try {
          if (await read(candidate, true)) {
            target = candidate
            break
          }
        } catch (error) {
          addMissing(candidate, error.message)
          break
        }
      }
      if (!target) {
        addMissing(file, `Quarto include ${JSON.stringify(event.ref)} could not be read at the rendered revision.`)
        continue
      }
      if (!/\.(?:qmd|md|markdown)$/i.test(target)) continue
      await visit(target)
    }
    active.delete(file)
  }
  await visit(sourceFile)

  const sourceOnly = sourceContents.get(sourceFile)
  const sourceList = [...sourceContents.values()]
  const binding = effectiveDeckTheme({ sourceFile, sourceContents: sourceList, configLayers })
  const classRefs = binding.themes.filter(theme => path.posix.basename(String(theme).replace(/[\\"']/g, '')) === 'class.scss')
  let classScssPresent = false
  if (classRefs.length) {
    const cssFiles = classRefs.map(theme => projectRelativePath(String(theme).replace(/[\\"']/g, ''), path.posix.dirname(binding.origin) === '.' ? '' : path.posix.dirname(binding.origin)))
    const found = await Promise.all(cssFiles.map(file => file ? read(file, true).catch(error => {
      addMissing(file, error.message)
      return null
    }) : null))
    classScssPresent = found.length > 0 && found.every(Boolean)
  }
  if (!sourceOnly) addMissing(sourceFile, 'The authored deck source was not read at the rendered revision.')
  return { issues, sourceContents: sourceList, configLayers, rChunks, classScssPresent }
}

function boxesIntersectVertically(a, b) {
  const overlap = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y))
  return overlap >= Math.min(a.height, b.height) * 0.5
}

function pictureRows(pictures) {
  const boxes = (pictures || []).filter(p => p?.kind === 'figure').map(p => p?.layoutRect).filter(rect => rect
    && [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)
    && rect.width > 1 && rect.height > 1)
    .map(rect => ({ x: rect.x, y: rect.y, width: rect.width, height: rect.height }))
    .sort((a, b) => a.y - b.y || a.x - b.x)
  const rows = []
  for (const box of boxes) {
    const row = rows.find(candidate => candidate.some(existing => boxesIntersectVertically(existing, box)))
    if (row) row.push(box)
    else rows.push([box])
  }
  return rows.map(row => ({
    left: Math.min(...row.map(box => box.x)),
    right: Math.max(...row.map(box => box.x + box.width)),
  }))
}

function figureSlots(pictures) {
  const byIndex = new Map()
  for (const picture of pictures || []) {
    if (picture?.kind !== 'figure') continue
    const rect = picture.layoutRect
    if (!Number.isInteger(picture.figureIndex) || !rect
      || ![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)) continue
    const prior = byIndex.get(picture.figureIndex)
    byIndex.set(picture.figureIndex, prior ? {
      figureIndex: picture.figureIndex,
      x: Math.min(prior.x, rect.x),
      y: Math.min(prior.y, rect.y),
      width: Math.max(prior.x + prior.width, rect.x + rect.width) - Math.min(prior.x, rect.x),
      height: Math.max(prior.y + prior.height, rect.y + rect.height) - Math.min(prior.y, rect.y),
    } : { figureIndex: picture.figureIndex, x: rect.x, y: rect.y, width: rect.width, height: rect.height })
  }
  const rows = []
  for (const box of [...byIndex.values()].sort((a, b) => a.y - b.y || a.x - b.x)) {
    const row = rows.find(candidate => candidate.some(existing => boxesIntersectVertically(existing, box)))
    if (row) row.push(box)
    else rows.push([box])
  }
  rows.sort((a, b) => Math.min(...a.map(box => box.y)) - Math.min(...b.map(box => box.y)))
  return rows.flatMap((row, rowIndex) => row.sort((a, b) => a.x - b.x)
    .map((box, slotIndex) => ({ row: rowIndex + 1, slot: slotIndex + 1, ...box })))
}

function groupTextFragments(fragments) {
  const groups = new Map()
  for (const fragment of fragments || []) {
    const current = groups.get(fragment.index)
    if (current) current.text += ` ${fragment.text}`
    else groups.set(fragment.index, { index: fragment.index, text: fragment.text })
  }
  return groups
}

export function checkDeckStates({ slides, states }) {
  const issues = []
  const observations = { expectedStates: 0, measuredStates: 0, wrappedBlocks: [], bulletCounts: [], figureRows: [], figureGeometry: [] }
  const statesBySlide = new Map()
  for (const state of states || []) {
    if (!statesBySlide.has(state.slideIndex)) statesBySlide.set(state.slideIndex, [])
    statesBySlide.get(state.slideIndex).push(state)
  }
  for (const slide of slides || []) {
    const slideNumber = slide.index + 1
    const slideStates = (statesBySlide.get(slideNumber) || []).sort((a, b) => a.frame - b.frame)
    const expectedFrames = Number.isInteger(slide.frames) ? slide.frames : slideStates.length
    observations.expectedStates += expectedFrames
    if (!slideStates.length) {
      issues.push({ kind: 'missing-proof', rule: 'capture-coverage', where: `slide ${slideNumber}`, message: 'No captured state is present.' })
      continue
    }
    if (Number.isInteger(slide.frames)) {
      const haveFrames = new Set(slideStates.map(state => state.frame))
      const missingFrames = Array.from({ length: expectedFrames }, (_, index) => index + 1).filter(frame => !haveFrames.has(frame))
      if (missingFrames.length) {
        issues.push({ kind: 'missing-proof', rule: 'capture-coverage', where: `slide ${slideNumber}`, message: `The check needs every frame to verify fragment and figure changes; missing frame(s) ${missingFrames.join(', ')}.` })
      }
    }
    let priorFigureSlots = null
    for (const state of slideStates) {
      const label = `slide ${slideNumber} frame ${state.frame}`
      const evidence = state.ruleEvidence
      if (!evidence || !Array.isArray(evidence.blocks) || !Array.isArray(evidence.pictures)
        || !Array.isArray(evidence.visibleTextFragments) || !Array.isArray(evidence.figureFragmentText)
        || !Array.isArray(evidence.boldText)
        || !Number.isFinite(evidence.overflowPx) || !Number.isFinite(evidence.overflowXPx)
        || evidence.complete !== true) {
        issues.push({ kind: 'missing-proof', rule: 'rendered-measurements', where: label, message: 'This capture lacks the text, fragment nesting, figure geometry, bold, or overflow measurements required by the delivery check.' })
        priorFigureSlots = null
        continue
      }
      observations.measuredStates++
      const currentGroups = groupTextFragments(evidence.visibleTextFragments)
      const multiIndex = [...currentGroups.keys()]
      if (multiIndex.length > 1) {
        const text = [...currentGroups.values()].map(fragment => `${fragment.index}: ${fragment.text}`).join(' | ')
        issues.push({ kind: 'violation', rule: 'text-fragments', where: label, message: `${multiIndex.length} text fragment groups are visible at once: ${text}` })
      }
      if (evidence.figureFragmentText.length) {
        for (const fragment of evidence.figureFragmentText) {
          issues.push({ kind: 'violation', rule: 'figure-fragments', where: label, message: `Figure fragment ${fragment.index} contains text outside the graphic: ${fragment.text}. Put synchronized text in a separate parallel fragment sequence.` })
        }
      }
      if (evidence.boldText.length) {
        issues.push({ kind: 'violation', rule: 'bold-text', where: label, message: `Rendered bold text is present: ${evidence.boldText.map(item => item.text).join(' | ')}` })
      }
      if (evidence.overflowPx > 0) {
        issues.push({ kind: 'violation', rule: 'slide-overflow', where: label, message: `Rendered content extends ${evidence.overflowPx}px beyond the authored slide box.` })
      }
      if (evidence.overflowXPx > 0) {
        issues.push({ kind: 'violation', rule: 'slide-overflow', where: label, message: `Rendered content extends ${evidence.overflowXPx}px beyond the authored slide width.` })
      }
      const figures = pictureRows(evidence.pictures)
      let figureGeometryComplete = true
      for (const picture of evidence.pictures.filter(item => item?.kind === 'figure')) {
        const rect = picture.layoutRect
        if (!Number.isInteger(picture.figureIndex) || !rect
          || ![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)) {
          figureGeometryComplete = false
          issues.push({ kind: 'missing-proof', rule: 'figure-geometry', where: label, message: 'A rendered figure has no stable identity or measurable box.' })
        }
      }
      const currentFigureSlots = figureSlots(evidence.pictures)
      if (figureGeometryComplete && priorFigureSlots !== null) {
        const matchedPrevious = new Set()
        const matchedCurrent = new Set()
        const compare = (previous, current) => {
          matchedPrevious.add(previous)
          matchedCurrent.add(current)
          if (['x', 'y', 'width', 'height'].some(key => Math.abs(previous[key] - current[key]) > 1)) {
            issues.push({ kind: 'violation', rule: 'figure-geometry', where: label, message: `Figure slot ${current.row}.${current.slot} moved or changed size between captured states (previous ${previous.x},${previous.y} ${previous.width}×${previous.height}px; current ${current.x},${current.y} ${current.width}×${current.height}px). Keep replacement figures in the same positions and sizes.` })
          }
        }
        const previousByIndex = new Map(priorFigureSlots.map(box => [box.figureIndex, box]))
        for (const current of currentFigureSlots) {
          const previous = previousByIndex.get(current.figureIndex)
          if (previous) compare(previous, current)
        }
        const countByRow = slots => slots.reduce((counts, box) => counts.set(box.row, (counts.get(box.row) || 0) + 1), new Map())
        const previousRowCounts = countByRow(priorFigureSlots)
        const currentRowCounts = countByRow(currentFigureSlots)
        for (const current of currentFigureSlots) {
          if (matchedCurrent.has(current) || previousRowCounts.get(current.row) !== currentRowCounts.get(current.row)) continue
          const previous = priorFigureSlots.find(box => !matchedPrevious.has(box)
            && box.row === current.row && box.slot === current.slot)
          if (previous) compare(previous, current)
        }
        const unresolvedPrevious = priorFigureSlots.filter(box => !matchedPrevious.has(box))
        const unresolvedCurrent = currentFigureSlots.filter(box => !matchedCurrent.has(box))
        if (unresolvedPrevious.length && unresolvedCurrent.length) {
          const describe = boxes => boxes.map(box => `${box.row}.${box.slot} (figure ${box.figureIndex}, ${box.x},${box.y} ${box.width}×${box.height}px)`).join('; ')
          issues.push({ kind: 'missing-proof', rule: 'figure-geometry', where: label, message: `The reader cannot identify comparable replacement slots for every visible figure. Previous unmatched slot(s): ${describe(unresolvedPrevious)}. Current unmatched slot(s): ${describe(unresolvedCurrent)}. A change in figure count alone does not establish a geometry violation.` })
        }
      }
      priorFigureSlots = figureGeometryComplete ? currentFigureSlots : null
      for (const box of currentFigureSlots) {
        observations.figureGeometry.push({ slide: slideNumber, frame: state.frame, figure: box.slot, row: box.row, ...box })
      }
      if (figures.length) {
        const slideWidth = Number(state.box?.w)
        const slideX = Number(state.box?.x)
        if (!Number.isFinite(slideWidth) || slideWidth <= 0 || !Number.isFinite(slideX)) {
          issues.push({ kind: 'missing-proof', rule: 'figure-width', where: label, message: 'The captured slide box has no measurable horizontal bounds.' })
        } else {
          const rows = figures.map(row => ({ ...row, coverage: Math.max(0, Math.min(slideX + slideWidth, slideX + row.right) - Math.max(slideX, slideX + row.left)) / slideWidth }))
          observations.figureRows.push(...rows.map((row, index) => ({ slide: slideNumber, frame: state.frame, row: index + 1, coverage: Number(row.coverage.toFixed(3)) })))
          for (const [index, row] of rows.entries()) {
            if (row.coverage <= HALF_WIDTH_LIMIT) {
              issues.push({ kind: 'violation', rule: 'figure-width', where: `${label} figure row ${index + 1}`, message: `Visible figures span ${Math.round(row.coverage * 100)}% of the slide width; the deck rule rejects half-width figures. Side-by-side figures are measured together by their rendered bounds.` })
            }
          }
        }
      }
      observations.wrappedBlocks.push(...evidence.blocks.filter(block => Array.isArray(block.lines) && block.lines.length > 1)
        .map(block => ({ slide: slideNumber, frame: state.frame, tag: block.tag, text: block.text, lines: block.lines.length })))
      const bulletCount = evidence.blocks.filter(block => block.tag === 'li').length
      observations.bulletCounts.push({ slide: slideNumber, frame: state.frame, count: bulletCount })
    }
  }
  return { issues, observations }
}

export function formatDeckDeliveryCheck({ identity, issues, observations, selection, totalSlides }) {
  const failures = issues || []
  const partial = selection.fullDeck ? '' : ' (PARTIAL)'
  const label = failures.length ? 'FAIL' : `PASS${partial}`
  const lines = [
    `deck_read check: ${label}`,
    `project ${identity.project} · ${identity.deckFile}`,
    `source ${identity.sourceRevision} · build ${identity.buildId} · artifact ${identity.artifactId}`,
    `scope ${selection.slides.length}/${totalSlides} slides · ${selection.stateCount} captured states${selection.fullDeck ? ' · full deck' : ' · partial selection'}`,
  ]
  if (failures.length) lines.push('', 'Failures:', ...failures.map(issue => `- ${issue.kind}: ${issue.where} — ${issue.message}`))
  const wraps = observations?.wrappedBlocks || []
  const measuredStates = Number.isInteger(observations?.measuredStates) ? observations.measuredStates : 0
  const expectedStates = Number.isInteger(observations?.expectedStates) ? observations.expectedStates : selection.stateCount
  if (measuredStates === 0) {
    lines.push('', `Rendered wrapping: not measured${expectedStates > 0 ? ` (complete measurements: 0/${expectedStates} states)` : ''}.`)
  } else if (wraps.length) {
    lines.push('', `Rendered wrapping: detected in ${wraps.length} text-block observation(s); complete measurements: ${measuredStates}/${expectedStates} states. Details are in structuredContent.observations.wrappedBlocks.`)
  } else if (measuredStates < expectedStates) {
    lines.push('', `Rendered wrapping: none detected in ${measuredStates}/${expectedStates} states with complete measurements.`)
  } else {
    lines.push('', `Rendered wrapping: no text block wraps across all ${measuredStates} measured states.`)
  }
  const bulletCounts = observations?.bulletCounts || []
  if (bulletCounts.length) lines.push(`Rendered bullet counts by captured state: ${bulletCounts.map(row => `${row.slide}.${row.frame}=${row.count}`).join(', ')}; sentence and story quality remain human review.`)
  return lines.join('\n')
}
