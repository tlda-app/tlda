import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { unzipSync, strFromU8 } from 'fflate'
import { createSourceLifecycleStore } from '../server/lib/source-lifecycle.mjs'
import { deriveClassroomHandout } from '../server/lib/classroom-handout.mjs'
import { inspectSubmissionArchive, strayAnswers, missingAnswers, missingExercises } from '../server/lib/classroom-submission.mjs'
import { generateClassroomFixture } from '../cli/lib/classroom-render.mjs'
import YAML from 'yaml'

const exec = promisify(execFile)

// Opt in with the real HW6 checkout. Import its committed tree, including link
// modes, into a private lifecycle; never run the generator in the author's tree.
test('HW6 frozen handout carries its linked starter and runnable data without solutions', {
  skip: !process.env.TLDA_HW6_SOURCE_DIR,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'classroom-hw6-handout-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const sourceDir = process.env.TLDA_HW6_SOURCE_DIR
  const sourceRevision = (await exec('git', ['-C', sourceDir, 'rev-parse', process.env.TLDA_HW6_SOURCE_REVISION || 'HEAD'])).stdout.trim()
  const lifecycle = createSourceLifecycleStore({ root, project: 'handout-resource-test' })
  await lifecycle.gitRepository()
  const gitDir = join(root, 'git')
  await exec('git', ['--git-dir', gitDir, 'fetch', '--quiet', '--no-tags', '--depth=1', sourceDir, sourceRevision])
  const revision = (await exec('git', ['--git-dir', gitDir, '-c', 'user.name=Handout test', '-c', 'user.email=test@example.test',
    'commit-tree', `${sourceRevision}^{tree}`, '-m', `HW6 source\n\nTlda-Build-Tree: ${sourceRevision}`])).stdout.trim()
  const archive = await deriveClassroomHandout({ sourceDocKey: 'handout-resource-test', sourceVersion: revision,
    handoutFilter: 'bin/make-handout.py', templateSourceFile: 'homework/homework-06.qmd' },
  { loadLifecycle: async () => lifecycle })
  const members = unzipSync(archive)
  const handout = strFromU8(members['homework-06/homework-06.qmd'])
  assert.match(handout, /\[turnout-starter\.R\]\(turnout-starter\.R\)/)
  for (const [file, source] of [
    ['turnout-starter.R', 'homework/turnout-starter.R'],
    ['data/ga_turnout_2024_county_race.csv', 'data/ga_turnout_2024_county_race.csv'],
  ]) {
    assert.ok(members[`homework-06/${file}`], `missing linked resource ${file}`)
    const expected = await lifecycle.readRevisionFile(sourceRevision, source)
    assert.deepEqual(Buffer.from(members[`homework-06/${file}`]), expected, `${file} keeps its authored bytes`)
  }
  assert.deepEqual(Object.keys(members).sort(), [
    'homework-06/_quarto.yml',
    'homework-06/class.scss',
    'homework-06/data/ga_turnout_2024_county_race.csv',
    'homework-06/homework-06.qmd',
    'homework-06/homework-06.qmd.support/answer-placement-warning.lua',
    'homework-06/homework-06.qmd.support/baseline.txt',
    'homework-06/solution-callout.lua',
    'homework-06/turnout-starter.R',
  ], 'only existing generated handout/config files and the two declared resources')
  assert.doesNotMatch(handout, /:::+\s*\{[^}\n]*\.(?:callout-solution|solution)\b/)
  const answers = [...handout.matchAll(/#(ans-[\w-]+)/g)].map(match => match[1])
  const exercises = [...handout.matchAll(/#(exr-[\w-]+)/g)].map(match => match[1])
  assert.equal(answers.length, 3)
  assert.equal(exercises.length, 3)
  const validation = inspectSubmissionArchive(archive, { template: handout })
  assert.equal(validation.ok, true, validation.errors.join('\n'))
  assert.deepEqual(strayAnswers(handout, handout), [])
  assert.deepEqual(missingAnswers(handout, answers), [])
  assert.deepEqual(missingExercises(handout, exercises), [])
  const extracted = join(root, 'extracted')
  for (const [file, bytes] of Object.entries(members)) {
    await mkdir(dirname(join(extracted, file)), { recursive: true })
    await writeFile(join(extracted, file), bytes)
  }
  const result = await exec('Rscript', ['turnout-starter.R'], { cwd: join(extracted, 'homework-06'), timeout: 30000 })
  assert.match(result.stdout, /-0\.0782250/)
  assert.match(result.stdout, /0\.4924511/)
  assert.match(result.stdout, /\[1\] 0/)
  t.diagnostic(`HW6 tree ${sourceRevision}; 8 members; linked starter ran; validator accepted; 3 answer/exercise pairs, no solution blocks`)
})

test('HW6 setup staging preserves declared resources for the frozen source and handout deriver', {
  skip: !process.env.TLDA_HW6_SOURCE_DIR,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'classroom-hw6-staging-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const sourceDir = process.env.TLDA_HW6_SOURCE_DIR
  const actualRevision = (await exec('git', ['-C', sourceDir, 'rev-parse', 'HEAD'])).stdout.trim()
  if (process.env.TLDA_HW6_SOURCE_REVISION) assert.equal(actualRevision, process.env.TLDA_HW6_SOURCE_REVISION)
  const fixture = generateClassroomFixture({ sourceRoot: sourceDir, outDir: root,
    homeworkPath: 'homework/homework-06.qmd', handoutGenerator: 'bin/make-handout.py',
    solutionFilter: 'homework/solution-callout.lua', supportFiles: ['class.scss', 'bin/answer-placement-warning.lua'] })
  const declared = ['homework/turnout-starter.R', 'data/ga_turnout_2024_county_race.csv']
  const config = YAML.parse(await readFile(join(root, '_quarto.yml'), 'utf8'))
  assert.deepEqual(config.project.resources, declared)
  for (const file of declared) {
    assert.ok(fixture.copiedFiles.includes(file), `setup must link declared resource ${file}`)
    assert.deepEqual(await readFile(join(root, file)), await readFile(join(sourceDir, file)))
  }
})
