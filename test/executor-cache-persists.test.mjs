// An executor deployment whose workspace cache sits on ephemeral disk loses it
// on every deploy, and every post-deploy build runs cold: one-file book edits
// rendered the whole book (2026-09-28). Any fly config that enables the build
// executor must point TLDA_BUILD_EXECUTOR_ROOT under one of its [mounts]
// destinations — a volume survives deploys, the machine rootfs does not.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')

test('every executor-enabled fly deployment keeps its workspace cache on a volume', () => {
  const tomls = readdirSync(REPO).filter(file => /^fly\..*\.toml$/.test(file))
  assert.ok(tomls.length > 0, 'expected fly deployment configs at the repo root')
  const enabled = []
  for (const file of tomls) {
    const text = readFileSync(join(REPO, file), 'utf8')
    if (!/^\s*TLDA_BUILD_EXECUTOR_ENABLE\s*=\s*"1"/m.test(text)) continue
    enabled.push(file)
    const root = text.match(/^\s*TLDA_BUILD_EXECUTOR_ROOT\s*=\s*"([^"]+)"/m)?.[1]
    assert.ok(
      root,
      `${file} enables the executor but sets no TLDA_BUILD_EXECUTOR_ROOT, so its cache sits on ephemeral ~/.cache and every deploy wipes it`,
    )
    const mounts = [...text.matchAll(/^\s*destination\s*=\s*"([^"]+)"/mg)].map(match => match[1])
    const underVolume = mounts.some(destination => root === destination || root.startsWith(`${destination}/`))
    assert.ok(
      underVolume,
      `${file} points TLDA_BUILD_EXECUTOR_ROOT at ${root}, which is under no [mounts] destination (${mounts.join(', ') || 'none'}) — ephemeral, wiped on deploy`,
    )
  }
  assert.ok(enabled.length > 0, 'expected at least one executor-enabled deployment (pic-dev)')
})
