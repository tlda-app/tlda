import { readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { scanTexDependencyClosure } from './tex-deps.mjs'
import { THEOREM_REF_TYPES } from './doc-refs.mjs'

// A label is an arbitrary identifier. Its spelling does not determine the
// environment it labels; shared theorem counters do not determine that either.
// The TeX a root reaches, comments removed.
function texSources(texPath, sourceRoot) {
  const files = scanTexDependencyClosure(relative(sourceRoot, texPath), sourceRoot).tex
  return files.map(file => readFileSync(join(sourceRoot, file), 'utf8')
    .replace(/(^|[^\\])%.*$/gm, '$1'))
}

export function sourceLabelTypes(texPath, sourceRoot = dirname(texPath)) {
  return declaredLabelTypes(texSources(texPath, sourceRoot))
}

export function sourceLabelNames(texPath, sourceRoot = dirname(texPath)) {
  return declaredLabelNames(texSources(texPath, sourceRoot))
}

const OTHER_LABEL_OWNERS = new Set(['equation', 'align', 'alignat', 'gather', 'multline', 'flalign', 'eqnarray',
  'figure', 'subfigure', 'table', 'subtable', 'enumerate', 'description'])
const NEWTHEOREM = /\\newtheorem\*?\s*\{([^}]+)\}\s*(?:\[[^\]]*\]\s*)?\{([^}]+)\}/g

// Each label's printed environment name, as the paper's own \newtheorem
// declares it: "Proposition" for a label inside \begin{proposition} after
// \newtheorem{proposition}[theorem]{Proposition}, whatever counter it shares.
// Only a plain-text name is taken; a label outside any declared theorem
// environment has none.
export function declaredLabelNames(sources) {
  const printed = new Map()
  for (const source of sources) {
    for (const match of source.matchAll(NEWTHEOREM)) {
      const name = match[2].trim()
      if (/^\p{L}[\p{L} .'-]*$/u.test(name)) printed.set(match[1].trim(), name)
      else printed.delete(match[1].trim())
    }
  }
  const names = new Map()
  for (const source of sources) {
    const stack = []
    for (const match of source.matchAll(/\\(begin|end|label)\s*\{([^}]+)\}/g)) {
      const [, command, value] = match
      if (command === 'begin') stack.push(value)
      else if (command === 'end') {
        const index = stack.lastIndexOf(value)
        if (index >= 0) stack.length = index
      } else {
        // The label belongs to its innermost labelling environment: an
        // equation, float or list item inside a proposition is not the
        // proposition.
        const environment = stack.findLast(name => printed.has(name) || OTHER_LABEL_OWNERS.has(name.replace(/\*$/, '')))
        if (printed.has(environment)) names.set(value, printed.get(environment))
      }
    }
  }
  return names
}

export function declaredLabelTypes(sources) {
  const environments = new Map(THEOREM_REF_TYPES.flatMap(row =>
    [...new Set([row.envType, ...row.names, ...row.types])].map(name => [name, row.envType])))
  for (const name of ['equation', 'align', 'alignat', 'gather', 'multline', 'flalign']) {
    environments.set(name, 'equation')
    environments.set(`${name}*`, 'equation')
  }
  for (const source of sources) {
    for (const match of source.matchAll(NEWTHEOREM)) {
      const row = THEOREM_REF_TYPES.find(row => row.envType === match[2].trim().toLowerCase())
      // Unknown display names must not inherit an unrelated built-in alias.
      if (row) environments.set(match[1], row.envType)
      else environments.delete(match[1])
    }
  }
  const types = new Map()
  for (const source of sources) {
    const stack = []
    for (const match of source.matchAll(/\\(begin|end|label)\s*\{([^}]+)\}/g)) {
      const [, command, value] = match
      if (command === 'begin') stack.push(value)
      else if (command === 'end') {
        const index = stack.lastIndexOf(value)
        if (index >= 0) stack.length = index
      } else {
        const environment = stack.findLast(name => environments.has(name))
        if (environment) types.set(value, environments.get(environment))
      }
    }
  }
  return types
}

export function labelIndexType(label, declaredTypes) {
  const type = declaredTypes.get(label)
  if (type === 'equation') return 'eq'
  const row = THEOREM_REF_TYPES.find(row => row.envType === type)
  return row?.types[0] || (label.includes(':') ? label.split(':')[0] : 'label')
}
