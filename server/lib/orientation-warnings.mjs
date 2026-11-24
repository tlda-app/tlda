// The orientation of a paper's sections as document build warnings.
//
// Skip, 2026-11-24 12:06 AM: add the orientation check "to the grammar or
// linter"; "this is something I can look at". The build runs the shared rule
// (shared/section-orientation.mjs) over every .tex file of the version it just
// recorded, and each finding becomes a warning in the document's warning pill,
// opening its source line. They are not put on the build card: that card goes
// to the agent whose save made the build, and nothing from this check is sent
// to a paper agent.
import { execFile as execFileCb } from 'node:child_process'
import { promisify } from 'node:util'

import { lintSectionOrientation } from '../../shared/section-orientation.mjs'

const execFile = promisify(execFileCb)

export const ORIENTATION_CATEGORY = 'orientation'

/**
 * Warnings for the shadow repository's HEAD. A failure to read it is itself
 * one warning naming what failed, so the pill never shows a clean paper for a
 * check that did not run.
 */
export async function orientationWarnings(repoDir, { git = (args, opts) => execFile('git', args, opts) } = {}) {
  const opts = { cwd: repoDir, timeout: 10_000, maxBuffer: 50 * 1024 * 1024 }
  try {
    const { stdout } = await git(['ls-tree', '-r', '-z', '--name-only', 'HEAD'], opts)
    const files = stdout.split('\0').filter(rel => rel.endsWith('.tex'))
    const warnings = []
    for (const file of files) {
      const { stdout: text } = await git(['show', `HEAD:${file}`], opts)
      for (const finding of lintSectionOrientation(text, file)) {
        warnings.push({ category: ORIENTATION_CATEGORY, file, line: finding.line, message: `Orientation: ${finding.message}` })
      }
    }
    return warnings
  } catch (error) {
    return [{
      category: ORIENTATION_CATEGORY, file: 'build', line: null,
      message: `Orientation check did not run at ${new Date().toISOString()}: ${error.message}`,
    }]
  }
}
