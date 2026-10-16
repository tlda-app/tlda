#!/usr/bin/env node
/**
 * Out-of-process preview-integration runner: polls member artifact selections
 * and refreshes the preview file tree when the integration moves. Same core
 * as the in-process post-publish hook (`refreshPreviewFromIntegration`): one
 * generator result feeds preparation and the configured installer. The
 * installer's lock plus skip-if-unchanged make the two triggers overlap-safe.
 *
 * Env (same contract as the hook): PROJECTS_DIR, TLDA_PREVIEW_ARTIFACT_STORE,
 * TLDA_PREVIEW_COURSE_PROJECT (default index), TLDA_STATIC_DIR,
 * TLDA_PREVIEW_DESTINATION (config dir), TLDA_PREVIEW_HOST (receiver base),
 * TLDA_PREVIEW_COPY_SECRET, TLDA_PREVIEW_STATE (default
 * <staticDir>.integration-state.json).
 * TLDA_PREVIEW_PUBLICATION_DESTINATION selects the prepared file installer;
 * it reads current accepted members through the configured server and its
 * existing binding registry. TLDA_PREVIEW_SOURCE_BINDINGS, when supplied,
 * explicitly uses that existing machine binding file instead.
 *
 * Usage: node bin/preview-integration-watch.mjs [--once] [--interval <s>]
 */
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bookItemProjectName } from '../shared/quarto-project-config.mjs'
import { readArtifact } from '../server/lib/build-artifacts.mjs'
import { boundPreviewIntegrationOptions, preparePreviewIntegration, readPreviewSelection, runPreviewIntegration } from '../server/lib/preview-integration.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const CHECKOUT = join(HERE, '..')

function usage() {
  return 'usage: node bin/preview-integration-watch.mjs [--once] [--interval <seconds>]'
}

function argAfter(argv, name) {
  const at = argv.indexOf(name)
  return at === -1 ? null : argv[at + 1]
}

function fingerprint({ spec, projectsDir, storeRoot, branch }) {
  const marks = []
  for (const source of [...(spec.documents || []), ...(spec.decks || [])]) {
    if (/\.solutions\.qmd$/i.test(source)) continue
    const project = bookItemProjectName(source)
    if (!existsSync(join(projectsDir, project))) continue
    const held = readArtifact(project, source, branch, { storeRoot })
    marks.push(`${project}@${held ? `${held.buildId}:${held.provenance.sourceRevision}` : 'none'}`)
  }
  return JSON.stringify({ spec, artifacts: marks.sort() })
}

async function main(argv) {
  if (argv.includes('--help')) { console.log(usage()); return }
  const once = argv.includes('--once')
  const intervalArg = argAfter(argv, '--interval')
  const intervalMs = intervalArg ? Number(intervalArg) * 1000 : 30000
  if (!Number.isFinite(intervalMs) || intervalMs < 5000) throw new Error(`${usage()} (interval >= 5s)`)

  const projectsDir = process.env.PROJECTS_DIR ? resolve(process.env.PROJECTS_DIR) : null
  const storeRoot = process.env.TLDA_PREVIEW_ARTIFACT_STORE ? resolve(process.env.TLDA_PREVIEW_ARTIFACT_STORE) : null
  const staticDir = process.env.TLDA_STATIC_DIR ? resolve(process.env.TLDA_STATIC_DIR) : null
  const configDir = process.env.TLDA_PREVIEW_DESTINATION ? resolve(process.env.TLDA_PREVIEW_DESTINATION) : null
  const host = process.env.TLDA_PREVIEW_HOST || null
  const courseProject = process.env.TLDA_PREVIEW_COURSE_PROJECT || 'index'
  const courseDir = projectsDir ? join(projectsDir, courseProject, 'source') : null
  const currentSources = boundPreviewIntegrationOptions()
  for (const [label, value] of [['PROJECTS_DIR', projectsDir], ['TLDA_PREVIEW_ARTIFACT_STORE', storeRoot],
      ['TLDA_STATIC_DIR', staticDir], ['TLDA_PREVIEW_DESTINATION', configDir],
      ...(!currentSources.publishPrepared ? [['TLDA_PREVIEW_HOST', host]] : [])]) {
    if (!value) throw new Error(`preview-integration-watch requires ${label}`)
  }
  const base = {
    courseDir, projectsDir, storeRoot, staticDir,
    distDir: join(CHECKOUT, 'dist'), configDir,
    receiverUrl: `${host}/api/preview-copy`, secret: process.env.TLDA_PREVIEW_COPY_SECRET || '',
    statePath: process.env.TLDA_PREVIEW_STATE || `${staticDir}.integration-state.json`,
    log: line => console.log(line),
  }

  let last = null
  for (;;) {
    try {
      const selection = await readPreviewSelection({ courseDir, courseProject, ...currentSources })
      const mark = fingerprint({ spec: selection.spec, projectsDir, storeRoot, branch: 'main' })
      if (last === null || mark !== last) {
        let result
        if (currentSources.publishPrepared) {
          const prepared = await preparePreviewIntegration({ ...base, ...selection })
          result = prepared.reason
            ? { delivered: false, reason: prepared.reason, members: 0, skipped: prepared.skipped }
            : await currentSources.publishPrepared({ ...base, ...selection, ...prepared })
          if (typeof result?.delivered !== 'boolean') throw new Error('The prepared-publication installer returned no delivery result')
        } else {
          result = await runPreviewIntegration({ ...base, ...selection })
        }
        last = mark
        console.log(`[preview-integration-watch] pass: ${result.delivered ? `delivered ${result.files} file(s)` : result.reason}`
          + (result.skipped?.length ? ` (${result.skipped.length} member(s) skipped)` : ''))
      }
    } catch (error) {
      console.error(`[preview-integration-watch] pass failed${once ? '' : ' (keeps watching)'}: ${error?.message || error}`)
      if (once) process.exitCode = 1
    }
    if (once) return
    await new Promise(resolveSleep => setTimeout(resolveSleep, intervalMs))
  }
}

main(process.argv.slice(2)).catch(error => { console.error(error?.message || error); process.exit(1) })
