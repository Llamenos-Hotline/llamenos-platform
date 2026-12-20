#!/usr/bin/env bun
// Routing adapter for ios-e2e's hosted pre-job (#3787). The shared Python
// checker owns every verdict; this converts only its early-exit exit code into
// a successful routing step. The shard repeats `check` to fail its own job.
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

const args = process.argv.slice(2)
if (args[0] !== 'route') {
  console.error('usage: queue-early-exit.ts route --watch <job-name-regex|any> [--watch ...]')
  process.exit(2)
}

const result = spawnSync(
  'python3',
  [join(import.meta.dir, 'queue-early-exit.py'), 'check', ...args.slice(1)],
  { env: process.env, stdio: 'inherit' },
)
if (result.error) {
  console.error(`queue-early-exit routing could not run the shared checker: ${result.error.message}`)
  process.exit(2)
}
if (result.status !== 0 && result.status !== 1) process.exit(result.status ?? 1)
