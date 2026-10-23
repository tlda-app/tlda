# Codex saved-session setup (candidate, not published)

This path prepares dependencies and starts the existing worktree launcher in an
explicit disposable mode. It does not provision a fleet identity, subscribe to
events, enroll a machine, start a daemon, or send messages. Claude's cloud hook
and Claude session identifiers are not a Codex provisioning contract.

Review/apply this patch on top of canonical source
`da108f86550cf418a9056691370814a325b3524e`. Do not reset the historical sandbox
`main` or reconcile course content as part of setup. Use Node 24.19.0 and npm
11.9.0 (the retained validated toolchain); no package or lockfile change is
included here.

## Proposed saved-environment fields

After source review, the operator should edit the existing tlda-main environment
and republish it for new tasks. These settings have NOT been applied.

* Working directory: the isolated TLDA checkout containing this reviewed patch.
* Install command, run in that checkout: `node scripts/codex-cloud/install.mjs`.
* Session Start skill command, run in that checkout:
  `node scripts/codex-cloud/start.mjs`.
* Subsequent controls: `node scripts/codex-cloud/start.mjs status`, `url`, or
  `stop`. Stop before switching branches; preview state is branch-relative.
* No new environment secrets, fleet IDs, Claude IDs, browser-policy settings,
  exposed ports, or credentials. Retain the existing authorized npm registry
  configuration. Do not run the existing Claude enrollment hook for Codex.
  Use a clean checkout without `.env`, `.env.local`, `.env.production` or
  `.env.production.local`; setup refuses these to prevent credential/config
  reintroduction by Vite or the server's dotenv loader.

Installation runs the repository's frozen `npm ci --foreground-scripts
--no-audit --no-fund`, including its existing patch-package postinstall and
Vite/copy prepare lifecycle. It uses a local build configuration instead of
production configuration. The successful install receipt covers package.json,
lockfile, patches, Node version, OS and architecture. Start refuses stale
dependencies; rerun install only when needed. A receipt is an installation
cache, not runtime acceptance.

Installation is capped at 600 seconds and 6 GiB for the checkout plus its local
caches. Disk is sampled every two seconds, so it is a cancellation threshold,
not a filesystem quota. Budget exhaustion kills only the install process group,
leaves evidence and no successful receipt, and exits nonzero. No automatic
deletion/retry is performed. Native toolchain installation is an operator step
if npm reports it missing; this script does not install system packages.

The start command reuses `tlda-dev serve start --loopback --state-dir
<checkout>/.tlda-codex/previews`. It builds the SPA, starts an HTTP listener only
on 127.0.0.1, and uses the supported scratch-project API. Actual shell/HTTP
validation passed for launch, health, app-shell serving, source updates through
rendered HTML, stop and cleanup. Browser acceptance remains separate. State, home,
config, databases, temporary build instances and leases stay under that directory.
Git discovery stops at the disposable state root, so an empty source room cannot
mistake the surrounding app checkout for its own repository. Dashboard webhook
delivery is explicitly disabled; an unset webhook URL retains existing behavior.
No source course tree
is copied. Stop deletes the preview's disposable documents. Builds still write
the checkout's usual ignored build output. Preview state is disposable, not a
place to retain real work. The mode is process configuration isolation, not an
OS security sandbox or an outbound-network firewall.

## Acceptance gates and owners

1. Codex setup owner: review exact commit/patch, toolchain, frozen install exit
   code and lifecycle output. Run the focused tests below. Retained baseline
   install/build results do not certify this patch's runtime.
2. Local acceptance owner (`app-owner-night`, coordinated by chief): review the
   loopback launch in a supported execution environment; verify actual socket,
   health, scratch document render/edit, restart, stop and state cleanup. No
   browser policy bypass. The prior file-URL denial remains in force. Hosted
   interactive browser support must be explicitly documented/enabled by the
   environment provider before browser acceptance can move here; changing URL
   schemes alone is not acceptance or authorization.
3. Local binding owner: establish the supported independent Codex identity
   contract. This patch deliberately does not implement provisioning. Verify
   identity read-only first; only then select an authorized test recipient.
4. Broker owner remains `skip-cloud` / issue #17. Verify message execution,
   delivery, subsequent-turn wake, and reconnect separately: exposed tools do
   not prove execution; queued delivery does not prove a new turn.
5. After identity and runtime gates: two independent writers, disposable
   documents only, supported APIs. Exercise stale revision, overlapping edits,
   ownership handoff, and explicit conflict/no silent loss; inspect resulting
   document state. No shared parent identity and no arbitrary-agent probes.
6. Chief reviews the evidence before handing off to local deployment. No
   deployment, server restart, production database or real-document edit is
   authorized by this setup patch.

Focused tests (Node built-ins; no install, listener or browser required):

```sh
node --experimental-test-module-mocks --test scripts/codex-cloud/*.test.mjs
```

These tests mock network/process boundaries. They verify environment isolation,
supported scratch API wiring, local leases, rejected unsafe combinations,
interface probing, inherited-secret exclusion, frozen install arguments,
failure propagation, input invalidation and reusable start commands. They do
not claim browser, reconnect, concurrent-writer or deployed acceptance.

Actual shell/HTTP check on 2026-10-23 (Node 24.19.0, npm 11.9.0): frozen install
exited 0 in 87.49 seconds; final start exited 0 in 46.80 seconds. The owning
process listened only on 127.0.0.1:5190, health and app shell returned HTTP 200,
and status/url/stop exited 0. Stop left no listener, preview state or lease.
Peak sampled checkout usage was 1,411,776,512 bytes, below 6 GiB. No browser
was used. These initial lifecycle checks exposed a source-room checkout refusal.

The follow-up found Git discovery escaping from the nested empty source room
into the app checkout. `GIT_CEILING_DIRECTORIES` now confines discovery to the
disposable state, leaving normal sync initialization to create its own repository.
Scratch seeding also no longer treats a refused source-write HTTP 409 as success.

Real source acceptance then passed in 6.34 seconds using retained dependencies
and SPA output (`--no-build`), at 1,413,210,112 bytes of checkout usage:

* Wait for the scratch project's accepted `/api/projects/:name/source-head`.
* POST two successive tiny Markdown edits to `/:name/source-room/files`, each
  pinned with `expectedRevision` and `files: [{path: "main.md", content: ...}]`.
* Observe HTTP 202 separately from admission/build completion. Poll
  `/:name/build/status` for success; fetch `/docs/:name/index.html` and
  `/:name/source/main.md` and verify the new content after each edit.
* Sync can advance to an identical-tree descendant before a status poll. The
  check proved Git ancestry and identical trees rather than assuming the
  submitted SHA must remain the newest head.
* Submit the original stale pin: HTTP 409 `stale-base`, accepted head unchanged,
  latest HTML preserved. Verify the room has its own Git root and the review
  checkout's branch/remotes are unchanged.
* Stop: exit 0; process, listener, disposable state and leases removed. The final
  log contained no sync refusal or webhook delivery attempt.

This verifies single-client HTTP source-to-render behavior, not browser editing,
independent fleet identities or two-writer concurrency. Reflinks are unsupported
on this filesystem; the existing build publisher successfully falls back to copy.
