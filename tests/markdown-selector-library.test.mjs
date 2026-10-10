import assert from 'node:assert/strict'
import test from 'node:test'
import { filterMarkdown, selectMarkdown } from '../shared/markdown-selector.mjs'

test('filters Pandoc-tagged sections while returning Markdown', () => {
  const source = `---
name: example
---

# Shared

Shared text.

## App only {.app}

App text.

## Claude only {.claude}

Claude text.
`
  const { body } = filterMarkdown(source, { drop: ':is(.app, .claude)' })
  assert.match(body, /^---\nname: example\n---/)
  assert.match(body, /# Shared\n\nShared text\./)
  assert.doesNotMatch(body, /App only|App text|Claude only|Claude text/)
})

test('selects structural Markdown by heading id and CSS selectors', () => {
  const source = `# Project

Intro.

## First pass {.app}

First body.

### Detail

Detail body.

## Second pass {.math}

Second body.
`
  assert.equal(
    selectMarkdown(source, '#first-pass').body,
    `## First pass {.app}

First body.

### Detail

Detail body.`,
  )
  assert.equal(
    selectMarkdown(source, '.math').body,
    `## Second pass {.math}

Second body.`,
  )
  assert.equal(selectMarkdown(source, '.app > p').body, 'First body.')
})

test('surface selectors: several tags mean any, surface plus harness means both', () => {
  const source = `# T

untagged

::: {.class .math}
content-rule
:::

::: {.app}
app-rule
:::

::: {.app .claude}
app-claude-rule
:::
`
  const loads = drop => ['untagged', 'content-rule', 'app-rule', 'app-claude-rule']
    .filter(word => filterMarkdown(source, { drop }).body.includes(word))
  assert.deepEqual(loads(':is(.math, .app, .ops):not(.class), :is(.codex, .goose)'), ['untagged', 'content-rule'])
  assert.deepEqual(loads(':is(.class, .app, .ops):not(.math), :is(.codex, .goose)'), ['untagged', 'content-rule'])
  assert.deepEqual(loads(':is(.math, .class, .ops):not(.app), :is(.codex, .goose)'), ['untagged', 'app-rule', 'app-claude-rule'])
  assert.deepEqual(loads(':is(.math, .class, .ops):not(.app), :is(.claude, .goose)'), ['untagged', 'app-rule'])
})

test('unsupported selector syntax fails loudly instead of mismatching', () => {
  assert.throws(() => filterMarkdown('# T\n\nx\n', { drop: ':has(.app)' }), /unsupported selector fragment/)
  assert.throws(() => filterMarkdown('# T\n\nx\n', { drop: ':not(.app' }), /invalid selector syntax|unbalanced/)
})
