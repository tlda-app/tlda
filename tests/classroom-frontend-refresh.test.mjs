import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { assemblePublishedSitePreview, patchStagedTreeForDestination } from '../server/lib/publish-copy.mjs'
import { prepare } from '../scripts/imac-role/role-client-refresh.mjs'

const site = process.env.CLASSROOM_FRONTEND_SITE
const distDir = fileURLToPath(new URL('../dist', import.meta.url))

// This is the normal assembler over the existing published course checkout,
// not hand-authored HTML or a substitute reader surface. Native UI proof is separate.
test('ordinary real-course refresh preserves the declared Classroom frontend and the writing default', {
  skip: !site ? 'Requires the existing published course checkout in CLASSROOM_FRONTEND_SITE' : false,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'classroom-frontend-refresh-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const documentEntries = Object.entries(JSON.parse(await readFile(join(site, 'manifest.json'), 'utf8')).documents)
  assert.equal(documentEntries.length, 1)
  const document = { name: documentEntries[0][0], record: documentEntries[0][1] }
  const config = async (name, frontend, host = name, backend = 'backend') => {
    const dir = join(root, name)
    await mkdir(dir)
    await writeFile(join(dir, 'server.yaml'), '')
    await writeFile(join(dir, 'daemon.yaml'), `environments:
  default: reader
  values:
    reader:
      database: https://${backend}.example
      store: https://${backend}.example
      licenseKey: ""
      pages: files
      basePath: /
      publicationUrl: https://${host}.example/
${frontend ? `      frontend: ${frontend}\n` : ''}`)
    return dir
  }
  const classroomConfig = await config('classroom', 'classroom')
  const writingConfig = await config('writing')
  const into = join(root, 'classroom-copy')
  const classroomEntry = (await readFile(join(distDir, 'classroom.html'), 'utf8')).match(/src="[^"]*\/([^/"?]+\.js)"/)[1]
  const writingEntry = (await readFile(join(distDir, 'index.html'), 'utf8')).match(/src="[^"]*\/([^/"?]+\.js)"/)[1]
  for (let pass = 0; pass < 2; pass++) {
    const result = await assemblePublishedSitePreview({ siteDir: site, into, distDir,
      configDir: classroomConfig, document, courseId: 'course-test' })
    const shell = await readFile(join(into, 'app.html'), 'utf8')
    assert.ok(shell.includes(classroomEntry)); assert.ok(!shell.includes(writingEntry))
    assert.match(shell, /"frontend":"classroom"/)
    assert.ok(result.pages > 0)
    t.diagnostic(JSON.stringify({ pass: pass + 1, frontend: 'classroom', pages: result.pages,
      files: result.inventory.files.length, rootSha256: result.inventory.rootSha256, entry: classroomEntry }))
  }
  const control = join(root, 'writing-copy')
  await assemblePublishedSitePreview({ siteDir: site, into: control, distDir,
    configDir: writingConfig, document, courseId: 'course-test' })
  assert.ok((await readFile(join(control, 'app.html'), 'utf8')).includes(writingEntry))
  const clientConfig = await config('client-transition', 'classroom', 'writing')
  const prepared = join(root, 'client-only-prepared')
  const refreshed = await prepare({ baseline: control, dist: distDir, configDir: clientConfig, into: prepared })
  assert.ok((await readFile(join(prepared, 'app.html'), 'utf8')).includes(classroomEntry))
  assert.ok(refreshed.added.every(file => file.startsWith('assets/')))
  const foreignConfig = await config('wrong-backend-destination', 'classroom', 'writing', 'other-backend')
  await assert.rejects(prepare({ baseline: control, dist: distDir, configDir: foreignConfig,
    into: join(root, 'refused-client-only') }), /private config differs/)
  const before = await readFile(join(into, 'app.html'))
  await assert.rejects(patchStagedTreeForDestination({ staging: into, distDir, configDir: classroomConfig,
    publicationConfigDir: writingConfig, document }), /same frontend/)
  await assert.rejects(patchStagedTreeForDestination({ staging: into, distDir, configDir: classroomConfig,
    document, frontend: 'tlda' }), /conflicts with the destination/)
  assert.deepEqual(await readFile(join(into, 'app.html')), before, 'Refused selection never replaces the prepared shell')
})
