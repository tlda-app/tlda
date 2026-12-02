/**
 * Post one course item to the class site from the app: the daemon that holds
 * the item's checkout runs `class-publish live --refresh <project>`, exactly
 * that, with the instructor's click as the approval.
 *
 * The remote is `live`, fixed here; the request names only the project, and
 * only a simple project name this daemon has a checkout for is accepted. The
 * child runs outside the fleet writer context (no FLEET_* or TMUX), so
 * class-publish posts directly instead of staging an agent review: the
 * instructor already decided by clicking. One post per project at a time.
 *
 * A post takes minutes (render, push, then waiting for GitHub Pages), longer
 * than a daemon RPC lives, so `start` returns a job id at once and `status`
 * reads it. The outcome is class-publish's own last word: `LIVE: …`,
 * `NOT LIVE: …` or `PUSHED, NOT CHECKED: …`; a run that pushed nothing is
 * `unchanged`; anything else that failed is `failed` with its last error line.
 */
import { spawn as spawnChild } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import path from 'node:path'

const REMOTE = 'live'
const KEEP_MS = 60 * 60 * 1000
const OUTPUT_LIMIT = 200_000
const WRITER_CONTEXT = ['FLEET_ID', 'FLEET_NAME', 'FLEET_HARNESS', 'FLEET_TMUX_SESSION', 'TMUX', 'TLDA_COURSE_REVIEW_READBACK']

/** The outcome class-publish printed, read from its whole output. */
export function postOutcome(output, code) {
  const lines = output.split('\n').map(line => line.trim()).filter(Boolean)
  const last = prefix => [...lines].reverse().find(line => line.startsWith(prefix))
  const live = last('LIVE: ')
  const notLive = last('NOT LIVE: ')
  const unchecked = last('PUSHED, NOT CHECKED: ')
  const urls = line => (line?.match(/https?:\/\/\S+/g) || []).map(url => url.replace(/[,;]$/, ''))
  const runUrl = line => urls(line).find(url => /\/actions(\/|$)/.test(url)) || null
  const rows = lines.filter(line => line.startsWith('CHANGED ROW: ')).map(line => line.slice('CHANGED ROW: '.length))
  if (code === 0 && live) return { state: 'live', line: live, pages: urls(live).filter(url => url !== runUrl(live)), runUrl: runUrl(live), rows }
  if (notLive) return { state: 'not-live', line: notLive, runUrl: runUrl(notLive) }
  if (code === 0 && unchecked) return { state: 'pushed-unchecked', line: unchecked }
  if (code === 0) return { state: 'unchanged', line: last('The served build is already posted') || 'Nothing new to post; the site already has this build.' }
  const error = [...lines].reverse().find(line => /^(class-publish:|STOP:|Error)/.test(line)) || lines.at(-1) || `class-publish exited ${code}`
  return { state: 'failed', line: error }
}

export function createCourseSitePost({ appRoot, hasCheckout, spawn = spawnChild, env = process.env, now = () => Date.now() }) {
  const jobs = new Map()
  const running = new Map()
  const prune = () => {
    for (const [id, job] of jobs) if (job.finishedAt && now() - job.finishedAt > KEEP_MS) jobs.delete(id)
  }

  function start({ project } = {}) {
    if (typeof project !== 'string' || !/^[A-Za-z0-9._-]+$/.test(project) || project.startsWith('.')) {
      throw new Error('course-site-post: give one exact project name')
    }
    if (!hasCheckout(project)) throw new Error(`course-site-post: ${project} has no linked checkout on this machine`)
    if (running.has(project)) return { job: running.get(project), alreadyRunning: true }
    prune()
    const id = randomUUID()
    const childEnv = { ...env }
    for (const name of WRITER_CONTEXT) delete childEnv[name]
    const job = { id, project, state: 'posting', startedAt: now(), finishedAt: null, output: '' }
    jobs.set(id, job)
    running.set(project, id)
    const child = spawn('sh', [path.join(appRoot, 'bin/class-publish'), REMOTE, '--refresh', project],
      { env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] })
    const take = chunk => {
      job.output = (job.output + chunk).slice(-OUTPUT_LIMIT)
      if (job.state === 'posting' && /waiting for the Pages deploy|checking live/.test(job.output)) job.state = 'deploying'
    }
    child.stdout.on('data', take)
    child.stderr.on('data', take)
    const finish = code => {
      if (job.finishedAt) return
      Object.assign(job, postOutcome(job.output, code), { finishedAt: now(), exitCode: code })
      running.delete(project)
    }
    child.on('error', error => { job.output += `\nclass-publish: ${error.message}\n`; finish(1) })
    child.on('close', code => finish(code ?? 1))
    return { job: id }
  }

  function status({ job } = {}) {
    const row = jobs.get(job)
    if (!row) throw new Error(`course-site-post: no post ${job} on this machine (finished posts are kept an hour)`)
    const { output, ...rest } = row
    return { ...rest, tail: output.split('\n').filter(Boolean).slice(-12) }
  }

  return { start, status }
}
