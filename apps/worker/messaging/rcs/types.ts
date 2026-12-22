/**
 * Google RCS Business Messaging (RBM) API types.
 * Based on https://developers.google.com/business-communications/rcs-business-messaging/reference/rest
 */

// Webhook requests from Google RBM
// https://developers.google.com/business-communications/rcs-business-messaging/guides/integrate/webhooks

/** Sent once, when the webhook URL is saved in the developer console. */
export interface RBMSetupRequest {
  /** The token entered beside the URL, which also keys every delivery's signature. */
  clientToken: string
  /** To be returned as the response body. */
  secret: string
}

/** Every delivery: a Pub/Sub push whose `data` is base64 JSON of a UserMessage or a UserEvent. */
export interface RBMDelivery {
  message: { data: string }
  subscription?: string
}

export interface RBMUserMessage {
  senderPhoneNumber: string   // E.164
  messageId: string
  sendTime: string
  agentId: string
  text?: string
  userFile?: {
    payload: {
      mimeType: string
      fileSizeBytes: number
      fileUri: string
      fileName: string
    }
  }
  location?: {
    latitude: number
    longitude: number
  }
  suggestionResponse?: {
    postbackData: string
    text: string
    type: 'REPLY' | 'ACTION'
  }
}

export interface RBMUserEvent {
  senderPhoneNumber: string
  eventType: 'DELIVERED' | 'READ' | 'IS_TYPING'
  eventId: string
  /** The message delivered or read. */
  messageId?: string
  sendTime: string
  agentId: string
}

// Outbound message types
export interface RBMSendMessageRequest {
  contentMessage: RBMContentMessage
}

export interface RBMContentMessage {
  text?: string
  contentInfo?: {
    fileUrl: string
    thumbnailUrl?: string
    forceRefresh?: boolean
  }
  richCard?: RBMRichCard
  suggestions?: RBMSuggestion[]
}

export interface RBMRichCard {
  standaloneCard?: {
    cardOrientation: 'HORIZONTAL' | 'VERTICAL'
    thumbnailImageAlignment?: 'LEFT' | 'RIGHT'
    cardContent: RBMCardContent
  }
  carouselCard?: {
    cardWidth: 'SMALL' | 'MEDIUM'
    cardContents: RBMCardContent[]
  }
}

export interface RBMCardContent {
  title?: string
  description?: string
  media?: {
    height: 'SHORT' | 'MEDIUM' | 'TALL'
    contentInfo: {
      fileUrl: string
      thumbnailUrl?: string
      forceRefresh?: boolean
    }
  }
  suggestions?: RBMSuggestion[]
}

export interface RBMSuggestion {
  reply?: {
    text: string
    postbackData: string
  }
  action?: {
    text: string
    postbackData: string
    dialAction?: { phoneNumber: string }
    openUrlAction?: { url: string }
    shareLocationAction?: Record<string, never>
  }
}

// OAuth2 token response
export interface GoogleOAuthTokenResponse {
  access_token: string
  expires_in: number
  token_type: string
}

// Service account key
export interface GoogleServiceAccountKey {
  type: 'service_account'
  project_id: string
  private_key_id: string
  private_key: string
  client_email: string
  client_id: string
  auth_uri: string
  token_uri: string
  auth_provider_x509_cert_url: string
  client_x509_cert_url: string
}

// RBM API response
export interface RBMApiResponse {
  name?: string
  error?: {
    code: number
    message: string
    status: string
  }
}

export interface RBMCapabilityResponse {
  features?: string[]
  supported?: boolean
}
