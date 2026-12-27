import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { describeRoute, resolver } from 'hono-openapi'
import { validator } from '../openapi/validator'
import type { AppEnv } from '../types'
import { requirePermission, checkPermission } from '../middleware/permission-guard'
import { authErrors, notFoundError } from '../openapi/helpers'
import { hubOnly, pathHubId } from '../lib/hub-scope'
import { audit } from '../services/audit'
import {
  MAX_SEGMENT_CIPHERTEXT_BYTES,
  completeSealedFileBodySchema,
  initSealedFileBodySchema,
  putSegmentResponseSchema,
  sealedFileResponseSchema,
} from '@protocol/schemas/sealed-files'
import { okResponseSchema } from '@protocol/schemas/common'
import { ServiceError } from '../services/service-error'

/**
 * v2 files (#3245, files spec #3007 §4), mounted under /hubs/:hubId/files beside
 * the format-1 routes. The file's hub is the path hub (#3008), and a file's
 * readers are the parent's, never a per-file list: a caller reads a file only as
 * a member of a group its parent declares.
 */
const sealedFiles = new Hono<AppEnv>()
sealedFiles.use('*', hubOnly)

const FILE_ID = /^[0-9a-f]{32}$/
/** A canonical non-negative integer only: "01" and "1abc" would name segment 1 by two URLs. */
const INDEX = /^(0|[1-9][0-9]{0,8})$/

function fileIdOf(c: { req: { param(name: string): string } }): string {
  const id = c.req.param('fileId')
  if (!FILE_ID.test(id)) throw new ServiceError(400, 'A file id is 32 lowercase hex characters')
  return id
}

// Init: the client's file id, the parent, the layout and the two sealed tiers.
sealedFiles.post('/',
  requirePermission('files:upload'),
  describeRoute({
    tags: ['Files'],
    summary: 'Start a sealed file upload',
    responses: {
      201: { description: 'Pending file', content: { 'application/json': { schema: resolver(sealedFileResponseSchema) } } },
      409: { description: 'A file with this id exists' },
      413: { description: 'Over the per-file maximum or the hub quota' },
      ...authErrors,
      400: { ...authErrors[400], description: 'Format-2 files are not enabled on this server (`format_not_enabled`, the default), or the parent, layout, tiers or readers are refused' },
    },
  }),
  validator('json', initSealedFileBodySchema),
  async (c) => {
    const body = c.req.valid('json')
    const hubId = pathHubId(c)
    const services = c.get('services')
    // Attaching a file to a parent takes the right to add to that parent, as on
    // the format-1 upload route: posting into the conversation, or registering
    // evidence on the case record — not merely `files:upload` somewhere in the hub.
    const permissions = c.get('permissions')
    const { parent } = body
    if (parent.kind === 'conversation') {
      const conv = await services.conversations.getByIdForHub(parent.conversationId, hubId)
      if (!checkPermission(permissions, 'conversations:send-any') && conv.assignedTo !== c.get('pubkey')) {
        return c.json({ error: 'Forbidden' }, 403)
      }
    } else if (parent.kind === 'case_record' && !checkPermission(permissions, 'evidence:upload')) {
      return c.json({ error: 'Forbidden', required: 'evidence:upload' }, 403)
    }
    const stored = await services.sealedFiles.init(hubId, c.get('pubkey'), body)
    await audit(services.audit, 'fileUploadStarted', c.get('pubkey'), { fileId: body.fileId, segments: body.segments }, undefined, hubId)
    return c.json(await services.sealedFiles.responseFor(stored, c.get('pubkey')), 201)
  },
)

// One segment, raw bytes. The limit is enforced on the stream, before buffering.
sealedFiles.put('/:fileId/segments/:index',
  requirePermission('files:upload'),
  describeRoute({
    tags: ['Files'],
    summary: 'Upload one sealed segment (idempotent)',
    responses: {
      200: { description: 'Stored', content: { 'application/json': { schema: resolver(putSegmentResponseSchema) } } },
      409: { description: 'A different segment is already stored at this index, or the upload is not pending' },
      413: { description: 'Segment larger than 1 MiB + 16 bytes' },
      ...authErrors,
      ...notFoundError,
    },
  }),
  bodyLimit({
    maxSize: MAX_SEGMENT_CIPHERTEXT_BYTES,
    onError: (c) => c.json({ error: 'Segment too large' }, 413),
  }),
  async (c) => {
    const index = c.req.param('index')
    if (!INDEX.test(index)) return c.json({ error: 'Invalid segment index' }, 400)
    const bytes = new Uint8Array(await c.req.arrayBuffer())
    const r = await c.get('services').sealedFiles.putSegment(pathHubId(c), fileIdOf(c), c.get('pubkey'), Number(index), bytes)
    return c.json({ index: Number(index), ...r })
  },
)

// Complete: compare-and-set on `pending`; the crate computes the root and verifies the signature.
sealedFiles.post('/:fileId/complete',
  requirePermission('files:upload'),
  describeRoute({
    tags: ['Files'],
    summary: 'Complete a sealed file upload',
    responses: {
      200: { description: 'Complete file', content: { 'application/json': { schema: resolver(sealedFileResponseSchema) } } },
      409: { description: 'Segments missing, or the upload is not pending' },
      ...authErrors,
      ...notFoundError,
    },
  }),
  validator('json', completeSealedFileBodySchema),
  async (c) => {
    const hubId = pathHubId(c)
    const services = c.get('services')
    const stored = await services.sealedFiles.complete(hubId, fileIdOf(c), c.get('pubkey'), c.get('devicePubkey'), c.req.valid('json').signature)
    await audit(services.audit, 'fileUploaded', c.get('pubkey'), { fileId: stored.row.id }, undefined, hubId)
    return c.json(await services.sealedFiles.responseFor(stored, c.get('pubkey')))
  },
)

// The row and its headers. Only a reader of the parent sees it.
sealedFiles.get('/:fileId',
  describeRoute({
    tags: ['Files'],
    summary: 'Get a sealed file (its clear row and sealed tiers)',
    responses: {
      200: { description: 'The file', content: { 'application/json': { schema: resolver(sealedFileResponseSchema) } } },
      ...authErrors,
      ...notFoundError,
    },
  }),
  async (c) => {
    const services = c.get('services')
    const stored = await services.sealedFiles.find(pathHubId(c), fileIdOf(c))
    // A caller outside the parent's readers is told the file does not exist.
    if (!(await services.sealedFiles.callerReads(stored.row, c.get('pubkey')))) return c.json({ error: 'File not found' }, 404)
    return c.json(await services.sealedFiles.responseFor(stored, c.get('pubkey')))
  },
)

// One segment's ciphertext, by index. Range reads fetch only the segments that cover the range.
sealedFiles.get('/:fileId/segments/:index',
  describeRoute({
    tags: ['Files'],
    summary: 'Download one sealed segment',
    responses: {
      200: { description: 'The segment ciphertext' },
      ...authErrors,
      ...notFoundError,
    },
  }),
  async (c) => {
    const index = c.req.param('index')
    if (!INDEX.test(index)) return c.json({ error: 'Invalid segment index' }, 400)
    const services = c.get('services')
    const hubId = pathHubId(c)
    const fileId = fileIdOf(c)
    const stored = await services.sealedFiles.find(hubId, fileId)
    if (!(await services.sealedFiles.callerReads(stored.row, c.get('pubkey')))) return c.json({ error: 'File not found' }, 404)
    const obj = await services.sealedFiles.readSegment(hubId, fileId, Number(index))
    return new Response(obj.body, {
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(obj.size),
        'Cache-Control': 'private, no-cache',
      },
    })
  },
)

// Delete: blobs first, then the row. The uploader while pending; a files manager at any time.
sealedFiles.delete('/:fileId',
  describeRoute({
    tags: ['Files'],
    summary: 'Delete a sealed file and its segments',
    responses: {
      200: { description: 'Deleted', content: { 'application/json': { schema: resolver(okResponseSchema) } } },
      409: { description: 'The uploader\'s upload completed since it was read: only a files manager deletes it now' },
      ...authErrors,
      ...notFoundError,
    },
  }),
  async (c) => {
    const services = c.get('services')
    const hubId = pathHubId(c)
    const fileId = fileIdOf(c)
    const stored = await services.sealedFiles.find(hubId, fileId)
    const manager = checkPermission(c.get('permissions'), 'files:manage-all')
    const own = stored.row.uploadedBy === c.get('pubkey') && stored.row.status === 'pending'
    if (!own && !manager) return c.json({ error: 'Forbidden' }, 403)
    // The uploader's right rests on the row being `pending`: the delete is a
    // compare-and-set on it, so an upload that completed since the read is kept.
    if (!(await services.sealedFiles.deleteFile(hubId, fileId, manager ? undefined : 'pending'))) {
      if (manager) throw new ServiceError(404, 'File not found')
      throw new ServiceError(409, 'The upload is not pending', 'upload_not_pending')
    }
    await audit(services.audit, 'fileDeleted', c.get('pubkey'), { fileId }, undefined, hubId)
    return c.json({ ok: true })
  },
)

export default sealedFiles
