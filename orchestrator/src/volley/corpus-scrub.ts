/**
 * The bench corpus scrub. The corpus is committed and replayed through
 * outside engines, so it must carry no host or runtime layout, session link,
 * person, or quoted review verdict. A body or brief that hits a refused
 * pattern is redacted line by line: the offending lines become one
 * `REDACTED_LINE` and the rest of the text stays, so the experts can still
 * check the PR against what it claims. (A body that describes the defect
 * itself is withheld whole, by the operator's decision, not by this scrub.)
 */

/** One refused shape per entry, each matched against a single line. */
export const CORPUS_REFUSED: readonly RegExp[] = [
  /\/home\/\w/, /\/Users\/\w/, /\.llamenos-fleet/, /llamenos-fleet-runtime/, /llamenos_wt_/, /llamenos-dev-postgres/, /llamenos-tmux/,
  /claude\.ai\/code/, /session_0/, /\bVERDICT: (?:PASS|FAIL)/, /crypto-security-reviewer/, /mac-mini/, /\/media\//, /\/tmp\/claude/,
  /systemd --user/, /\.volta\//, /\.bun\/bin/, /(?:localhost|127\.0\.0\.1):\d+/, /compose project/, /rhonda/,
  /\breview\b[^\n]{0,20}\b(?:FAIL|PASS)\b/, /\b(?:FAIL|PASS)\b[^\n]{0,10}\bverdicts?\b/,
]

/** The header of a process table (`ps` / `top` output); its rows follow it. */
const PROCESS_TABLE_HEADER = /^\s*PID\b.*\bCMD\b/

export const REDACTED_LINE = '[redacted: host/review detail]'

export function isRefusedLine(line: string): boolean {
  return PROCESS_TABLE_HEADER.test(line) || CORPUS_REFUSED.some((re) => re.test(line))
}

const FENCE = /^\s*(?:```|~~~)/

/**
 * Replaces every refused line with one `REDACTED_LINE` per run of adjacent
 * refused lines. A refused line inside a code fence takes the whole fence with
 * it (command output rarely survives half-removed), and a process table takes
 * the rows under its header.
 */
export function redactRefused(text: string): string {
  const lines = text.split('\n')
  const drop = new Array<boolean>(lines.length).fill(false)
  let fenceStart = -1
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    if (FENCE.test(line)) {
      if (fenceStart < 0) fenceStart = i
      else {
        if (drop.slice(fenceStart, i + 1).some(Boolean)) drop.fill(true, fenceStart, i + 1)
        fenceStart = -1
      }
      continue
    }
    if (!isRefusedLine(line)) continue
    drop[i] = true
    if (PROCESS_TABLE_HEADER.test(line)) {
      for (let j = i + 1; j < lines.length && (lines[j] ?? '').trim() !== ''; j++) drop[j] = true
    }
  }
  // An unclosed fence: the rest of the text is the fence.
  if (fenceStart >= 0 && drop.slice(fenceStart).some(Boolean)) drop.fill(true, fenceStart)

  const out: string[] = []
  lines.forEach((line, i) => {
    if (!drop[i]) out.push(line)
    else if (out[out.length - 1] !== REDACTED_LINE) out.push(REDACTED_LINE)
  })
  return out.join('\n')
}
