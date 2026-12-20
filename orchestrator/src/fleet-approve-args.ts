/**
 * Argument parsing for `scripts/fleet-approve.ts` (#3868).
 *
 *   <pr>                          approve / request-changes / refuse
 *   --check <pr>                  evaluate only
 *   --check --head <sha> <pr>     …and refuse unless <sha> is the live head
 *   --head <sha> <pr>             the same binding on the writing mode
 *
 * Flags and the PR number may come in any order. Anything else — an unknown
 * flag, a `--head` with no value, a second PR number, no PR number — is a usage
 * error, never a guess: this script writes a code-owner review.
 */
export interface FleetApproveArgs {
  readonly pr: number
  readonly check: boolean
  readonly expectedHead: string | undefined
}

export function parseFleetApproveArgs(argv: readonly string[]): FleetApproveArgs | undefined {
  let check = false
  let expectedHead: string | undefined
  let pr: number | undefined
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? ''
    if (a === '--check') {
      check = true
    } else if (a === '--head') {
      const value = argv[++i]
      if (value === undefined || value.startsWith('--') || expectedHead !== undefined) return undefined
      expectedHead = value
    } else if (/^\d+$/.test(a)) {
      const n = Number(a)
      if (pr !== undefined || !Number.isSafeInteger(n) || n < 1) return undefined
      pr = n
    } else {
      return undefined
    }
  }
  return pr === undefined ? undefined : { pr, check, expectedHead }
}
