import { performance } from 'node:perf_hooks'

const REQUEST_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PROJECT_INFO_ROUTE = '/api/projects/:name?include=page-info'

function projectInfoRequestId(req) {
  if (req.method !== 'GET' || !/^\/api\/projects\/[^/]+$/.test(req.path)
      || req.query?.include !== 'page-info') return null
  const requestId = typeof req.get === 'function'
    ? req.get('x-tlda-request-id')
    : req.headers?.['x-tlda-request-id']
  return typeof requestId === 'string' && REQUEST_ID_PATTERN.test(requestId) ? requestId : null
}

export function attachProjectInfoObservation(req, res, {
  startedAt = performance.now(),
  now = () => performance.now(),
  recordServerPerfEvent,
} = {}) {
  const requestId = projectInfoRequestId(req)
  if (!requestId) return null

  const observation = {
    requestId,
    stagesMs: {},
    activeStage: null,
    terminalRecorded: false,
    now,
  }
  res.locals ||= {}
  res.locals.projectInfoObservation = observation

  const recordTerminal = outcome => {
    if (observation.terminalRecorded) return
    observation.terminalRecorded = true
    const active = observation.activeStage
    recordServerPerfEvent('http-project-info-observation', {
      requestId: observation.requestId,
      route: PROJECT_INFO_ROUTE,
      outcome,
      statusCode: res.statusCode,
      durationMs: +(now() - startedAt).toFixed(1),
      stagesMs: { ...observation.stagesMs },
      activeStage: active
        ? { name: active.name, elapsedMs: +(now() - active.startedAtMs).toFixed(1) }
        : null,
    })
  }

  res.on('finish', () => recordTerminal('finish'))
  res.on('close', () => {
    if (!res.writableFinished) recordTerminal('close')
  })
  return observation
}

function finishStage(observation, name, startedAtMs) {
  observation.stagesMs[name] = +(observation.now() - startedAtMs).toFixed(1)
  const active = observation.activeStage
  if (active?.name === name && active.startedAtMs === startedAtMs) observation.activeStage = null
}

export function measureProjectInfoWait(res, name, work) {
  const observation = res.locals?.projectInfoObservation
  if (!observation) return work()
  const startedAtMs = observation.now()
  observation.activeStage = { name, startedAtMs }
  let result
  try {
    result = work()
  } catch (error) {
    finishStage(observation, name, startedAtMs)
    throw error
  }
  if (result && typeof result.then === 'function') {
    return Promise.resolve(result).finally(() => finishStage(observation, name, startedAtMs))
  }
  finishStage(observation, name, startedAtMs)
  return result
}

export function measureProjectInfoSync(res, name, work) {
  const observation = res.locals?.projectInfoObservation
  if (!observation) return work()
  const startedAtMs = observation.now()
  try {
    return work()
  } finally {
    observation.stagesMs[name] = +(observation.now() - startedAtMs).toFixed(1)
  }
}
