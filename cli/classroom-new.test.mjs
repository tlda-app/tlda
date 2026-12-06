import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createServer as createSocketServer } from 'node:net'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { daemonLifecycleSocketPath } from '../shared/daemon-socket-path.mjs'

const require = createRequire(import.meta.url)
const { classroomSubmissionMetadata } = require('../extensions/tlda-classroom-positron/src/classroom-upload.js')

const HERE = dirname(fileURLToPath(import.meta.url))
const CLI = join(HERE, 'tlda.mjs')
// The course's own files, copied verbatim: its _quarto.yml, bin/schedule.json
// and generator, and some of its chapters and homework.
const COURSE = join(HERE, '..', 'server', 'lib', 'fixtures', 'course-release')

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' })

// A clone of the course, as an author has it: course main checked out in the
// canonical checkout, item projects under its _projects/.
function courseClone(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tlda-classroom-new-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const origin = join(root, 'origin')
  cpSync(COURSE, origin, { recursive: true })
  git(origin, 'init', '-q', '-b', 'main')
  git(origin, 'add', '-A')
  git(origin, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'course')
  const course = join(root, 'course')
  execFileSync('git', ['clone', '-q', origin, course])
  git(course, 'config', 'user.name', 'Author')
  git(course, 'config', 'user.email', 'author@example.com')
  return { root, course }
}

// The link transport: an HTTP server for /api/projects and the daemon's
// lifecycle socket. Both record what the command asked for.
async function transport(t, root) {
  const projects = new Map()
  const calls = []
  const http = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      calls.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : null })
      const name = decodeURIComponent(req.url.match(/^\/api\/projects\/([^/?]+)/)?.[1] || '')
      res.setHeader('content-type', 'application/json')
      if (req.method === 'GET' && name) {
        if (!projects.has(name)) { res.statusCode = 404; res.end('{"error":"not found"}'); return }
        res.end(JSON.stringify(projects.get(name)))
        return
      }
      if (req.method === 'POST' && req.url === '/api/projects') {
        const project = JSON.parse(body)
        projects.set(project.name, project)
        res.end(JSON.stringify(project))
        return
      }
      res.statusCode = 400
      res.end('{"error":"unexpected"}')
    })
  })
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve))
  const configDir = join(root, 'config')
  mkdirSync(configDir, { recursive: true })
  const childEnv = { ...process.env, TLDA_CONFIG_DIR: configDir, TLDA_DEV_CLI: '' }
  delete childEnv.TLDA_ENV
  delete childEnv.TLDA_SERVER
  delete childEnv.TLDA_TOKEN
  delete childEnv.TLDA_CONFIG
  execFileSync(process.execPath, [CLI, 'config', 'init'], { env: childEnv, stdio: 'ignore' })
  const environment = execFileSync(process.execPath, ['-e', "import('../shared/config.mjs').then(m => process.stdout.write(m.getActiveEnvName()))"],
    { cwd: HERE, env: childEnv, encoding: 'utf8' })
  const socketPath = daemonLifecycleSocketPath(configDir, environment)
  mkdirSync(dirname(socketPath), { recursive: true })
  rmSync(socketPath, { force: true })
  const daemon = createSocketServer(socket => {
    let body = ''
    socket.on('data', chunk => { body += chunk })
    socket.on('end', () => {
      const request = JSON.parse(body)
      calls.push({ daemon: request.op, params: request.params })
      socket.end(`${JSON.stringify({ ok: true, result: { linked: true } })}\n`)
    })
  })
  await new Promise(resolve => daemon.listen(socketPath, resolve))
  t.after(() => { http.closeAllConnections?.(); http.close(); daemon.close(); rmSync(socketPath, { force: true }) })
  return { server: `http://127.0.0.1:${http.address().port}`, configDir, projects, calls }
}

function run(cwd, link, ...args) {
  return new Promise(resolve => {
    const env = { ...process.env, TLDA_CONFIG_DIR: link.configDir, TLDA_DEV_CLI: '' }
    delete env.TLDA_ENV
    delete env.TLDA_SERVER
    delete env.TLDA_TOKEN
    delete env.TLDA_CONFIG
    const child = spawn(process.execPath, [CLI, 'classroom', 'new', ...args, '--server', link.server], {
      cwd, env,
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('close', code => resolve({ code, stdout, stderr }))
  })
}

function assertCanonicalItem(course, link, { kind, name, path, frontMatter }) {
  const worktree = join(course, '_projects', name)
  assert.equal(readFileSync(join(worktree, path), 'utf8'), frontMatter)
  assert.match(git(worktree, 'branch', '--show-current'), new RegExp(`^tlda/${name}\\n$`))
  // One commit on tlda/<name>, on top of course main, touching only the item.
  assert.equal(git(course, 'rev-parse', `tlda/${name}~1`), git(course, 'rev-parse', 'main'))
  assert.equal(git(course, 'diff', '--name-only', 'main', `tlda/${name}`), `${path}\n`)
  assert.equal(git(worktree, 'status', '--porcelain'), '')
  // No drifted config copy and no math setup of its own: the course supplies both.
  assert.equal(git(course, 'ls-tree', '-r', '--name-only', `tlda/${name}`).split('\n').filter(file => /_quarto\.ya?ml$/.test(file)).join(','), '_quarto.yml')
  assert.doesNotMatch(frontMatter, /mathjax|html-math-method|include-in-header/i)
  assert.deepEqual(link.projects.get(name), { name, title: link.projects.get(name).title, format: 'qmd', mainFile: path })
  const linkCall = link.calls.find(call => call.daemon === 'project-source-link' && call.params.project === name)
  assert.equal(linkCall.params.sourceDir, worktree)
  assert.deepEqual(linkCall.params.documentRoots, [path])
  assert.equal(kind in { deck: 1, chapter: 1, homework: 1 }, true)
}

test('classroom new deck, chapter and homework each scaffold a canonical scheduled project', async t => {
  const { root, course } = courseClone(t)
  const link = await transport(t, root)

  const deck = await run(course, link, 'deck', 'chapter-sampling-slides')
  assert.equal(deck.code, 0, deck.stderr)
  assert.match(deck.stdout, /scheduled: T Sep 1/)
  assertCanonicalItem(course, link, { kind: 'deck', name: 'chapter-sampling-slides', path: 'decks/chapter-sampling-slides.qmd',
    frontMatter: '---\ntitle: "Chapter Sampling Slides"\nformat: revealjs\nready: false\ntlda-role: main\n---\n\n# Chapter Sampling Slides\n' })
  assert.match(deck.stdout, /Open in tlda: http:\/\/127\.0\.0\.1:\d+\/\?project=chapter-sampling-slides\n/)

  const chapter = await run(course, link, 'chapter', 'chapter-point-and-interval-estimates', '--title', 'Point and Interval Estimates')
  assert.equal(chapter.code, 0, chapter.stderr)
  assert.doesNotMatch(chapter.stdout, /not yet listed in book\.chapters/)
  assertCanonicalItem(course, link, { kind: 'chapter', name: 'chapter-point-and-interval-estimates', path: 'chapters/chapter-point-and-interval-estimates.qmd',
    frontMatter: '---\ntitle: "Point and Interval Estimates"\nready: false\ntlda-role: main\n---\n' })

  // Scheduled through its row's links (page and handout zip), not as a primary.
  const expectedServer = classroomSubmissionMetadata(
    readFileSync(join(COURSE, 'homework', 'homework-comparing-estimators.qmd'), 'utf8'),
  ).server
  const homework = await run(course, link, 'homework', 'homework-calibration')
  assert.equal(homework.code, 0, homework.stderr)
  assert.doesNotMatch(homework.stdout, /not yet listed in book\.chapters/)
  const expectedHomeworkFrontMatter = [
    '---',
    'title: "Homework Calibration"',
    `tlda-classroom-server: ${JSON.stringify(expectedServer)}`,
    'tlda-classroom-assignment: "week1-homework"',
    'withhold-solutions: true',
    'ready: false',
    'tlda-role: main',
    '---',
    '',
  ].join('\n')
  assertCanonicalItem(course, link, { kind: 'homework', name: 'homework-calibration', path: 'homework/homework-calibration.qmd',
    frontMatter: expectedHomeworkFrontMatter })
  assert.deepEqual(
    classroomSubmissionMetadata(readFileSync(join(course, '_projects', 'homework-calibration', 'homework', 'homework-calibration.qmd'), 'utf8')),
    { server: expectedServer, assignmentId: 'week1-homework' },
  )
})

test('a course that has its R helpers on main gets their setup chunk in every new item', async t => {
  const { root, course } = courseClone(t)
  mkdirSync(join(course, 'shared', 'qtm285base', 'R'), { recursive: true })
  writeFileSync(join(course, 'shared', 'qtm285base', 'R', 'helpers.R'), 'helper = function() 1\n')
  git(course, 'add', 'shared')
  git(course, 'commit', '-q', '-m', 'class library')
  const server = await transport(t, root)

  const homework = await run(course, server, 'homework', 'homework-calibration')
  assert.equal(homework.code, 0, homework.stderr)
  const hwText = readFileSync(join(course, '_projects', 'homework-calibration', 'homework', 'homework-calibration.qmd'), 'utf8')
  assert.match(hwText, /^```\{r\}\n#\| label: class-library\n#\| cache: false\n#\| include: false\n/m)
  assert.match(hwText, /for \(f in library\.files\) source\(f\)/)
  assert.doesNotMatch(hwText.split('---')[1], /\bcache\s*:/)

  const chapter = await run(course, server, 'chapter', 'chapter-point-and-interval-estimates')
  assert.equal(chapter.code, 0, chapter.stderr)
  const chText = readFileSync(join(course, '_projects', 'chapter-point-and-interval-estimates', 'chapters', 'chapter-point-and-interval-estimates.qmd'), 'utf8')
  assert.match(chText, /^```\{r\}\n#\| label: class-library\n#\| cache: false\n#\| include: false\n/m)
  assert.match(chText, /if \(!length\(library\.files\)\) stop\("class library missing at shared\/qtm285base\/R"\)/)
  assert.doesNotMatch(chText.split('---')[1], /\bcache\s*:/)

  const deck = await run(course, server, 'deck', 'chapter-sampling-slides')
  assert.equal(deck.code, 0, deck.stderr)
  const deckText = readFileSync(join(course, '_projects', 'chapter-sampling-slides', 'decks', 'chapter-sampling-slides.qmd'), 'utf8')
  assert.match(deckText, /::: \{\.hidden\}\n\n```\{r\}\n#\| label: class-library\n#\| cache: false\n#\| include: false\n/)
  assert.match(deckText, /if \(!length\(library\.files\)\) stop\("class library missing at shared\/qtm285base\/R"\)/)
  assert.doesNotMatch(deckText.split('---')[1], /\bcache\s*:/)
})

test('a course whose library is generated, not tracked, gets the shared code include instead', async t => {
  const { root, course } = courseClone(t)
  mkdirSync(join(course, 'shared'), { recursive: true })
  writeFileSync(join(course, 'shared', 'shared-code.qmd'), '```{r}\nhelper = function() 1\n```\n')
  git(course, 'add', 'shared')
  git(course, 'commit', '-q', '-m', 'shared code')
  const link = await transport(t, root)
  const homework = await run(course, link, 'homework', 'homework-calibration')
  assert.equal(homework.code, 0, homework.stderr)
  const text = readFileSync(join(course, '_projects', 'homework-calibration', 'homework', 'homework-calibration.qmd'), 'utf8')
  assert.match(text, /^---\n\n\{\{< include shared\/shared-code\.qmd >\}\}\n$/m)
  assert.doesNotMatch(text, /class-library/)
  const deck = await run(course, link, 'deck', 'chapter-sampling-slides')
  assert.equal(deck.code, 0, deck.stderr)
  assert.match(readFileSync(join(course, '_projects', 'chapter-sampling-slides', 'decks', 'chapter-sampling-slides.qmd'), 'utf8'),
    /::: \{\.hidden\}\n\n\{\{< include shared\/shared-code\.qmd >\}\}\n\n:::\n/)
})

test('classroom new refuses an item with no session unless it is declared unscheduled or backup', async t => {
  const { root, course } = courseClone(t)
  const link = await transport(t, root)

  const refused = await run(course, link, 'chapter', 'chapter-not-on-the-schedule')
  assert.equal(refused.code, 1)
  assert.match(refused.stderr, /bin\/schedule\.json at main \([0-9a-f]{12}\) names no session for chapters\/chapter-not-on-the-schedule\.qmd/)
  assert.equal(existsSync(join(course, '_projects', 'chapter-not-on-the-schedule')), false)
  assert.equal(git(course, 'branch', '--list', 'tlda/*'), '')
  assert.equal(link.calls.some(call => call.method === 'POST' || call.daemon), false)

  const unscheduled = await run(course, link, 'chapter', 'chapter-not-on-the-schedule', '--unscheduled')
  assert.equal(unscheduled.code, 0, unscheduled.stderr)
  assert.match(unscheduled.stdout, /unscheduled: no session/)
  assert.match(unscheduled.stdout, /added chapters\/chapter-not-on-the-schedule\.qmd to book\.chapters of _quarto\.yml on tlda\/chapter-not-on-the-schedule/)
  // The course builds a page for what its book lists, so the new item is added
  // there on its own branch, beside the item, and nowhere else.
  assert.equal(git(course, 'diff', '--name-only', 'main', 'tlda/chapter-not-on-the-schedule'), '_quarto.yml\nchapters/chapter-not-on-the-schedule.qmd\n')
  assert.match(git(course, 'show', 'tlda/chapter-not-on-the-schedule:_quarto.yml'), /^        - chapters\/chapter-not-on-the-schedule\.qmd\n    - chapters\/chapter-programming-reference\.qmd$/m)
  const backup = await run(course, link, 'deck', 'backup-review-slides', '--backup')
  assert.equal(backup.code, 0, backup.stderr)
  assert.doesNotMatch(backup.stdout, /book\.chapters/)
  assert.ok(link.projects.has('backup-review-slides'))

  const both = await run(course, link, 'deck', 'other-slides', '--backup', '--unscheduled')
  assert.equal(both.code, 1)
  // A scheduled item does not take either flag: the schedule already binds it.
  const contradicted = await run(course, link, 'homework', 'homework-calibration', '--backup')
  assert.equal(contradicted.code, 1)
  assert.match(contradicted.stderr, /--backup was given, but bin\/schedule\.json .* schedules homework\/homework-calibration\.qmd on /)
})

test('classroom new refuses a second copy of an item that exists on main or in another item project', async t => {
  const { root, course } = courseClone(t)
  const link = await transport(t, root)

  const onMain = await run(course, link, 'chapter', 'chapter-sampling')
  assert.equal(onMain.code, 1)
  assert.match(onMain.stderr, /chapters\/chapter-sampling\.qmd is already on course main \([0-9a-f]{12}\) and has no project yet; give it one with: tlda classroom new chapter chapter-sampling --existing/)

  // The incident: the homework is written inside a deck's project.
  assert.equal((await run(course, link, 'deck', 'chapter-bootstrap-slides')).code, 0)
  const deck = join(course, '_projects', 'chapter-bootstrap-slides')
  writeFileSync(join(deck, 'homework', 'homework-bootstrap.qmd'), '---\ntitle: "Homework: Bootstrap"\n---\n')
  git(deck, 'add', 'homework/homework-bootstrap.qmd')
  git(deck, 'commit', '-q', '-m', 'homework in the deck project')
  const copy = await run(course, link, 'homework', 'homework-bootstrap')
  assert.equal(copy.code, 1)
  assert.match(copy.stderr, /homework\/homework-bootstrap\.qmd already exists outside its own project: checkout .*chapter-bootstrap-slides; branch tlda\/chapter-bootstrap-slides/)
  assert.equal(link.projects.has('homework-bootstrap'), false)

  link.projects.set('homework-descriptive', { name: 'homework-descriptive' })
  const project = await run(course, link, 'homework', 'homework-descriptive')
  assert.equal(project.code, 1)
  assert.match(project.stderr, /Project homework-descriptive already exists/)
  assert.equal(git(course, 'branch', '--list', 'tlda/homework-descriptive'), '')
})

test('classroom new on a course with no schedule requires an explicit unscheduled or backup flag', async t => {
  const { root, course } = courseClone(t)
  git(course, 'rm', '-q', 'bin/schedule.json')
  git(course, 'commit', '-q', '-m', 'no schedule')
  const link = await transport(t, root)
  const refused = await run(course, link, 'chapter', 'chapter-sampling-without-replacement')
  assert.equal(refused.code, 1)
  assert.match(refused.stderr, /Course main \([0-9a-f]{12}\) has no bin\/schedule\.json, so chapters\/chapter-sampling-without-replacement\.qmd cannot be bound to a session/)
  assert.doesNotMatch(refused.stderr, /fatal:/)
  const unscheduled = await run(course, link, 'chapter', 'chapter-sampling-without-replacement', '--unscheduled')
  assert.equal(unscheduled.code, 0, unscheduled.stderr)
})

test('a new deck joins the slides profile render list, as the course adds one', async t => {
  const { root, course } = courseClone(t)
  writeFileSync(join(course, '_quarto-slides.yml'), 'project:\n  render:\n    - decks/older-deck.qmd\nformat: revealjs\n')
  git(course, 'add', '_quarto-slides.yml')
  git(course, 'commit', '-q', '-m', 'slides profile')
  const link = await transport(t, root)
  const deck = await run(course, link, 'deck', 'test-deck-nov14', '--unscheduled')
  assert.equal(deck.code, 0, deck.stderr)
  assert.match(deck.stdout, /added decks\/test-deck-nov14\.qmd to project\.render of _quarto-slides\.yml on tlda\/test-deck-nov14/)
  assert.equal(git(course, 'show', 'tlda/test-deck-nov14:_quarto-slides.yml'), 'project:\n  render:\n    - decks/older-deck.qmd\n    - decks/test-deck-nov14.qmd\nformat: revealjs\n')
  // A chapter's companion deck is not listed there.
  const companion = await run(course, link, 'deck', 'chapter-sampling-slides')
  assert.equal(companion.code, 0, companion.stderr)
  assert.doesNotMatch(git(course, 'show', 'tlda/chapter-sampling-slides:_quarto-slides.yml'), /chapter-sampling-slides/)
})

test('--course-dir names the course from anywhere, as the usage says', async t => {
  const { root, course } = courseClone(t)
  const link = await transport(t, root)
  const made = await run(root, link, 'homework', 'homework-calibration', '--course-dir', course)
  assert.equal(made.code, 0, made.stderr || made.stdout)
  assert.ok(existsSync(join(course, '_projects', 'homework-calibration', 'homework', 'homework-calibration.qmd')))
})

test('homework creation derives numbered weekN-homework or _quarto.yml server and refuses missing server authority', async t => {
  const { root, course } = courseClone(t)
  const link = await transport(t, root)
  const expectedServer = classroomSubmissionMetadata(
    readFileSync(join(COURSE, 'homework', 'homework-comparing-estimators.qmd'), 'utf8'),
  ).server

  const numbered = await run(course, link, 'homework', 'homework-08', '--unscheduled')
  assert.equal(numbered.code, 0, numbered.stderr)
  assert.deepEqual(
    classroomSubmissionMetadata(readFileSync(join(course, '_projects', 'homework-08', 'homework', 'homework-08.qmd'), 'utf8')),
    { server: expectedServer, assignmentId: 'week8-homework' },
  )

  const explicit = await run(course, link, 'homework', 'homework-conditioning', '--unscheduled', '--assignment', 'week9-homework')
  assert.equal(explicit.code, 0, explicit.stderr)
  assert.deepEqual(
    classroomSubmissionMetadata(readFileSync(join(course, '_projects', 'homework-conditioning', 'homework', 'homework-conditioning.qmd'), 'utf8')),
    { server: expectedServer, assignmentId: 'week9-homework' },
  )

  // A course with no prior homework files derives tlda-classroom-server from _quarto.yml,
  // and refuses before any git/project write when none is configured anywhere on main.
  git(course, 'rm', '-rf', '-q', 'homework')
  git(course, 'commit', '-q', '-m', 'remove existing homeworks')
  const missingServer = await run(course, link, 'homework', 'homework-intro', '--unscheduled')
  assert.equal(missingServer.code, 1)
  assert.match(missingServer.stderr, /Course main .* declares no tlda-classroom-server/)
  assert.equal(existsSync(join(course, '_projects', 'homework-intro')), false)

  const quartoText = readFileSync(join(course, '_quarto.yml'), 'utf8')
  writeFileSync(join(course, '_quarto.yml'), `tlda-classroom-server: "https://classroom.example.edu"\n${quartoText}`)
  git(course, 'add', '_quarto.yml')
  git(course, 'commit', '-q', '-m', 'declare course classroom server')
  const fromConfig = await run(course, link, 'homework', 'homework-intro', '--unscheduled')
  assert.equal(fromConfig.code, 0, fromConfig.stderr)
  assert.deepEqual(
    classroomSubmissionMetadata(readFileSync(join(course, '_projects', 'homework-intro', 'homework', 'homework-intro.qmd'), 'utf8')),
    { server: 'https://classroom.example.edu', assignmentId: 'homework-intro' },
  )
})

// A deck already on course main with no project: the supported route gives it
// its own branch, checkout and project without writing a template over it.
function deckOnMain(course, name, text = `---\ntitle: "Telephone"\nformat: revealjs\n---\n\n# Telephone\n`) {
  mkdirSync(join(course, 'decks'), { recursive: true })
  writeFileSync(join(course, 'decks', `${name}.qmd`), text)
  git(course, 'add', `decks/${name}.qmd`)
  git(course, 'commit', '-q', '-m', `deck ${name} on main`)
  return text
}

test('a source already on main is refused without --existing, and the message names the flag rather than a project', async t => {
  const { root, course } = courseClone(t)
  deckOnMain(course, 'telephone-jan14')
  const link = await transport(t, root)
  const refused = await run(course, link, 'deck', 'telephone-jan14', '--unscheduled')
  assert.notEqual(refused.code, 0)
  assert.match(refused.stderr, /decks\/telephone-jan14\.qmd is already on course main \([0-9a-f]{12}\) and has no project yet; give it one with: tlda classroom new deck telephone-jan14 --existing/)
  assert.doesNotMatch(refused.stderr, /its project is/)
  assert.equal(existsSync(join(course, '_projects', 'telephone-jan14')), false)
  assert.equal(link.projects.size, 0)
})

test('--existing gives a source on main its branch, checkout and project, with no template and its own title', async t => {
  const { root, course } = courseClone(t)
  const text = deckOnMain(course, 'telephone-jan14')
  const link = await transport(t, root)
  const created = await run(course, link, 'deck', 'telephone-jan14', '--unscheduled', '--existing')
  assert.equal(created.code, 0, created.stderr)
  const worktree = join(course, '_projects', 'telephone-jan14')
  assert.equal(readFileSync(join(worktree, 'decks', 'telephone-jan14.qmd'), 'utf8'), text, 'the source is main\'s, untouched')
  assert.equal(git(worktree, 'branch', '--show-current'), 'tlda/telephone-jan14\n')
  assert.equal(git(course, 'rev-parse', 'tlda/telephone-jan14'), git(course, 'rev-parse', 'main'), 'nothing to add: the branch is main')
  assert.equal(git(worktree, 'status', '--porcelain'), '')
  assert.equal(link.projects.get('telephone-jan14').title, 'Telephone', 'the title is the file\'s own, not one derived from its path')
  const linkCall = link.calls.find(call => call.daemon === 'project-source-link' && call.params.project === 'telephone-jan14')
  assert.equal(linkCall.params.sourceDir, worktree)
  assert.deepEqual(linkCall.params.documentRoots, ['decks/telephone-jan14.qmd'])
})

test('--existing keeps every refusal: not on main, branch or checkout present, or a diverged copy elsewhere', async t => {
  const { root, course } = courseClone(t)
  const link = await transport(t, root)
  const absent = await run(course, link, 'deck', 'not-on-main', '--unscheduled', '--existing')
  assert.notEqual(absent.code, 0)
  assert.match(absent.stderr, /decks\/not-on-main\.qmd is not on course main \([0-9a-f]{12}\); --existing gives a project to a source already there\. Drop --existing to create it/)

  deckOnMain(course, 'branched-jan14')
  git(course, 'branch', 'tlda/branched-jan14', 'main')
  const branched = await run(course, link, 'deck', 'branched-jan14', '--unscheduled', '--existing')
  assert.notEqual(branched.code, 0)
  assert.match(branched.stderr, /Branch tlda\/branched-jan14 already exists/)

  deckOnMain(course, 'diverged-jan14')
  git(course, 'branch', 'tlda/other-item', 'main')
  const other = join(course, '_projects', 'other-item')
  git(course, 'worktree', 'add', '-q', other, 'tlda/other-item')
  writeFileSync(join(other, 'decks', 'diverged-jan14.qmd'), '---\ntitle: "Edited elsewhere"\n---\n')
  const diverged = await run(course, link, 'deck', 'diverged-jan14', '--unscheduled', '--existing')
  assert.notEqual(diverged.code, 0)
  assert.match(diverged.stderr, /decks\/diverged-jan14\.qmd already exists outside its own project: checkout .*other-item/)
  assert.doesNotMatch(diverged.stderr, /checkout [^;]*\/course(;|\.|$)/, 'main\'s own copy in an unchanged checkout is not counted')

  // An unchanged copy in another checkout is main's, and does not block.
  deckOnMain(course, 'shared-jan14')
  const fine = await run(course, link, 'deck', 'shared-jan14', '--unscheduled', '--existing')
  assert.equal(fine.code, 0, fine.stderr)
  assert.equal(existsSync(join(course, '_projects', 'shared-jan14')), true)
  assert.equal([...link.projects.keys()].join(','), 'shared-jan14')
})
