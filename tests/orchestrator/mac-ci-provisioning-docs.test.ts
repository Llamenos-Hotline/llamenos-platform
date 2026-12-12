import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const REPO = process.cwd()
const runbook = readFileSync(join(REPO, 'docs/runbooks/mac-ci-runner-disk.md'), 'utf8')
const watchdog = readFileSync(join(REPO, 'orchestrator/bin/llamenos-fleet-watchdog'), 'utf8')
const readme = readFileSync(join(REPO, 'orchestrator/README.md'), 'utf8')
const brief = readFileSync(join(REPO, 'orchestrator/systemd/llamenos-fleet-watchdog-brief.md'), 'utf8')

describe('generic Mac CI provisioning contract', () => {
  it('documents registration, security, and both supported storage layouts', () => {
    for (const required of [
      '<mac-ci-host-1>',
      '<runner-account>',
      '<runner-name>',
      '<registration-token>',
      '<owner>/<repo>',
      'self-hosted, macOS, ARM64, ios-e2e',
      'fork',
      'passwordless sudo',
      'process-group',
      'BUN_INSTALL_CACHE_DIR',
      'scripts/ci/mac-rust-toolchain.sh setup',
      'absolute',
      'Internal-only',
      'Split work-volume',
      '12 GiB',
      '5 GiB',
      '7 GiB',
      'launchd',
      'Full Disk Access',
    ]) {
      expect(runbook).toContain(required)
    }
  })

  it('documents the complete provisioning, verification, and recovery command set', () => {
    for (const command of [
      'mac-ci-work-volume.sh status',
      'mac-ci-work-volume.sh create',
      'mac-ci-work-volume.sh attach',
      'mac-ci-work-volume.sh install-agent',
      'mac-ci-work-volume.sh verify',
      'mac-ci-work-volume.sh cutover',
      'mac-ci-work-volume.sh rollback',
      'rollback --discard-missing',
      'mac-ci-work-volume.sh runner-health',
      'mac-ci-work-volume.sh runner-start',
      'mac-runner-disk-guard.sh report',
      'mac-runner-disk-guard.sh install-timer',
      'MAC_CI_WORK_',
      'write paths OK',
      'disk headroom OK',
      'docs/runbooks/mac-ci-runner-rust.md',
    ]) {
      expect(runbook).toContain(command)
    }
    expect(runbook).toContain('one-time')
    expect(runbook).toContain('never')
  })

  it('initializes a fresh runner workspace before discovery-dependent commands', () => {
    const initialize = runbook.indexOf('mkdir -p _work')
    expect(initialize).toBeGreaterThan(-1)
    expect(runbook).toContain('before its first job')
    for (const command of ['runner-health', 'runner-start', 'cutover']) {
      expect(runbook.indexOf(command)).toBeGreaterThan(initialize)
    }
  })

  it('keeps the watchdog, runbook, README, and repair brief on multi-host guard reports', () => {
    for (const text of [runbook, watchdog, readme, brief]) {
      expect(text).toContain('WATCHDOG_MAC_HOSTS')
      expect(text).toContain('WATCHDOG_MAC_REPORT_TIMEOUT')
      expect(text).toContain('WATCHDOG_SSH_CONNECT_TIMEOUT')
      expect(text).toContain('mac-runner-disk-guard.sh report')
      expect(text).not.toContain('WATCHDOG_MAC_WARN_FREE_GIB')
      expect(text).not.toContain('ssh mac df -k /System/Volumes/Data')
    }
    expect(watchdog).toContain('bash -s report')
    expect(runbook).toContain('bash -s report')
    expect(watchdog).not.toContain('MAC_SSH_HOST')
    expect(readme).not.toContain('MAC_SSH_HOST')
    expect(brief).not.toContain('4 GiB below')
  })

  it('uses generic provisioning examples and references scripts that exist', () => {
    for (const placeholder of ['<mac-ci-host-2>', '<scratch-volume>', '<ci-work-volume>']) {
      expect(runbook).toContain(placeholder)
    }
    for (const script of [
      'scripts/ci/mac-ci-work-volume.sh',
      'scripts/ci/mac-runner-disk-guard.sh',
      'scripts/ci/mac-rust-toolchain.sh',
      'docs/runbooks/mac-ci-runner-rust.md',
      'orchestrator/bin/llamenos-fleet-watchdog',
    ]) {
      expect(existsSync(join(REPO, script)), script).toBe(true)
      if (script.endsWith('.sh') || script.endsWith('.md')) expect(runbook).toContain(script)
    }
  })
})
