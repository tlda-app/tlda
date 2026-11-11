# Push-to-deploy

Deploying `testing` is a push of canonical `main` to the `testing` deployment
repository on the machine that holds the deployment repositories. That
repository's `pre-receive` hook validates the pushed tree and forwards the sha
to the guarded receiver on the machine serving testing (the office iMac). The
receiver builds, cuts over, and verifies serving. Git advances the `testing`
ref only if the receiver accepts. Fly is not part of the testing path.

```bash
git push <deploy-root>/testing main:refs/heads/main
```

Push `main` by name, not `HEAD`: the shared checkout is often on a feature
branch, and `HEAD` would deploy that branch's tip. The hook refuses any sha that
is not canonical `main`.

## Teaching-time refusal

The guarded receive hooks read one deployment-owned schedule at
`<deploy-root>/config/teaching-windows.json`. The evaluator and shell adapter
are versioned in the deployment root's `_utils` repository. Missing or malformed
configuration refuses deployment, including when an override was supplied.
The schedule declares an IANA `timeZone`, `leadMinutes`, nonempty `windows`,
and the operation durations and measurements shown below. Windows have `days`
(`Sun` through `Sat`), `start`, and `end` in `HH:MM`. The protected
interval includes its start minus the lead and excludes its end. Windows and
their lead must stay within one local day. For example, this generic schedule
protects Monday 08:30 through 10:00 in the configured timezone:

```json
{
  "timeZone": "America/New_York",
  "leadMinutes": 30,
  "windows": [{ "days": ["Mon"], "start": "09:00", "end": "10:00" }],
  "expectedSeconds": {
    "deploy": 900, "relink": 900, "base-propagation": 900,
    "rebuild": 600, "config-apply": 300
  },
  "measurements": {
    "deploy": { "longestSeconds": 120, "source": "EXAMPLE: retained deploy receipt and seven-day observation window" },
    "relink": { "longestSeconds": 60, "source": "EXAMPLE: retained relink receipt and seven-day observation window" },
    "base-propagation": { "longestSeconds": null, "source": "EXAMPLE: no retained sample; explicit 900-second floor only" },
    "rebuild": { "longestSeconds": 90, "source": "EXAMPLE: request-through-terminal build receipt and seven-day observation window" },
    "config-apply": { "longestSeconds": 30, "source": "EXAMPLE: actual apply receipt and seven-day observation window" }
  }
}
```

For each operation, the maintainer records the longest measured duration in
retained logs from the preceding seven days, doubles it, rounds up to a whole
minute, and takes the greater of that value and its floor. Floors are 900 seconds
for deploy, relink and base propagation, 600 for rebuild and 300 for config apply.
The evaluator verifies that arithmetic for all five entries. Only base propagation
permits a null measurement, explicitly recording no retained sample and using its
900-second floor. A source must identify the receipts, observation window and
coverage limits; the evaluator cannot establish the completeness of retained logs.
Use the generic deploy maximum across targets with the current single deploy
operation. Callers cannot lower these deployment-owned values.

During a protected interval, a push is refused before validation, building,
forwarding, or runtime changes. The refusal says Skip is teaching and gives the
exact local window end, timezone and UTC offset. An operation also refuses before
the window if its expected completion reaches or crosses protected time. Receipts
record the operation, expected seconds, expected end, measurement source,
observed time and schedule hash. Git may transfer quarantined objects before
the hook runs; refusal does not change the deployment ref.

The explicit override is:

```bash
git push -o teaching-override -o teaching-message-id=<Skip-message-id> <deploy-root>/testing main:refs/heads/main
```

Use these options **only when Skip is actively talking to the agent and has
asked for that deploy**. Record his requesting canonical message ID, as a positive
integer; the hook records it in the push log and forwards the same options to
the iMac. The flag alone, ID alone, malformed IDs, and duplicate teaching options
are refused. The hook validates and records the assertion; it does not prove a
conversation occurred or grant permission. The override does not lift a separate
deployment freeze.

Installation is an attended operation owned by the deployment maintainer. Install
the reviewed `_utils` evaluator and adapter in their canonical location. Distribute
byte-identical copies of the evaluator and authoritative private schedule to the
iMac's `bin/teaching-window.mjs` and `config/teaching-windows.json`. Record their
SHA-256 hashes in the existing private `config/deploy.json`:

```json
"teachingGuard": {
  "helperSha256": "<SHA-256 of authoritative _utils/teaching-window.mjs>",
  "scheduleSha256": "<SHA-256 of authoritative deployment-owned schedule>"
}
```

The receiver requires evaluator protocol version 2 and verifies both pins at admission and immediately before stopping the
role. Its existing input snapshot also prevents the declared pins changing during
a build. This is one schedule authority with installed copies, not independently
maintained schedules. Record the source commit, schedule hash, destination hashes
and installation time together. Enable `receive.advertisePushOptions` on the
iMac bare deployment repository as well as the outer deployment repositories.

The same check runs before forwarding, each Fly deploy, the preview-content
swap, and the local runtime symlink/restart. A build admitted before the protected
interval is refused at a later boundary if that boundary falls inside it. These
checks do not cancel a mutation command already running when the interval starts.
A Fly command can span the boundary; stopping and starting a role takes time too.
Late refusal can leave an earlier coupled target or the server already changed;
a post-receive runtime refusal cannot unaccept Git's ref. Its message reports that
partial state. Recovery and rollback keep their existing semantics.

### Explicit source and configuration operations

The app uses the same evaluator and schedule for explicit rebuild, relink,
base-propagation and config-apply entrypoints. Ordinary edit-triggered builds
remain unguarded for every actor. No human identity exception is inferred.
The CLI, MCP rebuild tools, daemon lifecycle RPCs, HTTP rebuild and source-owner
routes, source proposal admission, and preview configuration apply enforce the
appropriate operation before their first effect. Read-only preflights and dry
runs remain available. Direct role start/stop, recovery and client refresh retain
their existing semantics; these are not newly guarded entrypoints.

Each explicit operation reads the deployment-owned files directly. For a managed
machine runtime, the existing environment's declared `runtimeRoot` must name its
`<deployment>-current` link. Its parent is the deployment root: the helper is
`_utils/teaching-window.mjs` and the schedule is `config/teaching-windows.json`
under that root. Preserve that declared path when locating them; resolving the
current link into a release must not select release-local authority.

For the installed iMac role's `checkout`, the helper and schedule are the role's
`bin/teaching-window.mjs` and `config/teaching-windows.json`. The shared guard
checks both against the existing `config/deploy.json.teachingGuard` pins, just
as the receiver does. It does not infer a role from the working directory.
There are no teaching-specific environment variables to distribute. The former
`TLDA_TEACHING_*` variables are ignored; requests cannot select another authority.
An absent managed declaration, missing or invalid file, pin mismatch or evaluator
older than protocol version 2 refuses explicitly with the expected path inline.
Ordinary source edits do not require that configuration.

CLI overrides use the same conversation rule and paired
`--teaching-override --teaching-message-id <Skip-message-id>` options. MCP rebuild
arguments are `teachingOverride` and `teachingMessageId`; HTTP uses paired
`X-Tlda-Teaching-Override: true` and `X-Tlda-Teaching-Message-Id` headers. The ID is
logged, not independently authenticated as a conversation.

The existing source transport carries `explicitOperation` and `teaching` in the
admission message. Git HTTP carries `X-Tlda-Source-Operation` (`edit`, `rebuild`,
`relink` or `base-propagation`) and any paired teaching headers in URL-scoped Git
configuration. The server checks receive discovery and POST before repository
effects, the proposal pre-receive hook checks before ref publication, and the
server rechecks before the first automatic queue admission. Only refs named in
that receive's command packets receive its operation metadata; an unrelated
retained ref cannot borrow a subsequent edit's exemption. The later control
message rechecks too. Fetch/upload-pack remains unchanged.

Missing or unknown source operation metadata is an explicit refusal, including
outside teaching time. This rollout deliberately requires coordinated senders:
there is no legacy fallback that guesses an edit. Before installing the receiver,
inventory every loaded writer (machine daemons, server source-room writer, CLI
and MCP runtime) and arrange the bounded refusal interval while they are upgraded.
Install the reviewed helper and expanded private schedule as one attended
maintenance operation, update both iMac pins, then install/reload the reviewed
sender and receiver code. Stage all inputs before changing canonical files and
do not interleave pushes with partially updated inputs. The old helper rejects
the expanded schedule and a version-2 helper rejects the old schedule. The
initial receiver can call the new evaluator's default deploy operation once the
helper, schedule and pins match; new app code explicitly requires protocol 2.
Record the transient refusal interval while canonical inputs are replaced.
Do not relax the schema, disable a check or infer success from the Git ref.

No per-process teaching environment bootstrap is needed, but already-running
processes still hold old app code or an imported evaluator. Reload server and
daemon code through the guarded deployment. Refresh existing harness/MCP sessions
through the supported whole-session hibernate/wake route, targeting live identities
and preserving their sessions; changing a symlink or restarting only the daemon
does not reload those clients. Verify fresh PIDs/start times and the actual
explicit-operation receipt from each loaded writer. CLI invocations must use the
current installed runtime. Record those code-reload intervals and recover using
the original operation after consistent canonical files and code are loaded.

Keep queued proposals and on-disk edits intact during sender refusal. Content
a settle finds in the checkout is an edit, whether the watcher saw it change or
the startup or recovery sweep found it afterwards, so a settle's commit that
records no operation is sent as `edit`. A recorded explicit operation
(`rebuild`, `relink`, `base-propagation`) is never relabelled as `edit`;
teaching windows still gate those. A re-send of an old proposal keeps the
operation its commit records; one that records none is refused, and the
startup settle that follows sends that content as the edit it is. Server startup
continues already-admitted queue recovery but refuses first admission of a bare
retained ref without operation provenance. A subsequent real
edit has its own edit provenance, while source-room recovery retains its typed
edit transaction. Check retained source and retry the original explicit command
when allowed, with the paired override only when requested in conversation.

After installation, verify build-info, health and loaded revision stamps on all
writers, then demonstrate a real ordinary edit from each loaded writer during a
controlled protected window. Check explicit refusal before queue/source/config
effects, outside-window and override controls, and expected-duration refusal.
Hook installation and isolated checks establish source behavior, not live
enforcement or loaded-writer acceptance. No unattended job may wait and deploy
when the window ends.

## What the hook does, in order

1. Refuses every ref except `refs/heads/main` (and the `daemon` ref, below).
2. Refuses a sha that differs from canonical `main`.
3. Rejects conflict markers, server `.mjs` files that fail V8 module syntax
   parsing, and server boot imports the image will not have
   (`scripts/check-server-imports.mjs`).
   The deployment-owned `check-server-syntax.mjs` parses all server modules
   in one Node process without linking or evaluating them. It reports the
   checked file count and elapsed time and refuses an empty server tree.
4. Takes a lock so two pushes cannot forward at once.
5. Pushes the sha to the receiver. The receiver
   (`scripts/imac-role/role-deploy.mjs`; mechanism in
   [`scripts/imac-role/README.md`](../scripts/imac-role/README.md)) builds a
   candidate, stops the role, swaps the checkout, starts it, and verifies both
   servers' sha, the executor's loaded revision, the listeners, and served
   client assets. A cutover failure restores the prior checkout and the ref
   does not move.
6. Polls the served `/api/build-info` until it reports the pushed sha (120 s by
   default). If the receiver accepted but the sha never appears, the push is
   rejected with the observed value.
7. `post-receive` moves the machine-local runtime (daemon, MCP server, agent
   launcher) to a release directory for the sha, restarts the daemon, and waits
   for its `tlda-runtime sha=<sha>` boot stamp.

Tree validation runs before the lock and before any log file exists; its syntax
summary appears in the push output. Each forwarded attempt then writes
`<deploy-repo>/deploy-logs/<timestamp>-<sha>-imac.log`; the receiver keeps its
own per-sha log under its `deploy.git/deploy-logs/`. Read these before
inferring anything from `ps`.

## Verify

Every deck the app serves defers WebR, including historical renders opened
from a project's history: setup and autorun work waits for an existing Run
Code action, and a setup-only deck without one never boots R. Only the static
publication keeps its original behavior.
There is no per-project opt-in. `server.yaml` still accepts a
`deferLiveRProjects` list, because the closed key check would otherwise refuse
a configuration that carries it, but nothing reads it.

```bash
curl -fsS <testing-origin>/api/build-info   # gitSha must equal the pushed sha
curl -fsS <testing-origin>/api/health       # ok, store up
```

`<testing-origin>` is the testing server's tailnet origin from the deployment's
private configuration. `/api/build-info` is authoritative for what is served; a
deployed sha is not a loaded module, so for daemon changes also check the
`tlda-runtime sha=` stamp in the daemon log. Then exercise the behavior in the
normal browser: HTTP checks are deployment evidence, not user-visible proof.

## Stopping or recovering a push

Killing only the `git push` client is not a deployment cancellation. The
testing receiver's installed pre-receive hook and its child survived both
SIGTERM and SIGINT sent to a local-path push client in an isolated Git
receiver, stopped at admission before forwarding. This establishes client-only
signal behavior, not what a signal to the entire process group or a disconnect
during remote cutover would do. Inspect the receiver's operation state and
served revision before retrying. Parent PID alone proves neither supervision
nor orphan status.

The receiver can be cancelled and recovered on its own machine:

```bash
node ~/apps/tlda/bin/role-deploy.mjs cancel    # verified signal, rolls back if cutover began
node ~/apps/tlda/bin/role-deploy.mjs recover   # after a SIGKILL or failed rollback leaves run/deploy.json held
```

A push rejected after the receiver accepted (step 6) means the iMac may already
be running the new sha. Read `/api/build-info` before pushing again; if it
serves the pushed sha, push again and the ref catches up.

To deploy a known-good older sha, `testing` accepts only canonical `main`, so
the rollback is a new commit on `main` (a revert) pushed the same way.

## Local-runtime-only push

To move only the machine-local runtime to a reviewed candidate (a daemon or MCP
change) without touching the served testing app:

```bash
git push -o local-runtime-only <deploy-root>/testing <sha>:refs/heads/daemon
```

The hook validates the tree as for `main` but skips the canonical-main check and
the receiver. `post-receive` installs a release directory for the `daemon` ref,
flips the `current` symlink, restarts the daemon and verifies its boot stamp.
The override is recorded in `deploy-state/runtime-sha`; `last-successful-sha` is
untouched. The next ordinary `main` push deletes `refs/heads/daemon` and clears
the override. To abandon it without a push:

```bash
git --git-dir=<deploy-root>/testing update-ref -d refs/heads/daemon
```

Rejected combinations: `daemon` without `-o local-runtime-only`;
`-o local-runtime-only` on any other ref; `daemon` on any repo but `testing`;
deleting `daemon` directly. Once per deploy repo,
`git --git-dir=<deploy-root>/testing config receive.advertisePushOptions true`
must be set or the push fails with `the receiving end does not support push
options`.

`daemon.yaml` declares `environments.<env>.runtimeRoot`; the daemon refuses to
start from anywhere else.

## Server and daemons do not land atomically

A deploy replaces the served app and the daemon on the machine that received
the push. Daemons on other machines pick up a change only when they restart.
When a change spans `daemon/` or `bin/fleet-daemon.mjs` and the server, restart
the other machines' daemons as part of the deploy, and check what each side is
running rather than what was pushed; otherwise the pair reads as working while
being half-live.

Cutting over the served role restarts its processes, so connected daemons
reconnect with backoff and a build started in that window can fail with a
misleading "no daemon accepted the mirror" error. Do not deploy while Skip is
working in a document, and re-run a build that fails within two minutes of a
deploy before believing it.

## Other deployment repositories

The common Fly receiver stages its deployment-owned teaching evaluator and
schedule into `deploy-teaching-authority/` in the disposable build context.
`Dockerfile.live` installs that payload under `/opt/tlda/`; Pic declares
`/opt/tlda/runtime-current`, a link to the image's `/app` source. This preserves
the existing managed-runtime authority lookup without a Fly-specific bypass.
The generated payload is not committed source. Missing or invalid authority,
protected time, or an occupied payload path refuses before the image build.

The same guarded staging step reads complete private server/daemon YAML pairs
from `<deploy-root>/config/deployments/<deployment>/` for every primary and
preview deployment selected by the Fly configuration. It copies those pairs
into the existing payload's `config/deployments/` subtree, refusing missing
files, symlink escapes and candidate-owned payload paths. After dependency
installation, the candidate's real configuration parser validates every pair
in dry-run mode before building or deploying. Public `dist-overrides` remain
in the application's separate public examples tree.
The narrow selector reader requires bare keys in `[env]`; quoted environment
keys refuse staging rather than silently omitting an optional preview target.

Before the first cutover, capture the actual installed main and preview pairs
through the selected app machine, review their effective values, and prepare
identical private declarations. Do not seed them from public examples. The
boot installer validates both instances before changing either; missing,
template-valued, partial or source/installed-drift inputs refuse startup.
This is value-preserving adoption, not a configuration-value migration. Keep
the former private environment inputs available for rollback to the old image,
but do not apply them again over complete private pairs in the new image.
Provision and check every other selected deployment before attempting to deploy
it; a missing private pair is a prerequisite, never permission for a fallback.
After a coordinated cutover, use the normal receiver's served-revision and
health verification and compare installed effective values with the private
declaration. Image acceptance alone does not establish that comparison.

`pic`, `pic-dev`, `pic-preview` and `stable` use the shared
`pre-receive-common.sh`, which builds and runs `fly deploy -c <config>` for that
box. As of 2026-10-24 `pic` (last deployed 2026-10-21) is the one in use. The
hook, `post-receive`, and these wrappers live in the deployment root's `_utils`
repository, outside this repository, so changing them changes the next push
with no review here.

- `pic`, `pic-dev` and `pic-preview` get no canonical-main gate: the hook validates the tree,
  deploys whatever sha is pushed, and moves the ref. Any push can therefore put
  `pic` on code no `main` contains. Whether `pic` should get `testing`'s gate
  is a product decision.
- `stable` accepts only a commit that `testing` has deployed.
- A new deploy repository must be seeded by `git clone --bare --local` of this
  repository, with every ref deleted except a `refs/deploy/base` pointing at a
  recent `main` commit. Do not delete `refs/deploy/base`: without it every push
  repacks the whole history. If `refs/heads/main` is left at the current tip,
  the first push prints `Everything up-to-date`, the hook never runs, and nothing
  deploys.
- Probe `DEPLOY_HEALTH_URL` (`curl -fsS "$URL/api/build-info"` returns JSON)
  before configuring it; the hook fails closed on a URL that does not answer.
- A bare `fly deploy` from a fresh checkout fails because `Dockerfile.live`
  copies `server/build-info.json` and `dist/`, both gitignored and produced only
  by the guarded path. The error names whichever COPY resolved last, so the
  wording varies between runs. It means you are deploying outside the guarded
  path; fix the build, do not hand-write the stamp.
- The `fly.pic.toml` and `fly.pic-dev.toml` configs must stay in the tree while
  those boxes and their remotes exist.

### Agents authenticate to pic with their own token

`config/deployments/pic/server.yaml` sets `tokenGating: true` with
`tokensFromEnvironmentOnly: true`. Three secrets are admitted —
`TLDA_TOKEN_READ`, `TLDA_TOKEN_RW`, `TLDA_TOKEN_AGENT` — and each resolves to
the same operator identity (`server/lib/auth.mjs`). "Agent" is not a reduced
privilege. The agent-side copy is `~/.config/tlda/credentials/pic-agent-token`
(mode 0600); never commit, print or chat it. Send it as
`Authorization: Bearer $(cat ~/.config/tlda/credentials/pic-agent-token)`;
without it `GET /api/projects` returns 401.

## Apply a reviewed Fly reader-origin change

The existing configuration interface supports the bounded `classroomReaderUrls`
transition. Prepare the deployment-owned complete pair, pin the installed
server and daemon hashes before changing anything, and inspect the dry run:

```sh
tlda config apply --only fly-readers --from <deploy-root>/config/deployments/<deployment>/server.yaml \
  --expect-server <installed-server-sha256> --expect-daemon <installed-daemon-sha256> --dry-run
```

The same command without `--dry-run` uses the selected deployment's existing
guarded receiver from canonical main. It permits only the exact reviewed reader
value; all other server bytes and every daemon byte must match. The image carries
that operation's fixed precondition, and boot checks the complete installed pair
before atomically replacing the server file. Ordinary deployments retain their
value-preserving adoption and unrelated-drift refusal. The guarded preflight
checks the actual old-to-new pair instead of comparing the new source to itself.

The attended apply retains the original app-machine configuration and exact old
server bytes in its private operation evidence. If cutover or verification fails,
it restores the old installed pair before starting the old image. A stopped app
uses a bounded maintenance boot for that restoration; the edge is unchanged.
Unexpected machine identity or unrelated configuration drift refuses rollback and
reports the retained operation rather than overwriting it. Success requires the
installed hashes, served revision, health and configured credentialed origins;
the actual admitted reader journey remains a separate surface check.

## Type-checking before a push

The root `tsconfig.json` is a solution file with `"files": []` and only
`references`, so `npx tsc --noEmit` checks nothing and exits 0. The build gate is
`npm run build` (`tsc -b && vite build`); to check only the types use
`npx tsc -p tsconfig.app.json --noEmit`. That project includes `src/` only, so
code under `server/`, `bin/` or `tests/` is not covered by it.

The frozen release-candidate interval is defined in
[Frozen release candidate](release-candidate.md).
