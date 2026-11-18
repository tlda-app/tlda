import fs from 'node:fs/promises'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const exec = promisify(execFile)

// Registration must not initialize, stage, commit, or check out the repository.
export async function validateProjectLinkRestore({ project, sourceDir, documentRoots }) {
  if (!Array.isArray(documentRoots) || !documentRoots.length) {
    throw new Error(`${project}: restore requires explicit document roots`)
  }
  const directory = await fs.realpath(sourceDir)
  const { stdout: top } = await exec('git', ['rev-parse', '--show-toplevel'], { cwd: directory })
  if (await fs.realpath(top.trim()) !== directory) throw new Error(`${project}: restore requires the Git checkout root`)
  for (const root of documentRoots) {
    if (typeof root !== 'string' || !root || path.isAbsolute(root) || root.split(/[/\\]/).includes('..')) {
      throw new Error(`${project}: invalid restore document root ${JSON.stringify(root)}`)
    }
    const file = await fs.realpath(path.join(directory, root))
    const relative = path.relative(directory, file)
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) || !(await fs.stat(file)).isFile()) {
      throw new Error(`${project}: restore document root ${root} is not a file inside the checkout`)
    }
  }
  const { stdout: branch } = await exec('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd: directory })
  return { branch: branch.trim() }
}
