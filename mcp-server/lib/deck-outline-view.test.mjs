import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { VIEW_TOOL } from './document-tools.mjs'
import { withOutputOption, withToolOutput } from './tool-output.mjs'
import { createDocumentReader } from './document-reader.mjs'

const SAMPLE_QMD = `---
title: "Conditioning Outline Fixture"
---

# Randomizing Looks Like Sampling {.locked}

## Coin Flip Randomization {#coin-flip}

:::: {.r-stack}
::: {.fragment .fade-out data-fragment-index="0"}
- Initial prompt on $\\hat\\Delta$
  - Sub-bullet detail on variance
    - Deep derivation step
:::
::: {.fragment .fade-in data-fragment-index="0"}
$$\\mathbb{E}[\\hat\\Delta] = \\Delta$$
:::
::::

::: {.notes}
Walk the table row by row.
:::

# Appendix {.library}

## Extra Proof

- Saved for later
`

function createMockReader() {
  const calls = []
  const reader = createDocumentReader({
    serverFetch: async (url) => {
      calls.push(url)
      if (url === '/api/projects/cond-deck?include=page-info') {
        return {
          format: 'quarto',
          sourceRevision: 'a1b2c3d4',
          pageInfo: [
            {
              file: 'decks/cond.html',
              variant: 'slides',
              source: { file: 'decks/cond.qmd' },
              build: { buildId: 'b-1', sourceRevision: 'a1b2c3d4' },
              slides: [
                { index: 0, indexh: 0, indexv: 0, id: 'title-slide', title: 'Conditioning Outline Fixture', frames: 1, sourceKind: 'title-metadata' },
                { index: 1, indexh: 1, indexv: 0, id: 'randomizing-looks-like-sampling', title: 'Randomizing Looks Like Sampling', frames: 1, sourceLine: 5, locked: true },
                { index: 2, indexh: 1, indexv: 1, id: 'coin-flip', title: 'Coin Flip Randomization', frames: 2, sourceLine: 7, locked: true },
              ],
            },
          ],
        }
      }
      if (url === '/api/projects/cond-deck/source/decks%2Fcond.qmd') {
        return SAMPLE_QMD
      }
      if (url === '/api/projects/cond-deck/history/shadow/source?version=9876543&file=decks%2Fcond.qmd') {
        return { version: '9876543210abcdef', content: '# Old Section\n\n## Old Slide\n\n- Old beat\n' }
      }
      if (url === '/api/projects/chapter-only?include=page-info') {
        return {
          format: 'quarto',
          pageInfo: [{ file: 'chapters/ch1.html', variant: 'page', source: { file: 'chapters/ch1.qmd' } }],
        }
      }
      throw new Error(`unexpected URL: ${url}`)
    },
  })
  return { reader, calls }
}

test('VIEW_TOOL advertises outline (boolean) and depth (integer 1..5)', () => {
  const tool = withOutputOption(VIEW_TOOL)
  assert.equal(tool.inputSchema.properties.outline.type, 'boolean')
  assert.equal(tool.inputSchema.properties.depth.type, 'integer')
  assert.equal(tool.inputSchema.properties.depth.minimum, 1)
  assert.equal(tool.inputSchema.properties.depth.maximum, 5)
  assert.equal(tool.inputSchema.properties.output.type, 'string')
})

test('runDeckOutline returns synchronous multi-resolution outline across depths 1..5 without fetching rendered HTML or launching a browser', async () => {
  const { reader, calls } = createMockReader()

  // Default depth = 3
  const d3 = await reader.runDeckOutline({ project: 'cond-deck', outline: true })
  assert.ok(!d3.isError, JSON.stringify(d3))
  const text3 = d3.content[0].text
  assert.match(text3, /^Deck outline: cond-deck \(decks\/cond\.qmd\) · revision a1b2c3d4 · depth 3\/5 · 1 section, 1 slide, 1 library, 1 locked/)
  assert.match(text3, /## Coin Flip Randomization \{\.locked\} \(Slide 3, L7\)/)
  assert.match(text3, /\[Frame 1\]/)
  assert.match(text3, /Initial prompt on \$\\hat\\Delta\$/)
  assert.doesNotMatch(text3, /Sub-bullet detail on variance/)
  assert.doesNotMatch(text3, /\[notes\]/)
  assert.match(text3, /Library \/ Unplaced \(1 slides\):/)
  assert.equal(calls.some(u => u.endsWith('.html')), false, 'must not download rendered deck HTML for outline')

  // Depth 1 (sections only)
  const d1 = await reader.runDeckOutline({ project: 'cond-deck', outline: true, depth: 1 })
  assert.match(d1.content[0].text, /# Randomizing Looks Like Sampling \{\.locked\} \(L5\) — 1 slide/)
  assert.doesNotMatch(d1.content[0].text, /## Coin Flip Randomization/)

  // Depth 4 (adds sub-bullets)
  const d4 = await reader.runDeckOutline({ project: 'cond-deck', outline: true, depth: 4 })
  assert.match(d4.content[0].text, /Sub-bullet detail on variance/)
  assert.doesNotMatch(d4.content[0].text, /Deep derivation step/)

  // Depth 5 (adds deep bullets + speaker notes)
  const d5 = await reader.runDeckOutline({ project: 'cond-deck', outline: true, depth: 5 })
  assert.match(d5.content[0].text, /Deep derivation step/)
  assert.match(d5.content[0].text, /\[notes\] Walk the table row by row\./)
})

test('runDeckOutline supports historical version snapshots and validates depth and non-deck projects', async () => {
  const { reader } = createMockReader()

  const hist = await reader.runDeckOutline({ project: 'cond-deck', outline: true, version: '9876543' })
  assert.ok(!hist.isError)
  assert.match(hist.content[0].text, /revision version 9876543/)
  assert.match(hist.content[0].text, /## Old Slide/)

  const badDepth = await reader.runDeckOutline({ project: 'cond-deck', outline: true, depth: 9 })
  assert.equal(badDepth.isError, true)
  assert.match(badDepth.content[0].text, /depth must be an integer 1\.\.5/)

  const nonDeck = await reader.runDeckOutline({ project: 'chapter-only', outline: true })
  assert.equal(nonDeck.isError, true)
  assert.match(nonDeck.content[0].text, /has no slides deck page/)
})

test('withToolOutput writes view(outline: true, output) synchronously to disk rather than deferring to a mailbox', async () => {
  const { reader } = createMockReader()
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-outline-out-'))
  try {
    const outPath = path.join(tmpDir, 'outline.md')
    const handler = withToolOutput(async (req) => {
      assert.equal(req.params.arguments.output, undefined, 'synchronous outline mode strips output before handler and writes result directly')
      return reader.runDeckOutline(req.params.arguments)
    })
    const res = await handler({
      params: { name: 'view', arguments: { project: 'cond-deck', outline: true, depth: 3, output: outPath } },
    })
    assert.ok(!res.isError)
    assert.equal(res.content[0].text, outPath)
    assert.match(fs.readFileSync(outPath, 'utf8'), /## Coin Flip Randomization/)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('view(outline: true, showIds: true) gives the editable outline with a stable id on every line', async () => {
  const tool = withOutputOption(VIEW_TOOL)
  assert.equal(tool.inputSchema.properties.showIds.type, 'boolean')
  const { reader } = createMockReader()
  const res = await reader.runDeckOutline({ project: 'cond-deck', outline: true, depth: 3, showIds: true })
  assert.ok(!res.isError, JSON.stringify(res))
  const [header, ...rest] = res.content[0].text.split('\n')
  assert.match(header, /depth 3\/5 · .* · ids$/)
  const body = rest.join('\n').trim()
  assert.equal(body, [
    '# Randomizing Looks Like Sampling {#randomizing-looks-like-sampling .locked}',
    '',
    '## Coin Flip Randomization {#coin-flip}',
    '- [Frame 1] Initial prompt on $\\hat\\Delta$ {#coin-flip:1}',
    '- [Frame 2] [display] $$\\mathbb{E}[\\hat\\Delta] = \\Delta$$ {#coin-flip:2}',
    '',
    '# Appendix {#appendix .library}',
    '',
    '## Extra Proof {#extra-proof}',
    '- Saved for later {#extra-proof:1}',
  ].join('\n'))
  assert.doesNotMatch(body, /\(Slide \d+|\(L\d+\)/)
})
