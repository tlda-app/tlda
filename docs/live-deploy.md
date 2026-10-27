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
The schedule declares an IANA `timeZone`, `leadMinutes`, and nonempty `windows`
with `days` (`Sun` through `Sat`), `start`, and `end` in `HH:MM`. The protected
interval includes its start minus the lead and excludes its end. Windows and
their lead must stay within one local day. For example, this generic schedule
protects Monday 08:30 through 10:00 in the configured timezone:

```json
{
  "timeZone": "America/New_York",
  "leadMinutes": 30,
  "windows": [{ "days": ["Mon"], "start": "09:00", "end": "10:00" }]
}
```

During a protected interval, a push is refused before validation, building,
forwarding, or runtime changes. The refusal says Skip is teaching and gives the
exact local window end, timezone and UTC offset. Receive logs record the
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

The receiver verifies both pins at admission and immediately before stopping the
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

This protects the receive path, including `local-runtime-only` and
`preview-content`. Configuration apply, direct role start/stop, client refresh,
and document rebuilds use separate paths and are not enforced by these hooks.
They remain subject to the teaching-time operating rule. Hook installation and
isolated tests are not evidence of live enforcement; verify the installed path
with an attended receive rejection and inspect its push log.

## What the hook does, in order

1. Refuses every ref except `refs/heads/main` (and the `daemon` ref, below).
2. Refuses a sha that differs from canonical `main`.
3. Rejects conflict markers, server `.mjs` files that fail `node --check`, and
   server boot imports the image will not have
   (`scripts/check-server-imports.mjs`).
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

The first several minutes of a push print little: tree validation runs before
the lock and before any log file exists. Each forwarded attempt then writes
`<deploy-repo>/deploy-logs/<timestamp>-<sha>-imac.log`; the receiver keeps its
own per-sha log under its `deploy.git/deploy-logs/`. Read these before
inferring anything from `ps`.

## Verify

`server.yaml` may opt specific app-served deck projects into deferred WebR with
`deferLiveRProjects: [example-deck]`. Their setup and autorun work waits for an
existing Run Code action; a setup-only deck without one never boots R. Select
only projects whose R output is unnecessary before that interaction, and check
that condition again after content changes. Other projects and published static
HTML and historical renders keep their original behavior. The setting is read
when serving each current deck.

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

Killing the `git push` client does not stop the deploy: `git-receive-pack` and
the hook are re-parented to `ppid 1` and continue unwatched. Check parentage
before killing anything (`ppid 1` is an orphan; a live parent chain is someone's
running deploy), and kill the receive-pack tree, not the client.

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

## Type-checking before a push

The root `tsconfig.json` is a solution file with `"files": []` and only
`references`, so `npx tsc --noEmit` checks nothing and exits 0. The build gate is
`npm run build` (`tsc -b && vite build`); to check only the types use
`npx tsc -p tsconfig.app.json --noEmit`. That project includes `src/` only, so
code under `server/`, `bin/` or `tests/` is not covered by it.

The frozen release-candidate interval is defined in
[Frozen release candidate](release-candidate.md).
