# Merge-bot spec: background integration

Prescriptive. Authority is Skip's 21-section TLDA Book Model (#8935330,
10/3, his own spec) plus tonight's pointers. The one open question stays
open per instruction.

Correction 10/7: §1 below was rewritten because the prior version quoted
sentences ("integration policy", "re-link all members to their respective
heads", "current integration choice", "unifying the member histories",
"no merges happen at read time", "drives forward by watcher messages")
that do not appear in #8935330 and carry wrong section numbers. Caught by
the merge-hunt report (id 9101482); confirmed by reading the full doc.
Every quote below was verified against retrieved message text.

## 1. Policy (real §17 + §18)

- A separate bot *"may exist outside the interactive book-authoring
  architecture"*, running *"explicitly when requested; or automatically
  at low priority"* (§17).
- Its pipeline: collect new source work → merge into an integration
  branch based on main → inspect artifact provenance → identify
  artifacts it considers stale → attempt rebuilds → record
  success/failure/status (§17).
- It may use the concepts current / stale / needs rebuild / rebuild
  failed / not yet integrated. *"Those are integration semantics, not
  interactive authoring semantics"* (§17).
- Leak-backward ban: integration judgments *"must not leak backward and
  cause the ordinary book-authoring path to reopen dead dependency
  edges"* (§17).
- Status is metadata the linker may use for TOC presentation
  (e.g. Chapter 2: rebuild failed). Direction is bot → status → linker
  → TOC, never the reverse. *"Display status has no compilation
  authority"* (§18).
- Ownership: the optional integration bot owns integration branches,
  global freshness judgments, opportunistic rebuilds, and rebuild
  status (§19).
- No new merge process unless needed: *"ps do not build a new fucking
  merge process unless one is fucking needed"* (#9077462) /
  *"tlda project merge is a fucking thing"* (#9077471).

## 2. What integration is not

- Not interactive invalidation: no global cross-book invalidation, no
  provenance-driven interactive invalidation, no rebuild-on-merge or
  rebuild-on-library-change across dead boundaries (§20 non-goals;
  §17 leak-backward ban).
- Not display-driven (§18). Not compilation at link time: *"Linking
  never causes compilation"* (§15).
- Not a new merge process (#9077462). The manifest watcher only
  append-creates projects/branches for newly seen manifest items (§13).

## 3. Library (same model, for the implementer)

- *"no. the library is dead"* (#8934425). *"like the complete set of
  versions of everything is metadata for each build, inc. library"*
  (#8934436).
- Library edit → chapter edit retrigger is behavioral: *"yes. i mean
  presumably if you are editing a library, you're doing it to support
  a chapter edit"* (#8934478) *"but that's like, behavioral not like,
  app stuff"* (#8934486).

## 4. OPEN: is §17 the background optimistic build/merge process?

Tonight's pointer (#9077412 *"we discussed a fucking like"*…;
#9094734: *"And there was a discussion of, like, basically,
background merge bot to some extent."*) has two clauses, and the
10/6–7 hunt (report id 9101482) mapped each onto a distinct older
discussion lineage — neither of which is the Oct 3 evening §17 text:

- Clause A (background optimistic build/merge, as-up-to-date-as-
  possible) → closest single match is the Oct 1–2 class-chief
  discussion (#8833811 *"optimistic rebasing…"*, #8833841 *"but when
  new edits come we rebase so we dont sit with a million stale
  chapters"*, #8833818 viewed-first + background-rest), with a tail
  through Sept 28 (#8701709 *"don't wait for the entire book to
  rebuild…"*, #8701836–49 rebuild/link/roll-forward), Sept 10–12,
  and the Aug 18–19 server-rebase/build-queue design session.
- Clause B (tlda project merge, filtered branches, "thought that
  through already") → Aug 18 origin (#2977994 filtered branch/clone)
  → Aug 22 "tilde merge" design (#3194999, #3195066) → Sept 2 naming
  (#3585998 *"it should be tlda project merge"*) → Sept 26 merge-back
  rule (#8611322) → Oct 6 2:44am same-night precursor (#9065873–905).

Measured negatives: no "background merge bot" discussion older than
Oct 6 exists in searched traffic; "optimistic" is build-related only
at the pointer + #8833811; "integration choice" / "unifying the
member histories" appear only in Oct 6 agent-authored messages (see
the correction note at top — they were never his).

What the evidence does and does not settle: the pointer's mechanisms
each predate §17, so the pointer reaches back to older conversations,
not solely to the Oct 3 text. But "pointer = §17 bot?" can be
settled only against the real §17 text above and, for what he meant,
against Skip. Still open; asking him is last resort.

- GAP: bot deployment unspecified — §17 says only *"may exist
  outside the interactive book-authoring architecture"*.

## 5. Acceptance

1. Bot merges source into an integration branch based on main,
   attempts rebuilds, records status (§17 pipeline).
2. Integration semantics never leak into interactive authoring (no
   reopened dead edges).
3. TOC/status reflect recorded integration status only; display
   never drives builds.
4. No read-time merging anywhere on the path; no new merge process
   exists.
5. The §4 question is answered by a found discussion or his word —
   never by assumption.
