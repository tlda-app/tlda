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
 * Polling preserves the served tree until that existing state contains a
 * successfully handled input baseline. Unknown inputs are reported pending;
 * they are never marked handled merely because this process started. A reviewed
 * explicit --once refresh or successful member publication may establish it.
 * Unchanged inputs skip assembly after a restart; a deployed app revision or a
 * changed destination configuration counts as changed input. Failed
 * refreshes stay pending and changes made while stopped remain observable.
 * TLDA_PREVIEW_PUBLICATION_DESTINATION selects the prepared file installer;
 * it reads current accepted members through the configured server and its
 * existing binding registry. TLDA_PREVIEW_SOURCE_BINDINGS, when supplied,
 * explicitly uses that existing machine binding file instead.
 *
 * Usage: node bin/preview-integration-watch.mjs [--once] [--interval <s>]
 */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { classroomDeliveryCache } from '../server/lib/classroom-delivery.mjs'
import { boundPreviewIntegrationOptions, integrationItems, previewSelectionRefusal, readIntegrationArtifact, readPreviewSelection, recordPreviewBlocked, runPreviewIntegration } from '../server/lib/preview-integration.mjs'
import { readAcceptedCourseSources } from '../server/lib/course-preview-sources.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const CHECKOUT = join(HERE, '..')
const MAX_FAILURE_BACKOFF_MS = 3600_000
const SKIP_RECURSIVE_STATIC_DIRS = new Set(['static', 'app', 'assets', 'site-assets', '.github'])

function treeStamp(root, rel = '') {
  const out = []
  let entries
  try { entries = readdirSync(join(root, rel), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)) } catch { return out }
  for (const entry of entries) {
    const childRel = rel ? `${rel}/${entry.name}` : entry.name
    const full = join(root, childRel)
    let st
    try { st = lstatSync(full) } catch { continue }
    out.push([childRel, st.mtimeMs, st.size, entry.isDirectory()])
    if (entry.isDirectory() && !entry.isSymbolicLink()) out.push(...treeStamp(root, childRel))
  }
  return out
}

function staticCarryStamp(staticDir) {
  if (!staticDir || !existsSync(staticDir)) return null
  const out = []
  let entries
  try { entries = readdirSync(staticDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)) } catch { return out }
  for (const entry of entries) {
    const full = join(staticDir, entry.name)
    let st
    try { st = lstatSync(full) } catch { continue }
    out.push([entry.name, st.mtimeMs, st.size, entry.isDirectory()])
    if (entry.isDirectory() && !entry.isSymbolicLink() && !SKIP_RECURSIVE_STATIC_DIRS.has(entry.name)) {
      out.push(...treeStamp(staticDir, entry.name))
    }
  }
  return out
}

export function watchPollFingerprint({ selection, projectsDir, storeRoot, staticDir, statePath, appIdentity }) {
  const { items } = integrationItems(selection.spec, projectsDir)
  const artifacts = items.map(item => {
    const r = readIntegrationArtifact(item.project, item.root, item.branch, storeRoot)
    return [item.project, item.root, r.via, r.entry?.buildId || null, r.entry?.provenance?.sourceRevision || null, r.miss?.buildId || null]
  })
  const deliveryDir = staticDir ? classroomDeliveryCache(staticDir) : null
  return createHash('sha256').update(JSON.stringify({
    spec: selection.spec,
    appIdentity,
    state: statePath && existsSync(statePath) ? readFileSync(statePath, 'utf8') : null,
    artifacts,
    deliveryCache: deliveryDir && existsSync(deliveryDir) ? treeStamp(deliveryDir) : null,
    staticCarry: staticCarryStamp(staticDir),
  })).digest('hex')
}

function usage() {
  return 'usage: node bin/preview-integration-watch.mjs [--once] [--interval <seconds>]'
}

function argAfter(argv, name) {
  const at = argv.indexOf(name)
  return at === -1 ? null : argv[at + 1]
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
  if (process.env.TLDA_PREVIEW_INTEGRATION === '1' && !currentSources.getSourceBindings && !currentSources.getSourceFiles) {
    currentSources.getPreviewSources = previewCourse => readAcceptedCourseSources({ previewCourse })
  }
  for (const [label, value] of [['PROJECTS_DIR', projectsDir], ['TLDA_PREVIEW_ARTIFACT_STORE', storeRoot],
      ['TLDA_STATIC_DIR', staticDir], ['TLDA_PREVIEW_DESTINATION', configDir],
      ...(!currentSources.publishPrepared ? [['TLDA_PREVIEW_HOST', host]] : [])]) {
    if (!value) throw new Error(`preview-integration-watch requires ${label}`)
  }
  // What assembles the tree: this checkout's revision and the destination
  // configuration files it reads (an absent one is recorded as absent).
  const appIdentity = {
    revision: execFileSync('git', ['-C', CHECKOUT, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    configuration: [configDir, process.env.TLDA_PREVIEW_PUBLICATION_DESTINATION].filter(Boolean)
      .flatMap(dir => ['daemon.yaml', 'server.yaml'].map(file => join(dir, file)))
      .map(path => [path, existsSync(path) ? createHash('sha256').update(readFileSync(path)).digest('hex') : null]),
  }
  const base = {
    courseDir, projectsDir, storeRoot, staticDir,
    distDir: join(CHECKOUT, 'dist'), configDir,
    receiverUrl: `${host}/api/preview-copy`, secret: process.env.TLDA_PREVIEW_COPY_SECRET || '',
    statePath: process.env.TLDA_PREVIEW_STATE || `${staticDir}.integration-state.json`,
    log: line => console.log(line),
  }

  let failedKey = null
  let consecutiveFailures = 0
  let nextRetryAt = 0

  for (;;) {
    let pollKey = null
    try {
      const selection = await readPreviewSelection({ courseDir, courseProject, ...currentSources })
      if (!once) {
        pollKey = watchPollFingerprint({ selection, projectsDir, storeRoot, staticDir, statePath: base.statePath, appIdentity })
        if (failedKey !== null) {
          if (pollKey !== failedKey) {
            failedKey = null
            consecutiveFailures = 0
            nextRetryAt = 0
          } else if (Date.now() < nextRetryAt) {
            await new Promise(resolveSleep => setTimeout(resolveSleep, intervalMs))
            continue
          }
        }
      }
      const result = await runPreviewIntegration({ ...base, ...selection,
        publishPrepared: currentSources.publishPrepared || null, selectionChangeOnly: !once, appIdentity })
      failedKey = null
      consecutiveFailures = 0
      nextRetryAt = 0
      console.log(`[preview-integration-watch] pass: ${result.delivered ? `delivered ${result.files} file(s)` : result.reason}`
        + (result.skipped?.length ? ` (${result.skipped.length} member(s) skipped)` : ''))
    } catch (error) {
      const refusal = previewSelectionRefusal(error)
      if (refusal) {
        recordPreviewBlocked(base.statePath, refusal)
        console.error(`[preview-integration-watch] blocked: linked ${refusal.kind} is absent: ${refusal.missing}; keeping the served tree`)
      } else if (once) {
        console.error(`[preview-integration-watch] pass failed: ${error?.message || error}`)
      } else {
        consecutiveFailures = pollKey !== null && pollKey === failedKey ? consecutiveFailures + 1 : 1
        failedKey = pollKey
        const backoffMs = Math.min(MAX_FAILURE_BACKOFF_MS, intervalMs * 2 ** (consecutiveFailures - 1))
        nextRetryAt = Date.now() + backoffMs
        console.error(`[preview-integration-watch] pass failed (keeps watching; retry in ${Math.round(backoffMs / 1000)}s unless inputs change): ${error?.message || error}`)
      }
      if (once) process.exitCode = 1
    }
    if (once) return
    await new Promise(resolveSleep => setTimeout(resolveSleep, intervalMs))
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => { console.error(error?.message || error); process.exit(1) })
}
