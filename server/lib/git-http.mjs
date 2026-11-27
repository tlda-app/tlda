import { spawn } from 'node:child_process'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { createGunzip, createInflate } from 'node:zlib'
import { installProposalHooks, listProposalRefs } from './git-proposals.mjs'
import { requireSourceOperation, teachingOverrideFromRequest } from '../../shared/teaching-guard.mjs'
import { renamedToMessage } from '../../shared/project-renamed.mjs'

// git compresses the upload-pack request body and says so, but not the
// receive-pack one. Piping the raw stream therefore fed gzip bytes to
// `upload-pack`, which exits non-zero, and every fetch answered 500 while every
// push worked — which is why this went unseen: the daemon only ever pushes.
export function decodedRequestStream(req) {
  const encoding = String(req?.headers?.['content-encoding'] || '').trim().toLowerCase()
  if (encoding === 'gzip' || encoding === 'x-gzip') return req.pipe(createGunzip())
  if (encoding === 'deflate') return req.pipe(createInflate())
  return req
}

const hookScript = fileURLToPath(new URL('../../bin/git-proposal-hook.mjs', import.meta.url))

/**
 * Let a fetch ask for a revision by sha even though no ref points at it.
 *
 * MEASURED, because it is surprising: `acceptRevision` returns a commit and
 * writes NO REF. The revision becomes `refs/tlda/source/<project>` only when
 * `advanceHead` publishes it, which by design happens after the build. So
 * between acceptance and publication — precisely the window a build runs in —
 * the revision being built is reachable from nothing, and `upload-pack` refuses
 * to serve an object no advertised ref reaches. A client asking for it is told
 * "not our ref", which reads as a corrupt repository rather than as a rule.
 *
 * WHAT THIS ACTUALLY GRANTS, stated narrowly because the wide version is false.
 * It is direct access to an object by sha with no reachability requirement, so
 * it reaches things refs do not advertise: abandoned proposals, objects from
 * rolled-back source transactions, superseded revisions gc has not reaped. It is
 * NOT equivalent to `/api/projects/:name/source/:file?revision=…`, which is
 * daemon-mediated and file-scoped. It is acceptable because the repository holds
 * one project's own source and a read credential can already enumerate that.
 *
 * The alternative was a ref meaning "being built" — lifecycle state someone has
 * to write, move and clean up.
 *
 * PER REQUEST, NOT PER REPOSITORY, and that is the whole point of `-c`. Writing
 * `uploadpack.allowAnySHA1InWant` into a repository's config would make it a
 * permanent property of every project ever served over this route, including
 * every project that will never have a remote executor — a daemon doing an
 * ordinary push would flip it on the way past. This applies to one invocation of
 * one service and leaves nothing behind.
 */
const SHA_FETCH_FOR_THIS_REQUEST = ['-c', 'uploadpack.allowAnySHA1InWant=true']

function pktLine(text) {
  return `${(Buffer.byteLength(text) + 4).toString(16).padStart(4, '0')}${text}`
}

// Fetching and pushing are different authorities and this used to be one gate.
// Daemon credentials admit the daemon; the token carries no level, so any
// recognised token reaches both git services. What a daemon may do is decided
// by which daemon it is, not by which token it holds.
function daemonCredentials(req, resolveIdentity) {
  const header = req.headers.authorization || ''
  if (!header.startsWith('Basic ')) return null
  let decoded
  try { decoded = Buffer.from(header.slice(6), 'base64').toString('utf8') } catch { return null }
  const colon = decoded.indexOf(':')
  if (colon <= 0) return null
  const daemonId = decoded.slice(0, colon)
  const token = decoded.slice(colon + 1)
  if (!daemonId) return null
  const identity = resolveIdentity(token)
  if (!identity) return null
  return { daemonId, identity }
}


function runService({ service, gitDir, project, req = null, daemonId = null, advertise = false, timing = null }) {
  return new Promise((resolve, reject) => {
    // `-c` is scoped to THIS spawn. See SHA_FETCH_FOR_THIS_REQUEST for why a
    // build's own revision cannot be fetched without it, and why it is not
    // written into the repository.
    const args = service === 'git-upload-pack' ? [...SHA_FETCH_FOR_THIS_REQUEST] : []
    args.push(service.replace(/^git-/, ''), '--stateless-rpc')
    if (advertise) args.push('--advertise-refs')
    args.push(gitDir)
    timing?.mark('serviceStart')
    const child = spawn('git', args, {
      env: {
        ...process.env,
        GIT_DIR: gitDir,
        TLDA_GIT_DAEMON_ID: daemonId || '',
        TLDA_GIT_PROJECT: project || '',
        TLDA_GIT_PROPOSAL_HOOK: hookScript,
        TLDA_NODE: process.execPath,
        TLDA_GIT_SOURCE_OPERATION: req?.headers?.['x-tlda-source-operation'] || '',
        TLDA_GIT_TEACHING_OVERRIDE: req?.headers?.['x-tlda-teaching-override'] || '',
        TLDA_GIT_TEACHING_MESSAGE_ID: req?.headers?.['x-tlda-teaching-message-id'] || '',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const stdout = []
    const stderr = []
    const updatedRefs = new Set()
    let commands = Buffer.alloc(0), commandsDone = false
    // Operation metadata belongs only to this receive's commands. Applying it
    // to every retained ref would relabel an unrelated old explicit operation
    // as an edit whenever the next ordinary edit arrived.
    const observeCommands = chunk => {
      if (commandsDone || service !== 'git-receive-pack') return
      commands = Buffer.concat([commands, chunk])
      while (commands.length >= 4) {
        const length = Number.parseInt(commands.subarray(0, 4).toString('ascii'), 16)
        if (!Number.isInteger(length) || length === 0 || length < 4) { commandsDone = true; commands = Buffer.alloc(0); return }
        if (commands.length < length) return
        const line = commands.subarray(4, length).toString('utf8').split('\0', 1)[0]
        const update = line.match(/^[0-9a-f]{40} ([0-9a-f]{40}) (refs\/\S+)$/)
        if (update) {
          updatedRefs.add(`${update[1]} ${update[2]}`)
          if (timing && !timing.record.revisions.includes(update[1])) timing.record.revisions.push(update[1])
        }
        commands = commands.subarray(length)
      }
    }
    let settled = false
    const settle = value => { if (!settled) { settled = true; resolve(value) } }
    child.stdout.on('data', chunk => stdout.push(chunk))
    child.stderr.on('data', chunk => stderr.push(chunk))
    child.on('error', error => { if (!settled) { settled = true; reject(error) } })
    child.on('close', code => {
      timing?.mark('serviceClose')
      if (timing) timing.record.serviceExitCode = code
      settle({
        code,
        stdout: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr).toString('utf8'),
        updatedRefs,
      })
    })
    if (req) {
      // A body that is not the encoding it claims makes the decoder emit
      // `error`, and an unhandled `error` on a stream ends the process. The
      // request is untrusted, so that would be a way to stop the server by
      // sending eight bad bytes. Failures here take the same route a failed
      // service takes: a non-zero code the caller answers with 500.
      const input = decodedRequestStream(req)
      const fail = error => {
        child.kill()
        settle({ code: 1, stdout: Buffer.alloc(0), stderr: `request body: ${error.message}` })
      }
      input.on('error', fail)
      input.on('data', observeCommands)
      if (input !== req) req.on('error', fail)
      child.stdin.on('error', fail)
      input.pipe(child.stdin)
    } else child.stdin.end()
  })
}

async function deliverAdmissionOutcome(report, detail) {
  const subject = detail.revision != null ? `proposal ${detail.revision}` : `stage ${detail.stage}`
  if (!detail.error) {
    if (report) {
      try {
        await report(detail)
      } catch (clearError) {
        // Best-effort: the outcome succeeded, so later proposals proceed; the
        // stale refusal alarm is named here rather than cleared silently.
        const cleared = detail.revision != null ? `proposal ${detail.revision} admitted` : `stage ${detail.stage} recovered`
        console.error(`[${detail.project}] ${cleared} but its alarm could not clear: ${clearError?.message || clearError}`)
      }
    }
    return
  }
  const verb = detail.revision != null ? 'refused' : 'failed'
  const summary = `[${detail.project}] ${subject} ${verb}: ${detail.error?.message || detail.error}`
  if (!report) {
    console.error(summary)
    return
  }
  try {
    await report(detail)
  } catch (reportError) {
    // A reporting failure must not erase the refusal it was carrying.
    console.error(`${summary} (failure report also failed: ${reportError?.message || reportError})`)
  }
}

// A failed service is answered 500 with git's stderr as the body, but the
// pushing git client prints only "HTTP 500", so without this line the reason
// existed nowhere anyone could read it (chat-to-file-disposable-georgia on
// testing, 2026-11-11: two failed first pushes, no cause in the server log).
function logServiceFailure({ project, endpoint, service, daemonId, gitDir, result }) {
  const stderr = String(result.stderr || '').trim() || '(git wrote nothing to stderr)'
  console.error(`[git-http] ${project}: ${service} ${endpoint} for daemon ${daemonId || '?'} exited ${result.code} in ${gitDir}; answered 500. git stderr: ${stderr.slice(0, 4000)}`)
}

export function createGitHttpHandler({ resolveIdentity, repositoryForProject, admitProposal, reportAdmissionOutcome = null, renamedProject = async () => null }) {
  return async function gitHttp(req, res, next) {
    const started = performance.now()
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`)
    const match = url.pathname.match(/^\/git\/([^/]+)\/(info\/refs|git-receive-pack|git-upload-pack)$/)
    if (!match) return next()
    // One completion line per receive request, including early refusals. Null
    // means a boundary was not reached; discovery/fetch requests are not pushes.
    // Hook execution remains inside serviceStart..serviceClose: this process
    // observes the receive-pack child, not its separately spawned hooks.
    let timing = null
    if (match[2] === 'git-receive-pack') {
      const elapsed = () => Number((performance.now() - started).toFixed(3))
      const record = {
        project: match[1], revisions: [], serviceExitCode: null,
        offsetsMs: { requestBodyEnd: null, serviceStart: null, serviceClose: null, proposalEnumerationStart: null, proposalEnumerationEnd: null },
        admissions: [],
      }
      timing = { record, elapsed, mark: name => { record.offsetsMs[name] = elapsed() } }
      req.once('end', () => timing.mark('requestBodyEnd'))
      res.once('finish', () => {
        console.info(`[git-http-receive] ${JSON.stringify({ ...record, status: res.statusCode, completedMs: elapsed() })}`)
      })
    }
    const credentials = daemonCredentials(req, resolveIdentity)
    if (!credentials) {
      res.setHeader('WWW-Authenticate', 'Basic realm="tlda git"')
      res.status(401).end('daemon credentials required')
      return
    }
    const project = decodeURIComponent(match[1])
    if (timing) timing.record.project = project
    const endpoint = match[2]
    const requestedService = url.searchParams.get('service')
    const service = endpoint === 'info/refs' ? requestedService : endpoint
    // A former name of a renamed project: nothing is read or written under
    // it. Discovery carries the refusal on Git's ERR packet, which git prints
    // ("fatal: remote error: RenamedTo <name>: ..."); an HTTP 409 body would
    // reach the client as a bare status.
    const renamedTo = await renamedProject(project)
    if (renamedTo) {
      const message = renamedToMessage(project, renamedTo)
      if (endpoint === 'info/refs' && ['git-receive-pack', 'git-upload-pack'].includes(service)) {
        res.setHeader('Content-Type', `application/x-${service}-advertisement`)
        res.end(Buffer.from(pktLine(`# service=${service}\n`) + '0000' + pktLine(`ERR ${message}\n`)))
      } else res.status(409).end(message)
      return
    }
    const operation = req.headers['x-tlda-source-operation']
    let teaching
    if (service === 'git-receive-pack') {
      try {
        teaching = teachingOverrideFromRequest(req)
        await requireSourceOperation(operation, teaching, project)
      } catch (error) {
        if (endpoint === 'info/refs') {
          // Git's smart discovery displays ERR packets, but hides the body of
          // an HTTP 423 behind a bare status. Carry the actual refusal on its
          // normal protocol so the pushing command reports the known reason.
          res.setHeader('Content-Type', `application/x-${service}-advertisement`)
          res.end(Buffer.from(pktLine(`# service=${service}\n`) + '0000' + pktLine(`ERR ${error.message}\n`)))
        } else res.status(error.status || 423).end(error.message)
        return
      }
    }
    let repository
    try {
      repository = await repositoryForProject(project)
    } catch (error) {
      res.status(404).end(error.message)
      return
    }
    const gitDir = repository.gitDir
    installProposalHooks(gitDir, hookScript)
    if (!['git-receive-pack', 'git-upload-pack'].includes(service)) {
      res.status(400).end('unsupported git service')
      return
    }
    if (endpoint === 'info/refs') {
      const result = await runService({ service, gitDir, project, daemonId: credentials.daemonId, advertise: true })
      if (result.code !== 0) {
        logServiceFailure({ project, endpoint, service, daemonId: credentials.daemonId, gitDir, result })
        res.status(500).end(result.stderr)
        return
      }
      res.setHeader('Content-Type', `application/x-${service}-advertisement`)
      res.end(Buffer.concat([Buffer.from(pktLine(`# service=${service}\n`) + '0000'), result.stdout]))
      return
    }
    const result = await runService({ service, gitDir, project, req, daemonId: credentials.daemonId, timing })
    if (service === 'git-receive-pack' && result.code === 0) {
      // Each proposal admits or fails on its own: one invalid immutable ref
      // must not skip the rest. Admission never changes the transport
      // response — git's packet bytes are the whole 200 contract — and every
      // refusal stays named for startup recovery, which ensures the same
      // keyed record. The listing itself cannot fail the response either: a
      // listing error leaves every ref on disk for startup recovery, which
      // re-lists per project and reports the same way.
      let proposals
      try {
        timing?.mark('proposalEnumerationStart')
        try {
          proposals = await listProposalRefs(gitDir)
        } finally {
          timing?.mark('proposalEnumerationEnd')
        }
        // Enumeration succeeded: clear any standing enumeration alarm for
        // this project. Silent when nothing stands; packet bytes untouched.
        await deliverAdmissionOutcome(reportAdmissionOutcome, { project, ref: null, revision: null, stage: 'proposal-enumeration', error: null })
      } catch (listError) {
        // Transport stays git's: this error must not replace a successful
        // packet response, and recovery re-attempts the same listing. The
        // failure still reaches the owner through the existing channel —
        // no revision exists to name, so the stage is the identity.
        await deliverAdmissionOutcome(reportAdmissionOutcome, { project, ref: null, revision: null, stage: 'proposal-enumeration', error: listError })
        console.error(`[${project}] proposal enumeration failed after successful receive-pack; refs left for startup recovery: ${listError?.message || listError}`)
        proposals = []
      }
      for (const proposal of proposals) {
        if (!result.updatedRefs.has(`${proposal.revision} ${proposal.ref}`)) continue
        try {
          await requireSourceOperation(operation, teaching, project)
          const admission = { revision: proposal.revision, startMs: timing?.elapsed(), endMs: null, outcome: 'error' }
          timing?.record.admissions.push(admission)
          try {
            await admitProposal({ project, ...proposal })
            admission.outcome = 'admitted'
          } finally {
            admission.endMs = timing?.elapsed()
          }
          await deliverAdmissionOutcome(reportAdmissionOutcome, { project, ref: proposal.ref, revision: proposal.revision, error: null })
        } catch (error) {
          await deliverAdmissionOutcome(reportAdmissionOutcome, { project, ref: proposal.ref, revision: proposal.revision, error })
        }
      }
    }
    if (result.code !== 0) logServiceFailure({ project, endpoint, service, daemonId: credentials.daemonId, gitDir, result })
    res.status(result.code === 0 ? 200 : 500)
    res.setHeader('Content-Type', `application/x-${service}-result`)
    res.end(result.stdout.length ? result.stdout : result.stderr)
  }
}
