import { join } from 'node:path'
import { createSourceGitStore } from './source-git-store.mjs'

const HEAD_READ_CONCURRENCY = 4

/** Read reconnect heads without detaching them from the awaited hello. */
export async function sendDaemonHelloProjectHeads({
  ws,
  daemonKey,
  daemonConnections,
  projectRows,
  sourceBindings,
  projectsDir,
  createGitStore = createSourceGitStore,
  startTiming = () => null,
}) {
  const boundProjects = new Set(
    (Array.isArray(sourceBindings) ? sourceBindings : [])
      .map(binding => binding?.project)
      .filter(project => typeof project === 'string'),
  )
  const eligible = projectRows
    .map((project, index) => ({ project, index }))
    .filter(({ project }) => boundProjects.has(project.name))
  const isCurrentSocket = () => ws.readyState === 1 && daemonConnections.get(daemonKey) === ws
  let next = 0
  let failed = false
  let failure

  async function readNext() {
    while (next < eligible.length && !failed && isCurrentSocket()) {
      const { project, index } = eligible[next++]
      try {
        const git = createGitStore({ gitDir: join(projectsDir, project.name, '.source-lifecycle', 'git') })
        const finishTiming = startTiming(project.name, index)
        let revision
        try {
          revision = await git.head(project.name)
        } finally {
          finishTiming?.()
        }
        if (failed || !isCurrentSocket()) return
        if (revision) ws.send(JSON.stringify({ type: 'head-changed', project: project.name, revision }))
      } catch (error) {
        if (!failed) {
          failed = true
          failure = error
        }
        return
      }
    }
  }

  // Drain already-started reads even on failure: the next frame on this
  // connection must not overtake work left running by a rejected hello.
  await Promise.all(Array.from({ length: Math.min(HEAD_READ_CONCURRENCY, eligible.length) }, () => readNext()))
  if (failed) throw failure
}
