/**
 * Marking a student's work on the solution chapter: the pick list.
 *
 * The chapter is the surface. It renders exactly as it always does — this file
 * adds nothing to it for a reader, moves nothing, clones nothing, and hides
 * nothing. The classroom opens foreground controls with the native solution;
 * its Students control opens this exercise's chooser. Legacy callers may still
 * use the inline button. Picking a student fetches their answer and hands it to
 * `onShow`; `MarkingSticky.tsx` then copies the solution and that answer, side
 * by side, into a sticky on the marker's own layer. Nothing is rendered here
 * beyond the chooser, compact submitted-answer navigation and load status.
 *
 * ONE STUDENT AT A TIME. He shows a student their own work in class, on the
 * projector, and nobody else's answer may be on screen with it. The chooser
 * and the compact previous/next controls select the same submitted answers.
 *
 * The pair's wrapper marks which solution is picked; the sticky reads the
 * solution's on-screen rectangle from it to place the copies.
 *
 * THE ANSWER IS NOT PUT IN THIS DOCUMENT. The chapter is rendered in an iframe
 * and its margin is outside it — measured on his chapter, an answer placed at
 * `left: 100%` had its right edge at x=1280 against a 624px iframe. Widening
 * the iframe reflows the chapter's own text, which is the one thing this
 * design exists to prevent. The answer's markup goes out to the sticky, which
 * lives on the canvas where nothing can clip it.
 */
import katex from 'katex'
import { parsePreamble } from '../katexMacros'
import { markingExerciseId, precedingMarkingExercise } from './markingExercise'

const PAIR_CLASS = 'tlda-marking-pair'
/** The answer callout's class, shared with the sticky's copy of it. */
export const ANSWER_CLASS = 'tlda-marking-answer'

const PICK_CLASS = 'tlda-marking-pick'
const STYLE_ID = 'tlda-marking-style'

/** The name strip at the top of the answer copy. */
export const ANSWER_HEADER_CLASS = `${ANSWER_CLASS}-header`

/**
 * The answer copy's own styling, carried into the sticky's snapshot.
 *
 * The name header and the photograph fitting travel with the answer because
 * the answer does: they are ours, not the chapter's, so `answerStyleSources`
 * cannot carry them — it deliberately leaves this stylesheet behind.
 */
export const ANSWER_DOCUMENT_CSS = `
  .${ANSWER_CLASS} { margin-block-start: 0; }
  /* Full contrast, and the border alone does the separating. */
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

/** The same chooser and submitted-answer order, exposed to pen-safe controls. */
export interface MarkingNavigation {
  position: () => { index: number; total: number }
  openList: (host: HTMLElement) => Promise<void>
  select: (studentId: string | null) => Promise<void>
  step: (delta: -1 | 1) => Promise<void>
  /** Keep native list selection locked through save and grade acknowledgement. */
  saveAndNext: (studentId: string, save: () => Promise<boolean>) => Promise<void>
  /** Move the existing pencil above the recorded plane, keeping its closure. */
  rehostControl: (host: HTMLElement) => { anchor: HTMLElement; restore: () => void }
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
   * Called whenever the picked student changes, including back to nobody.
   *
   * `markup` is the answer, ready to be a document of its own — the sticky
   * copies it, because this document's iframe would clip it. It is null
   * exactly when there is nobody to show.
   */
  onShow?: (exerciseId: string, answer: MarkableAnswer | null, pair: HTMLElement | null, markup: string | null, navigation?: MarkingNavigation) => void
  /** A deliberate student choice, so the owner can clear its other frames. */
  onSelectStudent?: (studentId: string) => void
  onContext?: (exerciseId: string, navigation: MarkingNavigation) => void
  /** Use the ordinary solution opening as entry; controls live above the canvas. */
  contextControls?: boolean
  /** Refuse a user switch while marked work is still being recorded/saved. */
  canSelectStudent?: () => boolean | Promise<boolean>
  /** Grade completion may advance only the still-active, idle marking context. */
  canAdvance?: (navigation: MarkingNavigation) => boolean
  /**
   * The pick itself, called INSIDE the click, before anything is fetched.
   *
   * Selects whose saved marking is visible immediately. It does not request
   * the microphone: the answer's Record button owns that gesture. `onShow`
   * follows with the answer once loaded.
   */
  onPick?: (exerciseId: string, answer: MarkableAnswer) => void
  /** The pick on this exercise went back to nobody: hidden by its reader, or cleared by a pick elsewhere. */
  onHide?: (exerciseId: string) => void
}

/**
 * Keep every participating callout on the student the reader just chose.
 *
 * Sent as an event rather than through shared state, so each callout's own
 * closure answers it and teardown is just removing the element that listens.
 * A callout already on `studentId` keeps its pick; every other pick clears.
 */
export function clearOtherStudentAnswers(doc: Document, studentId: string | null): void {
  for (const chrome of doc.querySelectorAll(`.${PICK_CLASS}`)) {
    const selection = doc.createEvent('CustomEvent')
    selection.initCustomEvent('tlda-marking-student', false, false, studentId)
    chrome.dispatchEvent(selection)
  }
}

/** Nobody is picked on any callout: the sticky that showed a pick has closed. */
export function clearStudentAnswers(doc: Document): void {
  clearOtherStudentAnswers(doc, null)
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
    /* Quarto dims the whole header, including an otherwise opaque open list. */
    .callout-solution > .callout-header:has(.${PICK_CLASS}-list:not([hidden])) {
      opacity: 1;
    }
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
  const exercise = precedingMarkingExercise(solution, doc)
  return exercise ? markingExerciseId(exercise, doc) : null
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
  const details = solution.matches('details') ? solution : solution.querySelector(':scope > details')
  details?.setAttribute('open', '')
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
 * it moves — it marks the picked solution, which the sticky measures to place
 * its copies. An answer inserted here would be in the chapter's iframe, which
 * is the clipping this design removes.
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
  // Definitions can live outside the selected exercise (for example, in the
  // submission's hidden preamble). Read its own document before cloning; the
  // unrelated chapter's active preamble must not determine this answer's math.
  const macros = parsePreamble([...answer.ownerDocument.querySelectorAll('span.math')]
    .map(span => span.textContent ?? '').join('\n'))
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
        macros,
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
    if (!exerciseId) {
      if (!precedingMarkingExercise(solution, doc)) continue
      const chrome = doc.createElement('span')
      chrome.className = PICK_CLASS
      const button = doc.createElement('button')
      button.type = 'button'
      button.className = `${PICK_CLASS}-button`
      button.textContent = '\u270E'
      button.setAttribute('aria-label', 'Explain missing exercise mapping')
      const message = doc.createElement('span')
      message.hidden = true
      message.setAttribute('role', 'alert')
      message.textContent = 'Cannot mark: the published question has no unique exercise mapping. No student answer was selected.'
      button.addEventListener('click', event => { event.stopPropagation(); message.hidden = !message.hidden })
      chrome.append(button, message)
      chromeHost(solution).append(chrome)
      cleanups.push(() => chrome.remove())
      continue
    }
    const host = chromeHost(solution)
    const headerToggle = options.contextControls ? null : takeHeaderToggle(solution)

    // Nobody picked is "no student's answer", which is where every callout
    // starts and what picking the shown student again returns to.
    let selectedId: string | null = null
    let answers: MarkableAnswer[] | null = null
    let roster: MarkingRosterEntry[] | null = null
    let listOpen = false
    let listError = ''
    let selectionRequest = 0
    let loadingChoices: Promise<void> | null = null
    let disposed = false
    let selecting = false
    let restoreControl: (() => void) | null = null

    const chrome = doc.createElement('span')
    chrome.className = PICK_CLASS
    chrome.dataset.tldaExercise = exerciseId
    if (options.contextControls) { chrome.hidden = true; chrome.style.display = 'none' }
    const button = doc.createElement('button')
    button.type = 'button'
    button.className = `${PICK_CLASS}-button`
    button.textContent = '\u270E'
    button.setAttribute('aria-label', `List students' answers for ${exerciseId}`)
    button.setAttribute('aria-haspopup', 'listbox')
    button.setAttribute('aria-expanded', 'false')
    const label = doc.createElement('span')
    label.className = `${PICK_CLASS}-label`
    label.setAttribute('role', 'status')
    const retryAnswer = doc.createElement('button')
    retryAnswer.type = 'button'
    retryAnswer.textContent = 'Retry answer'
    retryAnswer.hidden = true
    const list = doc.createElement('div')
    // `tlda-scroll`: the page's bridge hands every wheel to the canvas unless
    // it lands inside an element with this class, so without it a class of
    // forty-four names could never be scrolled through. Skip, 2026-10-14, on
    // the list: "there is no way to select or scroll within it".
    list.className = `${PICK_CLASS}-list tlda-scroll`
    list.setAttribute('role', 'listbox')
    list.setAttribute('aria-label', `Students' answers for ${exerciseId}`)
    list.hidden = true
    chrome.append(button, label, retryAnswer, list)

    // Use the chooser's exact row order, including submissions outside the
    // roll, and skip only its disabled "no answer" rows when stepping.
    const choiceRows = () => {
      const available = answers ?? []
      const byId = new Map(available.map(answer => [answer.studentId, answer]))
      const rows = roster?.length
        ? [...roster].sort((a, b) => a.displayName.localeCompare(b.displayName))
            .map(entry => ({ ...entry, has: byId.has(entry.studentId) }))
        : available.map(answer => ({ studentId: answer.studentId, displayName: answer.displayName, has: true }))
      const onRoll = new Set(rows.map(row => row.studentId))
      for (const answer of available) if (!onRoll.has(answer.studentId)) {
        rows.push({ studentId: answer.studentId, displayName: answer.displayName, has: true })
      }
      return rows
    }
    const renderSelection = async () => {
      const request = ++selectionRequest
      const current = answers?.find(answer => answer.studentId === selectedId) ?? null
      retryAnswer.hidden = true
      label.textContent = current ? `${current.displayName} — Loading answer…` : ''
      label.hidden = !current
      if (!current) {
        unpair(solution)
        options.onShow?.(exerciseId, null, null, null)
        return
      }
      // Showing a student opens the solution they are shown against, before
      // the answer arrives and whether or not it does: a closed callout hides
      // the work either way, and the open direction does not depend on the
      // fetch.
      openSolution(solution)
      let element: HTMLElement | null
      try {
        element = await current.load()
      } catch (error) {
        if (request !== selectionRequest) return
        label.textContent = `${current.displayName} — ${error instanceof Error ? error.message : String(error)}`
        retryAnswer.hidden = false
        unpair(solution)
        options.onShow?.(exerciseId, null, null, null)
        return
      }
      // He can pick again while a fetch is in flight. Only the answer that is
      // still the current one is allowed to land, or a slow student's work
      // appears beside the solution after he has already moved past them.
      if (request !== selectionRequest) return
      label.textContent = element ? '' : `${current.displayName} — No rendered answer for ${exerciseId} in this submission.`
      label.hidden = !!element
      retryAnswer.hidden = !!element
      if (element) pair(solution, doc)
      else unpair(solution)
      options.onShow?.(
        exerciseId,
        current,
        solution.closest<HTMLElement>(`.${PAIR_CLASS}`),
        element ? answerMarkup(element, current.displayName, doc) : null,
        navigation,
      )
    }
    retryAnswer.addEventListener('click', event => {
      event.stopPropagation()
      void renderSelection()
    })

    const closeList = () => {
      if (!listOpen) return
      listOpen = false
      list.hidden = true
      button.setAttribute('aria-expanded', 'false')
    }

    const applySelection = (next: string | null) => {
      selectedId = next
      const picked = selectedId ? answers?.find(answer => answer.studentId === selectedId) ?? null : null
      if (picked) options.onPick?.(exerciseId, picked)
      else options.onHide?.(exerciseId)
      options.onShow?.(exerciseId, null, null, null)
      if (selectedId) {
        clearOtherStudentAnswers(doc, selectedId)
        options.onSelectStudent?.(selectedId)
      }
      closeList()
      void renderSelection()
    }

    const selectStudent = async (next: string | null) => {
      if (disposed || selecting) return
      selecting = true
      try {
        const allowed = options.canSelectStudent?.()
        if ((allowed instanceof Promise ? await allowed : allowed) === false || disposed) return
        applySelection(next)
      } finally { selecting = false }
    }

    const loadChoices = async () => {
      if (!loadingChoices) loadingChoices = (async () => {
        if (answers === null) answers = await options.answersFor(exerciseId)
        if (roster === null && options.rosterFor) roster = await options.rosterFor()
      })().finally(() => { loadingChoices = null })
      await loadingChoices
    }

    const step = async (delta: -1 | 1) => {
      if (disposed || selecting) return
      try {
        await loadChoices()
        if (disposed) return
        const submitted = choiceRows().filter(row => row.has)
        const index = submitted.findIndex(row => row.studentId === selectedId)
        const next = submitted[index + delta]
        if (next) await selectStudent(next.studentId)
      } catch (error) {
        listError = `Could not load answers and class roll: ${error instanceof Error ? error.message : String(error)}`
        listOpen = true
        renderList()
      }
    }
    const navigation: MarkingNavigation = {
      rehostControl: target => {
        if (disposed) return { anchor: button, restore: () => {} }
        restoreControl?.()
        const anchor = doc.createElement('span')
        const rect = button.getBoundingClientRect()
        anchor.style.cssText = `display:inline-block;width:${rect.width}px;height:${rect.height}px`
        anchor.setAttribute('aria-hidden', 'true')
        target.style.font = doc.defaultView!.getComputedStyle(button).font
        button.replaceWith(anchor)
        target.append(button)
        let restored = false
        const restore = () => {
          if (restored) return
          restored = true
          if (!disposed && anchor.isConnected) anchor.replaceWith(button)
          else { button.remove(); anchor.remove() }
          restoreControl = null
        }
        restoreControl = restore
        return { anchor, restore }
      },
      position: () => {
        const submitted = choiceRows().filter(row => row.has)
        return { index: submitted.findIndex(row => row.studentId === selectedId), total: submitted.length }
      },
      openList: async host => {
        host.append(label, retryAnswer, list)
        if (!listOpen) await toggleList()
        else renderList()
      },
      select: selectStudent,
      step,
      saveAndNext: async (studentId, save) => {
        if (disposed || selecting || selectedId !== studentId) return
        selecting = true
        try {
          if (!await save() || disposed || selectedId !== studentId || options.canAdvance?.(navigation) === false) return
          const submitted = choiceRows().filter(row => row.has)
          const index = submitted.findIndex(row => row.studentId === studentId)
          const next = index >= 0 ? submitted[index + 1] : undefined
          if (next) applySelection(next.studentId)
        } finally { selecting = false }
      },
    }

    const renderList = () => {
      list.hidden = !listOpen
      button.setAttribute('aria-expanded', String(listOpen))
      if (!listOpen) return
      list.replaceChildren()
      if (listError) {
        const failure = doc.createElement('div')
        failure.setAttribute('role', 'alert')
        failure.textContent = listError
        const retry = doc.createElement('button')
        retry.type = 'button'
        retry.textContent = 'Retry loading answers'
        retry.addEventListener('click', event => {
          event.stopPropagation()
          closeList()
          void toggleList()
        })
        list.append(failure, retry)
        return
      }
      if (answers === null || (options.rosterFor && roster === null)) {
        const waiting = doc.createElement('div')
        waiting.setAttribute('role', 'status')
        waiting.textContent = 'Loading submitted answers and class roll…'
        list.append(waiting)
        return
      }
      const rows = choiceRows()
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
            selectStudent(row.studentId === selectedId ? null : row.studentId)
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
      if (!selectedId || selectedId === (event as CustomEvent<string | null>).detail) return
      selectedId = null
      options.onHide?.(exerciseId)
      closeList()
      void renderSelection()
    })

    const toggleList = async () => {
      if (listOpen) {
        closeList()
        return
      }
      listOpen = true
      listError = ''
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
      try {
        await loadChoices()
      } catch (error) {
        listError = `Could not load answers and class roll: ${error instanceof Error ? error.message : String(error)}`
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
    button.addEventListener('click', event => {
      event.stopPropagation()
      if (options.onContext) options.onContext(exerciseId, navigation)
      else void toggleList()
    })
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
    list.addEventListener('keydown', event => {
      if (event.key === 'Escape') { event.stopPropagation(); closeList() }
    })
    const onNativeOpen = (event: Event) => {
      if (disposed || !options.contextControls) return
      const target = event.target as Element | null
      if (target?.closest('.callout-solution') !== solution) return
      options.onContext?.(exerciseId, navigation)
    }
    const onPlainSolutionClick = (event: MouseEvent) => {
      if (solution.querySelector('.callout-collapse, details')) return
      if (!(event.target as Element | null)?.closest('.callout-header')) return
      onNativeOpen(event)
    }
    const details = solution.matches('details') ? solution : solution.querySelector(':scope > details')
    const onDetailsToggle = (event: Event) => {
      if (event.target === details && details?.hasAttribute('open')) onNativeOpen(event)
    }
    // Native details toggle is non-bubbling, unlike Bootstrap's shown event.
    solution.addEventListener('toggle', onDetailsToggle, true)
    solution.addEventListener('shown.bs.collapse', onNativeOpen)
    solution.addEventListener('click', onPlainSolutionClick)
    host.append(chrome)
    // Nobody picked, and nothing fetched: a chapter he is only reading does not
    // ask for the class. Skip: "it shouldnt autoopen shit".
    void renderSelection()

    cleanups.push(() => {
      restoreControl?.()
      disposed = true
      selectionRequest++
      unpair(solution)
      doc.removeEventListener('click', onDocumentClick)
      list.remove()
      label.remove()
      retryAnswer.remove()
      chrome.remove()
      solution.removeEventListener('toggle', onDetailsToggle, true)
      solution.removeEventListener('shown.bs.collapse', onNativeOpen)
      solution.removeEventListener('click', onPlainSolutionClick)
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
