import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test, { after } from 'node:test'
import { JSDOM } from 'jsdom'

after(() => {
  setImmediate(() => process.exit(process.exitCode || 0))
})

const rawSetInterval = globalThis.setInterval
const rawSetTimeout = globalThis.setTimeout
globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
  const handle = rawSetInterval(...args)
  ;(handle as unknown as { unref?: () => void })?.unref?.()
  return handle
}) as typeof setInterval
globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
  const handle = rawSetTimeout(...args)
  ;(handle as unknown as { unref?: () => void })?.unref?.()
  return handle
}) as typeof setTimeout

registerHooks({
  load(url, context, next) {
    if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: '' }
    return next(url, context)
  },
})

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost:5176/' })
Object.assign(dom.window, {
  __TLDA_CONFIG__: {
    name: 'test',
    database: { http: 'https://example.test', ws: 'wss://example.test' },
    store: { http: 'https://example.test', ws: 'wss://example.test' },
    licenseKey: '',
    pages: 'store',
    basePath: '/',
  },
})
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  localStorage: dom.window.localStorage,
})

const { Vim } = await import('@replit/codemirror-vim')
const { parseDeckOutline } = await import('../shared/deck-outline.mjs')
const { customShapeSchemas } = await import('../shared/document-shape-schemas.mjs')
const { fleetDeckLibraryProps, fleetSourceEditorProps } = await import('../shared/shapes/fleet-panel-schema.mjs')
const {
  copyToClipboardAndVimRegister,
  extractSlideCopyItems,
  formatProvenanceAttr,
  stampCopiedDeckMaterial,
} = await import('../src/deckLibraryCopy')
const { FleetDeckLibraryShapeUtil } = await import('../src/shapes/FleetDeckLibraryShapeUtil')
const { FleetSourceEditorShapeUtil } = await import('../src/shapes/FleetSourceEditorShapeUtil')
const { FLEET_SHAPE_TYPES } = await import('../src/shapes/fleet-panel-registry')

test('stampCopiedDeckMaterial strips .library on whole slides, stamps provenance cleanly, and NEVER pollutes plain bullets/paragraphs', () => {
  const otherProv = formatProvenanceAttr(
    'chapter-bootstrap-slides',
    'conditioning-nov12',
    'a1b2c3d4e5f6',
  )
  assert.equal(otherProv, 'from=chapter-bootstrap-slides@a1b2c3d')

  const sameProv = formatProvenanceAttr(
    'conditioning-nov12',
    'conditioning-nov12',
    '9876543210ab',
  )
  assert.equal(sameProv, 'rev=9876543')

  // 1. Whole .library slide: strips .library and adds provenance inside {#id ...}
  const stampedSlide = stampCopiedDeckMaterial(
    '## Old Bootstrap Plot {#s-boot .library .smaller}\n\n- Key idea',
    'slide',
    otherProv,
  )
  assert.equal(
    stampedSlide,
    '## Old Bootstrap Plot {#s-boot .smaller from=chapter-bootstrap-slides@a1b2c3d}\n\n- Key idea\n',
  )
  assert.doesNotMatch(stampedSlide, /\.library\b/)
  assert.doesNotMatch(stampedSlide, /<!--/)

  // 2. Code chunk figure: stamps # provenance comment inside chunk after Quarto #| YAML options
  const stampedChunk = stampCopiedDeckMaterial(
    '```{r}\n#| label: fig-boot\nplot(x)\n```',
    'figure',
    otherProv,
  )
  assert.equal(
    stampedChunk,
    '```{r}\n#| label: fig-boot\n# provenance: from=chapter-bootstrap-slides@a1b2c3d\nplot(x)\n```\n',
  )

  // 3. Standalone Markdown image: stamps Pandoc {...} attribute immediately after ) with NO space
  const stampedImg = stampCopiedDeckMaterial('![Caption](figs/boot.png)', 'figure', sameProv)
  assert.equal(stampedImg, '![Caption](figs/boot.png){rev=9876543}')

  // 4. Fenced div (.notes / .discussion): stamps Pandoc {...} on opening fence
  const stampedNote = stampCopiedDeckMaterial(
    '::: {.discussion version="v3"}\nWalk through the confidence band.\n:::',
    'discussion',
    otherProv,
  )
  assert.equal(
    stampedNote,
    '::: {.discussion version="v3" from=chapter-bootstrap-slides@a1b2c3d}\nWalk through the confidence band.\n:::\n',
  )

  // 5. Plain bullet and plain paragraph: NO HTML comments and NO literal {from=...}
  const plainBullet = '- Conditional expectation $E[Y \\mid X]$ minimizes MSE'
  assert.equal(stampCopiedDeckMaterial(plainBullet, 'bullet', otherProv), plainBullet)
  assert.doesNotMatch(stampCopiedDeckMaterial(plainBullet, 'bullet', otherProv), /<!--|\{from=/)

  const plainPara = 'We estimate the variance via plug-in residuals.'
  assert.equal(stampCopiedDeckMaterial(plainPara, 'paragraph', otherProv), plainPara)
})

test('extractSlideCopyItems extracts whole slide, beats, and .discussion version-tagged note blocks', () => {
  const qmd = [
    '# Park {.library}',
    '',
    '## Variance Decomposition {#s-var .library}',
    '',
    '- Total law: $\\operatorname{Var}(Y) = E[\\operatorname{Var}(Y\\mid X)] + \\operatorname{Var}(E[Y\\mid X])$',
    '',
    '```{r}',
    'plot(1:10)',
    '```',
    '',
    '::: {.notes}',
    '::: {.discussion version="oct14"}',
    'Emphasize orthogonal projection.',
    ':::',
    ':::',
  ].join('\n')

  const outline = parseDeckOutline({ source: qmd })
  assert.equal(outline.librarySlides.length, 1)
  const slide = outline.librarySlides[0]
  const extracted = extractSlideCopyItems(qmd, slide)

  assert.match(extracted.wholeSlideRaw, /^## Variance Decomposition \{#s-var \.library\}/)
  assert.equal(extracted.blocks.some(b => b.kind === 'bullet'), true)
  assert.equal(extracted.blocks.some(b => b.kind === 'figure'), true)
  assert.equal(extracted.notes.length, 1)
  assert.equal(extracted.notes[0].kind, 'discussion')
  assert.equal(extracted.notes[0].version, 'oct14')
})

test('copyToClipboardAndVimRegister writes to BOTH system clipboard and CodeMirror Vim unnamed yank register', async () => {
  let clipboardText = ''
  const origNavigator = globalThis.navigator
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      clipboard: {
        writeText: async (t: string) => {
          clipboardText = t
        },
      },
    },
  })

  try {
    const payload = '## Copied Slide {#s-copy from=deck@1234567}\n\n- Point one\n'
    await copyToClipboardAndVimRegister(payload)
    assert.equal(clipboardText, payload)

    const unnamed = Vim.getRegisterController().getRegister('')
    assert.equal(unnamed.toString(), payload)
  } finally {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: origNavigator,
    })
  }
})

test('fleet-deck-library schema and fleet-source-editor schema preserve exact sync parity', () => {
  assert.equal(FLEET_SHAPE_TYPES.has('fleet-deck-library'), true)
  assert.equal(customShapeSchemas['fleet-deck-library'].props, fleetDeckLibraryProps)
  assert.equal(FleetDeckLibraryShapeUtil.props, fleetDeckLibraryProps)

  // fleetSourceEditorProps MUST remain untouched so existing synced source editors never conflict
  assert.deepEqual(Object.keys(fleetSourceEditorProps).sort(), [
    'deviceId',
    'file',
    'h',
    'line',
    'title',
    'userId',
    'w',
  ])
  assert.equal(FleetSourceEditorShapeUtil.props, fleetSourceEditorProps)
  dom.window.close()
})
