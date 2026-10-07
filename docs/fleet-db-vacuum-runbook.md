# Reclaiming space in `fleet.db` — runbook

**Do not run this outside a maintenance window.** It stops the server. Written
2026-08-18 by `fleet-db-blocking` at the chief's request; the chief owns the
window and the release path. Mechanics rewritten 2026-10-07 for the iMac role;
the Fly commands this replaced are in git history.

All commands below run **on the iMac itself**, as the role user. Paths are the
role layout (`scripts/imac-role/role-start.sh`): data in `~/apps/tlda/data`,
the fleet database at `~/apps/tlda/data/tlda-config/fleet.db`.

## Why anything is needed

`fleet.db` was **10,209,529,856 bytes** when measured on the Fly box. The file
has since moved to the iMac; re-measure below rather than trusting that number.
What has not changed is the reason it will not shrink on its own:
`auto_vacuum` is **`0` (NONE)** — the schema sets nothing
(`server/lib/fleet-store.mjs`), so SQLite's default holds — and every `DELETE`
returns pages to the freelist and none of them to the filesystem. Measured on
the old box:

```
page_size      = 4096
page_count     = 2,492,561
freelist_count = 122,445 pages  =  501 MB already free INSIDE the file
```

So the file will not shrink on its own, and it will not shrink because of the
activity-FTS sweep either. **Pruning stops growth and cuts search latency; only
this procedure moves the number on disk.**

`auto_vacuum` cannot be switched to `INCREMENTAL` afterwards — the mode is fixed
when the database is created, and changing it requires a full `VACUUM` anyway.

## Why not plain `VACUUM`

`VACUUM` rewrites the database in place holding an exclusive lock for the whole
rewrite. On ~10 GB that is minutes during which **every writer blocks**, and this
is the database behind chat, inbox, search and the roster. Writes that arrive in
that window do not queue politely — they strand.

`VACUUM INTO` writes a *new* file while the original stays readable, so the
outage is the swap, not the rewrite.

## Before you start

- **Free space.** `VACUUM INTO` needs room for a second copy. Re-check on the
  box, do not assume:
  ```sh
  df -h ~/apps/tlda/data
  ```
- **Know the current size**, so the result can be compared:
  ```sh
  ls -l ~/apps/tlda/data/tlda-config/fleet.db
  ```
- **One operator.** Nothing else restarting the role, pushing to it, or running
  a deploy against it while this runs.

## Procedure

**1. Stop the role.** The store must have no writers. `role-stop.sh` is the
honest way to guarantee that; anything subtler leaves a loop reconnecting
mid-swap. It stops all five loops (testing, preview, static, executor, voice)
and reports stopped only once every role port is released:

```sh
~/apps/tlda/bin/role-stop.sh
```

**2. Checkpoint the WAL, then vacuum into a new file.** An uncheckpointed WAL
means the copy is missing recent commits. `node` is the role's own binary and
`better-sqlite3` the checkout's — the same engine the server uses, so there is
no version question. The `require` is first: if the module path is wrong the
command dies before touching anything.

```sh
cd ~/apps/tlda/data/tlda-config &&
/opt/homebrew/bin/node -e "
  const D = require(process.env.HOME + '/apps/tlda/checkout/node_modules/better-sqlite3');
  const d = new D('fleet.db');
  d.pragma('wal_checkpoint(TRUNCATE)');
  d.exec('VACUUM INTO \"fleet.db.vacuumed\"');
  d.close();
" && ls -l fleet.db fleet.db.vacuumed
```

**3. Verify the new file before it becomes the real one.** This is the step that
must not be skipped: a truncated or corrupt copy that gets moved into place is
the whole fleet's history gone.

```sh
cd ~/apps/tlda/data/tlda-config &&
/opt/homebrew/bin/node -e "
  const D = require(process.env.HOME + '/apps/tlda/checkout/node_modules/better-sqlite3');
  const a = new D('fleet.db', { readonly: true });
  const b = new D('fleet.db.vacuumed', { readonly: true });
  const q = s => [a.prepare(s).get().c, b.prepare(s).get().c];
  for (const t of ['events', 'recipients', 'agents', 'tasks', 'session_entries']) {
    const [x, y] = q(\`SELECT COUNT(*) c FROM \${t}\`);
    console.log(t, x, y, x === y ? 'OK' : 'MISMATCH');
  }
  console.log('integrity', b.pragma('integrity_check', { simple: true }));
"
```

**Every table must match and `integrity` must be `ok`. If anything does not,
stop, delete `fleet.db.vacuumed`, and restart the role — you have lost
nothing.**

**4. Swap, keeping the original.** Rename rather than delete: if the new file
misbehaves under real load, the way back is another rename.

```sh
cd ~/apps/tlda/data/tlda-config &&
mv fleet.db fleet.db.prevacuum &&
mv fleet.db.vacuumed fleet.db &&
rm -f fleet.db-wal fleet.db-shm &&
ls -l fleet.db fleet.db.prevacuum
```

Deleting `-wal`/`-shm` is required: they belong to the old file and SQLite will
otherwise try to recover a WAL against a database it does not match.

**5. Start, and check the surface rather than the logs.**

```sh
~/apps/tlda/bin/role-start.sh
~/apps/tlda/bin/role-status.sh
```

Then, from an agent seat: `roster()`, `inbox()`, and a `thread()` read that
returns known-recent messages. The store is proven by the app answering, not by
the process being up.

**6. Only once it has served real traffic, reclaim the backup.**

```sh
rm ~/apps/tlda/data/tlda-config/fleet.db.prevacuum
```

Leave it at least a full working session. It is the only rollback.

## What to expect

On the old box this was roughly the 501 MB of freelist, plus whatever the
activity-FTS sweep had freed by the time it ran, plus fragmentation recovered
by the rewrite. Re-measure the freelist on the iMac file before predicting;
the shape is the same, the number is not carried over.

**It does not reclaim 3.82 GB.** The FTS indexes are the search index for data
being kept deliberately; see the decision recorded in
`fleet-store-blocking-2026-08-18.md`.

## If it goes wrong

- **Vacuum fails or disk fills:** `rm fleet.db.vacuumed`, start the role. The
  original was never touched.
- **Server misbehaves after the swap:** stop the role, `mv fleet.db.prevacuum
  fleet.db`, remove `-wal`/`-shm`, start. Any events written since the swap are
  lost, which is why step 5 is checked immediately rather than the next morning.
