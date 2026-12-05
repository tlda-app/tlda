import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {
  parseDeckOutline,
  formatDeckOutlineMarkdown,
  formatEditableDeckOutline,
  formatEditableDeckOutlineEntry,
  previewDeckOutlineEdits,
  applyDeckOutlineEdits,
  deckOutlineExternalRefs,
  setDeckEntryLibrary,
  commitDeckOutlineSource,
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
  // A labelled cue's words are text; its label, like an unlabelled cue, is not.
  assert.equal(
    cleanInlineMarkdown('Now we make the [calls.]{.step-cue data-label="Make the calls"} []{.step-cue data-label="Draw again"}[Flip coins]{.step-cue}'),
    'Now we make the calls.'
  )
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
for (const newline of ['\n', '\r\n']) {
  test(`comment blanking preserves source lines and fenced code (${JSON.stringify(newline)})`, () => {
    const lines = ['# Section', '<!-- 🦉 hidden', '## False', '-->',
      '## Real {#real}', '- Before <!-- hidden --> after',
      '```{python}', 'x = "<!-- literal -->"', '```',
      '~~~{python}', 'y = "<!-- another -->"', '~~~~',
      '<!-- tail -->', '## Last {#last}', '- End']
    const source = lines.join(newline)
    const outline = parseDeckOutline({ source })
    assert.equal(outline.source, source, 'the editable source is never blanked')
    const slides = outline.sections[0].slides
    assert.deepEqual(slides.map(s => [s.id, s.sourceLine, s.endLine]), [['real', 5, 13], ['last', 14, 15]])
    assert.deepEqual(slides[0].items.map(i => [i.kind, i.sourceLine, i.endLine]),
      [['bullet', 6, 6], ['figure', 7, 9], ['figure', 10, 12]])
    assert.equal(slides[0].items[0].text, 'Before after')
    assert.equal(slides[0].rawSource, lines.slice(4, 13).join('\n'))
  })
}

for (const fence of ['```', '~~~~']) {
  test(`comment opening inside ${fence} does not consume headings beyond the fence`, () => {
    const source = ['# Section', fence, '<!-- literal opening', fence,
      '## Visible {#visible}', '- Still visible', '-->',
      '<!-- outside', '## Hidden', '-->', '## Final {#final}'].join('\n')
    const slides = parseDeckOutline({ source }).sections[0].slides
    assert.deepEqual(slides.map(s => [s.id, s.sourceLine]), [['visible', 5], ['final', 11]])
  })
}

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

// ---------------------------------------------------------------------------
// Editable outline: id-keyed reconstruction
// ---------------------------------------------------------------------------

const EDIT_DECK = `---
title: "Edit Deck"
format: tlda-revealjs
---

\`\`\`{r}
#| include: false
source('setup.R')
\`\`\`

# Opening {#opening}

## First Slide {#first-slide}

- Alpha beat {.fragment}
  - alpha detail one
  - alpha detail two
    - alpha deep detail
- Beta beat
  - beta detail

\`\`\`{r}
#| label: fig-first
#| fig-cap: "First figure"
plot(1:10)
\`\`\`

::: {.notes}
First slide notes.
:::

## Second Slide

- Gamma beat
- Delta beat

# Middle {#middle}

## Third Slide {#third-slide}

Plain paragraph beat.

## Locked Slide {#locked-slide .locked}

- Locked beat one
- Locked beat two

# Frozen {#frozen .locked}

## Frozen A {#frozen-a}

- Frozen beat

## Frozen B {#frozen-b}

- Another frozen beat

# Library {.library}

## Spare Slide {#spare-slide}

- Spare beat
`

const editAt = (depth, edit) => {
  const md = formatEditableDeckOutline(EDIT_DECK, { depth })
  return { md, edited: edit(md) }
}
const moveLine = (md, startsWith, beforeStartsWith) => {
  const lines = md.split('\n')
  const from = lines.findIndex(l => l.startsWith(startsWith))
  assert.ok(from >= 0, `no line starting ${startsWith}`)
  const [line] = lines.splice(from, 1)
  const to = lines.findIndex(l => l.startsWith(beforeStartsWith))
  assert.ok(to >= 0, `no line starting ${beforeStartsWith}`)
  lines.splice(to, 0, line)
  return lines.join('\n')
}
const sliceBetween = (src, a, b) => src.slice(src.indexOf(a), b ? src.indexOf(b) : undefined)

test('editable outline round-trips the deck byte for byte at every depth', () => {
  for (const depth of [1, 2, 3, 4, 5]) {
    const md = formatEditableDeckOutline(EDIT_DECK, { depth })
    const result = previewDeckOutlineEdits({ baseSource: EDIT_DECK, editedOutlineMarkdown: md, depth })
    assert.equal(result.ok, true, `depth ${depth}: ${result.errors.join('; ')}`)
    assert.equal(result.nextSource, EDIT_DECK, `depth ${depth} reproduces the source`)
    assert.equal(result.summary.unchanged, true)
    assert.deepEqual(result.summary.removed, [])
  }
  // Every visible line carries an id token and no line-number suffixes.
  const md3 = formatEditableDeckOutline(EDIT_DECK, { depth: 3 })
  for (const line of md3.split('\n').filter(l => l.trim())) assert.match(line, /\{#[^}]+\}$/)
  assert.doesNotMatch(md3, /\(Slide \d+|\(L\d+\)/)
  assert.match(md3, /^## Locked Slide \{#locked-slide \.locked\}$/m)
  assert.match(md3, /^# Library \{#library \.library\}$/m)
  assert.match(md3, /^- Alpha beat \{#first-slide:1\}$/m)
})

test('depth 2: moving a slide to another section carries its bullets, figure chunk and notes', () => {
  const { edited } = editAt(2, md => moveLine(md, '## First Slide', '## Third Slide'))
  const result = applyDeckOutlineEdits({ baseSource: EDIT_DECK, editedOutlineMarkdown: edited, depth: 2 })
  const next = result.nextSource
  assert.ok(next.indexOf('# Middle') < next.indexOf('## First Slide'))
  assert.ok(next.indexOf('## First Slide') < next.indexOf('## Third Slide'))
  const block = sliceBetween(next, '## First Slide', '## Third Slide')
  for (const material of ['alpha deep detail', '#| label: fig-first', 'First slide notes.', '- Alpha beat {.fragment}']) {
    assert.ok(block.includes(material), `moved slide keeps ${material}`)
  }
  assert.deepEqual(result.summary.moved.map(m => [m.id, m.from, m.to]), [['first-slide', 'Opening', 'Middle']])
  assert.ok(next.startsWith('---\ntitle: "Edit Deck"'), 'frontmatter and setup chunk stay in place')
  assert.ok(next.indexOf("source('setup.R')") < next.indexOf('# Opening'))
})

test('depth 1: reordering sections carries all their slides', () => {
  const { edited } = editAt(1, md => moveLine(md, '# Middle', '# Opening'))
  const next = applyDeckOutlineEdits({ baseSource: EDIT_DECK, editedOutlineMarkdown: edited, depth: 1 }).nextSource
  assert.ok(next.indexOf('# Middle') < next.indexOf('# Opening'))
  assert.ok(next.indexOf('## Locked Slide') < next.indexOf('# Opening'))
  assert.ok(next.indexOf('# Opening') < next.indexOf('## Second Slide'))
  assert.equal(next.split('\n').filter(Boolean).sort().join('\n'), EDIT_DECK.split('\n').filter(Boolean).sort().join('\n'))
})

test('depth 3: reordering and rewriting beats keeps their sub-bullets and fragment classes', () => {
  const { edited } = editAt(3, md => moveLine(md, '- Beta beat', '- Alpha beat')
    .replace('- Alpha beat {#first-slide:1}', '- Alpha beat, rewritten {#first-slide:1}'))
  const result = applyDeckOutlineEdits({ baseSource: EDIT_DECK, editedOutlineMarkdown: edited, depth: 3 })
  const block = sliceBetween(result.nextSource, '## First Slide', '```{r}\n#| label: fig-first')
  assert.equal(block, `## First Slide {#first-slide}

- Beta beat
  - beta detail
- Alpha beat, rewritten {.fragment}
  - alpha detail one
  - alpha detail two
    - alpha deep detail

`)
  assert.deepEqual(result.summary.textEdits, [{ id: 'first-slide:1', from: 'Alpha beat', to: 'Alpha beat, rewritten' }])
  assert.deepEqual(result.summary.reordered.map(r => r.id), ['first-slide'])
})

test('depth 3: a beat moved to another slide brings what is under it', () => {
  const { edited } = editAt(3, md => moveLine(md, '- Alpha beat', '- Delta beat'))
  const next = applyDeckOutlineEdits({ baseSource: EDIT_DECK, editedOutlineMarkdown: edited, depth: 3 }).nextSource
  const second = sliceBetween(next, '## Second Slide', '# Middle')
  assert.equal(second, `## Second Slide

- Gamma beat
- Alpha beat {.fragment}
  - alpha detail one
  - alpha detail two
    - alpha deep detail
- Delta beat

`)
  assert.ok(!sliceBetween(next, '## First Slide', '## Second Slide').includes('alpha detail'))
})

test('depth 4: a sub-bullet promoted to a beat is reindented', () => {
  const { edited } = editAt(4, md => md.replace('  - beta detail {#first-slide:2:1}', '- beta detail {#first-slide:2:1}'))
  const next = applyDeckOutlineEdits({ baseSource: EDIT_DECK, editedOutlineMarkdown: edited, depth: 4 }).nextSource
  assert.ok(next.includes('- Beta beat\n- beta detail\n'), next.slice(0, 600))
})

test('retitling a heading keeps its id; new slides and bullets are added', () => {
  const { edited } = editAt(3, md => md
    .replace('## Second Slide {#second-slide}', '## Second Slide, Renamed {#second-slide}\n- A brand new beat')
    .replace('# Middle {#middle}', '## Inserted Slide\n- Fresh bullet\n\n# Middle {#middle}'))
  const result = applyDeckOutlineEdits({ baseSource: EDIT_DECK, editedOutlineMarkdown: edited, depth: 3 })
  const next = result.nextSource
  assert.ok(next.includes('## Second Slide, Renamed {#second-slide}\n'), 'auto id becomes explicit')
  assert.ok(next.includes('## Second Slide, Renamed {#second-slide}\n\n- A brand new beat\n- Gamma beat\n- Delta beat\n'), next)
  assert.ok(next.includes('## Inserted Slide\n\n- Fresh bullet\n\n# Middle {#middle}'))
  assert.deepEqual(result.summary.added.map(a => a.title).sort(), ['A brand new beat', 'Fresh bullet', 'Inserted Slide'])
  assert.equal(result.summary.renamed[0].to, 'Second Slide, Renamed')
})

test('.library toggles on headings; setDeckEntryLibrary places a slide out of a library section', () => {
  const { edited } = editAt(2, md => md.replace('## Third Slide {#third-slide}', '## Third Slide {#third-slide .library}'))
  const result = applyDeckOutlineEdits({ baseSource: EDIT_DECK, editedOutlineMarkdown: edited, depth: 2 })
  assert.ok(result.nextSource.includes('## Third Slide {#third-slide .library}\n'))
  assert.deepEqual(result.summary.libraryChanged, [{ id: 'third-slide', title: 'Third Slide', library: true }])

  const unplace = setDeckEntryLibrary(result.nextSource, 'third-slide', false)
  assert.equal(unplace.ok, true)
  assert.equal(unplace.nextSource, EDIT_DECK)

  const placed = setDeckEntryLibrary(EDIT_DECK, 'spare-slide', false, { allowLockedEdit: true })
  assert.equal(placed.ok, true, placed.errors.join('; '))
  assert.ok(placed.nextSource.indexOf('## Spare Slide') < placed.nextSource.indexOf('# Library'))
  assert.ok(placed.nextSource.indexOf('## Frozen B') < placed.nextSource.indexOf('## Spare Slide'))
})

test('omitted entries are reported, deleted by default, or kept as .library', () => {
  const { edited } = editAt(2, md => md.replace('## Second Slide {#second-slide}\n', ''))
  const deleted = applyDeckOutlineEdits({ baseSource: EDIT_DECK, editedOutlineMarkdown: edited, depth: 2 })
  assert.deepEqual(deleted.summary.removed.map(r => r.id), ['second-slide'])
  assert.ok(!deleted.nextSource.includes('Gamma beat'))

  const kept = applyDeckOutlineEdits({ baseSource: EDIT_DECK, editedOutlineMarkdown: edited, depth: 2, keepRemovedAsLibrary: true })
  const library = sliceBetween(kept.nextSource, '# Library {.library}')
  assert.ok(library.includes('## Second Slide\n\n- Gamma beat'))
  assert.ok(kept.nextSource.indexOf('## Spare Slide') < kept.nextSource.indexOf('## Second Slide'))
})

test('.locked: moves are allowed, changes inside are refused unless overridden', () => {
  // Moving a locked slide, and a whole locked section, is fine.
  const slideMove = editAt(2, md => moveLine(md, '## Locked Slide', '## Third Slide'))
  const movedSlide = previewDeckOutlineEdits({ baseSource: EDIT_DECK, editedOutlineMarkdown: slideMove.edited, depth: 2 })
  assert.equal(movedSlide.ok, true, JSON.stringify(movedSlide.lockViolations))
  const sectionMove = editAt(1, md => moveLine(md, '# Frozen', '# Opening'))
  const movedSection = previewDeckOutlineEdits({ baseSource: EDIT_DECK, editedOutlineMarkdown: sectionMove.edited, depth: 1 })
  assert.equal(movedSection.ok, true, JSON.stringify(movedSection.lockViolations))
  assert.ok(movedSection.nextSource.indexOf('## Frozen B') < movedSection.nextSource.indexOf('# Opening'))
  // At depth 2 a section line moved alone leaves its slides behind: that changes the locked section.
  const sectionLineOnly = editAt(2, md => moveLine(md, '# Frozen', '# Opening'))
  assert.equal(previewDeckOutlineEdits({ baseSource: EDIT_DECK, editedOutlineMarkdown: sectionLineOnly.edited, depth: 2 }).ok, false)

  // Editing a beat inside a locked slide is refused.
  const beatEdit = editAt(3, md => md.replace('- Locked beat one {#locked-slide:1}', '- Locked beat changed {#locked-slide:1}'))
  const refused = previewDeckOutlineEdits({ baseSource: EDIT_DECK, editedOutlineMarkdown: beatEdit.edited, depth: 3 })
  assert.equal(refused.ok, false)
  assert.deepEqual(refused.lockViolations.map(v => v.id), ['locked-slide'])
  assert.throws(() => applyDeckOutlineEdits({ baseSource: EDIT_DECK, editedOutlineMarkdown: beatEdit.edited, depth: 3 }), /Locked slide “Locked Slide”/)
  const overridden = previewDeckOutlineEdits({ baseSource: EDIT_DECK, editedOutlineMarkdown: beatEdit.edited, depth: 3, allowLockedEdit: true })
  assert.equal(overridden.ok, true)
  assert.equal(overridden.lockOverridden, true)
  assert.ok(overridden.nextSource.includes('- Locked beat changed\n'))

  // Reordering slides inside a locked section, or adding one, is refused.
  const reorder = editAt(2, md => moveLine(md, '## Frozen B', '## Frozen A'))
  assert.deepEqual(previewDeckOutlineEdits({ baseSource: EDIT_DECK, editedOutlineMarkdown: reorder.edited, depth: 2 }).lockViolations.map(v => v.id), ['frozen'])
  const add = editAt(2, md => md.replace('## Frozen B {#frozen-b}', '## Frozen B {#frozen-b}\n\n## Sneaked In'))
  assert.equal(previewDeckOutlineEdits({ baseSource: EDIT_DECK, editedOutlineMarkdown: add.edited, depth: 2 }).ok, false)
  // Removing .locked is a change to the locked slide; removing the slide is too.
  const unlock = editAt(2, md => md.replace('{#locked-slide .locked}', '{#locked-slide}'))
  assert.equal(previewDeckOutlineEdits({ baseSource: EDIT_DECK, editedOutlineMarkdown: unlock.edited, depth: 2 }).ok, false)
  const drop = editAt(2, md => md.replace('## Locked Slide {#locked-slide .locked}\n', ''))
  assert.match(previewDeckOutlineEdits({ baseSource: EDIT_DECK, editedOutlineMarkdown: drop.edited, depth: 2 }).lockViolations[0].reason, /removed/)
})

const OTHER_DECK = `---
title: Other Deck
---

# Elsewhere

## First Slide {#first-slide}

\`\`\`{r}
#| label: fig-first
plot(cars)
\`\`\`

See @fig-first.

## Lonely Figure {#lonely-figure}

\`\`\`{r}
#| label: fig-lonely
hist(rnorm(100))
\`\`\`
`

test('copying from another deck or version brings the material and avoids id collisions', () => {
  const entry = formatEditableDeckOutlineEntry(OTHER_DECK, 'first-slide', { depth: 2, from: 'other-deck@abc1234' })
  assert.equal(entry, '## First Slide {#first-slide from=other-deck@abc1234}\n')
  const lonely = formatEditableDeckOutlineEntry(OTHER_DECK, 'lonely-figure', { depth: 2, from: 'other-deck', library: true })
  assert.equal(lonely, '## Lonely Figure {#lonely-figure .library from=other-deck}\n')

  const md = formatEditableDeckOutline(EDIT_DECK, { depth: 2 })
  const edited = md.replace('## Third Slide {#third-slide}', `${entry}\n## Third Slide {#third-slide}`) + `\n${lonely}`
  assert.deepEqual(deckOutlineExternalRefs(edited).map(r => r.key).sort(), ['other-deck', 'other-deck@abc1234'])

  const missing = previewDeckOutlineEdits({ baseSource: EDIT_DECK, editedOutlineMarkdown: edited, depth: 2 })
  assert.equal(missing.ok, false)
  assert.match(missing.errors.join(' '), /from=other-deck@abc1234, but that source was not provided/)

  const result = applyDeckOutlineEdits({
    baseSource: EDIT_DECK,
    editedOutlineMarkdown: edited,
    depth: 2,
    externalSources: { 'other-deck@abc1234': OTHER_DECK, 'other-deck': OTHER_DECK },
  })
  const copied = sliceBetween(result.nextSource, '## First Slide {#first-slide-2}', '## Third Slide')
  assert.equal(copied, `## First Slide {#first-slide-2}

\`\`\`{r}
#| label: fig-first-2
plot(cars)
\`\`\`

See @fig-first-2.

`)
  assert.ok(result.nextSource.includes('## Lonely Figure {#lonely-figure .library}\n'), 'the library copy is marked .library')
  assert.ok(result.nextSource.indexOf('# Library') < result.nextSource.indexOf('## Lonely Figure'))
  assert.ok(result.nextSource.includes('#| label: fig-lonely\nhist(rnorm(100))'))
  assert.deepEqual(result.summary.imported.map(i => [i.id, i.newId, i.from]), [
    ['first-slide', 'first-slide-2', 'from=other-deck@abc1234'],
    ['lonely-figure', 'lonely-figure', 'from=other-deck'],
  ])
  assert.ok(result.nextSource.includes('#| label: fig-first\n#| fig-cap'), 'the original figure keeps its label')

  // Restoring a deleted slide from this deck's own history keeps its id.
  const restore = formatEditableDeckOutline(EDIT_DECK, { depth: 2 }).replace('## Second Slide {#second-slide}', '## Second Slide {#second-slide rev=0123abc}')
  const restored = applyDeckOutlineEdits({
    baseSource: EDIT_DECK.replace(/## Second Slide\n\n- Gamma beat\n- Delta beat\n\n/, ''),
    editedOutlineMarkdown: restore.replace('## Second Slide {#second-slide rev=0123abc}\n', '') + '## Second Slide {#second-slide rev=0123abc}\n',
    depth: 2,
    externalSources: { '@0123abc': EDIT_DECK },
  })
  assert.ok(restored.nextSource.endsWith('## Second Slide\n\n- Gamma beat\n- Delta beat\n'))
})

test('synchronized .r-stack frames are shown but cannot be rearranged', () => {
  const deck = `# S

## Columns {#cols}

:::: {.columns}
::: {.column}
::: {.r-stack}
::: {.fragment .fade-out data-fragment-index="0"}
left one
:::
::: {.fragment .fade-in data-fragment-index="0"}
left two
:::
:::
:::
::: {.column}
::: {.r-stack}
::: {.fragment .fade-out data-fragment-index="0"}
right one
:::
::: {.fragment .fade-in data-fragment-index="0"}
right two
:::
:::
:::
::::
`
  const md = formatEditableDeckOutline(deck, { depth: 3 })
  assert.equal(previewDeckOutlineEdits({ baseSource: deck, editedOutlineMarkdown: md, depth: 3 }).nextSource, deck)
  const swapped = moveLine(md, '- [Frame 2]', '- [Frame 1]')
  const result = previewDeckOutlineEdits({ baseSource: deck, editedOutlineMarkdown: swapped, depth: 3 })
  assert.equal(result.ok, false)
  assert.match(result.errors[0], /synchronized \.r-stack frames/)
})

test('empty slides are flagged in the preview', () => {
  const { edited } = editAt(2, md => md.replace('# Middle {#middle}', '## To Be Written\n\n# Middle {#middle}'))
  const result = previewDeckOutlineEdits({ baseSource: EDIT_DECK, editedOutlineMarkdown: edited, depth: 2 })
  assert.deepEqual(result.summary.empty.map(e => e.title), ['To Be Written'])
})

test('commitDeckOutlineSource refuses a stale base and reports what the server said', async () => {
  const sha = 'a'.repeat(40)
  const calls = []
  const reply = (status, body) => async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) })
    return { ok: status < 400, status, json: async () => body }
  }
  const stale = await commitDeckOutlineSource({
    fetchImpl: reply(409, { ok: false, status: 'stale-base', expectedRevision: sha, sourceRevision: 'b'.repeat(40), error: 'stale base: caller pinned a…' }),
    url: '/api/projects/deck/source-room/files',
    file: 'decks/deck.qmd',
    expectedRevision: sha,
    nextSource: 'x',
  })
  assert.deepEqual([stale.ok, stale.stale, stale.currentRevision], [false, true, 'b'.repeat(40)])
  assert.deepEqual(calls[0].body, { files: [{ path: 'decks/deck.qmd', content: 'x' }], expectedRevision: sha })

  const done = await commitDeckOutlineSource({ fetchImpl: reply(202, { ok: true, status: 'submitted', revision: 'c'.repeat(40) }), url: '/u', file: 'f', expectedRevision: sha, nextSource: 'y' })
  assert.deepEqual([done.ok, done.revision], [true, 'c'.repeat(40)])

  const unknown = await commitDeckOutlineSource({ fetchImpl: reply(202, {}), url: '/u', file: 'f', expectedRevision: '', nextSource: 'y' })
  assert.equal(unknown.ok, false)
  assert.equal(calls.length, 2, 'no request without a known base revision')
})

test('inline R code inside math survives cleaning and an outline round trip', () => {
  assert.equal(cleanInlineMarkdown('[$\\mu(0)=`r mu(0)`$]{.groupa} and [$\\mu(1)=`r mu(1)`$]{.groupb}'),
    '$\\mu(0)=`r mu(0)`$ and $\\mu(1)=`r mu(1)`$')
  const source = [
    '## Two things {#two}',
    '',
    '- [$\\mu(0)=`r mu(0)`$]{.groupa} and [$\\mu(1)=`r mu(1)`$]{.groupb}',
    '- Another bullet.',
    '',
  ].join('\n')
  const outline = formatEditableDeckOutline(source, { depth: 3 })
  assert.ok(!outline.includes('\u0000'), outline)
  const preview = previewDeckOutlineEdits({ baseSource: source, editedOutlineMarkdown: outline, depth: 3 })
  assert.ok(preview.ok, JSON.stringify(preview.errors))
  assert.ok(preview.summary.unchanged, JSON.stringify(preview.summary))
})

test('an unbuilt outline names a repeated heading as Pandoc does: the first repeat is -1', () => {
  // A course deck's "# Normal Approximation" section and its "## Normal
  // Approximation" slide built as normal-approximation and
  // normal-approximation-1; the outline called the slide -2, so its picture
  // never matched a built slide.
  const source = '# Normal Approximation\n\n## The Normal Distribution\n\n- a\n\n## Normal Approximation\n\n- b\n\n## Normal Approximation\n\n- c\n'
  const outline = parseDeckOutline({ source })
  const ids = [outline.sections[0].id, ...outline.sections[0].slides.map(slide => slide.id)]
  assert.deepEqual(ids, ['normal-approximation', 'the-normal-distribution', 'normal-approximation-1', 'normal-approximation-2'])
})
