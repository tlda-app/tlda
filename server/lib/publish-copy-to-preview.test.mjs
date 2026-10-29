import test from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { rename } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { copyBuildOutputToPreview, renderPublishedShell, swapPreviewCopyIntoPlace } from './publish-copy.mjs'
import { runInNewContext } from 'node:vm'

const TLDA = new URL('../..', import.meta.url).pathname
const CONFIG = join(TLDA, 'config/deployments/preview-store')
const CLASS_SITE_CONFIG = join(TLDA, 'config/deployments/class-site')

test('one portable shell selects only its exact declared URL bases without changing bytes', () => {
  const source = readFileSync(join(TLDA, 'dist', 'index.html'), 'utf8')
  const config = { name: 'preview', pages: 'files', database: { http: 'https://preview-api.example.test' }, store: {}, licenseKey: '', publicationUrl: 'https://preview.example.test/', basePath: '/' }
  const live = { ...config, name: 'publication', publicationUrl: 'https://pages.example.test/course/', basePath: '/course/', database: { http: 'https://api.example.test' } }
  const shell = renderPublishedShell(source, config, { destinations: [config, live] })
  assert.match(shell, /(?:src|href)="\.\/assets\//)
  const script = shell.match(/<script data-tlda-publication>([\s\S]*?)<\/script>/)[1]
  for (const [href, expected] of [['https://preview.example.test/app.html', config], ['https://pages.example.test/course/app.html', live]]) {
    const window = {}
    runInNewContext(script, { window, location: new URL(href), URL })
    assert.equal(window.__TLDA_CONFIG__.name, expected.name)
    assert.equal(window.__TLDA_CONFIG__.publicationUrl, expected.publicationUrl)
  }
  for (const href of ['https://pages.example.test/course-other/app.html', 'https://pages.example.test.attacker.test/course/app.html']) {
    assert.throws(() => runInNewContext(script, { window: {}, location: new URL(href), URL }), /not a declared publication/)
  }
  assert.throws(() => renderPublishedShell(source, config, { destinations: [config, config] }), /overlap/)
})

function configWithBasePath(sourceDir, basePath) {
  const root = mkdtempSync(join(tmpdir(), 'preview-config-'))
  const configDir = join(root, 'deployment')
  cpSync(sourceDir, configDir, { recursive: true })
  const daemonPath = join(configDir, 'daemon.yaml')
  const daemon = readFileSync(daemonPath, 'utf8')
  const pages = '      pages: files\n'
  assert.equal(daemon.split(pages).length - 1, 1, 'the deployment config has one files-page declaration')
  writeFileSync(daemonPath, daemon.replace(pages, `${pages}      basePath: ${basePath}\n`))
  return configDir
}

function anOutputDir() {
  const dir = mkdtempSync(join(tmpdir(), 'preview-output-'))
  mkdirSync(join(dir, 'book'), { recursive: true })
  mkdirSync(join(dir, 'app', 'book'), { recursive: true })
  mkdirSync(join(dir, 'static', 'book'), { recursive: true })
  writeFileSync(join(dir, 'book', 'index.html'), '<html><head></head><body>a page</body></html>')
  writeFileSync(join(dir, 'app', 'book', 'index.html'), '<html><head></head><body>canvas page</body></html>')
  writeFileSync(join(dir, 'static', 'book', 'index.html'), '<html><head></head><body>static page</body></html>')
  writeFileSync(join(dir, 'page-info.json'), JSON.stringify([{ file: 'app/book/index.html', width: 800, height: 1000, title: 'A page' }]))
  writeFileSync(join(dir, 'document-manifest.json'), JSON.stringify({ version: 1, kind: 'tlda-document', pages: [{ file: 'app/book/index.html', width: 800, height: 1000 }] }))
  return dir
}

test('the copy carries the build, the app, and this destination’s config', async () => {
  const outputDir = anOutputDir()
  const staticDir = join(mkdtempSync(join(tmpdir(), 'preview-served-')), 'site')
  const result = await copyBuildOutputToPreview({
    outputDir, staticDir, distDir: join(TLDA, 'dist'), configDir: configWithBasePath(CONFIG, '/static/'),
    document: { name: 'a-book', record: { name: 'a-book', pages: 1, format: 'qmd' } },
  })

  // The build's own files, at the root, where the loader asks for them.
  assert.ok(existsSync(join(staticDir, 'book', 'index.html')))
  assert.ok(existsSync(join(staticDir, 'page-info.json')))
  assert.ok(existsSync(join(staticDir, 'document-manifest.json')))
  // The application, and one shell that names this destination.
  assert.ok(existsSync(join(staticDir, 'app.html')))
  const appShell = readFileSync(join(staticDir, 'app.html'), 'utf8')
  assert.match(appShell, /window\.__TLDA_CONFIG__=/)
  assert.match(appShell.match(/src="([^\"]*assets\/[^\"]+\.js)"/)?.[1] || '', /^\/static\/assets\//)
  assert.match(appShell, /href="\/static\/assets\/[^\"]+\.css"/)
  assert.doesNotMatch(appShell, /(?:src|href)="\/assets\//)
  assert.match(appShell, /"basePath":"\/static\/"/)
  const staticPage = readFileSync(join(staticDir, 'static', 'book', 'index.html'), 'utf8')
  assert.match(staticPage, /static page/)
  assert.match(result.store, /^wss:\/\//)
  const sourceMaps = readdirSync(join(TLDA, 'dist'), { recursive: true })
    .filter(file => /\.map(?:\.(?:gz|br))?$/.test(file))
  assert.ok(sourceMaps.some(file => /\.map\.(?:gz|br)$/.test(file)), 'the real client build supplies compressed source maps for this check')
  for (const file of sourceMaps) {
    assert.equal(existsSync(join(staticDir, file)), false, `debugging source map must stay out of publication: ${file}`)
  }
  // The manifest, because a file server has no API to ask for the document.
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(staticDir, 'manifest.json'), 'utf8')).documents), ['a-book'])
})

test('the class-site shell uses its own /app/ destination path', async () => {
  const outputDir = anOutputDir()
  const staticDir = join(mkdtempSync(join(tmpdir(), 'class-site-copy-')), 'site')
  await copyBuildOutputToPreview({
    outputDir, staticDir, distDir: join(TLDA, 'dist'), configDir: configWithBasePath(CLASS_SITE_CONFIG, '/app/'),
    document: { name: 'a-book', record: { name: 'a-book', pages: 1, format: 'qmd' } },
  })

  const appShell = readFileSync(join(staticDir, 'app.html'), 'utf8')
  assert.match(appShell.match(/src="([^\"]*assets\/[^\"]+\.js)"/)?.[1] || '', /^\/app\/assets\//)
  assert.match(appShell, /href="\/app\/assets\/[^\"]+\.css"/)
  assert.match(appShell, /"basePath":"\/app\/"/)
})

test('a second copy replaces the first rather than merging into it', async () => {
  const staticDir = join(mkdtempSync(join(tmpdir(), 'preview-served-')), 'site')
  const document = { name: 'a-book', record: { name: 'a-book', pages: 1, format: 'qmd' } }
  const first = anOutputDir()
  writeFileSync(join(first, 'withdrawn.html'), 'a page that goes away')
  await copyBuildOutputToPreview({ outputDir: first, staticDir, distDir: join(TLDA, 'dist'), configDir: CONFIG, document })
  assert.ok(existsSync(join(staticDir, 'withdrawn.html')))

  await copyBuildOutputToPreview({ outputDir: anOutputDir(), staticDir, distDir: join(TLDA, 'dist'), configDir: CONFIG, document })
  assert.equal(existsSync(join(staticDir, 'withdrawn.html')), false, 'a withdrawn page must not survive in the copy')
  assert.ok(existsSync(join(staticDir, 'book', 'index.html')))
})

test('no build output is refused, and the copy that is serving is left alone', async () => {
  const staticDir = join(mkdtempSync(join(tmpdir(), 'preview-served-')), 'site')
  const document = { name: 'a-book', record: { name: 'a-book', pages: 1, format: 'qmd' } }
  await copyBuildOutputToPreview({ outputDir: anOutputDir(), staticDir, distDir: join(TLDA, 'dist'), configDir: CONFIG, document })

  await assert.rejects(
    () => copyBuildOutputToPreview({ outputDir: join(tmpdir(), 'not-a-build-output-dir'), staticDir, distDir: join(TLDA, 'dist'), configDir: CONFIG, document }),
    /no build output/,
  )
  assert.ok(existsSync(join(staticDir, 'book', 'index.html')), 'the previous copy must keep serving')
})

test('a failed second rename restores the previous complete tree', async () => {
  const root = mkdtempSync(join(tmpdir(), 'preview-swap-'))
  const staticDir = join(root, 'site')
  const incoming = join(root, 'incoming')
  mkdirSync(staticDir, { recursive: true })
  mkdirSync(incoming, { recursive: true })
  writeFileSync(join(staticDir, 'intact.html'), 'the previous copy')
  writeFileSync(join(incoming, 'new.html'), 'the incoming copy')
  let renames = 0
  await assert.rejects(
    () => swapPreviewCopyIntoPlace({
      incoming,
      staticDir,
      renameImpl: async (from, to) => {
        renames += 1
        if (renames === 2) throw new Error('incoming rename failed')
        return rename(from, to)
      },
    }),
    /incoming rename failed/,
  )
  assert.equal(readFileSync(join(staticDir, 'intact.html'), 'utf8'), 'the previous copy')
  assert.equal(existsSync(join(staticDir, 'new.html')), false)
})
