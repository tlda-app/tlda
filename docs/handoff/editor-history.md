# TLDA items 1–2: editor recovery and document history

Sandbox branch: `fix/editor-history-integration`. No deployment or live data changes were performed. Other handoff items are separate coordinated work. Item 8 (outline enforcement) is excluded.

## Integration and source provenance

The original integration base was `origin/main` at `b70f219126e59feba74d4ee28071bd56d7a79b79`, inspected before integration. GitHub reports PR #2 merged externally at 2026-10-12 22:12:56 UTC through `de51415d05c5dff2b653df8c337a99d064a7255a`. That is now main. The final native sibling-checkpoint fix (`829fd15cd908360a7cc7a6c1455fdbd9e75c0b3a`) and replay evidence (`b035d6051e3f4932e6665a6eadcceff7a17aae7e`) descend linearly from it and need follow-up review; this worker did not merge main or deploy. These named source branches were inspected before integration:

| Source | Original tip | Integration |
| --- | --- | --- |
| `fix/held-incoming-choice` | `73ad19c91ed6a2a914e94e0cc1203e2eb5d04014` | Preserved original commit directly after main. |
| `fix/native-save-build-inputs` | `b7b6230f8f71deb98a0db0d773fb893677552104` | Rebased on held-choice work; remote commit `bc3dca32c635494b26f18ce9baf23a90a87676f5`. |
| `wip/chapter-deck-history` | `5a9b46117dc5d07c7e88aecac1e06d3f7d2394f6` | Rebased next; remote commit `9bdee7d541017cb47c7aadb3aed62a9b46ad1480`. |

The archive at `ee69c52174168ce6bbbf2f4f80b5d13e9db284a7/cloud-handoff` identifies 16 unapplied patches. The selected patches were checksum-verified. The history-publication receiver was integrated and tested before the sender. The NAV candidate/final-delta patches were inspected as leads and were not applied wholesale. No outline-enforcement patch was applied.

Shell GitHub access returns proxy `CONNECT 503`. Publication therefore used the authorized GitHub Git-data connector. Each remote tree SHA was compared against the corresponding local commit's tree before creating the next commit. The resulting branch is linear and descends from the inspected main; branch updates use fast-forward plus expected-head checks. Commit metadata differs from local rebase commits, while the trees are identical. Do not force-push the local metadata-only parallel history over the remote branch.

## What changed

- “Theirs” fetches the accepted incoming source, refuses an absent revision explicitly, replaces the held editor buffer, and uses the retained held revision as its publication baseline. Subsequent source-room updates cannot resurrect the old held text.
- Ordinary native checkouts fast-forward to the accepted full input commit rather than its filtered source projection. Distinct source revisions naming identical full-input trees retain source ancestry without moving an author’s follow-up branch. A clean native sibling checkpoint can adopt a later accepted descendant only when its exact full tree is already in that input history; both histories are retained. Dirty/diverged writer checkouts remain untouched. Room proposals retain accepted source ancestry even when a pending room edit and incoming native publication diverge; multiple Git conflict regions expose the held choice instead of a generic merge error.
- Native source-room saves build from the accepted full input tree, preserving unchanged dependencies, binary blobs, modes, and symlinks while applying accumulated room edits. Missing accepted refs/build trees fail explicitly. Room deltas are measured from shared room ancestry, so dependencies carried only by a wider accepted projection cannot become false deletions; actual author deletions still apply.
- Forked build workers track their private instance immediately on allocation and remove it on cancellation, parent disconnect, and ordinary completion. Real subprocess tests cover termination during materialization and preservation of a neighboring writer draft. SIGKILL cannot run in-process cleanup.
- The publication owner serializes accepted-output publication and version finalization. Workers defer their version report; stale/rejected output cannot announce a history version. History snapshots use the build instance's immutable source and an expected history tip.
- Known project-relative source paths open directly instead of waiting for the entire course file inventory. Cancelled source loads cannot create a stale room. Loading and failure states are visible in the editor.
- User panel moves persist the HUD anchor as well as shape geometry; reload retains the recovered position. Only actual position/size changes count as a layout choice.
- Deck shapes carry their actual source path, including repairing saved shapes whose geometry and URL were already current. Current-deck reconciliation retains managed historical deck shapes.
- Chapter comparison ignores generated navigation/numbering. Deck comparison matches stable slide IDs while preserving each version's own order. Inactive Reveal slides participate in spatial comparison even though Reveal leaves `aria-hidden` on the slide root; hidden duplicate descendants remain excluded.
- History navigation/close restores current reading. Historical column placement updates the comparison handle geometry, including horizontal deck alignment.
- Standalone decks use the same declared horizontal HUD flow as book decks, including tall overflow and navigation into the above-deck margin. The established presentation arrangement and above-deck margin rule remain intact.

## Real-content UI verification

The original `/workspace/qtm285-content` repository remained clean at `eff7e5e7c310665399964492555f50a867aca82a`. All edits used isolated copies with no origin remote, under `/workspace/tlda-verification`, linked through the normal CLI/project binding, source-room, daemon, build, publication, and browser pipeline. Only isolated loopback test servers (5192 and a fresh final-code instance at 5292) and their isolated daemons were started. The final instance uses its own copied course, projects, config, database, and source bindings. After explicit recovery authorization, only these isolated servers/daemons were stopped or restarted; the unused 5192 runtime was stopped to release memory. No active writer project was bound to them.

Chapter: `chapters/chapter-erm-union-bound.qmd`, isolated project `recovery-chapter`.

1. Opened the real source in big-chat, moved the partly offscreen editor using its normal Resize / move control, edited, saved, and observed the completed build.
2. Created a real held conflict: an unfinished browser title collided with a valid title published from the isolated native writer. “Ours / theirs / resolved” appeared.
3. Negative control: intercepted only the accepted-source response header to omit `X-TLDA-Source-Revision`. Clicking “theirs” displayed `Incoming version not chosen — Incoming source has no revision`, retaining the draft. Removed interception before the positive check.
4. Clicked “theirs” normally. The accepted title loaded. The held draft commit `95f0b6ec` remains an ancestor of adoption `c8821f62248ab62a82b57906c14ef3c88539cb46`; its title is recoverable from Git.
5. Typed “The comparison uses the same observations for every candidate model.”, saved, and observed build `bdc0313`. Reload retained the incoming title and later edit, with no return of the unfinished title. The source remained editable. The moved panel retained its measured screen position (`x=160.5`, `y=445`).
6. Opened actual before/after chapter builds, clicked Show diff, and observed the added prose highlighted. Closed history and used a normal chapter-heading click to return to current reading with editable source.

Deck: `decks/chapter-least-squares-in-r-slides.qmd`, isolated project `recovery-deck`.

The deck's full R dependencies were unavailable, so the isolated copy used `engine: markdown`. Its real source, slide headings, source binding, generated HTML, history, and browser pipeline were retained; this is **not** proof of full R execution or statistical output. A missing extension path was repaired in the isolated copy with a symlink to the existing tracked extension.

- Actual before build: `27c2cb1c1e0501344f1b588b3df40bde1ca8d7e9`; after build: `e711ef6`.
- Inserted `comparing-model-fits`, deleted `the-all-functions-model`, and reordered the existing `models` and `formulas-in-abstract` sections in the native copy, then submitted through the normal pipeline.
- Browser DOM inspection of both rendered versions confirmed their distinct original orders and unchanged IDs for retained slides. Show diff produced addition strokes on the inserted slide and deletion strokes on the deleted slide; the inactive-slide counterexample failed before the fix.
- Measured historical handle position equals historical deck `x - 10`, `y - 99999 / 2`. ID-based realignment changes placement without reordering either DOM.

## Simultaneous rendered comparison evidence

These are browser screenshots of the actual TLDA canvas, captured after ordinary history/version controls and canvas pan/zoom. They are not composite images or separately rendered approximations. Both full HTML documents/decks are on the canvas; the screenshots show corresponding reading regions together.

| Screenshot | Exact verified UI state |
| --- | --- |
| [Chapter: both rendered versions](editor-history-evidence/chapter-simultaneous.png) | Current `2878116` on the left, historical `cf0c79b218761df0e2f1f15ad5a1c5fce591e014` on the right. Unbalanced vs balanced real course SVG, 340 vs 500 source-pixel width, three-event vs two-event rendered probability equation. Both frames report a loaded 1400px image and 99 MathML nodes. |
| [Chapter: Show diff](editor-history-evidence/chapter-simultaneous-diff.png) | Same two full renders with Show diff enabled. Closing history left current source editable. Earlier ordinary chapter-heading navigation was verified before the embedded-resource adaptation. |
| [Deck: both rendered versions](editor-history-evidence/deck-simultaneous.png) | Current `f85b93283619650298bd7d6acfbabd4c2e8c5c4e` above historical `2b18ead` below. Models is slide 7 in current order and slide 5 in historical order. Changed real figure, 420 vs 600 source-pixel width, rendered three-term vs two-term expectation equation. Both figures load at native width 1400; both Models sections contain 12 MathML nodes. Re-align columns was used after the historical frame finished layout. |
| [Missing incoming ref refusal](editor-history-evidence/incoming-missing-revision-refusal.png) | Clicking theirs with the accepted revision header intentionally omitted preserves held text and reports an explicit refusal. |
| [Incoming adopted](editor-history-evidence/incoming-adopted.png) | Real accepted incoming source adopted from the held conflict. |
| [Editor position retained](editor-history-evidence/editor-position-retained.png) | Recovered panel geometry after reload. |

[Deck DOM and handle measurements](editor-history-evidence/deck-simultaneous-evidence.json) record distinct version order and stable IDs. The old deck x is 3870; the handle x is 3860. Old y is 1343; handle y is -48656.5 = 1343 - 99999/2. No DOM content or editor state was programmatically substituted for these browser checks.

Library saving was explicitly requested and attempted twice through its required current upload helper. Both attempts failed before upload with `hosted apps tools/list request failed: network`. No Library IDs exist. The committed screenshots are the durable fallback deliverables; they can be uploaded to Library when that connection works.

## OOM diagnosis, repair, and completed final-code replay

The fresh isolated instance at 5292 initially built browser edit `c449990`. Its next edit was interrupted by an OOM kill. Before recovery, the room retained all 11081 bytes (SHA-256 `50790aa7fb952fd7af54fa27c5b00bc1d7f69887c44b8d96e920217932fc92a5`). Recovery preserved those bytes; the normal queued pipeline completed build `17ca007`, and reload retained the editable source.

The measured 16 GiB cgroup used 12.17 GiB; roughly 8.9 GB was shared/tmpfs memory. Eight abandoned private build trees used about 8 GB of memory-backed `/tmp`. Each tree was identified as belonging to these isolated projects, checked against process cwd/root/file descriptors, and recorded before removing only the abandoned derived copies. The remaining source rooms, Git histories, and native files were preserved. The application defect was real: cancelling a worker or losing its parent bypassed async `finally` cleanup. The new worker cleanup handles both exits, including cancellation during allocation. This is not proof that every orphan had the same cause, and a direct SIGKILL still cannot execute cleanup.

The existing 16 GiB limit was unchanged; isolated build concurrency was reduced from two to one. The replay subsequently sampled 4.3–7.7 GiB, at most one private instance, and zero remaining instances after completion. The OOM/kill counters stayed at one. No manual cleanup was used between these completed replay builds.

The replay also exposed and fixed input/ancestry defects: equivalent full-input checkpoints could reject a later native edit, and dependencies carried by the accepted projection but absent from the room could be misread as deletions. The latter actually removed four data paths in the isolated copy during the first replay. They were restored from the prior Git blobs through the normal native-writer pipeline, then the complete conflict and follow-up workflow was repeated on `78b65b1e9`. The regression test fails with the old delta calculation and passes with the fix; it separately proves that genuine author deletions still apply.

Final real-deck sequence:

1. Entered an unfinished title and conflicting comparison text in CodeMirror, then saved through the normal UI. The expected invalid-YAML build failed; the draft remained held in room commit `87388d85d77a25a51d809b577fdc42da91d61863`.
2. Published valid incoming text from the isolated native checkout, including restoration of the four original data blobs. Accepted source `1b21815efb6c88c32ad1dc839e1922946ec7aba9` built `a36230a`. The browser displayed actual **ours / theirs / resolved** controls.
3. Clicked **theirs**. Adoption `1180c1f8c583e7e6fe6d381568ee3f1a5185c5db` retains the held draft as an ancestor. Its unfinished title remains recoverable with `git show`; the UI loaded “Least Squares — Final Native Incoming.”
4. Typed “This browser follow-up survives build and reload.” and saved. Build `b80150b` completed. After normal reload, copying the entire source through Ctrl+A/Ctrl+C exactly matched the expected file; the unfinished title was absent, the source remained editable, and the room, published source, and native checkout converged to the same bytes. The native checkout retained all 3231 tracked inputs; relative to its adapted starting commit, only the requested deck source differed.

5. Repeated the browser edit/save/build/reload. Build `ce1ca32` completed, and the second full editor copy after reload matched the expected source byte-for-byte. This second save exposed the remaining native sibling-checkpoint guard: the native checkout held an equivalent prior input tree under another commit ID, so it stayed one edit behind. Final fix `917e79be7` admits only proven exact-tree ancestry, creates a commit with the accepted full tree and both histories as parents, then uses `merge --ff-only` to advance a clean work branch. Dirty and genuinely diverged checkouts still refuse. Its regression fails without the fix. The isolated native daemon loaded it and advanced to `6080b032`; both prior histories remain ancestors. Final room, published source, browser copy, and native checkout now all agree, with 3231 tracked inputs and only the requested deck source changed from the adapted starting commit.

Evidence: [held conflict](editor-history-evidence/final-held.png), [theirs adopted](editor-history-evidence/final-adopted.png), [reloaded title](editor-history-evidence/final-reloaded-title.png), [reloaded edit](editor-history-evidence/final-reloaded-edit.png), [editor detail](editor-history-evidence/final-reloaded-editor.png), and [replay measurements](editor-history-evidence/final-replay-evidence.json). The earlier chapter/deck comparison screenshots remain the evidence for simultaneous full rendered versions, equations, figures, distinct slide order, and aligned handles.

## Checks and remaining verification

Passing focused checks: held-choice (7), native build inputs and incoming ancestry (8), history publication (8), multiple-conflict room recovery (1), HTML/chapter/deck identity and source-shape (11), HUD anchor/deck flow (24), and cancelled/disconnected worker cleanup (2); 61 tests total. The final affected recovery run passes all 18 tests. `npm run build` and `npm run lint:guards` pass. Build emits existing chunk-size/dynamic-import warnings.

A broader check of four existing source-room suites fails nine tests before exercising their assertions: their harnesses omit the now-required `serializedPublication` dependency. This mismatch is also present on base `b70f21912`; it is not a claim that the full suite passes.

The final broader `daemon/git-project-sync.test.mjs` check passes 9 of 12 tests; the same three parent-count/actor assertions fail against the pre-follow-up module (`042db8713`). These existing failures are recorded separately from the focused checks.

The build-instance/cleanup run passes 14 of 15 tests; the existing build-instance fixture calls the absent `lifecycle.bootstrap` API before reaching its assertion. This is recorded separately from the two passing real-process cleanup tests.

CI was checked through GitHub APIs at 2026-10-12 22:15 UTC on published head `b035d6051e3f4932e6665a6eadcceff7a17aae7e`: zero check runs, zero workflow runs, and no commit status entries (combined status `pending`). No CI pass is claimed.

Environmental limits and follow-up acceptance:

- Full R rendering remains unverified: R exists, but `knitr`, `ggplot2`, `tidyverse`, and other required packages are absent; external package downloads fail through the proxy. Re-run the copied real deck with its normal R engine in an equipped environment before production acceptance.
- CDN requests for MathJax, WebR assets, and some tldraw assets fail here. The final comparison copies use Quarto MathML and embedded resources, so the added comparison equations and real course figures render independently of those downloads. Three R helper includes are disabled in the Markdown-engine deck copy. Original custom-macro equations and WebR output still show failures in the deck; the screenshots retain those failures rather than concealing them. This is rendered history/layout proof, not full statistical-output parity.
- The first cold deck source-room open exceeded the existing 10-second timeout; the editor displayed the error explicitly, and a normal reload opened the warm room. Cold-room latency needs another check in the target environment.
- The copied deck's dark appearance produces low-contrast text; light appearance was selected through normal preferences for readable evidence. No theme rewrite is included.
- These are isolated browser checks, not a production acceptance or deployment claim.

## Operator handoff and overlap

Review this one integration branch. Rebase it on a freshly fetched main if main advances, rerun affected checks, then use rebase/fast-forward delivery. Deploy/restart/publishing are separate operator actions and were not performed here. When rolling out separately, the history receiver must precede the worker sender; workers must not emit deferred-finalization reports to an older receiver.

Coordinate other handoff workers and the Zed↔TLDA bridge against this remote branch. History receiver is local commit `92694cc5a` and worker sender is local commit `53ce3a471` (both are already in the remote integration history); their shared files are `server/lib/build-dispatch.mjs`, `server/lib/build-runner.mjs`, `bin/build-worker.mjs`, and `server/lib/build-history-transport.test.mjs`. The cancellation cleanup also touches `server/lib/build-instance.mjs` and the new cleanup module/test. Reuse these changes rather than applying the archive patches again. This branch does not change Quarto source-line stamping or `mcp-server/lib/document-view.mjs`; candidate `6ea391ac21f0e507a9f401d0b8500f392aeea3d9` changes `server/lib/build-quarto-project.mjs` and `server/lib/build-quarto-stage-cleanup.test.mjs` and remains separate. Coordinate the Zed↔TLDA bridge work against the remote branch head. Shared editor changes are in `src/shapes/FleetSourceEditorShape.tsx`: source-path resolution; async load cancellation/loading/errors; incoming-source adoption and source-room lifecycle. The bridge worker reported no code edits at coordination time. Other touched UI paths include `src/overlays/FleetHUD.tsx`, `src/loaders/createShapes.ts`, `src/htmlCompare.ts`, `src/hooks/usePageColumn.ts`, `src/hooks/useShadowOverlay.ts`, `src/hooks/useWholeDocumentDiff.ts`, `src/shapes/document-pages.ts`, and `src/shapes/document-flow-axis.ts`. Integrate bridge work after review against this branch; do not start another live repair.

## Next deck-writing enhancement (proposal only)

Keep one canonical deck source and one build identity. Add two view placements of that same rendered deck on one canvas: the existing preview arrangement and a spacious vertical writing arrangement. The writing placement should space consecutive slide extents by **one ordinary slide-height blank gap**, using the configured slide height rather than the tallest overflow extent. Let each view refer to the same stable slide IDs and let the single source editor keep writing the same file.

The smallest implementation boundary is view arrangement metadata on deck placement plus the existing deck bridge's layout/extent reporting. Make document-flow/HUD geometry and history alignment read that arrangement (vertical for writing, horizontal for preview). Preserve overflow inside the slide's measured content while computing the blank gap from ordinary slide height. Existing source anchors can route either placement to the same file/line. This avoids duplicate editable content and a new linked-canvas synchronization mechanism. It is deliberately not implemented in items 1–2.
