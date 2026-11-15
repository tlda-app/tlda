# Guarded Mac role deployment

The role uses one canonical `~/apps/tlda/checkout` on `main` and persistent
data outside that checkout. Code updates arrive at `~/apps/tlda/deploy.git`.
Its pre-receive hook prepares and builds the candidate, restarts the role from
the canonical path, and verifies serving before Git advances the deployment ref.

## Inputs and installation

The operator supplies the carried receiver patch as a named, SHA-256-pinned file
under `config/overlays/`. Only `server/routes/preview-copy.mjs` and its test may
be changed by that input. Missing input, wrong digest, mismatching checkout dirt,
or an inapplicable patch refuses deployment. All unrelated code changes refuse.
During initial configuration migration, the four original untracked YAML files
are allowed only when they match the deployment-owned copies byte for byte.
Private server/daemon configuration lives in four files under
`~/apps/tlda/config/deployments/{imac-testing,imac-preview}/`, with `server.yaml`
and `daemon.yaml` in each directory. The role start script copies those files
to its persistent data config directories at boot. A preview-only change to
those files is installed on the running role by `role-apply-preview-config.sh`,
which copies them into the preview store's config directory and touches no
listener. The preview's promotion-source lookup rereads that config per
request; settings read at startup take effect at the next boot, and a testing
change always needs one. Preview delivery reads the
private preview directory. Secrets remain in `config/imac.env`.

For an approved additional Claude session under an existing owner's credential,
run the installed CLI from the role's canonical checkout:

```sh
tlda config apply --only imac-role --from /private/path/reviewed-server.yaml --dry-run
tlda config apply --only imac-role --from /private/path/reviewed-server.yaml
```

The file is the proposed testing server configuration. This path accepts the
guarded hosted additions/enrollment, an additional isolated Claude account with
its own launch routine and token, and staged cloud migration, or a separate
`diskHealth`-only or `hostedEvents.ownerLabelEnrollment`-only change. The owner
label policy uses the existing schema and preserves every other hosted setting,
binding and top-level setting. Its labels are unverified: a bearer holder can
select another same-owner label or create fresh labels after revocation while
capacity remains. Source support does not authorize activation; explicit trust
acknowledgment and action-time approval remain required. See
[owner label enrollment](../../docs/hosted-owner-label-enrollment.md).
Disk health changes preserve every other parsed field,
including all hosted bindings and cloud machines; mixing changes is refused.
Only `alertsEnabled` and `intervalMs` are supported (30,000–3,600,000 milliseconds);
thresholds and recipients remain fixed. Removing `diskHealth` restores defaults:
alerts enabled, 60,000 milliseconds. Declared/installed disk settings must match
before apply, and full installed configuration readback remains required after
startup and rollback. It writes the
authority inside the apply operation, retains its exact previous bytes in the
private apply log directory, and uses the installed role stop/start scripts.
All six service loops restart. Failed startup or verification restores the old
authority before recovery startup and verifies recovery. It does not change
code, secrets, network exposure or supervision. A dry run changes no role file
or process. Code deployment remains the existing guarded Git deployment.

Notification acknowledgment uses `broker.ackWait`. The retired `notifications`
section is no longer accepted by the server configuration schema.

A `broker`-only change is also accepted, alone, with the same readback and
rollback. The server reads this section to construct its notification broker
and daemon link. The role start script starts the declared broker; verification
checks its health. Applying the section changes no password: the existing
credential file belongs to the operator. The broker section's shape is:

```yaml
broker:
  url: nats://127.0.0.1:4222
  user: tlda-server
  passwordEnv: TLDA_BROKER_PASSWORD
  clientWebsocketUrl: ws://127.0.0.1:4223
  maxBytes: 268435456
  maxAge: 168h
  duplicateWindow: 2m
  ackWait: 30s
```

Write `~/apps/tlda/config/deploy.json` with the actual tailnet HTTPS origins
and verification window. These domains are placeholders:

```json
{
  "testingOrigin": "https://testing.example.com",
  "previewOrigin": "https://preview.example.com:8443",
  "verifySeconds": 240
}
```

The `receiverOverlay` key is retired: the loopback preview-copy change it
patched in is committed in main. A `deploy.json` that still names it is
refused at load. Migrate in deploy order: push the main carrying this
receiver first (the old receiver applies its overlay to that candidate and
installs this receiver from it), then remove `receiverOverlay` from
`deploy.json`, then push the main carrying the loopback receiver in
source. That second deploy proves the candidate's receiver files are
byte-identical to the overlaid copies, then runs clean. After retirement,
revisions whose receiver predates the loopback change are refused as
deploy or forced-rollback targets on this role.

Origins have no trailing slash, credentials, query, or path. This mechanism
preserves existing origins, tokens, publication selection, and concurrency.

Land the mechanism on main first. Transfer that main's Git objects into the
canonical checkout without moving its checked-out branch, using the private
`refs/deploy/bootstrap` ref. For example, fetch the operator's main bundle:

```sh
git -C ~/apps/tlda/checkout fetch <main-bundle> main:refs/deploy/bootstrap
git -C ~/apps/tlda/checkout show refs/deploy/bootstrap:scripts/imac-role/role-deploy.mjs > ~/apps/tlda/bin/role-deploy.mjs
/opt/homebrew/bin/node ~/apps/tlda/bin/role-deploy.mjs install
```

Installation requires correctly stamped main with exactly the named receiver
overlay, allowing only the four known untracked private config files during
migration. It verifies the installed mechanism matches the fetched main. It copies and byte-checks
those files into deployment-owned storage and adjusts two installed role-start
config paths while preserving its other settings. Originals remain available
to the currently running server until the first cutover replaces its checkout.
It seeds the bare repo
and installs receive hooks. The negotiation base remains, but main is absent
so the first push runs the hook. Installation does not restart services or
change Tailscale, launchd, or Fly. It refuses an existing deploy repo or unresolved
attempt. A partial installation is a reported failure to resolve before retrying.

## Push and verification

Use the role's configured SSH destination with `main` by name:

```sh
git push <role-ssh-destination>:apps/tlda/deploy.git main:refs/heads/main
```

Exactly one non-deletion main update is accepted. Concurrent attempts, other
refs, missing inputs, unreviewed code, and unhealthy current services refuse before
cutover. Logs are immediately written under `deploy.git/deploy-logs/`, named by
timestamp and full SHA. Progress is printed throughout preparation.

The candidate owns its pushed Git objects before quarantine can disappear and
applies the named receiver input before building. Its stamp records the main
SHA, dirty=true, overlay name and digest; the actual diff must match that input.
It installs frozen pnpm dependencies, rebuilds native dependencies, applies the
existing patches, runs deploy guards, and runs the full type/client build. It
also restores the existing Mac terminal-helper execute permission and checks
a real SQLite query and native shell startup before cutover. Its
stamp is written before Vite embeds it. Every attempt rebuilds the client.
The running app remains untouched throughout preparation; deployment inputs
are compared again before stopping the role.

Cutover stops through role-stop, waits for ports to release, renames the built
candidate into the canonical checkout, and starts through role-start.
Verification checks both servers' exact SHA and healthy stores, loopback and
tailnet endpoints, the executor's loaded revision, all five new listener PIDs,
the voice listener at loopback :8180, and served
client assets against built bytes. HTTP checks are deployment evidence; exercise
the normal browser after the first real push before claiming user-visible completion.

## Installed role scripts

The candidate checkout is the only source of the scripts installed in `~/apps/tlda/bin`:
`role-apply-preview-config.sh`, `role-deploy.mjs`, `role-ports.sh`, `role-serve.sh`,
`role-start.sh`, `role-status.sh` and `role-stop.sh`. Before cutover the coordinator
refuses a candidate that lacks any of them. After the old role is stopped and its
ports are released, and before the candidate starts, it keeps the installed copies,
copies each candidate script beside its target, compares the SHA-256 of the staged
file with the candidate's, renames it into place, and compares the installed file
again. Any mismatch fails the cutover and rolls back. After verification it checks
the installed hashes once more. A rollback restores the kept scripts, verifies them
against the hashes recorded before the deploy, and only then starts the prior role.
Where nothing was kept yet, it still compares the installed scripts with the preflight
hashes and refuses to start the old role if any differs, or if the attempt (for example
one recorded by an older coordinator) holds no preflight hashes to compare with.
Post-receive discards the kept copies. Nothing is edited into the installed copies;
change the script in the repository.

`role-deploy.mjs` is in that set, but the hook runs the copy already installed, so a
new coordinator takes effect on the deploy after the one that installs it. The first
deploy that carries this mechanism therefore needs the coordinator installed by hand
from the fetched main (the `show refs/deploy/bootstrap:... > bin/role-deploy.mjs` step
above); every later deploy installs and checks all seven scripts itself.

Deployment values live in the private `config/imac.env`, which `role-start.sh` sources.
It is never committed. Each value reaches only the processes that use it:

| Variable | Reaches | Meaning |
| --- | --- | --- |
| `IMAC_QUARTO_R` | every process (as `QUARTO_R`) | The R that carries the course packages. Required when the root owns `testing` or `executor` (the listeners that render); boot stops then if it is unset or not executable. A root owning neither needs none. |
| `IMAC_EXECUTOR_BUILD_UTILITY_SMALL` | executor | `1` runs small builds at utility priority (`TLDA_BUILD_UTILITY_SMALL`). |
| `IMAC_TESTING_PREVIEW_INTEGRATION` | testing | `1` makes any member build re-assemble the preview course (`TLDA_PREVIEW_INTEGRATION`, with the artifact store under `data/executor-cache`). Otherwise testing is given `TLDA_PREVIEW_PROJECT=qtm285-book`, the whole-book trigger. The two are exclusive, as in `build-dispatch.mjs`. |
| `IMAC_PREVIEW_COURSE_PROJECT` | testing (with integration), preview-integration watcher | The assembled course's project; default `index`. |
| `IMAC_ROLE_LISTENERS` | the coordinator, `role-start.sh`, `role-stop.sh` (read as text by all three) | Which listeners this root owns: a space-separated subset of `testing preview static executor voice`. Absent means all five — the pre-split single root, behavior unchanged. Quote a multi-word value (`IMAC_ROLE_LISTENERS="testing static executor voice"`): `role-start.sh` sources this file, and an unquoted second word would run as a command there even though the text readers judge the line itself. An unknown or repeated name refuses the deploy and the boot, naming it. |

Values must be plain words or paths, and the flags must be `1` or unset; anything else
stops the boot with the variable's name. The coordinator reads `imac.env` as text at the start of
every attempt, before it builds or stops anything, and refuses a bad value or an R that is
missing, relative or not executable while the old role still serves. It runs none of the
candidate's code to do so; the launcher applies the same rules again when it boots. The launcher also
unsets every role-scoped name (`TLDA_PREVIEW_*`, `TLDA_BUILD_*`, `PORT` and the rest)
that it passes inline, so a stale export from whatever started it, or from `imac.env`,
cannot reach a process that did not ask for it. `role-start.sh` never turns publication
integration on in the preview process or the executor.

A cutover failure restores and verifies the prior checkout while Git keeps its
old ref. An aborted ref transaction after successful verification also restores
the prior role. Post-receive records acceptance and removes the temporary prior
checkout. No app runs from a candidate or prior-checkout path.

For an explicitly reviewed operation whose old code cannot safely restart, an
optional private `deploy.json` field `rollbackStartHold` names exact `fromSha`
and `candidateSha` commit IDs. Mismatches refuse before cutover. The pin is saved
in the existing attempt, so later config removal does not bypass it. A rollback
then stops the role and restores the verified original checkout, but holds before
old-code startup. It retains the attempt and candidate for supervised recovery;
the entire role may remain down. Repeated recovery does not clear the hold or
claim healthy services. Stop-command success is not independent proof that every
publication descendant is quiescent. Native quiescence, full-site/state recovery
and a separately reviewed safe restart remain operator obligations. Healthy
candidate startup is unchanged. Do not clear the held attempt or start unsafe old
code as cleanup; removing the operation-specific config pin after healthy success
is a separate approved step before another candidate can deploy.
The pin does not retrofit an existing legacy attempt. Installation of this
mechanism must refuse an active or unresolved deployment before changing the
installed coordinator or its private operation configuration.

## Two roots: testing and Preview deployed independently

The same machinery runs as two roots on one box: `~/apps/tlda` (testing,
static, executor, voice, the preview-copy receiver and the
preview-integration watcher) and `~/apps/tlda-preview` (the standalone
Classroom server alone). Each root has its own `deploy.git` pin, checkout,
lock, stamps and `recover`; a push to one never stops, swaps or verifies
the other, and each root may run a different revision. What separates
them is one declaration per root, `IMAC_ROLE_LISTENERS` in its private
`config/imac.env`: the coordinator verifies only the declared subset's
origins, listeners and input files, `role-start.sh` starts only that
subset (an installed copy resolves its root from its own path, like
`role-stop.sh`), and `role-stop.sh` waits on and clears only that
subset's ports. `install` accepts exactly the two canonical roots.

Bring-up is staged so no step changes two things at once:

1. Deploy the parameterization to the existing root with no
   `IMAC_ROLE_LISTENERS` declared. Absent means all five listeners:
   behavior is identical to the pre-split role.
2. Install the second root (`role-deploy.mjs install` at
   `~/apps/tlda-preview`) with its own `config/deploy.json` (its
   `previewOrigin` only, plus the same teaching-guard pins and their
   helper/schedule files), `config/deployments/imac-preview/`, and
   `IMAC_ROLE_LISTENERS=preview` in its `config/imac.env`. The seed is
   the whole of what a never-started root needs, learned at the real
   bring-up: a stamped checkout at the fetched main with
   `refs/deploy/bootstrap` pointing at it, the current role scripts in
   `bin/`, an empty `log/` directory (the start loops append there and
   nothing creates it), the `TLDA_TOKEN_*` lines its processes read
   from `imac.env`, and a checkout that can actually run — installed
   dependencies and a built `dist/`, copied from a built checkout at
   the same revision — because a failed first deploy rolls back to
   starting exactly that seed. Do not start it: port 5179 is still the
   first root's.
3. In one supervised sitting: declare
   `IMAC_ROLE_LISTENERS="testing static executor voice"` in the first
   root and push it (its start no longer launches the Classroom server,
   freeing 5179); move `data/preview-store` to the second root's `data/`
   while nothing serves it; then make the second root's first push and
   verify the public :8443 surface. Rollback is the same steps reversed:
   stop the second root, move the store back, remove the first root's
   declaration and push it.

At no point do both roots start the same listener, and moving a listener
between roots stays that supervised two-step, never one push. The design
and its ownership reasoning are in
[`docs/spec/independent-role-deploys.md`](../../docs/spec/independent-role-deploys.md).

## Message broker

The testing server notifies agents and hears daemons through a NATS server
([The fleet message broker](../../docs/messaging-broker.md)). `role-start.sh`
runs it as one more supervised loop (`broker`) before the testing server, on
loopback only: 4222 for the server, 4223 for the WebSocket listener that the
testing server's `/nats` route forwards to. Clients reach it through the
existing 443 origin, so `role-serve.sh` and the tailnet exposure do not change.

At every boot `role-start.sh` renders the checkout's
`config/examples/nats-server.conf` with those ports, the store
`data/broker/jetstream` and the server password into
`data/broker/nats-server.conf`, mode 600. The password is read from the
environment, never from a command line. A checkout without that example
predates the broker, as after a rollback to older code, so it runs no broker;
`role-deploy.mjs` checks the broker only when the checkout has one. The check
covers the listener's process and the broker's own greeting on 4222, which
must report JetStream and authentication.

The deploy also requires the testing server's `/api/health` to report
`broker: up`: a listening broker is not the server having it.

At the cutover the operator provides `nats-server` 2.11 or later on `PATH`
(e.g. `/opt/homebrew/bin` from `brew install nats-server`) and
the broker password in `config/secrets/TLDA_BROKER_PASSWORD` (mode 600, in
the mode-700 `config/secrets`), a new random value of letters, digits, `-` and
`_`. It is not put in `config/imac.env`, which every role process receives and
which `role-start.sh` refuses when it sets it: the password goes to the broker's
config and the testing server alone, and the server drops it from its own
environment as it starts, so builds and project scripts never see it; the broker section is applied ahead of time with the
broker-only config apply above. Without the binary or the password, a broker
checkout refuses to start the role and says which is missing. `role-start.sh`,
`role-stop.sh`, `role-ports.sh`, `role-status.sh`, `role-broker-drain.sh` and
`role-deploy.mjs` are installed copies; install them from the broker release before pushing it
(against an older checkout they start no broker). The whole sequence is the
runbook in `docs/messaging-broker.md`, "Cutover". A deploy that leaves a broker
release (a rollback) stops the app with the broker kept, requires
`role-broker-drain.sh` to find nothing undelivered, and only then stops the
broker; a refusal restarts the broker release. imac-preview runs no broker.

## Service logs

Service logs are checked before each child starts or restarts, when no service
child holds the log descriptor. At `TLDA_LOG_MAX_BYTES` (default 128 MiB), the existing
file is archived under a unique name, preserving all generations; `TLDA_LOG_KEEP`
does not discard role logs. An archive failure is reported in the log; the child
still starts and appends without discarding the existing bytes.
This limits growth across service opens, not during an uninterrupted run, and
does not cap total archived bytes. Log deletion or export requires a separate
retention decision.

The rotation runs from the installed `role-start.sh`, so it takes effect with the
deploy that installs the candidate's launcher. Until a role has restarted through
that launcher, a long-running log keeps growing and its writers hold the live file:
do not rename or truncate it under them. Archives are not compressed by the
rotation. Once an archive is confirmed to have no open descriptor
(`lsof <archive>` prints nothing), `gzip <archive>` compresses it in place without
discarding a byte.

## Cancel and recover

On the role machine:

```sh
/opt/homebrew/bin/node ~/apps/tlda/bin/role-deploy.mjs cancel
```

Cancellation verifies the coordinator's PID and start identity, signals it,
and waits for the terminal result. The coordinator measures its active child
process trees, kills all their process groups, and rolls back if cutover began. Loss of receiving Git/SSH
or its output pipe also cancels. Killing the pushing client alone is not proof
that server work stopped; the cancel result and attempt log are the evidence.

SIGKILL, a failed rollback, or missing post-receive leaves `run/deploy.json` held,
so later pushes refuse. After the coordinator and receive-pack are absent:

```sh
/opt/homebrew/bin/node ~/apps/tlda/bin/role-deploy.mjs recover
```

Recovery compares the accepted Git ref with the saved attempt. It verifies and
finalizes a known accepted candidate or restores the prior role when acceptance
did not occur. It never starts a new deployment. Failures name the step and
observed state in push output and the per-SHA log. Rollback failure retains the
prior checkout and attempt record for recovery.

## Refreshing the file reader's client

`role-client-refresh.mjs` replaces only the client (`app.html` and its built
assets) in the served file-reader tree, `data/static-site`. Every other file
stays byte for byte.

When preparing on the serving machine while the mirror is active, use one
composed operation from its canonical checkout:

```sh
node scripts/imac-role/role-client-refresh.mjs refresh --live <served dir> \
  --state-path <actual shared integration-state file> --dist dist \
  --config-dir <the tree's deployment config> --into <new sibling dir> \
  --retained-dir <retained trees dir>
```

A lock-release failure can report exit 1 with no JSON even after the swap
completed. Inspect the actual live root before retrying; exit status alone
does not establish whether a swap occurred.

The state path is required: supply the same path the publisher uses, including
an explicitly configured `TLDA_PREVIEW_STATE`. It is locked even before that
file first exists. The operation holds STATE then LIVE across preparation and
the fixed-root swap, retains the prior tree normally, and releases both locks
on success or refusal. It changes no process or enabled setting. A member
build's post-publish hook may wait for the bounded lock acquisition or report
its existing nonfatal mirror refusal; unchanged completion latency is not
promised. Review the actual publication declaration before this operation;
the lock interval grants no course or publication authority.

On the build machine, after `pnpm run build`, assemble the new tree from a copy
of the live tree:

```sh
node scripts/imac-role/role-client-refresh.mjs prepare --baseline <copy of live tree> \
  --dist dist --config-dir <the tree's deployment config> --into <new dir>
```

It refuses unless the only differences are `app.html` plus added, non-map
`assets/` files equal to the build's bytes, and unless the shell's private
config is unchanged except for the destination's explicit `frontend` selection
(`tlda` or `classroom`). Backend endpoints and every other field must remain
unchanged. It prints the baseline and prepared roots.

Transfer the prepared tree beside the live one (for example with `rsync -a
--delay-updates` to `static-site.<name>-incoming`). Then, on the role machine,
from the installed checkout:

```sh
/opt/homebrew/bin/node ~/apps/tlda/checkout/scripts/imac-role/role-client-refresh.mjs swap \
  --live ~/apps/tlda/data/static-site --incoming ~/apps/tlda/data/static-site.<name>-incoming \
  --expect-live <live root> --expect-incoming <prepared root> --retained-dir ~/apps/tlda/retained/static-site
```

The swap holds the same locks as the preview integration. It refuses unless
both roots match, and it retains the live tree under
`<retained-dir>/<root>` before swapping. To go back:

```sh
/opt/homebrew/bin/node ~/apps/tlda/checkout/scripts/imac-role/role-client-refresh.mjs rollback \
  --live ~/apps/tlda/data/static-site --to <retained root> --expect-live <current root> \
  --retained-dir ~/apps/tlda/retained/static-site
```

Rollback retains the tree it replaces, too. Retained trees are not pruned
automatically. Measured on a 2,180-file, 620 MB tree: about 1 minute to
prepare, and about 2 minutes to swap, most of it hashing; the renames
themselves are immediate.

Standalone `swap` and `rollback` retain their externally supplied expected
roots. Their shared-state path defaults to `<served dir>.integration-state.json`;
use `--state-path` when the publisher declares another path. They also acquire
STATE before LIVE and do not skip exclusion when the state file is absent.

## Restarts, remote access and machine settings

What it takes for the serving Mac to come back on its own, and to be reached
when it does not. Recorded 2026-11-10, after a restart kept testing down for six
hours. The machine is being replaced, so this is also the checklist for its
successor.

**What happened.** At 07:23 EST the iMac's watchdog rebooted it. The memory
compressor was at its segment limit on a 16 GB machine. Preview integration had
been making two full copies of the 2.8 GB static site after every build
(c573762f4 makes them APFS clones). Three things then kept testing down until
someone logged in:

- FileVault holds a restart that is not an authenticated restart at the unlock
  screen.
- The standalone Tailscale app runs only once a user is logged in.
- The role's services start only from `role-start.sh`.

**Boot start.** Each role root has one LaunchDaemon,
`/Library/LaunchDaemons/com.tlda.role-boot.<root name>.plist`, rendered from
`role-boot.plist.in`. It runs the root's `role-start.sh` at boot as the role's
user, before any login. `tlda config apply --only imac-role` manages it from
`bootAtStartup` in the root's server.yaml (testing's when the root owns testing,
otherwise preview's): `true` installs it, `false` removes it, and absent leaves
whatever is on disk alone.

```sh
tlda config apply --env testing --only imac-role --from /private/path/server.yaml --dry-run
tlda config apply --env testing --only imac-role --from /private/path/server.yaml
```

The dry run renders the plist into the apply log directory and reports the
add, update or remove; it needs no terminal and changes nothing. The live apply
refuses without a terminal, because it uses sudo. It stages and lints the plist,
installs it `root:wheel 0644`, runs `launchctl enable`, then checks the file, its
owner and mode, the lint and `launchctl print-disabled system`. A failure puts
back the prior plist and a prior `disabled` override. A change to
`bootAtStartup` alone restarts no role loop, and nothing runs `role-start.sh`
now: launchd runs it at the next boot.

**Machine settings**, all in System Settings:

- **FileVault.** It must be off, or able to unlock at boot. Otherwise none of
  the above runs after a crash.
- **Energy:**
  - "Start up automatically after a power failure" on;
  - "Wake for network access" on;
  - system sleep off.
- **Sharing → Screen Sharing** on. Reach it at `vnc://<tailnet address>` from
  any tailnet machine. It does not help at the FileVault unlock screen.
- **Tailscale** must run before login. Either use the standalone app's setting
  for that, or install the `tailscaled` system daemon instead of the app.
- **Memory.** Keep the desktop apps (IDE, mail, video calls) off the serving
  machine, or give it more memory than 16 GB. Builds, preview integration and
  the servers share it.

On a university-managed machine (Jamf, InvGate), FileVault and Sharing can be
locked by management policy. A machine the owner controls avoids that.
