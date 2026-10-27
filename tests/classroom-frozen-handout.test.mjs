import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, access, lstat, readFile, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { unzipSync, zipSync, strFromU8 } from 'fflate'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createSourceLifecycleStore } from '../server/lib/source-lifecycle.mjs'
import { materializeBuildInstance } from '../server/lib/build-instance.mjs'
import { deriveClassroomHandout, frozenClassroomTemplate, frozenClassroomArchiveTemplate } from '../server/lib/classroom-handout.mjs'
import { classroomTemplateSource, classroomTemplateVersion } from '../server/routes/classroom.mjs'

const MASTER = 'homework/master.qmd'
const TEMPLATE = 'homework/handouts/master/master.qmd'
const GENERATOR = 'bin/handout.py'
const exec = promisify(execFile)
const generator = `import pathlib, sys
source, output = map(pathlib.Path, sys.argv[1:])
output.write_text(source.read_text().replace('SOLUTION', 'ANSWER'))
output.with_suffix('.css').write_text('frozen style')
`

async function sourceStore(t) {
  const root = await mkdtemp(join(tmpdir(), 'classroom-frozen-source-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const lifecycle = createSourceLifecycleStore({ root, project: 'assignment-source' })
  const git = await lifecycle.gitRepository()
  const commit = (files, message = 'source', parent = null) => git.acceptRevision({
    project: 'assignment-source', files: Object.entries(files).map(([path, content]) => ({ path, content })), message, parent,
  })
  const loadLifecycle = async () => lifecycle
  return { lifecycle, git, commit, loadLifecycle }
}

async function treeWithLinks(git, base, links) {
  const env = { ...process.env, GIT_INDEX_FILE: join(git.gitDir, 'alias-test-index') }
  await exec('git', ['--git-dir', git.gitDir, 'read-tree', base], { env })
  for (const [path, target] of Object.entries(links)) {
    const blob = await git.writeBlob(Buffer.from(target))
    await exec('git', ['--git-dir', git.gitDir, 'update-index', '--add', '--cacheinfo', `120000,${blob},${path}`], { env })
  }
  return (await exec('git', ['--git-dir', git.gitDir, 'write-tree'], { env })).stdout.trim()
}

test('comparison and archive remain on the frozen tree after current source and build advance', async t => {
  const { git, commit, loadLifecycle } = await sourceStore(t)
  const master = '---\ntitle: Frozen\n---\nSOLUTION\n'
  const template = master.replace('SOLUTION', 'ANSWER')
  const tree = await commit({ [MASTER]: master, [TEMPLATE]: template, [GENERATOR]: generator, 'other.qmd': 'Wrong master' })
  const revision = await commit({ [MASTER]: master }, `source\n\nTlda-Build-Tree: ${tree}`)
  await git.advanceHead('assignment-source', revision, null)
  await git.markBuilt('assignment-source', revision, null)
  const input = { sourceDocKey: 'assignment-source', sourceVersion: revision, handoutFilter: GENERATOR, templateSourceFile: MASTER }
  const before = unzipSync(await deriveClassroomHandout(input, { loadLifecycle }))
  assert.equal(await frozenClassroomTemplate('assignment-source', revision, TEMPLATE, loadLifecycle), template)
  assert.equal(strFromU8(before['master/master.qmd']), template)
  assert.equal(strFromU8(before['master/master.css']), 'frozen style')
  assert.equal((strFromU8(before['master/master.qmd']).match(/title:/g) || []).length, 1)

  const laterMaster = master.replace('Frozen', 'Advanced')
  const laterTree = await commit({ [MASTER]: laterMaster, [TEMPLATE]: 'Changed comparison', [GENERATOR]: generator.replace('frozen style', 'advanced style'), 'other.qmd': 'Wrong master' })
  const laterRevision = await commit({ [MASTER]: laterMaster }, `source\n\nTlda-Build-Tree: ${laterTree}`, revision)
  await git.advanceHead('assignment-source', laterRevision, revision)
  await git.markBuilt('assignment-source', laterRevision, revision)
  assert.equal(await git.head('assignment-source'), laterRevision)
  assert.equal(await git.built('assignment-source'), laterRevision)
  assert.equal(await frozenClassroomTemplate('assignment-source', revision, TEMPLATE, loadLifecycle), template)
  const after = unzipSync(await deriveClassroomHandout(input, { loadLifecycle }))
  assert.deepEqual(after, before)
  const advanced = unzipSync(await deriveClassroomHandout({ ...input, sourceVersion: laterRevision }, { loadLifecycle }))
  assert.notDeepEqual(advanced, before)
  assert.equal(strFromU8(advanced['master/master.qmd']), laterMaster.replace('SOLUTION', 'ANSWER'))
  assert.equal(await frozenClassroomTemplate('assignment-source', laterRevision, TEMPLATE, loadLifecycle), 'Changed comparison')
})

test('archive carries the frozen source project declared echo default, and only that', async t => {
  const { commit, loadLifecycle } = await sourceStore(t)
  const master = '---\ntitle: Frozen\n---\nSOLUTION\n'
  const declared = 'project:\n  type: book\nexecute:\n  echo: false\n  warning: false\n'
  const tree = await commit({ [MASTER]: master, [GENERATOR]: generator, '_quarto.yml': declared })
  const revision = await commit({ [MASTER]: master }, `source\n\nTlda-Build-Tree: ${tree}`)
  const input = { sourceDocKey: 'assignment-source', sourceVersion: revision, handoutFilter: GENERATOR, templateSourceFile: MASTER }
  const archive = unzipSync(await deriveClassroomHandout(input, { loadLifecycle }))
  // Only the declared echo travels; the other declared execute keys do not.
  assert.equal(strFromU8(archive['master/_quarto.yml']), 'execute:\n  echo: false\n')

  const plainTree = await commit({ [MASTER]: master, [GENERATOR]: generator })
  const plainRevision = await commit({ [MASTER]: master }, `source\n\nTlda-Build-Tree: ${plainTree}`)
  const plain = unzipSync(await deriveClassroomHandout({ ...input, sourceVersion: plainRevision }, { loadLifecycle }))
  assert.equal(plain['master/_quarto.yml'], undefined)

  // A generator-provided local config keeps its own file and echo spelling.
  const localGenerator = `import pathlib, sys
source, output = map(pathlib.Path, sys.argv[1:])
output.write_text(source.read_text().replace('SOLUTION', 'ANSWER'))
output.with_name('_quarto.yaml').write_text('format:\\n  html: {}\\nexecute:\\n  echo: fenced\\n')
`
  const localTree = await commit({ [MASTER]: master, [GENERATOR]: localGenerator, '_quarto.yml': declared })
  const localRevision = await commit({ [MASTER]: master }, `source\n\nTlda-Build-Tree: ${localTree}`)
  const local = unzipSync(await deriveClassroomHandout({ ...input, sourceVersion: localRevision }, { loadLifecycle }))
  assert.equal(local['master/_quarto.yml'], undefined)
  assert.match(strFromU8(local['master/_quarto.yaml']), /echo: fenced/)
})

test('issued archive member stays frozen after source advance, with missing-member and digest controls', async t => {
  const { git, commit, loadLifecycle } = await sourceStore(t)
  const archiveFile = 'homework/handouts/master-handout.zip'
  const memberFile = 'master/master.qmd'
  const content = Buffer.from('The issued answer template')
  const archive = Buffer.from(zipSync({ [memberFile]: content }))
  const tree = await commit({ [archiveFile]: archive })
  const revision = await commit({ [MASTER]: 'original' }, `source\n\nTlda-Build-Tree: ${tree}`)
  await git.advanceHead('assignment-source', revision, null)
  const tuple = { templateDocKey: 'assignment-source', templateVersion: revision, templateArchiveFile: archiveFile,
    templateFile: memberFile, templateSha256: createHash('sha256').update(content).digest('hex') }
  const before = await frozenClassroomArchiveTemplate(tuple, loadLifecycle)
  assert.deepEqual(before.archive, archive)
  assert.equal(Buffer.from(before.content, 'base64').toString(), content.toString())
  const laterTree = await commit({ [archiveFile]: Buffer.from(zipSync({ [memberFile]: Buffer.from('Changed template') })) })
  const laterRevision = await commit({ [MASTER]: 'advanced' }, `source\n\nTlda-Build-Tree: ${laterTree}`, revision)
  await git.advanceHead('assignment-source', laterRevision, revision)
  assert.equal(await git.head('assignment-source'), laterRevision)
  assert.deepEqual(await frozenClassroomArchiveTemplate(tuple, loadLifecycle), before)
  await assert.rejects(frozenClassroomArchiveTemplate({ ...tuple, templateVersion: laterRevision }, loadLifecycle), /differs from expected/)
  await assert.rejects(frozenClassroomArchiveTemplate({ ...tuple, templateFile: 'master/missing.qmd' }, loadLifecycle), /has no member/)
  await assert.rejects(frozenClassroomArchiveTemplate({ ...tuple, templateArchiveFile: 'missing.zip' }, loadLifecycle), /absent from build tree/)
  await assert.rejects(frozenClassroomArchiveTemplate({ ...tuple, templateBuildTree: laterTree }, loadLifecycle), /differs from frozen/)
  await assert.rejects(frozenClassroomArchiveTemplate({ ...tuple, templateFile: '../master.qmd' }, loadLifecycle), /exact relative path/)
})

test('missing frozen build tree refuses even when the authored revision carries usable source/tooling', async t => {
  const { commit, loadLifecycle } = await sourceStore(t)
  const files = { [MASTER]: 'SOLUTION', [GENERATOR]: generator, [TEMPLATE]: 'ANSWER' }
  const missing = '1234567890123456789012345678901234567890'
  const revision = await commit(files, `source\n\nTlda-Build-Tree: ${missing}`)
  const input = { sourceDocKey: 'assignment-source', sourceVersion: revision, handoutFilter: GENERATOR, templateSourceFile: MASTER }
  await assert.rejects(deriveClassroomHandout(input, { loadLifecycle }), error => error.message.includes(missing) && error.message.includes(revision))
  await assert.rejects(frozenClassroomTemplate('assignment-source', revision, TEMPLATE, loadLifecycle), error => error.message.includes(missing) && error.message.includes(TEMPLATE))
  const noTrailer = await commit(files)
  await assert.rejects(deriveClassroomHandout({ ...input, sourceVersion: noTrailer }, { loadLifecycle }), /lacks Tlda-Build-Tree/)
})

test('archive requires a frozen master coordinate and cleans its instance after generator failure', async t => {
  const { commit, loadLifecycle } = await sourceStore(t)
  const tree = await commit({ [MASTER]: 'SOLUTION', [GENERATOR]: 'raise RuntimeError("generator failed")' })
  const revision = await commit({ [MASTER]: 'SOLUTION' }, `source\n\nTlda-Build-Tree: ${tree}`)
  const input = { sourceDocKey: 'assignment-source', sourceVersion: revision, handoutFilter: GENERATOR }
  await assert.rejects(deriveClassroomHandout(input, { loadLifecycle }), /no frozen master file/)
  let instanceRoot
  const assemble = async options => {
    const instance = await materializeBuildInstance(options)
    instanceRoot = instance.root
    return instance
  }
  await assert.rejects(deriveClassroomHandout({ ...input, templateSourceFile: MASTER }, { loadLifecycle, assemble }), /generator failed/)
  await assert.rejects(access(instanceRoot), { code: 'ENOENT' })
})

test('freeze selects the successful source lifecycle revision, independent of current mainFile metadata', async () => {
  const revision = 'abcdefabcdefabcdefabcdefabcdefabcdefabcd'
  const options = {
    loadProject: async () => ({ mainFile: 'other.qmd' }),
    loadLifecycle: async () => ({ listRevisionLifecycles: () => [{ sourceRevision: revision, acceptSeq: 1, build: { state: 'built' }, version: { state: 'versioned' } }] }),
  }
  assert.equal(await classroomTemplateVersion('assignment-source', options), revision)
  options.loadLifecycle = async () => ({ listRevisionLifecycles: () => [{ sourceRevision: revision, build: { state: 'pending' } }] })
  await assert.rejects(classroomTemplateVersion('assignment-source', options), /build is not ready/)
  options.loadLifecycle = async () => ({ listRevisionLifecycles: () => [{ sourceRevision: revision, acceptSeq: 1, build: { state: 'leased', updatedAt: '2026-10-18T15:00:00.000Z' } }] })
  await assert.rejects(classroomTemplateVersion('assignment-source', options),
    /assignment-source revision abcdefabcdef is building in its build phase, build state leased since 2026-10-18T15:00:00.000Z/)
})

test('old frozen records without a student template file refuse instead of reading current mainFile', async () => {
  await assert.rejects(classroomTemplateSource('old-assignment', 'old-frozen-revision'), /old-assignment: frozen revision old-frozen-revision names no student template file/)
})

test('archive carries a root-relative include (/dir/file.qmd) from the project root, not the filesystem root', async t => {
  const { git, commit, loadLifecycle } = await sourceStore(t)
  const master = '---\ntitle: Root include\n---\n{{< include shared/code.qmd >}}\n'
  const tree = await commit({
    [MASTER.replace('master', 'master')]: master,
    'homework/shared/code.qmd': '{{< include /shared/style.qmd >}}\n',
    'shared/style.qmd': 'shared style\n',
    [GENERATOR]: generator,
  })
  const revision = await commit({ [MASTER]: master }, `source\n\nTlda-Build-Tree: ${tree}`)
  await git.advanceHead('assignment-source', revision, null)
  await git.markBuilt('assignment-source', revision, null)
  const input = { sourceDocKey: 'assignment-source', sourceVersion: revision, handoutFilter: GENERATOR, templateSourceFile: MASTER }
  const archive = unzipSync(await deriveClassroomHandout(input, { loadLifecycle }))
  assert.equal(strFromU8(archive['master/shared/style.qmd']), 'shared style\n')
})

test('archive carries frozen literal CSV inputs for the student to render', async t => {
  const { commit, loadLifecycle } = await sourceStore(t)
  const master = [
    '---', 'title: Survey', '---', '```{r}',
    'EMdata = read.csv("data/EMdata.csv")',
    'named = utils::read.csv(file = "data/named.csv")',
    'remote = read.csv("https://example.test/survey.csv")',
    '# read.csv("comment.csv")',
    'x <- 1 # read.csv("inline-comment.csv")',
    "message('read.csv(\"data/decoy.csv\")')",
    'literal <- "a multiline string',
    "read.csv('multiline-string.csv')",
    'closing"',
    "message(\"escaped \\\" read.csv('escaped-string.csv')\")",
    '```', '```{r}', '#| eval: false', 'read.csv("not-evaluated.csv")', '```', '',
  ].join('\n')
  const files = { [MASTER]: master, [GENERATOR]: generator,
    'homework/data/EMdata.csv': 'justice,CLlib\nexample,50\n', 'homework/data/named.csv': 'x\n1\n',
    'homework/data/decoy.csv': 'must not be carried from a string literal' }
  const tree = await commit(files)
  const revision = await commit({ [MASTER]: master }, `source\n\nTlda-Build-Tree: ${tree}`)
  const input = { sourceDocKey: 'assignment-source', sourceVersion: revision, handoutFilter: GENERATOR, templateSourceFile: MASTER }
  const archive = unzipSync(await deriveClassroomHandout(input, { loadLifecycle }))
  assert.equal(strFromU8(archive['master/data/EMdata.csv']), files['homework/data/EMdata.csv'])
  assert.equal(strFromU8(archive['master/data/named.csv']), files['homework/data/named.csv'])
  assert.equal(archive['master/comment.csv'], undefined)
  assert.equal(archive['master/data/decoy.csv'], undefined)
  assert.equal(archive['master/inline-comment.csv'], undefined)
  assert.equal(archive['master/multiline-string.csv'], undefined)
  assert.equal(archive['master/escaped-string.csv'], undefined)
  assert.equal(archive['master/not-evaluated.csv'], undefined)
  const laterTree = await commit({ ...files, 'homework/data/EMdata.csv': 'changed after issue' })
  await commit({ [MASTER]: master }, `source\n\nTlda-Build-Tree: ${laterTree}`, revision)
  assert.deepEqual(unzipSync(await deriveClassroomHandout(input, { loadLifecycle })), archive)
})

test('declared resources follow master flattening, keep other project paths, and stay frozen', async t => {
  const { commit, loadLifecycle } = await sourceStore(t)
  const files = {
    [MASTER]: '---\ntitle: Resources\n---\nSOLUTION\n', [GENERATOR]: generator,
    '_quarto.yml': 'project:\n  resources: [homework/starter.R, data/input.csv, homework/assets/photo.png]\n',
    'homework/starter.R': 'student starter', 'data/input.csv': 'x\n1\n',
    'homework/assets/photo.png': Buffer.from([137, 80, 78, 71]),
    'data/unrelated.csv': 'not declared', 'homework/answers.solutions.qmd': 'SOLUTION',
  }
  const tree = await commit(files)
  const revision = await commit({ [MASTER]: files[MASTER] }, `source\n\nTlda-Build-Tree: ${tree}`)
  const input = { sourceDocKey: 'assignment-source', sourceVersion: revision, handoutFilter: GENERATOR, templateSourceFile: MASTER }
  const before = unzipSync(await deriveClassroomHandout(input, { loadLifecycle }))
  assert.equal(strFromU8(before['master/starter.R']), files['homework/starter.R'])
  assert.equal(strFromU8(before['master/data/input.csv']), files['data/input.csv'])
  assert.deepEqual(Buffer.from(before['master/assets/photo.png']), files['homework/assets/photo.png'])
  assert.equal(before['master/data/unrelated.csv'], undefined)
  assert.equal(before['master/answers.solutions.qmd'], undefined)
  const laterTree = await commit({ ...files, 'homework/starter.R': 'advanced' })
  await commit({ [MASTER]: files[MASTER] }, `source\n\nTlda-Build-Tree: ${laterTree}`, revision)
  assert.deepEqual(unzipSync(await deriveClassroomHandout(input, { loadLifecycle })), before)
})

for (const [resource, reason] of [
  ['../outside.csv', /escapes the assignment source/],
  ['/outside.csv', /literal project file/],
  ['data/*.csv', /literal project file/],
  ['data', /literal project file/],
  ['missing.csv', /absent from the assignment source/],
  [MASTER, /authored master or solution/],
  ['homework/answers.solutions.qmd', /authored master or solution/],
  ['homework/notes.qmd', /contains solution blocks/],
  ['homework/master.css', /collides with a generated handout file/],
  ['homework/data/input.csv', /collides with a generated handout file/],
]) {
  test(`resource declaration refuses ${resource} without issuing an unsafe or incomplete ZIP`, async t => {
    const { commit, loadLifecycle } = await sourceStore(t)
    const files = {
      [MASTER]: 'SOLUTION', [GENERATOR]: generator,
      '_quarto.yml': `project:\n  resources: [data/input.csv, ${JSON.stringify(resource)}]\n`,
      'data/input.csv': 'root data', 'homework/data/input.csv': 'different document data',
      'homework/answers.solutions.qmd': 'SOLUTION',
      'homework/notes.qmd': '::: {.callout-solution}\nprivate answer\n:::\n',
      'homework/master.css': 'must not replace generated style',
    }
    const tree = await commit(files)
    const revision = await commit({ [MASTER]: files[MASTER] }, `source\n\nTlda-Build-Tree: ${tree}`)
    await assert.rejects(deriveClassroomHandout({ sourceDocKey: 'assignment-source', sourceVersion: revision,
      handoutFilter: GENERATOR, templateSourceFile: MASTER }, { loadLifecycle }), reason)
  })
}

test('resource realpath cannot follow a checkout link outside the project', async t => {
  const { commit, loadLifecycle } = await sourceStore(t)
  const tree = await commit({ [MASTER]: 'SOLUTION', [GENERATOR]: generator,
    '_quarto.yml': 'project:\n  resources: [homework/linked.csv]\n' })
  const revision = await commit({ [MASTER]: 'SOLUTION' }, `source\n\nTlda-Build-Tree: ${tree}`)
  const outside = await mkdtemp(join(tmpdir(), 'handout-outside-'))
  t.after(() => rm(outside, { recursive: true, force: true }))
  await writeFile(join(outside, 'private.csv'), 'must not enter the ZIP')
  const assemble = async options => {
    const instance = await materializeBuildInstance(options)
    await symlink(join(outside, 'private.csv'), join(instance.source, 'homework', 'linked.csv'))
    return instance
  }
  await assert.rejects(deriveClassroomHandout({ sourceDocKey: 'assignment-source', sourceVersion: revision,
    handoutFilter: GENERATOR, templateSourceFile: MASTER }, { loadLifecycle, assemble }), /resource escapes the assignment source/)
})

for (const [target, linkPath, linkTarget, resource, reason] of [
  [MASTER, 'homework/starter.R', 'master.qmd', 'homework/starter.R', /authored master or solution/],
  ['homework/answers.solutions.qmd', 'homework/starter.R', 'answers.solutions.qmd', 'homework/starter.R', /authored master or solution/],
  ['homework/notes.qmd', 'homework/starter.R', 'notes.qmd', 'homework/starter.R', /contains solution blocks/],
  ['private/master.qmd', 'homework/assets', '../private', 'homework/assets/master.qmd', /contains solution blocks/],
  ['private/solutions/starter.R', 'homework/assets', '../private/solutions', 'homework/assets/starter.R', /authored master or solution/],
]) {
  test(`frozen resource alias ${resource} cannot leak ${target} after link materialization`, async t => {
    const { git, commit, loadLifecycle } = await sourceStore(t)
    const files = { [MASTER]: 'SOLUTION', [GENERATOR]: generator,
      '_quarto.yml': `project:\n  resources: [${JSON.stringify(resource)}]\n`,
      ...(target === MASTER ? {} : { [target]: '::: {.callout-solution}\nprivate answer\n:::\n' }),
    }
    const base = await commit(files)
    const tree = await treeWithLinks(git, base, { [linkPath]: linkTarget })
    const revision = await commit({ [MASTER]: files[MASTER] }, `source\n\nTlda-Build-Tree: ${tree}`)
    let sawMaterializedAlias = false
    const assemble = async options => {
      const instance = await materializeBuildInstance(options)
      // The regression depends on the real materializer copying the target:
      // a test that leaves a symlink would only exercise the old realpath gate.
      assert.equal((await lstat(join(instance.source, resource))).isSymbolicLink(), false)
      assert.equal((await readFile(join(instance.source, resource), 'utf8')), files[target])
      sawMaterializedAlias = true
      return instance
    }
    await assert.rejects(deriveClassroomHandout({ sourceDocKey: 'assignment-source', sourceVersion: revision,
      handoutFilter: GENERATOR, templateSourceFile: MASTER }, { loadLifecycle, assemble }), reason)
    assert.equal(sawMaterializedAlias, true)
  })
}

test('safe frozen resource aliases and directory links retain declared placement and bytes', async t => {
  const { git, commit, loadLifecycle } = await sourceStore(t)
  const files = { [MASTER]: 'SOLUTION', [GENERATOR]: generator,
    '_quarto.yml': 'project:\n  resources: [homework/starter.R, homework/data/input.csv]\n',
    'assets/student.R': 'print("student starter")\n', 'data/input.csv': 'x\n1\n',
  }
  const base = await commit(files)
  const tree = await treeWithLinks(git, base, {
    'homework/starter.R': '../assets/intermediate.R',
    'assets/intermediate.R': 'student.R', 'homework/data': '../data',
  })
  const revision = await commit({ [MASTER]: files[MASTER] }, `source\n\nTlda-Build-Tree: ${tree}`)
  const archive = unzipSync(await deriveClassroomHandout({ sourceDocKey: 'assignment-source', sourceVersion: revision,
    handoutFilter: GENERATOR, templateSourceFile: MASTER }, { loadLifecycle }))
  assert.equal(strFromU8(archive['master/starter.R']), files['assets/student.R'])
  assert.equal(strFromU8(archive['master/data/input.csv']), files['data/input.csv'])
})

for (const [path, reason] of [['data/missing.csv', /absent from the assignment source/], ['../../../outside.csv', /escapes the assignment source/]]) {
  test(`CSV dependency refuses ${path} rather than issuing an incomplete or escaping archive`, async t => {
    const { commit, loadLifecycle } = await sourceStore(t)
    const master = `---\ntitle: Survey\n---\n\`\`\`{r}\nread.csv("${path}")\n\`\`\`\n`
    const tree = await commit({ [MASTER]: master, [GENERATOR]: generator })
    const revision = await commit({ [MASTER]: master }, `source\n\nTlda-Build-Tree: ${tree}`)
    await assert.rejects(deriveClassroomHandout({ sourceDocKey: 'assignment-source', sourceVersion: revision,
      handoutFilter: GENERATOR, templateSourceFile: MASTER }, { loadLifecycle }), reason)
  })
}
