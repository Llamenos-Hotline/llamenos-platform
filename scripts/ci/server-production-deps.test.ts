// @suite: repo
import { describe, expect, test, afterAll } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpDir, cleanupTmpDirs } from '../../tests/helpers/tmp'

afterAll(cleanupTmpDirs)

const ROOT = join(import.meta.dir, '..', '..')
const GUARD = join(ROOT, 'scripts/ci/check-server-production-deps.ts')
const MAX_BYTES = 256 * 1024 * 1024

const CLIENT_ONLY = [
  '@huggingface/transformers',
  '@simplewebauthn/browser',
  '@tanstack/react-query',
  '@tanstack/react-router',
  '@tauri-apps/api',
  '@tauri-apps/plugin-process',
  '@tauri-apps/plugin-store',
  '@tauri-apps/plugin-updater',
  'class-variance-authority',
  'clsx',
  'cmdk',
  'dompurify',
  'i18next',
  'i18next-resources-to-backend',
  'lucide-react',
  'next-themes',
  'radix-ui',
  'react-i18next',
  'react-phone-number-input',
  'recharts',
  'sonner',
  'tailwind-merge',
] as const

const DENYLIST = [
  ...CLIENT_ONLY,
  '@playwright/test',
  '@tailwindcss/vite',
  '@tauri-apps/cli',
  '@vitejs/plugin-react',
  'esbuild',
  'onnxruntime-node',
  'onnxruntime-web',
  'playwright',
  'rollup',
  'tailwindcss',
  'typescript',
  'vite',
]

const INVITE_DEPS = ['react', 'react-dom', 'qrcode.react']

type Manifest = {
  workspaces?: string[]
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
}

const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8')
const manifest = (path: string): Manifest => JSON.parse(read(path)) as Manifest

function installFixture(packages: readonly string[] = [], inviteDeps: readonly string[] = INVITE_DEPS): string {
  const dir = tmpDir('server-production-deps-')
  for (const name of [...inviteDeps, ...packages]) {
    const packageDir = join(dir, ...name.split('/'))
    mkdirSync(packageDir, { recursive: true })
    writeFileSync(join(packageDir, 'package.json'), JSON.stringify({ name, version: '1.0.0' }))
  }
  return dir
}

function check(dir: string, extra: readonly string[] = []) {
  const result = spawnSync('bun', [GUARD, dir, ...extra], { encoding: 'utf8' })
  return { status: result.status, output: `${result.stdout}${result.stderr}` }
}

describe('server production dependency guard', () => {
  test('accepts a small install containing the server-rendered invite dependencies', () => {
    const dir = installFixture()
    try {
      const result = check(dir)
      expect(result.status, result.output).toBe(0)
      expect(result.output).toContain('react')
      expect(result.output).toContain('qrcode.react')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test.each(DENYLIST)('rejects deliberately re-added %s', (name) => {
    const dir = installFixture([name])
    try {
      const result = check(dir)
      expect(result.status).toBe(1)
      expect(result.output).toContain(name)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test.each(INVITE_DEPS)('fails closed when invite dependency %s is missing', (missing) => {
    const dir = installFixture([], INVITE_DEPS.filter((name) => name !== missing))
    try {
      const result = check(dir)
      expect(result.status).toBe(1)
      expect(result.output).toContain(missing)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('enforces the installed-tree byte ceiling', () => {
    const dir = installFixture()
    try {
      expect(check(dir, ['--max-bytes', '1']).status).toBe(1)
      expect(check(dir, ['--max-bytes', String(MAX_BYTES)]).status).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('client and server workspace ownership', () => {
  test('the client is a workspace whose shipped libraries remain production dependencies', () => {
    const path = 'src/client/package.json'
    expect(existsSync(join(ROOT, path))).toBe(true)
    if (!existsSync(join(ROOT, path))) return
    const root = manifest('package.json')
    const client = manifest(path)
    expect(root.workspaces).toContain('src/client')
    for (const name of CLIENT_ONLY) {
      expect(client.dependencies?.[name], `${name} must ship with the client`).toBeDefined()
      expect(root.dependencies?.[name], `${name} must leave the server graph`).toBeUndefined()
      expect(root.devDependencies?.[name], `${name} is shipped, not tooling`).toBeUndefined()
      expect(client.devDependencies?.[name], `${name} is shipped, not tooling`).toBeUndefined()
    }
    for (const name of ['react', 'react-dom', 'libphonenumber-js', 'zod']) {
      expect(client.dependencies?.[name], `${name} is a shared client runtime dependency`).toBe(root.dependencies?.[name])
    }
  })

  test('the client keeps the crypto versions bundled before the workspace split', () => {
    const client = manifest('src/client/package.json')
    for (const name of ['@noble/ciphers', '@noble/curves', '@noble/hashes']) {
      expect(client.dependencies?.[name], `${name} must not drift to a newer transitive copy`).toBe('2.2.0')
    }
  })

  test('the server graph retains the invite renderer dependencies', () => {
    const root = manifest('package.json')
    for (const name of INVITE_DEPS) expect(root.dependencies?.[name]).toBeDefined()
  })
})

describe('production image wiring', () => {
  test('every full build knows the client workspace manifest', () => {
    for (const path of ['deploy/docker/Dockerfile', 'Dockerfile.build']) {
      expect(read(path), path).toContain('COPY src/client/package.json src/client/package.json')
    }
    expect(read('deploy/docker/Dockerfile.ci-base')).toContain(
      'COPY --chown=ci:ci src/client/package.json src/client/package.json',
    )
  })

  test('the server install excludes both non-server workspaces and peer-only packages', () => {
    const dockerfile = read('deploy/docker/Dockerfile')
    expect(dockerfile).toContain("--filter '!llamenos-site'")
    expect(dockerfile).toContain("--filter '!@llamenos/client'")
    expect(dockerfile).toContain('--omit=peer')
    expect(dockerfile).toContain('bun scripts/ci/check-server-production-deps.ts /app/node_modules')
  })

  test('the image smoke serves health and the server-rendered invite page', () => {
    const smoke = read('scripts/image-smoke.sh')
    for (const path of ['/api/health/live', '/api/health/ready']) expect(smoke).toContain(path)
    expect(smoke).toContain("http_probe \"$invite_path\" 404")
    expect(smoke).toContain('This link cannot be used')
  })
})
