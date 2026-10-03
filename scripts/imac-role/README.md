# Guarded Mac role deployment

The role uses one canonical `~/apps/tlda/checkout` on `main` and persistent
data outside that checkout. Code updates arrive at `~/apps/tlda/deploy.git`.
Its pre-receive hook prepares and builds the candidate, restarts the role from
the canonical path, and verifies serving before Git advances the deployment ref.

## Inputs and installation

The receiver's explicit loopback support must be committed on main. Tracked or
untracked code changes refuse deployment; patches are never silently reapplied.
During initial configuration migration, the four original untracked YAML files
are allowed only when they match the deployment-owned copies byte for byte.
Private server/daemon configuration lives in four files under
`~/apps/tlda/config/deployments/{imac-testing,imac-preview}/`, with `server.yaml`
and `daemon.yaml` in each directory. The role start script copies those files
to its persistent data config directories at boot. Preview delivery reads the
private preview directory. Secrets remain in `config/imac.env`.

Write `~/apps/tlda/config/deploy.json` with the actual tailnet HTTPS origins
and verification window. These domains are placeholders:

```json
{
  "testingOrigin": "https://testing.example.com",
  "previewOrigin": "https://preview.example.com:8443",
  "verifySeconds": 240
}
```

Origins have no trailing slash, credentials, query, or path. This mechanism
preserves existing origins, tokens, publication selection, and concurrency.

Land the mechanism and receiver support on main first. From the canonical main
source tree on the role machine, run:

```sh
/opt/homebrew/bin/node scripts/imac-role/role-deploy.mjs install
```

Installation requires clean, correctly stamped main, allowing only the four
known untracked private config files during migration. It copies and byte-checks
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
refs, missing inputs, dirty code, and unhealthy current services refuse before
cutover. Logs are immediately written under `deploy.git/deploy-logs/`, named by
timestamp and full SHA. Progress is printed throughout preparation.

The candidate owns its pushed Git objects before quarantine can disappear.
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
tailnet endpoints, the executor's loaded revision, new listener PIDs, and served
client assets against built bytes. HTTP checks are deployment evidence; exercise
the normal browser after the first real push before claiming user-visible completion.

A cutover failure restores and verifies the prior checkout while Git keeps its
old ref. An aborted ref transaction after successful verification also restores
the prior role. Post-receive records acceptance and removes the temporary prior
checkout. No app runs from a candidate or prior-checkout path.

## Cancel and recover

On the role machine:

```sh
/opt/homebrew/bin/node ~/apps/tlda/bin/role-deploy.mjs cancel
```

Cancellation verifies the coordinator's PID and start identity, signals it,
and waits for the terminal result. The coordinator kills its entire active
child process group and rolls back if cutover began. Loss of receiving Git/SSH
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
