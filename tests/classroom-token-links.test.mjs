import test from 'node:test'
import assert from 'node:assert/strict'
import { carryClassroomTokenOnRelativeLinks } from '../server/lib/classroom-token-links.mjs'

// A handed-in page opened with ?classroomToken= inside the course site's frame:
// its own relative assets are refused unless they carry the same token.

const T = 'abc123'

test('relative stylesheet, script and figure links carry the token', () => {
  const html = '<link href="hw_files/libs/bootstrap.min.css" rel="stylesheet"><script src="hw_files/libs/quarto.js"></script><img src="hw_files/figure-html/p-1.png">'
  const out = carryClassroomTokenOnRelativeLinks(html, T)
  assert.match(out, /href="hw_files\/libs\/bootstrap\.min\.css\?classroomToken=abc123"/)
  assert.match(out, /src="hw_files\/libs\/quarto\.js\?classroomToken=abc123"/)
  assert.match(out, /src="hw_files\/figure-html\/p-1\.png\?classroomToken=abc123"/)
})

test('absolute, root, fragment and data links are left alone', () => {
  for (const link of ['https://cdn.jsdelivr.net/x.js', '//cdn.example/x.js', '/docs/x.css', '#ans-1', 'data:image/png;base64,AA', 'mailto:a@b', '?x=1']) {
    assert.equal(carryClassroomTokenOnRelativeLinks(`<a href="${link}">`, T), `<a href="${link}">`)
  }
})

test('an existing query and fragment are kept, and a link is never tokened twice', () => {
  assert.equal(carryClassroomTokenOnRelativeLinks("<a href='a.html?x=1#s'>", T), "<a href='a.html?x=1&classroomToken=abc123#s'>")
  const once = carryClassroomTokenOnRelativeLinks('<img src="a.png">', T)
  assert.equal(carryClassroomTokenOnRelativeLinks(once, T), once)
})

test('no token, no change', () => {
  assert.equal(carryClassroomTokenOnRelativeLinks('<img src="a.png">', ''), '<img src="a.png">')
})

test("relative module imports in a page script carry the token; packages and absolute URLs do not", async () => {
  const { carryClassroomTokenOnRelativeImports } = await import('../server/lib/classroom-token-links.mjs')
  const js = 'import * as tabsets from "./tabsets/tabsets.js";\nimport x from "pkg";\nconst y = import(\'../a.js\');\nimport "https://cdn.example/z.js";'
  const out = carryClassroomTokenOnRelativeImports(js, T)
  assert.match(out, /from "\.\/tabsets\/tabsets\.js\?classroomToken=abc123"/)
  assert.match(out, /import\('\.\.\/a\.js\?classroomToken=abc123'\)/)
  assert.match(out, /from "pkg"/)
  assert.match(out, /import "https:\/\/cdn\.example\/z\.js"/)
})

test("a stylesheet's relative fonts and imports carry the token; data URIs and absolute URLs do not", async () => {
  const { carryClassroomTokenInStylesheet } = await import('../server/lib/classroom-token-links.mjs')
  const css = '@font-face{src:url("./fonts/bootstrap-icons.woff2?dd67") format("woff2"),url(fonts/b.woff)}\n@import "more.css";\n.a{background:url(data:image/png;base64,AA)}\n.b{background:url(https://cdn.example/x.png)}'
  const out = carryClassroomTokenInStylesheet(css, T)
  assert.match(out, /url\("\.\/fonts\/bootstrap-icons\.woff2\?dd67&classroomToken=abc123"\)/)
  assert.match(out, /url\(fonts\/b\.woff\?classroomToken=abc123\)/)
  assert.match(out, /@import "more\.css\?classroomToken=abc123"/)
  assert.match(out, /url\(data:image\/png;base64,AA\)/)
  assert.match(out, /url\(https:\/\/cdn\.example\/x\.png\)/)
})
