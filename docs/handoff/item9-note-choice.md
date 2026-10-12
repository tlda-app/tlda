# Item 9: note choices and plan readback

Draft PR: https://github.com/tlda-sandbox/tlda/pull/3

The `annotations` MCP result now includes a note's offered choices and its valid
selected answer. It retains the original note text, markdown, math, and links.
Plain notes and invalid/unselected answer indexes retain their existing output.

The first button was also blocked when a note overlapped a document created
later. The locked document's `sendToBack` index update was silently discarded by
tldraw, leaving its transparent iframe above the visible note. The existing page
ordering call now runs with `ignoreShapeLock: true` scoped to that call. Pages
remain locked; iframe pointer events, note coordinates, and button handlers are
unchanged. No outline policy or enforcement is added.

## Retained candidate and ownership

Archive: `ee69c52174168ce6bbbf2f4f80b5d13e9db284a7/cloud-handoff/chat-plan-o1.patch`.
SHA256: `ae83da5f7f1ddeabd4441457a40d5182e654d8a50bdd95c14d37e3eca8bb39bf`.
Only its note-formatting change was retained. The fleet-store index/projection
candidate remains with the separate reliability task; this PR changes no
store-query code. The existing plan implementation is exercised with a narrow
mark projection and through native MCP against the normal server.

This work was tested with PR #2's deck-source/history changes, then rebased onto
sandbox main `829fd15cd908360a7cc7a6c1455fdbd9e75c0b3a`, which also contains
PR #4's native-checkpoint follow-up. That last update only changes daemon files;
the tested browser/server paths are identical. The editing/history owner
cleared the shared page-ordering file before this fix.

## Evidence

All browser actions used ordinary Playwright clicks/taps in the real built app;
no forced clicks or substitute HTML surface. The source files were unchanged
copies of repository documentation and real course material, submitted through
the source-room API and rendered by the normal Markdown/Quarto pipeline. The
server, fleet database, projects, and test identities were isolated on loopback
port 5189. Only these inactive copies were mutated.

- [Before: iframe intercepts the first button](item9-evidence/first-button-before.json),
  with [screenshot](item9-evidence/first-button-obstructed.png). The button center
  was `(1149.82, 306.71)` and an ordinary click timed out. The note's z-index was
  8001; the document's foreground was 8003.
- [After: the same point hits the button](item9-evidence/first-button-after.json),
  with [selected](item9-evidence/first-button-selected.png) and
  [cleared](item9-evidence/first-button-cleared.png) screenshots. Mouse and touch
  each select answer 0 and clear it back to -1. This is the previously obstructed
  first choice, not the second choice outside the iframe.
- [Native MCP choice transcript](item9-evidence/native-mcp.json) shows source
  retrieval, offered choices, `selected: Keep wording`, and cleared selection.
  [Outcome](item9-evidence/choice-outcome.json) records unchanged source/note text,
  the locked page, iframe text selection, and the retained link destination.
- [Native mark/thread/plan transcript](item9-evidence/native-plan.json) shows exact
  course quotes, document-order placement despite reversed message order, an
  unplaced question, the originating chat ID, and the intact document link.
  [Outcome](item9-evidence/plan-outcome.json) records unchanged original chat and
  course source. Repeated earlier sandbox messages are excluded by `since`.

Source SHA256 before and after:

| Inactive project/file | SHA256 |
| --- | --- |
| `item9-chat-reading/chat-rendering.md` | `03b1b2b6159e9d24666c41d8d2a012a24bc7f1b09436c0e3af87187d60c14175` |
| `item9-moments-deck/rv-head-tail-slides.qmd` | `d6b7cd2150ee57792a99f672eee8620be52d621352597f19e66b8f04cae80a8e` |

## Validation and operator replay

`npm run build` passes (TypeScript and Vite). The following reports 32 passing
tests, including the slide-reconcile harness's seven cases. The lock-scope
assertion fails if the ordering call reverts to the old unscoped call.

```sh
node --import tsx --test \
  src/loaders/createShapes.slides-reload.test.mts \
  tests/slides-source-history.test.ts \
  mcp-server/format-annotation.test.mjs \
  mcp-server/chat-plan-output.test.mjs \
  mcp-server/chat-plan-order.test.mjs \
  shared/chat-marks.test.mjs \
  test/chat-marks-reach-renderer.test.mjs \
  tests/chat-markdown-chip-drag-boundary.test.mjs
```

ESLint passes on the changed MCP files and the two replay scripts. The existing
UI files retain exactly their baseline diagnostics (six `no-explicit-any`
errors); [the comparison](item9-evidence/lint-comparison.json) records them.
The `.mts` harness is outside the repository's ESLint configuration and is
executed by the command above. `git diff --check` passes.

To replay the normal-app checks, create inactive `item9-chat-reading` and
`item9-moments-deck` projects on a separate local server. Submit `docs/chat-rendering.md`
as `chat-rendering.md`, and the course's unchanged `rv-head-tail-slides.qmd` plus
a RevealJS `_quarto.yml`, through `/api/projects/:project/source-room/files`.
Wait for both normal builds to succeed. Use separate config, fleet/classroom
databases, data, upload, and project directories, with database and store both
set to `http://127.0.0.1:5189`. Do not point this at an active project.

Run from the repository root with that config selected:

```sh
export TLDA_CONFIG_DIR=/path/to/isolated/item9/config
export TLDA_ENV=item9
export TLDA_ITEM9_EVIDENCE=/tmp/tlda-item9-evidence
node docs/handoff/item9-evidence/choice-probe.mjs
node docs/handoff/item9-evidence/plan-probe.mjs
```

The probes refuse a different store/database URL. They require Chromium at
`/usr/bin/chromium`; the plan probe only communicates with its local sandbox
identities. The choice probe creates/reuses the acceptance note, then clears its
answer after both mouse and touch checks. The plan probe appends one local chat
with marks. Neither edits document source.

## Remaining limits

- No PR-triggered CI workflow is configured in this checkout. Check-runs,
  combined status, and workflow runs are inspected on the delivered PR head;
  absence of checks is not a CI pass. Local test/build evidence is above.
- The sandbox reported failed CDN/subresource loads and a read-only default
  client-log path. The actual document, controls, and native MCP workflows were
  exercised despite these environmental warnings (one screenshot shows the
  subresource toast).
- Link preservation was checked as exact markup/URL plus rendering the linked
  material. A plain Markdown note-link click did not produce the expected popup;
  no claim of repairing that separate click route is made. Existing chat link
  and agent-highlight regression tests pass; those implementations are unchanged.
- No store-query/index repair, query-performance claim, full editor gesture
  audit, or live acceptance is included. No active writer/project changes,
  deployment, live restart, or student-site publication was performed.

Keep this a sandbox draft until reviewed. Rebase onto the then-current target
and use fast-forward delivery; do not merge or force-push a shared branch.
