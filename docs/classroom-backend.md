# Classroom backend

The independent Classroom process serves identities, courses, received hand-ins,
retained private documents, annotation rooms, recordings and returned feedback.
It does not start fleet, a broker, machine-daemon transport, source editing,
source sync, project discovery or document builds. The writing server continues
using its existing entry and supplies source/build dependencies to its own
Classroom adapter.

Configure these deployment-owned values before selecting the Classroom server
entry in the normal runtime declaration:

| Variable | Meaning |
| --- | --- |
| `TLDA_CLASSROOM_DB` | Absolute filename of the existing Classroom SQLite database. |
| `TLDA_CLASSROOM_FILES_DIR` | Absolute existing document-file root, containing received archives and legacy output/recordings directories. |
| `TLDA_CLASSROOM_ROOMS_DIR` | Absolute existing room root, containing sync snapshots and compressed changelogs. It may equal the document-file root. |
| `TLDA_CLASSROOM_CLIENT_LOG` | Absolute filename for fault and log reports from the Classroom front end and published pages, received at `POST /api/log`. It rotates by size. |
| `PORT` | Explicit listening port, from 1 through 65535. |
| `HOST` | Listening interface; defaults to loopback. |
| `TLDA_CLASSROOM_READER_URLS` | JSON array of existing approved HTTPS reader bases ending in `/`. Defaults to `[]`, disabling cross-origin reader sessions. |

The entry is `server/classroom-server.mjs`, run with the existing Node `tsx`
loader. It reads the normal deployed build stamp and exposes `/api/build-info`
and `/api/health`, identifying the service as `classroom`. Deploy and supervise
it through the environment's declared runtime, from canonical main. Do not
start an additional server from a feature worktree.

For the existing managed macOS preview role, set `serverEntry: classroom` in
its deployment-owned preview `server.yaml`, using the normal configuration
apply. The default (absent, or `unified`) keeps its current writing-server entry.
Only the preview role supports this switch; testing and every other loop stay
unchanged. The preview loop forwards its existing approved reader bases and
uses its existing Classroom database and document/room directories. Its normal
supervisor, guarded deployment verification and rollback remain in use. There
is no second listener or second room writer.

Operator admission uses the existing environment secrets
`TLDA_TOKEN_READ`, `TLDA_TOKEN_RW` or `TLDA_TOKEN_AGENT`; at least one is required.
They do not confer Classroom membership. Existing student, instructor, device
and browser-session credentials resolve through the same database tables and
use the same cookies, headers and origin rules. No credential is created by
selecting this backend.

New hand-ins use the existing Classroom upload/download endpoints and durable
received-ZIP storage. They need no registered project or assignment, and no
server-side build. Current private pages remain under `/docs`; the compact
document-metadata and recording endpoints retain `/api/projects` addresses so
existing readers can use them. This mount contains no project list, source
editing, source history rendering or project lifecycle operations.

Legacy compatibility reads the existing `project.json`, `output`, recorded
build-status journal, sync snapshots, compressed changelogs and recordings in
place. It does not create a source lifecycle, rebuild missing output, or move
or delete old work. An unreadable legacy artifact is a read failure. It is not
reported as an empty successful export. Room identifiers, schema validators,
recording references and byte-range audio responses are shared with the writing
server.

The independent process provides no frontend shell. A frontend must point its
Classroom API, private document and sync transports at the declared backend.
Selecting the backend alone does not complete the separate Classroom frontend
or the final deployment cutover. Verify the actual process entry, served
revision, health, real hand-in and retained returned feedback on that deployment
before reporting it delivered.
