/**
 * The app's "Post" control: an operator posts the item they are viewing to the
 * class site. The server holds no course checkout, so it asks the daemon that
 * holds this project's binding (daemon/course-site-post.mjs), which runs
 * `class-publish live --refresh <project>` and nothing else.
 *
 *   GET  /api/projects/:name/course-site-post        may this viewer post it here?
 *   POST /api/projects/:name/course-site-post        start; answers { job, daemon }
 *   GET  /api/projects/:name/course-site-post/:job   ?daemon=…  the post's state
 *
 * All three are operator-write only: a student's or reader's request is
 * refused before anything is asked of a daemon. A status read names its
 * daemon, and only a daemon holding this project's binding is asked.
 */
import express from 'express'

export function installCourseSitePostRoutes(app, { requireOperatorWrite, projectName, bindingsFor, isConnected, sendDaemon }) {
  const connectedDaemons = project => [...new Set(bindingsFor(project).map(binding => binding.daemonKey))].filter(isConnected)

  app.get('/api/projects/:name/course-site-post', requireOperatorWrite, (req, res) => {
    const project = projectName(req.params.name)
    const bound = bindingsFor(project)
    if (!bound.length) return res.json({ available: false, reason: `${project} has no linked checkout, so there is nothing to post from` })
    const daemons = connectedDaemons(project)
    if (!daemons.length) return res.json({ available: false, reason: `${project}'s checkout is on ${bound.map(binding => binding.daemonKey).join(', ')}, which is not connected` })
    res.json({ available: true, daemon: daemons[0] })
  })

  app.post('/api/projects/:name/course-site-post', requireOperatorWrite, express.json(), async (req, res) => {
    const project = projectName(req.params.name)
    const daemons = connectedDaemons(project)
    if (!daemons.length) return res.status(409).json({ error: `${project} has no connected checkout to post from` })
    try {
      const started = await sendDaemon(daemons[0], 'course-site-post', { project })
      res.json({ job: started.job, daemon: daemons[0], alreadyRunning: started.alreadyRunning === true })
    } catch (error) {
      res.status(409).json({ error: error.message })
    }
  })

  app.get('/api/projects/:name/course-site-post/:job', requireOperatorWrite, async (req, res) => {
    const project = projectName(req.params.name)
    const daemon = String(req.query.daemon || '')
    if (!bindingsFor(project).some(binding => binding.daemonKey === daemon)) {
      return res.status(400).json({ error: `${daemon || '(no daemon)'} holds no checkout of ${project}` })
    }
    try {
      const status = await sendDaemon(daemon, 'course-site-post-status', { job: req.params.job })
      if (status.project !== project) return res.status(400).json({ error: `post ${req.params.job} is not ${project}'s` })
      res.json(status)
    } catch (error) {
      res.status(409).json({ error: error.message })
    }
  })
}
