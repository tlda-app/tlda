import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const themesCss = readFileSync(join(ROOT, 'src', 'themes.css'), 'utf8')
const fleetChatCss = readFileSync(join(ROOT, 'src', 'shapes', 'fleet-chat.css'), 'utf8')

const LIGHT_THEMES = ['fog', 'warm', 'power', 'mono', 'blue', 'lilac']

// The fleet search shape never received themed vars: every theme block scoped
// them to .fleet-chat-shape and .fleet-agents-shape only. Result bodies were
// spared (their container reuses .fleet-chat-shape), but the input, the query
// readout, and the empty state fell back to #8888a0 on light canvases —
// washed out. Each light theme must scope its fleet vars to
// .fleet-search-shape too. (Dark themes are deliberately untouched: the dark
// search panel is what Skip already sees and likes.)
for (const family of LIGHT_THEMES) {
  test(`${family}-light scopes its fleet text vars to the search shape`, () => {
    const blockRe = new RegExp(
      `body\\.${family}-light-mode \\.fleet-chat-shape[^{]*\\{[^}]*--text:`,
      's',
    )
    const match = themesCss.match(blockRe)
    assert.ok(match, `${family}-light has no fleet-chat-shape --text block to extend`)
    assert.match(
      match[0].split('{')[0],
      /\.fleet-search-shape/,
      `${family}-light fleet vars do not reach .fleet-search-shape`,
    )
  })
}

// The autocomplete dropdown keeps its hardcoded near-black background (Skip's
// open question — he hasn't decided whether he likes it). Its portal wrapper
// carries .fleet-chat-shape, which pulls the light --text in and would leave
// the dropdown dark-on-dark and unreadable — so in each light theme the
// dropdown wears its dark sibling's --text instead, and looks exactly as it
// does in the dark. Dark themes carry no such rule: they already wear their
// own --text, and must keep doing so byte for byte.
for (const family of LIGHT_THEMES) {
  test(`${family}-light autocomplete wears its dark sibling's text color`, () => {
    const darkBlock = themesCss.match(
      new RegExp(`body\\.${family}-dark-mode \\.fleet-chat-shape[^{]*\\{[^}]*?--text:\\s*([^;]+);`, 's'),
    )
    assert.ok(darkBlock, `${family}-dark has no fleet-chat-shape --text block`)
    const darkText = darkBlock[1].trim()
    assert.ok(darkText, `${family}-dark --text unreadable`)
    const pin = themesCss.match(
      new RegExp(`body\\.${family}-light-mode \\.fleet-search-autocomplete \\{([^}]*)\\}`, 's'),
    )
    assert.ok(pin, `${family}-light has no autocomplete text pin`)
    const pinColor = pin[1].match(/color:\s*([^;]+);/)?.[1].trim()
    assert.equal(pinColor, darkText, `${family}-light dropdown ${pinColor} !== dark ${darkText}`)
  })

  test(`${family}-dark autocomplete is untouched by any pin`, () => {
    assert.doesNotMatch(
      themesCss,
      new RegExp(`body\\.${family}-dark-mode \\.fleet-search-autocomplete\\s*\\{`),
      `${family}-dark autocomplete must wear its own --text, not a pin`,
    )
  })
}

test('the search autocomplete keeps its dark background', () => {
  const rule = fleetChatCss.match(/\.fleet-search-autocomplete\s*\{[^}]*\}/s)
  assert.ok(rule, 'no .fleet-search-autocomplete rule found')
  assert.match(rule[0], /background:\s*rgba\(22,\s*24,\s*30/, 'autocomplete lost its dark background')
  assert.doesNotMatch(rule[0], /(^|[;{])\s*color:/m, 'autocomplete must not pin a base color (it would override the dark themes)')
})
