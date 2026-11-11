import { stringifyPerfTelemetry } from './perfTelemetry.ts'
import { log, perfLogDeliverySnapshot } from './logger'

export function postLivePerf(data: Record<string, unknown>) {
  try {
    // Reuse the logger's acknowledged, bounded retry queue. Beacon acceptance
    // only meant the browser queued bytes; it never proved the server saved them.
    const sanitized = JSON.parse(stringifyPerfTelemetry({ ...data, logDelivery: perfLogDeliverySnapshot() }))
    log.metric('live-perf', 'live perf sample', sanitized)
  } catch (err) {
    // Telemetry upload is best effort; losing it must not break the viewer.
    console.warn('[live-perf] sample upload failed', err)
  }
}
