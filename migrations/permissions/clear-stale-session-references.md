# Clearing stale tmux session references

This one-off repair is for identities that a daemon's ledger and mint store
still attach to a tmux session that another identity runs in. While such a
reference exists, a kill, dismiss or hibernate of the stale identity ends the
other identity's session, and a wake of it can answer "already alive" off the
other identity's process.

`clear-stale-session-references.mjs` does two things for each stale identity:

- **Ledger:** it clears `permission_grants.tmux_session`.
- **Mint record:** it removes `process_state.tmux_session` and sets
  `process_state.retired`, the field `MintStore.setRetired` writes and that
  wake and restart refuse on.

The bots running in the session are not changed.

## The input

The input is a JSON file kept with the deployment, not in this repository.

- `ledgerPath`, `mintPath`: the daemon ledger (`fleet-daemon.db`) and the mint
  store (`daemon-mints.sqlite`).
- `sessions`: the session names.
- `stale`: one entry per stale identity, with `fleetId`, `mintId`, `session`,
  and `daemonKey`. `daemonKey` is the key that both its ledger row and its mint
  record carry.
- `bots`: one entry per identity that runs in a session, with `fleetId`,
  `mintId`, `session`, `daemonKey`, `pidFile` and `heartbeatFile`.
- `jobs`: `target`, `plist`, `processPattern`, and `readyLine` for the daemon.
- `daemonLog`: the daemon's log file.

## Modes

Every mode exits non-zero, naming the mismatch, on any difference from the
input or the image.

- `check <input>` (read-only): checks every expected row in both stores.
  - Each store names the sessions on exactly the input's identities.
  - Each ledger row has the expected session and daemon key.
  - Each mint record has the expected fleet id, session and daemon key.
  - No stale identity is already retired.
- `observe <input> <out>` (read-only): records each bot session.
  - It requires the session to exist, and lists every pane in every window.
  - It records each pane's process id and start time, and requires that the
    process declares the bot's own `FLEET_ID`.
  - It requires the bot's pid file to name one of those processes and its
    heartbeat to be under five minutes old.
  - It refuses another session whose name begins with the bot's session name
    followed by a hyphen.
- `apply <input> <image>`:
  - It takes a write transaction on both stores and repeats `check`.
  - It writes the image before writing either store. The image holds every
    stale row's complete before- and after-row in both stores, and the bots'
    complete rows.
  - It captures complete before-rows while both write locks are held, writes
    only the stated fields, and requires every complete after-row and bot row
    to match before either commit.
  - It requires every stale row to equal its after-row and the bots to be
    unchanged.
  - It then commits the ledger and then the mint store.
- `restore <input> <image>`:
  - It accepts each stale row only as its exact before- or after-row, and puts
    back the before-rows.
  - It requires every row to equal its before-row and `check` to pass, then
    commits the ledger and then the mint store.
  - Because it accepts either row, it can be repeated after a partial run.
- `after <input> <image> <before-observe> [--jobs]` (read-only):
  - It requires every stale row to equal its after-image, only the bots to name
    the sessions, and the bots' rows to be unchanged.
  - It requires the bot processes to be the same sessions, windows, panes,
    process ids and start times as the before-observation.
  - With `--jobs`, it also requires each job's launchd target to have a running
    pid running the expected process, and the daemon to have logged its ready
    line for that pid since the image was taken.

A caught failure of the second commit is printed as PARTIAL. Before the first
commit, the controller attempts to roll back every open transaction and reports
rollback failures. An interrupted process may leave a mixed state without
printing PARTIAL; inspect both stores against this attempt's valid image before
recovery.

## Procedure

Run only the reviewed, landed controller from its canonical main location.
Confirm its recorded revision and SHA-256 before starting. Stop on any command
error or unexpected output; do not paste through the remaining steps.

**1. Check and record, before stopping anything.**

```bash
node migrations/permissions/clear-stale-session-references.mjs check <input>
node migrations/permissions/clear-stale-session-references.mjs observe <input> <before-observe>
```

Before stopping jobs, require both expected tmux sessions and their correct bot
identities, fresh heartbeats and matching bot PID files. Record every pane in
every window, its PID and process start time. A missing observation is a
failure, not an empty baseline.

**2. Stop the jobs.** Run `launchctl bootout` for each job's `target`.

After bootout, require both explicit launchctl targets absent, their matching
processes absent, and no writer holding either store. The read-only dev-bot
handle is permitted. Verify each backup command succeeded and each backup's
integrity_check output is exactly ok before apply.

**3. Back up both stores and verify the backups.**

```bash
sqlite3 <ledgerPath> ".backup <backup-dir>/fleet-daemon.db"
sqlite3 <mintPath> ".backup <backup-dir>/daemon-mints.sqlite"
sqlite3 <backup-dir>/fleet-daemon.db "pragma integrity_check"
sqlite3 <backup-dir>/daemon-mints.sqlite "pragma integrity_check"
```

Both backup commands must succeed. Each backup must pass integrity_check and
the same expected-record check as the live input, using an otherwise identical
input with only its two database paths changed to the backups.

**4. Apply, then check the result.**

```bash
node migrations/permissions/clear-stale-session-references.mjs apply <input> <image>
node migrations/permissions/clear-stale-session-references.mjs after <input> <image> <before-observe>
```

If apply refuses before writing this attempt's image and before any database
commit, do not invoke restore with an old or nonexistent image. Keep the jobs
stopped and resolve the named precondition. For a caught failure or
interrupted process after an image exists, inspect both stores against that
exact image; do not infer transaction state from whether PARTIAL was printed.

Before restart, proceed only after both stores match the complete intended
after-image and the corrected process checks pass. If recovery is required,
validate the image and both stores, restore only while neither job has
resumed, and recheck both before-images. A partial or failed restore leaves
jobs stopped and names which store committed.

```bash
node migrations/permissions/clear-stale-session-references.mjs restore <input> <image>
```

The stop signal is a nonzero exit or an interrupted apply/pre-start
after-check. While both jobs remain stopped, use only this attempt's validated
image for restore. If no image was produced before any commit, there is nothing
to restore. Once either job resumes, never restore these references; a failed
post-start check goes to app-ops for diagnosis.

**5. Start the jobs again.**

Start the testing daemon and verify its explicit launchctl target, matching
running process and ready connection. Then start bot-manager and verify its
target, process and the expected bot PID files. Repeat the corrected
after-check. If either start or post-start check fails, do not restore: app-ops
owns diagnosing that observed state, preserving the healthy bots.

```bash
launchctl bootstrap gui/$(id -u) <plist for each job, daemon first>
node migrations/permissions/clear-stale-session-references.mjs after <input> <image> <before-observe> --jobs
```

The PID and start-time comparison detects a changed observed process even if a
PID was reused; it does not prove uninterrupted application behavior between
observations. The two-minute duration is an estimate, not a measurement.

## During the stop

- **The bots** keep running. They are tmux processes outside both jobs, and
  nothing restarts them while the bot manager is stopped.
- **The daemon's work stops:** no wakes, no liveness updates, no terminal
  capture or input, and no source settling from the machine's checkouts to the
  server.
- **Timing:** App-lead establishes that Skip has no browser/app connection to
  testing and announces the operation to him. Healthy bot and agent connections
  are not a reason to wait.
