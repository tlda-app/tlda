# Quarto source editor doesn't follow the canvas

**For:** an agent on Skip's box, working in a copy of a real Quarto project. Not a project he's using.

## The ask (his words)

- "Scrolling doesn't even try like there's no there's no attempt to maintain a document code mirror sync scroll position in this format" (chat#9260040, 2026-10-10).
- "the total lack of syntax highlighting and fucking following the fucking viewport in the fucking editor" (chat#9257369).
- "in TeX, it scrolls with your position on the canvas so what you see matches your cursor pretty well" (chat#9101568).

Wanted: in a Quarto document, the source editor scrolls with the canvas the way it does for TeX.

## What is already established (cloud session, 2026-10-11)

These were measured in the real viewer and server, built from `main` and from this branch, on a copy of `exams/practice-midterm-2.qmd`. The browser was headless.

- **Moving the camera:** the editor follows. On `main` and on this branch, editor `scrollTop` rose with the canvas position (y=1500→5500 gave 1898→8437). The editor showed the same text as the canvas (Problem 3, lines 243–265).
- **Following resumes after typing.** The `dirty`/`syncing` gate is not the cause.
- **On open, `main` does not jump to the reader's place.** This branch does (`9cf1c5a`).
- **Syntax highlighting was missing for every format.** Fixed in `7d3d30a`.
- **Not reproduced:** "doesn't even try". What's still untested: scrolling by wheel, trackpad or pan mode instead of a camera move; Skip's own layout; a book with several pages.

## The path to check

`src/shapes/FleetSourceEditorShape.tsx`:

1. `track()` (~line 920) runs on every store change and every interval tick. Each run computes `htmlSourceAnchorForViewport`, then `setTrackedAnchor`.
2. **Lead, unverified:** `track()` returns early while `statusRef.current` is `'dirty'` or `'syncing'`. If status sticks there after an edit, following stops for good. Check this first.
3. `htmlSourceAnchorForViewport` → `htmlSourceLineAnchorAtCanvasY` (`src/htmlSourceAnchors.ts`). This returns unanchored with reason `missing-iframe` in two cases:
   - the iframe isn't registered;
   - the frame's URL path differs from the shape's `props.url` (`sameDocumentPath`).
4. The follow effect (~line 1533) scrolls only when the anchor is anchored and has a line.
5. On load (~line 866) the editor opens `info.mainFile || 'main.tex'`. It switches to the anchor's file only when the anchor changes file.

## Steps

1. Open the copy, put a Quarto chapter on the canvas, and open the source editor beside it.
2. In the browser console, check that the page carries markers:
   ```js
   [...document.querySelectorAll('iframe')].map(f => { try { const d = f.contentDocument; return [f.src.slice(-60), d.querySelectorAll('[data-source-line]').length] } catch { return [f.src.slice(-60), 'cross-origin'] } })
   ```
3. Scroll the canvas. Watch the editor's status text and whether the cursor line moves.
4. Find which of these happens:
   - (a) `track()` never runs, or returns at the `dirty`/`syncing` gate (log `statusRef.current`);
   - (b) the anchor comes back unanchored (log `next` inside `track`, including `reason`);
   - (c) the anchor is anchored but the editor doesn't scroll;
   - (d) the editor holds a different file from the anchor.
5. Fix that one. Verify in the app: scroll a real chapter and the editor follows.

## Report

Report which of (a)–(d) happened, with the logged values. Then say what you changed, and show that you scrolled a real chapter and the editor followed. Skip doesn't want a discussion, only the fix.
