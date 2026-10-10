# Missing-figure build failures — resolution note, 2026-10-07

## Outcome
- `homework-random-variables-and-moments`: GREEN 21:26 UTC after `#| cache: false`
  added to its two failing figure chunks (plot-shifts-y, plot-shifts-solution).
- `qtm285-book`: GREEN 21:51:47 UTC after the same one-line fix on
  `fig-moments-part-sampling` (applied + submitted by app-consultant-4).
  Verified read-only ~02:10 UTC Oct 8: status success, 5 of 5 roots linked,
  part1-moments staged with its _files. Second cache:false-then-green data
  point with a diff — mechanism confirmed twice.
- `homework-random-variables-and-moments`: still GREEN at 23:50:45 UTC (later
  build also success — Skip's ongoing edits are rendering).

## Mechanism (as established)
knitr chunk cache. A figure chunk hitting warm cache returns markup referencing
a figure file that nothing regenerated in the fresh build instance; tlda's own
staging check (`stageRootOutput`) refuses the page. Quarto exits 0 throughout,
which is why the failure surfaces only at staging.

## Why the purge didn't fix it (the trap)
Purge verified absence ONCE, not continuously. Skip was pushing repeatedly;
each push auto-built and handed cache back into the live source tree between
my purge and my retry. The cold retries ran warm again. Lesson, general form:
a verification separated in time from the action it licenses is not a
verification. "Verified once, not continuously" is the hole that produced the
confident wrong conclusion "cache is not the mechanism."

## Correlation vs evidence, for the record
- purge-then-green (twice overnight): CORRELATION. Never test it again as proof.
- cache:false-then-green with a diff (homework): EVIDENCE. The diff is the proof.

## Open (not blocking)
- Why only SOME cached figure chunks fail (sd's cached chunk passed; rv-moments
  has no cache dir at all and re-runs). The per-chunk invalidation pattern is
  unexplained. If it matters, the preserved `_cache` dirs are the material.
- Systematic prevention: every figure chunk in the course is one bad cache
  away from this. Options (global cache:false for figures, cache-bust on
  seed, stager fallback) are undecided and need Skip.
- 30,992 project dirs / 120G on the iMac (mostly dead probes) is the real
  disk pressure. Curation is a daylight job with Skip's word. Do not bulk-delete:
  student submissions live only there.

## Evidence locations
- iMac `/Users/dhirsh3/apps/tlda/data/book-evidence-20261007/` (2.4G: failing-
  era source incl. both `_cache` dirs, prior output, build log, records)
- iMac `/Users/dhirsh3/apps/tlda/data/hw-evidence-20261007/` (501M: same set)
- Mini `~/work/tlda/book-evidence-20261007/` (failure text, trigger range shas,
  FINDING.md) and `~/work/tlda/hw-evidence-20261007/failure.txt`
