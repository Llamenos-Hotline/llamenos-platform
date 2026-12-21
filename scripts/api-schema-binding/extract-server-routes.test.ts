// @suite: repo
/**
 * extract-server-routes.test.ts — a route that imports its schema under a local name
 * (`import { fooSchema as bar }`) must be reported under the EXPORTED name.
 *
 * The protocol schema index keys on exported names, so a route recorded as validating
 * `bar` looks like it validates a schema with no type alias, and every client call bound
 * to the real `Foo` alias reads as MISMATCHED (#3164 — the simulated-telephony/-messaging
 * routes alias every schema they import).
 *
 * Mutation check: dropping `canonicalSchema(...)` from the direct-route and entity-router
 * paths in extract-server-routes.ts makes both tests fail.
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseRouteFile } from './extract-server-routes'
import { tmpDir, cleanupTmpDirs } from '../../tests/helpers/tmp'

afterAll(cleanupTmpDirs)

const dir = tmpDir('extract-server-routes-')
afterAll(() => rmSync(dir, { recursive: true, force: true }))

function routesOf(name: string, source: string) {
  const file = join(dir, `${name}.ts`)
  writeFileSync(file, source)
  return parseRouteFile(file).varRoutes.get('r') ?? []
}

describe('parseRouteFile — schema identifiers imported under a local name', () => {
  test('a direct route reports the exported name for body and response schemas', () => {
    const [route] = routesOf('direct', `
      import { Hono } from 'hono'
      import { describeRoute, resolver } from 'hono-openapi'
      import { validator } from '../openapi/validator'
      import { createFooBodySchema as bodySchema, fooResponseSchema as resSchema, plainSchema } from '@protocol/schemas/foo'
      const r = new Hono()
      r.post('/foo',
        describeRoute({ responses: {
          200: { content: { 'application/json': { schema: resolver(resSchema) } } },
          400: { content: { 'application/json': { schema: resolver(plainSchema) } } },
        } }),
        validator('json', bodySchema),
        async c => c.json({}))
      export default r
    `)
    expect(route?.bodySchema).toBe('createFooBodySchema')
    expect(route?.responses).toEqual([
      { status: '200', schema: 'fooResponseSchema' },
      { status: '400', schema: 'plainSchema' },
    ])
  })

  test('a createEntityRouter config reports the exported names', () => {
    const routes = routesOf('entity', `
      import { createEntityRouter } from '../lib/entity-router'
      import { fooListSchema as listS, fooSchema as itemS, createFooSchema as createS } from '@protocol/schemas/foo'
      const r = createEntityRouter({ listResponseSchema: listS, itemResponseSchema: itemS, createBodySchema: createS })
      export default r
    `)
    const post = routes.find(route => route.method === 'post')
    expect(routes.find(route => route.method === 'get' && route.localPath === '/')?.responses).toEqual([{ status: '200', schema: 'fooListSchema' }])
    expect(post?.bodySchema).toBe('createFooSchema')
    expect(post?.responses).toEqual([{ status: '201', schema: 'fooSchema' }])
  })
})
