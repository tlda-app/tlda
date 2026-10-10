# Means figure — page-context pixel observation {#means-figure-pixel-report}

Observation only, for `chapters-content-two`. No verdict on whether it is good enough.

## The deliverable — screenshots

- `app-figure-full.png` — the whole 1200×834 viewport of the review room: sidebar, text, TOC, and the figure *as it sits on the page*.
- `app-figure-crop.png` — 580×260 crop of the figure region with a little of the page around it.
- `direct-viewport.png` — the same document URL opened standalone; see the last section.

All three are in `/Users/skip/work/tlda/means-figure-evidence-20261009/`

## Where the pixels come from, so you can place them

On the served page, `means-expectation-plot-1.svg` is **not painted by the page itself**. The page's own bridge script (`reportFigures()` in the served HTML) sets `img.style.visibility = 'hidden'` on every old-style SVG figure at load, and the parent posts that report so the app redraws them as `svg-figure` shapes. In the room, the visible figure is the **app's inline rendering of the same figure**, drawn at the reported box, stacked above the page iframe. Identity check passed: the served SVG's own bytes carry `x1='264.37' … stroke-width: 6.40; stroke: #00FF00; stroke-opacity: 0.80` for the green line and `x=264.48, stroke-width 1.07, #0000FF, 0.80` for the blue — your numbers, read from the file actually served in this build.

## 1. Green and blue as displayed

The figure is shown **528×211 screen px** (screen rect x=341, y=432; room camera z=0.9606 as the room loaded — I did not move the camera). That is 1.048 screen px per SVG unit, so green 6.40u ≈ 6.7 px and blue 1.07u ≈ 1.1 px nominally.

Pixel scan of the live figure at its displayed size, five rows across the plot (y = 25/60/90/120/150 from the figure top), every row identical in structure — **x is figure-relative** (figure spans x=0..528):

```
273: 35,190,35   green, antialias edge
274:  6,243,6    green
275:  6,243,6    green
276: seam, (17,145,120)–(40,103,159) depending on the row
277: seam, (11,116,145)–(29,87,172) depending on the row
278:  6,243,6    green
279:  6,243,6    green
280: 42,175,42   green, antialias edge
```

- **Green is visible on both sides of the centre along the full plot height.** About **2.5–3 px of green each side** (2 fully saturated px plus a partial), ≈7 px band total. A scan of the full line span (y=8..192, step 2) found **zero gaps** — nothing interrupts the green band top to bottom.
- **The solid blue centre is sub-pixel at this display size**: 1.07 u ≈ 1.1 px at dpr 1, and it sits 0.80-opacity blue over the green band, so it reads as a **~2 px darker seam down the band's centre** — bluest where nothing else competes behind it, teal where the histogram bars are behind it. It is not an isolated pure-blue stroke at this size. This does not contradict your raster: at natural/larger scale the same 1.07 u line reads clearly as a line; on the page at review scale it is ~one pixel. Same figure, different scale — I trust both readings.
- **Centred**: band centre x=276.5, seam centre x=276.5 — the 0.11 u offset is 0.1 px at this scale, not visible.
- For completeness, the four dashed/dotted interval lines (same blue, at figure-relative x≈177, 233, 322, 378) **do** classify as blue pixels — they sit over non-green background, so they keep their blue.

## 2. Clipped, squeezed, overflowing — no

- The app draws the figure at natural aspect: SVG viewBox 0 0 504.00 201.60, displayed 528.3×211.3 (ratio 2.50); the page's own (hidden) img box is 551.6×220.7 for a 672×269 raster (ratio 2.4994 vs natural 2.4992). No squeeze.
- Container inside the app's page iframe: `.cell-output-display` client 552×246, scroll 552×246, `overflow: auto` — **no overflow, no scrollbars**.
- Nothing cut: x-axis runs the complete 0.5–0.9, y-axis 0.000–0.075, both axis label rows fully visible in the capture.

## 3. Overlaps or obscuring — none found

- Corner and centre hit-tests (four corners plus the centre, over the figure box): the topmost element at every sampled point is the figure's own SVG. No other canvas shape intersects the figure box; the only shape under it is the page itself.
- Zero gaps in the green band (above) — no dot, bar, or overlay interrupts either line.
- No HUD panel, toolbar, or app control touches the figure region at this viewport.

## Conditions of the capture

- **Theme — what the evidence is conditioned on, and what survives it.** My session runs the app forced-dark: an automated (`pw=1`) session writes the fog-dark scheme before React mounts, and the stored scheme beats the media query, so a light pin cannot override it (browser reports prefers-light; the app runs dark regardless). The page inside the room renders as `tlda-dark` with a transparent body over the dark canvas (body background `rgba(0,0,0,0)`), so the plot backdrop in these screenshots is near-black.
  - **Theme-independent, stated plainly:** green visible on both sides of the blue, the margin widths, the centring, the unbroken-line scans, overlaps and all of clipping/squeezing/overflow. These are figure and layout facts; the two lines carry hard-coded hex (`#00FF00`, `#0000FF`, both 0.80 opacity), so they render the same in either variant.
  - **Theme-dependent, marked as such:** how the band reads *against its backdrop* — contrast, brightness, what competes around it. Here the green sits on a near-black plot panel; on a light session the same green sits on white, which can read differently. The centre seam's apparent blueness also varies with what sits behind it. Skip reads in his own browser, so how it reads *for him* is not something these dark-variant pixels can settle. I did not alter the stored scheme to capture a light variant.
- **Build fingerprint**: the page I loaded resolves its assets under `_assets/mv1rd598-1/`, **not the briefed `mv1q3fhh-1`**. The room's `doc-version` shape records buildReadyAt 2026-10-10T02:11:32Z (acceptSeq 78391, errors [], warnings []) — a rebuild landed two minutes before my load. The served SVG still carries exactly the geometry you quoted, so the figure observed is the same figure; flagging the fingerprint so you can decide whether the newer build matters.

## One thing you should know: the URL opened standalone paints no figure at all

Opened directly (no app parent), the same document URL shows a **blank white box where the figure belongs**: the bridge's `img.style.visibility='hidden'` runs on every load — the hide is not parent-guarded, only the postMessage is — and with no app present nothing redraws it. The img itself loads fine (natural 672×269) and the 599×240 box holds its space in the flow; the pixels are simply suppressed. Evidence: `direct-viewport.png` (the page as opened) versus the two app captures. So "visible pixels in their served surroundings" exist on the app surface, and only there.

## What I did not check

- No walk of the chapter and no other figure — only this one, as asked.
- No mobile/narrow width; "normal reading width" above means the review room as loaded (viewport 1200, page column 1015 screen px, figure 528).
- No click-through, no filters, nothing altered; read-only throughout, in my own pooled tab, never Skip's.
