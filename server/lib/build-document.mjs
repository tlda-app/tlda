import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { FORMATS_WITH_OWN_PAGE_INFO } from '../../shared/document-formats.mjs'
import { outputDir, sourceDir } from './project-store.mjs'
import { beamerRoots } from './beamer-roots.mjs'
import { completeBuildSuccess, finalizeBuildVersion } from './build-runner.mjs'
import { finalizeDocumentBuild } from './document-build-finalizer.mjs'
import { withBuildLog } from './format-builders.mjs'
import { buildAdapterFor } from './build-adapter-registry.mjs'
import { normalizeBuildTimings } from './build-timings.mjs'
import { buildOtherDocuments, stashOtherDocumentOutputs } from './other-documents.mjs'
import { compileTexDocument, dviPaperSize } from './build-runner.mjs'
import { writeRootManifests } from './root-manifests.mjs'
import { buildFormatOf, rootsOutsideBuild } from '../../shared/document-roots.mjs'

// One manifest per declared root, and their index, beside the project manifest
// (root-manifests.mjs).
function writeProjectRootManifests(name, project, result, { slidesRoots } = {}) {
  const out = outputDir(name)
  writeRootManifests(out, project, result.manifest, {
    otherTexTargets: result.otherTexTargets ?? [],
    slidesRoots,
    paperSize: texBase => dviPaperSize(join(out, `${texBase}.dvi`)),
  })
}

/**
 * The one success boundary for every renderer adapter.
 *
 * Every adapter -- LaTeX, markdown, Quarto, HTML, slides, native PDF --
 * returns a manifest and what its version needs; this owns the version, the
 * manifest publication, the project record, the reload and the completion,
 * exactly once per build. That consolidation is the point of the boundary:
 * each of those behaviours used to live in a private tail inside each
 * builder, where they had drifted apart.
 *
 * The LaTeX adapters write their own `build.log` (`ownsLog`), from the log
 * runBuild keeps; every other adapter's log is captured by `withBuildLog`.
 */
export async function buildDocument(project, context, services = {}) {
  const startedAt = Date.now()
  // Which TeX roots are Beamer decks, from their own source: the adapter for
  // the build, and each root's own label.
  const slidesRoots = beamerRoots(project, () => context.projectDir || sourceDir(context.name))
  const adapter = services.adapter || buildAdapterFor(project, { slides: slidesRoots.size > 0 })
  const versioner = services.versioner || finalizeBuildVersion
  const finalizer = services.finalizer || finalizeDocumentBuild
  const completer = services.completer || completeBuildSuccess
  const rootWriter = services.rootWriter || writeProjectRootManifests

  // The build log, for every adapter that does not write its own. `withBuildLog`
  // captures the builder's output and writes `build.log` into the build
  // INSTANCE in a `finally`, so a build that throws still leaves the reason --
  // the `logMissing` outage that made a failed markdown or .qmd build
  // undiagnosable. Binding the builders through the registry bypassed the
  // wrappers that used to do this, so it moved here rather than being lost.
  // `run` MUST take the wrapper's logger and hand it to the adapter as `log`.
  //
  // Written first as `() => adapter.build({ ...context, view })`, which threw
  // the logger away: `withBuildLog` passed `addLog` to a function that ignored
  // it, the adapter kept `context.log` (console.log), and the wrapper captured
  // nothing. A SUCCESSFUL build then wrote a one-byte `build.log` -- a newline.
  //
  // It looked fixed because the only control was a FAILING build, and the
  // failure path appends the error to `lines` inside `withBuildLog` itself, so
  // that log had content whether or not the builder's output was captured. The
  // control proved the catch, not the wire.
  // `project` travels into the adapter context. It is information every adapter
  // needs and none had: the others re-read it from the project store by name,
  // which works only inside a running server and hides a store dependency in a
  // builder. `buildDocument` already holds the record -- it is this function's
  // first argument -- so passing it removes the re-read rather than adding a
  // source of truth.
  // When TeX roots own the build they are the adapter's own targets; beside
  // roots of another format they are peer documents built in the same build
  // (other-documents.mjs), with this build's one completion.
  const stash = adapter.renderer === 'latex' ? null : stashOtherDocumentOutputs(context.name, project)
  const outside = rootsOutsideBuild(project)
  const run = async addLog => {
    for (const root of outside) {
      (addLog ?? context.log ?? console.log)(`[documents] ${root.path} (${root.format}) is not built: a build writes one manifest per project, and this project's belongs to its ${buildFormatOf(project)} roots`)
    }
    const built = await adapter.build({ ...context, project, log: addLog ?? context.log, view: adapter.view })
    if (!stash || !built?.manifest || built.disposition === 'superseded') return built
    return buildOtherDocuments(context.name, stash, built, {
      sourceRevision: context.sourceRevision, acceptSeq: context.acceptSeq,
      changedFiles: context.scopeChangedFiles ?? null, log: addLog ?? context.log ?? console.log,
      compile: services.compileTexDocument || compileTexDocument,
    })
  }
  const beforeAdapterAt = Date.now()
  const result = adapter.ownsLog ? await run() : await withBuildLog(context.name, run)
  const afterAdapterAt = Date.now()

  if (result?.disposition === 'superseded') return { adapter: adapter.id, disposition: 'superseded' }
  if (!result?.manifest) throw new Error(`Build adapter ${adapter.id} returned no manifest`)

  // The project's page listing, `page-info.json`: every page its documents'
  // build made, written once here from the manifest rather than by each
  // builder, so builds of two such formats could not overwrite each other's.
  // Written before the version, which reads it, and before publication, which
  // takes it as the sign that the build reached its end. A LaTeX build lists
  // its pages only in its manifests, as before.
  if (FORMATS_WITH_OWN_PAGE_INFO.has(buildFormatOf(project))) {
    writeFileSync(join(outputDir(context.name), 'page-info.json'), `${JSON.stringify(result.manifest.pages, null, 2)}\n`)
  }

  const mergedTimings = (context.timings || result?.timings)
    ? normalizeBuildTimings({
        ...(context.timings || {}),
        renderMs: result?.timings?.renderMs ?? context.timings?.renderMs ?? null,
        stageRetainMs: result?.timings?.stageRetainMs ?? context.timings?.stageRetainMs ?? null,
        linkMs: result?.timings?.linkMs ?? context.timings?.linkMs ?? null,
      })
    : null

  const beforeVersionerAt = Date.now()
  await versioner({
    name: context.name,
    sourceRevision: context.sourceRevision,
    acceptSeq: context.acceptSeq,
    ...(mergedTimings ? { timings: mergedTimings } : {}),
    ...(result.version || {}),
    ...(result.ok === false ? {
      emitSuccessCard: false,
      ...(result.rootFailures ? { buildErrSnapshot: result.rootFailures.map(({ root, error }) => ({ file: root, message: error })) } : {}),
    } : {}),
    // An early-published build committed its source mid-queue, so the end
    // snapshot would report unchanged and the sentinel rewrite would be a
    // same-hash no-op — leaving the viewer on the intermediate state while
    // the background drain lands behind it. The forced end commit marks the
    // drain completing so the viewer advances a second time.
    ...(result.earlyPublished === true ? { forceEmpty: true } : {}),
  })
  // An adapter-reported failure versions and finalizes (the staged stub or
  // standing page must serve) but records no success and emits no
  // completion: the caller fails the row after publishing. `ok`, the render
  // error, and the stub flag ride the return so the worker can fail
  // truthfully; adapters that predate them report success exactly as before.
  const afterVersionerAt = Date.now()
  const documentOk = result.ok !== false
  rootWriter(context.name, project, result, { slidesRoots })
  await finalizer(context.name, { ...result, ...(documentOk ? { recordLastBuildSuccess: true } : {}) }, context.reporter)
  const afterFinalizerAt = Date.now()
  // The three awaited steps of this function. The adapter reports its own phases;
  // these are the rest, and they were the unmeasured remainder inside it.
  console.log(
    `[build-document] ${context.name}: adapter ${afterAdapterAt - beforeAdapterAt}ms,`
    + ` adapter→versioner ${beforeVersionerAt - afterAdapterAt}ms,`
    + ` versioner ${afterVersionerAt - beforeVersionerAt}ms,`
    + ` finalizer ${afterFinalizerAt - afterVersionerAt}ms`,
  )
  if (documentOk) {
    completer(context.name, result.completion || {
      elapsed: ((Date.now() - startedAt) / 1000).toFixed(1),
      pages: result.manifest.pages.length,
    })
  }
  return {
    adapter: adapter.id,
    manifest: result.manifest,
    ok: documentOk,
    timings: mergedTimings,
    ...(documentOk ? {} : {
      error: result.error ?? null, stubServed: result.stubServed === true,
      ...(result.rootFailures ? { rootFailures: result.rootFailures, publishedRoots: result.publishedRoots } : {}),
    }),
  }
}
