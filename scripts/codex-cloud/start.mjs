import { repo, start } from './session.mjs'
if (process.argv.length > 3) throw new Error('Only one start/stop/status/url argument is accepted')
process.exitCode = await start(repo, process.argv[2] || 'start')
