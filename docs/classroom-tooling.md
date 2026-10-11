# Classroom tooling

What the tools around a course actually are, where each one sits, and what it
does. [Classroom](classroom.md) describes what classroom *is* as a feature; this
describes the machinery a course is operated with.

Every statement here was measured rather than read off a comment. Where a claim
rests on one observation, it says so.

## The shape

A course is a Quarto book plus a schedule. Each book item — a chapter, a
homework, an exam, a deck, the index — is **its own tlda project with its own
worktree and branch**. That is deliberate: it keeps a single edit from
triggering a whole-book rebuild, and it keeps each item's history separate.

The consequence to hold on to: **an item is edited in its own worktree, not in
the course repo's root checkout.** Editing the root copy produces a file the
project never sees, no build fires, and an author working in the app keeps
reading the old page. Resolve an item's worktree from its project binding rather
than assuming a path.

## Publishing one item

```sh
bin/publish-item.sh <item> <site-checkout>
```

`<item>` is `chapters/<stem>`, `homework/<stem>`, `exams/<stem>`,
`decks/<stem>`, or `index`. `<site-checkout>` is a checkout of the site
repository — **the only switch there is.** The test site to prove, the live site
to post; nothing else selects a destination.

What it does, in order: renders the item from its own project worktree, gates
the result, swaps it into the site's static tree beside everything already
published, and commits and pushes only if something changed. A failed render
stops before the site is touched, and a second run is a no-op.

Three gates have to pass before anything is staged:

- **Solutions.** A homework or exam page carrying solution markers is refused.
- **Render fidelity.** The page must carry the course's KaTeX macro header and
  must not reference MathJax. This exists because a standalone render passes
  every other check and has shipped MathJax with broken macros.
- **Published tree.** The site's own tree check must come back clean.

Measured end to end on two chapters: **75s and 83s** for render, gates and
commit, and the page served about **50 seconds** after the push once the Pages
build completes. Verified on the published URL, not on the local file, with a
negative control — a chapter name that does not exist returns 404.

### Never pass `--to`

The course declares **one** format, with KaTeX configured inside it.
`quarto render --to html` silently drops that format's math method, its Lua
filters and its live runtime; Quarto then emits MathJax and typesets with it, so
the course's macros vanish. A deck renders through the slides profile instead,
because a bare render never resolves the deck extension.

### Assets are content-hashed per render

Quarto hashes asset filenames on each render, so **a page is only valid beside
the assets it was rendered against.** Shared asset trees are merged into the
site rather than replaced, because pages already published still reference their
own hashed names. Read an asset scope out of the page; never guess it.

## Authentication for the push

`publish-item.sh` ends in an ordinary `git push`. Nothing in a site checkout
carries a credential by default, so without one the script commits and then
stops, telling a human to push by hand — which turns every publish into a manual
act.

The credential is an **owner-matched GitHub App**, not a personal login and not a
deploy key. It reaches the site repositories with `contents: write`. An App
installation token expires in an hour, so there is nothing durable to store; the
supported shape is a **git credential helper** that mints one per call and keeps
nothing — no cache, no token in a remote URL, no token in a command argument.

### The helper, concretely

It lives beside the publish script in the course repo's `bin/`, because that is
where someone reading how publishing works will look for it. Git invokes it with
`get` and `key=value` lines on stdin and reads back two lines:

```
username=x-access-token
password=<a freshly minted installation token>
```

It is named by one checkout's config, and the path is resolved at run time
rather than hard-coded, because the course tree is reached at a different
absolute path depending on which machine git is running on:

```sh
git -C <site-checkout> config credential.helper \
  '!sh -c '\''for p in "$HOME/work/<course>/bin/<helper>" "$HOME/mini/work/<course>/bin/<helper>"; \
    do [ -f "$p" ] && exec /usr/bin/python3 "$p" "$1"; done; exit 0'\'' --'
```

It is invoked through the interpreter rather than by an executable bit, which
pins the interpreter instead of relying on a `#!` line resolving the same way
everywhere. It searches the same two roots for the App's private key.

Two properties worth preserving:

- **Scope it per checkout.** The helper is named in one checkout's config, so a
  checkout without it is unaffected. That is what keeps a test site publishable
  while a live site stays deliberately unauthenticated.
- **A repository's legacy `permissions` block is not a capability statement.**
  For an installation token it reports `push: false`, and reports `pull: false`
  on a request that successfully read the repository. The governing value is the
  installation token's own `contents` permission.

## The release decision — what students can see

The schedule's **links** are the publication set. The spec builder walks the
markdown links in the schedule and derives the documents, decks and assets to
publish from them: a linked chapter is a member, an unlinked one is not. That is
the whole mechanism, and it is the one an author can operate directly.

A **date rule** sits on top of it, in two places — once where the schedule
region is generated, and again where the landing page re-parses that region. It
strips the markdown link from any session dated later than today. It only ever
removes a link, never adds one, so:

- an item can be withheld by not linking it;
- an item **cannot** be released early, because the link is stripped; and
- membership switches on by itself when the meeting date arrives, ready or not.

Measured: the same schedule region regenerates at materially different sizes
depending on the date it is generated on, growing links as the term advances.

**Releasing early and holding something back after its date both need an explicit
signal, and the date rule cannot express either.** A per-document front-matter
key is the shape already in use for withholding solutions, and unknown
top-level keys pass through Quarto to pandoc without complaint.

### Unlinked is not unpublished

A full book build renders every declared chapter and the site copies that build
wholesale, so **a page that nothing links to still answers on its URL.** Keeping
a future chapter out of the schedule does not keep it from being reachable;
removing it from the assembled site is a separate step.

## Generated files inside versioned source

The schedule region of the index page is generated from a data file and then
committed. Because the generated file is both generated and versioned, any build
rewrites it and leaves the repository dirty — which becomes a commit nobody
chose, attributed to whoever's machine identity is configured.

Measured across one course's item worktrees: the schedule data file was absent
from roughly half of them, existed in two different versions among the rest, and
**no worktree's committed index page could be regenerated from the data file
beside it** — including the root checkout. The differences were not formatting;
they disagreed about where an exam fell and which homework was out.

The durable lesson is the general one: **a generated artifact inside
synchronized, versioned source has no single state.** Either the source of truth
is the file an author edits and nothing regenerates it, or the generated file is
not versioned. Holding both makes "which copy is right" unanswerable, and every
check then passes against the wrong copy.

## Two publish paths, and which one is in use

- **The per-item script above** is the path in use, and it is the one that has
  been measured working.
- **`tlda project publish`** is a separate mechanism that inventories a
  published tree's halves. It currently refuses, because nothing in the build
  pipeline writes those halves; the producer exists with no caller. A project can
  therefore build green and still have nothing servable. Treat its refusal as a
  property of that path, not as evidence about the per-item script, which does
  not go through it.

A guard in the landing-page builder compares the destination repository against
a publication target declared in a release manifest, and refuses a mismatch.
That manifest is generated by the application, so an application artifact
decides where a course may publish. The per-item script does not consult it.

## What is a book member, and what carries it

Three different lists describe a course, they answer three different questions,
and a mismatch between them is usually not a defect.

**Membership comes from `generate-index.py --book-spec`**, which derives it from
the links in `index.qmd`. Not from `_quarto.yml`, which declares render order and
does not decide membership, and not from the published manifest. A link target
ending `-solutions.html` resolves back to `<base>.solutions.qmd` when that file
exists, so **a solutions page is a member because something links to it**.

**`tlda-manifest.json` lists sources, not pages-as-members.** A solutions render
is a page of its master, so a published solutions page appears in a site while
its `.solutions.qmd` source does not appear in the manifest. **The manifest is
therefore not a membership list, and comparing its count to the spec's produces a
mismatch that means nothing.** The two lists can also sit one apart by
coincidence, which makes the comparison look meaningful when it is not. Compare
sets, never counts, and only between lists that answer the same question.

**Membership and carriage are separate gates.** `integrationItems` in
`server/lib/preview-integration.mjs` skips every `.solutions.qmd` — solutions
have no member project, so nothing builds them as members — which means **the
preview assembler cannot carry a solutions page even after it is a member.** A
book index that links solutions pages the assembler did not carry will publish
with those links dead. Making a solutions file a member is necessary and not
sufficient.

## A published tree's base path belongs to its destination

**The base path is a property of where a tree is published, not of the app that
was built.** The same build is correct served from a domain root and wrong served
from a project subpath, where every root-absolute `/assets/…` request escapes the
subpath and resolves to nothing. So the base path belongs in the destination
configuration beside that destination's origins, not in a build command — a build
adjusted to fit one destination is no longer the tree the preview holds, so
promoting it stops being a promotion.

**This is why a project page can serve the book correctly and the app not at
all.** Quarto emits relative asset paths, which survive any prefix; the
application build emits absolute ones, which do not. A page that returns 200 and
references assets that 404 is a blank canvas, so **checking that an entry point
answers proves nothing about the page — follow what it references.**

## A course site repository's machinery is five files

A site repository holds published content and the machinery that gates it:

```
.github/                     the Pages deploy workflow
check-published-tree.py      the worked-solutions gate that workflow runs first
publish_guard.py             which that gate imports
publish-allow-solutions.txt  which that gate reads
.nojekyll
```

**The two that matter most do not look like machinery.** A tree replacement that
deletes what the new tree does not contain, excluding only the obvious three,
removes the gate's own dependencies — and the gate then fails on every subsequent
push, while the repository still appears configured. The gate is what stops
worked solutions reaching students, so **run it locally before committing a
replacement**: an exclusion list is a claim, and running the gate is the only
thing that tests it.

## Failure messages here are worth reading literally

The gates and guards in this tooling report the state they hold at the moment
they fail, including the file they actually read. Several of them were, at one
time, naming a configuration file that had been renamed — a message citing a
path that does not exist sends the reader somewhere there is nothing to find. If
a message here names a file, that is the file that was opened.
