import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

const run = promisify(execFile)
const script = path.join(path.dirname(new URL(import.meta.url).pathname), 'headless-shell-link.mjs')

function writePackage(dir, name, revision) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version: '0.0.0' }))
  if (revision) {
    fs.writeFileSync(path.join(dir, 'browsers.json'), JSON.stringify({
      browsers: [
        { name: 'chromium', revision: '9999' },
        { name: 'chromium-headless-shell', revision },
      ],
    }))
  }
}

// A checkout laid out as npm installs this one: `playwright` carries its own
// playwright-core, and a different top-level copy sits beside it.
function checkout({ nested = '1234', topLevel = '1232' } = {}) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-link-repo-'))
  fs.writeFileSync(path.join(repo, 'package.json'), '{}')
  writePackage(path.join(repo, 'node_modules', 'playwright'), 'playwright')
  writePackage(path.join(repo, 'node_modules', 'playwright', 'node_modules', 'playwright-core'), 'playwright-core', nested)
  if (topLevel) writePackage(path.join(repo, 'node_modules', 'playwright-core'), 'playwright-core', topLevel)
  return repo
}

// The image's browsers directory, with the shell binary where Playwright looks.
function browsers(revisions = ['1243']) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-link-browsers-'))
  for (const revision of revisions) {
    const bin = path.join(root, `chromium_headless_shell-${revision}`, 'chrome-headless-shell-linux64')
    fs.mkdirSync(bin, { recursive: true })
    fs.writeFileSync(path.join(bin, 'chrome-headless-shell'), `shell ${revision}`)
  }
  return root
}

const shellBinary = (root, revision) =>
  path.join(root, `chromium_headless_shell-${revision}`, 'chrome-headless-shell-linux64', 'chrome-headless-shell')

async function link(repo, root, env = {}) {
  return run(process.execPath, [script, repo], {
    env: { PATH: process.env.PATH, HOME: os.tmpdir(), PLAYWRIGHT_BROWSERS_PATH: root, CLAUDE_CODE_REMOTE: 'true', ...env },
  })
}

test('links each expected revision to the newest installed shell, silently on stdout', async () => {
  const repo = checkout()
  const root = browsers(['1200', '1243'])
  // Counterfactual: before the link, the path Playwright launches is absent.
  assert.equal(fs.existsSync(shellBinary(root, '1234')), false)

  const { stdout, stderr } = await link(repo, root)
  assert.equal(stdout, '')
  for (const revision of ['1234', '1232']) {
    const expected = path.join(root, `chromium_headless_shell-${revision}`)
    assert.equal(fs.readlinkSync(expected), 'chromium_headless_shell-1243')
    assert.equal(fs.readFileSync(shellBinary(root, revision), 'utf8'), 'shell 1243')
    assert.match(stderr, new RegExp(`linked ${expected} -> chromium_headless_shell-1243`))
  }
  assert.deepEqual(fs.readdirSync(root).filter(entry => entry.includes('.link-')), [])

  // Idempotent: a second run changes nothing and says nothing.
  const again = await link(repo, root)
  assert.equal(again.stdout + again.stderr, '')
  assert.equal(fs.readlinkSync(path.join(root, 'chromium_headless_shell-1234')), 'chromium_headless_shell-1243')
})

test('reads the revision from browsers.json rather than assuming one', async () => {
  const repo = checkout({ nested: '1301', topLevel: null })
  const root = browsers()
  await link(repo, root)
  assert.equal(fs.readlinkSync(path.join(root, 'chromium_headless_shell-1301')), 'chromium_headless_shell-1243')
  assert.equal(fs.existsSync(path.join(root, 'chromium_headless_shell-1234')), false)
})

test('leaves an expected directory that already exists alone', async () => {
  const repo = checkout({ nested: '1243', topLevel: null })
  const root = browsers()
  const { stdout, stderr } = await link(repo, root)
  assert.equal(stdout + stderr, '')
  assert.equal(fs.lstatSync(path.join(root, 'chromium_headless_shell-1243')).isDirectory(), true)
  assert.deepEqual(fs.readdirSync(root), ['chromium_headless_shell-1243'])
})

test('replaces a dangling link at the expected name', async () => {
  const repo = checkout({ topLevel: null })
  const root = browsers()
  fs.symlinkSync('chromium_headless_shell-0001', path.join(root, 'chromium_headless_shell-1234'))
  await link(repo, root)
  assert.equal(fs.readlinkSync(path.join(root, 'chromium_headless_shell-1234')), 'chromium_headless_shell-1243')
})

test('does nothing outside CLAUDE_CODE_REMOTE=true', async () => {
  const repo = checkout()
  const root = browsers()
  for (const remote of ['', 'false', '1']) {
    const { stdout, stderr } = await link(repo, root, { CLAUDE_CODE_REMOTE: remote })
    assert.equal(stdout + stderr, '')
    assert.deepEqual(fs.readdirSync(root), ['chromium_headless_shell-1243'])
  }
})

test('does nothing when no headless shell is installed', async () => {
  const repo = checkout()
  const root = browsers([])
  const { stdout, stderr } = await link(repo, root)
  assert.equal(stdout + stderr, '')
  assert.deepEqual(fs.readdirSync(root), [])
})

test('uses ~/.cache/ms-playwright when PLAYWRIGHT_BROWSERS_PATH is unset', async () => {
  const repo = checkout({ topLevel: null })
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-link-home-'))
  const cache = path.join(home, '.cache', 'ms-playwright')
  fs.mkdirSync(cache, { recursive: true })
  fs.mkdirSync(path.join(cache, 'chromium_headless_shell-1243'))
  await run(process.execPath, [script, repo], { env: { PATH: process.env.PATH, HOME: home, CLAUDE_CODE_REMOTE: 'true' } })
  assert.equal(fs.readlinkSync(path.join(cache, 'chromium_headless_shell-1234')), 'chromium_headless_shell-1243')
})
