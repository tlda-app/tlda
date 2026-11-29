#!/usr/bin/env node
// Stage one built paper at one revision into a clean local directory.
// Usage: stage-paper-snapshot.mjs --server <url> --project <name> --revision <40-hex>
//          --base </path/ending/in/slash/> --dist <client dist dir> --into <empty dir>
//          [--target <texBase>] [--include-upstream <project>]...
// --target names the one document to stage when the project builds several.
// Staging writes only that directory. It does not publish anything.
import { parseArgs } from 'node:util'
import { stagePaperSnapshot } from '../cli/lib/publish-paper-snapshot.mjs'

const { values } = parseArgs({ options: {
  server: { type: 'string' }, project: { type: 'string' }, revision: { type: 'string' },
  base: { type: 'string' }, dist: { type: 'string' }, into: { type: 'string' },
  target: { type: 'string' }, 'include-upstream': { type: 'string', multiple: true },
} })
for (const key of ['server', 'project', 'revision', 'base', 'dist', 'into']) {
  if (!values[key]) { process.stderr.write(`stage-paper-snapshot: --${key} is required\n`); process.exit(2) }
}
const headers = process.env.TLDA_TOKEN_READ ? { authorization: `Bearer ${process.env.TLDA_TOKEN_READ}` } : {}
try {
  const { staging, snapshot, cited, upstream, upstreamSkipped } = await stagePaperSnapshot({ serverUrl: values.server, project: values.project, revision: values.revision,
    basePath: values.base, distDir: values.dist, into: values.into, headers, includeUpstream: values['include-upstream'] || [], target: values.target ?? null })
  // The receipt names each other project's page this snapshot carries, at its revision.
  console.log(JSON.stringify({ staging, project: snapshot.project, revision: snapshot.revision, files: snapshot.files.length, rootSha256: snapshot.rootSha256, cited,
    upstream: upstream.map(({ project, label, revision, file, sha256 }) => ({ project, label, revision, file, sha256 })) }, null, 2))
  for (const { project, label, reason } of upstreamSkipped) process.stderr.write(`stage-paper-snapshot: ${project}:${label} not staged: ${reason}\n`)
} catch (error) {
  process.stderr.write(`${error.message}\n`)
  process.exit(1)
}
