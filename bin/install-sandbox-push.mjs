#!/usr/bin/env node
import path from 'node:path'
import { installSandboxPush } from '../daemon/sandbox-push.mjs'

if (process.argv.includes('--help')) {
  console.log('Usage: node bin/install-sandbox-push.mjs [repository]\nChains background sandbox branch pushes into existing Git hooks; skips repositories without a sandbox push remote.')
} else {
  const directory = path.resolve(process.argv[2] || '.')
  try { console.log(JSON.stringify({ repository: directory, ...await installSandboxPush(directory) })) } catch (error) {
    console.error(`Sandbox push installation failed for ${directory} at ${new Date().toISOString()}: ${error.message}`)
    process.exitCode = 1
  }
}
