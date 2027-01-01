import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

const root = resolve(import.meta.dirname, '../../../..')

/** Only run.sh runs this: route.e2e.ts needs the stack it is pointed at. */
export default defineConfig({
  root,
  test: {
    name: 'notifier-route',
    include: ['deploy/docker/tests/notifier-route/route.e2e.ts'],
    environment: 'happy-dom',
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
  resolve: {
    alias: [
      // The packaged build's IPC, mirrored in JS: the same aliases vite.config.ts gives a Playwright build.
      { find: '@tauri-apps/api/core', replacement: resolve(root, 'tests/mocks/tauri-core.ts') },
      { find: '@tauri-apps/plugin-store', replacement: resolve(root, 'tests/mocks/tauri-store.ts') },
      { find: /^@shared\/(.*)/, replacement: resolve(root, 'packages/shared/$1') },
      { find: /^@protocol\/(.*)/, replacement: resolve(root, 'packages/protocol/$1') },
      { find: /^@\/(.*)/, replacement: resolve(root, 'src/client/$1') },
    ],
  },
})
