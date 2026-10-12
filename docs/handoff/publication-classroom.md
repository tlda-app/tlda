# Publication and classroom handoff

This is a sandbox draft for items 6 and 7. It contains no deployment, student-site
publication, active-writer migration, or outline enforcement. Full-course visual
acceptance and Windows desktop acceptance remain open. Passing API checks below
do not stand in for those surfaces.

## Source and dependency map

The retained packet is
[`cloud-handoff` at `ee69c521`](https://github.com/tlda-sandbox/tlda/tree/ee69c52174168ce6bbbf2f4f80b5d13e9db284a7/cloud-handoff).
All 16 patch checksums were verified before integration. App candidates were
reconciled in the following order, then rebased onto current main
`829fd15cd908360a7cc7a6c1455fdbd9e75c0b3a` after PR #2 and the native
checkpoint correction reached main externally.

| Source | Retained tip / dependency | Result |
| --- | --- | --- |
| `app-recovery/publication-static` | `663e671bf1c8cdc13f145ab1cd74f5415440ef18` | Shared physical publication, gated iframe bridges, legacy book redirects retained. |
| `app-recovery/publication-base` | `18805653899cf7499c39c4741d29d3e82c9921f1` after STATIC | Destination base drives file manifests, assets and document URLs. |
| `app-recovery/post-preview` | `5c2ccae3f16230361b8463f9d7617626ded58573` after STATIC/base | Exact reviewed tree, withdrawal, local preservation and retry retained. |
| `app-recovery/frozen-issued-template` | `23d7b8696b54f7e97860ddfdbad9a19572158ce6` | Immutable source/archive/member tuple and configured origin reads retained. |
| `instructor-publication-delta.patch` | STATIC + final POST; overlaps frozen classroom route | Merged explicitly into the same classroom router. Instructor and return links use the publication; private work stays on the configured store. |
| `app-recovery/windows-classroom` | `9963463b688a141a5fc0d146735d6cc29d8acc3e`, separate baseline `788b0c2fe29ae97e03c624d49be6ec513f467832` | Drivers relocated to `bin/windows-classroom`; manual workflow reconciled into this app repository. Unrelated Windows-baseline workflows and library tooling are not overlaid onto the app. |
| Destination workflow and binding patches | `pages-test-ready-only.patch`, `pages-live-ready-only.patch`, `publication-workflow-binding.patch` | Remain unapplied downstream. The local acceptance command exercises their tracked-public-file preparation rule. No Pages workflow was dispatched. |
| Publication-history receiver/sender | Already in merged PR #2 | Reused from main, not applied again. Receiver must precede worker sender in any separately authorized rollout. |

The native-checkpoint correction previously delivered in PR #4 is now in main.
Its [editor/history handoff](https://github.com/tlda-sandbox/tlda/blob/934f8c1ab9f31789f29bef41ce4283f25a9d3909/docs/handoff/editor-history.md)
was read before rebasing. This branch does not edit native synchronization or
editor/history behavior. Shared-file integration points are the publication
mount and private rendered-document reads in `server/unified-server.mjs`, and
classroom metadata admission in `server/routes/projects.mjs`. Coordinate later
integration with the viewport adapter owner; no competing viewport adapter is
included here.

The real asset check also required a focused `stageRootOutput` repair in
`server/lib/build-quarto-project.mjs`. Reconcile that function with the separate
source-line/staging-cleanup candidate `6ea391ac21f0e507a9f401d0b8500f392aeea3d9`
through the parent. This branch does not apply that candidate or change source
line stamping.

## Reconciliation fixes

- Preserve `location` and fragments when carrying `course` through a mode switch.
- Match retained `_book/` assignment coordinates to `book/` publication pages,
  with exact routed-page matching rather than an arbitrary suffix match.
- Redirect legacy app paths on a mounted publication to that mount's shell and
  location query, retaining the course marker. Missing documents still fall
  through to a missing-file response, including when mounted before a SPA.
- Retain actual adjacent companion asset directories referenced by Quarto's
  generated handout. Quarto named `homework-setup.handout_files` after its source
  while emitting `homework-setup.html`; the old output-name guess omitted its
  scripts and stylesheets. Copy only the referenced companion trees, materializing
  their symlinks. Also retain individually referenced adjacent resources such as
  a submitted image, which need not live in a companion directory; unrelated
  sibling HTML pages are not copied.
- Admit entitled classroom people to submission metadata and rendered pages
  using the existing `documentAccess` predicate. The previous operator admission
  gate rejected a student before reaching that predicate. Source and mutation
  routes retain their gates; ordinary project admission is unchanged.
- Verify the returned ZIP digest and compare its actual member bytes to the
  already verified issued member. A matching JSON tuple alone is insufficient.
- Correct the Windows driver to compare the ZIP member to `templateFile`, not
  the master `templateSourceFile`; accept configured source-environment names;
  require an actual Windows desktop for execution. `--check-input` is explicitly
  structural validation only. Driver dependencies install in their own directory,
  avoiding the app's root installation/build lifecycle on Windows.

## Normal-path evidence and its limits

The original course checkout remained clean at
`eff7e5e7c310665399964492555f50a867aca82a`. A separate copy used only loopback
classroom coordinates and test instructor/student identities. Its existing
`bin/build-handouts.py` generated a fresh Setting Up archive; normal
`tlda project link` submitted it through the daemon's Git path. Quarto rendered
both the handout and solutions with their normal engine. This homework has no
R chunks, so its success says nothing about R-dependent chapters.

The accepted source revision was
`7d7a3fe26940e5ca53377f67318bfb762ba88e94`, naming build input
`8223a0f2c5d0c238b96a06afc4288b5e8c8c795d`. The immutable archive member
`homework-setup/homework-setup.qmd` had SHA-256
`c4e785d7dc17824007dcbdce82384d38e2b9999cea146102924d0e3664c3f7c9`;
the ZIP had SHA-256
`276b529e6965856fcb50151ec9fa70d17882088dd89dec5b31f12848179b12e3`.
The ZIP path in the build input was
`homework/handouts/homework-setup-handout.zip`.

Observed through the running isolated app's normal endpoints:

1. The source-origin endpoint returned that exact ZIP and member. Missing export
   credentials and a wrong member digest were refused. The source environment
   was resolved from configuration, using HTTPS and the dedicated export token.
2. Freezing the assignment recorded its verified build input. Student download
   returned byte-identical ZIP content. A later render had regenerated different
   mutable-worktree bytes; the frozen read retained the originally issued bytes.
   Git also confirms the named build input is an ancestor of the accepted source
   revision and remains reachable through the normal source/history references.
3. Instructor handoff produced the publication shell and expected homework
   location. Its one-use code redeemed to a browser cookie, the cookie authorized
   the problems endpoint, and replay was refused. This verifies the wire and URL,
   not a rendered full-course instructor browser walk.
4. A test student submitted the issued archive with one answer edit and a real
   course SVG. Source and image bytes materialized unchanged through the ordinary
   submission/source-room/build path. Instructor feedback and grading worked;
   the student's read excluded draft feedback. No personal student data was used.
   The normal rendered page and its image load byte-for-byte with the student's
   classroom credential alone; the course instructor can read the metadata too.
   Another student, an invalid credential, and an anonymous image read are
   refused. The student credential still cannot read project source files.
   A course diagram is not proof of camera-photo capture or a visual reply.
5. The actual mounted shell and both rendered pages load over HTTPS. All 39
   same-origin scripts, stylesheets and images referenced directly by those
   documents return successfully, with no HTML masquerading as script/style.
   A missing publication asset returns 404 instead of the outer SPA shell.
   This is HTTP/HTML inspection, not browser execution or visual parity.

The actual build output was prepared through `copyBuildOutputToPreview`, not a
handwritten page. `bin/check-post-preview-local.mjs` then ran the real
`post-preview.mjs` command against a disposable local bare Git remote. It checks:

- check-only and wrong-root refusal leave the checkout unchanged;
- write and repeat-write agree;
- an actual pre-receive refusal retains one reviewed commit, retry pushes that
  same commit, and a completed repeat makes no new commit;
- a retired public file is withdrawn while untracked/ignored local files and
  a modified repository input survive;
- every pushed path and blob equals the reviewed destination tree, and the
  downstream preparation rule creates that same complete public tree.

The final complete run compared 236 files. Its destination and prepared roots
both equalled `d4f21334a0e0d52380d5cf8a177d145cefdc990f3fe4d58b917148dda818ae78`.
The command emits fresh hashes for each run and retains its logs in the reported
temporary evidence directory. An actual hosted upload artifact has **not** been
downloaded and compared; `uploadedArtifactVerified` remains false.

The sanitized [evidence record](publication-classroom-evidence.json) records
these boundaries alongside source identifiers and exact hashes. The isolated
working directory is `/workspace/tlda-publication-verification`; credentials
remain local and are excluded from this branch.

## Repeatable checks

Prepare a normal inactive app preview first, with a physical document manifest
and a sandbox destination configuration. The local check creates its own remote
and course binding; it cannot select an existing network publication checkout.

```sh
node bin/check-post-preview-local.mjs --from /path/to/normal-app-preview --config-dir /path/to/sandbox-destination-config
npm run build
npm run lint:guards
node --test server/lib/preview-integration.test.mjs server/lib/html-injector-bridge-syntax.test.mjs cli/lib/publish-class-site.test.mjs tests/classroom-frozen-handout.test.mjs tests/classroom-issued-source.test.mjs tests/classroom-api.test.mjs server/routes/classroom-instructor-handoff.test.mjs tests/classroom-return-sticky.test.mjs tests/classroom-handin-return.test.mjs server/lib/build-history-transport.test.mjs server/routes/document-config-carrier.test.mjs
node --test server/lib/build-quarto-root.test.mjs server/lib/build-quarto-stage-cleanup.test.mjs
node --import tsx --test src/filesBase.test.mts tests/returned-homework-link.test.ts tests/marking-assignment-select.test.ts
node --import tsx --test --test-name-pattern='mode switch' tests/presentation-route.test.mts
```

The focused publication/classroom/history suite passed 82 tests; the real-Quarto
root/staging suite passed 9; route helpers passed 13 and the focused mode-switch
check passed 1. Production build and repository guard checks passed. Windows
source syntax and input structure passed; no Windows execution is claimed.

The broader existing `classroom-store` suite has two failures reproduced against
the original `b70f219` store and tests: the old instructor/source-access fixtures
disagree with current membership policy. The full `presentation-route` suite
also has an existing source-text assertion about two removed TocTab load branches;
neither TocTab nor that assertion is changed here. These are separate from the
passing focused checks, not a claim that the complete suite passes.

## Remaining operator and platform work

1. Supply the matching inactive full-course source/artifacts. The available
   snapshot lacks the retained assembler's required
   `bin/render-landing-page.py` and `course-release.json` binding. Full R packages
   are absent, and shell package downloads return proxy failures. Re-run the
   declared whole-course assembly with its course-owned renderer and all real
   member builds, then verify plain/embedded interaction, old-book redirects,
   subpath assets, chapter/deck navigation and generated download links.
2. Use a supported headed browser on that normal full-course publication for
   instructor handoff → student submission → marking → Return → student image
   viewing → Reply. No browser MCP is exposed in this executor. API and route
   diagnostics do not establish those gestures or visual parity.
3. Review the actual inactive destination's workflow/input binding. If a sandbox
   artifact upload is authorized, download its uploaded artifact and compare its
   complete file/hash inventory to the prepared directory. Local Git push and
   preparation equality are already proved; hosted uploaded-payload equality is
   still missing. Do not dispatch the retained live-site workflow.
4. Run the manual Windows workflow with a reviewed, reachable inactive classroom,
   exact newly issued tuple/ZIP/member hashes, and exact VSIX URL/version/hash.
   See [Windows input and evidence contract](../../bin/windows-classroom/README.md).
   No Windows runtime or workflow execution was available here. Review screenshots
   after install, Connect, answer/save, Preview, ZIP, and Submit; a driver exit alone
   is not acceptance.
5. For a later authorized split-server rollout, install the issued-template source
   endpoint (including archive digest) before its classroom reader. Keep the
   configured source origin and export credential aligned. Preserve the referenced
   source history/build-input objects through the existing Git ancestry.
   Rebase against freshly fetched main, rerun affected checks, and deliver by
   fast-forward. Never force the shared branch or redeploy as part of this draft.
