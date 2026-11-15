#!/usr/bin/env node
/**
 * Links the Claude cloud image's Chromium headless shell under the revision
 * this checkout's Playwright expects.
 *
 * The cloud image installs its browsers under PLAYWRIGHT_BROWSERS_PATH
 * (/opt/pw-browsers, not ~/.cache/ms-playwright) at one revision, and the
 * repository's Playwright looks for another, so every headless launch failed
 * with `browserType.launch: Executable doesn't exist at
 * .../chromium_headless_shell-<expected>/...`. When the expected directory is
 * absent and the image carries some other `chromium_headless_shell-<n>`, this
 * links the expected name to the newest one present.
 *
 * The expected revision is read from the `playwright-core` that `playwright`
 * itself loads, and from the top-level `playwright-core` when that is a
 * different copy: the two need not agree (1234 and 1232 on 2026-11-15).
 *
 * Idempotent, and silent unless it links something or fails; it does nothing
 * outside CLAUDE_CODE_REMOTE=true. Run from setup.sh and tailnet-hook.sh.
 *
 *   node scripts/claude-cloud-worker/headless-shell-link.mjs [repo]
 */

import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { playwrightBrowsersRoot } from '../../agent-launch/playwright-mcp-browser.mjs'

const SHELL_DIR = /^chromium_headless_shell-(\d+)$/

function headlessShellRevision(browsersJson) {
  const entry = JSON.parse(fs.readFileSync(browsersJson, 'utf8')).browsers
    ?.find(browser => browser.name === 'chromium-headless-shell')
  return entry?.revision ? String(entry.revision) : null
}

// Each distinct playwright-core copy the checkout can load, with its revision.
export function expectedRevisions(repo) {
  const fromRepo = createRequire(path.join(repo, 'package.json'))
  const cores = []
  try {
    const playwright = fromRepo.resolve('playwright/package.json')
    cores.push(createRequire(playwright).resolve('playwright-core/package.json'))
  } catch {}
  try {
    cores.push(fromRepo.resolve('playwright-core/package.json'))
  } catch {}
  const revisions = new Map()
  for (const core of new Set(cores)) {
    const browsersJson = path.join(path.dirname(core), 'browsers.json')
    const revision = headlessShellRevision(browsersJson)
    if (revision && !revisions.has(revision)) revisions.set(revision, browsersJson)
  }
  return revisions
}

export function linkHeadlessShell({ repo, env = process.env, homedir = os.homedir() }) {
  if (env.CLAUDE_CODE_REMOTE !== 'true') return []
  const root = playwrightBrowsersRoot({ env, platform: 'linux', homedir })
  let entries
  try {
    entries = fs.readdirSync(root)
  } catch {
    return []
  }
  const installed = entries
    .map(entry => ({ entry, match: SHELL_DIR.exec(entry) }))
    .filter(({ entry, match }) => match && fs.existsSync(path.join(root, entry)))
    .sort((a, b) => Number(b.match[1]) - Number(a.match[1]))
  if (!installed.length) return []
  const linked = []
  for (const [revision, browsersJson] of expectedRevisions(repo)) {
    const expected = path.join(root, `chromium_headless_shell-${revision}`)
    // existsSync follows links, so a dangling link left here is replaced.
    if (fs.existsSync(expected)) continue
    const target = installed[0].entry
    const temp = `${expected}.link-${process.pid}`
    fs.rmSync(temp, { force: true })
    fs.symlinkSync(target, temp)
    fs.renameSync(temp, expected)
    linked.push({ expected, target, browsersJson })
  }
  return linked
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  const repo = path.resolve(process.argv[2] || fileURLToPath(new URL('../..', import.meta.url)))
  try {
    for (const { expected, target, browsersJson } of linkHeadlessShell({ repo })) {
      process.stderr.write(`headless-shell-link: linked ${expected} -> ${target} (revision from ${browsersJson})\n`)
    }
  } catch (error) {
    process.stderr.write(`headless-shell-link: failed in ${playwrightBrowsersRoot({ platform: 'linux' })} for ${repo}: ${error.message}\n`)
    process.exit(1)
  }
}
