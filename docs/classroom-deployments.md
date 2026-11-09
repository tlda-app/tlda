# Testing, Preview, Pic and the daemon

This page says what each of the four systems a Classroom course depends on is
and what it does. Host names below are placeholders; each deployment's own
configuration holds its real addresses.

## The design

The author writes on testing. Testing builds the course. Preview is the
Classroom preview: it serves what testing built and never builds anything
itself. Pic is the Classroom back end for the course site on GitHub Pages.
Classroom itself is two programs, neither of them the writing app:

- a front end, served as static files beside the course pages. Each posted deck
  and chapter has an App link that opens the same page in this front end, where
  a student can mark it up, read returned homework and watch recorded lectures,
  and the instructor can present from it on an iPad with the pen. The App link
  is hidden from anyone who cannot use the app.
- a back end on Pic that holds identities, synchronized markup, submissions,
  marks and returned work. It does not build, edit, serve course pages or run
  agents. A student submits a file, Pic saves the file, and its metadata says
  what it is. A hand-in is refused unless the student's plugin built it.

## What runs

**Testing** is the writing server, `server/unified-server.mjs`, at
`https://testing.example-tailnet.ts.net`. It serves the writing app, the fleet,
chat, source editing and builds. The build executor runs beside it.

**The daemon** is the machine daemon on the author's file machine, supervised by
launchd and run from the managed testing deployment copy, not from a source
checkout. It synchronizes project checkouts with testing and starts and wakes
agents. It holds no Classroom data. A push to the testing deployment updates
testing and the daemon together.

**Preview** is two processes:

- the Classroom server, `server/classroom-server.mjs` (`serverEntry: classroom`
  in the preview role's `server.yaml`), from its own deployment checkout and
  with its own Classroom database, behind a public HTTPS port.
- a static file server that serves the course site from testing's static-site
  directory. Testing's preview watcher (`bin/preview-integration-watch.mjs`)
  assembles that site from the builds testing accepted. Its `app.html` is the
  Classroom front end (`frontend: classroom`), pointed at the preview Classroom
  server.

**Pic** is a Fly app (`fly.pic.toml`, `TLDA_SERVER_ENTRY=classroom`) reached at
`https://pic.example-tailnet.ts.net` through Tailscale Funnel. It runs only the
Classroom server, with its own Classroom database. It serves no pages and no
front end.

**The course site** on GitHub Pages serves the posted pages. Its `app.html`
points at Pic. A separate test Pages site is the place to check Classroom
before posting to the course site.

## Checking which revision each serves

`/api/build-info` on testing, the preview Classroom server and Pic reports the
running commit; the Classroom servers report `"service":"classroom"`. The
`app.html` of a static site carries its configuration in
`window.__TLDA_CONFIG__`, whose `frontend` field says whether it is the
Classroom front end. A posted `app.html` with no `frontend` field is the
writing app, and it cannot work against a Classroom server.
