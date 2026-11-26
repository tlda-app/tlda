#!/usr/bin/env node
// Stage one built paper at one revision into a clean local directory.
// Usage: stage-paper-snapshot.mjs --server <url> --project <name> --revision <40-hex>
//          --base </path/ending/in/slash/> --dist <client dist dir> --into <empty dir>
// Staging writes only that directory. It does not publish anything.
import { parseArgs } from 'node:util'
import { stagePaperSnapshot } from '../cli/lib/publish-paper-snapshot.mjs'

const { values } = parseArgs({ options: {
  server: { type: 'string' }, project: { type: 'string' }, revision: { type: 'string' },
  base: { type: 'string' }, dist: { type: 'string' }, into: { type: 'string' },
} })
for (const key of ['server', 'project', 'revision', 'base', 'dist', 'into']) {
  if (!values[key]) { process.stderr.write(`stage-paper-snapshot: --${key} is required\n`); process.exit(2) }
}
const headers = process.env.TLDA_TOKEN_READ ? { authorization: `Bearer ${process.env.TLDA_TOKEN_READ}` } : {}
try {
  const { staging, snapshot, cited } = await stagePaperSnapshot({ serverUrl: values.server, project: values.project, revision: values.revision,
    basePath: values.base, distDir: values.dist, into: values.into, headers })
  console.log(JSON.stringify({ staging, project: snapshot.project, revision: snapshot.revision, files: snapshot.files.length, rootSha256: snapshot.rootSha256, cited }, null, 2))
} catch (error) {
  process.stderr.write(`${error.message}\n`)
  process.exit(1)
}
