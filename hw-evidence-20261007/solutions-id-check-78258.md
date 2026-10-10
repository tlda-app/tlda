# Solutions exercise-ID check: mv04oku4-1 vs current week3 handout target

Read 2026-10-08 ~23:05Z. Solutions artifact mv04oku4-1 (srcRev dcc5fa5, seq
78258) vs handout project homework-bootstrap (srcRev 5b6322ad, seq 77975,
built 2026-10-07T01:26:29Z, retained muxffnbm-1). Local copies:
hw-evidence-20261007/mv04oku4-1-solutions.html (212071 bytes),
handout-bootstrap-current.html (110644 bytes), solutions-dcc5fa5-source.qmd
(821 lines, 48031 bytes), handout-5b6322ad-source.qmd.

## Exact ID difference (the 11-vs-13 proof)

Handout renders 13 `exr-` anchors; solutions renders 11. Set difference,
solutions MINUS handout = empty; handout MINUS solutions = exactly:

- exr-hw3-d12 (handout source line 893, renders "Exercise 13.12 (The Only Die
  You Have Is A d12)")
- exr-hw3-third-answer (handout source line 941, renders "Exercise 13.13
  (A Third Answer)")

Root cause is TWO MISSING LABELS, not missing content. Solutions source has
all 13 exercise statements plus full solutions, but two blocks are bare:

- source line 732: `::: {.callout-exercise}` + "#### The Only Die You Have
  Is A d12" — renders unnumbered "Exercise The Only Die..." with NO anchor
- source line 775: `::: {.callout-exercise}` + "#### A Third Answer" —
  renders unnumbered "Exercise A Third Answer" with NO anchor

No `@exr-hw3-d12` / `@exr-hw3-third-answer` cross-refs exist in either source,
so nothing dangles; the cost is unnumbered rendering plus no linkable anchors
for marking. Fix: add `{#exr-hw3-d12}` at line 732 and
`{#exr-hw3-third-answer}` at line 775, matching handout IDs exactly.

## Transitive assets

Solutions HTML references 30 local assets (2 katex via ../_assets, 13
figure SVGs, 15 libs incl. bootstrap/clipboard/quarto-html/image-toggle/
drawable-tldraw). All 30 verified present inside the retained artifact
output dir (checked=30 missing=0, iMac file-existence test). Figures cover
every rendered exercise section including the two unlabelled blocks' tables
(text-only, no figures needed).

## Supported installation path (for course owner; NOT executed)

1. Owner adds the two labels above to homework-bootstrap.solutions.qmd and
   submits a new accepted revision through the daemon Git path (same
   supported route as dcc5fa5).
2. Supported rebuild (`tlda build` / accepted-revision retry only if the
   recorded build fails); verify 13/13 exr anchors + asset resolution.
3. Install through the existing week3-homework classroom route: solutions
   source front matter already names tlda-classroom-assignment
   "week3-homework" (server pic) and the published handout zip URL, so the
   binding exists server-side; local Mini classroom.db holds zero
   assignments (verified read-only — live state is on the classroom
   server, not asserted here). `tlda project publish <name> --from
   <preview>` is the class-site delivery mechanism if a site publish is
   also wanted. No install/publish run by this seat; awaiting sequencing.
