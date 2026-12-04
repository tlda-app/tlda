// A staged publication never carries a homework handout with a solution in it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { patchStagedTreeForDestination } from './publish-copy.mjs'

const SOLUTION = '<div class="callout callout-style-simple callout-solution no-icon callout-titled"><p>answer</p></div>'

function stage(files) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-stage-leak-'))
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true })
    writeFileSync(join(root, rel), content)
  }
  return root
}

// Past the page check the staging needs a destination; a missing one is the
// next refusal, and it is not the leak refusal.
const patch = staging => patchStagedTreeForDestination({ staging, distDir: join(staging, 'no-dist'), configDir: join(staging, 'no-config') })

test('a leaked solution in a staged homework handout refuses the publication', async () => {
  const staging = stage({
    'static/book/page-info.json': JSON.stringify([{ file: 'homework/hw.html', source: { file: 'homework/hw.qmd' } }]),
    'static/book/homework/hw.html': `<html><body>${SOLUTION}</body></html>`,
  })
  try {
    await assert.rejects(patch(staging), /static\/book\/homework\/hw\.html: the homework handout contains a solution block/)
  } finally { rmSync(staging, { recursive: true, force: true }) }
})

test('declared solution pages, chapters that show their solutions and the setup tutorial are not leaks', async () => {
  const staging = stage({
    'static/book/page-info.json': JSON.stringify([
      { file: 'homework/hw.html', source: { file: 'homework/hw.qmd' } },
      { file: 'homework/hw-key.html', variant: 'solutions', source: { file: 'homework/hw.qmd' } },
    ]),
    'static/book/homework/hw.html': '<html><body><p>Exercise 1</p></body></html>',
    'static/book/homework/hw-key.html': `<html><body>${SOLUTION}</body></html>`,
    'static/book/homework/hw-solutions.html': `<html><body>${SOLUTION}</body></html>`,
    'static/book/homework/homework-setup.html': `<html><body>${SOLUTION}</body></html>`,
    'static/book/chapters/ch.html': `<html><body>${SOLUTION}</body></html>`,
  })
  try {
    await assert.rejects(patch(staging), error => !/solution block/.test(error.message))
  } finally { rmSync(staging, { recursive: true, force: true }) }
})

// Skip's ruling of 2026-09-19 keeps certain older handouts published with
// their solutions, recorded in the course's `publish-allow-solutions.txt`.
// Its paths are relative to `static/`, as the course's own gate reads them.
const ALLOWLIST = [
  '# Published chapters allowed to carry worked solutions.',
  '',
  'book/homework/homework-markov-chebyshev.html   # older homework',
  '',
].join('\n')

test('an allowlisted handout may carry its solutions', async () => {
  const staging = stage({
    'publish-allow-solutions.txt': ALLOWLIST,
    'static/book/homework/homework-markov-chebyshev.html': `<html><body>${SOLUTION}</body></html>`,
  })
  try {
    await assert.rejects(patch(staging), error => !/solution block/.test(error.message))
  } finally { rmSync(staging, { recursive: true, force: true }) }
})

test('a handout the allowlist does not name is still refused', async () => {
  const staging = stage({
    'publish-allow-solutions.txt': ALLOWLIST,
    'static/book/homework/homework-markov-chebyshev.html': `<html><body>${SOLUTION}</body></html>`,
    'static/book/homework/homework-comparing-estimators.html': `<html><body>${SOLUTION}</body></html>`,
  })
  try {
    await assert.rejects(patch(staging), /static\/book\/homework\/homework-comparing-estimators\.html: the homework handout contains a solution block/)
  } finally { rmSync(staging, { recursive: true, force: true }) }
})

test('an allowlist entry names the page under static/ and no other', async () => {
  const staging = stage({
    'publish-allow-solutions.txt': ALLOWLIST,
    'book/homework/homework-markov-chebyshev.html': `<html><body>${SOLUTION}</body></html>`,
  })
  try {
    await assert.rejects(patch(staging), /^Error: book\/homework\/homework-markov-chebyshev\.html: the homework handout contains a solution block/)
  } finally { rmSync(staging, { recursive: true, force: true }) }
})
