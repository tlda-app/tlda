/**
 * Marking a student's work on the solution chapter.
 *
 * The chapter is the surface. It renders exactly as it always does — this file
 * adds nothing to it for a reader, moves nothing, clones nothing, and hides
 * nothing. For an instructor, each solution callout gains a button that opens
 * a list of the class for that exercise: who handed in an answer and who did
 * not. Picking one student puts their answer beside that solution callout,
 * tops aligned, and picking them again takes it away and leaves the callout
 * exactly as it was found.
 *
 * ONE STUDENT VISIBLE AT A TIME. That is not a default, it is the requirement:
 * he shows a student their own work in class, on the projector, and nobody
 * else's answer may be on screen with it. There is deliberately no next or
 * previous — Skip rejected the pager by name — only the list and the pick.
 *
 * The pair's wrapper is the coordinate frame the instructor's handwriting
 * anchors in, which is why the wrapper exists at all rather than the answer
 * being dropped next to the callout: marks belong to a student and to a place
 * on that student's answer, and both have to survive the page reflowing around
 * them.
 *
 * The solution keeps the full text column and the answer goes in the margin
 * beside it, so the chapter reads at exactly the width it always did while an
 * answer is up.
 *
 * THE ANSWER IS NOT PUT IN THIS DOCUMENT. It used to be, positioned at
 * `left: 100%`, and that is laid out correctly and clipped unreadable: the
 * chapter is rendered in an iframe and the margin is outside it — measured on
 * his chapter, the answer's right edge at x=1280 against a 624px iframe.
 * Widening the iframe reflows the chapter's own text (620 -> 1100), which is
 * the one thing this layout exists to prevent. So the wrapper is built here and
 * the answer's markup is handed to the parent document, which hosts it beside
 * the iframe where nothing can clip it. See `answerDocument.ts` for why it goes
 * as a document rather than as an element.
 */
import katex from 'katex'
import { getActiveMacros } from '../katexMacros'

const PAIR_CLASS = 'tlda-marking-pair'
/** The answer callout's class, shared with the pane that renders it as two documents. */
export const ANSWER_CLASS = 'tlda-marking-answer'

/**
 * Divide the handed-over answer at its name header.
 *
 * Returns `[header, body]`: the header div's own markup wrapped in the callout
 * class its rules match on, and the answer with it removed. A handover with no
 * header comes back as `[markup, null]` and the caller renders it whole where
 * the controls live — controls first, body swallowing — rather than failing
 * to show the work.
 */
export function splitAnswerMarkup(markup: string): [string | null, string | null] {
  const parsed = new DOMParser().parseFromString(markup, 'text/html')
  const root = parsed.body.firstElementChild
  const header = root ? [...root.children].find(child => child.classList.contains(ANSWER_HEADER_CLASS)) ?? null : null
  if (!root || !header) return [markup, null]
  const headerMarkup = header.outerHTML
  header.remove()
  return [`<div class="${ANSWER_CLASS}">${headerMarkup}</div>`, root.outerHTML]
}
const PICK_CLASS = 'tlda-marking-pick'
const STYLE_ID = 'tlda-marking-style'

/** Where the Return button portals, in the answer's own document. */
export const ANSWER_HEADER_CLASS = `${ANSWER_CLASS}-header`

/**
 * The marking chrome's styling, for the answer's own document.
 *
 * The header, the Return button and the photograph fitting travel with the
 * answer because the answer does: they are ours, not the chapter's, so
 * `answerStyleSources` cannot carry them — it deliberately leaves this
 * stylesheet behind. Kept here beside the markup that uses it rather than in
 * `answerDocument.ts`, which knows how to build a document and nothing about
 * what marking puts in one.
 */
export const ANSWER_DOCUMENT_CSS = `
  .${ANSWER_CLASS} { margin-block-start: 0; }
  /*
   * FULL CONTRAST, and the border alone does the separating.
   *
   * This header carried opacity 0.85 from the version that lived in the
   * chapter, which dims the whole subtree — the student's name and the Return
   * button with it. Beside the chapter's own bright "Solution" header that
   * reads as a step down, and Return is the control he presses: it spent today
   * reporting success while sending nothing, so it is the last thing that
   * should be hard to see. A button he has to hunt for is in the header
   * positionally and not in the sense he asked for.
   */
  .${ANSWER_CLASS} > .${ANSWER_HEADER_CLASS} {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    font-weight: 600;
    padding: 0.35rem 0.6rem;
    border-bottom: 1px solid currentColor;
  }
  /*
   * A student's photograph is whatever their phone produced — 4032px wide is
   * ordinary. Fit it to the callout by width, keep its aspect ratio, and leave
   * a little room at the edges.
   */
  .${ANSWER_CLASS} img {
    max-width: calc(100% - 1rem);
    height: auto;
    margin-inline: 0.5rem;
  }
`

/**
 * One student's answer to one exercise, as the list offers them.
 *
 * The element is fetched when that student is shown, not when the list is
 * built. A class is forty-odd people and each answer lives in its own rendered
 * document; loading all of them to display one would put forty fetches behind
 * a single click on a machine that is already the bottleneck.
 */
export interface MarkableAnswer {
  studentId: string
  displayName: string
  contentRef: string
  /** Resolves the answer element, in the chapter's document. Null if it has none. */
  load: () => Promise<HTMLElement | null>
}

/** One row of the class roll, used to say who did NOT answer an exercise. */
export interface MarkingRosterEntry {
  studentId: string
  displayName: string
}

export interface SolutionMarkingOptions {
  /**
   * The answers to offer for one exercise. Returning an empty list is not a
   * failure: it is an exercise nobody has answered, and the list shows that
   * nobody is picked with nothing to show.
   */
  answersFor: (exerciseId: string) => Promise<MarkableAnswer[]>
  /**
   * The class roll, in any order. The list matches it against the answers so
   * he can see who did not hand in this exercise, not only who did. Omitted
   * where there is no roll to show — a student sees only their own work — and
   * then the list holds just the answers.
   */
  rosterFor?: () => Promise<MarkingRosterEntry[]>
  /**
   * Called whenever the shown student changes, including back to nobody.
   *
   * `markup` is the answer, ready to be a document of its own — the parent
   * renders it, because this document's iframe would clip it. It is null
   * exactly when there is nobody to show.
   */
  onShow?: (exerciseId: string, answer: MarkableAnswer | null, pair: HTMLElement | null, markup: string | null, picked: boolean) => void
  /** A deliberate student choice, so the owner can clear its other frames. */
  onSelectStudent?: (studentId: string) => void
  /**
   * What the label says with nobody picked when there IS an answer to show.
   *
   * Defaults to `no answer`, which is what it has always said and what is true
   * for him: he picks from a list of students and the default is nobody
   * selected. A student's list is one entry, their own returned work, so the
   * same words tell them their marked homework does not exist.
   * `docs/classroom.md` says handback returns the marked exercise to the
   * student in the book — a mark they are told is not there has not been
   * returned in any sense that means.
   *
   * Only reached when the list is non-empty, so it can never claim something is
   * there when nothing is.
   */
  collapsedLabel?: string
  /**
   * Open on this student's answer rather than with nobody picked.
   *
   * The gradebook link is a particular student's cell, so arriving at "no
   * student's answer" and making him pick the one he clicked loses the only
   * thing that link said. An id nobody answered with is not an error — nobody
   * is picked, which is where it would have been anyway.
   *
   * Nobody picked remains the default everywhere else: he opens the chapter to
   * read it far more often than to mark one person, and `3a5141394` records that
   * as his 4:18 spec.
   */
  openAt?: string | null
}

/** Keep every participating callout on the student the reader just chose. */
export function clearOtherStudentAnswers(doc: Document, studentId: string): void {
  for (const chrome of doc.querySelectorAll(`.${PICK_CLASS}`)) {
    const selection = doc.createEvent('CustomEvent')
    selection.initCustomEvent('tlda-marking-student', false, false, studentId)
    chrome.dispatchEvent(selection)
  }
}

function installStyle(doc: Document) {
  if (doc.getElementById(STYLE_ID)) return
  const style = doc.createElement('style')
  style.id = STYLE_ID
  // The chapter's own side of the marking chrome, and nothing else. Everything
  // the ANSWER needs is in `ANSWER_DOCUMENT_CSS`, because the answer is not in
  // this document.
  //
  // `position: relative` on the wrapper is not layout here — it is the
  // coordinate origin the instructor's strokes are stored against. Nothing in
  // this stylesheet moves the chapter, which is the whole point: he is reading
  // the page at the width it has always had while he marks it.
  style.textContent = `
    .${PAIR_CLASS} { position: relative; }
    /*
     * The signal, on the collapsed header. Visible without opening anything,
     * which is the whole requirement: it says there is something here and
     * leaves the decision to look where it belongs.
     */
    .${PICK_CLASS}-returned {
      color: #2f7d5a;
      font-size: 0.7em;
      line-height: 1;
    }
    .${PICK_CLASS} {
      display: inline-flex;
      gap: 0.25rem;
      align-items: center;
      margin-inline-start: 0.5rem;
      font-size: 0.85em;
      user-select: none;
      position: relative;
    }
    .${PICK_CLASS}-button {
      cursor: pointer;
      border: 1px solid currentColor;
      background: transparent;
      color: inherit;
      border-radius: 0.25rem;
      line-height: 1;
      padding: 0.1rem 0.35rem;
    }
    .${PICK_CLASS} .${PICK_CLASS}-label { opacity: 0.8; }
    /*
     * The per-exercise roll. Absolute against the chrome so it hangs below the
     * header without moving the chapter; scrolls because a class is forty-odd
     * rows and the iframe it lives in is not that tall.
     */
    .${PICK_CLASS}-list {
      position: absolute;
      top: 100%;
      left: 0;
      z-index: 50;
      min-width: 12rem;
      max-width: 18rem;
      max-height: 16rem;
      overflow-y: auto;
      margin: 0.25rem 0 0;
      padding: 0.25rem;
      background: var(--bs-body-bg, #fff);
      color: var(--bs-body-color, inherit);
      border: 1px solid currentColor;
      border-radius: 0.25rem;
      box-shadow: 0 0.25rem 0.75rem rgba(0, 0, 0, 0.25);
      text-align: left;
    }
    .${PICK_CLASS}-list button {
      display: block;
      width: 100%;
      text-align: left;
      font: inherit;
      cursor: pointer;
      border: none;
      background: transparent;
      color: inherit;
      border-radius: 0.2rem;
      padding: 0.2rem 0.4rem;
    }
    .${PICK_CLASS}-list button:hover:not([disabled]) { background: rgba(127, 127, 127, 0.2); }
    .${PICK_CLASS}-list button[disabled] { opacity: 0.55; cursor: default; }
    .${PICK_CLASS}-list button[aria-selected="true"] { font-weight: 700; }
    .${PICK_CLASS}-none { opacity: 0.7; font-style: italic; }
  `
  doc.head.append(style)
}

/**
 * The exercise a solution belongs to: the nearest `exr-` element above it.
 *
 * The chapter puts the solution after its exercise rather than inside it, so
 * position in the document is the only thing that relates them.
 */
export function exerciseIdForSolution(solution: HTMLElement, doc: Document): string | null {
  const NodeCtor = doc.defaultView?.Node
  if (!NodeCtor) return null
  let found: string | null = null
  for (const exercise of doc.querySelectorAll<HTMLElement>('[id^="exr-"]')) {
    if (exercise.compareDocumentPosition(solution) & NodeCtor.DOCUMENT_POSITION_FOLLOWING) found = exercise.id
  }
  return found
}

/**
 * Where the chrome goes on a callout.
 *
 * A filtered solution callout has a header to sit in. An unfiltered one is a
 * bare div with no header at all, and rather than inventing chrome the chapter
 * does not have, the button goes at the top of the callout itself.
 */
function chromeHost(solution: HTMLElement): HTMLElement {
  return solution.querySelector<HTMLElement>('.callout-header') ?? solution
}

/**
 * Whether this exercise carries returned work of the reader's own.
 *
 * WHAT THIS DOES AND DOES NOT SAY. It says *your work on this exercise has been
 * returned to you*. It does NOT say *someone wrote on it*, and the difference is
 * reachable rather than theoretical: `returnFeedback` sets the status on the
 * SUBMISSION (`classroom-store.mjs:513`, `setStatus(assignmentId, studentId,
 * 'returned')`), so returning a single marked exercise makes every exercise in
 * that submission returned. Return is on a marking sticky, so he can only
 * return what he marked -- but that one return carries the others with it.
 *
 * Saying *feedback* here would be the `"no answer"` defect in the other
 * direction: a signal shipped under a description it does not meet.
 *
 * The truthful version costs nothing extra because `answers` is already
 * fetched. The version that could say *feedback* needs per-exercise ink, which
 * exists nowhere: `feedback_marks` carries no exercise id at all. Reading it live would mean thirteen returned
 * sync rooms on arrival, which is the cost this whole night removed.
 */
export function hasReturnedWork(answers: MarkableAnswer[] | null): boolean {
  return !!answers && answers.length > 0
}

/**
 * Take the collapse toggle for a solution header away from Bootstrap.
 *
 * The chrome sits inside the header Bootstrap toggles the collapse from, so a
 * chrome click must not reach that toggle — and `stopPropagation` on the
 * buttons cannot keep it from doing so. Measured live: with the buttons
 * stopping propagation (zero clicks arriving at the header or at document
 * bubble), every chrome press still ran a full Bootstrap `collapsing`
 * transition, and timestamping put Bootstrap's data-api handler BEFORE
 * document capture — above anything a target-phase stop can touch. The open
 * direction masked it (both sides open); the close direction exposed it:
 * hiding the picked student closed the callout, because Bootstrap knows
 * nothing of picked state.
 *
 * So a solution that carries chrome answers its header clicks itself: the
 * `data-bs-toggle` comes off, and one listener flips `show` for clicks that
 * did not start in the chrome. Other callouts are untouched — this names only
 * the solution the chrome was installed on. Returns the undo, which puts the
 * toggle exactly back for teardown.
 */
function takeHeaderToggle(solution: HTMLElement): (() => void) | null {
  const header = solution.querySelector<HTMLElement>('.callout-header')
  if (!header) return null
  const hadBsToggle = header.hasAttribute('data-bs-toggle')
  header.removeAttribute('data-bs-toggle')
  const onHeaderClick = (event: MouseEvent) => {
    if ((event.target as HTMLElement | null)?.closest?.(`.${PICK_CLASS}`)) return
    const collapsible = solution.querySelector<HTMLElement>('.callout-collapse')
    if (!collapsible) return
    const open = collapsible.classList.toggle('show')
    header.classList.toggle('collapsed', !open)
    header.setAttribute('aria-expanded', String(open))
  }
  header.addEventListener('click', onHeaderClick)
  return () => {
    header.removeEventListener('click', onHeaderClick)
    if (hadBsToggle) header.setAttribute('data-bs-toggle', 'collapse')
  }
}

/**
 * Open the solution callout, if it is a collapsible one and it is closed.
 *
 * Skip, 9/18: "hitting fwd/back like shoudld open the fking callout if it's
 * closed like; you don't see a sudent solution with the fking callout closed".
 * An answer beside a closed solution is marking against work he cannot see,
 * so showing a student opens what they are shown against.
 *
 * The classes are Bootstrap's, set directly rather than by clicking the
 * header: a header click toggles, which opens a closed callout and closes an
 * open one. Only the open direction is ever wanted here.
 *
 * Open-only, deliberately. Hiding the picked student unpairs but never closes:
 * closing would destroy state he may have set deliberately, including the
 * open state picking itself made.
 */
function openSolution(solution: HTMLElement) {
  const collapsible = solution.querySelector<HTMLElement>('.callout-collapse')
  if (!collapsible || collapsible.classList.contains('show')) return
  collapsible.classList.add('show')
  const header = solution.querySelector<HTMLElement>('.callout-header')
  header?.classList.remove('collapsed')
  header?.setAttribute('aria-expanded', 'true')
}

/** Take the pair apart, leaving the solution callout exactly as it was found. */
function unpair(solution: HTMLElement) {
  const pair = solution.closest(`.${PAIR_CLASS}`)
  if (!pair?.parentNode) return
  pair.parentNode.insertBefore(solution, pair)
  pair.remove()
}

/**
 * Make this solution a pair, creating the wrapper if it is not there.
 *
 * The solution element is *moved* into the wrapper, never copied: a clone would
 * be a second thing that could disagree with the chapter, and the instructor is
 * marking the real page.
 *
 * The wrapper is all this makes. Nothing is appended to it and nothing beside
 * it moves — it exists to be the origin a stroke is stored against and the box
 * the parent positions the answer from. An answer inserted here would be in the
 * chapter's iframe, which is the clipping this design removes.
 */
function pair(solution: HTMLElement, doc: Document) {
  const existing = solution.closest<HTMLElement>(`.${PAIR_CLASS}`)
  if (existing) return
  const wrapper = doc.createElement('div')
  wrapper.className = PAIR_CLASS
  solution.parentNode?.insertBefore(wrapper, solution)
  wrapper.append(solution)
}

/**
 * Open every collapsed callout under `root`: a copy rendered on its own has no
 * Bootstrap to open one, so a collapsed body would stay hidden by CSS. See the
 * note in `answerMarkup`, where this was found.
 */
export function expandCallouts(root: Element) {
  for (const body of root.querySelectorAll('.callout-collapse')) body.classList.add('show')
  for (const collapsed of root.querySelectorAll('.callout-header.collapsed')) {
    collapsed.classList.remove('collapsed')
    collapsed.setAttribute('aria-expanded', 'true')
  }
}

/**
 * One student's answer, as the markup the parent will render as a document.
 *
 * Whose work this is is said on the answer itself rather than only in the
 * list: he is marking one student among forty and the name has to be beside
 * the work while he reads it, not in a control he looked at a moment ago. Built
 * here rather than trusted from the student's document, which is somebody
 * else's HTML and says nothing about who handed it in.
 *
 * The element is not modified — it is somebody else's page and this is the only
 * thing we take from it. A copy is marked up and serialized.
 */
export function answerMarkup(answer: HTMLElement, displayName: string, doc: Document): string {
  const copy = answer.cloneNode(true) as HTMLElement
  copy.classList.add(ANSWER_CLASS)
  // THEIR ANSWER IS NOT SUBHEADED "Template".
  //
  // A submission is rendered from the handout template, so the answer callout
  // arrives carrying that document's own `.callout-header` — measured on the
  // walk copy, it reads "Answer" then "Template". Beneath the header we
  // prepend, which already says whose work this is, that told a student reading
  // their own marked homework that they were looking at a blank.
  //
  // Removed rather than renamed: the header below carries the name, and a
  // second one saying "Answer" over an answer is chrome even when it is not
  // wrong. The body is untouched — what they wrote is theirs.
  copy.querySelector(':scope > .callout-header')?.remove()
  // A PHOTOGRAPH MUST NOT COME BACK AS A NEGATIVE.
  //
  // The answer's document inverts with the chapter, which is what makes its
  // text readable on a dark canvas — and it inverts the student's photograph
  // with it, so a picture of their handwriting arrives white-on-black. He is
  // marking the handwriting in that picture. `darkmode-invariant` is the book's
  // own counter-inversion, shipped in the same injected stylesheet, so this
  // uses the mechanism that already exists for exactly this rather than
  // inventing a rule.
  for (const image of copy.querySelectorAll('img')) image.classList.add('darkmode-invariant')
  // AN ANSWER ARRIVES COLLAPSED, AND NOTHING IN THE PANE CAN OPEN IT.
  //
  // The submission is Quarto-rendered, so an answer callout carries Bootstrap's
  // collapse state: the body is `callout-collapse collapse` without `show`, the
  // header is `collapsed`, `aria-expanded="false"`. That is inert markup here —
  // the pane renders the clone as a document of its own and has no Bootstrap to
  // toggle it — so the body is present in the DOM and hidden by CSS. Measured
  // on his course: the pane's whole text was the header line, and the student's
  // counts were in the element underneath it.
  //
  // Skip, on the shot that showed it: "it shows the answer next to a collapsed
  // solution callout / that shouldnt be possible". Beyond looking wrong it is a
  // trap — marking what is in front of you draws on the template while their
  // work sits hidden below.
  //
  // Expanded on the clone, beside the header strip that is already happening
  // here, rather than with a stylesheet rule. A CSS override would be a second
  // place this rule lives, and the two would drift; the import is the one
  // moment the markup is ours to correct.
  expandCallouts(copy)
  // MATH ARRIVES RAW AND NOTHING IN THE PANE TYPESETS IT.
  //
  // The submission is Quarto/MathJax-rendered, so the answer's math arrives as
  // `span.math` carrying raw TeX — delimited `\(...\)` / `\[...\]` on some
  // renders, bare on the current one — and the pane is a
  // script-free document that runs no MathJax, so it stayed raw beside the
  // typeset solution. Typeset here, at the import, with the app's own KaTeX;
  // the pane already carries the book chapter's stylesheets, which is where
  // the KaTeX rules come from. A span that will not render — a macro only the
  // course preamble knows — keeps its original text: raw TeX beside the answer
  // beats an error span inside it.
  for (const span of copy.querySelectorAll<HTMLElement>('span.math.inline, span.math.display')) {
    const displayMode = span.classList.contains('display')
    const open = displayMode ? '\\[' : '\\('
    const close = displayMode ? '\\]' : '\\)'
    const raw = span.textContent ?? ''
    // A span carrying element markup is already rendered math, not TeX:
    // re-reading its text would flatten it into the commands it was built
    // from. Only a genuinely raw span — text and nothing else — converts.
    if (span.firstElementChild) continue
    // Delimited where the render wraps its TeX, bare where it does not:
    // either way the TeX itself is what renders.
    const tex = raw.startsWith(open) && raw.endsWith(close) && raw.length > open.length + close.length
      ? raw.slice(open.length, raw.length - close.length)
      : raw
    if (!tex.trim()) continue
    try {
      span.innerHTML = katex.renderToString(tex, {
        displayMode,
        macros: getActiveMacros(),
      })
    } catch {
      // Keep the original span: see above.
    }
  }
  const header = doc.createElement('div')
  header.className = ANSWER_HEADER_CLASS
  header.textContent = displayName
  copy.prepend(header)
  return copy.outerHTML
}

/**
 * Install the pick button on every solution callout in a document.
 *
 * Returns how many callouts carry chrome, and a function that removes every
 * trace of it — used when the viewer stops being an instructor, or the
 * document goes away, so the chapter is never left holding marking chrome.
 */
export function installSolutionMarking(doc: Document, options: SolutionMarkingOptions): { installed: number; remove: () => void } {
  installStyle(doc)
  const solutions = Array.from(doc.querySelectorAll<HTMLElement>('.callout-solution'))
    .filter(solution => !solution.parentElement?.closest('.callout-solution'))
  const cleanups: Array<() => void> = []

  for (const solution of solutions) {
    // The iframe can be observed once while Quarto is still finishing the
    // callout header and again after it exists. The owner is the solution, not
    // whichever host happened to exist on that pass; otherwise one button lands
    // on the bare callout and a second lands in its eventual header.
    //
    // FIRST, because this runs on every tick of the install poll and this is
    // what makes a settled chapter cheap. `exerciseIdForSolution` scans the
    // whole document for `[id^="exr-"]` and walks the matches, so asking it
    // before this check cost one full document scan per callout per tick — on a
    // 13-exercise chapter, ~52 scans a second forever. Whatever it would have
    // returned is discarded when the chrome is already there.
    if (solution.querySelector(`.${PICK_CLASS}`)) continue
    const exerciseId = exerciseIdForSolution(solution, doc)
    if (!exerciseId) continue
    const host = chromeHost(solution)
    const headerToggle = takeHeaderToggle(solution)

    // Nobody picked is "no student's answer", which is where every callout
    // starts and what picking the shown student again returns to.
    let selectedId: string | null = null
    let initialSelectionAllowed = true
    let answers: MarkableAnswer[] | null = null
    let roster: MarkingRosterEntry[] | null = null
    let listOpen = false

    const chrome = doc.createElement('span')
    chrome.className = PICK_CLASS
    chrome.dataset.tldaExercise = exerciseId
    const button = doc.createElement('button')
    button.type = 'button'
    button.className = `${PICK_CLASS}-button`
    button.textContent = '\u270E'
    button.setAttribute('aria-label', `List students' answers for ${exerciseId}`)
    button.setAttribute('aria-haspopup', 'listbox')
    button.setAttribute('aria-expanded', 'false')
    // The signal. Skip: "it can show an arrow or whatever but like" -- it
    // indicates and it opens nothing, because the whole point is that the
    // decision to look stays theirs. Rendered beside the button on the COLLAPSED
    // header, so it is visible without opening the callout.
    const marker = doc.createElement('span')
    marker.className = `${PICK_CLASS}-returned`
    marker.textContent = '\u25CF'
    const label = doc.createElement('span')
    label.className = `${PICK_CLASS}-label`
    const list = doc.createElement('div')
    list.className = `${PICK_CLASS}-list`
    list.setAttribute('role', 'listbox')
    list.setAttribute('aria-label', `Students' answers for ${exerciseId}`)
    list.hidden = true
    chrome.append(button, label, list)

    // `picked`: a person chose this answer from the list, as against it being
    // opened for them (`openAt`, the gradebook's student).
    const renderSelection = async (picked = false) => {
      const current = answers?.find(answer => answer.studentId === selectedId) ?? null
      // NOBODY PICKED, "no answer" AND "not showing one" ARE DIFFERENT THINGS,
      // and saying the first when the second is true is a lie to whoever is
      // reading.
      //
      // For him they coincide: he picks from a list of students and the default
      // is nobody selected. For a student the list is one entry — their own
      // returned work — so the page was telling them there is no answer while
      // their marked homework sat one click away. `collapsedLabel` is what to
      // say when there IS something and it is not open; the default leaves his
      // label exactly as it was.
      label.textContent = current
        ? current.displayName
        : answers?.length ? options.collapsedLabel ?? 'no answer' : 'no answer'
      // Only for the reader whose own work it is. For him the label already
      // says whose answer he is on, and a dot on every exercise he can mark
      // would be thirteen identical marks carrying nothing.
      // PRESENT OR ABSENT, never present-and-hidden. `hidden` still puts the
      // glyph in `textContent`, and the chrome's text is something an existing
      // test asserts exactly -- a marker that reads as part of the label is a
      // marker that has changed what the label says.
      const signal = !!options.collapsedLabel && hasReturnedWork(answers)
      if (signal) {
        marker.title = 'Your returned work is here'
        if (!marker.isConnected) chrome.prepend(marker)
      } else {
        marker.remove()
      }
      if (!current) {
        unpair(solution)
        options.onShow?.(exerciseId, null, null, null, picked)
        return
      }
      // Showing a student opens the solution they are shown against, before
      // the answer arrives and whether or not it does: a closed callout hides
      // the work either way, and the open direction does not depend on the
      // fetch.
      openSolution(solution)
      const shown = selectedId
      const element = await current.load()
      // He can pick again while a fetch is in flight. Only the answer that is
      // still the current one is allowed to land, or a slow student's work
      // appears beside the solution after he has already moved past them.
      if (shown !== selectedId) return
      if (element) pair(solution, doc)
      else unpair(solution)
      options.onShow?.(
        exerciseId,
        current,
        solution.closest<HTMLElement>(`.${PAIR_CLASS}`),
        element ? answerMarkup(element, current.displayName, doc) : null,
        picked,
      )
    }

    const closeList = () => {
      if (!listOpen) return
      listOpen = false
      list.hidden = true
      button.setAttribute('aria-expanded', 'false')
    }

    const renderList = () => {
      list.hidden = !listOpen
      button.setAttribute('aria-expanded', String(listOpen))
      if (!listOpen) return
      list.replaceChildren()
      if (answers === null) {
        const waiting = doc.createElement('div')
        waiting.textContent = '…'
        list.append(waiting)
        return
      }
      const byId = new Map(answers.map(answer => [answer.studentId, answer]))
      const rows: Array<{ studentId: string; displayName: string; has: boolean }> =
        roster?.length
          ? [...roster]
              .sort((a, b) => a.displayName.localeCompare(b.displayName))
              .map(entry => ({ ...entry, has: byId.has(entry.studentId) }))
          : answers.map(answer => ({ studentId: answer.studentId, displayName: answer.displayName, has: true }))
      if (roster?.length) {
        // An answer whose student is not on the roll — dropped, renamed,
        // recorded under another id — is still an answer. It goes at the end
        // rather than nowhere, because the roll is how the list says who did
        // NOT answer, and it must never hide someone who did.
        const onRoll = new Set(rows.map(row => row.studentId))
        for (const answer of answers) {
          if (!onRoll.has(answer.studentId)) {
            rows.push({ studentId: answer.studentId, displayName: answer.displayName, has: true })
          }
        }
      }
      if (!rows.length) {
        const empty = doc.createElement('button')
        empty.type = 'button'
        empty.disabled = true
        empty.textContent = 'no answer'
        list.append(empty)
        return
      }
      for (const row of rows) {
        const item = doc.createElement('button')
        item.type = 'button'
        item.setAttribute('role', 'option')
        item.setAttribute('aria-selected', String(row.studentId === selectedId))
        item.dataset.tldaStudent = row.studentId
        if (!row.has) {
          item.disabled = true
          item.textContent = `${row.displayName} — `
          const none = doc.createElement('span')
          none.className = `${PICK_CLASS}-none`
          none.textContent = 'no answer'
          item.append(none)
        } else {
          item.textContent = row.displayName
          item.addEventListener('click', event => {
            event.stopPropagation()
            // Picking the shown student again hides them: the way back to
            // nobody is the same row, not a second control.
            initialSelectionAllowed = false
            selectedId = row.studentId === selectedId ? null : row.studentId
            // The old answer stops being selected now, not when the next
            // student's possibly slower fetch finishes.
            options.onShow?.(exerciseId, null, null, null, true)
            if (selectedId) {
              clearOtherStudentAnswers(doc, selectedId)
              options.onSelectStudent?.(selectedId)
            }
            closeList()
            void renderSelection(true)
          })
        }
        list.append(item)
      }
    }

    // ONE LIST OPEN AT A TIME. Each chrome closes itself when another opens,
    // via an event rather than shared state, so teardown is just removing the
    // element that listens.
    chrome.addEventListener('tlda-marking-close', closeList)
    chrome.addEventListener('tlda-marking-student', event => {
      initialSelectionAllowed = false
      if (!selectedId || selectedId === (event as CustomEvent<string>).detail) return
      selectedId = null
      closeList()
      void renderSelection()
    })

    const toggleList = async () => {
      if (listOpen) {
        closeList()
        return
      }
      listOpen = true
      renderList()
      for (const other of doc.querySelectorAll(`.${PICK_CLASS}`)) {
        if (other === chrome) continue
        // Built from the frame's own document rather than `new CustomEvent`:
        // this code runs in the parent window and a parent-realm Event is not
        // guaranteed to dispatch on a frame's element.
        const close = doc.createEvent('Event')
        close.initEvent('tlda-marking-close', false, false)
        other.dispatchEvent(close)
      }
      if (answers === null) {
        // Asked for only when he first opens a list: a chapter he is reading
        // should not fetch the whole class.
        answers = await options.answersFor(exerciseId)
      }
      if (roster === null && options.rosterFor) {
        roster = await options.rosterFor().catch(() => [])
      }
      // He can close the list while a fetch is in flight. The rows land only
      // if it is still open; the fetched answers stay cached either way.
      if (!listOpen) return
      renderList()
    }

    // The chrome sits inside the header the collapse toggles from, so a click
    // that bubbles toggles: it opens a closed callout and closes an open
    // one — right half the time, which presents as intermittent. Picking opens
    // explicitly in `renderSelection` instead, and keeps its clicks to itself.
    // That stop is not enough on its own — `takeHeaderToggle` says why — but
    // it stays: with it the header only ever moves by his hand.
    button.addEventListener('click', event => { event.stopPropagation(); void toggleList() })
    // A click anywhere outside the chrome shuts the list without changing the
    // pick. Bubble phase, so the stops above keep chrome clicks from closing
    // what they just opened.
    const onDocumentClick = (event: MouseEvent) => {
      if ((event.target as HTMLElement | null)?.closest?.(`.${PICK_CLASS}`)) return
      closeList()
    }
    doc.addEventListener('click', onDocumentClick)
    chrome.addEventListener('keydown', event => {
      if (event.key === 'Escape') closeList()
    })
    host.append(chrome)
    // Opening on a named student asks for the answers up front, which is exactly
    // what `toggleList` avoids doing for a chapter he is only reading — so it
    // happens only when a student was actually named.
    //
    // KNOWING THERE IS SOMETHING TO OPEN IS NOT OPENING IT, and this block is
    // where those two came apart.
    //
    // `collapsedLabel` exists to say *there is something here* — and
    // `renderSelection` can only say it by reading `answers`, which is fetched
    // lazily and, until now, only by this block or by opening the list.
    // Removing the student's auto-open removed the only arrival fetch with it,
    // so the label had nothing to read and fell through to "no answer": a
    // student arriving on their returned work was told it did not exist. That
    // is the thing the label was added to stop, reintroduced by deleting the
    // thing it was parasitic on.
    //
    // So a caller that asked for a collapsed label gets the list fetched, and
    // `selectedId` is NOT set. Opening stays an act a person performs — Skip:
    // "it shouldnt autoopen shit" — while knowing there is something to open
    // becomes eager, which is the only way the affordance can be truthful.
    void (async () => {
      if (!options.openAt && !options.collapsedLabel) return void renderSelection()
      answers ??= await options.answersFor(exerciseId)
      if (initialSelectionAllowed && options.openAt && answers.some(answer => answer.studentId === options.openAt)) {
        selectedId = options.openAt
      }
      await renderSelection()
    })()

    cleanups.push(() => {
      unpair(solution)
      doc.removeEventListener('click', onDocumentClick)
      chrome.remove()
      headerToggle?.()
    })
  }

  return {
    installed: cleanups.length,
    remove: () => {
      for (const cleanup of cleanups) cleanup()
      doc.getElementById(STYLE_ID)?.remove()
    },
  }
}
