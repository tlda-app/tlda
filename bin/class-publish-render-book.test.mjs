// A failed book render reports what the render said. The publisher's log is
// the only record a class seat has, and it used to carry only
// "quarto render … exited 1" while the cause scrolled past above it.
import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const WRAPPER = join(dirname(fileURLToPath(import.meta.url)), 'class-publish-render-book.mjs')

function book(t) {
  const dir = mkdtempSync(join(tmpdir(), 'render-book-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, '_quarto.yml'), 'project:\n  type: book\nbook:\n  chapters:\n    - index.qmd\n')
  writeFileSync(join(dir, 'index.qmd'), '# Index\n')
  const plan = join(dir, 'plan.json')
  writeFileSync(plan, JSON.stringify({ sourcePaths: {} }))
  return { dir, plan }
}

const run = (dir, plan, script) => spawnSync(process.execPath,
  [WRAPPER, dir, plan, 'index.qmd', '--', process.execPath, '-e', script], { encoding: 'utf8' })

test('a failed render carries its stderr and stdout tails, what ran, and where', t => {
  const { dir, plan } = book(t)
  const result = run(dir, plan, "console.log('UNDEFINED: \\\\model in chapters/x.qmd'); console.error('ERROR: pre-render script failed'); process.exit(3)")
  assert.equal(result.status, 1)
  const message = result.stderr.slice(result.stderr.indexOf('class-publish-render-book:'))
  assert.match(message, /exited 3 in /)
  assert.ok(message.includes(dir))
  assert.match(message, /started \d{4}-\d\d-\d\dT[\d:.]+Z, ended \d{4}-\d\d-\d\dT[\d:.]+Z/)
  assert.match(message, /--- last stderr ---\nERROR: pre-render script failed/)
  assert.match(message, /--- last stdout ---\nUNDEFINED: \\model in chapters\/x\.qmd/)
  // The output still streams live, as before.
  assert.match(result.stdout, /UNDEFINED: \\model/)
})

test('a successful render passes its output through and exits 0', t => {
  const { dir, plan } = book(t)
  const result = run(dir, plan, "console.log('Output created: _book/index.html')")
  assert.equal(result.status, 0)
  assert.match(result.stdout, /Output created/)
  assert.doesNotMatch(result.stderr, /class-publish-render-book:/)
})
