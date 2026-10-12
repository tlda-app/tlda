import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { applyHistoricalQuartoArchive } from './historical-quarto.mjs'

test('historical archive replaces a current directory alias and keeps its shared target', async () => {
  const base = mkdtempSync(join(tmpdir(), 'tlda-historical-quarto-'))
  try {
    const currentSource = join(base, 'current-source')
    const directCopy = join(base, 'direct-copy')
    const overlaidCopy = join(base, 'overlaid-copy')
    const historicalSource = join(base, 'historical-source')
    const archive = join(base, 'version.tar')

    mkdirSync(join(currentSource, 'assets'), { recursive: true })
    mkdirSync(join(currentSource, 'shared-assets'), { recursive: true })
    mkdirSync(historicalSource)
    writeFileSync(join(currentSource, 'assets', 'expanded-copy.txt'), 'alias copy')
    writeFileSync(join(currentSource, 'shared-assets', 'current-asset.txt'), 'today')
    writeFileSync(join(historicalSource, 'root.qmd'), 'historical root')
    symlinkSync('shared-assets', join(historicalSource, 'assets'), 'dir')

    execFileSync('tar', ['cf', archive, '-C', historicalSource, 'assets', 'root.qmd'])
    cpSync(currentSource, directCopy, { recursive: true, verbatimSymlinks: true })
    cpSync(currentSource, overlaidCopy, { recursive: true, verbatimSymlinks: true })
    assert.equal(lstatSync(join(overlaidCopy, 'assets')).isDirectory(), true)

    const directExtraction = spawnSync('tar', ['xf', archive, '-C', directCopy], { encoding: 'utf8' })
    assert.notEqual(directExtraction.status, 0, directExtraction.stderr)
    assert.match(directExtraction.stderr, /assets/i)
    await assert.doesNotReject(() => applyHistoricalQuartoArchive(archive, overlaidCopy))

    assert.equal(lstatSync(join(overlaidCopy, 'assets')).isSymbolicLink(), true)
    assert.equal(readlinkSync(join(overlaidCopy, 'assets')), 'shared-assets')
    assert.equal(readFileSync(join(overlaidCopy, 'assets', 'current-asset.txt'), 'utf8'), 'today')
    assert.equal(readFileSync(join(overlaidCopy, 'root.qmd'), 'utf8'), 'historical root')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
