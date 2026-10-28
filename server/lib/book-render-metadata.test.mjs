import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { bookRenderMetadata, readLinkedBookRenderMetadata, withBookRenderMetadata } from './book-render-metadata.mjs'
import { closeProjectStore, createProject, initProjectStore, sourceLifecycleStore } from './project-store.mjs'
import { buildTreeMessageBody } from '../../shared/build-tree-trailers.mjs'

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
  createProject({ name: 'index', mainFile: 'index.qmd', format: 'qmd' })
  createProject({ name: 'member', mainFile: 'chapters/member.qmd', format: 'qmd' })
  createProject({ name: 'mismatch', mainFile: 'wrong.qmd', format: 'qmd' })
  createProject({ name: 'unavailable', mainFile: 'chapters/unavailable.qmd', format: 'qmd' })
  createProject({ name: 'untitled', mainFile: 'chapters/untitled.qmd', format: 'qmd' })
  const bind = names => writeFileSync(bindingPath, JSON.stringify({ bindings: Object.fromEntries(names.map(name => [name, { project: name }])) }))
  bind(['index', 'member', 'mismatch', 'unavailable', 'untitled'])
  const store = await sourceLifecycleStore('index')
  const git = await store.gitRepository()
  const files = [{ path: '_quarto.yml', content: 'project:\n  type: book\nbook:\n  chapters: [index.qmd, chapters/member.qmd, chapters/unknown.qmd, chapters/mismatch.qmd, chapters/unavailable.qmd, chapters/untitled.qmd]\n' },
    { path: 'index.qmd', content: '# Index' }]
  const tree = await git.acceptRevision({ project: 'index', files, message: 'build inputs' })
  const carrier = await git.acceptRevision({ project: 'index', parent: tree, files, message: buildTreeMessageBody(tree) })
  const memberStore = await sourceLifecycleStore('member')
  const memberGit = await memberStore.gitRepository()
  const memberRevision = await memberGit.acceptRevision({ project: 'member', files: [{ path: 'chapters/member.qmd', content: '---\ntitle: Exact accepted title\n---\n# Heading {.unnumbered}\nNot transferred\n' }], message: 'member' })
  memberStore.recordRevisionAdmission('member', memberRevision, 1)
  const read = paths => readLinkedBookRenderMetadata('index', carrier, paths)
  const [input] = await read(['chapters/member.qmd'])
  assert.equal(input.sourceRevision, memberRevision)
  assert.equal(input.project, 'member')
  assert.equal(input.metadata.title, 'Exact accepted title')
  assert.equal(input.heading, '# Heading {.unnumbered}')
  await assert.rejects(read(['chapters/elsewhere.qmd']), /not an absent, independently linked/)
  await assert.rejects(read(['index.qmd']), /not an absent, independently linked/)
  await assert.rejects(read(['chapters/unknown.qmd']), /no bound, root-matching.*no-project/)
  await assert.rejects(read(['chapters/mismatch.qmd']), /no bound, root-matching.*root-mismatch/)
  await assert.rejects(read(['chapters/unavailable.qmd']), /accepted metadata is unavailable.*no accepted revision/)
  const untitled = await sourceLifecycleStore('untitled')
  const untitledRevision = await (await untitled.gitRepository()).acceptRevision({ project: 'untitled', files: [{ path: 'chapters/untitled.qmd', content: 'Only body text.' }], message: 'untitled' })
  untitled.recordRevisionAdmission('untitled', untitledRevision, 1)
  await assert.rejects(read(['chapters/untitled.qmd']), /no readable title or first H1/)
  bind(['index'])
  await assert.rejects(read(['chapters/member.qmd']), /no bound, root-matching.*unbound/)
})
