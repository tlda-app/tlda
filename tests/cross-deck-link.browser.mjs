// A link from one deck of a course to another, in the real app.
//
// A disposable course, a one-chapter book written here, with two decks,
// scaffolded as `tlda classroom new deck` scaffolds them and landed on the
// course's main (a deck joins the book on landing, as a chapter does). The
// unified server builds the three projects through its own pipeline: the two
// decks and the course book whose slides profile lists them. The browser opens
// the links deck as a reader does and follows each link.
//
// What the reader must see is checked on the screen: the named slide's box
// covers the middle of the view, the target deck is what the pointer hits
// there, and Reveal is on that slide and fragment.
//
// Needs the built app (dist/) and Quarto on PATH.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import net from 'node:net'
import { chromium } from 'playwright'
import { scaffoldCourseItem } from '../cli/lib/classroom-new.mjs'

const ROOT = join(import.meta.dirname, '..')

const SLIDES_PROFILE = `project:
  type: default
  render: []
`
const PLOT_BODY = `
## A plot {#plot-slide}

The plot slide.

## Three steps {#fragment-slide}

::: {.incremental}
- First step
- Second step
- Third step
:::

## Fragments by class {#fragment-class-slide}

::: {.fragment}
Shown on the first advance.
:::
`
const LINKS_BODY = `
## Links to the other deck {#links-slide}

- [The plot slide](block3-plot.html#/plot-slide)
- [The fragment slide](block3-plot.html#/fragment-slide)
- [The second step](block3-plot.html#/fragment-slide:frame-2)

## A link with no target {#control-slide}

- [No such slide](block3-plot.html#/no-such-slide)
`

function git(dir, ...args) {
  return execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' })
}

/** The course, with both deck items landed on main. */
function seedCourse(dir) {
  const course = join(dir, 'course')
  mkdirSync(course)
  writeFileSync(join(course, '_quarto.yml'), 'project:\n  type: book\nbook:\n  title: Block 3 course\n  chapters:\n    - index.qmd\n')
  writeFileSync(join(course, 'index.qmd'), '---\ntitle: Block 3 course\n---\n\nThe course index.\n')
  writeFileSync(join(course, '_quarto-slides.yml'), SLIDES_PROFILE)
  mkdirSync(join(course, '_extensions/tlda'), { recursive: true })
  cpSync(join(ROOT, 'extensions/tlda-revealjs/_extensions/tlda'), join(course, '_extensions/tlda/tlda'), { recursive: true })
  git(course, 'init', '-q', '-b', 'main')
  git(course, 'add', '-A')
  git(course, 'commit', '-qm', 'seed')
  for (const [name, body] of [['block3-plot', PLOT_BODY], ['block3-links', LINKS_BODY]]) {
    const item = scaffoldCourseItem({ courseDir: course, kind: 'deck', name, scheduling: 'unscheduled' })
    appendFileSync(join(item.worktree, item.path), body)
    git(item.worktree, 'commit', '-qam', `${name} body`)
  }
  // Landing both: each scaffold added its deck to the same render list, so the
  // second merge meets the first there, and the landed list holds both.
  git(course, 'merge', '-q', '--no-edit', 'tlda/block3-plot')
  try { git(course, 'merge', '-q', '--no-edit', 'tlda/block3-links') } catch {
    assert.equal(git(course, 'diff', '--name-only', '--diff-filter=U').trim(), '_quarto-slides.yml')
    writeFileSync(join(course, '_quarto-slides.yml'), SLIDES_PROFILE.replace('render: []', 'render: [ decks/block3-plot.qmd, decks/block3-links.qmd ]'))
    git(course, 'add', '_quarto-slides.yml')
    git(course, 'commit', '-q', '--no-edit')
  }
  return course
}

async function unusedPort() {
  return new Promise(resolve => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

async function startServer(cleanups, dir) {
  const port = await unusedPort()
  // The page's database and store are this server, so the reader logs into its
  // fleet and their workspace layout, with its document view, is on the page.
  const config = join(dir, 'config')
  mkdirSync(config)
  writeFileSync(join(config, 'server.yaml'), '{}\n')
  writeFileSync(join(config, 'daemon.yaml'), ['environments:', '  default: local', '  values:', '    local:',
    `      database: http://127.0.0.1:${port}`, `      store: http://127.0.0.1:${port}`, '      licenseKey: ""', ''].join('\n'))
  const child = spawn(process.execPath, ['server/unified-server.mjs', '--i-am-tlda-cli'], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      // Plain HTTP whatever certificate the host holds (as dd473cdcf): these paths never exist.
      TLDA_TLS_CERT: join(dir, 'no-tls', 'cert.pem'), TLDA_TLS_KEY: join(dir, 'no-tls', 'key.pem'),
      PROJECTS_DIR: join(dir, 'projects'),
      TLDA_FLEET_DB: join(dir, 'fleet.db'),
      TLDA_SOURCE_BINDING_REGISTRY_PATH: join(dir, 'bindings.json'),
      TLDA_DEV_SERVER: '1',
      TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1',
      TLDA_CONFIG_DIR: config,
      TLDA_ENV: 'local',
      TLDA_FLEET_SERVER: `http://127.0.0.1:${port}`,
      TLDA_SELF_BASE_URL: `http://127.0.0.1:${port}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  cleanups.push(() => new Promise(resolve => { if (child.exitCode != null) return resolve(); child.once('exit', resolve); child.kill('SIGTERM') }))
  for (const deadline = Date.now() + 90_000; !output.includes('Unified server running');) {
    if (child.exitCode != null || Date.now() > deadline) throw new Error(`server did not start: ${output.slice(-3000)}`)
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  return { base: `http://127.0.0.1:${port}`, output: () => output }
}

/** A project from a checkout's tracked files, submitted and built by the server. */
async function createProject(base, name, mainFile, checkout, output) {
  const call = async (method, path, body) => {
    const reply = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) })
    return { status: reply.status, text: await reply.text() }
  }
  const commit = git(checkout, 'rev-parse', 'HEAD').trim()
  const paths = git(checkout, 'ls-tree', '-r', '-z', '--name-only', commit).split('\0').filter(Boolean)
  const files = paths.map(path => ({ path, encoding: 'base64', content: execFileSync('git', ['-C', checkout, 'show', `${commit}:${path}`]).toString('base64') }))
  const created = await call('POST', '/api/projects', { name, title: name, mainFile, format: 'qmd' })
  assert.equal(created.status, 201, `${name}: ${created.text}`)
  const pushed = await call('POST', `/api/projects/${encodeURIComponent(name)}/source-room/files`, { sourceManifest: paths, expectedRevision: null, files, editedBy: 'cross-deck-test' })
  assert.equal(pushed.status, 202, `${name}: ${pushed.text}`)
  for (const deadline = Date.now() + 300_000; Date.now() < deadline; await new Promise(resolve => setTimeout(resolve, 500))) {
    const status = JSON.parse((await call('GET', `/api/projects/${encodeURIComponent(name)}`)).text).buildStatus
    if (status === 'success') return
    if (status === 'failed' || status === 'error') throw new Error(`${name} build ${status}: ${output().slice(-3000)}`)
  }
  throw new Error(`${name} did not build in 300 s: ${output().slice(-3000)}`)
}

/**
 * What the reader sees of the target deck, measured on the screen: where the
 * named slide is, whether the target is what the pointer hits across it, and
 * Reveal's position. Null fields mean the deck is not there to measure.
 */
async function seen(page, slideId, deck = 'block3-plot') {
  const frame = page.frames().find(f => f.url().includes(`/docs/${deck}/`))
  const inFrame = frame ? await frame.evaluate(id => {
    const section = document.getElementById(id)
    const box = section?.getBoundingClientRect()
    const reveal = window.Reveal
    return {
      url: location.pathname + location.search,
      box: box && box.width > 0 && box.height > 0 ? [box.left, box.top, box.right, box.bottom] : null,
      frameSize: [innerWidth, innerHeight],
      indices: reveal?.getIndices?.() ?? null,
      current: reveal?.getCurrentSlide?.()?.id ?? null,
    }
  }, slideId).catch(error => ({ error: error.message })) : null
  const onPage = await page.evaluate(({ src, box, frameSize }) => {
    const docviews = document.querySelectorAll('.fleet-docview').length
    const iframe = [...document.querySelectorAll('iframe')].find(f => (f.getAttribute('src') || '').includes(src))
    const shape = iframe?.closest('.tl-shape')
    if (!iframe || !box) return { shape: shape?.dataset.shapeId ?? null, slide: null, hits: [], docviews }
    const frameRect = iframe.getBoundingClientRect()
    const sx = frameRect.width / frameSize[0], sy = frameRect.height / frameSize[1]
    const slide = [frameRect.left + box[0] * sx, frameRect.top + box[1] * sy, frameRect.left + box[2] * sx, frameRect.top + box[3] * sy]
    const visible = [Math.max(slide[0], 0), Math.max(slide[1], 0), Math.min(slide[2], innerWidth), Math.min(slide[3], innerHeight)]
    const hits = [[0.5, 0.5], [0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]].map(([fx, fy]) =>
      document.elementFromPoint(visible[0] + (visible[2] - visible[0]) * fx, visible[1] + (visible[3] - visible[1]) * fy)?.closest('.tl-shape')?.dataset.shapeId ?? null)
    return { shape: shape?.dataset.shapeId ?? null, slide: slide.map(Math.round), view: [innerWidth, innerHeight], hits, docviews }
  }, { src: `/docs/${deck}/`, box: inFrame?.box ?? null, frameSize: inFrame?.frameSize ?? [1, 1] })
  return { ...inFrame, ...onPage }
}

/** The named slide covers the middle of the view and the target deck is what the reader sees across it. */
function inView(state) {
  if (!state.slide || !state.shape) return false
  const [cx, cy] = [state.view[0] / 2, state.view[1] / 2]
  const [l, t, r, b] = state.slide
  return l <= cx && cx <= r && t <= cy && cy <= b && state.hits.length > 0 && state.hits.every(id => id === state.shape)
}

test('a link from one deck to another brings the other deck forward, on the named slide and fragment', { timeout: 900_000 }, async t => {
  try { execFileSync('quarto', ['--version']) } catch (error) { throw new Error(`this test renders decks with Quarto, and quarto is not on PATH: ${error.message}`) }
  const dir = mkdtempSync(join(tmpdir(), 'tlda-cross-deck-'))
  // Node runs after-hooks in the order they were added; the directory goes
  // last, once the server writing into it has exited.
  const cleanups = []
  t.after(async () => { for (const cleanup of cleanups.reverse()) await cleanup() })
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const course = seedCourse(dir)
  const { base, output } = await startServer(cleanups, dir)
  await createProject(base, 'block3-plot', 'decks/block3-plot.qmd', join(course, '_projects/block3-plot'), output)
  await createProject(base, 'block3-links', 'decks/block3-links.qmd', join(course, '_projects/block3-links'), output)
  await createProject(base, 'block3-course', 'index.qmd', course, output)
  const books = await (await fetch(`${base}/api/projects/book-collections`)).json()
  assert.deepEqual(books.collections.find(c => c.owner === 'block3-course')?.decks?.map(d => [d.name, d.state]),
    [['block3-plot', 'linked'], ['block3-links', 'linked']], JSON.stringify(books))

  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  cleanups.push(() => browser.close())
  const LINKS = {
    plot: { link: 'The plot slide', slide: 'plot-slide', outline: 'Links to the other deck', fragment: undefined },
    // A slide link shows the slide before its first fragment; frame n shows n - 1 fragments.
    fragment: { link: 'The fragment slide', slide: 'fragment-slide', outline: 'Links to the other deck', fragment: -1 },
    step: { link: 'The second step', slide: 'fragment-slide', outline: 'Links to the other deck', fragment: 0 },
    missing: { link: 'No such slide', slide: 'title-slide', outline: 'A link with no target', fragment: undefined, missing: 'no-such-slide' },
  }
  /** The app's Back, which is in the table of contents. */
  async function back(page) {
    const open = page.getByRole('button', { name: 'Open table of contents' })
    if (await open.count() && await open.first().isVisible()) await open.first().click()
    await page.getByRole('button', { name: 'Back to the previous document' }).click()
  }
  /** Open the links deck on `page`, follow one link, and check what the reader then sees. */
  // `load` opens the links deck's page first; without it the reader followed a
  // link from it on this page, and goes back to it with the app's Back.
  async function followLink(page, { link, slide, outline, fragment, missing }, { load = true, query = '' } = {}) {
    const linksFrame = () => page.frames().find(f => f.url().includes('/docs/block3-links/'))
    if (!load) await back(page)
    if (load) {
      // No pw=1: in automation mode the page leaves out the reader's fleet
      // workspace, and with it the document view a link can peek into.
      await page.goto(`${base}/?project=block3-links&name=Reviewer${query}`)
      for (const deadline = Date.now() + 60_000; !linksFrame() && Date.now() < deadline;) await page.waitForTimeout(250)
      assert.ok(linksFrame(), 'the links deck opens')
      await linksFrame().locator('a', { hasText: link }).first().waitFor({ state: 'attached', timeout: 30_000 })
    }
    // The outline takes the camera to the links slide; the links deck is drawn
    // again once the camera is back on it.
    await page.locator('[aria-label="Slide outline"] [data-outline-kind="slide"]', { hasText: outline }).first().click()
    for (const deadline = Date.now() + 20_000; !linksFrame() && Date.now() < deadline;) await page.waitForTimeout(250)
    assert.ok(linksFrame(), `the links deck is drawn after the outline takes the camera to it: ${JSON.stringify(page.frames().map(f => f.url()))}`)
    await page.waitForTimeout(1000)
    await linksFrame().locator('a', { hasText: link }).first().click()
    // The message shows for 4.5 s; it is read while it is up.
    const messages = new Set()
    let state = null
    for (const deadline = Date.now() + 20_000; Date.now() < deadline; await page.waitForTimeout(200)) {
      for (const text of await page.locator('[role="status"]').allInnerTexts().catch(() => [])) if (/Link target not found/.test(text)) messages.add(text.trim())
      state = await seen(page, slide)
      if (inView(state) && state.current === slide
        && (fragment === undefined || state.indices?.f === fragment) && (!missing || messages.size)) break
    }
    const measured = JSON.stringify({ link, state, messages: [...messages] })
    // The reader's workspace is on the page, document view included: the
    // case a link must not peek into.
    assert.ok(state?.docviews > 0, `the reader's document view is on the page: ${measured}`)
    assert.ok(state?.url?.includes('_tldaDeck=1'), `block3-plot opened as a deck: ${measured}`)
    assert.ok(inView(state), `the ${slide} slide covers the middle of the view and block3-plot is what is seen across it: ${measured}`)
    assert.equal(state.current, slide, `Reveal is on ${slide}: ${measured}`)
    if (fragment !== undefined) assert.equal(state.indices?.f, fragment, `Reveal is at fragment ${fragment}: ${measured}`)
    if (missing) {
      assert.equal(state.indices?.h, 0, `the deck opens at its start: ${measured}`)
      assert.ok([...messages].some(text => text.startsWith(`Link target not found: block3-plot.html#/${missing}`)), `the reader is told: ${measured}`)
    } else {
      assert.deepEqual([...messages], [], `no "not found" message: ${measured}`)
    }
  }
  for (const spec of Object.values(LINKS)) {
    await t.test(`"${spec.link}" opens block3-plot on ${spec.slide}`, async () => {
      const page = await (await browser.newContext({ viewport: { width: 1600, height: 1000 } })).newPage()
      await followLink(page, spec)
      await page.context().close()
    })
  }
  // The deck is already open, on another slide, when the link to a missing
  // slide is followed: it still goes back to its start.
  await t.test('after "The plot slide" and "The fragment slide", "No such slide" opens block3-plot at its start', async () => {
    const page = await (await browser.newContext({ viewport: { width: 1600, height: 1000 } })).newPage()
    await followLink(page, LINKS.plot)
    await followLink(page, LINKS.fragment, { load: false })
    await followLink(page, LINKS.missing, { load: false })
    await page.context().close()
  })
  /** Reveal's place in one deck's frame, or null when that deck is not drawn. */
  function reveal(page, deck) {
    const frame = page.frames().find(f => f.url().includes(`/docs/${deck}/`))
    return frame ? frame.evaluate(() => ({ id: window.Reveal?.getCurrentSlide?.()?.id ?? null, ...window.Reveal?.getIndices?.() })).catch(error => ({ error: error.message })) : null
  }
  /** After `step`, block3-plot is on fragment-slide and in view, and the links deck has not moved. */
  async function stepsPlot(page, step, how) {
    const linksBefore = await reveal(page, 'block3-links')
    await step()
    let state = null
    for (const deadline = Date.now() + 10_000; Date.now() < deadline; await page.waitForTimeout(200)) {
      state = await seen(page, 'fragment-slide')
      if (state.current === 'fragment-slide' && inView(state)) break
    }
    // Let anything still moving settle before reading it as where the step left the reader.
    await page.waitForTimeout(1000)
    state = await seen(page, 'fragment-slide')
    const focus = await page.evaluate(() => document.activeElement?.tagName === 'IFRAME' ? document.activeElement.getAttribute('src') : document.activeElement?.tagName)
    const measured = JSON.stringify({ state, focus, linksBefore, linksAfter: await reveal(page, 'block3-links') })
    assert.equal(state.current, 'fragment-slide', `${how} moves block3-plot from plot-slide to fragment-slide: ${measured}`)
    assert.ok(inView(state), `block3-plot stays in view, on fragment-slide: ${measured}`)
    if (linksBefore) assert.deepEqual(await reveal(page, 'block3-links'), linksBefore, `the links deck does not move: ${measured}`)
  }
  /** Back puts links-slide in view, and the camera then stays where Back put it. */
  async function backToLinks(page) {
    await back(page)
    let links = null
    for (const deadline = Date.now() + 20_000; Date.now() < deadline; await page.waitForTimeout(200)) {
      links = await seen(page, 'links-slide', 'block3-links')
      if (inView(links)) break
    }
    // Read after the links deck's own controls are back, which is when a camera move would come.
    await page.waitForTimeout(1000)
    links = await seen(page, 'links-slide', 'block3-links')
    const control = await seen(page, 'control-slide', 'block3-links')
    assert.ok(inView(links), `Back puts the links deck in view on links-slide: ${JSON.stringify({ links, control })}`)
    const settled = []
    for (let i = 0; i < 15; i++, await page.waitForTimeout(200)) settled.push((await seen(page, 'links-slide', 'block3-links')).slide)
    const drift = Math.max(...settled.map(box => box ? Math.max(...box.map((v, j) => Math.abs(v - settled[0][j]))) : Infinity))
    assert.ok(drift <= 2, `the camera does not move after Back: links-slide on screen over 3 s ${JSON.stringify(settled)}`)
  }
  const advanceButton = page => page.locator('.slides-nav-cluster .slides-nav-button--next')
  // The controls read the slide in view 100 ms after the camera stops; a step
  // inside that window goes from the slide before it, on any deck. That lag is
  // known and is not what these steps test, so they wait for the controls to
  // show plot-slide, 3 of 5.
  async function controlsOnPlotSlide(page) {
    // "3 / 5" exactly: a bare "3 /" also matches the links deck's own "3 / 4",
    // which let the step go before the controls had moved to block3-plot.
    await page.waitForFunction(() => /^\s*3\s*\/\s*5\s*$/.test(document.querySelector('.slides-nav-counter')?.textContent ?? ''), null, { timeout: 10_000 })
      .catch(async () => assert.fail(`the controls show plot-slide, 3 of 5: ${await page.locator('.slides-nav-counter').allInnerTexts()}`))
  }

  // The presenter controls drive the deck on screen: after the link, the deck
  // it brought forward; after Back, the links deck again.
  await t.test('Advance moves the deck a link brought forward, and after Back moves the links deck', async () => {
    const page = await (await browser.newContext({ viewport: { width: 1600, height: 1000 } })).newPage()
    await followLink(page, LINKS.plot)
    await controlsOnPlotSlide(page)
    await stepsPlot(page, () => advanceButton(page).click(), 'Advance')
    await backToLinks(page)

    const plotBefore = await reveal(page, 'block3-plot')
    await advanceButton(page).click()
    let linksAfter = null
    for (const deadline = Date.now() + 10_000; Date.now() < deadline; await page.waitForTimeout(200)) {
      linksAfter = await reveal(page, 'block3-links')
      if (linksAfter?.id && linksAfter.id !== 'links-slide') break
    }
    const measured = JSON.stringify({ linksAfter, plotBefore, plotAfter: await reveal(page, 'block3-plot') })
    assert.equal(linksAfter?.id, 'control-slide', `after Back, Advance moves the links deck to its next slide: ${measured}`)
    if (plotBefore) assert.deepEqual(await reveal(page, 'block3-plot'), plotBefore, `block3-plot does not move: ${measured}`)
    await page.context().close()
  })
  // A presenter's clicker sends keys. Nothing is clicked between the link and
  // the key, so the key goes wherever the link click left the focus.
  await t.test('a key after the link, with no other click, steps the deck the link brought forward', async () => {
    const page = await (await browser.newContext({ viewport: { width: 1600, height: 1000 } })).newPage()
    await followLink(page, LINKS.plot)
    await controlsOnPlotSlide(page)
    await stepsPlot(page, () => page.keyboard.press('ArrowRight'), 'ArrowRight')
    await page.context().close()
  })
  // The linked deck is locked, so the reader does not drag it; the app moves it
  // when it parks it again, unlocking it for the move as here. A move keeps
  // its controls and loads nothing again, and Advance then steps it where it
  // now is.
  await t.test('moving the linked deck keeps its controls and reloads nothing', async () => {
    const page = await (await browser.newContext({ viewport: { width: 1600, height: 1000 } })).newPage()
    await followLink(page, LINKS.plot)
    const pageInfoLoads = []
    page.on('request', request => { if (request.url().includes('/docs/block3-plot/') && request.url().includes('page-info.json')) pageInfoLoads.push(request.url()) })
    // The outline lists the slides of the deck the controls drive.
    const outlineDeck = () => page.evaluate(() => {
      const text = document.querySelector('[aria-label="Slide outline"]')?.textContent ?? ''
      return /A plot/.test(text) ? 'block3-plot' : /Links to the other deck/.test(text) ? 'block3-links' : null
    })
    const shapeId = (await seen(page, 'plot-slide')).shape
    assert.ok(shapeId, 'the linked deck is on the page')
    const xAt = () => page.evaluate(id => window.__tldraw_editor__.getShape(id)?.x, shapeId)
    const startX = await xAt()
    const drivers = []
    for (let i = 1; i <= 20; i++) {
      await page.evaluate(({ id }) => {
        const editor = window.__tldraw_editor__
        const shape = editor.getShape(id)
        editor.updateShape({ id, type: shape.type, isLocked: false })
        editor.updateShape({ id, type: shape.type, x: shape.x + 10, y: shape.y })
        editor.updateShape({ id, type: shape.type, isLocked: shape.isLocked })
      }, { id: shapeId })
      await page.waitForTimeout(50)
      drivers.push(await outlineDeck())
    }
    await page.waitForTimeout(1000)
    drivers.push(await outlineDeck())
    const measured = JSON.stringify({ moved: (await xAt()) - startX, pageInfoLoads: pageInfoLoads.length, drivers })
    assert.equal((await xAt()) - startX, 200, `the deck moved by 200: ${measured}`)
    assert.equal(pageInfoLoads.length, 0, `moving the deck loads its page-info.json again: ${measured}`)
    assert.ok(drivers.every(deck => deck === 'block3-plot'), `the controls stay on block3-plot while it moves: ${measured}`)
    await controlsOnPlotSlide(page)
    await stepsPlot(page, () => advanceButton(page).click(), 'Advance after the move')
    await page.context().close()
  })
  // ?slide=N names where the deck lands when the page loads. Coming back to the
  // deck later in the same page is not a landing: Back keeps its place.
  await t.test('with ?slide= in the address, Back after a link keeps links-slide in view', async () => {
    const page = await (await browser.newContext({ viewport: { width: 1600, height: 1000 } })).newPage()
    // ?slide is 1-based; slide 4 is control-slide. followLink then goes to links-slide by the outline.
    await followLink(page, LINKS.plot, { query: '&slide=4' })
    await backToLinks(page)
    await page.context().close()
  })
})
