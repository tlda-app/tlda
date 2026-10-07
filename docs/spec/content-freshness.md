# Content freshness on the class site

**Status:** spec. Shaped by `app-consultant-4` from Skip's messages 2026-10-07,
ids 9111342–9111437. **Half of it is deliberately not being built — see
§Not building yet.**

## The problem, in his words

He is not asking for dates because dates are nice. He is asking because the
announcement email is all-or-nothing and the content is not. Id:9111386,
transcribed as dictated:

> I feel like I often get into this situation where I wanna send my students an
> email. And be like, hey. I updated this stuff Right? But I haven't updated this
> stuff yet. Right? I wanna tell them it's coming, but I don't wanna send them a
> million fuck announcements.

> […] the other thing is this this issue where I don't send the email that says I
> updated the one thing because I'm not ready to update the next thing. And that,
> I think, is probably resolved well by some kind of freshness indicator.

So the measure of this feature is **whether he stops needing to write that
email**, not whether a date appears. A date nobody can act on has not solved it.

**Where it goes**, id:9111437: *"both. index and like, chapter title"* — the
syllabus index and the chapter's own title.

## The date must be the source's, not the build's

**This is the one requirement that is easy to get backwards and fatal if you
do.** A build date moves whenever anything triggers a rebuild, so a chapter
nobody touched would advertise itself as freshly updated. That destroys exactly
the signal the feature exists to carry, and it is worse than printing no date,
because a student who learns the dates lie stops reading them.

The right value is already tracked and required, not something to invent:

- `server/lib/build-artifacts.mjs:104` — `retainArtifact` **requires** the
  `sourceRevision` that produced the artifact and refuses without it (`:106`).
- `:132` — the selection file records `{ buildId, sourceRevision, selectedAt }`.
  **`selectedAt` is the wrong field for this.** It is when the artifact was
  selected, which is a build-time fact.

So: resolve `sourceRevision` → that commit's author date, and show that.

**A second-order trap:** the source revision of a *chapter* changes when any file
in its dependency closure changes, which includes shared library code. A
stylesheet tweak that touches every chapter would redate the whole book on one
night. Check whether the revision is per-root or per-project before trusting it;
if it is per-project, the per-chapter date needs the last commit touching that
chapter's own closure, not the project's HEAD. **Measure this, do not assume
it** — and if it turns out the available revision cannot distinguish them, say so
rather than shipping a date that moves for the wrong reason.

## Surfaces

Both are in the same merge, so read it before touching either:
`server/lib/course-app-build.mjs:185-209` augments the app index's
`section#schedule` from the static `div.row#schedule`, **matched row-by-row on
the meeting date** (`scheduleDateKey`, `:157`).

1. **Index.** Each content link gets its date. Skip said *"in tooltips or
   whatever"* (id:9111350) — a `title` attribute, so the schedule table does not
   grow a column. The table is dense and already carries two dates per row
   (meeting time, due time); a third visible date per link would be noise.
   **Do not confuse the meeting date with the content date.** Every date on that
   page today is a meeting or due date. `scheduleDateKey` reads the meeting date
   as a join key — leave it alone.
2. **Chapter title.** The date near the chapter's own title on the rendered page.

The static index source is **not in this repo** — `rg 'Tentative Schedule'` finds
only a test fixture (`server/lib/course-app-build.test.mjs`). Find where it is
actually generated before editing anything; it is likely the published-site repo
rather than `qtm285-materials`. Report what you find.

## Not building yet

**The "being revised / coming" state is NOT in scope for this task.** It is the
one state a date cannot express, and it is real — his email says *"I'm in the
process of revising the book so that hopefully by the end of the night, chapters
one through x…"*, which is a promise about the future. But it requires him to
declare it per item, I raised that it has a cost and a failure mode (a label he
forgets to clear is a lie on the page, and worse than nothing), and **he has not
said he wants that half.** Do not build it. Do not add a field for it "so it's
ready".

**Chapter ordering is out of scope and he closed it himself** (id:9111386): *"So
the index page shows the chapters out of order. It is what it is. There's no real
problem with that. They can just go to the book and read it. Front to back, and
that's better."* Do not fix the deck-to-chapter or date-to-chapter mapping.

`src/appShellFreshness.ts` is about **app shell / asset** staleness. Different
subject, not a precedent, do not extend it.

## Acceptance

Each must be able to fail for what it claims:

1. A chapter whose source changed today shows today's date; one untouched for
   weeks shows its own older date. **Two items with different dates on one page
   is the check** — a single date proves nothing, since the bug is "everything
   shows the same date."
2. Rebuilding an untouched chapter does **not** change its displayed date.
   Positive control: rebuild, confirm the date held, then change the source and
   confirm it moved.
3. The index's existing schedule merge still works — rows still match on meeting
   date, nothing lost from `section#schedule`. `course-app-build` has tests;
   they pass.
4. The chapter page shows the date near its title, and it is the same date the
   index shows for that chapter.
5. Verified on the **test site**, through the real publish path, on real course
   content. Not a fixture, not hand-assembled HTML (`AGENTS.md` §Verify the
   relevant surface).

## Fence

**Do not publish to the live `qtm285.github.io` root and do not change any
deployment configuration to target it.** Build and verify against the test site.
Publishing to live is Skip's call, not this task's.
