/**
 * **A former name resolves to the project that holds it now, in one hop, and
 * is reserved.**
 *
 * A renamed project lists its earlier names in `project.json` `formerNames`.
 * `resolveProjectName` is the one lookup: a current name is itself, a former
 * name is its current holder (A renamed to B and then to C resolves to C
 * directly), and a name no project has or had is nothing. No project is
 * created under a former name. Two projects holding one former name is
 * refused, not resolved to either.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeProjectStore, createProject, initProjectStore, projectDir, resolveProjectName } from './project-store.mjs'
import { formerNamesAfterRename, resolveFromProjects } from './project-former-names.mjs'

// What a rename leaves in project.json (S3 writes it; here it is set directly).
function renamedOnDisk(from, to) {
  const file = join(projectDir(from), 'project.json')
  const project = JSON.parse(readFileSync(file, 'utf8'))
  const next = { ...project, name: to, formerNames: formerNamesAfterRename(project, to) }
  rmSync(file)
  writeFileSync(join(projectDir(to), 'project.json'), JSON.stringify(next, null, 2))
}

async function store(t) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-former-names-'))
  await initProjectStore(root)
  t.after(async () => { await closeProjectStore(); rmSync(root, { recursive: true, force: true }) })
  return root
}

test('a current name is itself, a former one is its holder, an unknown one is nothing', async t => {
  const root = await store(t)
  createProject({ name: 'deck-a', title: 'Deck', documentRoots: ['main.md'] })
  createProject({ name: 'other', title: 'Other', documentRoots: ['main.md'] })
  assert.deepEqual(await resolveProjectName('deck-a'), { current: 'deck-a', former: false }, 'positive control: before the rename')
  // The directory moves with the name (S3); stand in for it.
  const { renameSync, mkdirSync } = await import('node:fs')
  renameSync(join(root, 'deck-a'), join(root, 'deck-b'))
  writeFileSync(join(root, 'deck-b', 'project.json'), JSON.stringify({ ...JSON.parse(readFileSync(join(root, 'deck-b', 'project.json'), 'utf8')), name: 'deck-b', formerNames: ['deck-a'] }))
  assert.deepEqual(await resolveProjectName('deck-a'), { current: 'deck-b', former: true })
  assert.deepEqual(await resolveProjectName('deck-b'), { current: 'deck-b', former: false })
  assert.deepEqual(await resolveProjectName('other'), { current: 'other', former: false })
  assert.equal(await resolveProjectName('never-a-project'), null)
  assert.equal(existsSync(join(root, 'deck-a')), false)
  mkdirSync(join(root, 'deck-c'))
  renameSync(join(root, 'deck-b', 'project.json'), join(root, 'deck-c', 'project.json'))
  rmSync(join(root, 'deck-b'), { recursive: true })
  const b = JSON.parse(readFileSync(join(root, 'deck-c', 'project.json'), 'utf8'))
  writeFileSync(join(root, 'deck-c', 'project.json'), JSON.stringify({ ...b, name: 'deck-c', formerNames: formerNamesAfterRename(b, 'deck-c') }))
  assert.deepEqual(await resolveProjectName('deck-a'), { current: 'deck-c', former: true }, 'A → B → C: A resolves to C in one hop')
  assert.deepEqual(await resolveProjectName('deck-b'), { current: 'deck-c', former: true })
})

test('a former name is reserved: creating a project under it is refused, naming the holder', async t => {
  await store(t)
  createProject({ name: 'deck-a', title: 'Deck', documentRoots: ['main.md'] })
  createProject({ name: 'deck-b', title: 'Placeholder', documentRoots: ['main.md'] })
  rmSync(projectDir('deck-b'), { recursive: true })
  const { mkdirSync } = await import('node:fs')
  mkdirSync(projectDir('deck-b'))
  renamedOnDisk('deck-a', 'deck-b')
  assert.throws(() => createProject({ name: 'deck-a', title: 'Again', documentRoots: ['main.md'] }),
    /Project name "deck-a" is reserved: it is a former name of project "deck-b"/)
  assert.equal(existsSync(join(projectDir('deck-a'), 'project.json')), false, 'nothing was created')
  assert.doesNotThrow(() => createProject({ name: 'deck-z', title: 'New', documentRoots: ['main.md'] }), 'positive control: an unreserved name is created')
})

test('a former name held by two projects resolves to neither', () => {
  const projects = [{ name: 'x', formerNames: ['old'] }, { name: 'y', formerNames: ['old'] }]
  assert.throws(() => resolveFromProjects(projects, 'old'), /"old" is a former name of 2 projects \(x, y\); it resolves to none of them/)
  assert.deepEqual(resolveFromProjects(projects, 'x'), { current: 'x', former: false })
})

test('a rename carries earlier former names forward, and a rename back takes the name out', () => {
  assert.deepEqual(formerNamesAfterRename({ name: 'b', formerNames: ['a'] }, 'c'), ['a', 'b'])
  assert.deepEqual(formerNamesAfterRename({ name: 'b', formerNames: ['a'] }, 'a'), ['b'])
  assert.deepEqual(formerNamesAfterRename({ name: 'a' }, 'b'), ['a'])
})
