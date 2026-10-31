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
  testing broker (4222), the preview-copy receiver (5181, it receives
  *for* Preview but is fed by testing's build path), and the
  preview-integration watcher. This is the server Skip teaches from; its
  deploy cadence becomes its own.
- **Preview root** (`~/apps/tlda-preview`): the standalone classroom
  server (5179, public :8443) and, only if its `server.yaml` ever declares
  one, the preview broker (4224). It already runs from its own data
  (`data/preview-store`) and its own deployment config
  (`config/deployments/imac-preview`); what it does not have today is its
  own checkout and receiver.

The executor stays with testing: Preview's classroom server does not
build submissions — received archives render through the testing side's
existing path, and the preview-integration watcher that publishes course
content into Preview is also testing's. If Preview ever needs to build
while testing is down, that is a new requirement, not this proposal.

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
   less, but keeps the two pins coupled by convention.
2. Whether static and voice follow testing (proposed) or are expected
   to outlive a testing outage for Preview's sake. Nothing in Preview
   consumes them today.
3. Whether the preview-copy receiver (5181) stays in the testing root
   that feeds it (proposed) or moves to the Preview root it publishes
   into. Staying keeps one writer path; moving makes Preview's content
   pipeline survive a testing rollback.

**Not built.** This is the design to approve before any second lifecycle
exists; the receiver parameterizations in (2)–(4) are ordinary reviewed
commits once the shape is accepted.
