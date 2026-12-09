import { z } from 'zod'
import { setupDraftSchema, setupStepIdSchema } from './settings'

// --- Response schemas ---

/**
 * What `/setup/state` tells the calling admin: whether the deployment is set
 * up, their own saved answers, and where they are. `completedSteps` and
 * `nextStep` are DERIVED on every read from those answers and from the settings
 * the deployment holds (a provider written by anyone counts); neither is stored.
 */
export const setupStateResponseSchema = z.object({
  setupCompleted: z.boolean(),
  /** This admin's saved answers; absent when they have saved none, or setup is complete. */
  draft: setupDraftSchema.optional(),
  /** The steps whose settings are in place, in wizard order. */
  completedSteps: z.array(setupStepIdSchema),
  /** The first step still to do; the last step once the rest are done. */
  nextStep: setupStepIdSchema,
})
export type SetupStateResponse = z.infer<typeof setupStateResponseSchema>

export const connectionTestResponseSchema = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
})
export type ConnectionTestResponse = z.infer<typeof connectionTestResponseSchema>

// --- Input schemas ---

export const testSignalBodySchema = z.object({
  bridgeUrl: z.string().min(1, 'Bridge URL is required'),
  bridgeApiKey: z.string().optional(),
})
export type TestSignalBody = z.input<typeof testSignalBodySchema>

export const testWhatsAppBodySchema = z.object({
  phoneNumberId: z.string().min(1, 'Phone Number ID is required'),
  accessToken: z.string().min(1, 'Access Token is required'),
})
export type TestWhatsAppBody = z.input<typeof testWhatsAppBodySchema>

// --- Signal Registration ---

export const signalRegisterBodySchema = z.object({
  bridgeUrl: z.string().min(1, 'Bridge URL is required'),
  bridgeApiKey: z.string().min(1, 'Bridge API key is required'),
  phoneNumber: z.string().min(1, 'Phone number is required'),
  useVoice: z.boolean().optional().default(false),
  captcha: z.string().optional(),
})
export type SignalRegisterBody = z.input<typeof signalRegisterBodySchema>

export const signalVerifyBodySchema = z.object({
  bridgeUrl: z.string().min(1, 'Bridge URL is required'),
  bridgeApiKey: z.string().min(1, 'Bridge API key is required'),
  phoneNumber: z.string().min(1, 'Phone number is required'),
  verificationCode: z.string().min(1, 'Verification code is required'),
})
export type SignalVerifyBody = z.input<typeof signalVerifyBodySchema>

export const signalUnregisterBodySchema = z.object({
  bridgeUrl: z.string().min(1, 'Bridge URL is required'),
  bridgeApiKey: z.string().min(1, 'Bridge API key is required'),
  registeredNumber: z.string().min(1, 'Registered number is required'),
})
export type SignalUnregisterBody = z.input<typeof signalUnregisterBodySchema>

export const signalRegistrationResponseSchema = z.object({
  step: z.enum(['idle', 'pending_verification', 'verified', 'failed']),
  number: z.string().optional(),
  error: z.string().optional(),
  bridgeUrl: z.string().optional(),
  startedAt: z.string().optional(),
})

export type SignalRegistrationState = z.infer<typeof signalRegistrationResponseSchema>

export const signalAccountInfoResponseSchema = z.object({
  registered: z.boolean(),
  number: z.string(),
  uuid: z.string().optional(),
  devices: z.array(z.object({
    id: z.number(),
    name: z.string().optional(),
  })).optional(),
  error: z.string().optional(),
})

export type SignalAccountInfo = z.infer<typeof signalAccountInfoResponseSchema>
