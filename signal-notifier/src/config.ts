/**
 * One name end to end (#3340). The previous names are NOT read — no fallback, no
 * default — so a deployment still setting one gets nothing from it. Silence is the
 * failure mode this module exists to remove (#3514): with the main token present, a
 * legacy `_PREVIOUS` name just stops authenticating the old token mid-rotation, and
 * nothing names a cause.
 */
export const LEGACY_ENV_RENAMES: Readonly<Record<string, string>> = {
  NOTIFIER_API_KEY: 'SIGNAL_NOTIFIER_BEARER_TOKEN',
  NOTIFIER_API_KEY_PREVIOUS: 'SIGNAL_NOTIFIER_BEARER_TOKEN_PREVIOUS',
}

export interface LegacyName {
  readonly name: string
  readonly renameTo: string
}

/** Legacy names that are set (non-empty) in `env`, in registry order. */
export function legacyNamesSet(env: Readonly<Record<string, string | undefined>>): LegacyName[] {
  return Object.entries(LEGACY_ENV_RENAMES)
    .filter(([name]) => Boolean(env[name]))
    .map(([name, renameTo]) => ({ name, renameTo }))
}

/** `NAME is no longer read: rename it to NEW` for every legacy name set, or '' if none. */
export function legacyNamesNotice(legacy: readonly LegacyName[]): string {
  return legacy.map(({ name, renameTo }) => `${name} is no longer read: rename it to ${renameTo}`).join('; ')
}
