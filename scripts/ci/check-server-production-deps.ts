#!/usr/bin/env bun
import { spawnSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'

const DEFAULT_MAX_BYTES = 256 * 1024 * 1024
const DENYLIST = [
  '@huggingface/transformers',
  '@playwright/test',
  '@simplewebauthn/browser',
  '@tailwindcss/vite',
  '@tanstack/react-query',
  '@tanstack/react-router',
  '@tauri-apps/api',
  '@tauri-apps/cli',
  '@tauri-apps/plugin-process',
  '@tauri-apps/plugin-store',
  '@tauri-apps/plugin-updater',
  '@vitejs/plugin-react',
  'class-variance-authority',
  'clsx',
  'cmdk',
  'dompurify',
  'esbuild',
  'i18next',
  'i18next-resources-to-backend',
  'lucide-react',
  'next-themes',
  'onnxruntime-node',
  'onnxruntime-web',
  'playwright',
  'radix-ui',
  'react-i18next',
  'react-phone-number-input',
  'recharts',
  'rollup',
  'sonner',
  'tailwind-merge',
  'tailwindcss',
  'typescript',
  'vite',
] as const
const INVITE_DEPS = ['react', 'react-dom', 'qrcode.react'] as const

function main(args: readonly string[]): number {
  const root = args[0]
  if (!root || !existsSync(root) || !statSync(root).isDirectory()) {
    console.error('usage: bun scripts/ci/check-server-production-deps.ts NODE_MODULES [--max-bytes N]')
    return 2
  }

  let maxBytes = DEFAULT_MAX_BYTES
  if (args.length > 1) {
    if (args.length !== 3 || args[1] !== '--max-bytes') {
      console.error('usage: bun scripts/ci/check-server-production-deps.ts NODE_MODULES [--max-bytes N]')
      return 2
    }
    maxBytes = Number(args[2])
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
      console.error(`invalid --max-bytes: ${args[2]}`)
      return 2
    }
  }

  const installed = (name: string): boolean => existsSync(join(root, ...name.split('/')))
  const denied = DENYLIST.filter(installed)
  const missing = INVITE_DEPS.filter((name) => !installed(name))
  const measured = spawnSync('du', ['-sb', root], { encoding: 'utf8' })
  if (measured.status !== 0) {
    console.error(`could not measure ${root}: ${measured.stderr.trim()}`)
    return 2
  }
  const bytes = Number(measured.stdout.trim().split(/\s+/, 1)[0])
  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    console.error(`could not read installed size from du output: ${measured.stdout.trim()}`)
    return 2
  }

  let failed = false
  for (const name of denied) {
    console.error(`forbidden server production dependency: ${name}`)
    failed = true
  }
  for (const name of missing) {
    console.error(`missing invite-page production dependency: ${name}`)
    failed = true
  }
  if (bytes > maxBytes) {
    console.error(`server production install is ${bytes} bytes, over the ${maxBytes}-byte ceiling`)
    failed = true
  }
  if (failed) return 1

  console.log(`server production install OK: ${bytes} bytes (ceiling ${maxBytes}); invite dependencies present: ${INVITE_DEPS.join(', ')}`)
  return 0
}

process.exit(main(process.argv.slice(2)))
