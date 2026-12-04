/** Token counts for one engine run, in the four buckets both vendors bill by. */
export interface Usage {
  input: number
  cacheRead: number
  cacheWrite: number
  output: number
}

export const ZERO_USAGE: Usage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    input: a.input + b.input,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    output: a.output + b.output,
  }
}

/** Prices every bucket in uncached-input tokens: cache reads bill at a tenth,
 *  cache writes at 1.25x, output at face value. One scalar to compare runs by. */
export function uncachedEquivalent(u: Usage): number {
  return u.input + u.output + 0.1 * u.cacheRead + 1.25 * u.cacheWrite
}

/** The skill a pack path names (`<pack>/skills/<name>/SKILL.md`), or undefined. */
export function skillName(path: string): string | undefined {
  return /\/skills\/([^/]+)\/SKILL\.md$/.exec(path)?.[1]
}
