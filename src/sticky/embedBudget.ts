/**
 * How long the one-time embed of an html-snapshot may take.
 *
 * `embedSvgHtml` reads the computed style of every element in one CPU-bound pass, so its
 * time grows with the element count and with how busy the host is. Measured on a 4,127-element
 * submitted page it takes about 20 s on an idle host and more than 60 s at a host load of 16 to
 * 22. A fixed deadline therefore fails a healthy export as soon as the host is busy. The budget is a base for the document's layout and the
 * asynchronous steps, plus a per-element allowance, and it is capped so a stuck embed still ends.
 */
export const EMBED_BASE_MS = 60_000
export const EMBED_MS_PER_ELEMENT = 40
export const EMBED_MAX_MS = 300_000

export function embedBudgetMs(elements: number): number {
  return Math.min(EMBED_MAX_MS, EMBED_BASE_MS + Math.max(0, elements) * EMBED_MS_PER_ELEMENT)
}

/** A timed-out embed says what it measured; any other failure passes through unchanged. */
export function embedFailure(error: unknown, measured: { elements: number; budgetMs: number }, elapsedMs: number): unknown {
  if (!(error instanceof Error) || !/timed out/i.test(error.message)) return error
  return new Error(`The page embed timed out: ${measured.elements} elements, ${Math.round(elapsedMs)} ms elapsed of a ${measured.budgetMs} ms budget. No complete PDF was produced.`)
}
