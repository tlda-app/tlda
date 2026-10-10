# Book warm-cache failure — evidence + finding, 2026-10-07

## What happened
Fresh revision failed to build at 19:31 UTC (15:31 EDT) with:
`[qmd] part1-moments.qmd: staged part1-moments.html references 1 missing own
figure(s): part1-moments_files/figure-html/fig-moments-part-sampling-1.svg`
raised by tlda's own staging check (`stageRootOutput`), not quarto.

## CORRECTION 2026-10-07 ~17:10 EDT — PARTIALLY REFUTED, then resolved ~17:30
Cold retries post-purge failed identically on both projects (observed fact).
The inference "cache is not the mechanism" was WRONG: homework went green
at 21:26 UTC when `#| cache: false` was added to its two failing figure
chunks (diffed failing-era vs green-era source). Cache IS the mechanism;
the purge most likely never held because intervening auto-builds re-handed
cache back between purge and retry (absence verified once, not
continuously). Lesson: purge-then-green is correlation; cache:false-then-
green with a diff is the actual evidence. Book still red, same 1 figure,
same fix proposed, awaiting Skip's word (his file).

## The finding AS FIRST WRITTEN (refuted, kept for the record)
Trigger range `9044978e81ad...` (green) → `c0f136e5ff1b...` (failed):
9 commits, all deck work plus one homework-file edit. The Moments inputs
(`part1-moments.qmd`, `chapters/moments-sampling.qmd`, `chapters/shared-code.qmd`,
`chapters/ca-income.qmd`) are completely untouched in that range (verified:
`git log <range> -- <those files>` empty). An unrelated change broke the
Moments figure. Full shas in `trigger-range.txt`.

## Cache state at failure (source/ on the render box)
Only TWO knitr `_cache` dirs existed:
- `source/chapters/chapter-standard-deviation_cache`
- `source/part1-moments_cache`

`chapter-random-variables-and-moments` (20 R chunks, 7 plot calls) has NO
cache dir — leading hypothesis for why its plots re-rendered fine while
Moments hit cache and failed. Open: why standard-deviation (cached) passed
while Moments (cached) failed.

## Where the evidence lives
- iMac: `/Users/dhirsh3/apps/tlda/data/book-evidence-20261007/`
  (source/, output/, build.log, project.json, changelog, executor window)
- Mini (this dir): `build-status-failed.txt`, `trigger-range.txt`, this file.

## Caveats
- The readable error came from the staging check; quarto-side errors are
  still unreadable on the render box (logging commits not deployed there).
- Served pages stayed on the morning green throughout; only the new
  revision failed.
