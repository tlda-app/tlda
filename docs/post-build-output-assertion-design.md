# Post-build output assertion (built 2026-09-29)

Date: 2026-09-29. Context: the linear-deck incident. A build published 42
pages where 49 were expected, reported success with errors 0 — and did it
to the deck he teaches from. The mechanism underneath: re-rendering a deck
input under the linear profile deleted its beside-source outputs (quarto
stale-output cleanup), the deck publish ran afterwards, found nothing, and
returned false silently, and the missing-deck path logged one quiet `[qmd]`
line and dropped the pages. Two stacked silences, success reported.

Built the same day as `assertNativeQmdOutputsComplete` plus
`prunePagesForDeletedSources` in `server/lib/incremental-qmd-build.mjs`,
wired into the final `linkNativeQmdOutput` only (per-unit links run with
the queue draining, so unrendered units are expected there). One addition
the design did not anticipate: the seed join only adds, so a deleted
source's page persisted stale across builds (measured with a probe), which
would have made the orphan half refuse the first build after any
legitimate deletion. The prune removes undeclared rows whose source is
absent and named in the change set, loudly, before the assertion counts;
the assertion then throws only on unexplained absence. A null change set
(whole-project scope from unreported changes) prunes nothing and skips the
orphan half: with no record of what changed, absence proves nothing either
way. That is the safe default, stated here because the whole-project path
is exactly where a future reader would expect pruning to happen. Tests in
`server/lib/build-qmd-output-assertion.test.mjs` (13).

The `[build]` markers added on missing output (44c9f4bb6) catch the next
*instance*. This design catches the *class*.

## What this check is not

It is not the served-inventory count. Seven `/decks/` entries in `pageFiles`
is the cheap observable of check 1 below — but by the time the inventory
drops, the bytes are already live. An implementation that watches served
state is the easy wrong version: it detects the damage after publication.
The gate must run on the assembled tree pre-swap and refuse success there.

## Rule

Extend the scope-totality rule to outputs: **no silent drops, no silent
orphans.** At the end of the build, after assembly, before success is
reported or the tree swaps:

1. Every declared source (Quarto book roots + deck pairs) has a published
   page in the assembled tree, or a `[build]`-marked failure was logged for
   it during this build. Otherwise refuse success loudly.
2. No published page lost its source unless the change set contains that
   source's deletion. Otherwise refuse success loudly.

## Why deletion-aware

A deleted chapter must still succeed; that is legitimate shrinkage and the
assertion must not fire on it. The check needs the change set (which the
build already has): expected pages = prior manifest pages − deleted sources
+ added sources, and every missing page must trace to either a deletion or
a marked failure.

## Where the gate runs

On the assembled tree pre-swap, not on served state. By the time the
served inventory drops, the bytes are already live — the inventory count
(seven `/decks/` entries) is the cheap observable of check 1, not the
check itself. The refusal must block the success report (and hence the
swap), the same way `quartoBookToc` throws on a missing chapter today.

## The build that never reaches the gate

The gate above runs pre-swap, so it catches a build that assembled the
wrong tree. Measured 2026-09-29: a whole-book render failed mid-build and
the failure was never recorded at all — the card read `status error,
phase build` with `errors: None, log length 0`, while the instance holding
the only copy of the reason was cleaned up. No assembly, no record, no
trace on either side.

So the assertion needs a companion: **a build that starts and neither
succeeds nor records a failure is itself a defect.** The lifecycle must be
able to say, for every accepted build, which terminal state it reached —
and "accepted but neither published nor failed" has to page someone
rather than sit as a stale in-flight card. This half is a liveness
property on the record path, not a content property on the tree, and it
belongs wherever the lifecycle's terminal states are defined rather than
in the assembly gate.

## Precedent in the tree

`quartoBookToc` throws when a declared chapter has no render — chapters
already fail loudly. Decks were the gap ("a missing deck was silent"),
and the general form covers every artifact the pipeline produces, not
just decks.
