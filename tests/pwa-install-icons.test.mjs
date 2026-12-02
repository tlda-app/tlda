// The web manifests' install icons: separate "any" and "maskable" PNGs at their
// declared sizes, colours that match what index.html paints first, and a
// maskable icon whose mark sits inside the centre half, on that colour, so
// Android's circular splash shows a small badge rather than a cropped logo.
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { inflateSync } from 'node:zlib'

const root = new URL('..', import.meta.url).pathname

// The light-mode colour the boot script in index.html paints before any CSS.
const shell = readFileSync(join(root, 'index.html'), 'utf8')
const firstPaint = /style\.background = dark \? '(#[0-9a-f]{6})' : '(#[0-9a-f]{6})'/.exec(shell)
assert.ok(firstPaint, 'index.html paints the shell background inline')
const [, darkPaint, lightPaint] = firstPaint

const sites = [join(root, 'public')]
for (const name of readdirSync(join(root, 'config/deployments'))) {
  const dir = join(root, 'config/deployments', name, 'dist-overrides')
  if (existsSync(join(dir, 'manifest.webmanifest'))) sites.push(dir)
}

// An 8-bit RGB or RGBA, non-interlaced PNG, decoded to rows of pixels.
function decodePng(bytes) {
  assert.equal(bytes.subarray(1, 4).toString(), 'PNG')
  let width, height, channels
  const data = []
  for (let at = 8; at < bytes.length;) {
    const length = bytes.readUInt32BE(at), type = bytes.toString('latin1', at + 4, at + 8)
    const body = bytes.subarray(at + 8, at + 8 + length)
    if (type === 'IHDR') {
      width = body.readUInt32BE(0); height = body.readUInt32BE(4)
      assert.equal(body[8], 8, 'bit depth'); assert.equal(body[12], 0, 'not interlaced')
      channels = { 2: 3, 6: 4 }[body[9]]
      assert.ok(channels, `colour type ${body[9]}`)
    }
    if (type === 'IDAT') data.push(body)
    at += 12 + length
  }
  const raw = inflateSync(Buffer.concat(data)), stride = width * channels
  const out = Buffer.alloc(height * stride)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]
    for (let x = 0; x < stride; x++) {
      const v = raw[y * (stride + 1) + 1 + x]
      const a = x >= channels ? out[y * stride + x - channels] : 0
      const b = y ? out[(y - 1) * stride + x] : 0
      const c = y && x >= channels ? out[(y - 1) * stride + x - channels] : 0
      const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c)
      const predictor = [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][filter]
      out[y * stride + x] = (v + predictor) & 255
    }
  }
  const hex = (x, y) => '#' + [...out.subarray(y * stride + x * channels, y * stride + x * channels + 3)].map(v => v.toString(16).padStart(2, '0')).join('')
  return { width, height, hex }
}

for (const site of sites) {
  const label = site.slice(root.length)
  test(`${label}: manifest icons and colours`, () => {
    const manifest = JSON.parse(readFileSync(join(site, 'manifest.webmanifest'), 'utf8'))
    assert.equal(manifest.background_color, lightPaint, 'background_color is the first-painted shell colour')
    assert.equal(manifest.theme_color, lightPaint, 'theme_color is the first-painted shell colour')
    const icons = manifest.icons.map(icon => [icon.src.replace(/^\//, ''), icon.sizes, icon.type, icon.purpose])
    assert.deepEqual(icons, [
      ['icon-192.png', '192x192', 'image/png', 'any'],
      ['icon-512.png', '512x512', 'image/png', 'any'],
      ['icon-512-maskable.png', '512x512', 'image/png', 'maskable'],
    ])
    for (const [file, sizes] of icons) {
      const png = decodePng(readFileSync(join(site, file)))
      assert.equal(`${png.width}x${png.height}`, sizes, `${file} is drawn at its declared size`)
    }
  })

  test(`${label}: the maskable icon is a small badge on the shell colour`, () => {
    const png = decodePng(readFileSync(join(site, 'icon-512-maskable.png')))
    // Every pixel outside the centre half is the background.
    let mark = 0
    for (let y = 0; y < png.height; y++) {
      for (let x = 0; x < png.width; x++) {
        const centre = Math.abs(x - 255.5) < 128 && Math.abs(y - 255.5) < 128
        if (png.hex(x, y) !== lightPaint) { assert.ok(centre, `${png.hex(x, y)} at ${x},${y} is outside the centre half`); mark++ }
      }
    }
    assert.ok(mark > 2000, 'the mark is drawn')
  })
}

test('index.html names the first-painted colours as the theme colour', () => {
  assert.match(shell, new RegExp(`<meta name="theme-color" media="\\(prefers-color-scheme: light\\)" content="${lightPaint}" />`))
  assert.match(shell, new RegExp(`<meta name="theme-color" media="\\(prefers-color-scheme: dark\\)" content="${darkPaint}" />`))
})
