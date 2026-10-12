import assert from 'node:assert/strict'
import test from 'node:test'

import { codeRegionsEqual } from './markdown-code-regions.mjs'

const BASE = `---
title: "Power, Bias, and Coverage"
format: "tlda-labs/tlda-revealjs"
---

# Revisiting the NSW Study

{{< include shared/shared-code.qmd >}}

\`\`\`{r}
#| label: nsw-setup
#| include: false
nsw.data = read.csv("data/nsw.csv")
m = nrow(nsw.data)
\`\`\`

You can do it. The mean is \`r mean(x)\` here.

- item one
  \`\`\`{r}
  #| label: nested-plot
  plot(x)
  \`\`\`
`

const withProse = BASE.replace('You can do it.', 'You can do it. Preview probe confirms the visible text.')
const withCode = BASE.replace('m = nrow(nsw.data)', 'm = nrow(nsw.data) + 1')
const withOption = BASE.replace('#| label: nsw-setup', '#| label: nsw-setup-v2')
const withInline = BASE.replace('`r mean(x)`', '`r median(x)`')
const withFrontMatter = BASE.replace('title: "Power, Bias, and Coverage"', 'title: "Changed"')
const withShortcode = BASE.replace('shared/shared-code.qmd', 'shared/other.qmd')
const withIndentedCode = BASE.replace('plot(x)', 'plot(y)')
const withWhitespace = BASE.replace('You can do it.', 'You can do it.  \n')
const withComment = `${BASE}\n<!-- a reviewer note -->\n`
const TILDE = '~~~\ncode()\n~~~\nprose\n'

test('identical documents compare equal', () => {
  assert.equal(codeRegionsEqual(BASE, BASE, '.qmd'), true)
})

test('a prose sentence keeps the cache', () => {
  assert.equal(codeRegionsEqual(BASE, withProse, '.qmd'), true)
})

test('whitespace and HTML comments are prose', () => {
  assert.equal(codeRegionsEqual(BASE, withWhitespace, '.qmd'), true)
  assert.equal(codeRegionsEqual(BASE, withComment, '.qmd'), true)
})

test('a chunk body change clears', () => {
  assert.equal(codeRegionsEqual(BASE, withCode, '.qmd'), false)
})

test('a chunk option change clears', () => {
  assert.equal(codeRegionsEqual(BASE, withOption, '.qmd'), false)
})

test('an inline code change clears', () => {
  assert.equal(codeRegionsEqual(BASE, withInline, '.qmd'), false)
})

test('a front-matter change clears', () => {
  assert.equal(codeRegionsEqual(BASE, withFrontMatter, '.qmd'), false)
})

test('a shortcode change clears', () => {
  assert.equal(codeRegionsEqual(BASE, withShortcode, '.qmd'), false)
})

test('code inside an indented fence still counts', () => {
  assert.equal(codeRegionsEqual(BASE, withIndentedCode, '.qmd'), false)
})

test('an added chunk clears', () => {
  assert.equal(codeRegionsEqual(BASE, `${BASE}\n\`\`\`{r}\nnew()\n\`\`\`\n`, '.qmd'), false)
})

test('reordered chunks clear: execution order is meaning', () => {
  const first = '```{r}\na()\n```\n\n```{r}\nb()\n```\n'
  const second = '```{r}\nb()\n```\n\n```{r}\na()\n```\n'
  assert.equal(codeRegionsEqual(first, second, '.qmd'), false)
})

test('tilde fences compare like backtick fences', () => {
  assert.equal(codeRegionsEqual(TILDE, TILDE, '.qmd'), true)
  assert.equal(codeRegionsEqual(TILDE, TILDE.replace('code()', 'other()'), '.qmd'), false)
})

test('an unmatched backtick is prose, not code', () => {
  assert.equal(codeRegionsEqual('a ` stray', 'a ` changed stray', '.qmd'), true)
})

test('line-ending-only differences keep the cache', () => {
  assert.equal(codeRegionsEqual(BASE, BASE.replaceAll('\n', '\r\n'), '.qmd'), true)
})

test('notebooks always read as changed unless byte-identical', () => {
  const notebook = JSON.stringify({ cells: [{ cell_type: 'code', source: ['x = 1'], metadata: {} }], metadata: {} })
  assert.equal(codeRegionsEqual(notebook, notebook, '.ipynb'), true)
  assert.equal(codeRegionsEqual(notebook, `${notebook} `, '.ipynb'), false)
})

test('a missing revision reads as changed', () => {
  assert.equal(codeRegionsEqual(null, BASE, '.qmd'), false)
  assert.equal(codeRegionsEqual(BASE, null, '.qmd'), false)
})
