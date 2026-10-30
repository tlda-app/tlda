# Drawable grids

A drawable grid is a figure a reader draws data onto. They put one dot per
unit on the plot; where the dot sits and what colour it is *is* the
observation, and the data they enter appears in the page's own live R cells.
The ink is ordinary tldraw ink, so everyone in the room sees everyone else's
dots with no extra machinery.

This is a reading-view feature of the app: the dots are canvas shapes, so a
grid is only drawable while the document is open in tlda. What a grid does
when tlda is not there is the second half of this document.

## Declaring one

Wrap the figure's chunk in a `canvas-marks` div and say what the figure is:

```markdown
::: {.canvas-marks data-ojs-name="georgia_sample" data-guides="1,0 2,0 3,0 4,1 5,1 6,1" data-x-ticks="1:10" data-y-ticks="0,1" data-label-by="x"}

```{r}
#| label: georgia-sample-grid
#| echo: false
georgia.anchors = data.frame(j=1:6, y=c(0,0,0,1,1,1))
ggplot(georgia.anchors) +
  geom_point(aes(x=j, y=y), shape=1, size=8, alpha=0) +
  scale_x_continuous(breaks=1:10) +
  scale_y_continuous(breaks=0:1) +
  coord_cartesian(xlim=c(.5,10.5), ylim=c(-.1,1.1))
```

:::
```

The chunk has to produce an **SVG** figure, which is the Quarto default for
R graphics, and the six anchor points have to be at the positions
`data-guides` names. They can be invisible (`alpha=0` above); they are read
out of the SVG, not off the screen.

| Attribute | Meaning |
| --- | --- |
| `data-ojs-name` | **Required.** The base name the grid publishes under. A plain identifier. |
| `data-guides` | **Required.** The six anchor points, as `x,y` pairs. Any order; three low and three high. |
| `data-x-ticks`, `data-y-ticks` | Where marks snap. `1:10` is the inclusive range, `0,1` a list, omitted a continuous axis that passes positions through. |
| `data-annotate` | `"true"` draws group-mean annotations on the figure. Off by default. |
| `data-label-by` | `"x"` numbers each dot by its snapped x coordinate rather than by drawing order. |

**Why six anchors, and why they can be invisible.** They are calibration.
The resolver fits an affine map from their positions in the figure's SVG to
the data positions you declared, and then reads every dot's position through
that map. It is the figure that says where its own axes are, so a figure can
be any size, be re-rendered, or be zoomed, and the dots still land on the
right units.

**Guide order is not your problem.** The pairing inside the resolver wants
its rows in a particular order; `orderGuideRows` puts whatever order you
wrote into that one. Write the points however you read them off the plot.

## What the page gets

For a grid named `georgia_sample`, three OJS values:

- `georgia_sample_marks` — one row per dot, `{x, y, w, j}`. `x` and `y` are
  the snapped position; `w` is the ink colour (red 0, green 1); `j` is the
  label shown beside the dot. An erased dot leaves a row whose `x`, `y` and
  `w` are all null, so erasing removes the observation without disturbing
  anyone else's rows.
- `georgia_sample_live_table` — the same rows as a table, rendered beside
  the figure.
- `georgia_sample_connected` — `true` while the app is driving the grid.

Two colours claim: red and green, each in both its normal and its
theme-light variant, because dark-mode readers pick the light swatches. Any
other colour is ordinary canvas ink and is not data. That is deliberate:
there has to be a way to write on the slide without entering an observation.

Positions are the datum, not targets. A dot sitting between two ticks snaps
to the nearer one; a dot sitting somewhere unintended is an observation at
that place, not an error. A stroke that is not dot-shaped — a line, a
scribble, an arrow — is kept out of the data rather than guessed at, because
a wrong row is worse than a missing one.

## Offer typed entry beside it

Drawing needs the app. Typed entry does not, and the same lesson should run
either way, so give the grid a second way in and let `_connected` choose the
default:

```markdown
```{ojs}
//| echo: false
viewof georgia_source = Inputs.radio(["Drawing", "Typed"], {
  label: "Data source",
  value: georgia_sample_connected ? "Drawing" : "Typed"
})
```
```

Then read the drawn rows or the typed ones according to that choice. Both
paths should reach the same R data frame, so every figure and number
downstream is written once.

## The two versions

The app version is the document as tlda serves it: drawing works, typed
entry works.

The standalone version is a directory of ordinary files. Make one with:

```sh
node bin/standalone-copy.mjs https://<your-tlda-host>/docs/<project>/<path>/<deck>.html ~/Desktop/<deck>-standalone
```

Open its `index.html` from anywhere — a laptop, a USB stick, any web server.
It is the same page the app serves, copied rather than re-rendered, so it
cannot drift from what you checked. The R cells still run, because webR
comes from a public CDN and never from tlda.

In that copy the grids report themselves as not connected, say so under the
figure, and the page falls back to typed entry. Nothing in the source
changes and there is no second document to keep in step.

Run it before you need it. It takes about a minute and roughly 25MB, most of
that the shared R image, and a copy made in advance is a copy you are not
making while a room waits.

## Verifying a change

A grid is verified by drawing on it in the real app, on a real document, and
reading the rows back — not by a test that calls the resolver. The pure
parts (colour claims, guide ordering, the affine fit, the dot gate, the
lattice) are covered in `src/canvasMarksInput.test.mts`; everything from the
stroke to the live table is browser behaviour and is checked there.

Two things that look like the feature failing and are not:

- **A grid on a later slide does not resolve until you navigate to it.**
  Reveal leaves later slides' images in `data-src`, so the image has no
  geometry and marks cannot land on it. Navigating to the slide loads it and
  the grid works from then on.
- **Exporting a live R plot's canvas through a fresh 2d context comes back
  blank.** webR's graphics device transfers the canvas to an
  `OffscreenCanvas`, so `getContext('2d')` returns null on it. The plot on
  the screen is fine; `toDataURL` on the canvas itself returns the real
  image. Measure the plot by looking at it, not by re-drawing it.
