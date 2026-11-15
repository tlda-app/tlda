import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { deckLintPillPalette } from './deck-lint-flags.mjs'

// The pill is drawn on the canvas, so its colors must come from the theme the
// body carries. Read each theme's own variables out of the shipped stylesheet,
// resolve the palette against them, and measure contrast.
const themesCss = readFileSync(new URL('./themes.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')

function bodyVariables(bodyClass) {
  const vars = {}
  for (const [, selectors, body] of themesCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const applies = selectors.split(',').some(sel => sel.trim() === `body.${bodyClass}`)
    if (!applies) continue
    for (const [, name, value] of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) vars[name] = value.trim()
  }
  return vars
}

function resolveVars(value, vars) {
  let out = value
  for (let i = 0; i < 10 && out.includes('var('); i++) {
    out = out.replace(/var\((--[\w-]+)(?:,\s*([^()]*(?:\([^()]*\))?[^()]*))?\)/, (_, name, fallback) => vars[name] ?? fallback ?? '')
  }
  return out
}

const rgb = hex => {
  const h = hex.replace('#', '')
  const full = h.length === 3 ? [...h].map(c => c + c).join('') : h
  return [0, 2, 4].map(i => parseInt(full.slice(i, i + 2), 16))
}
const mix = (a, b, p) => a.map((v, i) => v * p + b[i] * (1 - p))

/** Evaluates the palette's resolved color: a hex, or color-mix(in srgb, A p%, B|transparent). Returns [rgb, alpha]. */
function evaluate(color) {
  const m = color.match(/^color-mix\(in srgb,\s*(#[0-9a-f]+)\s+(\d+)%,\s*(#[0-9a-f]+|transparent)\)$/i)
  if (!m) {
    assert.match(color, /^#[0-9a-f]{3,6}$/i, `unresolved color ${color}`)
    return [rgb(color), 1]
  }
  const p = Number(m[2]) / 100
  return m[3] === 'transparent' ? [rgb(m[1]), p] : [mix(rgb(m[1]), rgb(m[3]), p), 1]
}

const lin = c => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 }
const luminance = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
const contrast = (a, b) => { const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05) }

const THEMES = ['fog-dark-mode', 'fog-light-mode', 'warm-light-mode', 'mono-light-mode']

test('pill palette no longer hard-codes a white background', () => {
  for (const severity of ['forbidden', 'advisory']) {
    const palette = deckLintPillPalette(severity)
    assert.doesNotMatch(palette.background, /255\s*,\s*255\s*,\s*255|#fff\b|white/i)
    assert.match(palette.background, /var\(--tlda-canvas-background/)
    assert.match(palette.color, /var\(--text-bright/)
  }
})

for (const bodyClass of THEMES) {
  test(`pill reads on ${bodyClass}`, () => {
    const vars = bodyVariables(bodyClass)
    assert.ok(vars['--tlda-canvas-background'], `${bodyClass} defines --tlda-canvas-background`)
    assert.ok(vars['--text-bright'], `${bodyClass} defines --text-bright`)
    const canvas = rgb(vars['--tlda-canvas-background'])
    for (const severity of ['forbidden', 'advisory']) {
      const palette = deckLintPillPalette(severity)
      const [bg, alpha] = evaluate(resolveVars(palette.background, vars))
      const pill = mix(bg, canvas, alpha)
      // The pill sits on the canvas: its own background is the canvas tone, so
      // a dark canvas gets a dark pill, not a white one.
      assert.ok(contrast(pill, canvas) < 1.2, `${bodyClass} ${severity}: pill background follows the canvas`)
      const [text] = evaluate(resolveVars(palette.color, vars))
      // Hovered the pill is opaque; text must meet 4.5:1.
      const hovered = contrast(text, pill)
      assert.ok(hovered >= 4.5, `${bodyClass} ${severity}: hovered contrast ${hovered.toFixed(2)} >= 4.5`)
      // At rest the whole pill is at 0.65 opacity over the canvas; it stays at
      // least as legible as the old white pill was on a light canvas (≈2.0–2.4).
      const resting = contrast(mix(text, canvas, 0.65), mix(pill, canvas, 0.65))
      assert.ok(resting >= 2.5, `${bodyClass} ${severity}: resting contrast ${resting.toFixed(2)} >= 2.5`)
    }
  })
}
