/**
 * Where a yanked block ends comes from the source, not from the page: the page
 * may hide what follows (a solution, to a student), and the next block it shows
 * can be a hundred lines on -- measured on the practice final, a stroke over one
 * paragraph took lines 360-419.
 */
import { blockEnd } from './sourceBlocks'

function equal(actual: unknown, expected: unknown, label: string) {
  if (actual !== expected) throw new Error(`${label}: expected ${String(expected)}, got ${String(actual)}`)
}

// The practice final's shape: an exercise whose last paragraph runs into the
// closing fence, a solution behind it, display math, and code.
const src = [
  'On the basis of those drawings, your coworker proposes using $\\bar{Y}_{100}$.', // 1
  '',                                                                                 // 2
  '::: {#exr-2a .callout-exercise}',                                                  // 3
  'Suppose your sample size is $n=100$.',                                             // 4
  'Explain why.',                                                                     // 5
  '',                                                                                 // 6
  "*Tip*. You can 'change the location' of the distributions.",                       // 7
  ':::',                                                                              // 8
  '',                                                                                 // 9
  '::: {.callout-solution}',                                                          // 10
  'Before getting into the solution.',                                                // 11
  '',                                                                                 // 12
  '$$',                                                                               // 13
  '\\bar Y_{k} = \\frac{n}{n+k} \\bar Y_0',                                           // 14
  '$$',                                                                               // 15
  'We call these *shrinkage estimators*.',                                            // 16
  '',                                                                                 // 17
  '```{r}',                                                                           // 18
  'x <- 1',                                                                           // 19
  '',                                                                                 // 20
  'y <- 2',                                                                           // 21
  '```',                                                                              // 22
]

// a paragraph ends at its blank line
equal(blockEnd(src, 1), 1, 'a paragraph ends at its blank line')
equal(blockEnd(src, 4), 5, 'a two-line paragraph ends at its blank line')

// a paragraph that runs into a closing fence ends before the fence, not at the next block the page shows
equal(blockEnd(src, 7), 7, 'a paragraph running into a closing fence ends before it')

// display math is one block with the paragraph around it
equal(blockEnd(src, 13), 16, 'display math joins the paragraph around it')

// a code fence ends at its closing fence, across blank lines
equal(blockEnd(src, 18), 22, 'a code fence ends at its closing fence')

// A heading with its text directly under it, as in HW4's `### Part A`.
const headed = ['### Part A', 'Using the normal approximation, how large a sample?', '', 'Next.']
equal(blockEnd(headed, 1), 1, 'a heading ends at itself')
equal(blockEnd(headed, 2), 2, 'the paragraph under it is its own block')

console.log('sourceBlocks: ok')
