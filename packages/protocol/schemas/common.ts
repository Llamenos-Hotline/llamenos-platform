import { z } from 'zod'
import { parsePhoneNumberFromString } from 'libphonenumber-js/min'

/** Hex-encoded 32-byte Nostr public key (x-only, 64 hex chars) */
export const pubkeySchema = z.string().regex(/^[0-9a-f]{64}$/, 'Must be a 64-character hex string')

/**
 * Exactly `n` bytes as lowercase hex (spec D2). Uppercase, base64url and any
 * other length are refused, never normalised — the same rule the crate
 * enforces at its boundary (`hpke_envelope::decode_hex_exact`).
 */
export function hexBytes(n: number) {
  return z.string().regex(
    new RegExp(`^[0-9a-f]{${2 * n}}$`),
    `Must be ${n} bytes of lowercase hex (${2 * n} characters)`,
  )
}

/** At least `n` bytes as lowercase hex, even length (spec D2). */
export function hexBytesMin(n: number) {
  return z.string().regex(
    new RegExp(`^(?:[0-9a-f]{2}){${n},}$`),
    `Must be at least ${n} bytes of lowercase hex`,
  )
}

/**
 * Between `min` and `max` bytes as lowercase hex, even length (spec D2). The
 * length bound runs first and stops the parse: an oversized string never
 * reaches the pattern, whose backtracking would cost time — and on V8, stack —
 * in proportion to it.
 */
export function hexBytesBetween(min: number, max: number) {
  return z.string()
    .max(2 * max, { message: `Must be at most ${max} bytes of lowercase hex`, abort: true })
    .regex(new RegExp(`^(?:[0-9a-f]{2}){${min},}$`), `Must be at least ${min} bytes of lowercase hex`)
}

/** The HPKE encapsulated key of the X25519 suite: 32 bytes, lowercase hex. */
export const hpkeEncSchema = hexBytes(32)

/**
 * The KEM sizes of each format's suite (wire spec D16): the row's
 * `crypto_format` selects the suite, so a format-2 shape uses these and never
 * a length range that admits both suites. Pinned to the crate (`kem.rs`) by
 * `apps/worker/__tests__/unit/v2-wire-schemas.test.ts`.
 */
const KEM_SIZES = { 2: { enc: 1120, pk: 1216 } } as const

/** A KEM `enc` of `format`'s suite (X-Wing under format 2: 1120 bytes). */
export function kemEnc(format: keyof typeof KEM_SIZES) {
  return hexBytes(KEM_SIZES[format].enc)
}

/** A KEM public key of `format`'s suite (X-Wing under format 2: 1216 bytes). */
export function kemPk(format: keyof typeof KEM_SIZES) {
  return hexBytes(KEM_SIZES[format].pk)
}

/** A 32-byte key HPKE-wrapped: the key plus the 16-byte AES-GCM tag, lowercase hex. */
export const hpkeKeyWrapCtSchema = hexBytes(48)

/** @deprecated Use hpkeEncSchema — kept only for schema migration references */
export const eciesPubkeySchema = hpkeEncSchema

/** UUID v4 */
export const uuidSchema = z.uuid()

/**
 * IANA time zone identifier (`America/New_York`, `Europe/Berlin`, `UTC`).
 *
 * Validated against the runtime's own tz database via `Intl.DateTimeFormat`,
 * the same facility that later evaluates it — so a value this accepts is a value
 * the shift roster can compute a wall-clock time in. A fixed UTC offset is NOT a
 * time zone: it is wrong for half the year wherever DST applies.
 */
export const ianaTimezoneSchema = z
  .string()
  .min(1)
  .max(64)
  .refine(
    (tz) => {
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: tz })
        return true
      } catch {
        return false
      }
    },
    'Must be an IANA time zone identifier (e.g. America/New_York)',
  )

/** The zone a hub gets when none is given — and what every pre-existing hub was implicitly evaluated in. */
export const DEFAULT_HUB_TIMEZONE = 'UTC'

/** E.164 phone number */
export const e164PhoneSchema = z.string().regex(/^\+\d{7,15}$/, 'Must be E.164 format (+XXXXXXXXXXX)')

/**
 * Whether `phone` is an E.164 number a carrier could route: `+`, a real country
 * calling code and a national number of a length that country allows (#2192).
 *
 * "Possible", not "valid": reserved and test ranges (the 555 block) are
 * legitimate DIDs on a private PBX, so the public numbering plan's allocation is
 * not a requirement. What it refuses is a number whose length no number of its
 * country calling code has, and an unassigned or malformed country code
 * (`+9995550133`, `+05555550133`, `+1555000000`).
 *
 * Its limit, pinned by `dialable-phone-schema.test.ts`: it does NOT tell that
 * the digits belong to the country the caller meant. `+5555550133` (Brazil, a
 * possible length) is accepted, and so is `+10555550133`, whose national number
 * no NANP area code can start with. A national-format number read as another
 * country's international one (`(555) 555-0133` → `+5555550133`, #2192) is
 * therefore stopped where the text is READ — the phone field reads it in the
 * deployment's default country (#3563) — and not by this check. It also cannot
 * tell a mobile from a landline; that remains the admin's to confirm.
 */
export function isDialablePhone(phone: string): boolean {
  if (!/^\+[1-9]\d{6,14}$/.test(phone)) return false
  return parsePhoneNumberFromString(phone)?.isPossible() === true
}

/**
 * The number the organisation will ring a user on: E.164 and dialable. Every
 * surface that stores a user's or invitee's phone declares this, so a
 * malformed number is refused at the boundary, never stored and dialled.
 */
export const dialablePhoneSchema = z
  .string()
  .max(20)
  .refine(isDialablePhone, 'Must be a dialable E.164 number (+ country code, then the national number)')

/** Pagination parameters — bounded and defaulted */
export const paginationSchema = z.object({
  page: z.coerce.number().int().min(1).max(10000).optional().default(1),
  limit: z.coerce.number().int().min(1).max(200).optional().default(50),
})

/** Cursor-based pagination */
export const cursorPaginationSchema = z.object({
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).optional().default(50),
})

/** ISO 8601 date string */
export const isoDateSchema = z.iso.datetime().or(
  z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be YYYY-MM-DD format')
)

/** Standard error response envelope */
export const errorResponseSchema = z.object({
  error: z.string(),
  /** Machine-readable error code clients branch on (e.g. WEBAUTHN_REQUIRED) */
  code: z.string().optional(),
  details: z.array(z.object({
    field: z.string(),
    message: z.string(),
    code: z.string().optional(),
  })).optional(),
  requestId: z.string().optional(),
})

export type ErrorResponse = z.infer<typeof errorResponseSchema>

/**
 * The `code` of every refusal a hub's restore hold makes (#3729 rule 7), with
 * HTTP 423: a new hub link (only replays are taken), a sign-in or hub request
 * by a member who does not manage roles (the chain routes stay open), and the
 * re-wrap pass. A client shows the hold; it never retries the same request
 * until the hold is lifted or lapses.
 */
export const RESTORE_HOLD_CODE = 'restore_hold' as const

/** The one value of `code` a restore-hold refusal carries — a named type so mobile codegen names it. */
export const restoreHoldCodeSchema = z.enum([RESTORE_HOLD_CODE])

/** `errorResponseSchema` narrowed to a restore-hold refusal; its `code` is mandatory. */
export const restoreHoldResponseSchema = z.object({
  error: z.string(),
  code: restoreHoldCodeSchema,
})

/**
 * The machine-readable `code` of the one answer that means "this hub does not
 * exist" (#2872). It is what a client may act on by forgetting the hub; the
 * `error` prose beside it is for people and may be reworded or translated freely.
 *
 * Only a lookup of the hub row by its id that finds nothing may carry it. A 403
 * (you cannot see this hub), a 404 for something inside a hub, and an update that
 * matched no rows all lack it — and a client must require status 404 AND this code,
 * so an authorization change can never be read as the hub being gone.
 */
export const HUB_NOT_FOUND_CODE = 'HUB_NOT_FOUND' as const

/** The one value of `code` that means the hub is gone — a named type so mobile codegen names it. */
export const hubNotFoundCodeSchema = z.enum([HUB_NOT_FOUND_CODE])

/** `errorResponseSchema` narrowed to the hub-is-gone answer; its `code` is mandatory. */
export const hubNotFoundResponseSchema = errorResponseSchema.extend({
  code: hubNotFoundCodeSchema,
})
export type HubNotFoundResponse = z.infer<typeof hubNotFoundResponseSchema>

/**
 * The machine-readable `code` of the answer that means "the server could not check
 * your credentials" (#2173): the session store, nonce store or user table was
 * unreachable, so nothing is known about the caller. It travels with `503` and a
 * `Retry-After`, and it states that the request was refused BEFORE any handler
 * ran — so a client may retry it whatever its method, a write included, without
 * the risk of doing it twice. A plain 503 (a handler failing part-way through) does
 * not carry it, and a non-idempotent request is not retried on one.
 *
 * It is never an answer to "your credentials are wrong": that stays the uniform
 * `401`, and only a `401` may end a session.
 */
export const AUTH_UNAVAILABLE_CODE = 'AUTH_UNAVAILABLE' as const

/** The one value of `code` that means the auth backend was unreachable — a named type so mobile codegen names it. */
export const authUnavailableCodeSchema = z.enum([AUTH_UNAVAILABLE_CODE])

/** `errorResponseSchema` narrowed to the auth-backend-unavailable answer; its `code` is mandatory. */
export const authUnavailableResponseSchema = errorResponseSchema.extend({
  code: authUnavailableCodeSchema,
})
export type AuthUnavailableResponse = z.infer<typeof authUnavailableResponseSchema>

/** Paginated response metadata — used across domains */
export const paginatedMeta = {
  total: z.number(),
  page: z.number(),
  limit: z.number(),
}

/** Generic success response */
export const okResponseSchema = z.object({ ok: z.boolean() })
export type OkResponse = z.infer<typeof okResponseSchema>

/**
 * The one HPKE envelope (spec D1): `{enc, ct}`, lowercase hex, no `v` and no
 * `labelId` — the label is the shape's, supplied by the crate. This is a 32-byte
 * key wrap, so `ct` is exactly 48 bytes.
 */
export const keyEnvelopeSchema = z.object({
  enc: hpkeEncSchema,
  ct: hpkeKeyWrapCtSchema,
})

/** A key envelope addressed to one reader — used across notes, messages, files. */
export const recipientEnvelopeSchema = z.object({
  pubkey: pubkeySchema,
  enc: hpkeEncSchema,
  ct: hpkeKeyWrapCtSchema,
})

/** File key envelope — used for file uploads */
export const fileKeyEnvelopeSchema = z.object({
  pubkey: pubkeySchema,
  enc: hpkeEncSchema,
  ct: hpkeKeyWrapCtSchema,
})

/**
 * An AES-256-GCM content ciphertext as the crate packs it: lowercase hex of
 * `nonce(12) ‖ ct ‖ tag(16)`, so at least 28 bytes (spec D2).
 */
const sealedMetadataHexSchema = hexBytesMin(28).max(4096)

/** Encrypted metadata entry — used for file uploads */
export const encryptedMetadataEntrySchema = z.object({
  pubkey: z.string().min(1),
  encryptedContent: sealedMetadataHexSchema,
  enc: hpkeEncSchema,
  ct: hpkeKeyWrapCtSchema,
})

// --- Inferred types (canonical source of truth for envelope types) ---

/** HPKE-wrapped symmetric key for one recipient. */
export type RecipientEnvelope = z.infer<typeof recipientEnvelopeSchema>

/** The one HPKE envelope: `{enc, ct}` (spec D1). */
export type KeyEnvelope = z.infer<typeof keyEnvelopeSchema>

/** @deprecated Use RecipientEnvelope instead. */
export type RecipientKeyEnvelope = RecipientEnvelope

/** HPKE-wrapped file encryption key for one recipient. */
export type FileKeyEnvelope = z.infer<typeof fileKeyEnvelopeSchema>

/**
 * `dialablePhoneSchema`, or the empty string — the way an update clears the
 * number it holds. An update omits the key to leave the number alone; `''` is
 * the one explicit "ring nothing", never a malformed number.
 */
export const dialablePhoneOrEmptySchema = dialablePhoneSchema.or(z.literal(''))
