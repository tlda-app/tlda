#!/usr/bin/env node
// Raster install icons for the web manifest, drawn from each mark's SVG.
//
//   node scripts/generate-pwa-icons.mjs
//
// For public/tlda-mark.svg, and for every deployment whose dist-overrides/
// carries its own tlda-mark.svg, writes next to that mark:
//
//   icon-192.png, icon-512.png   purpose "any": the mark on the shell background
//   icon-512-maskable.png        purpose "maskable": the same background, the
//                                mark inside the centre MASKABLE_FRACTION, so
//                                Android's circular splash and launcher masks
//                                show a small, sharp badge
//
// The background is the colour index.html paints first in light mode
// (SHELL_BACKGROUND), which the manifests also name as background_color, so the
// splash screen and the icon are one surface. The mark is measured by its drawn
// bounding box, not its viewBox, so its own padding does not change the size.
// Chromium (Playwright's) does the rasterizing, so edges are antialiased curves.
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

export const SHELL_BACKGROUND = '#d2dfe3'
// Fraction of the canvas the mark's larger side spans.
const ANY_FRACTION = 0.7
const MASKABLE_FRACTION = 0.44

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ICONS = [
  { file: 'icon-192.png', size: 192, fraction: ANY_FRACTION },
  { file: 'icon-512.png', size: 512, fraction: ANY_FRACTION },
  { file: 'icon-512-maskable.png', size: 512, fraction: MASKABLE_FRACTION },
]

async function markDirectories() {
  const dirs = [join(repo, 'public')]
  const deployments = join(repo, 'config/deployments')
  for (const name of (await readdir(deployments)).sort()) {
    const dir = join(deployments, name, 'dist-overrides')
    if (existsSync(join(dir, 'tlda-mark.svg'))) dirs.push(dir)
  }
  return dirs
}

async function render(page, svg, { size, fraction }) {
  await page.setViewportSize({ width: size, height: size })
  await page.setContent(`<!doctype html><html><body style="margin:0;background:${SHELL_BACKGROUND}">${svg}</body></html>`)
  // Frame the mark's drawn box, centred, its larger side at `fraction` of the canvas.
  await page.evaluate(([size, fraction]) => {
    const root = document.querySelector('svg')
    const box = root.getBBox()
    const side = Math.max(box.width, box.height) / fraction
    root.setAttribute('viewBox', [box.x + box.width / 2 - side / 2, box.y + box.height / 2 - side / 2, side, side].join(' '))
    root.setAttribute('width', size)
    root.setAttribute('height', size)
    root.style.display = 'block'
  }, [size, fraction])
  return page.screenshot({ clip: { x: 0, y: 0, width: size, height: size }, omitBackground: false })
}

const browser = await chromium.launch()
try {
  const page = await browser.newPage({ deviceScaleFactor: 1 })
  for (const dir of await markDirectories()) {
    const svg = await readFile(join(dir, 'tlda-mark.svg'), 'utf8')
    for (const icon of ICONS) {
      await writeFile(join(dir, icon.file), await render(page, svg, icon))
      console.log(join(dir, icon.file).slice(repo.length + 1))
    }
  }
} finally {
  await browser.close()
}
