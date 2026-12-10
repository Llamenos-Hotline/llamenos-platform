/**
 * Relay event types for the Llamenos WebSocket relay.
 */

/** Decrypted event content with type discriminator */
export interface LlamenosEvent {
  type: string
  [key: string]: unknown
}

/** Call ring notification */
export interface CallRingEvent extends LlamenosEvent {
  type: 'call:ring'
  callId: string
  startedAt: string
}

/** Call answered notification */
export interface CallAnsweredEvent extends LlamenosEvent {
  type: 'call:answered'
  callId: string
  volunteerPubkey: string
}

/** Call ended notification */
export interface CallEndedEvent extends LlamenosEvent {
  type: 'call:ended'
  callId: string
}

/** Call update (status change) */
export interface CallUpdateEvent extends LlamenosEvent {
  type: 'call:update'
  callId: string
  status: string
  answeredBy?: string
}

/** Voicemail notification */
export interface VoicemailEvent extends LlamenosEvent {
  type: 'voicemail:new'
  callId: string
  startedAt: string
}

/** Presence summary (all hub members) */
export interface PresenceSummaryEvent extends LlamenosEvent {
  type: 'presence:summary'
  hasAvailable: boolean
}

/** Presence detail (admins only) */
export interface PresenceDetailEvent extends LlamenosEvent {
  type: 'presence:detail'
  available: number
  onCall: number
  total: number
}

/** New conversation message */
export interface MessageNewEvent extends LlamenosEvent {
  type: 'message:new'
  conversationId: string
  channelType: string
  /**
   * Present, and true, when the message was written to a report: it is
   * format 1 and sealed to its author and admins only, so an admin client
   * re-wraps it for the report's assignee (PROTOCOL.md §2.4.1).
   */
  report?: true
}

/** Conversation assigned */
export interface ConversationAssignedEvent extends LlamenosEvent {
  type: 'conversation:assigned'
  conversationId: string
  assignedTo: string
  /**
   * Present, and true, when the assigned conversation is a report: its
   * messages are format 1, and an admin client re-wraps them for the assignee
   * (`report-assignee-rewrap.ts`, PROTOCOL.md §2.4.1). Absent for a thread.
   */
  report?: true
}

/**
 * A conversation's thread key moved to a new generation (#2961 §2.7): a first
 * open, a claim, a transfer or a rotation of a reader group. Rides
 * `KIND_CONVERSATION_ASSIGNED`. An open thread re-reads its keys and messages.
 * Names the thread and generation only — never key material.
 */
export interface ConversationThreadKeyEvent extends LlamenosEvent {
  type: 'conversation:thread-key'
  conversationId: string
  gen: number
}

/** Conversation closed */
export interface ConversationClosedEvent extends LlamenosEvent {
  type: 'conversation:closed'
  conversationId: string
}

/** New conversation */
export interface ConversationNewEvent extends LlamenosEvent {
  type: 'conversation:new'
  conversationId: string
}

/** Message delivery status update */
export interface MessageStatusEvent extends LlamenosEvent {
  type: 'message:status'
  conversationId: string
  messageId: string
  status: string
}

/** Volunteer clocked in */
export interface ShiftClockInEvent extends LlamenosEvent {
  type: 'shift:clockIn'
  pubkey: string
}

/** Volunteer clocked out */
export interface ShiftClockOutEvent extends LlamenosEvent {
  type: 'shift:clockOut'
  pubkey: string
}

/** Shift override created */
export interface ShiftOverrideCreatedEvent extends LlamenosEvent {
  type: 'shift:overrideCreated'
  overrideId: string
}

/** Shift join/leave request received */
export interface ShiftRequestReceivedEvent extends LlamenosEvent {
  type: 'shift:requestReceived'
  requestId: string
  shiftId: string
  requestType: 'join' | 'leave'
}

/** Shift join/leave request reviewed */
export interface ShiftRequestReviewedEvent extends LlamenosEvent {
  type: 'shift:requestReviewed'
  requestId: string
  status: 'approved' | 'denied'
}

/**
 * A hub incident opened, updated or closed (`KIND_HUB_INCIDENT`, B-INCIDENTS).
 *
 * A DOORBELL, never content. The wire payload is `{incidentId, state}` and
 * nothing else — the relay fans it out to every hub member — so it carries no
 * `type`; the relay connection validates it against the protocol schema and
 * gives it this client-side discriminator. Nothing may be rendered from it: a
 * subscriber re-reads the permission-filtered `GET /hubs/:hubId/incidents`.
 */
export interface HubIncidentChangedEvent extends LlamenosEvent {
  type: 'hub:incident'
  incidentId: string
  state: 'opened' | 'updated' | 'closed'
}

/**
 * A hub's authority chain gained a link, or grants were stored for it
 * (`KIND_HUB_KEYS`, #2961). A DOORBELL: the wire payload is `{change}` only,
 * validated against the protocol schema and given this discriminator here. A
 * subscriber re-verifies that hub's chain, which re-adopts this device's grants.
 */
export interface HubKeysChangedEvent extends LlamenosEvent {
  type: 'hub:keys'
  change: 'chain' | 'grants'
}

/** Relay connection state */
export type RelayState = 'disconnected' | 'connecting' | 'connected' | 'authenticating'

/** Event handler type — receives the decrypted event content */
export type RelayEventHandler = (kind: number, content: LlamenosEvent, hubId: string) => void
