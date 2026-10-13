import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const serverDir = fileURLToPath(new URL('..', import.meta.url))
const declared = new Set(Object.keys(JSON.parse(readFileSync(join(serverDir, 'package.json'), 'utf8')).dependencies || {}))
const builtins = new Set(builtinModules)

function* sourceFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) yield* sourceFiles(path)
    else if (entry.name.endsWith('.mjs') && !entry.name.endsWith('.test.mjs')) yield path
  }
}

function barePackages(source) {
  const packages = new Set()
  const pattern = /^[ \t]*(?:import|export)[^\n'"]*?from\s*['"]([^'"]+)['"]|^[ \t]*import\s*['"]([^'"]+)['"]|^[ \t]*import\s*\(\s*['"]([^'"]+)['"]\s*\)/gm
  for (const match of source.matchAll(pattern)) {
    const specifier = match[1] || match[2] || match[3]
    if (!specifier || specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('node:')) continue
    packages.add(specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0])
  }
  return packages
}

test('every bare import on the server boot path is declared in server/package.json', () => {
  const undeclared = []
  for (const file of sourceFiles(serverDir)) {
    for (const name of barePackages(readFileSync(file, 'utf8'))) {
      if (!builtins.has(name) && !declared.has(name)) undeclared.push(`${name} (imported by ${file.slice(serverDir.length)})`)
    }
  }
  assert.deepEqual(undeclared.sort(), [])
})
