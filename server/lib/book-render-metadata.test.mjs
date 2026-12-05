import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { bookRenderMetadata, readLinkedBookRenderMetadata, withBookRenderMetadata } from './book-render-metadata.mjs'
import { closeProjectStore, createProject, initProjectStore, readQuartoConfigAtRevision, sourceLifecycleStore, outputDir, updateProject } from './project-store.mjs'
import { buildTreeMessageBody } from '../../shared/build-tree-trailers.mjs'
import { bookRootsFrom } from '../../shared/quarto-project-config.mjs'
import { deriveBookCollections } from './book-collections.mjs'
import { stringify as stringifyYaml } from 'yaml'
import { createDocumentManifest, writeDocumentManifest } from './document-manifest.mjs'

test('metadata and collection use the 28-member named build tree, not the 24-member proposal config', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'book-config-build-tree-'))
  const previousBinding = process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH
  process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH = join(dir, 'bindings.json')
  await initProjectStore(dir)
  t.after(async () => {
    await closeProjectStore()
    if (previousBinding === undefined) delete process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH
    else process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH = previousBinding
    rmSync(dir, { recursive: true, force: true })
  })
  const baseRoots = ['index.qmd', ...Array.from({ length: 23 }, (_, i) => `chapters/existing-${i}.qmd`)]
  const linkedRoots = Array.from({ length: 4 }, (_, i) => `decks/linked-${i}.qmd`)
  const config = roots => stringifyYaml({ project: { type: 'book' }, book: { title: 'Native book', chapters: roots } })
  createProject({ name: 'index', documentRoots: [{ path: 'index.qmd', format: 'qmd' }] })
  const bindings = { index: { project: 'index' } }
  for (const [i, path] of linkedRoots.entries()) {
    const name = `linked-${i}`
    createProject({ name, documentRoots: [{ path: path, format: 'qmd' }] })
    bindings[name] = { project: name }
    const store = await sourceLifecycleStore(name)
    const revision = await (await store.gitRepository()).acceptRevision({ project: name,
      files: [{ path, content: `---\ntitle: Linked ${i}\nready: true\n---\n` }] })
    store.recordRevisionAdmission(name, revision, 1)
  }
  writeFileSync(process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH, JSON.stringify({ bindings }))
  const store = await sourceLifecycleStore('index')
  const git = await store.gitRepository()
  const files = roots => [{ path: '_quarto.yml', content: config(roots) }, { path: 'index.qmd', content: '# Index' },
    { path: 'bin/generate-index.py', content: readFileSync(new URL('./fixtures/course-release/bin/generate-index.py', import.meta.url), 'utf8') }]
  const base = await git.acceptRevision({ project: 'index', files: files(baseRoots) })
  const buildTree = await git.acceptRevision({ project: 'index', parent: base, files: files([...baseRoots, ...linkedRoots]) })
  const proposal = await git.acceptRevision({ project: 'index', parent: buildTree, files: files(baseRoots), message: buildTreeMessageBody(buildTree) })
  store.recordRevisionAdmission('index', proposal, 1)
  // This is the live failure: valid linked members are absent from the filtered
  // proposal config but present in the exact tree Quarto is about to render.
  const metadata = await readLinkedBookRenderMetadata('index', proposal, linkedRoots)
  assert.deepEqual(metadata.map(input => input.path), linkedRoots)
  const manifest = await readQuartoConfigAtRevision('index', proposal)
  assert.deepEqual(bookRootsFrom(manifest.parsed), [...baseRoots, ...linkedRoots])
  assert.equal(manifest.configRevision, buildTree)
  assert.equal(manifest.sourceRevision, proposal)
  assert.equal(bookRootsFrom((await readQuartoConfigAtRevision('index', base)).parsed).length, 24, 'no-trailer behavior stays unchanged')
  const { collections, errors } = await deriveBookCollections({ primary: 'index' })
  assert.deepEqual(errors, [])
  const book = collections.find(collection => collection.owner === 'index')
  assert.equal(book.manifestRev, proposal)
  assert.equal(book.manifestConfigRevision, buildTree)
  assert.deepEqual(book.members.map(member => member.item), [...baseRoots, ...linkedRoots])
  assert.equal(book.members.filter(member => linkedRoots.includes(member.item) && member.state === 'linked').length, 4)
})

test('a missing or malformed named config tree refuses rather than reading an older proposal manifest', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'book-config-missing-tree-'))
  await initProjectStore(dir)
  t.after(async () => { await closeProjectStore(); rmSync(dir, { recursive: true, force: true }) })
  createProject({ name: 'index', documentRoots: [{ path: 'index.qmd', format: 'qmd' }] })
  const git = await (await sourceLifecycleStore('index')).gitRepository()
  const files = [{ path: '_quarto.yml', content: 'book:\n  chapters: [index.qmd]\n' }]
  const missing = await git.acceptRevision({ project: 'index', files, message: buildTreeMessageBody('0'.repeat(40)) })
  await assert.rejects(readQuartoConfigAtRevision('index', missing), /index:.*named build tree.*0000000000000000000000000000000000000000/)
  const malformed = await git.acceptRevision({ project: 'index', files, message: 'Tlda-Build-Tree: invalid' })
  await assert.rejects(readQuartoConfigAtRevision('index', malformed), /index:.*malformed Tlda-Build-Tree/)
})

test('unreadable commit metadata refuses even when the proposal config remains readable', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'book-config-unreadable-meta-'))
  const previousPath = process.env.PATH
  const previousGit = process.env.TLDA_METADATA_TEST_GIT
  await initProjectStore(dir)
  t.after(async () => {
    if (previousPath === undefined) delete process.env.PATH
    else process.env.PATH = previousPath
    if (previousGit === undefined) delete process.env.TLDA_METADATA_TEST_GIT
    else process.env.TLDA_METADATA_TEST_GIT = previousGit
    await closeProjectStore()
    rmSync(dir, { recursive: true, force: true })
  })
  createProject({ name: 'index', documentRoots: [{ path: 'index.qmd', format: 'qmd' }] })
  const store = await sourceLifecycleStore('index')
  const git = await store.gitRepository()
  const config = 'book:\n  chapters: [index.qmd]\n'
  const revision = await git.acceptRevision({ project: 'index', files: [{ path: '_quarto.yml', content: config }] })
  assert.ok((await git.readCommitMeta(revision)).date)
  assert.equal((await readQuartoConfigAtRevision('index', revision)).configRevision, revision, 'genuine no-trailer metadata reads directly')
  const { stdout } = await promisify(execFile)('which', ['git'])
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'git'), `#!/bin/sh
for task_arg in "$@"; do
  if [ "$task_arg" = show ]; then
    echo "controlled commit metadata read failure" >&2
    exit 1
  fi
done
exec "$TLDA_METADATA_TEST_GIT" "$@"
`, { mode: 0o755 })
  process.env.TLDA_METADATA_TEST_GIT = stdout.trim()
  process.env.PATH = `${bin}:${previousPath}`
  assert.deepEqual(await git.readCommitMeta(revision), { date: null, message: '' }, 'the real Git failure returns the unreadable sentinel')
  assert.equal((await store.readRevisionFiles(revision, ['_quarto.yml'])).get('_quarto.yml').toString('utf8'), config, 'config bytes remain readable during the metadata failure')
  await assert.rejects(readQuartoConfigAtRevision('index', revision), error => {
    assert.match(error.message, /index:.*commit metadata is unreadable/)
    assert.ok(error.message.includes(revision))
    return true
  })
})

test('metadata keeps title AND first heading and preserves format-scoped targets without execution inputs', () => {
  const result = bookRenderMetadata('---\ntitle: "Authored {.unnumbered}"\nexecute:\n  cache: true\nformat:\n  html:\n    output-file: renamed.html\n    number-sections: false\n    include-in-header: private.js\n---\n```md\n# Not a heading\n```\n# Actual heading {#own .unlisted}\n\nLesson body.\n', 'member')
  assert.deepEqual(result, { metadata: { title: 'Authored {.unnumbered}', format: { html: {
    'output-file': 'renamed.html', 'number-sections': false,
  } } }, heading: '# Actual heading {#own .unlisted}' })
  assert.throws(() => bookRenderMetadata('No heading or metadata.\n', 'member'), /no readable title or first H1/)
  assert.equal(bookRenderMetadata('Heading {.unnumbered}\n===\nbody', 'member').heading, 'Heading {.unnumbered}\n===')
  assert.deepEqual(bookRenderMetadata('---\nformat:\n  html:\n    title: Scoped title\n---\n', 'member'), {
    metadata: { format: { html: { title: 'Scoped title' } } }, heading: '',
  })
})

test('the release mark reaches the stand-in exactly as authored, and an unmarked member stays unmarked', () => {
  assert.equal(bookRenderMetadata('---\ntitle: "HW6"\nready: true\n---\n', 'member').metadata.ready, true)
  assert.equal(bookRenderMetadata('---\ntitle: "HW6"\nready: "no"\n---\n', 'member').metadata.ready, 'no')
  assert.equal('ready' in bookRenderMetadata('---\ntitle: "HW6: Variance of Comparisons"\n---\n', 'member').metadata, false)
  // A format-scoped `ready` is not the release mark and is not carried.
  assert.deepEqual(bookRenderMetadata('---\ntitle: T\nformat:\n  html:\n    ready: true\n---\n', 'member').metadata, { title: 'T' })
})

test('temporary metadata never replaces source or compile roots; every failed render cleans up', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'book-render-metadata-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const config = 'project:\n  type: book\nbook:\n  chapters: [index.qmd, chapters/member.qmd]\n'
  writeFileSync(join(dir, '_quarto.yml'), config)
  writeFileSync(join(dir, 'index.qmd'), '# Index\n')
  const input = { path: 'chapters/member.qmd', metadata: { title: 'Member' }, heading: '# Member {.unnumbered}' }
  await assert.rejects(withBookRenderMetadata(dir, ['index.qmd'], [input], () => {
    assert.match(readFileSync(join(dir, input.path), 'utf8'), /# Member \{.unnumbered\}/)
    throw new Error('renderer failed')
  }), /renderer failed/)
  assert.equal(existsSync(join(dir, input.path)), false)
  assert.equal(readFileSync(join(dir, '_quarto.yml'), 'utf8'), config)
  await assert.rejects(withBookRenderMetadata(dir, ['index.qmd', input.path], [input], () => {}), /declared\/compiled root/)
  mkdirSync(join(dir, 'chapters'), { recursive: true })
  writeFileSync(join(dir, input.path), 'Original source')
  await assert.rejects(withBookRenderMetadata(dir, ['index.qmd'], [input], () => {}), /replace existing source/)
  assert.equal(readFileSync(join(dir, input.path), 'utf8'), 'Original source')
  await assert.rejects(withBookRenderMetadata(dir, ['index.qmd'], [{ ...input, path: '../escape.qmd' }], () => {}), /invalid book metadata path/)
})

test('the immutable source resolver requires manifest membership, absence, exact root binding and accepted metadata', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'book-render-resolver-'))
  const bindingPath = join(dir, 'bindings.json')
  const previousBinding = process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH
  process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH = bindingPath
  await initProjectStore(dir)
  t.after(async () => {
    await closeProjectStore()
    if (previousBinding === undefined) delete process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH
    else process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH = previousBinding
    rmSync(dir, { recursive: true, force: true })
  })
  createProject({ name: 'index', documentRoots: [{ path: 'index.qmd', format: 'qmd' }] })
  createProject({ name: 'member', documentRoots: [{ path: 'chapters/member.qmd', format: 'qmd' }] })
  createProject({ name: 'mismatch', documentRoots: [{ path: 'wrong.qmd', format: 'qmd' }] })
  createProject({ name: 'unavailable', documentRoots: [{ path: 'chapters/unavailable.qmd', format: 'qmd' }] })
  createProject({ name: 'untitled', documentRoots: [{ path: 'chapters/untitled.qmd', format: 'qmd' }] })
  const bind = names => writeFileSync(bindingPath, JSON.stringify({ bindings: Object.fromEntries(names.map(name => [name, { project: name }])) }))
  bind(['index', 'member', 'mismatch', 'unavailable', 'untitled'])
  const store = await sourceLifecycleStore('index')
  const git = await store.gitRepository()
  const files = [{ path: '_quarto.yml', content: 'project:\n  type: book\nbook:\n  chapters: [index.qmd, chapters/member.qmd, chapters/unknown.qmd, chapters/mismatch.qmd, chapters/unavailable.qmd, chapters/untitled.qmd]\n' },
    { path: 'index.qmd', content: '# Index' }]
  const tree = await git.acceptRevision({ project: 'index', files, message: 'build inputs' })
  const carrier = await git.acceptRevision({ project: 'index', parent: tree, files, message: buildTreeMessageBody(tree) })
  store.recordRevisionAdmission('index', carrier, 1)
  const memberStore = await sourceLifecycleStore('member')
  const memberGit = await memberStore.gitRepository()
  const memberRevision = await memberGit.acceptRevision({ project: 'member', files: [{ path: 'chapters/member.qmd', content: '---\ntitle: Exact accepted title\n---\n# Heading {.unnumbered}\nNot transferred\n' }], message: 'member' })
  memberStore.recordRevisionAdmission('member', memberRevision, 1)
  const read = paths => readLinkedBookRenderMetadata('index', carrier, paths, { primary: 'index' })
  const [input] = await read(['chapters/member.qmd'])
  assert.equal(input.sourceRevision, memberRevision)
  assert.equal(input.project, 'member')
  assert.equal(input.metadata.title, 'Exact accepted title')
  assert.equal(input.heading, '# Heading {.unnumbered}')
  await assert.rejects(read(['chapters/elsewhere.qmd']), /not an absent, independently linked/)
  await assert.rejects(read(['index.qmd']), /not an absent, independently linked/)
  await assert.rejects(read(['chapters/unknown.qmd']), /no readable, root-matching.*no-project/)
  await assert.rejects(read(['chapters/mismatch.qmd']), /no readable, root-matching.*root-mismatch/)
  await assert.rejects(read(['chapters/unavailable.qmd']), /accepted metadata is unavailable.*no accepted revision/)
  const untitled = await sourceLifecycleStore('untitled')
  const untitledRevision = await (await untitled.gitRepository()).acceptRevision({ project: 'untitled', files: [{ path: 'chapters/untitled.qmd', content: 'Only body text.' }], message: 'untitled' })
  untitled.recordRevisionAdmission('untitled', untitledRevision, 1)
  await assert.rejects(read(['chapters/untitled.qmd']), /no readable title or first H1/)
  bind(['index'])
  await assert.rejects(read(['chapters/member.qmd']), /no readable, root-matching.*unbound/)
  rmSync(bindingPath)
  await assert.rejects(read(['chapters/member.qmd']), /no readable, root-matching.*linked/,
    'the legacy display fallback does not authorize metadata without a retained page')
  writeFileSync(bindingPath, '{not-json')
  await assert.rejects(read(['chapters/member.qmd']), /no readable, root-matching.*linked/)
  bind([])
  await assert.rejects(read(['chapters/member.qmd']), /no readable, root-matching.*linked/)
  const out = outputDir('member')
  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, 'member.html'), '<h1>Retained member</h1>')
  writeDocumentManifest(out, createDocumentManifest({ format: 'qmd', mainFile: 'chapters/member.qmd' },
    [{ file: 'member.html', width: 1041, height: 1000, source: { file: 'chapters/member.qmd' } }],
    { view: { kind: 'html-pages', capabilities: { presentation: true, sourceMapping: true, searchableText: true } } }))
  const [closedInput] = await read(['chapters/member.qmd'])
  assert.deepEqual(closedInput, input, 'unlinking an editing checkout keeps the same accepted metadata')
  bind(['index'])
  assert.deepEqual((await read(['chapters/member.qmd']))[0], input,
    'positive registry evidence for another project does not change the retained-page read')
  await updateProject('member', { archived: true })
  await assert.rejects(read(['chapters/member.qmd']), /no readable, root-matching.*no-project/, 'ordinary archives remain excluded')
  await updateProject('member', { completedBook: { book: 'index' } })
  assert.deepEqual((await read(['chapters/member.qmd']))[0], input,
    'explicit primary-book completion preserves accepted native metadata after unlink')
  await assert.rejects(readLinkedBookRenderMetadata('index', carrier, ['chapters/member.qmd'], { primary: 'other-book' }), /no readable, root-matching.*no-project/)
  // A secondary carrier declaring the same manifest path is not the primary
  // book, so it cannot read the completed item through the primary's membership.
  createProject({ name: 'secondary', documentRoots: [{ path: 'index.qmd', format: 'qmd' }] })
  const secondaryStore = await sourceLifecycleStore('secondary')
  const secondaryGit = await secondaryStore.gitRepository()
  const secondaryTree = await secondaryGit.acceptRevision({ project: 'secondary', files, message: 'build inputs' })
  const secondaryCarrier = await secondaryGit.acceptRevision({ project: 'secondary', parent: secondaryTree, files, message: buildTreeMessageBody(secondaryTree) })
  secondaryStore.recordRevisionAdmission('secondary', secondaryCarrier, 1)
  await assert.rejects(readLinkedBookRenderMetadata('secondary', secondaryCarrier, ['chapters/member.qmd'], { primary: 'index' }),
    /no readable, root-matching.*no-project/, 'a secondary carrier cannot consume the completed primary-book item')
  assert.deepEqual((await read(['chapters/member.qmd']))[0], input, 'the primary carrier still reads it')
  rmSync(join(out, 'member.html'))
  await assert.rejects(read(['chapters/member.qmd']), /no readable, root-matching.*no-project/, 'cached membership cannot invent a removed retained page')
})
