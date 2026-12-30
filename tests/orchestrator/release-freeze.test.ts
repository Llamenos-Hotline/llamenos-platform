import { describe, it, expect, afterAll } from 'vitest'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  checkReleaseFreeze, releaseFreezeStatusLine, RELEASE_FREEZE_SETTING,
} from '../../orchestrator/src/release-freeze.js'
import { tmpDir, cleanupTmpDirs } from '../helpers/tmp'

afterAll(cleanupTmpDirs)

const at = (path: string): NodeJS.ProcessEnv => ({ [RELEASE_FREEZE_SETTING]: path })

describe('checkReleaseFreeze — the operator switch that stops automatic arming (#4266)', () => {
  it('no setting, or an empty one, is no freeze — the default', () => {
    expect(checkReleaseFreeze({})).toEqual({ frozen: false })
    expect(checkReleaseFreeze(at(''))).toEqual({ frozen: false })
  })

  it('a configured file that exists is a freeze, and the reason names it', () => {
    const file = join(tmpDir('freeze-'), 'freeze')
    writeFileSync(file, '')
    const freeze = checkReleaseFreeze(at(file))
    expect(freeze.frozen).toBe(true)
    expect(freeze.frozen && freeze.why).toContain(file)
  })

  it('a configured file that is absent from a readable directory is lifted', () => {
    expect(checkReleaseFreeze(at(join(tmpDir('freeze-'), 'freeze')))).toEqual({ frozen: false })
  })

  it('anything at the path counts: a directory, or a symlink pointing nowhere', () => {
    const dir = tmpDir('freeze-')
    const sub = join(dir, 'freeze-dir')
    mkdirSync(sub)
    const dangling = join(dir, 'freeze-link')
    symlinkSync(join(dir, 'nowhere'), dangling)
    expect(checkReleaseFreeze(at(sub)).frozen).toBe(true)
    expect(checkReleaseFreeze(at(dangling)).frozen).toBe(true)
  })

  it('configured but unreadable counts as set: a missing directory, a file as a directory, a relative path', () => {
    const dir = tmpDir('freeze-')
    writeFileSync(join(dir, 'plain'), '')
    for (const path of [join(dir, 'no-such-dir', 'freeze'), join(dir, 'plain', 'freeze'), 'freeze', '~/freeze']) {
      expect(checkReleaseFreeze(at(path)).frozen, path).toBe(true)
    }
  })

  // root reads through mode 000, so the case cannot be built there.
  it.skipIf(process.getuid?.() === 0)('configured but unreadable counts as set: a directory this process may not search', () => {
    const dir = join(tmpDir('freeze-'), 'locked')
    mkdirSync(dir)
    chmodSync(dir, 0o000)
    try {
      const freeze = checkReleaseFreeze(at(join(dir, 'freeze')))
      expect(freeze.frozen).toBe(true)
      expect(freeze.frozen && freeze.why).toContain('EACCES')
    } finally {
      chmodSync(dir, 0o700)
    }
  })

  it('status says which it is, in the line the watchdog reads', () => {
    expect(releaseFreezeStatusLine({ frozen: false })).toBe('release freeze: none')
    expect(releaseFreezeStatusLine({ frozen: true, why: 'because' })).toBe('release freeze: set — because')
  })

  it('`llamenos-fleet status` prints it — the watchdog reads that output', () => {
    const home = tmpDir('freeze-status-')
    const file = join(home, 'freeze')
    writeFileSync(file, '')
    const out = execFileSync('bun', ['orchestrator/src/cli.ts', 'status'], {
      encoding: 'utf8', env: { ...process.env, FLEET_HOME: home, ...at(file) },
    })
    expect(out.split('\n')).toContain(releaseFreezeStatusLine(checkReleaseFreeze(at(file))))
  })
})
