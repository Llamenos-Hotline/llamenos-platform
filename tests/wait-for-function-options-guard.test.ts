// @suite: repo
// `page.waitForFunction(fn, arg, options)`: the options are the THIRD argument.
//
// `page.waitForFunction(fn, { timeout })` hands the object to the page function
// as its argument, and the wait runs on the default timeout (10s locally, 15s
// in CI). `loginAsVolunteer` meant 55s for the platform shim and got 10s, which
// failed `shift-heartbeat.spec.ts:51` two runs in ten (#4073). Every helper had
// copied the same call. This guard fails any test source that passes options
// as the second argument.
import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import ts from 'typescript'

const TESTS = import.meta.dir

const SKIP_DIRS = new Set(['node_modules', 'storage', 'generated', 'playwright-report', 'test-results'])

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) return SKIP_DIRS.has(entry.name) ? [] : sources(full)
    return /\.(ts|tsx)$/.test(entry.name) ? [full] : []
  })
}

const OPTION_NAMES = new Set(['timeout', 'polling'])

/** The 1-based lines of `waitForFunction(fn, { timeout | polling … })` calls: options passed as the page function's argument. */
export function findOptionsPassedAsArgument(fileName: string, source: string): number[] {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true)
  const lines: number[] = []
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'waitForFunction' &&
      node.arguments.length === 2
    ) {
      const arg = node.arguments[1]
      if (ts.isObjectLiteralExpression(arg) && arg.properties.some((p) => p.name !== undefined && ts.isIdentifier(p.name) && OPTION_NAMES.has(p.name.text))) {
        lines.push(file.getLineAndCharacterOfPosition(arg.getStart(file)).line + 1)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return lines
}

describe('waitForFunction options are its third argument (#4073)', () => {
  test('no test source passes { timeout } or { polling } as the page function argument', () => {
    const offenders = sources(TESTS).flatMap((file) =>
      findOptionsPassedAsArgument(file, readFileSync(file, 'utf8')).map((line) => `${relative(TESTS, file)}:${line}`),
    )
    expect(offenders, 'pass the options third: page.waitForFunction(fn, undefined, { timeout })').toEqual([])
  })

  test('the check rejects the defect it was written for, and passes the correct forms', () => {
    expect(findOptionsPassedAsArgument('a.ts', 'await page.waitForFunction(() => !!window.x, { timeout: 5 })')).toEqual([1])
    expect(findOptionsPassedAsArgument('a.ts', 'await page.waitForFunction(\n  () => !!window.x,\n  { polling: 100 },\n)')).toEqual([3])
    expect(findOptionsPassedAsArgument('a.ts', 'await page.waitForFunction(() => !!window.x, undefined, { timeout: 5 })')).toEqual([])
    expect(findOptionsPassedAsArgument('a.ts', 'await page.waitForFunction((id) => window.h === id, hubId, { timeout: 5 })')).toEqual([])
    // A real argument object that happens to be named otherwise is the page function's, as intended.
    expect(findOptionsPassedAsArgument('a.ts', 'await page.waitForFunction(({ id }) => window.h === id, { id: hubId })')).toEqual([])
  })
})
