# Proposal: deploy the iMac testing and Preview roles independently

## the-proposal

**Today testing and Preview share one deploy.** One candidate checkout,
one swap, one verification: `role-start.sh` starts every listener from the
single `$CHECKOUT`, and `role-deploy.mjs` requires `127.0.0.1:5176`,
`127.0.0.1:5179` and both public origins to serve the same sha before it
accepts a push. A Classroom-only fix redeploys the fleet server Skip
teaches from, and a testing rollback rolls Preview back with it.

**The proposal is two role roots running the same machinery**, not a
second deploy system: `~/apps/tlda` keeps testing as it is, and
`~/apps/tlda-preview` runs the same installed `role-deploy.mjs`,
`role-start.sh` and `role-stop.sh` against its own bare remote, checkout,
lock and stamps. Each root's `deploy.git` `main` is that role's pin. Push
to one, the other is untouched; roll one back, the other keeps serving.

### ownership

- **Testing root** (`~/apps/tlda`, unchanged location): unified server
  (5176), static (5180), build executor (7711), voice bridge (8180), the
  testing broker (4222), the preview-copy receiver (5181 — see the
  ownership note below), and the preview-integration watcher. This is the
  server Skip teaches from; its deploy cadence becomes its own.
- **Preview root** (`~/apps/tlda-preview`): the standalone classroom
  server (5179, public :8443) and, only if its `server.yaml` ever declares
  one, the preview broker (4224). It already runs from its own data
  (`data/preview-store`) and its own deployment config
  (`config/deployments/imac-preview`); what it does not have today is its
  own checkout and receiver.

The executor stays with testing, and Classroom does not need it — there
are two different things called rendering here, and they must not be
conflated. A **received** submission (`archive_file IS NOT NULL` in the
store) is never rendered by any server: the student's plugin supplies the
built page, and the server inspects, persists and serves it
(`receiveSubmissionArchive` in `server/routes/classroom-api.mjs`). The
standalone classroom entry runs no build workers by design, and the
hand-in → mark → return → student-reopen journey was exercised live on
Preview with testing untouched. What only the writing server has is the
rerun of a **project-backed** submission's failed build
(`rerunFailedRevision` in `server/lib/build-dispatch.mjs`, wired in
through `server/routes/classroom.mjs` and absent from the standalone
entry, which can only report the retained build journal), plus template
freezing and handout derivation. Those stay testing capabilities in this
proposal; wanting them in the Preview root would be a new requirement,
not part of independence. Publishing *course artifacts* is a third path,
not a submission path at all: the preview-integration watcher and the
build dispatcher send built trees to the preview-copy receiver.

The receiver's home follows **writer/data authority, not its senders**:
it atomically swaps each received tree into `TLDA_STATIC_DIR`, so it owns
that published tree's contents, and it belongs in whichever root owns
that tree and the static listener serving it — today the testing root
(`$DATA/static-site`, served on 5180). Its senders are merely loopback
clients and would reach it unchanged across roots on one box. Moving the
receiver without moving the tree and its static listener would split a
writer from its data; moving all three is the real choice, listed below.

### what already supports it

- `role-stop.sh` is role-relative: it resolves its root from its own
  path, stops by pidfile with a working-directory check inside that
  root, and releases only that role's ports (`role-ports.sh`). Two roots
  stop independently today.
- Pidfiles, logs, run state and the deploy lock are all under the role
  root; `role-deploy.mjs` already takes the role root as an argument.
- Brokers are already per-name: own ports, own data directories, own
  generated configs.
- Preview's entry is already selected by config (`serverEntry:
  classroom`), and the receiver already verifies it as `service:
  classroom` separately from the fleet health shape.

### the changes it needs, all inside the existing machinery

1. `role-start.sh` resolves `ROLE` from its own path like `role-stop.sh`
   does, instead of hardcoding `$HOME/apps/tlda`.
2. The listener set a root starts and verifies becomes role config, not
   constants: `listeners` in `role-deploy.mjs`, the start list in
   `role-start.sh`, and `ROLE_APP_PORTS` in `role-ports.sh` all read the
   same declared set (testing: the current five plus its broker;
   preview: `preview` plus its broker when declared).
3. `verifyOnce` checks only the deploying root's origins and listeners:
   the executor and voice checks run only in the root that owns them,
   and the served-client asset comparison runs only where a client is
   built. The same-sha requirement stays — within one root.
4. `inputFiles()` and `install()` scope to the root's own deployment
   config (`imac-testing` *or* `imac-preview`), and `install()` accepts
   the second canonical root. The teaching guard, stamps, script
   installation, broker drain and held-recovery paths are already
   root-relative and do not change.
5. The scratch-role rehearsal harness gains a two-root fixture proving:
   a Preview deploy does not stop, swap or re-verify testing processes;
   a testing rollback leaves Preview serving its pin; and each root
   refuses the other's listeners on its ports.

Sequencing: land (2)–(4) as parameterizations that keep today's
single-root behavior identical (the testing root declares the current
set), deploy that, then install the second root with `install` and move
Preview's start to it in one supervised step. At no point do both roots
start the same listener: the preview root starts only after the testing
root's declared set no longer includes `preview`.

### rollback

Each root keeps its own previous checkout, lock and `recover` path, so
rollback is independent by construction. The one coupled case is a
change that moves a listener between roots; that stays a supervised
two-step (remove from one root's set and deploy it, then add to the
other's and deploy), never one push.

### the choices that are Skip's, not the machinery's

1. Whether independence means *different revisions* per role — this
   proposal — or only independent restart/redeploy at a shared revision.
   The two-root shape gives both; the shared-revision reading needs
   less, but keeps the two pins coupled by convention. **Decided
   2026-10-31: different revisions per role.**
2. Whether static and voice follow testing (proposed) or are expected
   to outlive a testing outage for Preview's sake. Nothing in Preview
   consumes them today. **Settled 2026-10-31: testing retains the
   static listener, voice and the build executor.**
3. Which root owns the published static tree. The preview-copy receiver
   and the static listener move with that ownership, not with their
   senders: keeping the tree in testing leaves course-site publication
   coupled to testing's pin; giving it to the Preview root would make
   the published site survive a testing rollback, at the cost of the
   senders publishing across roots. **Settled 2026-10-31: the tree, the
   receiver and the static listener stay together in testing.**

### implementation status, and the staged sequence

**Deployed 2026-10-31.** Both roots serve `ae4ac97e7` on the iMac:
testing at `~/apps/tlda` (declared `testing static executor voice`),
Preview at `~/apps/tlda-preview` (declared `preview`), each with its
own pin, checkout and receiver, `dirty:false` on both origins. The
rollout followed the sequence below; three never-started-root defects
(refused safely in preflight each time) were fixed and rehearsed on
the way, and the install rehearsal caught a fourth in `install`
itself. What follows is the record of the design as built. Each root declares its listener subset as
`IMAC_ROLE_LISTENERS` in its private `config/imac.env` (absent = all
five, today's behavior byte for byte). The coordinator
(`role-deploy.mjs`: `declaredListeners`, `deploymentInputs`,
`verifyPlan`), the launcher and the stop script all read that one line
as text and scope verification, starts, ports and pinned inputs to it;
`role-start.sh` installed in a root's `bin/` resolves that root from
its own path; `install` accepts exactly `~/apps/tlda` and
`~/apps/tlda-preview`. The rehearsal harness proves the split at byte
level: two fixture roots, deploy and roll back one while the other's
checkout, installed scripts, configuration and action log are
unchanged (`two roots: deploying and rolling back one leaves the other
untouched` in `scripts/imac-role/role-deploy-rollback.test.mjs`), plus
subset boot/stop tests in `role-start-env.test.mjs` and
`role-stop-scope.test.mjs`.

Landing and deployment, in order, each step separately authorized:

0. The repair packet's receiver migration first (overlay retirement,
   loopback source, Fly entry) — it changes the receiver both roots
   will install.
1. Land the parameterizations; deploy to the existing root with no
   declaration. Identical behavior; this is the rollback-safe step.
2. `install` the Preview root without starting it.
3. The supervised switch: declare the testing-side subset and push,
   move `data/preview-store` while nothing serves it, first push to
   the Preview root, verify :8443. Rollback reverses it.

The operator runbook form of this sequence is "Two roots" in
[`scripts/imac-role/README.md`](../../scripts/imac-role/README.md).
