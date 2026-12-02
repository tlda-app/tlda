// Every TeX document of a project has its own lookup, `<texBase>-lookup.json`,
// with local pages. The bare `lookup.json` is the server's alias for the first
// target only, so click-to-source on a second document's page read the first
// document's table at a global page number: the wrong file and line. The
// lookup is now every document's own table, merged on the canvas's page order.
import assert from 'node:assert/strict'
import test from 'node:test'
import { registerHooks } from 'node:module'

const stubs: Record<string, string> = {
  './useYjsSync': 'export const onReloadSignal = () => () => {}',
  './pageSource': 'export const documentBase = name => `/docs/${name}/`',
  './optionalJson': 'export const optionalJson = async resp => resp.ok ? resp.json() : null',
}
registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.endsWith('/src/synctexLookup.ts') && stubs[specifier]) {
    return { url: `data:text/javascript,${encodeURIComponent(stubs[specifier])}`, shortCircuit: true }
  }
  return next(specifier, context)
} })

const lookups: Record<string, unknown> = {
  // The bare alias is the first target's table.
  '/docs/paper/lookup.json': { meta: { texFile: 'main.tex', generated: '', totalLines: 40, inputFiles: ['sec.tex'] },
    lines: { 10: { page: 1, x: 0, y: 100, content: 'main ten' }, 'sec.tex:3': { page: 2, x: 0, y: 200, content: 'sec three' } } },
  '/docs/paper/main-lookup.json': { meta: { texFile: 'main.tex', generated: '', totalLines: 40, inputFiles: ['sec.tex'] },
    lines: { 10: { page: 1, x: 0, y: 100, content: 'main ten' }, 'sec.tex:3': { page: 2, x: 0, y: 200, content: 'sec three' } } },
  '/docs/paper/appendix-lookup.json': { meta: { texFile: 'revision/appendix.tex', generated: '', totalLines: 20 },
    lines: { 5: { page: 1, x: 0, y: 150, content: 'appendix five' } } },
}
const requested: string[] = []
globalThis.fetch = (async (url: string) => {
  requested.push(url)
  const body = lookups[url]
  return { ok: Boolean(body), json: async () => body } as Response
}) as typeof fetch

const { loadLookup, setTexLayout, clearLookupCache, getSourceAnchorStatic, resolveAnchorStatic, lookupLineEntry } = await import('../src/synctexLookup.ts')

test('a second document\'s page resolves in its own lookup, at its place in the column', async () => {
  setTexLayout('paper', [{ texBase: 'main', pages: 2 }, { texBase: 'appendix', pages: 1 }])
  const lookup = await loadLookup('paper')
  assert.deepEqual(requested.sort(), ['/docs/paper/appendix-lookup.json', '/docs/paper/main-lookup.json'])
  assert.equal(lookup!.lines['revision/appendix.tex:5'].page, 3, 'appendix page 1 is the column\'s page 3')
  assert.equal(lookup!.lines['main.tex:10'].page, 1)
  const anchor = await getSourceAnchorStatic('paper', 3, 0, 150)
  assert.equal(anchor!.file.replace(/^\.\//, ''), 'revision/appendix.tex')
  assert.equal(anchor!.line, 5)
  // An anchor written before (main file, bare key) still resolves.
  assert.deepEqual(await resolveAnchorStatic('paper', { file: 'main.tex', line: 10 }), { page: 1, x: 0, y: 100 })
  assert.deepEqual(await resolveAnchorStatic('paper', { file: 'revision/appendix.tex', line: 5 }), { page: 3, x: 0, y: 150 })
  // A "line 10" reference (docLinks) still finds the main file's line in the merged table.
  assert.equal(lookupLineEntry(lookup!, 10)?.page, 1)
  assert.equal(lookupLineEntry(lookup!, 5, 'revision/appendix.tex')?.page, 3)
})

test('a project with one document reads the bare lookup, as before', async () => {
  requested.length = 0
  clearLookupCache('paper')
  setTexLayout('paper', [{ texBase: 'main', pages: 2 }])
  const lookup = await loadLookup('paper')
  assert.deepEqual(requested, ['/docs/paper/lookup.json'])
  assert.equal(lookup!.lines['10'].page, 1)
})
