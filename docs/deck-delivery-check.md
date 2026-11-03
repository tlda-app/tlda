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
- Static inspection of parsed, eval-enabled R chunks checks plot modifiers and
  source-order `theme_set()` calls. Literal `if(FALSE)` and `if(0)` branches are
  ignored. `class.theme` and `simplified.theme` are trusted opaque helper
  contracts; a caller modifier may cover a simple plot-returning helper.
  `whitebg.theme()` and the independently identified `theme_bw()` override fail.
  Other unrecognized theme helpers and conditional theme changes return missing
  proof.
  This check does not execute R or establish the computed final ggplot theme.
- Rendered text is not bold, and multiple text fragment groups do not remain
  visible together.
- A figure fragment contains figures only. Visible DOM text inside it is
  reported, including KaTeX/MathJax equations. A visible standalone MathJax
  container is reported even when it renders only SVG paths with no text nodes.
  Text intrinsic to a containing SVG or canvas graphic is excluded. Synchronized
  text may use a separate parallel fragment sequence.
- Figure geometry is compared only for the same measured DOM identity (the
  containing figure element or the standalone visual element). Position or
  row/slot alone never establishes that two different elements are replacements;
  unmatched visuals on both sides return missing proof. A one-sided independent
  addition or removal is allowed. Standalone images, SVGs, and canvases are
  included in width and geometry measurements. A row spanning half the slide
  width or less fails; side-by-side visuals in one row are measured together by
  their visible bounds.
- The reader's existing picture-order warning is a delivery violation in every
  captured state. Each picture must appear above visible body text. The first
  direct heading at the Reveal section's declared level is its title and may
  remain above the picture; other headings and captions count as body text.
  Text intrinsic to an SVG or canvas graphic is excluded.
- The reader reports measured slide overflow, text wrapping, and visible bullet
  counts. This general check does not apply deck-specific bullet-count limits.

## Limits

The plot-theme source check is a conservative static analysis of a limited set
of R forms; it does not interpret R, prove that source-order code ran, or compute
the final theme object. Literal false branches are removed, allowed helper
names are trusted without inspecting their implementation, and simple caller
modifiers are propagated into plot-returning helpers. Unknown helper semantics,
conditional theme changes, dynamic evaluation, and R `source()` calls are
reported as missing proof. The rendered image still needs visual inspection to
establish how its theme appears.

The rendered check evaluates captured states at the recorded build revision.
It does not judge mathematical correctness, story quality, or whether a rare
exception is justified. Sentence boundaries in math-heavy slide text are not
reliable enough for an automatic sentence count, so producers and reviewers
still apply that part of the two-sentence rule. Deck-specific bullet-count
limits are not global checks. County-specific legend and axis-label directions
are not global checks. The current measurement-completeness flag does not
require visible-text rectangles. If a capture lacks that geometry, it may
produce no picture-order warning without measuring the rule; this check enforces
the captured warnings and does not certify that text geometry was available.
