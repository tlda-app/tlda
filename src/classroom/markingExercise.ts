/**
 * The two Bootstrap questions whose issued submissions used ans-q9/ans-q10.
 * These associations require the complete submitted and teacher questions to
 * match. They never assign an id to posted HTML.
 */
const LEGACY_QUESTIONS = [
  {
    exerciseId: 'exr-hw3-d12', answerId: 'ans-q9',
    question: 'The Only Die You Have Is A d12 Ten voters, and no ten-sided die in the drawer. So you roll a twelve-sided one and agree that an 11 or a 12 counts as a 10. Every call is still made the same way, independently of the ones before it. Which of the two stages still works, and what happens to the answer?',
  },
  {
    exerciseId: 'exr-hw3-third-answer', answerId: 'ans-q10',
    question: "A Third Answer Now suppose people can say Yes, No, or Undecided, and you're still after the number of Yeses. Which of the two stages still works?",
  },
]

function normalized(text: string): string {
  return text.replace(/\\[()[\]]/g, '').replace(/’/g, "'").replace(/\s/g, '')
}

/** Ignore generated accessibility labels, preserving the complete question. */
export function markingQuestionText(exercise: Element): string {
  const copy = exercise.cloneNode(true) as Element
  for (const label of copy.querySelectorAll('.screen-reader-only, .anchorjs-link')) label.remove()
  for (const math of copy.querySelectorAll('.math')) {
    const accessible = math.querySelector('mjx-assistive-mml')
    if (accessible) math.textContent = accessible.textContent
  }
  return normalized(copy.textContent ?? '')
}

export function markingExercises(doc: Document): HTMLElement[] {
  return [...doc.querySelectorAll<HTMLElement>('.callout-exercise, [id^="exr-"]')]
    .filter(exercise => !exercise.parentElement?.closest('.callout-exercise'))
}

export function precedingMarkingExercise(element: Element, doc: Document): HTMLElement | null {
  const NodeCtor = doc.defaultView?.Node
  if (!NodeCtor) return null
  let found: HTMLElement | null = null
  for (const exercise of markingExercises(doc)) {
    if (exercise.compareDocumentPosition(element) & NodeCtor.DOCUMENT_POSITION_FOLLOWING) found = exercise
  }
  return found
}

function uniqueQuestion(doc: Document, question: string): HTMLElement | null {
  const matches = markingExercises(doc).filter(exercise => markingQuestionText(exercise) === normalized(question))
  return matches.length === 1 ? matches[0] : null
}

/** A real id, or a uniquely verified question association; never a previous id. */
export function markingExerciseId(exercise: HTMLElement, doc: Document): string | null {
  if (exercise.id.startsWith('exr-')) return exercise.id
  const known = LEGACY_QUESTIONS.find(candidate => markingQuestionText(exercise) === normalized(candidate.question))
  return known && uniqueQuestion(doc, known.question) === exercise ? known.exerciseId : null
}

export function markingExerciseForId(doc: Document, exerciseId: string): Element | null {
  const named = doc.getElementById(exerciseId)
  if (named) return named
  const known = LEGACY_QUESTIONS.find(candidate => candidate.exerciseId === exerciseId)
  return known ? uniqueQuestion(doc, known.question) : null
}

export function legacyMarkingAnswerId(exerciseId: string): string | undefined {
  return LEGACY_QUESTIONS.find(candidate => candidate.exerciseId === exerciseId)?.answerId
}

/** Verify the legacy answer against its own complete submitted question. */
export function legacyMarkingAnswer(doc: Document, exerciseId: string): HTMLElement | null {
  const known = LEGACY_QUESTIONS.find(candidate => candidate.exerciseId === exerciseId)
  if (!known) return null
  const answer = doc.getElementById(known.answerId)
  if (!answer) return null
  const question = precedingMarkingExercise(answer, doc)
  if (!question || uniqueQuestion(doc, known.question) !== question) {
    throw new Error('The legacy answer could not be uniquely matched to the complete published question.')
  }
  return answer
}

/** Keep work written into the submitted question accessible beside its answer.
 * The render does not distinguish added prose/plots from the issued question,
 * so retain that context whole rather than guessing which nodes are answers.
 * Only clones are changed; source anchors and the original document stay put.
 */
export function submittedMarkingAnswer(doc: Document, exerciseId: string): HTMLElement | null {
  const original = doc.getElementById(`ans-${exerciseId}`) ?? legacyMarkingAnswer(doc, exerciseId)
  if (!original) return null
  const answer = original.cloneNode(true) as HTMLElement
  const exercise = markingExerciseForId(doc, exerciseId)
  if (!exercise || original.contains(exercise)) return answer

  const context = exercise.cloneNode(true) as HTMLElement
  // If the answer is inside the question, retain its body at that position in
  // the context. The returned answer keeps the existing anchor exactly once.
  if (exercise.contains(original)) {
    for (const nested of context.querySelectorAll('[id]')) {
      if (nested.id !== original.id) continue
      nested.querySelector(':scope > .callout-header')?.remove()
      nested.replaceWith(...(nested.querySelector('.callout-body') ?? nested).childNodes)
    }
  }
  const section = doc.createElement('section')
  section.setAttribute('aria-label', 'Submitted exercise context')
  const label = doc.createElement('p')
  label.textContent = 'Submitted exercise context'
  section.append(label, context)
  const body = answer.querySelector('.callout-body') ?? answer
  if (exercise.contains(original)) body.replaceChildren(section)
  else body.prepend(section)
  return answer
}
