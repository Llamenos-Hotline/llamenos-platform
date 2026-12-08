/**
 * Limits of GitHub's PR file listings. A leaf module with no imports, so a CI
 * gate can share it without loading the fleet.
 */

/**
 * `gh pr view --json files` (and `gh pr list`) returns at most this many files
 * — the GraphQL connection's first page. On a larger PR the list is silently
 * truncated: #3247 (394 files) reads back 100, so every decision made from it
 * (the impact tier, which reviewer profiles run, which files a salvaged verdict
 * says were not reached, which migrations the PR claims) would be made from a
 * quarter of the diff.
 */
export const GH_PR_FILES_PAGE_CAP = 100
