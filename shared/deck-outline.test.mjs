import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {
  parseDeckOutline,
  formatDeckOutlineMarkdown,
  cleanInlineMarkdown,
} from './deck-outline.mjs'

test('cleanInlineMarkdown unwraps nested Pandoc spans and strips .step-cue while preserving LaTeX math', () => {
  const input = '[Rolls]{.step-cue} [For [$w = 1, y = 3$]{.groupb}, $P(Y_i \\in [0, 1]) = \\frac{1}{2}$ is [preserved]{#tag-1 .hl}]{.agent-new}'
  const seenIds = []
  const cleaned = cleanInlineMarkdown(input, { onSpanId: id => seenIds.push(id) })
  assert.equal(
    cleaned,
    'For $w = 1, y = 3$, $P(Y_i \\in [0, 1]) = \\frac{1}{2}$ is preserved'
  )
  assert.deepEqual(seenIds, ['tag-1'])
})

test('parseDeckOutline & formatDeckOutlineMarkdown respect all 5 depths, .fragment unwrapping, .r-stack frames, .library, .locked, and empty slides', () => {
  const qmd = `---
title: "Test Deck: Conditioning"
subtitle: "Why Two Designs Match"
format: tlda-revealjs
---

<!-- working-spec
Private author working spec that must never appear in outline text.
-->

# Section One {.locked}

## Coin Flip Slide {#coin-slide}

::: {.hidden}
\`\`\`{r}
#| label: hidden-setup
x <- 1:10
\`\`\`
:::

\`\`\`{r}
#| label: silent-setup
#| include: false
y <- 2 * x
\`\`\`

:::: {.columns}
::: {.column width="48%"}
::: {#po-table}
| $i$ | $Y_i(0)$ | $Y_i(1)$ |
|---|---|---|
| 1 | 2 | 5 |
| 2 | 4 | 4 |
:::
:::
::: {.column width="52%"}
:::: {.r-stack}
::: {#ask-state .fragment .fade-out data-fragment-index="0"}
What is the distribution of $\\hat\\Delta$?
:::
::: {#ans-state .fragment .fade-in data-fragment-index="0"}
$$\\mathbb{E}[\\hat\\Delta] = \\Delta$$
:::
::::
:::
::::

::: {.notes}
Emphasize that potential outcomes stay fixed while treatment flips.
:::

## Main Bullets Slide

::: {.fragment}
- First main beat with [highlighted]{.pollb} term {.fragment}
  - Second-level sub-bullet $\\alpha + \\beta$
    - Third-level detail only at depth 5
- Second main beat
:::

::: {style="text-align: center; margin-top: 1em;"}
Equal probability pins down the law.
:::

## Placeholder Slide

## Inline Cut Slide {.library}

- Old derivation kept for reference

# Cut Bank {.library}

## Banked Slide A

\`\`\`{r}
#| label: banked-plot
plot(1:5)
\`\`\`
`

  const slides = [
    { index: 0, indexh: 0, indexv: 0, id: 'title-slide', title: 'Test Deck: Conditioning', frames: 1, sourceKind: 'title-metadata' },
    { index: 1, indexh: 1, indexv: 0, id: 'section-one', title: 'Section One', frames: 1, sourceLine: 11, locked: true },
    { index: 2, indexh: 1, indexv: 1, id: 'coin-slide', title: 'Coin Flip Slide', frames: 2, sourceLine: 13, locked: true },
    { index: 3, indexh: 1, indexv: 2, id: 'main-bullets-slide', title: 'Main Bullets Slide', frames: 2, sourceLine: 55, locked: true },
    { index: 4, indexh: 1, indexv: 3, id: 'placeholder-slide', title: 'Placeholder Slide', frames: 1, sourceLine: 68, locked: true },
  ]

  const outline = parseDeckOutline({ source: qmd, slides, sourceFile: 'decks/test.qmd' })

  assert.equal(outline.title, 'Test Deck: Conditioning')
  assert.equal(outline.sections.length, 1, 'active sections exclude # Cut Bank {.library}')
  assert.equal(outline.sections[0].locked, true)
  assert.equal(outline.sections[0].slides.length, 3, 'active slides exclude ## Inline Cut Slide {.library}')
  assert.equal(outline.librarySlides.length, 2, 'both inline .library slide and # Cut Bank child slide land in librarySlides')

  const [coinSlide, bulletSlide, emptySlide] = outline.sections[0].slides

  // Locked inheritance & slide numbering
  assert.equal(coinSlide.locked, true)
  assert.equal(coinSlide.slideIndex, 2)
  assert.equal(coinSlide.slideNumber, 3)
  assert.equal(bulletSlide.locked, true)
  assert.equal(emptySlide.empty, true)

  // Setup chunks excluded from beats; table + 2 r-stack frames preserved
  assert.equal(coinSlide.backing.setupChunkCount, 2)
  assert.ok(coinSlide.backing.byId['po-table'])
  assert.ok(coinSlide.backing.byId['ask-state'])
  assert.ok(coinSlide.backing.byId['ans-state'])
  assert.equal(coinSlide.items.length, 3)
  assert.equal(coinSlide.items[0].kind, 'table')
  assert.equal(coinSlide.items[1].kind, 'r-stack-frame')
  assert.equal(coinSlide.items[2].kind, 'r-stack-frame')

  // Main Bullets Slide: .fragment unwrapped, centered block annotated [centered]
  assert.equal(bulletSlide.items.length, 3)
  assert.equal(bulletSlide.items[0].kind, 'bullet')
  assert.equal(bulletSlide.items[0].text, 'First main beat with highlighted term')
  assert.equal(bulletSlide.items[0].children.length, 1)
  assert.equal(bulletSlide.items[0].children[0].children.length, 1)
  assert.equal(bulletSlide.items[2].kind, 'centered')
  assert.equal(bulletSlide.items[2].tag, '[centered]')
})

test('parseDeckOutline expands synchronized multi-column .r-stack frames and formats depths 1..5 accurately', () => {
  const qmd = `---
title: "Sync Stack Deck"
---

# Designs

## Synchronized Walkthrough {#sync-walk}

:::: {.columns}
::: {.column width="50%"}
:::: {.r-stack}
::: {.fragment .fade-out data-fragment-index="0"}
\`\`\`{r}
#| label: fig-step-0
plot(0)
\`\`\`
:::
::: {.fragment .current-visible data-fragment-index="0"}
\`\`\`{r}
#| label: fig-step-1
plot(1)
\`\`\`
:::
::: {.fragment .fade-in data-fragment-index="1"}
\`\`\`{r}
#| label: fig-step-2
plot(2)
\`\`\`
:::
::::
:::
::: {.column width="50%"}
:::: {.r-stack}
::: {.fragment .fade-out data-fragment-index="0"}
- Draw the sample first
  - Hidden sub-bullet at depth 3
    - Deep detail at depth 5
:::
::: {.fragment .current-visible data-fragment-index="0"}
- Flip coins inside the sample
:::
::: {.fragment .fade-in data-fragment-index="1"}
- Compare marginal laws
:::
::::
:::
::::

::: {.notes}
Walk through all three frames slowly.
:::
`
  const outline = parseDeckOutline({ source: qmd })
  const slide = outline.sections[0].slides[0]
  assert.equal(slide.items.length, 3, 'two synchronized 3-step .r-stack columns merge into 3 frames, not 6')
  assert.deepEqual(
    slide.items.map(it => [it.tag, it.fragmentStep, it.frameItems.length]),
    [
      ['Frame 1', 0, 2],
      ['Frame 2', 1, 2],
      ['Frame 3', 2, 2],
    ]
  )

  const d1 = formatDeckOutlineMarkdown(outline, { depth: 1 })
  assert.match(d1, /# Designs \(L5\) — 1 slide/)
  assert.doesNotMatch(d1, /## Synchronized Walkthrough/)

  const d2 = formatDeckOutlineMarkdown(outline, { depth: 2 })
  assert.match(d2, /## Synchronized Walkthrough \(L7\)/)
  assert.doesNotMatch(d2, /\[Frame 1\]/)

  const d3 = formatDeckOutlineMarkdown(outline, { depth: 3 })
  assert.match(d3, /\[Frame 1\]/)
  assert.match(d3, /Draw the sample first/)
  assert.doesNotMatch(d3, /Hidden sub-bullet at depth 3/)
  assert.doesNotMatch(d3, /\[notes\]/)

  const d4 = formatDeckOutlineMarkdown(outline, { depth: 4 })
  assert.match(d4, /Hidden sub-bullet at depth 3/)
  assert.doesNotMatch(d4, /Deep detail at depth 5/)
  assert.doesNotMatch(d4, /\[notes\]/)

  const d5 = formatDeckOutlineMarkdown(outline, { depth: 5, showIds: true })
  assert.match(d5, /Deep detail at depth 5/)
  assert.match(d5, /\[notes\] Walk through all three frames slowly\./)
  assert.match(d5, /\{#sync-walk\}/)

  // Nested sub-bullet {#id} spans must also be indexed in slide.backing.byId
  const nestedIdOutline = parseDeckOutline({
    source: [
      '# Sec',
      '## Slide One {#s1}',
      '- Main claim',
      '  - [Sub-claim detail]{#sub-claim}',
      '[Standalone prose]{#prose-id}',
    ].join('\n'),
  })
  const s1 = nestedIdOutline.sections[0].slides[0]
  assert.equal(s1.backing.byId['sub-claim']?.kind, 'bullet')
  assert.equal(s1.backing.byId['sub-claim']?.summary, 'Sub-claim detail')
  assert.equal(s1.backing.byId['prose-id']?.kind, 'paragraph')
})

const REAL_COND_QMD = '/Users/skip/work/teaching/qtm285-materials/_projects/conditioning-nov12/decks/conditioning-nov12.qmd'
test('parseDeckOutline parses real 2806-line conditioning-nov12.qmd cleanly across all 5 depths', { skip: !fs.existsSync(REAL_COND_QMD) }, () => {
  const source = fs.readFileSync(REAL_COND_QMD, 'utf8')
  const outline = parseDeckOutline({ source, sourceFile: 'decks/conditioning-nov12.qmd' })

  assert.equal(outline.sections.length, 6)
  assert.equal(outline.sections[0].title, 'Randomizing Looks Like Sampling')

  // Coin Flip Randomization: hidden setup blocks excluded, table + 2 r-stack frames extracted
  const coinFlip = outline.sections[0].slides.find(s => s.title === 'Coin Flip Randomization')
  assert.ok(coinFlip)
  assert.ok(coinFlip.backing.setupChunkCount >= 1)
  const coinFrames = coinFlip.items.filter(it => it.kind === 'r-stack-frame')
  assert.equal(coinFrames.length, 2)
  assert.deepEqual(coinFrames.map(f => f.fragmentStep), [0, 1])

  // Randomizing a Sample: 7 synchronized .r-stack frames (steps 0..6)
  const allSlides = outline.sections.flatMap(sec => sec.slides)
  const randSample = allSlides.find(s => s.title === 'Randomizing a Sample')
  assert.ok(randSample)
  const randFrames = randSample.items.filter(it => it.kind === 'r-stack-frame')
  assert.equal(randFrames.length, 7)
  assert.deepEqual(randFrames.map(f => f.fragmentStep), [0, 1, 2, 3, 4, 5, 6])

  // Every depth 1..5 formats non-empty clean markdown without leaking HTML comments
  for (const depth of [1, 2, 3, 4, 5]) {
    const md = formatDeckOutlineMarkdown(outline, { depth })
    assert.ok(md.length > 100)
    assert.doesNotMatch(md, /<!--/)
  }
})
