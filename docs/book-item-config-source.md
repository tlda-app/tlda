# Where a book item's book-level files come from

Status: **proposal, awaiting a decision.** Nothing here is built. It changes
what each book item renders and versions, and it changes whether a local edit
to a book-level file inside an item checkout reaches that item's build. Both are
sync and authority decisions.

## Terms

- **Book**: a Quarto book project, linked from the course checkout, whose single
  document root is the manifest's first item (`index.qmd`).
- **Item**: one chapter, homework or exam of that book, linked as its own
  project by `tlda book link`. Its checkout is a git worktree of the course
  repository at `<course>/_projects/<item>`, on the branch `tlda/<item>`, and its
  only document root is its own file (for example `chapters/<item>.qmd`).
- **Book-level files**: `_quarto.yml` and everything under `shared/`, `bin/` and
  `_extensions/` (`isBookLevelPath`, `daemon/git-project-sync.mjs`).

## The defect

Each item renders against an out-of-date copy of the course's `_quarto.yml`.

Two symptoms come from that one cause:

1. **Wrong chapter numbers.** Quarto numbers a chapter from the chapter list in
   the `_quarto.yml` it renders with. Items built on different days render with
   different chapter lists. One measured book showed the number 11 on three
   different chapters, and 17 and 21 on two each.
2. **Phantom books.** Book collections are read from each project's own
   accepted config (`readQuartoConfigAtRevision`). Every item therefore read as a
   book of its own, holding the chapter list as it stood when that item last
   synced. One measured course had eight such copies.

Both are currently masked rather than fixed. The book index strips the number
that each item's own render prefixed (`servedMemberTitle`). Book collections
ignore a project whose root is a later manifest item.

## The cause

`tlda book link` (`cli/tlda.mjs`) creates each item worktree with
`git worktree add -b tlda/<item> <worktree> HEAD`, so the item branch starts from
the course as it was on the day of linking. Nothing afterwards moves
`tlda/<item>` onto the course's current `main`. The comment that says items
"receive book-level files from their accepted base by rebase" describes a rebase
that no code performs.

When an item settles, the daemon names a **build tree** for its revision: the
`Tlda-Build-Tree` trailer, the full working tree of the item checkout. The build
assembles from that tree (`server/lib/build-instance.mjs`), and book collections
read `_quarto.yml` from it too. That tree carries the item branch's own
`_quarto.yml`, which is the stale copy. So it is not enough to change the
book-level files recorded in the revision alone; what is rendered comes from
the build tree.

An item binding records no `sourceOwner` (only projections do), so the item
binding itself does not name its book. What does relate them is directory
structure: the item worktree lies inside the course checkout that the book is
bound to. The daemon already computes that relation as the nearest enclosing
binding (`nearestEnclosingProjects`, `shared/project-picker.mjs`), which it
reports as `pickerParent`.

## Proposed change

When the daemon forms an item's build tree, and the binding's nearest enclosing
binding is a book, it takes the book-level paths from that book's accepted
source ref, `refs/tlda/source/<book>`, rather than from the item checkout. A
worktree shares the repository's refs, so the ref is local. The same entries go
into the item's revision.

- The item branch `tlda/<item>` and its working copy are not touched or rebased.
  Only what the item renders and versions changes.
- A binding with no enclosing book, or whose enclosing book has no accepted
  source ref yet, keeps today's behaviour.
- Once every item carries the book's current `_quarto.yml`, items render with the
  live chapter list and number correctly. Their configs then match the book's,
  so book collections coalesce them into the book, and both masks can be removed:
  the number strip in `servedMemberTitle`, and the later-item filter in book
  collections.

## Consequence for local edits

Today an author can edit a book-level file inside an item checkout, for example
`shared/shared-code.qmd`, and the edit reaches that item's build through the
build tree. The test "a book-owned-only edit submits a revision naming the moved
build tree" (`daemon/git-project-sync.test.mjs`) asserts this.

Under the proposal, such an edit no longer reaches the item's build. Book-level
files would come from the book, so an edit to them takes effect only after the
book itself settles it. The test above would be replaced by one asserting the
new rule.

## Timing

An item picks up a newer book config at its next settle, not at the moment the
book changes. Rebuilding every item whenever the book's `_quarto.yml` changes
would be a new trigger and is not part of this proposal.

## Verification, once built

It needs a daemon deploy (the change is in `daemon/git-project-sync.mjs` and its
caller in `daemon/git-sync-manager.mjs`). Then, on a disposable item linked with
`tlda book link` from a copy of a real course:

1. The item's served `toc.json` head row carries the chapter number of its
   position in the book's current manifest.
2. `/api/projects/book-collections` lists the book once, with no item as a
   separate collection, with the later-item filter removed.
3. A local edit to `shared/` in the item checkout does not change the item's
   build tree, while the same edit settled through the book does.
