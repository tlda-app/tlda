/**
 * The tool classification must not drift from the tool definitions.
 *
 * shared/agent-mode-tools.mjs is a DERIVATION of the `mutates` field each tlda
 * MCP tool carries on its own definition. The enforcing hook reads the
 * derivation, because a short-lived hook process must not import the MCP server
 * to ask it a question. This test is what makes that acceptable instead of a
 * second source of truth: it parses both definition files and fails if the two
 * disagree in either direction.
 *
 * It is a real-surface check rather than a unit test of a helper: it reads the
 * shipped files, so it fails when someone adds a tool and forgets the field.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { TOOL_MUTATION_CLASS } from '../shared/agent-mode-tools.mjs'
import { classifyTool } from '../shared/agent-mode.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEFINITION_FILES = ['mcp-server/index.mjs', 'mcp-server/fleet-tools.mjs']
const VALID = new Set(['no', 'yes', 'conditional'])

// Tool definitions are `name: '<tool>',` followed by `mutates: '<class>',` —
// the server's own name (`name: 'tlda'`) has no mutates line after it, which is
// how a non-tool is told apart from a tool that is missing its field.
function definedTools() {
  const found = new Map()
  for (const rel of DEFINITION_FILES) {
    const lines = fs.readFileSync(path.join(ROOT, rel), 'utf8').split('\n')
    for (let i = 0; i < lines.length; i += 1) {
      const name = lines[i].match(/^\s*name: '([A-Za-z_][A-Za-z0-9_-]*)',$/)
      if (!name) continue
      const next = lines[i + 1]?.match(/^\s*mutates: '([a-z]+)',$/)
      if (!next) continue
      found.set(name[1], { mutates: next[1], file: rel, line: i + 1 })
    }
  }
  return found
}

test('every tool definition carrying a mutates field appears in the derived map, with the same value', () => {
  const defined = definedTools()
  assert.ok(defined.size > 0, 'parsed no tool definitions at all — the anchor has decayed, which would make every assertion below vacuous')
  for (const [name, row] of defined) {
    assert.ok(
      Object.hasOwn(TOOL_MUTATION_CLASS, name),
      `${row.file}:${row.line} defines tool "${name}" with mutates: '${row.mutates}', but shared/agent-mode-tools.mjs has no row for it. The hook would deny it in every mode. Add it.`,
    )
    assert.equal(
      TOOL_MUTATION_CLASS[name], row.mutates,
      `tool "${name}" is mutates: '${row.mutates}' at ${row.file}:${row.line} but '${TOOL_MUTATION_CLASS[name]}' in the derived map`,
    )
  }
})

test('every row in the derived map corresponds to a real tool definition', () => {
  const defined = definedTools()
  for (const name of Object.keys(TOOL_MUTATION_CLASS)) {
    assert.ok(
      defined.has(name),
      `shared/agent-mode-tools.mjs classifies "${name}", but no tool definition in ${DEFINITION_FILES.join(' or ')} carries that name with a mutates field. Either the tool was removed or the name is misspelled.`,
    )
  }
})

test('every classification is one of the three recognised values', () => {
  for (const [name, value] of Object.entries(TOOL_MUTATION_CLASS)) {
    assert.ok(VALID.has(value), `tool "${name}" has mutates: ${JSON.stringify(value)}, which is not one of ${[...VALID].join(', ')}`)
  }
})

test('an unclassified tool denies rather than defaulting to allowed', () => {
  // The fail-closed property, asserted directly: this is what protects a newly
  // added tool that nobody classified.
  const verdict = classifyTool('mcp__tlda__a_tool_nobody_classified', {})
  assert.equal(verdict.class, 'unknown')
})

test('the count matches, so neither file was silently skipped', () => {
  // A positive control for the parser: if an anchor changes shape, definedTools
  // returns fewer rows and the per-tool loops above pass vacuously for the ones
  // that vanished. This is the assertion that catches that.
  const defined = definedTools()
  assert.equal(
    defined.size, Object.keys(TOOL_MUTATION_CLASS).length,
    `parsed ${defined.size} tool definitions but the derived map has ${Object.keys(TOOL_MUTATION_CLASS).length} rows`,
  )
})
