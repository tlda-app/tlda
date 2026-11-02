# Slide deck delivery check

Before handing off an edited slide deck, its producer runs the full-deck
delivery check through the existing reader:

```js
deck_read({ project: "<project>", check: true })
```

The full-deck flag follows resolved coverage: the selected slides must be every
slide in order, and `fragments` must be omitted. Omitting slide selectors gives
that coverage; an explicit complete range such as `1-N` also counts as full.
A narrower slide selection or any frame filter is partial. On a one-slide deck,
selecting its only slide by title or `slideId` also resolves to full coverage.
`check: true`
consumes an existing reader capture and never starts one. If no complete
capture matches the exact deck build, use `deck_overview` to get its slide
count. If it reports `N` slides, prepare the exact deck with the ordinary
reader, then repeat the check:

```js
deck_read({ project: "<project>", range: "1-N" })
// Wait for the reader's completion message, then run:
deck_read({ project: "<project>", check: true })
```

The ordinary read must use the same `deckFile` and `resolution` as the check
when those options are needed. The check never creates a competing capture. If
the same reader process already has that exact capture running, the check
attaches to it and tells the producer when to repeat. A capture with different
source/build identity is not reused. The verdict names the source revision,
build, reader artifact, slide and frame for each finding.

The producer includes the check result in the task handoff. Adding this callable
check does not prove that it was run, and it does not gate `report(close:true)`
or block a person from reading, editing, or building a deck.

## What it checks

- The exact source used for the rendered build binds the Reveal deck to
  `class.scss`; that file must also be readable at the same source revision.
- Executed R plot code uses `class.theme` or `simplified.theme` rather than
  `whitebg.theme`. A helper definition is considered only when the parsed
  source shows it being called.
- Rendered text is not bold, and multiple text fragment groups do not remain
  visible together.
- A figure fragment contains figures only. Visible DOM text inside it is
  reported; text inside SVG, canvas, or math graphics is treated as intrinsic
  to the graphic. Synchronized text may use a separate parallel fragment
  sequence.
- Figure geometry is compared for the same rendered element or a replacement
  occupying the same measurable row/slot. A changed figure count is not itself
  a violation; when the capture cannot identify comparable replacement slots,
  the check reports missing proof. A row spanning half the slide width or less
  fails; side-by-side figures in one row are measured together by their visible
  bounds.
- The reader reports measured slide overflow, text wrapping, and visible bullet
  counts. It reports bullet counts for human review without applying an
  unsettled automatic threshold.

## Limits

The check evaluates the rendered states and source it can identify at the
recorded build revision. It does not judge mathematical correctness, story
quality, or whether a rare exception is justified. Sentence boundaries in
math-heavy slide text are not reliable enough for an automatic sentence count,
so producers and reviewers still apply that part of the two-sentence rule.
County-specific legend and axis-label directions are not global checks.
Executed R `source()` calls are reported as missing proof because the reader
does not expand external R files at the pinned revision.
