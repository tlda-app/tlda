# Codex saved-session setup

This path prepares dependencies and starts the existing worktree launcher in an
explicit disposable mode. It does not provision a fleet identity, subscribe to
events, enroll a machine, start a daemon, or send messages. Claude's cloud hook
and Claude session identifiers are not a Codex provisioning contract.

Run from the canonical checkout on `main` after integrating this setup. The
installer fetches and SHA-256 verifies pinned Node, Chromium, R and Quarto from
`runtime.lock.json`, then uses the repository's frozen npm lockfile. It installs
privately under `.tlda-codex/tools`; `start.mjs` uses those tools automatically.
For an interactive shell, source `.tlda-codex/tools/env.sh`; Playwright should use
`executablePath: process.env.CHROMIUM_PATH` (the separate headless-shell is not installed).

## Proposed saved-environment fields

These are proposed setup values, not verified provider UI field names. They have
NOT been applied. No saved-configuration edit or publication route is exposed to
this worker; the provider UI and its controls have not been inspected. Preserve
the existing repositories, refs, secrets and other configuration when a supported
publication route is established.

* Working directory: the isolated TLDA checkout containing this reviewed patch.
* Install command, run in that checkout: `node scripts/codex-cloud/install.mjs`.
* Start command, run in that checkout:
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
lockfile, patches, the pinned runtime inputs, Node version, OS and architecture. Start refuses stale
dependencies; rerun install only when needed. A receipt is an installation
cache, not runtime acceptance.

Installation is capped at 600 seconds and 6 GiB for the checkout plus its local
caches. Disk is sampled every two seconds, so it is a cancellation threshold,
not a filesystem quota. Budget exhaustion kills only the install process group,
leaves evidence and no successful receipt, and exits nonzero. No automatic cache
deletion or whole-install retry is performed. The runtime targets Debian 13 x86_64
and still needs a bootstrap Node/Python 3.11+,
curl, tar, dpkg-deb, make/gcc/g++ and compatible OS runtime libraries; it does not
install system packages. Official HTTPS downloads retain inherited proxy/CA policy;
no credentials or TLS bypass is introduced. Downloads retry transient 5xx, HTTP 408/429,
connection resets and other transient transport failures up to three attempts per
URL, with 1s and 2s backoff, inside the same overall installation budget. Permanent
HTTP failures can use the next pinned URL; checksum mismatches fail immediately.

Before browser verification, grant the browser execution command write access to
its existing NSS database (`/home/agent/.pki/nssdb` in this managed environment).
This is a required recipe step here: use the execution tool's filesystem grant
for that path. Preserve the existing database and CA policy; do not delete it,
change credentials, or disable TLS verification. Without this grant, the fresh
worker's Chromium HTTPS check failed with `ERR_CERT_AUTHORITY_INVALID`. Run `node scripts/codex-cloud/verify-runtime.mjs`
for native/browser/CDN and executed R-chunk checks. No fresh-worker, saved-snapshot
publication, or full-course rendering success is implied by a local check.

The coordinating task reports an available launcher for a **separate user-visible
task using the existing saved tlda-main configuration**. It does not edit or
publish that configuration. This worker has not invoked that launcher.

**Operator handoff:** ask the coordinating task to launch one fresh task from the
existing tlda-main configuration, with this instruction: “Preserve all configured
repositories and refs. In a clean isolated TLDA checkout, obtain the exact reviewed
toolchain branch commit, record the checkout SHA and provider environment/configuration
version IDs, then run `node scripts/codex-cloud/install.mjs` and
`node scripts/codex-cloud/verify-runtime.mjs`. Exercise `start.mjs` with a disposable
app document and stop it afterward. Report installation, native/browser/R checks
and app acceptance separately. Do not merge, deploy or change the saved configuration.”
This is a fresh-worker **manual recipe test**, not proof that saved setup runs
automatically. A different directory or resumed instance is not a fresh worker.

Retain the original and new worker's provider status JSON objects (the status tool's
structured result, not its text/content wrapper). On the new worker, the following
optional guard checks a different environment ID, the same configuration, the
expected version ID and current running observations before runtime verification:

```sh
node scripts/codex-cloud/verify-runtime.mjs --require-fresh \
  --baseline-status /path/to/original-status.json \
  --status-file /path/to/new-worker-status.json \
  --published-version '<expected source_config_version_id from provider status>'
```

Despite its option name, `--published-version` only compares the supplied version
ID: passing it does not prove publication, automatic setup, or that the setup was
included in that version. The missing publication step is a verified supported
route to attach these setup commands and reviewed source to the existing saved
configuration, preserve its other settings, and obtain the resulting version ID.
No exact UI click path is currently verified, so none is prescribed. After that
route is established, a new worker must demonstrate automatic setup from the
resulting version separately from the manual recipe test.

The manifest fetches from nodejs.org, cdn.playwright.dev, github.com and
cloud.r-project.org, including HTTPS redirects. Restricted-host environments
must permit those download chains and the existing npm registry; no policy is
changed by setup. Browser verification also requires cdn.jsdelivr.net.

The Codex start command stays in the foreground so its launcher remains the
server's parent and reaps it on exit. Its Linux Python subreaper also adopts and
reaps orphaned build/server descendants; the foreground caller retains and reaps
that helper. Run it in a persistent execution-tool session
or terminal; a returned session ID is expected while the preview is running. Use
`status`, `url` and `stop` from a separate command. After stop, wait for the start
session to finish before closing it. Do not detach or abandon that parent: this
container's PID 1 does not reap orphaned processes, and a detached supervisor would
only move the zombie problem. Existing PID-1-owned zombies cannot be reaped by
this task. This does not change the default detached launcher outside Codex.

The start command reuses `tlda-dev serve start --foreground --loopback --state-dir
<checkout>/.tlda-codex/previews`. It builds the SPA, starts an HTTP listener only
on 127.0.0.1, and uses the supported scratch-project API. Actual shell/HTTP
validation must cover launch, health, app-shell serving, source updates through
rendered HTML, stop and cleanup. Browser acceptance remains separate. State, home,
config, databases, temporary build instances and leases stay under that directory.
Git discovery stops at the disposable state root, so an empty source room cannot
mistake the surrounding app checkout for its own repository. Dashboard webhook
delivery is explicitly disabled; an unset webhook URL retains existing behavior.
For an explicit heap budget, invoke the launcher directly (choose a size that
fits the environment's memory budget):

```sh
. .tlda-codex/tools/env.sh
python3 scripts/codex-cloud/foreground.py "$PWD/.tlda-codex/tools/node/bin/node" \
  cli/tlda-dev.mjs serve start --foreground --loopback \
  --state-dir "$PWD/.tlda-codex/previews" --heap-mib 6144
```

`--heap-mib` accepts only a positive integer in MiB and generates only
`NODE_OPTIONS=--max-old-space-size=N` for the build and server children.
Inherited `NODE_OPTIONS`, including preload/loader flags, stay excluded.
Omitting this option retains Node's default; Node 24 alone does not guarantee
a 6144 MiB heap. This is an old-space limit, not a total-process memory cap.
The reusable `start.mjs` wrapper retains its existing default; use its normal
status/stop commands for this same state directory.

No source course tree is copied. Stop deletes the preview's disposable documents. Builds still write
the checkout's usual ignored build output. Preview state is disposable, not a
place to retain real work. The mode is process configuration isolation, not an
OS security sandbox or an outbound-network firewall.

## Verification

1. Review the exact commit/patch, toolchain, frozen install exit
   code and lifecycle output. Run the focused tests below. Retained baseline
   install/build results do not certify this patch's runtime.
2. Review the loopback launch in a supported execution environment; verify actual socket,
   health, scratch document render/edit, restart, stop and state cleanup. No
   browser policy bypass. Hosted interactive browser support must be enabled by the
   environment provider before browser acceptance can move here; changing URL
   schemes alone is not acceptance or authorization.
3. Establish the supported independent Codex identity
   contract. This patch deliberately does not implement provisioning. Verify
   identity read-only first; only then select an authorized test recipient.
4. Verify message execution, delivery, subsequent-turn wake, and reconnect separately: exposed tools do
   not prove execution; queued delivery does not prove a new turn.
5. After identity and runtime gates: two independent writers, disposable
   documents only, supported APIs. Exercise stale revision, overlapping edits,
   ownership handoff, and explicit conflict/no silent loss; inspect resulting
   document state. No shared parent identity and no arbitrary-agent probes.
6. Keep environment publication and local deployment separate from preview
   verification. The setup commands do not deploy, restart shared servers,
   access a production database or edit real documents.

Focused tests (no listener or browser required): the Node tests import repository
code that depends on `yaml`, so run the frozen installer first. Node built-ins
alone are not sufficient. The Python tests use the standard library and can run
before installation:

```sh
node --experimental-test-module-mocks --test scripts/codex-cloud/*.test.mjs
python3 scripts/codex-cloud/runtime_test.py
python3 scripts/codex-cloud/foreground_test.py
```

The runtime download tests mock network boundaries; the foreground tests launch
and reap real disposable child processes (including double-forked descendants)
and require Linux. Other tests mock launcher/process boundaries. They verify
environment isolation,
supported scratch API wiring, local leases, rejected unsafe combinations,
interface probing, inherited-secret exclusion, frozen install arguments,
failure propagation, input invalidation and reusable start commands. They do
not claim browser, reconnect, concurrent-writer or deployed acceptance.

For shell/HTTP source acceptance, verify the owning process listens only on
127.0.0.1, health and the app shell return HTTP 200, and status/url/stop succeed.
Then exercise the source path through the running server:

* Wait for the scratch project's accepted `/api/projects/:name/source-head`.
* POST two successive tiny Markdown edits to `/:name/source-room/files`, each
  pinned with `expectedRevision` and `files: [{path: "main.md", content: ...}]`.
* Observe HTTP 202 separately from admission/build completion. Poll
  `/:name/build/status` for success; fetch `/docs/:name/index.html` and
  `/:name/source/main.md` and verify the new content after each edit.
* Sync can advance to an identical-tree descendant before a status poll. The
  check must establish Git ancestry and identical trees rather than assuming the
  submitted SHA must remain the newest head.
* Submit the original stale pin: expect HTTP 409 `stale-base`, the accepted head
  unchanged and the latest HTML preserved. Verify the room has its own Git root and the
  checkout's branch/remotes are unchanged.
* Stop: require exit 0 with process, listener, disposable state and leases removed.
  Inspect the final log for sync refusals or webhook delivery attempts.

This verifies single-client HTTP source-to-render behavior, not browser editing,
independent fleet identities or two-writer concurrency.
