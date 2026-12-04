# Page content jumps after reflow

**Status (2026-10-11):** implemented. Measured on a copy of the HW4 solutions with 8 callouts expanded:

- the page follows `<main>` frame by frame and settles in about 0.47 s, where it used to settle at about 0.6 s, after the animation;
- `<main>` was the same height in an 800 px frame and a 20000 px frame, so there is no feedback loop.

Since this was written, figure plates are gone (figures stay in the page), and doc-view panels mirror folds and tabs.

## Problem

On a rendered document page, things move on their own: with nothing rebuilding, content shifts some time after an
interaction, possibly after a callout or code fold opens. Skip, 2026-10-10: "the real problems are the shit jumping
around the page constantly", "maybe it has to do with like, opening callouts or something but they'll move like,
delayed".

## What the code does today

Read from the code at `f89c121`; not reproduced in the app.

1. **Figures are drawn on the canvas, over the page.**
   - The page reports its figures' positions (`reportFigures`), and the canvas draws plates there.
   - When the text reflows, the page's own content moves immediately, but the plates stay where they were until
     the next report.
2. **Reports come late, and in steps.**
   - After load, height, headings and figures are reported on fixed timers (`server/lib/html-injector.mjs:1468-1504`).
   - After that, only a `MutationObserver` triggers a report, debounced 300 ms after the last mutation
     (`:1508-1546`).
   - A Bootstrap collapse (callout or code fold) changes classes at the start and at the end of its roughly
     350 ms transition. That gives two debounced reports: the first measured mid-animation, the second after it ends.
3. **The page shape resizes when the reported height differs by more than 5 px** (`src/shapes/HtmlPageShape.tsx:1769-1800`).
   - Everything placed relative to the page then moves, at the delay above.

Result: open a callout and the text moves at once. The figure plates, the page height and anything laid out below
the page follow 300–650 ms later, in one or two steps. That matches "delayed".

## Why there is no ResizeObserver here

There is no history to show the decision (the repo is one squashed commit). The code gives two reasons:
- **Decks:** a slide's box is fixed and content overflows it, so a ResizeObserver never fires
  (`html-injector.mjs:1764-1772`). This does not apply to chapter pages.
- **Chapter pages:** `body` and `documentElement` include the height the parent sets on the frame
  (`:1044-1046`). Observing them would feed back: the parent resizes the frame, the observer fires, and the page
  reports again. That is why `contentHeight()` measures `<main>`'s bottom instead.

## Proposed change

- **Observe `<main>`, not `body`, with a `ResizeObserver`.** When its size changes, run the same reflow report the
  mutation debounce runs: height, headings, scrolly regions, figures and Mermaid diagrams. Throttle it to one
  report per animation frame instead of debouncing 300 ms. Plates and page height then follow the text during the
  callout's own animation, not after it.
- **Keep the `MutationObserver`** for changes that don't resize `<main>`, such as tab-pane activation.
- **Keep the 5 px threshold** in `HtmlPageShape`, so sub-pixel changes don't write geometry.

### Risk to check first

The proposal depends on `<main>`'s size not following the frame's height.
- If Quarto's CSS gives `<main>` a `min-height` tied to the viewport (for example `100vh`), resizing the frame
  resizes `<main>`, and the loop above comes back.
- Check the computed style of `main` on a served chapter.
- If its height depends on the viewport, observe a wrapper of the content (or `main > *`) instead.

## How to verify

- On a copy of a real chapter with callouts and figures, open and close a callout.
- In the parent's console, log `tlda-resize` and figure messages with timestamps.
- Before the change: messages arrive about 300 ms after the last class change, in one or two batches.
- After the change: they arrive frame by frame during the transition and stop when it ends, with no further
  `tlda-resize` while nothing changes. That proves there is no feedback loop.
- Then check by eye that the figure plates stay on their figures throughout.

## Not covered here

- **Rebuild reloads:** `_tldaReload` in `src/editorSetup.ts` reloads the page on every rebuild.
- **Deck-specific camera refits:** `SlidesNavigator.tsx:281-332`.
- **The deck sketch level at zoom 0.5 or below:** `HtmlPageShape.tsx:631-646`.

These can also move things, but not "with nothing changing".
