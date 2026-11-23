import { readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { scanTexDependencyClosure } from './tex-deps.mjs'
import { THEOREM_REF_TYPES } from './doc-refs.mjs'

// A label is an arbitrary identifier. Its spelling does not determine the
// environment it labels; shared theorem counters do not determine that either.
export function sourceLabelTypes(texPath, sourceRoot = dirname(texPath)) {
  const files = scanTexDependencyClosure(relative(sourceRoot, texPath), sourceRoot).tex
  const sources = files.map(file => readFileSync(join(sourceRoot, file), 'utf8')
    .replace(/(^|[^\\])%.*$/gm, '$1'))
  return declaredLabelTypes(sources)
}

export function declaredLabelTypes(sources) {
  const environments = new Map(THEOREM_REF_TYPES.flatMap(row =>
    [...new Set([row.envType, ...row.names, ...row.types])].map(name => [name, row.envType])))
  for (const name of ['equation', 'align', 'alignat', 'gather', 'multline', 'flalign']) {
    environments.set(name, 'equation')
    environments.set(`${name}*`, 'equation')
  }
  for (const source of sources) {
    for (const match of source.matchAll(/\\newtheorem\*?\s*\{([^}]+)\}\s*(?:\[[^\]]*\]\s*)?\{([^}]+)\}/g)) {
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
