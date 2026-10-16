#!/usr/bin/env node
// Called only between role children, before the next held log fd is opened.
// Archive every generation: the role has no authorized discard policy.
import { rotateBeforeOpen } from '../shared/rotating-log.mjs'

if (process.argv.length !== 3) {
  console.error('usage: rotate-role-log.mjs <log-file>')
  process.exitCode = 2
} else {
  try {
    rotateBeforeOpen(process.argv[2], { keep: 'all' })
  } catch (error) {
    console.error(`[role-log] cannot archive ${process.argv[2]} before open: ${error.message}`)
    process.exitCode = 1
  }
}
