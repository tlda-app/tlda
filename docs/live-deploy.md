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

## Before you deploy

- **Deploy only when the person working in the app has been idle for 15 minutes
  or more.** Judge it by their presence (the roster's last-input time), not by
  how quiet the chat looks. A deploy restarts the served app and the machine
  daemon. For several minutes afterwards the stores are cold, and fleet search
  and daemon RPCs can time out while they refill, which stalls the person's
  open session.
- **Deploy through one deployer.** Two agents pushing independently cannot
  check each other's timing or each other's restarts.
- Read `/api/build-info` and `/api/health` after the push, and confirm the
  machine daemon reports the pushed sha, as described under Verify.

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

Explicit rebuild, relink, base-propagation and config-apply operations are
refused during quiet windows, which are an ordinary `server.yaml` setting. This
is separate from the deploy refusal above, which keeps its own schedule.

```yaml
quietWindows:
  timeZone: America/New_York
  windows:
    - { days: [Tue, Thu], start: "10:00", end: "11:15" }
```

No `quietWindows`, or no windows, refuses nothing, on any machine. An operation
is refused only while the time is inside a window, from `start` up to but not
including `end`, in `timeZone`. A window crossing midnight is written as two
windows. Only the `quietWindows` key is read for this: a mistake anywhere else
in `server.yaml` refuses nothing. A `quietWindows` that does not load means no
windows, with a warning that names the file, the key and the error; it refuses
nothing, with or without the override. The refusal is HTTP 423
`ERR_TEACHING_WINDOW`; it names the operation, the instant it was evaluated (in
the window's zone and in UTC), the quiet window and the file it came from, and
that nothing was changed.

Each check reads `server.yaml` on the machine that makes it, when it is made.
The server checks the HTTP rebuild and source-owner routes, the link history
step, Git receive (discovery, POST, the proposal pre-receive hook and the first
queue admission), and startup proposal recovery. Config apply checks the
`server.yaml` of the machine it runs on. Ordinary source edits are never
refused. A source push whose operation is missing or unknown is treated as an
explicit operation, not as an edit: outside a window it is admitted, inside one
it is refused unless overridden.

`/api/health` reports `quietWindow`: `active`, the window the time is inside or
null; `evaluatedAt`, the instant it was evaluated; `local`, that instant in the
window's zone while one is active; and `warning` when the setting does not
load. Before its first write, a client reads it and refuses while the server is
inside a window, naming the command that was run, the server it read and the
instant, so a refused command changes nothing: the CLI's link, add, push, scratch,
move, book link-manifest, build and classroom setup, and the daemon's link,
rebuild and publish. When the state cannot be read (the request fails, or an
older server does not report it), the client proceeds and the server enforces
the window on the operation itself; a refusal that arrives after the CLI has
already written names those writes. The pre-check adds no refusal on the
server: project creation and document roots stay unguarded there.

The override is a plain flag, logged with the operation:
`--quiet-window-override` for the CLI and the guard command,
`quietWindowOverride` for the MCP `build` and `rebuild_accepted_revision` tools,
and `X-Tlda-Quiet-Window-Override: true` over HTTP, which daemon Git pushes
carry the same way. From an older sender, the server still counts an
`X-Tlda-Teaching-Override: true` header as the override and ignores an
`X-Tlda-Teaching-Message-Id` header. The CLI refuses the removed
`--teaching-override` and `--teaching-message-id` flags by name, and so does
the guard command: either flag ends it with exit 1, before any check and
before any change, saying the flag was removed and naming
`--quiet-window-override`.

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
