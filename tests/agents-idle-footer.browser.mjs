// After the production build: node --import tsx --test tests/agents-idle-footer.browser.mjs
import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from 'playwright'
import { mountAgentsPanel } from './helpers/fleet-panel-browser.mjs'

for (const phone of [false, true]) test(`Agents footer returns after dismissing the field (${phone ? 'touch' : 'mouse'})`, async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  try {
    const { page, shape, press } = await mountAgentsPanel(t, browser, { phone })
    const footer = shape.locator('.fleet-agents-footer')
    const status = footer.getByText('37 awake', { exact: true })
    const field = footer.getByRole('textbox')
    const mint = footer.getByRole('button', { name: 'Mint', exact: true })
    const filter = footer.getByRole('button', { name: 'Filter agents', exact: true })
    const assertIdle = async () => {
      assert.equal(await status.isVisible(), true)
      assert.equal(await mint.count(), 0)
      assert.equal(await filter.count(), 0)
      assert.equal(await field.evaluate(el => document.activeElement === el), false)
    }

    await status.waitFor({ timeout: 5000 })
    await assertIdle()
    if (phone) {
      const target = await field.boundingBox()
      assert.ok(target.width >= 44 && target.height >= 44, JSON.stringify(target))
    }
    await press(field)
    assert.equal(await field.evaluate(el => el === document.activeElement), true)
    assert.equal(await status.count(), 0)
    assert.equal(await mint.getAttribute('aria-expanded'), 'true')
    await page.keyboard.press('Escape')
    await assertIdle()

    await press(field)
    await press(filter)
    assert.equal(await filter.getAttribute('aria-expanded'), 'true')
    await press(footer.getByRole('button', { name: 'active', exact: true }))
    await press(footer.getByRole('button', { name: 'Last hour', exact: true }))
    await assertIdle()
    assert.match(await footer.locator('.fleet-agents-applied-filter').innerText(), /Last hour/i)
    await press(field)
    await press(mint)
    assert.equal(await mint.getAttribute('aria-expanded'), 'true')
    await field.fill('panel-control')
    await press(footer.locator('.fleet-agents-applied-filter span'))
    await assertIdle()
    await press(field)
    assert.equal(await mint.getAttribute('aria-expanded'), 'true')
    assert.equal(await field.evaluate(el => el === document.activeElement), true)
    assert.equal(await field.inputValue(), 'panel-control')
    await field.press('Enter')
    await assertIdle()
  } finally { await browser.close() }
})
