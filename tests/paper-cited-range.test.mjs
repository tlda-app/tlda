// The reader refuses a cited Lean range that runs past its file, as staging
// does (tests/paper-snapshot.test.mjs). The check is the one the reader's card
// opener throws on; a final newline ends the last line rather than starting one.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import ts from 'typescript'

const require = createRequire(import.meta.url)
const code = ts.transpileModule(readFileSync(new URL('../src/classroom/paperSource.ts', import.meta.url), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
}).outputText
const paperSource = {}
new Function('exports', 'require', code)(paperSource, id => id === '../pageSource' ? { FILES_BASE: '', fetchManifest: async () => ({}) } : require(id))
const { citedRangeFault } = paperSource

const path = 'checks/main/reading.lean'
const threeLines = 'import Mathlib\ntheorem t : True := trivial\n-- end\n'

test('a cited range inside the file is shown as exact', () => {
  assert.equal(citedRangeFault({ path, startLine: 1, endLine: 3 }, threeLines), null, 'the last line of a file ending in a newline')
  assert.equal(citedRangeFault({ path, startLine: 2, endLine: 2 }, threeLines), null)
  assert.equal(citedRangeFault({ path, startLine: 1, endLine: 3 }, threeLines.slice(0, -1)), null, 'the same file without its final newline')
})

test('a cited range past the file, or malformed, is refused with the file\'s real length', () => {
  assert.equal(citedRangeFault({ path, startLine: 1, endLine: 4 }, threeLines),
    'The paper cites lines 1–4 of checks/main/reading.lean, which has 3 lines; the citation is not shown as exact.',
    'one past a final newline: the off-by-one the old parser produced')
  assert.match(citedRangeFault({ path, startLine: 0, endLine: 2 }, threeLines), /lines 0–2 .* has 3 lines/)
  assert.match(citedRangeFault({ path, startLine: 3, endLine: 2 }, threeLines), /lines 3–2 .* has 3 lines/)
})
