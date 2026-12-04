# What `POST /api/projects/:name/promote` actually does

All file/line references are `main` (read via `git show main:…`), 2026-09-12.

## 1. What it promotes, from where to where, with what preconditions

**Shape: a pull, server-to-server.** The destination server is asked to promote;
it then fetches the artifact from the source itself. The caller supplies only
`{ sourceEnvironment, revision }` in the body — never bytes.

`server/routes/projects.mjs`, the `/:name/promote` handler:

1. `validatePromotionName(name)`.
2. `getServerUrl(sourceEnvironment)` → resolved through the **destination's own**
   environments config, then `validatePromotionSourceOrigin`.
3. `fetch` of `GET /api/projects/:name/promotion-export/:revision` on that
   origin, with `authorization: Bearer <TLDA_PROMOTION_EXPORT_TOKEN>`, 300s
   timeout.
4. Requires `content-type: application/vnd.tlda.promotion-v2`.
5. `importProjectPromotionStream(...)`.
6. `emitGlobalEvent('project-changed')`; `201` if promoted, `200` if not.
   Every failure is `409` with `{ error }`.

**What travels** (`writeProjectPromotionStream`, header + concatenated members):

- a git bundle of `refs/tlda/source/<name>` from the project's
  `.source-lifecycle/git`
- `build.log`
- every regular file under `output/`
- `project.json` filtered to `METADATA_KEYS`
- the one accepted revision's lifecycle row

**Preconditions on the source side:**

- `revision` matches `/^[0-9a-f]{40}$/` — exact, no symbolic refs.
- The project's accepted revision **is** that revision, and its lifecycle status
  is terminal `success` (`acceptedIdentity`). Re-checked after the snapshot;
  a change mid-snapshot aborts.
- No symlinks and no non-regular files anywhere under `output/`.
- `TLDA_PROMOTION_EXPORT_TOKEN` must be set, or `promotionExportHeaders()`
  throws.

**Preconditions on the destination side** (`validateStreamHeader` +
`importProjectPromotionStream`):

- header `version === 2`; `sourceEnvironment`/`name`/`revision` match what the
  caller asked for; no unexpected keys; per-member sha256 verified as written;
  no trailing bytes.
- `lifecycle.build.state ∈ {built, not_required}`.
- exactly one bundle and one build log.
- the imported bundle's head **is** `revision` and its tree matches the header.
- for `format === 'qmd'`, accepted source is materialized into `source/`.
- existing projects are republished in place by `importProjectPromotionStream`
  (carrying forward non-stream state such as classroom/rooms/submissions).
- activation is a single `rename` of a staged `.promotion-*` dir; failure before
  that leaves nothing.

It does **not** touch checkout, bindings, classroom, rooms, or submissions
(there is a test asserting exactly that).

## 2. Current callers, deployment wiring, and wire tests

- **Callers:** `tlda project promote` (`cli/tlda.mjs`) and
  `server/lib/preview-delivery.mjs` call `POST /api/projects/:name/promote`.
  The routes live on the unified server (`server/routes/projects.mjs`); note
  that the Fly `pic` deployment now runs `TLDA_SERVER_ENTRY=classroom`
  (`server/classroom-server.mjs`), which does **not** mount `/promote`.
  Fly boot configuration is installed by `scripts/install-fly-config.mjs`
  (invoked from `scripts/fly-entrypoint-live.sh`); `TLDA_PROMOTION_SOURCE_URL`
  is retained only for rollback.
- **v1 vs. v2:** the streaming v2 pair (`writeProjectPromotionStream` /
  `importProjectPromotionStream`) handles both initial promotion and
  re-publication over an existing project. The older JSON v1 pair
  (`exportProjectPromotion` / `importProjectPromotion`) remains test-only with
  no production caller.
- **Wire tests:** `bin/promotion-crosses-the-wire-test.mjs` exercises the real
  `/promote` and `/promotion-export/:revision` HTTP routes, `requirePromotionExport`,
  origin validation, HTTP transport, and `tlda project promote` end-to-end.
