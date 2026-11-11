import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, readlinkSync, lstatSync } from 'node:fs'
import { cp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { copyTree } from './clone-tree.mjs'

const freeKb = dir => Number(execFileSync('df', ['-k', dir], { encoding: 'utf8' }).trim().split('\n').at(-1).split(/\s+/)[3])
const MB = 1024 * 1024

// 2026-11-10: preview integration copied the 2.8 GB served tree twice per run
// after every build, about 34 GB of writes in ten minutes on the iMac, and the
// machine ran out of memory and panicked. Node's COPYFILE_FICLONE does not
// clone on macOS (libuv answers ENOSYS), so passing it to fs.cp wrote every byte.
test('a tree copy on one APFS volume clones instead of writing its bytes', { skip: process.platform !== 'darwin' }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'clone-tree-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'src', 'book'), { recursive: true })
  writeFileSync(join(root, 'src', 'book', 'big.bin'), randomBytes(256 * MB))
  execFileSync('sync')
  // Positive control: the old copy really consumes the space, so the
  // measurement below can fail.
  let before = freeKb(root)
  await cp(join(root, 'src'), join(root, 'plain'), { recursive: true, dereference: true })
  execFileSync('sync')
  assert.ok((before - freeKb(root)) * 1024 > 200 * MB, 'fs.cp should write the bytes')
  before = freeKb(root)
  assert.equal(await copyTree(join(root, 'src'), join(root, 'cloned'), { dereference: true }), 'cloned')
  execFileSync('sync')
  assert.ok((before - freeKb(root)) * 1024 < 64 * MB, `cloning used ${Math.round((before - freeKb(root)) / 1024)} MB`)
  assert.ok(readFileSync(join(root, 'cloned', 'book', 'big.bin')).equals(readFileSync(join(root, 'src', 'book', 'big.bin'))))
})

test('a tree copy merges into an existing directory, follows links only when asked, and copies a single file', async t => {
  const root = mkdtempSync(join(tmpdir(), 'clone-tree-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'src', 'sub'), { recursive: true })
  writeFileSync(join(root, 'src', 'sub', 'a.txt'), 'new a')
  writeFileSync(join(root, 'target.txt'), 'linked')
  symlinkSync(join(root, 'target.txt'), join(root, 'src', 'link.txt'))
  mkdirSync(join(root, 'dest', 'sub'), { recursive: true })
  writeFileSync(join(root, 'dest', 'sub', 'a.txt'), 'old a')
  writeFileSync(join(root, 'dest', 'kept.txt'), 'kept')
  await copyTree(join(root, 'src'), join(root, 'dest'), { dereference: true })
  assert.equal(readFileSync(join(root, 'dest', 'sub', 'a.txt'), 'utf8'), 'new a')
  assert.equal(readFileSync(join(root, 'dest', 'kept.txt'), 'utf8'), 'kept')
  assert.equal(lstatSync(join(root, 'dest', 'link.txt')).isSymbolicLink(), false)
  assert.equal(readFileSync(join(root, 'dest', 'link.txt'), 'utf8'), 'linked')
  await copyTree(join(root, 'src'), join(root, 'verbatim'))
  assert.equal(readlinkSync(join(root, 'verbatim', 'link.txt')), join(root, 'target.txt'))
  await copyTree(join(root, 'target.txt'), join(root, 'copied.txt'))
  assert.equal(readFileSync(join(root, 'copied.txt'), 'utf8'), 'linked')
})
