// cache-failure.test.mjs — fixtures for the cache-failure classifier.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isCacheFailure } from './cache-failure.mjs'

// Verbatim (modulo the hash) from the 2026-10-06 deck failure that motivated
// cache-failure notifications: knitr died loading a seed-carried chunk cache
// entry for an unchanged chunk after the deck flipped cache:false -> true.
// The trailing \x20 is a significant space in the R output, escaped so the
// source line itself carries no literal trailing whitespace.
const DECK_ERROR = `Error in get(name, envir = knit_global(), mode = mode, inherits = FALSE) :\x20
  object '.chapter-normal-approximation-slides_cache/revealjs/unnamed-chunk-1_54d4563f2c3103de50e479545da185d3' of mode 'character' was not found
Calls: .main ... withCallingHandlers -> process_group -> call_block -> <Anonymous> -> get

Quitting from chapter-normal-approximation-slides.qmd:12-28 [unnamed-chunk-1]
Execution halted`

test('deck lazy-load error classifies as a cache failure', () => {
  assert.equal(isCacheFailure(DECK_ERROR), true)
})

test('quarto-wrapped deck error still classifies (stderr tail form)', () => {
  const wrapped = `[quarto] decks/chapter-normal-approximation-slides.qmd: exited with status 1. Its last output was:\nstderr:\n${DECK_ERROR}`
  assert.equal(isCacheFailure(wrapped), true)
})

test('plain R error without a cache path does not classify', () => {
  assert.equal(isCacheFailure('Error in library(nonexistent): there is no package called ‘nonexistent’\nExecution halted'), false)
})

test('missing include without a cache path does not classify', () => {
  assert.equal(isCacheFailure('could not find file chapters/shared/shared-code.qmd\nExecution halted'), false)
})

test('prose about cache without a cache path does not classify', () => {
  assert.equal(isCacheFailure('the cache is fucked, I should clear it'), false)
})

test('non-string and empty input do not classify', () => {
  assert.equal(isCacheFailure(null), false)
  assert.equal(isCacheFailure(undefined), false)
  assert.equal(isCacheFailure(''), false)
})
