import { parse as parseYaml } from 'yaml'
import path from 'node:path'
import { scanMarkdownDeps } from '../../shared/markdown-deps.mjs'

const ALLOWED_THEMES = new Set(['class.theme', 'simplified.theme'])
const HALF_WIDTH_LIMIT = 0.5
// The guidance a writer is sent to when a rendered finding fires, named the way
// the class storyboarding skill names it. One line, ending the finding's text.
const GUIDANCE = {
  'text-wrapping': 'See storyboarding, "For every slide and its text": check line breaks from the rendered text, not by eye.',
  'figure-order': 'See guidance reference bad-slide-gallery.md.',
}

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

function matchingDelimiter(source, start) {
  const open = source[start]
  const close = { '(': ')', '{': '}', '[': ']' }[open]
  if (!close) return -1
  let depth = 0
  for (let index = start; index < source.length; index++) {
    if (source[index] === open) depth++
    else if (source[index] === close && --depth === 0) return index
  }
  return -1
}

function skipWhitespace(source, start) {
  let index = start
  while (/\s/.test(source[index] || '')) index++
  return index
}

function readRBody(source, start) {
  const bodyStart = skipWhitespace(source, start)
  if (source[bodyStart] === '{') {
    const close = matchingDelimiter(source, bodyStart)
    if (close >= 0) return { start: bodyStart, end: close + 1, braced: true }
  }
  return { start: bodyStart, end: expressionEnd(source, bodyStart), braced: false }
}

function ifBranches(source) {
  const branches = []
  const re = /\bif\s*\(/g
  let match
  while ((match = re.exec(String(source))) !== null) {
    const open = source.indexOf('(', match.index)
    const close = matchingDelimiter(source, open)
    if (close < 0) continue
    const condition = source.slice(open + 1, close).trim()
    const truth = /^(?:TRUE|1)$/.test(condition) ? true
      : /^(?:FALSE|0)$/.test(condition) ? false : null
    const thenBody = readRBody(source, close + 1)
    let afterThen = thenBody.end
    if (source[afterThen] === ';') afterThen++
    const elseKeyword = skipWhitespace(source, afterThen)
    const hasElse = source.startsWith('else', elseKeyword)
      && !/[A-Za-z0-9._]/.test(source[elseKeyword + 4] || '')
    const elseBody = hasElse ? readRBody(source, elseKeyword + 4) : null
    branches.push({ start: match.index, truth, thenBody, elseKeyword: hasElse ? elseKeyword : null, elseBody })
    re.lastIndex = close + 1
  }
  return branches
}

function blankRangesPreservingLines(source, ranges) {
  const out = String(source).split('')
  for (const { start, end } of ranges) {
    for (let index = start; index < end; index++) if (out[index] !== '\n') out[index] = ' '
  }
  return out.join('')
}

function pruneLiteralIfBranches(source) {
  const dead = []
  for (const branch of ifBranches(source)) {
    if (branch.truth === false) {
      dead.push({ start: branch.start, end: branch.elseBody ? branch.elseBody.start : branch.thenBody.end })
    } else if (branch.truth === true && branch.elseBody) {
      dead.push({ start: branch.elseKeyword, end: branch.elseBody.end })
    }
  }
  return blankRangesPreservingLines(source, dead)
}

function dynamicControlRanges(source) {
  const ranges = []
  for (const branch of ifBranches(source)) {
    if (branch.truth !== null) continue
    ranges.push(branch.thenBody)
    if (branch.elseBody) ranges.push(branch.elseBody)
  }
  for (const re of [/\b(?:for|while)\s*\(/g, /\brepeat\b/g]) {
    let match
    while ((match = re.exec(String(source))) !== null) {
      const bodyStart = re.source.includes('repeat')
        ? match.index + match[0].length
        : (() => {
            const open = source.indexOf('(', match.index)
            const close = matchingDelimiter(source, open)
            return close < 0 ? source.length : close + 1
          })()
      ranges.push(readRBody(source, bodyStart))
    }
  }
  return ranges
}

function insideRanges(index, ranges) {
  return ranges.some(range => index >= range.start && index < range.end)
}

function themeCalls(source) {
  const calls = []
  const re = /(?:ggplot2\s*::\s*)?theme_set\s*\(/g
  let match
  while ((match = re.exec(String(source))) !== null) {
    const open = source.indexOf('(', match.index)
    const close = matchingDelimiter(source, open)
    if (close < 0) continue
    const argument = source.slice(open + 1, close)
    const name = argument.match(/^\s*(?:[A-Za-z.][\w.]*\s*::\s*)?([A-Za-z.][\w.]*)/)?.[1] || null
    calls.push({ theme: name, argument, at: match.index, end: close + 1 })
    re.lastIndex = close + 1
  }
  return calls
}

const COMPLETE_THEME_FUNCTIONS = new Set(['theme_bw'])

function themeModifierCalls(source) {
  return [...String(source).matchAll(/(?<![\w.$:])(?:[A-Za-z.][\w.]*\s*::\s*)?([A-Za-z.][\w.]*)\s*\(/g)]
    .filter(match => match[1] !== 'theme_set'
      && (match[1] === 'whitebg.theme' || match[1].endsWith('.theme') || match[1].startsWith('theme_')))
    .map(match => ({ name: match[1], at: match.index }))
}

function allowedThemeCall(source) {
  const uncertain = dynamicControlRanges(source)
  return themeModifierCalls(source).some(call => ALLOWED_THEMES.has(call.name) && !insideRanges(call.at, uncertain))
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

function staticThemeCalls(source) {
  const uncertain = dynamicControlRanges(source)
  return themeCalls(source).filter(call => !insideRanges(call.at, uncertain))
}

function plottedCalls(source, initialTheme, callerAllowedTheme = false) {
  const uncertain = dynamicControlRanges(source)
  const themeSets = staticThemeCalls(source)
  return [...String(source).matchAll(/(?:ggplot2\s*::\s*)?(?:ggplot|qplot)\s*\(/g)].map(call => {
    const active = themeSets.filter(set => set.at < call.index).at(-1)?.theme || initialTheme
    const expression = plotExpression(source, call.index)
    return {
      at: call.index,
      activeTheme: active,
      expression,
      callerAllowedTheme,
      uncertainControl: insideRanges(call.index, uncertain),
    }
  })
}

function plotThemeFinding(plot) {
  const modifiers = themeModifierCalls(plot.expression)
  const dynamicModifiers = dynamicControlRanges(plot.expression)
  const rejectedCalls = modifiers.filter(call => call.name === 'whitebg.theme' || COMPLETE_THEME_FUNCTIONS.has(call.name))
  const rejected = rejectedCalls.find(call => !insideRanges(call.at, dynamicModifiers)) || rejectedCalls[0]
  if (rejected) {
    const uncertain = plot.uncertainControl || insideRanges(rejected.at, dynamicModifiers)
    return {
      kind: uncertain ? 'missing-proof' : 'violation',
      rule: 'plot-theme',
      message: uncertain
        ? `A possible disallowed ${rejected.name}() plot modifier is inside dynamic R control flow; source inspection cannot establish whether that branch contributes a rendered plot.`
        : `Parsed plot source contains disallowed ${rejected.name}(). This is a static source finding; R was not executed and the final computed theme was not inspected.`,
    }
  }
  if (modifiers.some(call => insideRanges(call.at, dynamicModifiers))) {
    return {
      kind: 'missing-proof',
      rule: 'plot-theme',
      message: 'A plot theme modifier is conditional; static analysis cannot establish which theme reaches the rendered plot.',
    }
  }
  const unknown = modifiers.find(call => !ALLOWED_THEMES.has(call.name))
  if (unknown) {
    return {
      kind: 'missing-proof',
      rule: 'plot-theme',
      message: `The plot source calls unrecognized theme helper ${unknown.name}(); static analysis cannot establish its effect on the final ggplot theme.`,
    }
  }
  if (modifiers.some(call => ALLOWED_THEMES.has(call.name))
    || ALLOWED_THEMES.has(plot.activeTheme)
    || plot.callerAllowedTheme) return null
  return {
    kind: 'missing-proof',
    rule: 'plot-theme',
    message: plot.uncertainControl
      ? 'A plot is inside dynamic R control flow without a direct allowed theme modifier; source inspection cannot establish its active theme.'
      : 'The parsed plot expression has no allowed class.theme/simplified.theme modifier, and source order does not establish one as active. R is not executed by this check.',
  }
}

function themeSetFinding(set, uncertainControl) {
  const modifiers = themeModifierCalls(set.argument)
  const dynamicModifiers = dynamicControlRanges(set.argument)
  const rejectedCalls = modifiers.filter(call => call.name === 'whitebg.theme' || COMPLETE_THEME_FUNCTIONS.has(call.name))
  const rejected = rejectedCalls.find(call => !insideRanges(call.at, dynamicModifiers)) || rejectedCalls[0]
    || (set.theme === 'whitebg.theme' || COMPLETE_THEME_FUNCTIONS.has(set.theme) ? { name: set.theme } : null)
  if (rejected) {
    const uncertain = uncertainControl || (Number.isInteger(rejected.at) && insideRanges(rejected.at, dynamicModifiers))
    return {
      kind: uncertain ? 'missing-proof' : 'violation',
      rule: 'plot-theme',
      message: uncertain
        ? `A possible disallowed ${rejected.name}() theme_set is inside dynamic R control flow; its effect cannot be established statically.`
        : `Parsed source sets a disallowed ${rejected.name}() plot theme. This is a static source finding; R was not executed and the final computed theme was not inspected.`,
    }
  }
  if (modifiers.some(call => insideRanges(call.at, dynamicModifiers))) {
    return {
      kind: 'missing-proof',
      rule: 'plot-theme',
      message: 'theme_set() contains a conditional theme modifier; static analysis cannot establish which theme reaches later plots.',
    }
  }
  const unknown = modifiers.find(call => !ALLOWED_THEMES.has(call.name))
  if (unknown) {
    return {
      kind: 'missing-proof',
      rule: 'plot-theme',
      message: `theme_set() includes unrecognized theme helper ${unknown.name}(); static analysis cannot establish its effect on later plots.`,
    }
  }
  if (set.theme && !ALLOWED_THEMES.has(set.theme)) {
    return {
      kind: 'missing-proof',
      rule: 'plot-theme',
      message: `theme_set() uses unrecognized theme ${set.theme}; static analysis cannot establish its effect on later plots.`,
    }
  }
  return null
}

function findStaticThemeIssues(chunks) {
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
  const inspectFunction = (name, use, plotContext = false, seen = new Set(), themeAtUse = activeTheme, callerAllowedTheme = false, callerUncertain = false) => {
    if (ALLOWED_THEMES.has(name) || name === 'whitebg.theme') return
    if (seen.has(name)) return
    seen.add(name)
    const def = definitionBefore(name, use)
    if (!def) return
    const body = pruneLiteralIfBranches(def.body)
    const bodyDynamic = dynamicControlRanges(body)
    const establishedPlotContext = plotContext || isPlotCode(body, { order: def.order, at: def.bodyStart })
    if (/(?:base\s*::\s*)?source\s*\(/.test(body)) {
      issues.push({ kind: 'missing-proof', rule: 'plot-theme', where: `${def.file}:${def.line}`, message: `Function ${name} calls source(); static analysis does not expand that R file at the rendered source revision.` })
    }
    const functionPlots = plottedCalls(body, themeAtUse, callerAllowedTheme)
    let matchedWhiteCall = false
    for (const plot of functionPlots) {
      if (/\bwhitebg\.theme\s*\(/.test(plot.expression)) matchedWhiteCall = true
      const finding = plotThemeFinding({ ...plot, uncertainControl: plot.uncertainControl || callerUncertain })
      if (finding) issues.push({ ...finding, where: `${def.file}:${def.line}` })
    }
    if (establishedPlotContext && /\bwhitebg\.theme\s*\(/.test(body) && !matchedWhiteCall) {
      issues.push({ kind: 'missing-proof', rule: 'plot-theme', where: `${def.file}:${def.line}`, message: `Function ${name} calls whitebg.theme(), but static source analysis cannot establish whether it contributes a complete plot theme or only a helper modifier.` })
    }
    for (const set of themeCalls(body)) {
      const uncertain = insideRanges(set.at, bodyDynamic) || callerUncertain
      const finding = themeSetFinding(set, uncertain)
      if (finding) issues.push({ ...finding, where: `${def.file}:${def.line}` })
    }
    for (const call of calledNames(body)) {
      const nested = definitionBefore(call.name, use)
      if (!nested) continue
      const expression = plotExpression(body, call.at)
      inspectFunction(
        call.name,
        use,
        establishedPlotContext,
        new Set(seen),
        themeAtUse,
        callerAllowedTheme || allowedThemeCall(expression),
        callerUncertain || insideRanges(call.at, bodyDynamic),
      )
    }
  }

  for (let order = 0; order < chunks.length; order++) {
    const chunk = chunks[order]
    const clean = pruneLiteralIfBranches(blankStringsAndComments(chunk.code))
    const defs = findFunctionDefinitions(clean)
    for (const def of defs) definitions.push({ ...def, order, file: chunk.file, line: lineAt(clean, def.start, chunk.line) })
    const top = withoutRanges(clean, defs)
    const plotContext = chunk.include !== false && (hasPlotCall(top) || calledNames(top).some(use => {
      const callSite = { order, at: use.at }
      const def = definitionBefore(use.name, callSite)
      return def && isPlotCode(def.body, callSite)
    }))
    const dynamicRanges = dynamicControlRanges(top)
    for (const sourceCall of top.matchAll(/(?<![\w.$:])(?:base\s*::\s*)?source\s*\(/g)) {
      issues.push({ kind: 'missing-proof', rule: 'plot-theme', where: `${chunk.file}:${lineAt(top, sourceCall.index, chunk.line)}`, message: 'A source() call is present; the imported R file is not expanded by this static source check.' })
    }

    const activeBeforeChunk = activeTheme
    const activeCalls = calledNames(top)
    for (const use of activeCalls) {
      const known = definitionBefore(use.name, { order, at: use.at })
      if (!known || ALLOWED_THEMES.has(use.name) || use.name === 'whitebg.theme') continue
      const callExpression = plotExpression(top, use.at)
      const functionIsPlot = isPlotCode(known.body, { order, at: use.at })
      if (functionIsPlot) {
        const conditionalModifiers = dynamicControlRanges(callExpression)
        for (const modifier of themeModifierCalls(callExpression)) {
          if (ALLOWED_THEMES.has(modifier.name)) continue
          const uncertain = insideRanges(use.at, dynamicRanges) || insideRanges(modifier.at, conditionalModifiers)
          const finding = modifier.name === 'whitebg.theme' || COMPLETE_THEME_FUNCTIONS.has(modifier.name)
            ? { kind: uncertain ? 'missing-proof' : 'violation', rule: 'plot-theme', message: uncertain
              ? `A possible disallowed ${modifier.name}() modifier on a plot-helper call is inside dynamic R control flow; its effect cannot be established statically.`
              : `Parsed plot-helper call is followed by disallowed ${modifier.name}(). R was not executed by this check.` }
            : { kind: 'missing-proof', rule: 'plot-theme', message: `Plot-helper call uses unrecognized theme helper ${modifier.name}(); static analysis cannot establish its effect.` }
          issues.push({ ...finding, where: `${chunk.file}:${lineAt(top, use.at, chunk.line)}` })
        }
      }
      const themeAtUse = staticThemeCalls(top).filter(set => set.at < use.at).at(-1)?.theme || activeBeforeChunk
      inspectFunction(
        use.name,
        { ...chunk, order, at: use.at, line: lineAt(top, use.at, chunk.line) },
        plotContext,
        new Set(),
        themeAtUse,
        allowedThemeCall(callExpression),
        insideRanges(use.at, dynamicRanges),
      )
    }

    for (const plot of plottedCalls(top, activeBeforeChunk)) {
      const finding = plotThemeFinding(plot)
      if (finding) issues.push({ ...finding, where: `${chunk.file}:${lineAt(top, plot.at, chunk.line)}` })
    }

    const themeSets = themeCalls(top)
    for (const set of themeSets) {
      const uncertain = insideRanges(set.at, dynamicRanges)
      const finding = themeSetFinding(set, uncertain)
      if (finding) issues.push({ ...finding, where: `${chunk.file}:${lineAt(top, set.at, chunk.line)}` })
    }
    const definiteSets = staticThemeCalls(top)
    if (definiteSets.length) activeTheme = definiteSets.at(-1).theme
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
  issues.push(...findStaticThemeIssues(chunks))
  issues.push(...findDeckSourceTextIssues(sourceContents))
  return issues
}

export function findDeckSourceTextIssues(sourceContents) {
  const issues = []
  for (const item of sourceContents || []) {
    if (!item?.file || !/\.(?:qmd|md|markdown)$/i.test(item.file)) continue
    const rawText = String(item.content || '')
    const lines = rawText.split(/\r?\n/)
    const definedLabels = new Set(
      [...rawText.matchAll(/^\s*#\|\s*label:\s*(\S+)/gm)].map(m => m[1].trim()),
    )
    let inYaml = false
    let inCodeFence = false
    let display = false
    let currentSlideTitle = ''
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      const trimmed = line.trim()
      const where = `${item.file}:${i + 1}`
      if (i === 0 && trimmed === '---') { inYaml = true; continue }
      if (inYaml) { if (trimmed === '---') inYaml = false; continue }
      if (/^`{3,}/.test(trimmed)) { inCodeFence = !inCodeFence; continue }
      if (inCodeFence || trimmed.startsWith('<!--')) continue
      if (/^##\s+/.test(trimmed)) {
        currentSlideTitle = trimmed.replace(/^##+\s+/, '')
        if (/^##+\s+.*(?:\(alt\)|\balt)\s*$/i.test(trimmed)) {
          issues.push({
            kind: 'violation',
            rule: 'unresolved-alt-slide',
            where,
            message: 'Slide title ends with `(alt)`: once a direction is chosen or edited, drop superseded alt slides from the deck (keep rejected bad slides only in a separate bad-examples gallery; chat#10185939).',
          })
        }
      }
      const opens = !display && /^\s*\$\$/.test(line)
      const singleLineDisplay = opens && /^\s*\$\$.+\$\$\s*$/.test(line)
      const inDisplay = display || opens
      if (opens && !singleLineDisplay) display = true

      if (/^\s*:::\s*(?:\{\.aside\}|aside)\b/.test(line)) {
        issues.push({
          kind: 'violation',
          rule: 'slide-aside',
          where,
          message: '`::: aside` is not allowed on slides: use an inline footnote `^[...]` instead (chat#10203996).',
        })
      }
      if (/\?@(?:fig|tbl|sec|eq)-[A-Za-z0-9_-]+/.test(line)) {
        issues.push({
          kind: 'violation',
          rule: 'broken-crossref',
          where,
          message: 'Literal `?@...` broken cross-reference in slide source (chat#10188475).',
        })
      }
      for (const refMatch of line.matchAll(/(?:^|[^?A-Za-z0-9_])@(fig-[A-Za-z0-9_-]+)/g)) {
        if (!definedLabels.has(refMatch[1])) {
          issues.push({
            kind: 'violation',
            rule: 'broken-crossref',
            where,
            message: `Unresolved \`@${refMatch[1]}\` cross-reference (renders as \`?@${refMatch[1]}\` on slides; chat#10188475).`,
          })
        }
      }
      if (/\\widetilde\b/.test(line)) {
        issues.push({
          kind: 'violation',
          rule: 'widetilde',
          where,
          message: '`\\widetilde` is disallowed: use `\\tilde` instead (chat#9718772).',
        })
      }
      if (/\\(?:qfor|qand|qif|qcc|qqfor|qqand|qqif|qqtext\*)\b/.test(line)) {
        issues.push({
          kind: 'violation',
          rule: 'katex-unsupported-macro',
          where,
          message: 'Unsupported physics macro in KaTeX (`\\qfor` etc. render as literal red error text): use `\\qqtext{for}` / `\\qqtext{and}` (chat#10202654).',
        })
      }
      if (/\\(?:sb|pb|cb|qty)\*/.test(line)) {
        issues.push({
          kind: 'violation',
          rule: 'katex-starred-bracket',
          where,
          message: 'Starred bracket macro (`\\sb*`, `\\pb*`, `\\cb*`, `\\qty*`) is unsupported in KaTeX and renders a literal `*`: use unstarred `\\sb{...}` / `\\pb{...}` / `\\cb{...}` (chat#10203891).',
        })
      }
      if (/^\s*:::\s*\{\.fragment\b/.test(line) && !/\bexercise\b/i.test(currentSlideTitle)) {
        const nextNonEmpty = lines.slice(i + 1).find(l => l.trim() && !l.trim().startsWith('<!--'))
        if (nextNonEmpty && !/^`{3,}\{r\b/.test(nextNonEmpty.trim())) {
          let prevContent = ''
          for (let k = i - 1; k >= 0; k--) {
            const pk = lines[k].trim()
            if (!pk || pk.startsWith('<!--') || /^:::\s*$/.test(pk)) continue
            if (/^#/.test(pk)) break
            prevContent = pk
            break
          }
          const cleanedPrev = prevContent.replace(/\^\[[^\]]*\]/g, '').trim()
          if (cleanedPrev && !/\?['")\]}]*$/.test(cleanedPrev)) {
            issues.push({
              kind: 'violation',
              rule: 'unanticipated-fragment',
              where,
              message: 'Unanticipated `::: {.fragment}` pause: the preceding line on the slide does not ask a question (`?`); ask a question before pausing or remove the fragment (chat#10203941).',
            })
          }
        }
      }

      if (!inDisplay) {
        const proseOnly = line.replace(/\$[^$]*\$|\\\(.+?\\\)/g, ' ')
        const impMatch = proseOnly.match(/(?:^\s*(?:[-*+]|\d+\.)\s*|\b(?:;\s*|\.\s+))(Write|Define)\s+(?!down\b|a\s+function\b|code\b|an?\s+R\b)/)
        if (impMatch && !/\bexercise\b/i.test(currentSlideTitle)) {
          const verb = impMatch[1].toLowerCase()
          issues.push({
            kind: 'violation',
            rule: 'imperative-slide-command',
            where,
            message: `Fuck you. You ${verb} it. This slide tells the reader to ${verb} something instead of stating the equation or definition (chat#9735405).`,
          })
        }
        const byMatch = proseOnly.match(/\bby\s+(linearity(?:\s+of\s+expectations?)?|symmetry|independence|identical\s+distribution|definition|construction|assumption|iterated\s+expectations?|total\s+variance|unbiasedness)(?:\s+and\s+[a-z\s]+)?\s*,/i)
        if (byMatch) {
          issues.push({
            kind: 'violation',
            rule: 'opaque-by-warrant',
            where,
            message: `"${byMatch[0]}": do not hide how a step works behind an opaque "By X," warrant — show the step or state how the property acts (chat#10204100).`,
          })
        }
        if (/\b(?:in|see|from|to)\s+the\s+appendix\b/i.test(proseOnly)) {
          issues.push({
            kind: 'violation',
            rule: 'appendix-pointer',
            where,
            message: '"in the appendix": slide prose cannot point to an appendix (nobody flips to the appendix during a presentation); put the figure/content on the slide or cut the reference (chat#10188484).',
          })
        }
        if (/^\s*[-*+]\s+The\s+(?:dots|points|lines|curves|bars|shaded\s+\w+|dashed\s+\w+|solid\s+\w+|red\s+\w+|blue\s+\w+|grey\s+\w+|gray\s+\w+|orange\s+\w+|green\s+\w+)\s+(?:mark|show|indicate|represent|denote|plot)\b/i.test(proseOnly)) {
          issues.push({
            kind: 'violation',
            rule: 'interpolated-figure-caption',
            where,
            message: 'Prose figure caption interpolated into slide bullets ("The dots mark..."): label the figure directly instead of explaining unmarked plot geometry in bullets (chat#10185852).',
          })
        }
      }

      const closes = singleLineDisplay || (display && /\$\$\s*$/.test(line) && !opens)
      if (closes) {
        display = false
        const nextIdx = lines.findIndex((l, idx) => idx > i && l.trim() && !l.trim().startsWith('<!--'))
        if (nextIdx !== -1) {
          const nextTrim = lines[nextIdx].trim()
          if (
            /^(?:and|or|where|for|with|since|because|while|when|if|so|then|which|that|giving|yielding)\b/i.test(nextTrim) ||
            /^[a-z]/.test(nextTrim)
          ) {
            issues.push({
              kind: 'violation',
              rule: 'split-display-sentence',
              where: `${item.file}:${nextIdx + 1}`,
              message: `Sentence split across a \`$$ ... $$\` display block ("${nextTrim.slice(0, 32)}..."): put \`\\qqtext{and}\` / \`\\qqtext{for}\` inside the display block or start a new bullet (chat#10203964, chat#10203989).`,
            })
          }
        }
      }
    }
  }
  return issues
}

export function findRenderedBlockTextIssues(blocks, label) {
  const issues = []
  for (const block of blocks || []) {
    const text = String(block?.text || '')
    if (/\?@(?:fig|tbl|sec|eq)-[A-Za-z0-9_-]+/.test(text)) {
      issues.push({
        kind: 'violation',
        rule: 'broken-crossref',
        where: `${label} <${block.tag}>`,
        message: `Rendered text contains an unresolved Quarto cross-reference: "${text}" (chat#10188475).`,
      })
    }
  }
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
  const boxes = (pictures || []).map(p => p?.layoutRect).filter(rect => rect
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
  const byIdentity = new Map()
  for (const picture of pictures || []) {
    const rect = picture.layoutRect
    const identityKey = Number.isInteger(picture?.elementIdentity)
      ? `element:${picture.elementIdentity}`
      : null
    if (!identityKey || !rect
      || ![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)) continue
    const prior = byIdentity.get(identityKey)
    byIdentity.set(identityKey, prior ? {
      identityKey,
      figureIndex: picture.figureIndex,
      pictureIndex: picture.pictureIndex,
      x: Math.min(prior.x, rect.x),
      y: Math.min(prior.y, rect.y),
      width: Math.max(prior.x + prior.width, rect.x + rect.width) - Math.min(prior.x, rect.x),
      height: Math.max(prior.y + prior.height, rect.y + rect.height) - Math.min(prior.y, rect.y),
    } : {
      identityKey,
      figureIndex: picture.kind === 'figure' ? picture.figureIndex : null,
      pictureIndex: picture.kind === 'picture' ? picture.pictureIndex : null,
      x: rect.x, y: rect.y, width: rect.width, height: rect.height,
    })
  }
  const rows = []
  for (const box of [...byIdentity.values()].sort((a, b) => a.y - b.y || a.x - b.x)) {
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

/**
 * Where the text broke, in the producer's own words: each rendered line in
 * order, numbered, so the phrase that fell past the edge is identified
 * without the producer re-reading the slide to find it.
 */
function describeWrap(lines) {
  return lines.map((line, index) => `line ${index + 1} "${line}"`).join(' + ')
}

/**
 * The same account, narrowed to the breaks the author did not write: each
 * reflow boundary as the pair of lines it falls between, so the phrase that
 * ran past the edge is identified without reporting the author's own breaks
 * alongside it.
 */
function describeReflow(lines, reflowLines) {
  return reflowLines
    .map(index => `line ${index} "${lines[index - 1]}" ran on to line ${index + 1} "${lines[index]}"`)
    .join('; ')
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
      if (!evidence || !Array.isArray(evidence.blocks) || !Array.isArray(evidence.warnings) || !Array.isArray(evidence.pictures)
        || !Array.isArray(evidence.visibleTextFragments) || !Array.isArray(evidence.figureFragmentText)
        || !Array.isArray(evidence.boldText)
        || !Number.isFinite(evidence.overflowPx) || !Number.isFinite(evidence.overflowXPx)
        || evidence.complete !== true) {
        issues.push({ kind: 'missing-proof', rule: 'rendered-measurements', where: label, message: 'This capture lacks the text, picture-order, fragment nesting, figure geometry, bold, or overflow measurements required by the delivery check.' })
        priorFigureSlots = null
        continue
      }
      observations.measuredStates++
      for (const warning of evidence.warnings) {
        if (typeof warning !== 'string' || !/^WARNING: Picture \d+ is not above all text on this slide\.$/.test(warning)) continue
        issues.push({ kind: 'violation', rule: 'figure-order', where: label, message: `${warning} The reader measured visible layout; an identified Reveal slide title and text intrinsic to SVG or canvas graphics are excluded.\n${GUIDANCE['figure-order']}` })
      }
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
      // DO NOT FAIL ON VERTICAL SLIDE OVERFLOW (evidence.overflowPx):
      // Slides in tlda grow vertically and never clip; only horizontal overflow
      // past the slide width is a layout violation.
      if (evidence.overflowXPx > 0) {
        issues.push({ kind: 'violation', rule: 'slide-overflow', where: label, message: `Rendered content extends ${evidence.overflowXPx}px beyond the authored slide width.` })
      }
      const figures = pictureRows(evidence.pictures)
      let figureGeometryComplete = true
      for (const picture of evidence.pictures) {
        const rect = picture.layoutRect
        const hasStableIdentity = picture?.kind === 'figure'
          ? Number.isInteger(picture.figureIndex) && Number.isInteger(picture.elementIdentity)
          : picture?.kind === 'picture' && Number.isInteger(picture.pictureIndex) && Number.isInteger(picture.elementIdentity)
        if (!hasStableIdentity || !rect
          || ![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)) {
          figureGeometryComplete = false
          issues.push({ kind: 'missing-proof', rule: 'figure-geometry', where: label, message: 'A rendered visual has no stable identity or measurable box.' })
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
        const previousByIdentity = new Map(priorFigureSlots.map(box => [box.identityKey, box]))
        for (const current of currentFigureSlots) {
          const previous = previousByIdentity.get(current.identityKey)
          if (previous) compare(previous, current)
        }
        const unresolvedPrevious = priorFigureSlots.filter(box => !matchedPrevious.has(box))
        const unresolvedCurrent = currentFigureSlots.filter(box => !matchedCurrent.has(box))
        if (unresolvedPrevious.length && unresolvedCurrent.length) {
          const describe = boxes => boxes.map(box => `${box.row}.${box.slot} (${box.identityKey}, ${box.x},${box.y} ${box.width}×${box.height}px)`).join('; ')
          issues.push({ kind: 'missing-proof', rule: 'figure-geometry', where: label, message: `The reader cannot establish a replacement relationship for every unmatched visual. Position and row/slot alone do not identify replacements. Previous unmatched slot(s): ${describe(unresolvedPrevious)}. Current unmatched slot(s): ${describe(unresolvedCurrent)}.` })
        }
      }
      priorFigureSlots = figureGeometryComplete ? currentFigureSlots : null
      for (const box of currentFigureSlots) {
        observations.figureGeometry.push({ slide: slideNumber, frame: state.frame, visual: box.slot, row: box.row, ...box })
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
      // The reader measures each text block's rendered line partition and hands
      // back the words on every line, so the break point is known here. Carry
      // the lines themselves: a producer told only that a slide wraps cuts
      // words at random, while one shown which words fell to the next line
      // shortens that phrase.
      const wrapped = evidence.blocks.filter(block => Array.isArray(block.lines) && block.lines.length > 1)
      observations.wrappedBlocks.push(...wrapped
        .map(block => ({ slide: slideNumber, frame: state.frame, tag: block.tag, text: block.text, lines: block.lines.length, renderedLines: [...block.lines], reflowLines: Array.isArray(block.reflowLines) ? [...block.reflowLines] : null })))
      for (const block of wrapped) {
        // An author's own line break puts text on a second baseline exactly as
        // reflow does. The reader distinguishes them and names the lines that
        // continue the previous one by reflow; a block with none of those was
        // broken deliberately and is not a wrap. A reader that does not report
        // the distinction cannot establish either, so its silence is missing
        // proof rather than a pass.
        if (!Array.isArray(block.reflowLines)) {
          issues.push({ kind: 'missing-proof', rule: 'text-wrapping', where: `${label} <${block.tag}>`, message: `This capture reports ${block.lines.length} rendered lines without saying which continue the previous one by reflow, so an authored line break cannot be told from wrapping here: ${describeWrap(block.lines)}` })
          continue
        }
        if (!block.reflowLines.length) continue
        issues.push({ kind: 'violation', rule: 'text-wrapping', where: `${label} <${block.tag}>`, message: `Rendered text wraps past the edge: ${describeReflow(block.lines, block.reflowLines)}. Shorten the text so each line the author wrote fits on one rendered line.\n${GUIDANCE['text-wrapping']}` })
      }
      const bulletCount = evidence.blocks.filter(block => block.tag === 'li').length
      observations.bulletCounts.push({ slide: slideNumber, frame: state.frame, count: bulletCount })
      issues.push(...findRenderedBlockTextIssues(evidence.blocks, label))
    }
  }
  return { issues, observations }
}

export function formatDeckDeliveryCheck({ identity, issues, observations, selection, totalSlides }) {
  const failures = issues || []
  const partial = selection.fullDeck ? '' : ' (PARTIAL)'
  const label = failures.length ? 'FAIL' : `PASS${partial}`
  const lines = [
    `view check: ${label}`,
    `project ${identity.project} · ${identity.deckFile}`,
    `source ${identity.sourceRevision} · build ${identity.buildId} · artifact ${identity.artifactId}`,
    `scope ${selection.slides.length}/${totalSlides} slides · ${selection.stateCount} captured states${selection.fullDeck ? ' · full deck' : ' · partial selection'}`,
    'R plot-theme source analysis is static: R is not executed, and the computed final ggplot theme is not proved.',
  ]
  // Source-wide rules read the whole deck source and course config whatever
  // slides were selected; rendered findings come only from the selected
  // slides' captured states. Say which is which, so a one-slide check does not
  // send its reader to a slide it never looked at.
  const listed = group => group.map(issue => `- ${issue.kind}: ${issue.where} — ${issue.message.replace(/\n/g, '\n  ')}`)
  const rendered = failures.filter(issue => issue.origin === 'rendered')
  const sourceWide = failures.filter(issue => issue.origin === 'source')
  const untagged = failures.filter(issue => issue.origin !== 'rendered' && issue.origin !== 'source')
  if (rendered.length) lines.push('', `Failures in the rendered states of ${selection.fullDeck ? 'every slide' : `the selected slide(s) ${selection.slides.map(slide => slide.index + 1).join(', ')}`}:`, ...listed(rendered))
  if (sourceWide.length) lines.push('', `Failures from source-wide rules (the whole deck source and course config${selection.fullDeck ? '' : ', not limited to the selected slides'}):`, ...listed(sourceWide))
  if (untagged.length) lines.push('', 'Failures:', ...listed(untagged))
  const wraps = observations?.wrappedBlocks || []
  const measuredStates = Number.isInteger(observations?.measuredStates) ? observations.measuredStates : 0
  const expectedStates = Number.isInteger(observations?.expectedStates) ? observations.expectedStates : selection.stateCount
  if (measuredStates === 0) {
    lines.push('', `Rendered wrapping: not measured${expectedStates > 0 ? ` (complete measurements: 0/${expectedStates} states)` : ''}.`)
  } else if (wraps.length) {
    const reflowed = wraps.filter(wrap => Array.isArray(wrap.reflowLines) && wrap.reflowLines.length)
    const authoredOnly = wraps.filter(wrap => Array.isArray(wrap.reflowLines) && !wrap.reflowLines.length)
    const unclassified = wraps.filter(wrap => !Array.isArray(wrap.reflowLines))
    // An unclassified block is not a measured zero. Say how many there are in
    // the same sentence as the count, so the summary cannot be read as "no
    // wrapping found" when the reader never reported enough to tell.
    lines.push('', `Rendered wrapping: ${reflowed.length} text block(s) wrap past the edge${unclassified.length ? `, and ${unclassified.length} multi-line block(s) carry no reflow evidence so their wrapping is unknown` : ''}; complete measurements: ${measuredStates}/${expectedStates} states. Each wrap is a text-wrapping failure above, naming the lines that ran on${unclassified.length ? ', and each unknown block is reported as missing proof' : ''}.`)
    if (authoredOnly.length) {
      lines.push(`${authoredOnly.length} further multi-line block(s) break only where the author wrote a break, and are not wrapping:`,
        ...authoredOnly.map(wrap => `- slide ${wrap.slide} frame ${wrap.frame} <${wrap.tag}> — ${describeWrap(wrap.renderedLines || [])}`))
    }
  } else if (measuredStates < expectedStates) {
    lines.push('', `Rendered wrapping: no multi-line text block in ${measuredStates}/${expectedStates} states with complete measurements.`)
  } else {
    lines.push('', `Rendered wrapping: no text block occupies more than one rendered line across all ${measuredStates} measured states.`)
  }
  const bulletCounts = observations?.bulletCounts || []
  if (bulletCounts.length) lines.push(`Rendered bullet counts by captured state: ${bulletCounts.map(row => `${row.slide}.${row.frame}=${row.count}`).join(', ')}; sentence and story quality remain human review.`)
  return lines.join('\n')
}
