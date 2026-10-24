import { chatCardMarkdown } from '../fleet/chat-card-markdown.mjs'

// Cards carry build-version hashes, while queue events carry source revisions.
// Do not join those identities or present an older card as the queue's result.
export function latestProjectBuildCard(events, project) {
  let latest = null
  for (const event of events || []) {
    const metadata = event.metadata
    if (metadata?.type !== 'build_result' || metadata.name !== project) continue
    const timestamp = typeof event.timestamp === 'number' ? event.timestamp : Date.parse(event.timestamp)
    if (!Number.isFinite(timestamp) || (latest && timestamp <= latest.timestamp)) continue
    const failed = metadata.buildFailed || metadata.mirrorFailed || metadata.katexError || metadata.runtimeError
    latest = {
      timestamp,
      label: failed ? 'Last recorded build: failed' : 'Last recorded build: done',
      markdown: chatCardMarkdown(event, metadata).markdown,
    }
  }
  return latest
}

export function projectBuildLogUrl(project) {
  return `/api/projects/${encodeURIComponent(project)}/build/status`
}
