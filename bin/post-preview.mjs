#!/usr/bin/env node
// Post the reviewed publication tree. No renderer or client build runs here.
import { cp, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { previewManifest, patchPublishedShellForDestination } from '../server/lib/publish-copy.mjs'
import { readDocumentManifest } from '../server/lib/document-manifest.mjs'
import {
  configuredPublicationTarget, remoteIsConfiguredTarget, checkoutRemoteUrl,
  classSiteRefusal, writePublishedTree, commitAndPushClassSite,
  publicationWorkflowInputs, wholePublicationPlan,
  publicationFileInventory,
} from '../cli/lib/publish-class-site.mjs'

const run = promisify(execFile)
const usage = 'usage: node bin/post-preview.mjs --from <preview-directory> --checkout <site-checkout> --course-dir <course-source> --config-dir <destination-config> [--write | --push] [--expected-root <reviewed-sha256>] [--allow-class-site]'
const argv = process.argv.slice(2)
if (argv.includes('--help')) { console.log(usage); process.exit(0) }
const options = {}
for (let i = 0; i < argv.length; i++) {
  const key = argv[i]
  if (['--write', '--push', '--allow-class-site'].includes(key)) options[key] = true
  else if (['--from', '--checkout', '--course-dir', '--config-dir', '--expected-root'].includes(key) && argv[i + 1] && !argv[i + 1].startsWith('--')) options[key] = argv[++i]
  else throw new Error(usage)
}
for (const key of ['--from', '--checkout', '--course-dir', '--config-dir']) if (!options[key]) throw new Error(usage)
if ((options['--write'] || options['--push']) && !/^[a-f0-9]{64}$/.test(options['--expected-root'] || '')) throw new Error('Writing requires --expected-root naming the reviewed preview; nothing written')
const source = resolve(options['--from'])
const checkout = resolve(options['--checkout'])
if (source === checkout || source.startsWith(`${checkout}/`) || checkout.startsWith(`${source}/`)) throw new Error('Preview and destination checkout must be separate; nothing written')
const git = async (...args) => (await run('git', ['-C', checkout, ...args], { encoding: 'utf8' })).stdout.trim()

async function main() {
  if (await git('branch', '--show-current') !== 'main') throw new Error('The destination checkout must be on main; nothing written')
  const target = configuredPublicationTarget(JSON.parse(await readFile(join(resolve(options['--course-dir']), 'course-release.json'), 'utf8')))
  const remote = await checkoutRemoteUrl(checkout)
  if (!target || !remoteIsConfiguredTarget(remote, target.repository)) throw new Error('The checkout remote is not the course publication repository; nothing written')
  const repositoryInputs = await publicationWorkflowInputs({ checkout, workflow: target.workflow })
  const refusal = classSiteRefusal(remote)
  if (refusal && !options['--allow-class-site']) throw new Error(refusal)
  const before = await previewManifest(source)
  if (!before.files.length || before.files.some(file => !file.path)) throw new Error('Preview has no publishable tree; nothing written')
  if (options['--expected-root'] && before.rootSha256 !== options['--expected-root']) throw new Error(`Preview root ${before.rootSha256} differs from reviewed ${options['--expected-root']}; nothing written`)
  const work = await mkdtemp(join(tmpdir(), 'tlda-post-preview-'))
  const staging = join(work, 'site')
  try {
    await cp(source, staging, { recursive: true, dereference: true })
    const copied = await previewManifest(staging)
    const after = await previewManifest(source)
    if (before.rootSha256 !== after.rootSha256 || before.rootSha256 !== copied.rootSha256) throw new Error('The preview changed during the copy or copied bytes differ; nothing written')
    const config = await patchPublishedShellForDestination({ staging, configDir: resolve(options['--config-dir']) })
    if (config.pages !== 'files') throw new Error('The destination must read the published files; nothing written')
    if (target.url && new URL(target.url).pathname !== config.basePath) throw new Error('The destination basePath differs from the course publication URL; nothing written')
    const manifest = readDocumentManifest(staging)
    if (!manifest) throw new Error('The reviewed preview has no physical document manifest for file hosting; nothing written')
    for (const page of manifest.pages) {
      if (!(await stat(join(staging, page.file))).isFile()) throw new Error(`Published page is not a file: ${page.file}; nothing written`)
    }
    const staged = await previewManifest(staging)
    const original = new Map(before.files.map(file => [file.path, file.sha256]))
    for (const file of staged.files) {
      if (file.path !== 'app.html' && original.get(file.path) !== file.sha256) throw new Error(`Publication changed reviewed bytes: ${file.path}; nothing written`)
    }
    // Ready selection already formed the reviewed preview; post adds no
    // content gate that would make the deployed tree differ from preview.
    console.log(`Checked preview ${before.rootSha256}; ${before.files.length} files; destination ${target.repository}`)
    let plan = await wholePublicationPlan({ staging, checkout, repositoryInputs, resumeReviewed: true })
    const checkDestination = async () => {
      plan = await wholePublicationPlan({ staging, checkout, repositoryInputs, resumeReviewed: true })
      const changed = (await git('diff', '--no-renames', '--name-only', '-z', 'HEAD')).split('\0').filter(Boolean)
      const untracked = (await git('ls-files', '--others', '--exclude-standard', '-z')).split('\0').filter(Boolean)
      const publicChanges = [...changed, ...untracked].filter(path => plan.paths.includes(path))
      if (publicChanges.length && !plan.matchesReviewed) throw new Error(`Destination publication changes differ from the exact reviewed tree: ${publicChanges.join(', ')}; nothing written or committed`)
    }
    await checkDestination()
    for (const path of plan.removed) console.log(`Withdraw public file: ${path}`)
    if (!options['--write'] && !options['--push']) return
    await checkDestination()
    const written = await writePublishedTree({ staging, checkout, subdirectory: '.', wholeTreeInputs: repositoryInputs, resumeReviewed: true })
    if (!options['--push']) { console.log('Publication written for review; not committed or pushed'); return }
    const publicationTree = await publicationFileInventory(staging, plan.incoming, { gitObjects: true })
    const result = await commitAndPushClassSite({ checkout, subdirectory: '.', project: 'course-preview', revision: before.rootSha256, push: true, exactPaths: written.paths, publicationRoot: before.rootSha256, publicationInputs: repositoryInputs, publicationTree })
    console.log(result.pushed ? `Pushed publication commit ${result.commit}; deployed page still requires verification` : 'Publication tree is unchanged; no push occurred')
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}
main().catch(error => { console.error(error.stderr?.trim() || error.message); process.exitCode = 1 })
