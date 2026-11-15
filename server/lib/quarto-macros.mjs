import { readFile, readdir, stat } from 'node:fs/promises'
import { dirname, extname, join, resolve, sep } from 'node:path'
import YAML from 'yaml'
import { baseMacros } from '../../shared/katex-base-macros.mjs'

const FRONTMATTER_RE = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/
const TEX_SCRIPT_TAG_RE = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi
const HTML_SKIP_DIRS = new Set(['site_libs', 'katex-assets', 'libs', 'node_modules', '.git'])

function stripTexComments(tex) {
  return String(tex || '').replace(/(?:^|(?<!\\)(?:\\\\)*)%[^\r\n]*/gm, (match) => {
    const idx = match.lastIndexOf('%')
    return match.slice(0, idx)
  })
}

function extractEscapedBraceContent(str, openBraceIdx) {
  if (str[openBraceIdx] !== '{') return null
  let depth = 1
  let i = openBraceIdx + 1
  while (i < str.length && depth > 0) {
    const c = str[i]
    if (c === '\\') {
      i += 2
      continue
    }
    if (c === '{') depth++
    else if (c === '}') depth--
    i++
  }
  if (depth !== 0) return null
  return { content: str.slice(openBraceIdx + 1, i - 1), endIdx: i }
}

function matchBracket(str, openBracketIdx) {
  if (str[openBracketIdx] !== '[') return -1
  let depth = 0
  for (let i = openBracketIdx + 1; i < str.length; i++) {
    const c = str[i]
    if (c === '\\') {
      i++
      continue
    }
    if (c === '{') depth++
    else if (c === '}') depth--
    else if (c === ']' && depth === 0) return i
  }
  return -1
}

function collapseOptionalArg(body, def) {
  const substituted = body.replace(/#(\d)/g, (_m, d) => {
    const k = parseInt(d, 10)
    return k === 1 ? def : `#${k - 1}`
  })
  const out = substituted.replace(/\s+$/, '')
  return out.includes('\\operatorname*') ? out : `{${out}}`
}

export function parseTexMacroBlock(rawTex, macros = {}) {
  const tex = stripTexComments(rawTex)

  const cmdRe = /\\(newcommand|renewcommand|providecommand)\*?\s*(?:\{\s*(\\[A-Za-z@]+)\s*\}|(\\[A-Za-z@]+))/g
  let m
  while ((m = cmdRe.exec(tex)) !== null) {
    const kind = m[1]
    const name = m[2] || m[3]
    let p = cmdRe.lastIndex
    while (p < tex.length && /\s/.test(tex[p])) p++

    let optionalDefault = null
    if (tex[p] === '[') {
      const argEnd = matchBracket(tex, p)
      if (argEnd !== -1) {
        p = argEnd + 1
        while (p < tex.length && /\s/.test(tex[p])) p++
        if (tex[p] === '[') {
          const defEnd = matchBracket(tex, p)
          if (defEnd !== -1) {
            optionalDefault = tex.slice(p + 1, defEnd)
            p = defEnd + 1
            while (p < tex.length && /\s/.test(tex[p])) p++
          }
        }
      }
    }

    const bodyBrace = extractEscapedBraceContent(tex, p)
    if (!bodyBrace) continue
    cmdRe.lastIndex = bodyBrace.endIdx

    if (kind === 'providecommand' && (Object.hasOwn(baseMacros, name) || Object.hasOwn(macros, name))) {
      continue
    }
    macros[name] = optionalDefault !== null
      ? collapseOptionalArg(bodyBrace.content, optionalDefault)
      : bodyBrace.content
  }

  const opRe = /\\DeclareMathOperator(\*)?\s*\{\s*(\\[A-Za-z@]+)\s*\}\s*(?=\{)/g
  while ((m = opRe.exec(tex)) !== null) {
    const star = Boolean(m[1])
    const name = m[2]
    const bodyBrace = extractEscapedBraceContent(tex, opRe.lastIndex)
    if (!bodyBrace) continue
    opRe.lastIndex = bodyBrace.endIdx
    macros[name] = star ? `\\operatorname*{${bodyBrace.content}}` : `{\\operatorname{${bodyBrace.content}}}`
  }

  return macros
}

export function extractTexScriptMacrosFromHtml(html, macros = {}) {
  const text = String(html || '')
  TEX_SCRIPT_TAG_RE.lastIndex = 0
  let m
  while ((m = TEX_SCRIPT_TAG_RE.exec(text)) !== null) {
    const attrs = m[1] || ''
    if (!/(?:^|\s)type\s*=\s*(?:"text\/x-tex"|'text\/x-tex'|text\/x-tex(?=\s|$))/i.test(attrs)) continue
    parseTexMacroBlock(m[2], macros)
  }
  return macros
}

function isInsideRoot(candidatePath, rootDir) {
  const root = resolve(rootDir)
  const resolved = resolve(candidatePath)
  return resolved === root || resolved.startsWith(root + sep)
}

function collectIncludeInHeaderEntries(node, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) collectIncludeInHeaderEntries(item, out)
    return out
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === 'include-in-header') {
      const items = Array.isArray(value) ? value : [value]
      for (const item of items) {
        if (typeof item === 'string') {
          out.push(item.includes('<script') ? { text: item } : { file: item })
        } else if (item && typeof item === 'object') {
          if (typeof item.file === 'string') out.push({ file: item.file })
          if (typeof item.text === 'string') out.push({ text: item.text })
        }
      }
    } else if (value && typeof value === 'object') {
      collectIncludeInHeaderEntries(value, out)
    }
  }
  return out
}

async function readTextIfFile(filePath) {
  try {
    const info = await stat(filePath)
    if (!info.isFile()) return null
    return await readFile(filePath, 'utf8')
  } catch {
    return null
  }
}

async function processHeaderFile(filePath, rootDir, visited, macros) {
  if (!isInsideRoot(filePath, rootDir)) return
  const resolved = resolve(filePath)
  if (visited.has(resolved)) return
  visited.add(resolved)
  const content = await readTextIfFile(resolved)
  if (content === null) return
  const ext = extname(resolved).toLowerCase()
  if (ext === '.html' || ext === '.htm') {
    extractTexScriptMacrosFromHtml(content, macros)
  } else if (ext === '.tex' || ext === '.sty') {
    parseTexMacroBlock(content, macros)
  }
}

async function processYamlHeaderIncludes(yamlText, baseDir, rootDir, visited, macros) {
  let parsed = null
  try {
    parsed = YAML.parse(yamlText)
  } catch {
    return
  }
  const entries = collectIncludeInHeaderEntries(parsed)
  for (const entry of entries) {
    if (entry.text) extractTexScriptMacrosFromHtml(entry.text, macros)
    if (entry.file) {
      await processHeaderFile(resolve(baseDir, entry.file.trim()), rootDir, visited, macros)
    }
  }
}

async function listBuiltHtmlFiles(outDir, mainFile) {
  const candidates = []
  const seen = new Set()
  const add = (fullPath) => {
    const resolved = resolve(fullPath)
    if (seen.has(resolved)) return
    seen.add(resolved)
    candidates.push(resolved)
  }

  if (mainFile) {
    const htmlRel = String(mainFile).replace(/\.[^./\\]+$/, '.html')
    add(join(outDir, htmlRel))
  }
  add(join(outDir, 'index.html'))

  let entries = []
  try {
    entries = await readdir(outDir, { withFileTypes: true })
  } catch {
    return candidates
  }
  entries.sort((a, b) => a.name.localeCompare(b.name))

  for (const entry of entries) {
    if (entry.isFile() && /\.html?$/i.test(entry.name)) {
      add(join(outDir, entry.name))
    }
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (HTML_SKIP_DIRS.has(entry.name) || entry.name.endsWith('_files')) continue
    let subEntries = []
    try {
      subEntries = await readdir(join(outDir, entry.name), { withFileTypes: true })
    } catch {
      continue
    }
    subEntries.sort((a, b) => a.name.localeCompare(b.name))
    for (const sub of subEntries) {
      if (sub.isFile() && /\.html?$/i.test(sub.name)) {
        add(join(outDir, entry.name, sub.name))
      }
    }
  }
  return candidates
}

export async function extractQuartoProjectMacros({ srcDir, outDir, mainFile = null }) {
  const macros = {}
  const visited = new Set()

  if (srcDir) {
    const sharedDir = join(srcDir, 'shared')
    try {
      const sharedEntries = await readdir(sharedDir, { withFileTypes: true })
      sharedEntries.sort((a, b) => a.name.localeCompare(b.name))
      for (const entry of sharedEntries) {
        if (!entry.isFile()) continue
        if (!/\.(html?|tex|sty)$/i.test(entry.name)) continue
        await processHeaderFile(join(sharedDir, entry.name), srcDir, visited, macros)
      }
    } catch {
      // No shared/ directory in sourceDir.
    }

    const yamlConfigs = [
      join(srcDir, '_quarto.yml'),
      join(srcDir, '_quarto.yaml'),
      join(srcDir, '_metadata.yml'),
      join(srcDir, '_metadata.yaml'),
    ]
    if (mainFile) {
      const mainSubdir = dirname(String(mainFile))
      if (mainSubdir && mainSubdir !== '.') {
        yamlConfigs.push(
          join(srcDir, mainSubdir, '_metadata.yml'),
          join(srcDir, mainSubdir, '_metadata.yaml'),
        )
      }
    }
    for (const cfgPath of yamlConfigs) {
      if (!isInsideRoot(cfgPath, srcDir)) continue
      const content = await readTextIfFile(cfgPath)
      if (content !== null) {
        await processYamlHeaderIncludes(content, dirname(cfgPath), srcDir, visited, macros)
      }
    }

    if (mainFile) {
      const mainPath = join(srcDir, String(mainFile))
      if (isInsideRoot(mainPath, srcDir)) {
        const mainText = await readTextIfFile(mainPath)
        if (mainText !== null) {
          const ext = extname(mainPath).toLowerCase()
          if (ext === '.html' || ext === '.htm') {
            extractTexScriptMacrosFromHtml(mainText, macros)
          } else if (/\.(qmd|md|markdown|rmd)$/i.test(ext)) {
            const fmMatch = mainText.match(FRONTMATTER_RE)
            if (fmMatch) {
              await processYamlHeaderIncludes(fmMatch[1], dirname(mainPath), srcDir, visited, macros)
            }
            extractTexScriptMacrosFromHtml(mainText, macros)
          }
        }
      }
    }
  }

  if (Object.keys(macros).length === 0 && outDir) {
    const htmlFiles = await listBuiltHtmlFiles(outDir, mainFile)
    for (const htmlFile of htmlFiles) {
      const content = await readTextIfFile(htmlFile)
      if (content === null) continue
      extractTexScriptMacrosFromHtml(content, macros)
      if (Object.keys(macros).length > 0) break
    }
  }

  return macros
}
