import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const execFileAsync = promisify(execFile)
const CLI = join(dirname(fileURLToPath(import.meta.url)), 'tlda.mjs')

// A project sub must be in PROJECT_SUBS for the noun splice to route it;
// without that, `tlda project clear-cache` prints the project help instead
// of dispatching. This pins the routing end to end through argv.
test('project clear-cache --help prints the clear-cache usage, not project help', async () => {
  const { stdout } = await execFileAsync(process.execPath, [CLI, 'project', 'clear-cache', '--help'])
  assert.ok(
    stdout.startsWith('tlda project clear-cache <name>'),
    `expected clear-cache usage, got: ${JSON.stringify(stdout.slice(0, 120))}`,
  )
})

test('bare project clear-cache reaches the handler (linked-here exit, not project help)', async () => {
  // Run unlinked: no positional, cwd outside any linked checkout.
  const error = await execFileAsync(process.execPath, [CLI, 'project', 'clear-cache'], { cwd: '/tmp' })
    .then(() => null, (e) => e)
  assert.ok(error, 'expected a nonzero exit outside a linked checkout')
  assert.equal(error.code, 1)
  const combined = `${error.stdout || ''}${error.stderr || ''}`
  assert.ok(
    combined.includes('tlda project clear-cache <name>'),
    `expected clear-cache usage in output, got: ${JSON.stringify(combined.slice(0, 200))}`,
  )
})
