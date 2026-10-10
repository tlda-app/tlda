# Deck build mv0402gw-1 (seq 78257) — evidence for linearize-restore, #9156550 window

Read 2026-10-08 ~23:00Z by solutions-build seat via existing iMac SSH
(`ssh -i ~/work/.agent-keys/imac-compute dhirsh3@imac.cormorant-matrix.ts.net`,
host mini.local as skip). All paths below are absolute on the iMac (user
dhirsh3); nothing here lives in the Mini checkout.

## Absolute paths

- Retained artifact:
  /Users/dhirsh3/apps/tlda/data/executor-cache/.build-artifacts/chapter-bias-and-coverage-slides/main/decks_chapter-bias-and-coverage-slides.qmd/mv0402gw-1
- Provenance:
  .../mv0402gw-1/provenance.json
- Selection record (now points past this build — see below):
  /Users/dhirsh3/apps/tlda/data/executor-cache/.build-artifacts/chapter-bias-and-coverage-slides/main/decks_chapter-bias-and-coverage-slides.qmd/selected.json
- Executor log (build-version + publish spans):
  /Users/dhirsh3/apps/tlda/log/executor.log  (span: lines 582660-582683)
- Server log (admission record):
  /Users/dhirsh3/apps/tlda/log/testing.log  (admit: line 176944)
- Project build log (latest build ONLY — 78257 span overwritten):
  /Users/dhirsh3/apps/tlda/data/projects/chapter-bias-and-coverage-slides/build.log
- Build queue (read-only):
  /Users/dhirsh3/apps/tlda/data/projects/.build-queue.sqlite (table build_submissions)

## Bounded retrieval commands (each read-only, run on iMac over the SSH above)

cat .../mv0402gw-1/provenance.json
sed -n "582660,582683p" /Users/dhirsh3/apps/tlda/log/executor.log
sed -n "176944p" /Users/dhirsh3/apps/tlda/log/testing.log
sqlite3 -readonly .../.build-queue.sqlite "SELECT id,project,substr(revision,1,7),state,terminal_reason,created_at,updated_at FROM build_submissions WHERE id=78257;"

## Answers

1. Shadow version RECORDED. Executor.log: `[build:chapter-bias-and-coverage-slides]
   Version b168ea8 recorded` then `doc-version sentinel updated: b168ea8
   src=dd6575f108a5e64b22d7083df09078972db8e7ad seq=78257 (0 errors, 0 warnings)`.
   Sentinel hash: b168ea8. This is the "Version recorded" line; no "No version
   recorded" line exists for this build.
2. Publish: no separate published/refused/stale outcome line and no lock-wait
   line exist in the span. Publish timing present: `buildDocument→publish 0ms`
   (worker spans line) and `tail -- publication→record 0ms, recordBuildResult
   16ms`. Queue row 78257 state=complete, no terminal_reason.
3. Timestamps: queue created 2026-10-08T22:28:57.718Z → updated 22:29:50.533Z;
   provenance retainedAt 22:29:44.417Z; reported publication 22:29:45Z falls
   between retain and record. Executor.log lines carry no wall-clock stamps.
4. Artifact intact (not lost bytes): provenance names srcRev
   dd6575f108a5e64b22d7083df09078972db8e7ad; output holds 223 files including
   decks/chapter-bias-and-coverage-slides.html at 657081 bytes. Live selection
   has since advanced to mv04pep9-1 (523eb8b, selected 22:49:26.636Z, seq
   78259) — mv0402gw-1 superseded, bytes retained.
