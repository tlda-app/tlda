# QTM285 app spec

Prescriptive. Every behavior below is stated as what the system does; each
carries its authority — Skip's quote with message id — and open points are
marked OPEN rather than invented. Supersedes the sayings documents (their
quotes are folded in here verbatim).

## 0. Standing rules (absolute, in his words)

- **R1. Nothing automated touches the live site.** #9094795: *"Nobody's
  automated anything should ever touch my actual website."* #9094805:
  *"That's why you have a test website."* Automation targets the test site
  only; live `qtm285.github.io` changes by explicit manual action.
- **R2. KaTeX everywhere, no MathJax.** #9094574 / #9094576 / #9094579: *"we
  dont use mathjax"* / *"strip mathjax the fuck out"* / *"use KaTeX"*.
- **R3. The book is not a project.** #9092701: *"Format book is not a thing."*
  No `format: book`, nothing treats a book as a project.
- **R4. No book builds, ever.** #9093989-era + #9095228: *"THERE IS NOT A BOOK
  BUILD"*; *"There should be no book format"* [or] *"builds of any kind
  ever."* Vestigial book-build machinery is deleted, not repaired (#9095226:
  *"Get rid of the vestigial garbage."*).

## 1. Concepts

- **Item.** A chapter, deck, homework, exam, or the index. Each item is its
  own tlda project on its own branch, where it is the live root (#8934374,
  #8934395). Items are normal projects: *"like any other project, they can
  have additional roots"* (#8934529–53).
- **Book.** A manifest of items (*"tlda books have a project manifest of some
  kind"*, #8934353; *"the manifest is like, whatever yaml file specifies the
  book"*, #8934411), quarto `html-book` format (#8934342). A book is a
  manifest plus a linker, not a project and not a build. The cross-chapter
  TOC navigation (§4) is what makes it a book: *"this is what makes the
  book a book"* (#9095752) — *"a common toc that takes you from project to
  project"* (#9095761).
- **Surfaces, four.** Dev (the app he edits in), preview (exact live mirror,
  §5), test site (automation target, R1), live (manual only, R1). Currency
  marks name three of them: *"dev; preview; published"* (#5441096).
- **Classroom frontend.** *"CLASSROOM IS AN ALTERNATE FRONTEND TO TLDA"*
  (#9083833); *"classroom is a *published frontend*"* (#6507771); *"tlda
  classroom' is not tlda... it is a different thing"* (#6595865). It looks
  like the class website/book (#9083853), and marking happens there: *"I GO
  TO THE FUCKING HOMEWORK/SOLUTION PAGE AND I FUCKING MARK"* (#9083857–58);
  marking *"is a classroom feature right not a feature meant to be used on
  the like dev environemnet"* (#6733748).

## 2. Edit

- He opens an item and edits it. Exactly one obvious way to reach a chapter
  (#9058794: *"there should be one fucking way to access a fucking chapter"*;
  agents must find it obvious too).
- Editing the item's live root rebuilds that item. No whole-book anything is
  involved (R4).
- What he sees while editing is the static page plus overlays (§4).

## 3. Render: math and styling

- **Math is KaTeX on every surface** (R2). One macro source:
  `shared/katex-base-macros.mjs` (physics port + course operators),
  generated into the course config by `bin/generate-katex-macros.mjs`. The
  deck extension carries the same set byte for byte.
- **Fidelity gates refuse non-conforming renders.** `publish-item.sh` already
  enforces: the course macro header (`__tldaKatexMacros`) must be present,
  MathJax must be absent, book chrome (title) must be present — else nothing
  stages. Any render path that bypasses these gates is broken by definition
  (proven 10/6: a hand-rendered deck shipped MathJax with 29 broken macros).
- **App shows the static content embedded, always.** #9094483: *"the app
  should look like the static thing except with, like, the drawing overlay
  and the app overlay stuff."* #9095613: *"that's always the case. the
  frontend — dev or classroom — shows the static content embedded in the
  app. that's the rule."* #9095615: *"it should look fucking identical."*
  Both frontends, every page: the static content embedded in the app,
  looking identical to the static page, with only the drawing overlay and
  app chrome on top.
  Acceptance: screenshot diffs, static vs app, clean except overlays. The
  known failures this answers: *"title pages look horrible. In the app
  stuff"* and *"Section pages. They're just totally different"* (#9094475,
  #9094478).

## 4. Book UI: index entry and TOC

- **One foldable entry.** *"the book can appear in the tlda index as a kind
  of container you can unforld"* (#8986247); *"unfold tonsee chapter by
  chapter with the like usual chapter history view etc"* (#8986260); *"a
  foldable fucking book entry on the fucking index page is the fucking bare
  minimum"* (#9059831). Owner-project row suppressed; the container carries
  derivation/health. (Delivered 10/6 to the iMac index; acceptance §8.)
- **Archived items stay listed.** *"when something gets stripped out of the
  manifest the project remains... listed as archived"* (#8934673).
- **TOC currency marks, per member.** *"we have a TOC that should indicate
  like, basically every chapter+[as a little deck icon, corresponding deck]
  ... red: here only; yellow: preview; green: published?"* (#5441267); *"1
  mark traffic color coded"* (#5441433). Purpose: *"i don't care if it's
  missing or old — the point is it's not what i think it is"* (#5441313–22).
  Every chapter head wears its own member's mark; deck icon beside its
  chapter. (Delivered 10/6; acceptance §8.)
- **Feel.** *"it should feel kind of liook aand feel like it used to when
  books were projects despite that not being the case"* (#8986212); *"we
  have all the ui written so we justbhave to plumb it"* (#8986229) — reuse
  existing UI before writing any.
- **Navigation: click-through, never a project list.** Member pages carry
  the book TOC with cross-navigation between chapters (#9065242, confirmed
  accurate #9095738). Normally the TOC takes you into the other chapter's
  project so you can work there (#8986202, confirmed accurate #9095738).
  The wrapper supplies the shared TOC and navigation around the chapter
  projects; the lock-version read-only path stays optional, *"prob not
  normally what you want"* (#8986186).
- GAP: #9059905 is cut off mid-sentence — what clicking the book entry itself
  does is unspecified. GAP: the *"wrapper discussed in chat"* antecedent
  (#8986186) is unlocated.

## 5. Preview: the exact live mirror

- #9094638: *"IT HAS TO BEHAVE EXACTLY LIKE THE FUCKING LIVE SITE WITH
  FUCKING STATIC AND APP VERSIONS."* *"Preview is supposed to be identical
  to the published site... Preview runs that front end, not the dev front
  end"* (#9092421/25). *"a preview matches the fking published version"*
  (#6652949), *"preview is supposed to be live preview"* (#8422420).
- **Two versions, both exact.** The static version serves byte-identical
  published-site bytes; the app version runs the classroom frontend against
  the same content. *"dev and preview are not the same frontend"*
  (#6507783); *"this is why we bother with a preview server"* (#6507779).
- **Where: the iMac.** *"PREVIEW IS ON THE IMAC"* (#9092488). The iMac serves
  the app, preview (static + app), sync endpoints, and builds (executor),
  tailnet-only (#7919876, #8693211/14, #8695405, #8881576). The pic preview
  design (#6733831-era) is SUPERSEDED — do not build to it. `pic` carries
  submission storage and sync/backend only; it serves no public course content
  and never builds (*"pic doesn't build"*).
- **Gated, not public.** *"i never said the preview store was ungated"*
  (#6652939). Preview is how he checks before publishing.
- **Content moves on every build, no manual promotion.** *"it moves them
  every time it fking builds bro"* (#6733401). No promote-to-preview step
  exists.
- **Preview shows the integration.** #9095840: *"preview is like,
  integration."* Preview reflects the current integration choice (§17:
  validated member versions recorded as integration events) — a member
  build reaches preview when it is integrated, not on raw build
  completion. This dissolves the old routing question (#6733548 direct vs
  via testing): neither raw per-build handoff is the design.
- OPEN (mechanism): delivery is currently keyed on the vestigial book build
  (R4 bans it) and the publication halves have no in-tree installer (§6) —
  the rekey design is kickoff work, not specified here.
- GAP: he never specified iMac ports or paths. Implementers choose and
  record; port tables in migration docs are agent-written, not his design.

## 6. Publish: per-item, test automated, live manual

- **Per-item only.** `bin/publish-item.sh <item> <site-checkout>` renders one
  item from its project checkout, gates it (edit-race fingerprint,
  no-solutions for hw/exams, fidelity per §3, published-tree check), and
  stages it into the site's `static/book` tree beside everything already
  there. 17–45s. No whole-book render exists (R4).
- **The checkout is the only switch.** *"The test site to prove, the live
  site to post. There is no other switch."* (script header.) Automation may
  target the test checkout only (R1); the test site is *"to test that the
  app works"* (#8607063) with *"no wiring that would be specific"*
  (#8607068) — a different repo, same everything.
- **Required gap: decks.** The script takes `chapters/ homework/ exams/
  index` — not `decks/`. Decks must publish the same way (self-contained
  KaTeX render, same gates, per-item). Tonight's deck went up by hand; that
  must not recur.
- **Required gap: the publication halves.** The static/app halves that make
  preview servable are installed by `bin/build-qmd-course-publication.mjs`,
  which has no in-tree invoker — last installed Oct 5 by an unrecorded hand.
  Until installing them is part of the pipeline, every fresh build delivers
  a preview with no servable halves (observed 10/6). OPEN: wire it in or
  replace it — kickoff design.
- **Index is a project like any other.** #9095814: *"yes the index page is
  a project and updating it works like anything else?"* Schedule-row links
  ([slides]) flow through the index item's normal edit → publish path — no
  special schedule-link machinery, no whole-book step. The script header
  claiming the landing page needs `build-site.py` is therefore wrong and
  goes. The index is generated, and schedule-link assembly lives in the
  index generator: *"it's meant to be in the index generator"* (#9095824,
  settling *"except maybe it's generated idk"*, #9095819).
- **Cache failures notify and clear.** #9100644: *"so ideally, if we're
  going to get 'cache is fucked' errors"* — #9100650: *"there will be
  notifications to agents and a cli and ui way to clear cache."* A cache
  failure notifies the agents working in the affected project and offers
  cache-clear from both CLI and UI. Routing reuses the existing
  who-triggered-the-build record: #9100663–64: *"we already have a
  'who triggered the build' thing... so those guys."*
- **Submissions carry their own page.** A submission is *"html plus metadata
  where metadata is like, who and when"* (#9092081) plus images — one
  self-contained file. The marking surface reads the submission's own page
  path with a null-means-ask-the-project fallback (written 10/6, pending
  deploy + gradebook verification). Marks key on contentRef + exercise id,
  untouched.

## 7. Merge bot (pointer; full spec in merge-bot.md)

- Integration policy per his book model §17 (#8935330): async, watcher-driven,
  re-link member heads, validate the set builds before recording, no
  read-time merges, display status never drives builds, no new merge process
  (*"tlda project merge is a fucking thing"*, #9077471).
- OPEN: whether §17 is the same thing as the background optimistic
  build/merge discussion (#9077412–23). Do not resolve by assumption.

## 8. Acceptance (all on real surfaces, never fixtures)

1. Deck renders KaTeX with all macros; zero `mathjax` in any shipped byte;
   doc-health beacon reports zero math errors.
2. App canvas vs static screenshot diffs clean except overlays (title,
   section, chapter pages).
3. Preview static version diffs clean against live `/static/`; preview app
   version runs the classroom frontend on the same content.
4. iMac index shows one foldable book entry; unfolds to chapters with
   history; archived listed; TOC marks per member red/yellow/green; zero
   console errors.
5. Per-item publish (chapter, deck, hw, exam, index) lands on the test site
   via automation; live only by manual action.
6. Gradebook click-through shows a student's answer with no build involved;
   existing marks intact.
7. HUD holds position across a deck rebuild.
8. Zero things treat a book as a project (grep + gates, R3/R4).

## 9. NOT-TO-BUILD (global)

- Preview static-only (my refused recommendation, #9094555 → refused
  #9094638). Preview is the exact live mirror, §5.
- Anything keyed on a book build (R4). The book-build→preview-delivery
  trigger is vestigial and goes.
- `pic` as preview box or build box (superseded §5; pic never builds).
- iMac ports/paths from migration docs (agent-written, GAP §5).
- (Book UI navigation lines reinstated as build-to per #9095738; nothing
  remains excluded in §4.)
