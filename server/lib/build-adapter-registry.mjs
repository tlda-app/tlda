import { runBuild } from './build-runner.mjs'
import { buildMarkdownDocument } from './build-markdown.mjs'
import { buildQuartoProject } from './build-quarto-project.mjs'
import { buildPdfDocument } from './build-pdf.mjs'
import { buildHtmlDocument, buildSlidesDocument } from './format-builders.mjs'
import { documentAxes } from '../../shared/document-formats.mjs'
import { buildFormatOf } from '../../shared/document-roots.mjs'

const adapters = [
  { id: 'latex-slides', renderer: 'latex', documentFormat: 'slides', ownsCompletion: true, view: {
    kind: 'svg-pages', capabilities: { presentation: true, sourceMapping: true, searchableText: false },
  }, build: (context) => runBuild(context.name, { ...context, preambleFormat: false }), relevantFiles: true },
  { id: 'latex', renderer: 'latex', documentFormat: 'paged', ownsCompletion: true, view: {
    kind: 'svg-pages', capabilities: { presentation: false, sourceMapping: true, searchableText: false },
  }, build: (context) => runBuild(context.name, context), relevantFiles: true },
  { id: 'markdown', renderer: 'markdown', build: (context) => buildMarkdownDocument(context.name, context.log, { view: context.view }) },
  { id: 'quarto', renderer: 'quarto', build: (context) => buildQuartoProject(context.name, context.log, {
    projectDir: context.projectDir,
    outputDir: context.outputDir,
    // What differs from the last BUILT revision, so an ordinary project skips
    // roots a change cannot have touched (ordinaryRootsToCompile).
    changedFiles: context.scopeChangedFiles ?? null,
    // NULL IS NOT AN EMPTY LIST. `null` means this project does not select
    // among roots, so the adapter builds its declared root the ordinary way;
    // `[]` means a live-root project where nothing live changed, which compiles
    // nothing and relinks. Coalescing them made a single-root qmd project
    // compile nothing and report success.
    liveRootsToCompile: context.liveRootsToCompile,
    ordinaryRoots: context.ordinaryRoots ?? null,
    // The revision's complete live-root declaration, which the adapter LINKS
    // from retained artifacts -- never the compile subset.
    liveRoots: context.liveRoots ?? null,
    project: context.project ?? null,
    branch: context.branch ?? 'main',
    sourceRevision: context.sourceRevision ?? null,
    readBookRenderMetadata: context.readBookRenderMetadata ?? null,
  }) },
  { id: 'native-pdf', renderer: 'identity', sourceFormat: 'pdf', build: (context) => buildPdfDocument(context.name, context.log) },
  { id: 'identity-slides', renderer: 'identity', documentFormat: 'slides', build: (context) => buildSlidesDocument(context.name, context.log) },
  { id: 'identity-html', renderer: 'identity', documentFormat: 'html', build: (context) => buildHtmlDocument(context.name, context.log) },
]

export function registeredBuildAdapters() {
  return adapters.map(({ build: _build, ...descriptor }) => ({ ...descriptor }))
}

// The adapter for each root format that owns a build (buildFormatOf).
const ADAPTER_FOR_ROOT_FORMAT = {
  svg: 'latex', markdown: 'markdown', qmd: 'quarto', pdf: 'native-pdf', html: 'identity-html', slides: 'identity-slides',
}

export function buildAdapterFor(project) {
  const format = buildFormatOf(project)
  // Beamer is the one LaTeX root whose build differs, and it is still read off
  // the record's axes; a per-root \documentclass{beamer} check replaces this.
  const axes = documentAxes(project)
  const id = format === 'svg' && axes.renderer === 'latex' && axes.documentFormat === 'slides'
    ? 'latex-slides' : ADAPTER_FOR_ROOT_FORMAT[format]
  const adapter = adapters.find(candidate => candidate.id === id)
  if (!adapter) {
    const roots = JSON.stringify(project?.documentRoots ?? null)
    throw new Error(format
      ? `No build adapter registered for document root format ${format}`
      : `Project ${project?.name ?? '(unnamed)'} declares no document root to build (documentRoots ${roots}, mainFile ${JSON.stringify(project?.mainFile ?? null)})`)
  }
  return adapter
}

export function buildCapabilities(project) {
  const adapter = buildAdapterFor(project)
  return { eager: true, relevantFiles: adapter.relevantFiles === true }
}
