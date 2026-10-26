import assert from 'node:assert/strict'
import fs, { lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { listRootArtifacts, readArtifact, referenceArtifactOnBranch, retainArtifact } from './build-artifacts.mjs'

test('COW retained builds preserve byte, mode, symlink and branch boundaries', async () => {
  const base = mkdtempSync(join(tmpdir(), 'tlda-retained-sharing-'))
  const storeRoot = join(base, 'store')
  const project = 'sharing'
  const root = 'chapters/chapter.qmd'
  const put = (tree, path, bytes, mode = 0o644) => {
    const file = join(tree, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, bytes, { mode })
    return file
  }
  const retain = (fromDir, branch, buildId) => retainArtifact({
    project, root, fromDir, branch, buildId, sourceRevision: `revision-${buildId}`, storeRoot,
  })
  const inode = file => statSync(file).ino
  const warn = console.warn
  const warnings = []
  try {
    const firstTree = join(base, 'first')
    put(firstTree, '_assets/first/shared.js', 'unchanged library')
    put(firstTree, '_assets/first/changed.js', 'version one')
    put(firstTree, 'mode.txt', 'same bytes')
    put(firstTree, 'chapter.html', 'first build')
    put(firstTree, 'collision.txt', 'same file')
    put(firstTree, 'collision.txt.tlda-clone', 'real rendered file')
    const first = await retain(firstTree, 'authored', 'first')
    const firstOut = join(first.dir, 'output')
    // A link inside the old output must never supply mutable external bytes.
    const external = join(base, 'external')
    put(external, 'nested.txt', 'external bytes')
    symlinkSync(external, join(firstOut, 'linked-directory'))
    symlinkSync(join(external, 'nested.txt'), join(firstOut, 'linked-file.txt'))
    await referenceArtifactOnBranch({ project, root, fromBranch: 'authored', toBranch: 'main', storeRoot })

    const nextTree = join(base, 'next')
    put(nextTree, '_assets/second/shared.js', 'unchanged library')
    put(nextTree, '_assets/second/changed.js', 'version two') // Same size, different bytes.
    put(nextTree, 'mode.txt', 'same bytes', 0o600)
    put(nextTree, 'chapter.html', 'second build')
    put(nextTree, 'collision.txt', 'same file')
    put(nextTree, 'collision.txt.tlda-clone', 'real rendered file')
    put(nextTree, 'linked-directory/nested.txt', 'external bytes')
    put(nextTree, 'linked-file.txt', 'external bytes')
    console.warn = message => warnings.push(message)
    const second = await retain(nextTree, 'main', 'second')
    console.warn = warn
    const secondOut = join(second.dir, 'output')
    const oldAsset = join(firstOut, '_assets/first/shared.js')
    const newAsset = join(secondOut, '_assets/second/shared.js')
    assert.notEqual(inode(oldAsset), inode(newAsset), 'COW retains independent inodes despite equal bytes')
    for (const field of ['uid', 'gid']) {
      assert.equal(statSync(newAsset)[field], statSync(join(nextTree, '_assets/second/shared.js'))[field], field)
    }
    assert.notEqual(inode(join(firstOut, '_assets/first/changed.js')), inode(join(secondOut, '_assets/second/changed.js')))
    assert.notEqual(inode(join(firstOut, 'mode.txt')), inode(join(secondOut, 'mode.txt')))
    assert.notEqual(inode(join(firstOut, 'collision.txt')), inode(join(secondOut, 'collision.txt')), 'rendered suffix names keep independent files')
    assert.equal(readFileSync(join(secondOut, 'collision.txt'), 'utf8'), 'same file')
    assert.equal(readFileSync(join(secondOut, 'collision.txt.tlda-clone'), 'utf8'), 'real rendered file')
    assert.deepEqual(warnings, [], 'rendered suffix names do not collide with private clone paths')
    assert.equal(statSync(join(firstOut, 'mode.txt')).mode & 0o777, 0o644)
    assert.equal(statSync(join(secondOut, 'mode.txt')).mode & 0o777, 0o600)
    assert.equal(readFileSync(join(firstOut, '_assets/first/changed.js'), 'utf8'), 'version one')
    assert.equal(readFileSync(join(firstOut, 'chapter.html'), 'utf8'), 'first build')
    for (const file of ['linked-directory/nested.txt', 'linked-file.txt']) {
      assert.notEqual(inode(join(secondOut, file)), inode(join(external, 'nested.txt')), 'symlinks never supply shared files')
    }
    const selected = readArtifact(project, root, 'main', { storeRoot })
    const original = readArtifact(project, root, 'authored', { storeRoot })
    assert.equal(selected.buildId, 'second')
    assert.equal(selected.provenance.sourceRevision, 'revision-second')
    assert.equal(original.buildId, 'first')
    assert.equal(original.provenance.sourceRevision, 'revision-first')
    // Both staging writes and writes to a later build stay independent.
    writeFileSync(join(nextTree, '_assets/second/shared.js'), 'later mutation')
    assert.equal(readFileSync(newAsset, 'utf8'), 'unchanged library')
    assert.equal(readFileSync(oldAsset, 'utf8'), 'unchanged library')
    writeFileSync(newAsset, 'a later retained write')
    assert.equal(readFileSync(oldAsset, 'utf8'), 'unchanged library')
  } finally {
    console.warn = warn
    rmSync(base, { recursive: true, force: true })
  }
})

test('clone temporaries preserve rendered dangling links and external targets', { skip: process.platform !== 'darwin' }, async t => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'tlda-retained-collision-')))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const input = join(base, 'input')
  mkdirSync(input)
  writeFileSync(join(input, 'page.html'), 'retained page')
  writeFileSync(join(input, 'shared.js'), 'retained library')
  const options = { project: 'collision', root: 'chapter.qmd', fromDir: input, storeRoot: join(base, 'store'), sourceRevision: 'revision' }
  const first = await retainArtifact({ ...options, buildId: 'first' })
  const missing = join(base, 'missing-external')
  const external = join(base, 'external')
  writeFileSync(external, 'external bytes must stay unchanged')
  const before = statSync(external, { bigint: true })
  symlinkSync(missing, join(input, 'page.html.tlda-clone'))
  symlinkSync(external, join(input, 'shared.js.tlda-clone'))
  const second = await retainArtifact({ ...options, buildId: 'second' })
  const output = join(second.dir, 'output')
  assert.equal(lstatSync(join(output, 'page.html.tlda-clone')).isSymbolicLink(), true)
  assert.equal(readlinkSync(join(output, 'page.html.tlda-clone')), missing)
  assert.equal(lstatSync(missing, { throwIfNoEntry: false }), undefined, 'a dangling external target must not be created')
  assert.equal(lstatSync(join(output, 'shared.js.tlda-clone')).isSymbolicLink(), true)
  assert.equal(readlinkSync(join(output, 'shared.js.tlda-clone')), external)
  const after = statSync(external, { bigint: true })
  for (const field of ['ino', 'mode', 'size', 'mtimeNs']) assert.equal(after[field], before[field], field)
  assert.equal(readFileSync(external, 'utf8'), 'external bytes must stay unchanged')
  assert.deepEqual(readdirSync(output).sort(), readdirSync(input).sort(), 'only rendered entries are published')
  assert.deepEqual(readdirSync(second.dir).sort(), ['output', 'provenance.json'])
  assert.deepEqual(readdirSync(dirname(first.dir)).sort(), ['first', 'second', 'selected.json'])
})

test('failed clone cleanup cannot publish temporary entries', { skip: process.platform !== 'darwin' }, async t => {
  const base = mkdtempSync(join(tmpdir(), 'tlda-retained-cleanup-'))
  const originalRemove = fs.rmSync, originalExec = childProcess.execFile
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
    originalRemove(base, { recursive: true, force: true })
  })
  const input = join(base, 'input')
  mkdirSync(input)
  writeFileSync(join(input, 'page.html'), 'retained page')
  const options = { project: 'cleanup', root: 'chapter.qmd', fromDir: input, storeRoot: join(base, 'store'), sourceRevision: 'revision' }
  const first = await retainArtifact({ ...options, buildId: 'first' })
  let metadataRefusals = 0, cleanupFailures = 0
  const warnings = []
  t.mock.method(console, 'warn', message => warnings.push(message))
  t.mock.method(childProcess, 'execFile', (file, args, options, callback) => {
    if (file !== 'python3' || !args[1]?.includes('COPYFILE_METADATA')) return originalExec(file, args, options, callback)
    metadataRefusals += 1
    return { stdin: { on() {}, end() { queueMicrotask(() => callback(new Error('controlled metadata refusal'))) } } }
  })
  t.mock.method(fs, 'rmSync', (path, options) => {
    if (String(path).includes('.incoming-') && (String(path).endsWith('.tlda-clone') || /\/clones-[^/]+$/.test(String(path)))) {
      cleanupFailures += 1
      throw new Error('controlled clone cleanup failure')
    }
    return originalRemove(path, options)
  })
  syncBuiltinESMExports()
  const second = await retainArtifact({ ...options, buildId: 'second' })
  assert.equal(metadataRefusals, 1, 'the metadata failure control must be reached')
  assert.ok(cleanupFailures > 0, 'the cleanup failure control must be reached')
  assert.ok(warnings.some(message => message.includes('controlled clone cleanup failure')))
  assert.deepEqual(readdirSync(join(second.dir, 'output')), ['page.html'], 'cleanup failure must not publish a helper file')
  assert.equal(readFileSync(join(second.dir, 'output/page.html'), 'utf8'), 'retained page')
  assert.deepEqual(readdirSync(second.dir).sort(), ['output', 'provenance.json'])
  assert.deepEqual(readdirSync(dirname(first.dir)).sort(), ['first', 'second', 'selected.json'])
})

test('a COW file takes exact staged timestamps, xattrs and ACL rather than prior metadata', { skip: process.platform !== 'darwin' }, async t => {
  const base = mkdtempSync(join(tmpdir(), 'tlda-retained-metadata-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const input = join(base, 'input')
  mkdirSync(input)
  writeFileSync(join(input, 'page.html'), 'equal retained bytes')
  const options = { project: 'metadata', root: 'chapter.qmd', fromDir: input, storeRoot: join(base, 'store'), sourceRevision: 'revision' }
  const first = await retainArtifact({ ...options, buildId: 'first' })
  const old = join(first.dir, 'output/page.html')
  execFileSync('/usr/bin/xattr', ['-w', 'com.tlda.prior', 'prior only', old])
  execFileSync('/bin/chmod', ['+a', 'everyone allow read', old])
  const pending = retainArtifact({ ...options, buildId: 'second' })
  const rootDirectory = dirname(first.dir)
  const incoming = readdirSync(rootDirectory).find(name => name.startsWith('second.incoming-'))
  assert.ok(incoming, 'the clone is pending in its private staging wrapper')
  const staged = join(rootDirectory, incoming, 'build/output/page.html')
  execFileSync('/usr/bin/xattr', ['-w', 'com.tlda.current', 'new staged metadata', staged])
  execFileSync('/bin/chmod', ['+a', 'everyone allow write', staged])
  const metadata = file => {
    const stat = statSync(file, { bigint: true })
    const names = execFileSync('/usr/bin/xattr', [file], { encoding: 'utf8' }).trim().split('\n').filter(Boolean)
    return { mode: stat.mode, uid: stat.uid, gid: stat.gid, mtime: stat.mtimeNs, atime: stat.atimeNs,
      xattrs: Object.fromEntries(names.map(name => [name, execFileSync('/usr/bin/xattr', ['-px', name, file], { encoding: 'utf8' }).replace(/\s/g, '')])),
      acl: execFileSync('/bin/ls', ['-led', file], { encoding: 'utf8' }).split('\n').slice(1).filter(Boolean) }
  }
  const expected = metadata(staged), stagedInode = statSync(staged).ino
  const second = await pending
  const next = join(second.dir, 'output/page.html')
  assert.notEqual(statSync(next).ino, stagedInode, 'sharing must succeed rather than silently keep the original copy')
  assert.deepEqual(metadata(next), expected)
  assert.equal(readFileSync(next, 'utf8'), 'equal retained bytes')
  assert.equal(execFileSync('/usr/bin/xattr', ['-p', 'com.tlda.prior', old], { encoding: 'utf8' }).trim(), 'prior only')
})

test('a clone that fails keeps the complete staged copy and says which file', { skip: process.platform !== 'darwin' }, async t => {
  const base = mkdtempSync(join(tmpdir(), 'tlda-retained-clone-failure-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const input = join(base, 'input')
  mkdirSync(input)
  writeFileSync(join(input, 'page.html'), 'equal retained bytes')
  writeFileSync(join(input, 'other.html'), 'also equal')
  const options = { project: 'clone-failure', root: 'chapter.qmd', fromDir: input, storeRoot: join(base, 'store'), sourceRevision: 'revision' }
  const first = await retainArtifact({ ...options, buildId: 'first' })
  const warn = console.warn
  const warnings = []
  console.warn = message => warnings.push(message)
  try {
    const pending = retainArtifact({ ...options, buildId: 'second' })
    // Compared equal already; gone before the helper clones it.
    rmSync(join(first.dir, 'output/page.html'))
    const incoming = readdirSync(dirname(first.dir)).find(name => name.startsWith('second.incoming-'))
    const stagedInode = statSync(join(dirname(first.dir), incoming, 'build/output/page.html')).ino
    const otherInode = statSync(join(dirname(first.dir), incoming, 'build/output/other.html')).ino
    const second = await pending
    assert.equal(readFileSync(join(second.dir, 'output/page.html'), 'utf8'), 'equal retained bytes')
    assert.equal(statSync(join(second.dir, 'output/page.html')).ino, stagedInode, 'the staged copy is what was retained')
    assert.notEqual(statSync(join(second.dir, 'output/other.html')).ino, otherInode, 'the other file was still shared')
    assert.equal(warnings.length, 1, warnings.join('\n'))
    assert.match(warnings[0], /retained copy at .*page\.html; could not share .*first\/output\/page\.html: .*clonefile: No such file/)
  } finally {
    console.warn = warn
  }
})

test('async retention hides unfinished output and cannot replace a concurrent same-id artifact', async t => {
  const base = mkdtempSync(join(tmpdir(), 'tlda-retained-concurrent-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const input = join(base, 'input')
  mkdirSync(input)
  writeFileSync(join(input, 'page.html'), 'retained page')
  const options = { project: 'concurrent', root: 'chapter.qmd', fromDir: input, storeRoot: join(base, 'store'), sourceRevision: 'revision' }
  const first = await retainArtifact({ ...options, buildId: 'first' })
  const pending = retainArtifact({ ...options, buildId: 'second' })
  assert.deepEqual(listRootArtifacts(options.project, options.root, 'main', options.storeRoot).map(a => a.buildId), ['first'])
  await pending
  const outcomes = await Promise.allSettled([
    retainArtifact({ ...options, buildId: 'same-id' }),
    retainArtifact({ ...options, buildId: 'same-id' }),
  ])
  assert.equal(outcomes.filter(r => r.status === 'fulfilled').length, 1)
  assert.equal(outcomes.filter(r => r.status === 'rejected').length, 1)
  assert.equal(readFileSync(join(first.dir, 'output/page.html'), 'utf8'), 'retained page')
  assert.equal(listRootArtifacts(options.project, options.root, 'main', options.storeRoot).length, 3)
  const rootDirectory = dirname(first.dir)
  assert.equal(readdirSync(rootDirectory).some(name => name.includes('.incoming-')), false)
})

test('missing previous output and corrupt selection warn and retain a fresh build', async () => {
  const base = mkdtempSync(join(tmpdir(), 'tlda-retained-missing-'))
  const fromDir = join(base, 'input')
  const storeRoot = join(base, 'store')
  const options = { project: 'missing', root: 'chapter.qmd', fromDir, sourceRevision: 'revision', storeRoot }
  mkdirSync(fromDir)
  writeFileSync(join(fromDir, 'chapter.html'), 'retained page')
  const warn = console.warn
  const warnings = []
  try {
    const first = await retainArtifact({ ...options, buildId: 'first' })
    rmSync(join(first.dir, 'output'), { recursive: true })
    console.warn = message => warnings.push(message)
    const next = await retainArtifact({ ...options, buildId: 'next' })
    assert.equal(readFileSync(join(next.dir, 'output/chapter.html'), 'utf8'), 'retained page')
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /selected build first.*has no compiled output/)
    const selection = join(dirname(next.dir), 'selected.json')
    writeFileSync(selection, '{invalid')
    const healed = await retainArtifact({ ...options, buildId: 'healed' })
    assert.equal(readArtifact(options.project, options.root, 'main', { storeRoot }).buildId, 'healed')
    assert.notEqual(statSync(join(next.dir, 'output/chapter.html')).ino, statSync(join(healed.dir, 'output/chapter.html')).ino)
    assert.equal(warnings.length, 2)
    assert.match(warnings[1], /retaining a fresh copy.*selection.*not valid JSON/)
  } finally {
    console.warn = warn
    rmSync(base, { recursive: true, force: true })
  }
})
