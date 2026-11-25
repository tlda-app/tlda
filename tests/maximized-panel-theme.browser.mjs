// After building the app: node --import tsx --test tests/maximized-panel-theme.browser.mjs
import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from 'playwright'
import { mountAgentsPanel } from './helpers/fleet-panel-browser.mjs'

function appearance(el) {
  return {
    family: localStorage.getItem('tlda-theme-family'),
    storedScheme: localStorage.getItem('tlda-color-scheme'),
    scheme: document.documentElement.dataset.theme,
    ink: getComputedStyle(el).color,
  }
}

test('an open maximized panel retains its palette entering and leaving fixed phone layout', async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  try {
    const { page, shape, press } = await mountAgentsPanel(t, browser, { phone: true, narrow: false, family: 'warm', scheme: 'dark' })
    const before = await shape.evaluate(appearance)
    await shape.locator('.fleet-agents-body').hover()
    await press(page.getByRole('button', { name: 'Maximize', exact: true }))
    const dialog = page.getByRole('dialog', { name: 'Maximized panel' })
    await dialog.waitFor()
    await page.setViewportSize({ width: 390, height: 844 })
    await page.waitForFunction(() => document.body.classList.contains('phone-mode'))
    const phoneAppearance = await dialog.locator('.fleet-agents-shape').first().evaluate(appearance)
    const [backdrop, canvas] = await dialog.evaluate(el => [
      getComputedStyle(el).backgroundColor,
      getComputedStyle(Array.from(document.querySelectorAll('.tl-background')).find(bg => !bg.closest('.clip-panel'))).backgroundColor,
    ])
    // The fixed phone layout hides the layout buttons. Restore on returning
    // to the wider touch viewport through the same button that maximized it.
    assert.equal(await dialog.getByRole('button', { name: 'Restore' }).count(), 0)
    await page.setViewportSize({ width: 1400, height: 980 })
    await page.waitForFunction(() => !document.body.classList.contains('phone-mode'))
    await press(dialog.getByRole('button', { name: 'Restore', exact: true }))
    await dialog.waitFor({ state: 'detached' })
    assert.deepEqual(await shape.evaluate(appearance), before)
    assert.deepEqual(phoneAppearance, before)
    assert.equal(backdrop, canvas)
  } finally { await browser.close() }
})

for (const narrow of [false, true]) {
  for (const family of ['fog', 'warm']) {
    for (const scheme of ['light', 'dark']) {
      test(`maximize and restore retain ${family} ${scheme} at ${narrow ? 390 : 1400}px`, async t => {
        const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
        try {
          const { page, shape } = await mountAgentsPanel(t, browser, { narrow, family, scheme })
          const canvasColor = await page.evaluate(() => {
            const main = Array.from(document.querySelectorAll('.tl-background')).find(el => !el.closest('.clip-panel'))
            return getComputedStyle(main).backgroundColor
          })
          const before = await shape.evaluate(appearance)
          assert.equal(before.family, family)
          assert.equal(before.scheme, scheme)
          assert.equal(before.storedScheme, scheme)
          await shape.locator('.fleet-agents-body').hover()
          await page.getByRole('button', { name: 'Maximize', exact: true }).click()
          const dialog = page.getByRole('dialog', { name: 'Maximized panel' })
          const maximized = dialog.locator('.tl-shape[data-shape-id="shape:panel-control"] .fleet-agents-shape')
          assert.deepEqual(await maximized.evaluate(appearance), before)
          const layers = await dialog.evaluate(el => [el, el.querySelector('.clip-panel'), el.querySelector('.clip-panel-canvas')]
            .map(layer => getComputedStyle(layer).backgroundColor))
          await dialog.getByRole('button', { name: 'Restore', exact: true }).click()
          await dialog.waitFor({ state: 'detached' })
          assert.deepEqual(await shape.evaluate(appearance), before)
          assert.deepEqual(layers, [canvasColor, 'rgba(0, 0, 0, 0)', 'rgba(0, 0, 0, 0)'])
        } finally { await browser.close() }
      })
    }
  }
}
