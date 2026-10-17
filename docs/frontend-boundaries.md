# Frontend boundary proposal

Status: ported to current main `7073653e3df1cd6b2508f90e8f1a013523a0fe08` for
renewed independent review. Real-app verification is outstanding, so the merge
contract below is not yet satisfied. No local test, type, or build result is
claimed for this port yet.
Origin candidate: `58a08fbe969d117d6410b15de21cec7455351604` over public
baseline `44d69645c5bd6cbd9e93cfc440217dbcdf377c3d`, reconciled by hand; the
two histories share only `8b42daf2`, so nothing was merged or rebased.

Port adaptations on current main: the editor keeps its slide navigator and
local/room store behavior; marking stays on `MarkingSticky` with its waiting,
error, and retry states (the origin candidate's ink/connector/grading overlays
do not exist here); the homework TOC wrapper keeps publication, handout, and
session-ready refresh behavior and supplies the single-page outline predicate;
`src/classroom/ProblemMarking.tsx` no longer exists, so its caller swap has no
counterpart and was omitted rather than revived.

## Candidate implementation and verification

`ApplicationDocumentEditor.tsx` now adapts the existing routes into explicit
control slots for the shared editor. Workspace controls and identity editing
live under `src/workspace/`; classroom playback, identity text, and homework
TOC requests live in classroom components. Shared document panels accept content
and row additions instead of importing classroom policy or APIs. Generic
microphone appearance lives in `composerMicAppearance.ts`.

The adapter retains responsibility for selecting compositions and assembling
marking overlays. This is the first controls boundary, not separate applications
or releases. Layers and credential handling retain their existing dependencies.

The boundary guard checks seven explicit shared files and is included in both
lint commands. Its counterfactual tests reject classroom, workspace, route-policy,
and application-adapter imports, including dynamic imports and re-exports. The
existing layer slot in the editor is an explicit remaining exception.

Focused verification passes: 34 tests covering the new boundary, playback,
layers, homework row keys and returned links, grading identity and surfaces,
classroom identity routing, and presentation-route stability. Independent review
also reran the seven new/updated boundary and playback tests; a separate rerun
including layers passed all eleven checks. Lint guards pass. The test command is:

```sh
node --import tsx --test \
  tests/frontend-boundaries.test.mjs \
  tests/classroom-doc-view-playback.test.mjs \
  tests/layers-surface.test.mjs \
  tests/homework-toc-key.test.ts \
  tests/returned-homework-link.test.ts \
  tests/grading-workspace-identity.test.mjs \
  tests/homework-grading-surface.test.mjs \
  tests/classroom-identity-route.test.mjs \
  tests/presentation-route-stability.test.mjs
```

TypeScript and the full production bundle build pass. The bundle build required
an 8 GB Node heap and a temporary starter configuration; no application server
was started. The ordinary heap limit was exhausted during chunk rendering.
The existing large-chunk and mixed static/dynamic import warnings remain.

The repository-wide lint ratchet is not green: it reports 99 blocking diagnostic
signatures beyond its stored debt baseline, across many unchanged files. New
files pass ESLint. Comparing edited files with their actual baseline source
found no new blocking diagnostics; the retained editor memo dependencies add
one nonblocking redundant-dependency warning. The stored lint baseline was not
rewritten to hide existing debt.

The baseline package manifest and npm lockfile are out of sync for the Playwright
MCP dependency, so `npm ci` failed before installation. Verification used
`npm install --ignore-scripts --package-lock=false`, applied the committed
tldraw patch, and rebuilt the SQLite binding for identity tests. Neither the
manifest's dependencies nor the lockfile were changed to fix that separate issue.

The lifecycle tests inspect source structure; they do not replace rendered
interaction checks. Code review caught and corrected a control-remount lifetime
change and gaps in the import guard. No remaining confirmed source-level
regression was found.

The real-app comparisons, phone layout checks, recording/annotation interactions,
and temporary classroom-only isolation edit described below remain outstanding.
They require the changed code in an authorized application test environment.
No merge or deployment has occurred.

## Problem and intended result

Classroom interface changes can require edits to the same components that
assemble the research workspace. The common document editor imports both sets
of controls and chooses between them. Nested document panels also choose course
behavior themselves. This makes the effect of an interface edit difficult to
predict.

The first extraction makes each experience own the controls it mounts over a
shared document canvas. A classroom-only control change should then stay inside
classroom composition and be independently verifiable against the workspace.
This proposal preserves existing behavior; it does not authorize interface,
identity, permission, routing, or recording-default changes.

## Baseline boundaries

| Concern | Baseline implementation | Consequence |
| --- | --- | --- |
| Startup and routing | `src/main.tsx` loads `App.tsx`; the latter dispatches standalone classroom workspaces or `DocumentApp` | Separate screens exist, but share startup and static imports |
| Canvas and controls | `src/SvgDocument.tsx` owns the canvas, shared controls, fleet controls, playback controls, and grading overlays | Application composition lives inside the common editor |
| Surface detection | `classroomSurface.ts` uses `course`; `App.tsx` also dispatches on `workspace`; the editor also uses `PAGES_FROM` | Course context, route purpose, and document transport affect different decisions |
| Nested panels | `DocumentPanel`, `PrefsTab`, and `TocTab` import classroom policy or APIs | Moving outer controls alone would leave application decisions in shared components |
| Layers | Ordinary documents and books use `useDocumentLayers` from `src/classroom` | Some broadly used behavior has classroom ownership in name and dependencies |
| Credentials | `authToken.ts` adds classroom credentials to matching requests; loaders carry credentials too | A frontend composition change must not remove document or sync access checks |
| Backend | Classroom router and store are separate modules; project routes and socket admission also enforce classroom access | A frontend extraction does not isolate the backend |

These observations identify coupling, not the cause of a particular regression.
Current comments are leads; implementation and call sites determine the baseline.

## Ownership contract

| Owner | Responsibilities |
| --- | --- |
| Workspace composition | Fleet entry point, workspace HUD, version controls, project tab, editable identity controls |
| Classroom composition | Course identity display, course settings additions, homework TOC additions, classroom playback entry point, grading controls |
| Shared document components | Rendering, camera and selection mechanics, generic annotation tools, generic panel layout, document TOC rendering, shared status displays |
| Route adapter | Select the existing composition from the existing route and configuration; provide explicit inputs to consumers |
| Existing backend | Authentication, enrollment, submission ownership, solution release, room admission, source transactions, builds |

Shared components may accept React content, callbacks, and narrow typed data.
The application supplies that content and data. Shared components must not
discover course policy by reading the URL or importing the classroom API.
Avoid replacing those imports with a global service locator, mutable registry,
or a large bag of mode flags.

Application composition can share generic control implementations. A microphone
button's generic appearance, for example, should not acquire classroom ownership
merely because its helper currently lives in `classroomUiPolicy.ts`.

## First extraction: document controls

### Scope

1. Record the existing control selection, including published-file surfaces,
   standalone grading routes, phone behavior, and document formats.
2. Add workspace and classroom control compositions. Keep a route adapter above
   the editor that preserves the current selection predicates exactly.
3. Give the document editor explicit slots for canvas controls and external
   overlays. Pass the editor, document, and existing actions needed by the
   controls. Keep controls that use `useEditor` inside the same tldraw context.
4. Move application-specific control assembly out of `SvgDocument.tsx`, including
   fleet/version controls, classroom playback, and grading overlay mounting.
5. Extract nested panel decisions too: project-tab presence, identity settings
   content, device-transfer settings, and homework TOC augmentation. The shared
   panel and TOC render supplied content/data; classroom wrappers own classroom
   requests. Preserve loading and failure behavior.
6. Move purely generic helpers needed by both compositions to a neutral module.
   Remove their previous import paths rather than keeping aliases.

Exact slot types and component filenames are implementation details to settle
after reading the complete hook and provider lifecycles. Use the existing React
composition mechanisms; no plugin framework or new package is required.

### Existing selection behavior to preserve

| Decision | Current input | First-extraction requirement |
| --- | --- | --- |
| Fleet/version versus document playback controls | `isClassroomSurface() || PAGES_FROM === 'files'` | Preserve both branches, including files mode without `course` |
| Project tab | `isClassroomSurface()` | Do not replace with the playback-control predicate |
| Editable identity settings | `isClassroomSurface()` | Preserve course-managed versus editable rendering |
| Homework TOC additions | Course parameter plus assignment response | Preserve both ordinary project TOCs and book TOCs |
| Playback placement | Presentation route and document properties | Preserve app-route placement and route scoping |
| Toolbar | Phone viewport and document format | Preserve current responsive and format behavior |

Published-file mode is a transport choice. It currently selects some classroom
controls, but does not make every classroom policy true. Do not collapse these
inputs into one new boolean during a behavior-preserving extraction.

### Explicit exclusions

- Changing URLs, the Static/App switch, route defaults, or course onboarding.
- Changing authentication, identity resolution, enrollment, or credential transport.
- Changing annotation room identities, layer ownership, stored shapes, or sync.
- Changing recording defaults, capture sessions, publication, or playback mechanics.
- Separating servers, moving databases, or changing the document build pipeline.
- Introducing separate frontend releases in this first change.

Identity controls move as UI composition; identity resolution remains on its
current path. Layer mechanics and recorder implementations remain shared as
they are today. These exclusions bound the extraction; they are not claims that
those areas already have satisfactory boundaries.

## Evidence required before merging

Use the real application pipeline with copies of real content in the authorized
test environment. Do not manipulate an actively used project's state.

| Surface | Required comparison against baseline |
| --- | --- |
| Workspace research document | Fleet/HUD, version controls, project tab, identity editing, source editing, annotations, navigation |
| Classroom course document as student | Identity display, project-tab absence, homework TOC links, annotations, playback, document navigation |
| Classroom course document as instructor | Existing instructor controls, annotation layers, recording initialization and playback |
| Published-file document without course parameter | Existing playback controls and Static/App transition; no accidental workspace controls |
| Grading and returned student work | Grading controls, comparison panes, marks, and playback remain usable |
| Phone and desktop | Existing control visibility and positioning; no provider or event-handling regressions |

Exercise affected HTML, slide, and TeX paths because the editor is shared.
Reuse existing targeted tests and run type/build checks. Add an import-boundary
check for the extracted shared controls and nested panels: importing classroom
policy or APIs must fail that check. Keep the allowlist of files under this
contract explicit; do not claim the whole editor has been disentangled.

Demonstrate isolation with a temporary classroom-only control edit. Confirm the
classroom changes and the workspace baseline stays the same, then remove the
temporary edit. A screenshot comparison alone does not prove that identity,
recording, or annotation interactions still work.

For every shared production file changed, review its callers and explain why
the extraction requires the edit. Report unavailable live verification as a
remaining gap, not as a successful result.

## Landing and subsequent decisions

Land the completed extraction as a behavior-preserving change under the normal
repository workflow. Supporting commits may be small, but the extraction is not
complete while nested panels still select classroom policy internally.

Review the resulting dependency direction and actual classroom-only edit before
choosing the next boundary. Likely subsequent work is layer/identity composition,
then separate frontend entry points and build artifacts. Independently releasing
the two frontends requires an explicit policy for adopting shared component
changes. Separate entry points alone do not provide release isolation.

Backend separation is a separate decision after the frontend result is measured.
