'use strict'
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFile } = require('node:child_process')
const { promisify } = require('node:util')

const run = promisify(execFile)

/**
 * Everything in the assignment folder, which is what the student was handed.
 *
 * This used to assemble the archive from the document's own references — the
 * .qmd plus its markdown images. That is a guess at a dependency closure, and
 * it was wrong twice over for a real handout: it missed `shared-code.qmd`,
 * pulled in by a Quarto include shortcode, and the `<stem>.qmd.support/`
 * directory that the handout's front matter names for its filter and baseline.
 * The upload refused the result, so the first assignment of the semester could
 * not be handed in by anyone who followed the instructions.
 *
 * The handout arrives as a folder and is meant to travel as one. Sending what
 * they actually have needs no closure analysis and cannot fall behind a change
 * to how handouts are built.
 *
 * Skipped: our own previous output, and the OS junk the server discards anyway.
 */
function collectFolder(root) {
  const files = {}
  const walk = (dir, prefix) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const name = entry.name
      if (name === '.DS_Store' || name === '__MACOSX' || name === 'Thumbs.db') continue
      if (/-submission\.zip$/i.test(name)) continue
      const full = path.join(dir, name)
      const rel = prefix ? `${prefix}/${name}` : name
      if (entry.isDirectory()) walk(full, rel)
      else files[rel] = new Uint8Array(fs.readFileSync(full))
    }
  }
  walk(root, '')
  return files
}

// Render a private working copy: the student's source folder is not rewritten
// and an HTML file from an earlier preview can never stand in for this build.
async function renderSubmission({ file, files, quartoPath = 'quarto' }) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-submission-'))
  const qmd = path.basename(file)
  const pagePath = qmd.replace(/\.qmd$/i, '.html')
  try {
    for (const [name, bytes] of Object.entries(files)) {
      const target = path.join(directory, name)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, bytes)
    }
    fs.rmSync(path.join(directory, pagePath), { force: true })
    try {
      await run(quartoPath, ['render', qmd, '--to', 'html', '--output', pagePath, '--output-dir', '.'], {
        cwd: directory,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
      })
    } catch (error) {
      const detail = [error.stderr, error.stdout].filter(Boolean).join('\n').trim() || error.message
      throw new Error(`The local Quarto build failed. Nothing was handed in.\n${detail}`)
    }
    if (!fs.existsSync(path.join(directory, pagePath))) {
      throw new Error(`Quarto exited without producing ${pagePath}. Nothing was handed in; an earlier preview was not used.`)
    }
    return { pagePath, files: collectFolder(directory) }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
}

module.exports = { renderSubmission, collectFolder }
