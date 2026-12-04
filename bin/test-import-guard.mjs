#!/usr/bin/env node
// A test whose imports no longer resolve reports nothing at all.
//
// bin/agent-route-spawn-contract-test.mjs imported server/lib/agent-route-events.mjs,
// which was deleted on 2026-07-28 in 38f49a8b6. It did not fail — it could not
// start, and a test that cannot start is indistinguishable from a test that
// passes. It was the contract test for the exact surface that then broke, and it
// was silent for eleven days while an agent Skip needed became unreanimatable.
// That stale import was repaired in 2b30da39a; the incident remains the reason
// this guard exists.
//
// Static on purpose. Importing a test file runs it, and these spawn agents and
// hit the server; a guard must not have side effects. Resolving the relative
// imports is enough to catch the whole class — a test rotted into non-existence
// by a deletion elsewhere.
//
// This does NOT check that tests pass, or that anything runs them. That is the
// suite runner's job, and the two used to disagree about which files even
// existed: this guard carried its own copy of the runner's directory allowlist
// and extension pattern, so it was blind to the same 125 tracked test files the
// runner could not see. A guard against silence that shares the silent set is
// not a second opinion. It now asks bin/lib/discover-tests.mjs, so there is one
// answer to what a test is.

import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'

import { ROOT, discoverTests } from './lib/discover-tests.mjs'

const files = discoverTests().map((file) => path.join(ROOT, file))

const broken = []
for (const file of files) {
  const src = fs.readFileSync(file, 'utf8')
  const ast = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, false)
  for (const statement of ast.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue
    const spec = statement.moduleSpecifier.text
    if (!spec.startsWith('.')) continue
    const target = path.resolve(path.dirname(file), spec)
    // Every extension discovery now admits, plus the directory-index form.
    // Resolving fewer than the runner runs would report a working import as
    // broken: the .mts and .tsx tests the old allowlist hid import siblings
    // with those extensions.
    const candidates = [
      target,
      ...['.mjs', '.cjs', '.js', '.ts', '.mts', '.cts', '.tsx', '.jsx'].map((ext) => target + ext),
      ...['index.mjs', 'index.js', 'index.ts', 'index.tsx'].map((name) => path.join(target, name)),
    ]
    if (!candidates.some(c => fs.existsSync(c))) {
      broken.push(`${path.relative(ROOT, file)} imports ${spec}, which does not exist`)
    }
  }
}

if (broken.length) {
  console.error('Test files that cannot load:')
  for (const line of broken) console.error('  ' + line)
  console.error(`\n${broken.length} test file import(s) unresolvable. A test that cannot start reports nothing.`)
  process.exit(1)
}
console.log(`test-import-guard: ${files.length} test files, all relative imports resolve`)
