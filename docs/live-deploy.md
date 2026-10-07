# Push-to-deploy

**As of 2026-10-07, pushing and serving have split.** `testing` is served by
the office iMac at `https://tlda.cormorant-matrix.ts.net`. A push still runs
the guarded hook below — tree validation, the `fly deploy` to the
`tldraw-sync-skip` box, local-runtime tracking — but that box serves no fleet
traffic, and the iMac does not track pushes. The hook half still works; the
serving half moved. Verifying a push therefore means two checks: the hook's
(did the Fly box take the sha) and yours (what the iMac serves). Pending the
iMac cutover, only the first is automatic.

Deploying is a push to the deployment repository:

```bash
git push /Users/you/work/deploy/testing main:refs/heads/main
```

**Push `main` by name, not `HEAD`.** This line read `HEAD:refs/heads/main` until
2026-09-27, which deploys whatever the pushing checkout happens to have checked
out. The shared checkout is routinely on a feature branch — it sat on
`fix/playwright-mcp-browser` that day — so following the old line from there
would have deployed that branch to the testing app. Naming the ref removes the
question. If you are deploying something other than `main`, you already know it
and can say so explicitly.

**There is no way to abort a push from the client.** Killing `git push` does not
stop the deploy — it **orphans** it: `git-receive-pack` and its
`pre-receive-common.sh` children are re-parented to `ppid 1` and keep building,
unwatched, and still land at the end.

This line used to read *"killing the client does not stop the server-side
deploy"*. True, and true for the wrong reason — two readers took it to mean *so
let it run*, which describes a deploy proceeding under supervision. What happens
is one proceeding under none. Measured 2026-09-12: a killed client left a live
hook tree running five more minutes, and for part of that two hook trees were
compiling against the same repository at once.

To stop a deploy, kill the **receive-pack tree**, not the client:

```bash
pgrep -f "git-receive-pack /path/to/deploy/<env>"   # then its pre-receive children
```

**Check parentage before killing anything.** `ppid 1` on a `git-receive-pack` is
an orphan; a live parent chain is a deploy someone is watching. And `npm ci` with
a `vite build` beneath it is **one** pipeline — vite is npm's `prepare` script,
not a second deploy. On a machine running several agents' builds, two `vite`
processes is the normal state, and killing the wrong one destroys unrelated work.

**Each attempt writes its own log**, named by sha, under
`<deploy-repo>/deploy-logs/`. That is the authoritative record of what a deploy
did and why it stopped. Read it before inferring anything from `ps`.

`/Users/you/work/deploy/testing` runs `fly.live.toml` through the hook: the Fly
app `tldraw-sync-skip`, verified at `https://tlda-fly.example-tailnet.ts.net`.
That box is deployed but idle — the fleet is on the iMac origin above, which
this push does not move.

`/Users/you/work/deploy/stable` ran `fly.stable.toml`, the Fly app
`tldraw-sync-skip-stable`. Past tense: the app is suspended, its machine
stopped 2026-09-27, and the stable remote never deployed anything at all — no
`main` ref, empty deploy log. The gate below describes the hook's mechanism,
not a live path. `stable` only accepts a commit that `testing` has already
deployed successfully. The `testing` ref is the deployment record: the stable
gate reads `testing`'s `refs/heads/main`, requires the candidate commit to
exist in that repository, and requires it to be an ancestor of the `testing`
ref. The `testing/deploy-state/last-successful-sha` marker is written after Git
accepts the ref, so it is status, not the authority for promotion.

## Testing moves its server and build executor together

One testing push deploys two boxes from the same sha: the server
(`fly.live.toml`) and the pic-dev executor, via `DEPLOY_COUPLED_DEPLOYS`
(`fly.pic-dev.toml=https://tlda-pic-dev.example-tailnet.ts.net`). The hook
builds once, deploys the server first and the executor second, and verifies
each box serves the pushed sha before the ref moves. Either box failing to
serve rejects the push. (The coupled leg is live: the 2026-10-07 morning
testing push moved both boxes.)

The rationale is stale even though the mechanism runs. It dates from when the
testing server built on the pic-dev box's executor and a split push left a
window where every build failed with a revision mismatch. The Fly testing
server now serves nothing and the iMac runs its own executor on loopback :7711
(`scripts/imac-role/role-start.sh`) — but the hook still refuses a push unless
both Fly boxes take the sha, so the coupled leg is load-bearing until the
cutover rewires it. Do not delete `fly.pic-dev.toml` to "finish the scrub":
the hook fails closed on a missing coupled config and every testing push would
refuse. The published (pic) runtime is deliberately not coupled —
publication owns that update, so a testing push never moves student-serving
code.

The deploy repositories reject pushes with:

- conflict markers in the pushed tree;
- server `.mjs` files that fail `node --check`.

After a successful push, verify what `testing` serves — on the iMac origin:

```bash
curl -fsS https://tlda.cormorant-matrix.ts.net/api/build-info
curl -fsS https://tlda.cormorant-matrix.ts.net/api/health
```

`/api/build-info` reports the sha the iMac is actually running — which, pending
the cutover, is not necessarily the pushed sha, because the iMac does not track
pushes. If they differ, that is the current state, not a failed deploy: the
push moved the Fly box and the local runtime, and the iMac follows separately.

The hook performs its own verification before the ref moves, against the Fly
box it deployed:

```bash
curl -fsS https://tlda-fly.example-tailnet.ts.net/api/build-info
curl -fsS https://tlda-fly.example-tailnet.ts.net/api/health
fly status -c fly.live.toml
```

`/api/build-info` must report the pushed `gitSha`; `/api/health` must return
`ok` with `store: up`; Fly must show the machine as `started`. This proves the
hook's half, not what testing serves.

Then check the build executor — the same `/health` the transport uses as its
pre-build gate (`server/lib/build-transport.mjs`), derived from
`buildExecutor.url` in `config/deployments/live/server.yaml` (`ws://…`
with the scheme swapped to http, `/health` appended), from a tailnet host:

```bash
# EXECUTOR_HTTP = buildExecutor.url with ws->http
curl -fsS "$EXECUTOR_HTTP/health"   # -> { revision: "<pushed-sha>", ... }
```

Its `revision` must equal the pushed sha — the same comparison as
`requireMatchingExecutorRevision` in the transport path. On the iMac the
executor is loopback-only on :7711 (`scripts/imac-role/role-start.sh`), so that
leg is checked from the box itself. A revision-mismatched executor refuses the
build; on the Fly path that refusal fails the deploy verification the same way
a build-info mismatch does (hook rejects, ref does not move).

## A rejected push does not mean nothing shipped

The deploy runs inside the pre-receive hook, so the machine is updated **before**
the hook decides whether to accept the ref. If its verification window expires,
the push is rejected and the ref does not move — while the new image is already
running.

Seen twice on 2026-08-17. The hook reported:

```
verify: after 240s https://tlda-fly.example-tailnet.ts.net is serving nothing, wanted <sha>
push rejected: deploy did not reach the box: check whether its machine is running
```

The box came up on that exact sha about five minutes later. The server can take
longer than the verification window to bind its port, and during that time it is
alive and logging — `[event-loop-lag]` lines appear — while the proxy answers
502 with `connect: connection refused` on 5176. **An alive process that is not
yet listening looks identical to a crash loop in the logs.**

So on a rejected push:

1. **Do not assume the old code is running.** Read `/api/build-info` and see
   which sha the box actually serves.
2. **Wait for the port before concluding anything.** Poll `/api/health` for
   several minutes rather than reading the first 502 as a failed deploy.
3. **Reconcile the ref.** If the box is serving the new sha, push again — it
   verifies immediately and the deploy repo catches up. Leaving it is the
   dangerous state: the box ahead of the ref means the *next* deploy from that
   ref silently reverts what is running, which is the stale-branch failure in
   §"`main` is assembled by cherry-pick" wearing different clothes.

None of this moves the iMac. A rejected push leaves the Fly box possibly ahead
of the ref (above) while the iMac sits wherever it was — it tracks neither
accepted nor rejected pushes.

The frozen release-candidate interval is defined in
[Frozen release candidate](release-candidate.md).

## The front door is not in the machine being deployed

This section describes the Fly box the hook still deploys — not the box serving
testing. `fly.live.toml` has two process groups. `app` carries the volume, so it has to
stop to be redeployed — one volume means no blue/green, and `fleet.db` is on it.
`edge` is the tailnet node and the front door, carries nothing, and the app
deploy leaves it alone:

```bash
fly deploy -c fly.live.toml --process-groups app
```

**That flag is the deploy.** Without it, `fly deploy` updates both groups and the
tailnet name goes down with them, which is the thing this arrangement exists to
stop.

Behind the tailnet node, `scripts/fly-edge-proxy.mjs` is a TCP pipe that **waits**
for the app machine instead of answering 502. While the app machine is being
replaced a connection is held, not refused, so a browser sees one slow request
rather than a dead page. The wait is `TLDA_EDGE_HOLD_SECONDS`; past it the
connection is dropped with a line in `fly logs`.

The measured app-machine gap on 2026-08-18 was about 60 seconds — machine stop
03:11:45Z, serving 03:12:45Z. A cold start on this box has been measured near 90s.

`TLDA_EDGE_HEALTH_PORT` answers, on its own port, the one question a `curl`
against the tailnet name cannot: **which half is missing.** A reply at all means
the edge machine is up; `up: true` means the app machine is answering right now.
From outside, an absent edge and an absent app look identical, and during a
cutover that is the only thing worth knowing.

### The cutover, once (2026-08-18)

The tldraw licence is bound to `*.example-tailnet.ts.net` and Skip has that URL
open, so the node has to keep its identity: the edge volume holds a **copy of the
existing `tailscaled.state`**, which makes it the same node on a different
machine. A fresh tailscaled registers a new node, Tailscale names it
`tlda-fly-1`, and his URL moves.

**Edge goes up first, while the app machine is still running its old image and
still holding the tailnet node.** That ordering is the whole safety property: if
anything about the edge machine is wrong, destroying it puts things back exactly,
and the name is never down. Deploying both groups at once is one step shorter and
means a failed edge boot leaves him with no app at all.

**0. Nothing else may be deploying.** Two `fly deploy` runs against one app race,
and these steps bypass the `pre-receive` lock:

```bash
cat /Users/you/work/deploy/locks/fly.live.toml.lock   # absent, or a dead pid
```

**1. Take a copy of the node state.** Copy, never move — the app machine keeps
its own until step 5.

```bash
fly sftp get -c fly.live.toml /app/server/persist/tailscale/tailscaled.state ./tailscaled.state
test -s tailscaled.state && echo "have $(wc -c < tailscaled.state) bytes"
```

**2. The edge volume, same region as the app.** One already exists —
`edge_ts_state`, created 2026-08-18 during an attempt that stopped here — so
**check before creating**, or you get a second volume and the machine mounts
whichever Fly picks:

```bash
fly volumes list -c fly.live.toml | grep edge_ts_state
fly volumes create edge_ts_state -c fly.live.toml -r sjc -s 1   # only if absent
```

**3. Seed it.** A throwaway machine is the only way to read or write a volume
nothing has mounted. Run it on the image the app is running now, with an **inert
command** — the image's default CMD is the live entrypoint, which must not run on
a machine holding this volume:

```bash
fly machine run <current app image> -c fly.live.toml -r sjc \
  -v edge_ts_state:/var/lib/tlda-edge --vm-memory 512 sleep 900
```

Look before writing — this is also how you learn whether an earlier attempt
seeded it:

```bash
fly ssh console -c fly.live.toml --machine "$SEED" \
  -C "sh -c 'wc -c /var/lib/tlda-edge/tailscale/tailscaled.state 2>&1'"
```

Then `mkdir -p /var/lib/tlda-edge/tailscale`, `fly sftp put --machine "$SEED"`
the file to `/var/lib/tlda-edge/tailscale/tailscaled.state`, and
`fly machine destroy "$SEED" --force` when done. Destroying the machine does not
touch the volume. Do not use `--rm`: it removes the machine when the command
exits, and a `sleep` that ends mid-transfer takes your file with it.

**Overwrite even if a state file is already there.** A copy taken days ago is
days of the app machine re-registering ago; if the node re-keyed since, a stale
state boots the edge as a *new* node and the URL moves.

**Check before going on:** compare the byte count **and** an `md5sum` taken on
the volume against the local file. Same size and same digest, or stop.

**Do not read the volume's snapshot sizes as evidence of what is on it.** The
first snapshot is a baseline and the rest are deltas, and an empty ext4 on 1 GiB
is ~33 MiB by itself — so "33 MiB then 1.4 KiB" means *formatted, barely
written*, not *filled then emptied*. A 2.7 KB state file moves neither number.

**4. Bring up the edge machine only.** The app group keeps its current image and
its tailscaled.

```bash
fly deploy -c fly.live.toml --process-groups edge
curl -fsS https://tlda-fly.example-tailnet.ts.net/api/build-info
fly logs -c fly.live.toml --no-tail | grep '\[edge\]'
```

**Check, and this is the one that matters:** the node did not rename. If the
hostname moved to `tlda-fly-1`, **stop** — destroy the edge machine, and the app
machine still holds `tlda-fly`. Nothing was lost and step 1 or 3 is wrong.

There is a brief window here where the app machine and the edge machine hold the
same node key. That is why step 5 follows immediately rather than later.

**5. Land the app group.** This is the deploy that deletes tailscaled from the
app container — and the first live proof of the whole thing, because the front
door should hold his connections across it. Watch for
`[edge] held a connection NNNNms`: that line is the outage, absorbed.

```bash
fly deploy -c fly.live.toml --process-groups app
```

**6. Make it the default.** In `/Users/you/work/deploy/hooks/pre-receive-common.sh`,
which is outside git:

```diff
-    fly deploy -c "$fly_config"
+    fly deploy -c "$fly_config" --process-groups app
```

Not before step 5 — it buys nothing until the edge group exists. Until it lands,
an ordinary `git push` deploys **both** groups and takes the name down, which is
the thing this arrangement exists to stop.

### Rolling it back

Before step 6, the whole cutover is undone by destroying one machine:

```bash
fly machine destroy <edge-machine-id> -c fly.live.toml --force
```

After step 5 the app container no longer runs tailscaled. Roll back in this
order: copy the edge's current `tailscaled.state` back to the app's persisted
Tailscale path, destroy the edge machine, then redeploy the app group from a
`main` without these commits. Do not redeploy the old app while the edge still
holds `tlda-fly`, or the returning app node can be renamed.

### What the move costs

`server/lib/tailscale-peers.mjs` shells out to `tailscale status --json` in the
app container to stamp a chat sender's machine name onto message metadata. There
is no tailscaled in that container any more, so the lookup returns null and the
stamp is omitted. It is omitted, never guessed wrong — that module is
fail-visible by construction. Closing it means either the edge publishing its
peer map or the app machine holding a tailnet node of its own without `serve`.

## A daemon/server change has no atomic landing

A deploy ships the server. It does not ship the daemons that talk to it.

The server half of a change arrives when the image boots. The daemon half
arrives only when a daemon restarts from the shared checkout — which happens on
its own schedule, or not for hours. So a change that spans both lands in two
parts, in an order nobody chooses, and there is a window in which one side has it
and the other does not.

Both directions have shipped and both were reported as something else:

- A daemon running code older than the server, whose reading of a file was
  correct about a path that no longer ran.
- A daemon running code newer than the server, whose new gate waited 120s for a
  reply the server had no handler to send — turning a link that used to succeed
  into a timeout.

So when a change touches `daemon/` or `bin/fleet-daemon.mjs` as well as the
server, restarting the daemons for that environment is part of the deploy rather
than a follow-up. Otherwise the server has the new behaviour, the daemon never
invokes it, and the pair reads as working while being half-live.

The check is the same shape as verifying `/api/build-info` reports the pushed
sha: **a deployed sha is not a loaded module.** Ask what each side is actually
running, not what was pushed.

## What you push replaces what the daemon is running, so it must contain it

`post-receive` on the deploy repo does not only ship the server. It installs a
release directory for the deployed sha, flips the `current` symlink to it, and
SIGTERMs the supervised daemon so launchd respawns it from `current` — then
waits for the new process to log the sha's boot stamp. So **the daemon tracks
the deployed sha, not `main`** — it cannot be left behind it and cannot be left
ahead of it.

That makes a push a replacement rather than an addition. **If the sha you push does
not contain what the server and daemon are running now, the push removes it** — no
one chooses that, and nothing reports it.

**It fires on any accepted push, not only a push of `main`.** A hotfix, an unrelated
branch or a revert moves the daemon off its current sha just as completely.

**Check before pushing, not after:**

```sh
# what the server is running now
curl -s -H "Authorization: Bearer $TOKEN" "$SERVER/api/build-info"   # -> gitSha

# every commit live on that sha that the sha you are about to push does NOT contain
git cherry <sha-you-are-pushing> <deployed-gitSha>   # any "+" line is work the push deletes
```

`git cherry` rather than `git merge-base --is-ancestor`: `main` here is assembled by
cherry-pick, so the deployed sha is a copy and ancestry reports "missing" for work that
is fully present. `git cherry` compares patches and marks a landed copy `-`.

**A "+" line is not a merge conflict to resolve later. It is code that is running in
production and will stop running the moment the push is accepted.**

Measured instance, 2026-08-18: the server reported `gitSha fb985dd4`, which was not an
ancestor of this repo's `main`, and `main` was missing **all 29** of its commits —
including two fixes to the daemon's outbox ack path that existed nowhere else. Deploying
`main` at that moment would have reverted the running server and daemon by 29 commits
and reintroduced the outage that had been diagnosed hours earlier. The 29 were landed
onto `main` first; `git cherry main fb985dd4` then reported all 29 as `-`.

## Rollback

To deploy a known-good sha directly:

```bash
git clone git@github.com:tlda-app/tlda.git /Users/you/worktrees/live-rollback-<sha>
cd /Users/you/worktrees/live-rollback-<sha>
git checkout <known-good-sha>
npm ci
node scripts/live-deploy.mjs --fly-config fly.live.toml
```

## A deploy takes the daemons offline for about ninety seconds

Every app restart drops the fleet daemon's WebSocket. It reconnects with
exponential backoff, and while it is away the machine-local half of the system
is simply not there: mirrors are not accepted, source changes are not
acknowledged, terminals and sessions are unreachable.

Measured on 2026-08-17 in `~/.config/tlda/fleet-daemon.testing.log`: **1919
`Unexpected server response: 502` in 33 bursts**, each 7–9 reconnect attempts
spanning 60–120 seconds. The bursts land one per deploy. One ran nine minutes
(16:37–16:47Z), which is the window Skip's browser showed him `HTTP ERROR 502`.

Three consequences worth knowing before you push:

- **A build started just after a deploy will fail, and the failure will describe
  the wrong thing.** Its mirror lands in the disconnected window and reports
  that no daemon accepted it. That is the deploy, not the mirror.
- **Outbound source sync can be left blocked rather than merely delayed.**
  `daemon/source-sync.mjs` rebases a `stale-base` rejection once and blocks the
  project on the second failure. A reconnect storm plus a moving server head
  reaches the second failure easily, and a person's edit then sits on disk
  unaccepted until something clears the block.
- **Deploying repeatedly to chase a bug can be what keeps reproducing it.** On
  2026-08-17 the fleet deployed 33 times into a paper that was being edited, and
  several of the build failures under investigation were caused by the
  investigation's own deploys.

So: **do not deploy while Skip is working in a document**, and when a build fails
within two minutes of a push, re-run it in a quiet window before believing what
it said. Neither of these is a rule about deploying less. They are about not
reading your own outage as the app's behaviour.

**The daemon log will not tell you this if you grep it by time.** `ResilientWS`
writes its connection errors through a bare `console.log`, so those lines carry
**no timestamp** while every other line in the file does. A grep anchored on a
timestamp — the obvious way to search a log — silently excludes exactly the lines
naming the error, and leaves you reading `reason: "error"` with no cause attached.

As of the iMac cutover, this section's restart surface is the iMac role, not a
Fly deploy: `role-stop.sh`/`role-start.sh` cycle the serving processes, and a
push no longer drops the fleet daemons' connections, because the fleet is not
on the box the push restarts. The 2026-08-17 measurements above are Fly-era and
stay for the shape of the failure, which is unchanged.

## The hook cleans up its checkout, and the hook is not in this repository

Each deploy builds in a fresh checkout at
`${TMPDIR:-/tmp}/tlda-<repo>-deploy.XXXXXX`, several GB with `node_modules`.
**It used to leave every one of them behind.** Seventy had accumulated by
2026-08-18, on a volume that reached **100% with 179 MiB free** — found when
`git commit` printed `No space left on device` while still succeeding.

That is not housekeeping. **A deploy that hits ENOSPC mid-build is the trigger
for a project's sync pinning permanently**, so the release path was one push away
from causing the failure it exists to ship fixes for.

There *was* a cleanup trap. It never fired: the build runs inside a `{ … } 2>&1 |
tee "$log"` block, the pipe makes that a subshell, and an `EXIT` trap registered
there does not remove the directory. Reproducing the exact structure leaked on
the **successful** path, the failed path and the killed path alike — so this was
losing a checkout on every deploy, not only on abnormal ones.

Now the checkout is created in the hook's own shell and removed after the block,
where `work` is actually in scope; and each run first sweeps sibling
`tlda-<repo>-deploy.*` directories, keeping its own, which is what recovers a run
that was killed before it got there. The keep-check is by **basename**: a
trailing slash on `TMPDIR` makes `find` emit `/tmp//tlda-…`, and a `-path`
comparison would then fail to match and delete the checkout the deploy is about
to use.

**The hook is versioned in `~/work/deploy/_utils/pre-receive-common.sh` (a local
git repo), symlinked into `~/work/deploy/hooks/`.** So the fix is in that repo's
history, `git log` there shows it, and a search of this tree for the fix will
find only this paragraph. Editing it changes the release path for the next push
with no review, and rollback is through the `_utils` history — treat it
accordingly.

## Which boxes have a guarded remote

As of 2026-09-03 there are five, under `~/work/deploy/`: `testing`
(`fly.live.toml`), `stable`, `pic`, and — added that day — `pic-dev` and
`pic-preview`. Each is a bare repository whose `hooks/pre-receive` is a
six-line wrapper that exports `DEPLOY_REPO_NAME`, `DEPLOY_FLY_CONFIG`,
`DEPLOY_HEALTH_URL` and `DEPLOY_ROOT`, then `exec`s the shared
`hooks/pre-receive-common.sh`. Adding a box is that file and nothing else.
Measured 2026-10-07 all five remotes are still wired — but `stable`'s box is
suspended with its machine stopped, and `pic-preview`'s box is suspended with
no machines at all. The remotes exist; the boxes are not running.

**`DEPLOY_HEALTH_URL` must be probed before it is written down.**
`verify_serving` fails closed on a URL that does not answer, so a wrong one
does not degrade the deploy, it blocks every deploy to that box. Check
`curl -fsS "$URL/api/build-info"` returns JSON first.

### Two ways a new deploy remote is born broken

Both were hit creating `pic-dev` and `pic-preview`, and neither announces
itself — the first looks like a hang, the second looks like success.

**An empty bare repository makes the first push transfer the entire history**,
and the hook does not run until the pack has arrived. Three attempts timed out
at two and three minutes with no output. Seed it instead:

```sh
git clone --bare --local ~/work/tlda ~/work/deploy/<box>   # hardlinked, instant
```

**With no refs at all, `git push` has nothing to negotiate against and repacks
all ~11,000 commits on every push.** That is why each repository keeps a
`refs/deploy/base` pointing at a recent `main` commit. It is a negotiation base
and nothing else reads it. **Do not tidy it away** — deleting it reintroduces
the multi-minute push.

**`refs/heads/main` must be absent until the first real deploy.** Seed the
objects, then delete every ref the clone brought over:

```sh
git --git-dir=<repo> for-each-ref --format='delete %(refname)' \
  | git --git-dir=<repo> update-ref --stdin
git --git-dir=<repo> update-ref refs/deploy/base <a recent main sha>
```

If `refs/heads/main` is left at the current tip, the first `git push … main`
reports **`Everything up-to-date`**, the pre-receive hook never runs, and
nothing is built or deployed. **That is a deploy remote that silently does
nothing** — the exact failure this whole path exists to remove, wearing the
costume of a successful push.

### A push prints nothing for its first several minutes

`check_ref` runs `node --check` over every server `.mjs`, the server-import
check and the conflict-marker scans **before** the deploy lock is taken — and
`deploy-logs/` is not written until after it. So there is a stretch at the
start of every push with **no log file to tail and no output on the push**.

The hook's own comment claimed *"about a minute on a warm checkout. Measured at
62s."* **Measured 2026-09-03 on `pic-preview` at load average ~20 on 10 cores:
about nine minutes.** Both are real — the box was busier for the second — which
is why any figure here has to carry the load it was taken at.

**This is worth knowing before you push, not after.** Nine silent minutes reads
as a hang at exactly the point where the hook is doing its most valuable work,
and a person who concludes that either kills a good deploy or goes around it.
Going around it is what this whole path exists to prevent.

(The comment in `pre-receive-common.sh` has been corrected, but that file is
outside git — see below — so this is the copy that survives.)

**Verifying a new remote costs no build.** Push a non-`main` ref: `check_ref`
rejects it before `npm ci`, which proves the hook is wired, executable and
reached.

```
$ git push ~/work/deploy/pic-preview <sha>:refs/heads/wiring-probe
remote: push rejected: only refs/heads/main is deployable, got refs/heads/wiring-probe
```

## `tsc --noEmit` on the default config type-checks nothing

The root `tsconfig.json` is a solution file — `"files": []` and nothing but
`references` to `tsconfig.app.json`, `tsconfig.node.json`, and
`packages/tldraw-wm`. `--noEmit` does not follow project references; only `-b`
does. So `npx tsc --noEmit` **exits 0 having checked zero files**, and a
pre-push verification run that way reports success on a tree whose type errors
are still there. The hook's own `tsc -b` then finds them, and the cost is the
whole build's wall-clock rather than a few seconds locally.

The gate the hook runs is `npm run build` — `tsc -b && vite build`. To check
only the type half, name the project:

```sh
npx tsc -p tsconfig.app.json --noEmit
```

`tsconfig.app.json` includes `["src"]` only. Code outside `src/` — `server/`,
`bin/`, `tests/` — is not in that project, so a `.ts` file added under `tests/`
is not covered by the build's type check and cannot fail it.

A green report that names neither `npm run build` nor an explicit `-p` has not
established that the tree compiles.

## A bare `fly deploy` from a fresh checkout fails under two different names

`Dockerfile.live` copies two things **the guarded path is the only producer of**:

| line | copies | written by |
|---|---|---|
| `261` | `server/build-info.json` | the hook's stamp, or `live-deploy-preflight.mjs` |
| `319` | `dist/` | `npm run build` (`tsc -b && vite build`) |

Both are gitignored, so **a fresh worktree has neither**, and the image build
cannot start. Measured 2026-09-03 with `fly deploy --build-only` from a clean
detached worktree at `4490e53ac`: **exit 1**, with *both* COPY steps failing —

```
#26 [22/39] COPY server/build-info.json ./server/build-info.json
#26 ERROR: ... "/server/build-info.json": not found
#39 [35/39] COPY dist/ ./dist/
#39 ERROR: ... "/dist": not found
```

**The single top-level `Error:` line named `/dist`.** On an earlier occasion
the same fault, on the same Dockerfile, surfaced as
`"/server/build-info.json": not found`.

**BuildKit is a DAG, not a script.** It schedules both COPY steps in parallel
and reports whichever resolves last, so **the error wording is not stable
across runs** even though the fault is identical. Two consequences, and the
second is the expensive one:

- **Someone who hits this twice will reasonably believe they have two
  different problems**, and will go looking for a missing `dist` on one day and
  a missing stamp on the next.
- **Neither wording names the cause.** The true statement is *nothing built the
  products this image consumes*, and no error says it. What both actually mean
  is **you are deploying from outside the guarded path.**

**Do not "fix" this by generating the stamp unconditionally.** Until
`fly.toml` was deleted, this loud failure was the only thing standing between a
bare `fly deploy` and silently shipping a stale client — the `dist/` in the
context would simply have been whatever was last built there, which is how a
client 35 commits behind reached a live box. **The trap is the last thing
standing between a bare `fly deploy` and shipping a stale client, and it should
stay until something else refuses first. With `fly.toml` deleted, something
else now does.**

## Local-runtime-only testing pushes

Testing's local runtime — daemon, MCP server, agent launcher, session hooks —
is one unit. It follows deployed `main` unless the explicit override is active.
No worktree or symlink may become runtime authority: launchd points at one
stable runtime checkout and contains no ref-selection logic; the receive
machinery owns selecting, resetting, restarting, and verifying the revision.

When the reviewed candidate must reach the testing runtime without running the
Fly deploy (e.g. a daemon/MCP-only change), push the runtime ref explicitly:

```bash
git push -o local-runtime-only /Users/you/work/deploy/testing HEAD:refs/heads/daemon
```

What happens:

- pre-receive validates the tree (conflict markers, `node --check`, server
  imports) exactly as for `main`, but skips the canonical-main check, the Fly
  build/deploy, and the serving verification. The Fly box keeps serving `main`.
- post-receive installs a release directory for the `daemon` ref, flips the
  `current` symlink, restarts the daemon, and polls the daemon log for its
  `tlda-runtime sha=<full-sha>` boot stamp — the loaded-SHA verification. A
  deployed sha is not a loaded module.
- The override is recorded in `deploy-state/runtime-sha`. The
  `last-successful-sha` server-deployment record is untouched.

State transitions:

| event | Fly box serves | runtime runs | refs |
|---|---|---|---|
| ordinary `main` push | new main | new main | `main` moved; `daemon` deleted if present |
| `-o local-runtime-only` push to `daemon` | unchanged | override SHA | `daemon` set; `main` untouched |
| next ordinary `main` push | new main | new main, override cleared | `daemon` deleted |

Reunification: the next ordinary push to `main` deletes `refs/heads/daemon`
and clears the override marker. Server and runtime are one revision again.

Rollback: if the override SHA misbehaves, push `main` again — post-receive
resets the checkout, restarts, and clears the override. To abandon the
override without a new push:

```bash
git --git-dir=/Users/you/work/deploy/testing update-ref -d refs/heads/daemon
```

then push `main` normally.

Rejected combinations (fail closed):

- `daemon` ref without `-o local-runtime-only` — an undeclared runtime move.
- `main` (or any other ref) carrying `-o local-runtime-only`.
- `daemon` ref on any repo but testing.
- deleting `refs/heads/daemon` directly.

Setup (once per testing deploy repo, outside git):

```bash
git --git-dir=/Users/you/work/deploy/testing config receive.advertisePushOptions true
```

Without it the pusher gets `fatal: the receiving end does not support push
options` and nothing reaches the hook.

Per-environment runtime roots: `daemon.yaml` declares
`environments.<env>.runtimeRoot` — where that environment's runtime lives. The
testing developer daemon declares its managed checkout; every daemon/MCP/
launcher/hook path for that environment resolves from it. Absent means the tree
the process loaded from (module location): non-developer boxes keep their
installed runtime, untouched by any testing override. The daemon refuses to
start when loaded from anywhere but its declared root.

## A guarded remote does not stop anyone going around it

On 2026-09-03 `tlda-pic` — the student-facing box, which **had** a working
guarded remote — was deployed by hand instead: `server/build-info.json` was
written by hand to get past the Docker build failing on that gitignored file,
then `fly deploy --process-groups app` was run directly. The box served a build
whose stamp no build step produced.

It was identifiable only because the hand-written stamp carried **six**
fractional-second digits (`datetime.isoformat()`) where the hook's generator
emits **three** (`new Date().toISOString()`), and because `pic/deploy-logs` had
nothing since `2bee45d53` that morning.

**So the reason to bypass is a build error, and the bypass is always available
when a config sits in the root.** Deleting `fly.toml` removed the unflagged
version of it. It did not remove the motive, and no mechanism in this document
does. If you are hand-writing a build artifact to get a deploy through, that is
the signal to fix the build, not the deploy.

## Agents authenticate to pic with their own token

pic is gated: `config/deployments/pic/server.yaml` sets `tokenGating: true`
with `tokensFromEnvironmentOnly: true`, so its server honors exactly the
secrets in its environment. Three are admitted — `TLDA_TOKEN_READ`,
`TLDA_TOKEN_RW`, `TLDA_TOKEN_AGENT` — and every one resolves to the same
operator identity (`server/lib/auth.mjs`: `initAuth`, `rebuildIdentityTable`,
`resolveIdentity`). Tokens carry no level; the agent token is a third
*operator* credential, not a reduced-privilege one — "agent" must never be
read later as "limited". The gain is independent rotation and revocation
without touching the other two; least privilege, if wanted, is separate work.
`configuredReadToken()` deliberately never returns it: it authenticates agents
to the box, and a URL is how a secret stops being one.

- Agent-side copy: `~/.config/tlda/credentials/pic-agent-token` on the Mini
  (mode 0600). Never committed, never printed, never in chat or a log.
- Present as `Authorization: Bearer $(cat
  ~/.config/tlda/credentials/pic-agent-token)`. `GET /api/projects` answers
  200; without it, 401 `{"error":"Unauthorized"}`.
- Rotate: write the new value to the Mini file, then `fly secrets set
  "TLDA_TOKEN_AGENT=$(cat ~/.config/tlda/credentials/pic-agent-token)" --app
  tlda-pic`. Verify names only with `fly secrets list` (digests, never
  values).

## The pic hook deploys whatever sha it is pushed

`check_ref` in `hooks/pre-receive-common.sh` gates `testing` pushes on
equality with canonical main, and `stable` pushes on a prior testing
deployment — but `pic` gets neither check: validate the tree,
`deploy_commit`, move the ref. Observed 2026-09-26: a branch tip pushed to
the pic deploy remote's `refs/heads/main` built, verified, and served with
a green result while canonical main sat elsewhere. So pic can be put into
a divergent state — running code no main contains — by any push, silently
and successfully. That is the condition the one-version rule exists to
forbid, reachable through the guarded path itself. Whether pic should get
testing's gate is a product decision; this records the mechanism so the
next divergence is recognised instead of theorised.
