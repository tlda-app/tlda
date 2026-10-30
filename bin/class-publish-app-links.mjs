// Internal branch of class-publish, never a second public publication command.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertAppLinksState, assertStagedAppLinks,
  preparePublishedAppLinks, siteGit, stagePublishedAppLinks } from '../server/lib/published-app-links.mjs'

const [site, remote, ref, url, ...flags] = process.argv.slice(2)
try {
  if (!site || !remote || !ref?.startsWith('refs/heads/') || !url
    || flags.some(flag => !['--dry-run', '--stage-only'].includes(flag)) || flags.length > 1) {
    throw new Error('Invalid internal App-link publication scope; use class-publish')
  }
  const destination = resolve(site), stageOnly = flags.includes('--stage-only')
  const app = dirname(dirname(fileURLToPath(import.meta.url)))
  const implementation = ['bin/class-publish', 'bin/class-publish-app-links.mjs',
    'server/lib/published-app-links.mjs', 'server/lib/presentation-switch.mjs',
    'server/lib/app-link-access.mjs', 'shared/classroom-token-read.mjs']
    .map(file => [file, readFileSync(join(app, file))])
  const verifyImplementation = () => {
    for (const [file, bytes] of implementation) {
      if (!readFileSync(join(app, file)).equals(bytes)) throw new Error(`App-link implementation changed during preparation: ${file}`)
    }
  }
  let root = destination, plan = preparePublishedAppLinks(root, remote)
  const destinationState = plan.before
  if (plan.before.url !== url || plan.before.mergeRef !== ref) throw new Error('Selected destination configuration changed')
  const verifyDestination = () => {
    verifyImplementation()
    if (root !== destination) assertAppLinksState(destination, remote, destinationState)
    const advertised = siteGit(root, 'ls-remote', '--exit-code', url, ref).split('\n')
    if (advertised.length !== 1 || advertised[0].split('\t')[1] !== ref) throw new Error('Selected destination cannot be verified')
    const head = advertised[0].split('\t')[0]
    if (head !== destinationState.head) throw new Error('Selected destination moved or differs from the prepared HEAD')
    if (siteGit(root, 'remote', 'get-url', '--push', '--all', remote) !== url) throw new Error('Selected push URL changed')
  }
  verifyDestination()
  console.log(`App-link scope: ${plan.pages} existing declared pages; ${plan.updates.size} control/shell files differ`)
  console.log(`Prepared site HEAD: ${plan.before.head}`)
  for (const file of plan.updates.keys()) console.log(`M ${file}`)
  if (flags.includes('--dry-run')) {
    assertAppLinksState(root, remote, plan.before)
    console.log('dry run: exact App-control/shell diff only; no inventory reconciliation, rendering or writes')
  } else if (!plan.updates.size) {
    console.log('no App-link changes to post; no commit or push')
  } else {
    if (stageOnly) {
      // Derive the review tree from the selected destination, never a supplied
      // path or an old candidate. Keep the selected checkout untouched.
      const parent = join(dirname(destination), 'worktrees')
      mkdirSync(parent, { recursive: true })
      root = mkdtempSync(join(parent, `${basename(destination)}-app-links-`))
      const branch = `stage/${basename(root)}`
      siteGit(destination, 'worktree', 'add', '--quiet', '-b', branch, root, destinationState.head)
      siteGit(root, 'config', `branch.${branch}.remote`, remote)
      siteGit(root, 'config', `branch.${branch}.merge`, ref)
      plan = preparePublishedAppLinks(root, remote)
      assertAppLinksState(destination, remote, destinationState)
      console.log(`App-link review checkout: ${root}`)
      console.log(`App-link review branch: ${branch}`)
    }
    stagePublishedAppLinks(root, remote, plan)
    execFileSync('python3', ['check-published-tree.py', '--site-dir', 'static'], { cwd: root, stdio: 'inherit' })
    siteGit(root, 'diff', '--cached', '--check')
    assertStagedAppLinks(root, remote, plan)
    verifyDestination()
    if (stageOnly) console.log('App-link diff staged locally; nothing committed or pushed')
    else {
      siteGit(root, 'commit', '-m', 'Refresh published App-link controls')
      execFileSync('git', ['-C', root, '-c', 'http.postBuffer=524288000', 'push', remote, `HEAD:${ref}`], { stdio: 'inherit' })
      console.log(`App-link controls posted via ${remote} to ${ref}`)
    }
  }
} catch (error) {
  console.error(`STOP: App-link publication failed: ${error.message}. No further publication action taken.`)
  process.exitCode = 1
}
