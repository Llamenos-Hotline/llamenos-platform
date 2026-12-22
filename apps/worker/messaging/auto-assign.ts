import type { Env } from '../types'
import type { MessagingChannelType } from '@shared/types'
import { KIND_CONVERSATION_ASSIGNED } from '@shared/event-kinds'
import { canClaimChannel, permissionGranted, resolveHubPermissions } from '@shared/permissions'
import { publishEvent } from '../lib/ws-events'
import { createLogger } from '../lib/logger'
import type { Services } from '../services'

const logger = createLogger('messaging')

/** What auto-assignment reads and writes, and nothing else. */
export type AutoAssignServices = {
  messagingConfig: Pick<Services['messagingConfig'], 'getMessagingConfig'>
  shifts: Pick<Services['shifts'], 'getCurrentVolunteers'>
  identity: Pick<Services['identity'], 'listUserFacts'>
  roles: Pick<Services['roles'], 'getRoles'>
  conversations: Pick<Services['conversations'], 'getAllVolunteerLoads' | 'claim' | 'threadHolders'>
}

/**
 * Try to auto-assign a new conversation to an available volunteer.
 * This runs in background via backgroundTask() to not delay webhook response.
 *
 * Only someone the claim would accept is a candidate (#2961): a claimed thread is
 * read through the assignee's user group, and `claim()` refuses an assignee whose
 * devices cannot have its current epoch, or who is no admin on a channel only
 * admins read (Telegram). Without that filter such a person never
 * receives a conversation, stays at load 0, and wins the least-loaded choice every
 * time — so every conversation stalls in the waiting queue behind a refused claim.
 */
export async function tryAutoAssign(
  services: AutoAssignServices,
  env: Env,
  conversationId: string,
  channelType: MessagingChannelType,
  hubId: string,
): Promise<void> {
  try {
    // 1. Check if auto-assign is enabled
    const messagingConfig = await services.messagingConfig.getMessagingConfig()
    if (!messagingConfig?.autoAssign) return

    const maxConcurrent = messagingConfig.maxConcurrentPerUser || 3

    // 2. Get the conversation's hub's on-shift volunteers
    const onShiftPubkeys = await services.shifts.getCurrentVolunteers(hubId)
    if (onShiftPubkeys.length === 0) return

    // 3. Get user details to filter by channel capability. No seal is opened to
    // choose an assignee (#2181): a row whose name or number will not open
    // cannot stop this conversation being assigned.
    const { users: allUsers } = await services.identity.listUserFacts()
    const { roles: roleDefs } = await services.roles.getRoles()
    // The assignee must be able to claim conversations in the conversation's
    // hub — a volunteer removed from the hub may linger in its shift roster (#1037)
    // — and on its channel, by the rule the claim route applies: whoever may not
    // claim it could not read what it holds (#2961).
    const canClaimHere = (v: (typeof allUsers)[number]) => {
      const permissions = resolveHubPermissions(v.roles, v.hubRoles ?? [], roleDefs, hubId)
      return permissionGranted(permissions, 'conversations:claim') && canClaimChannel(permissions, channelType)
    }
    const onShiftVolunteers = allUsers.filter(v =>
      onShiftPubkeys.includes(v.pubkey) &&
      v.active &&
      !v.onBreak &&
      v.messagingEnabled !== false &&
      canClaimHere(v)
    )

    // Filter by channel capability
    const eligibleVolunteers = onShiftVolunteers.filter(v => {
      // If no channels specified, volunteer can handle all
      if (!v.supportedMessagingChannels || v.supportedMessagingChannels.length === 0) {
        return true
      }
      return v.supportedMessagingChannels.includes(channelType)
    })

    if (eligibleVolunteers.length === 0) return

    // 4. Only those the claim accepts: a member whose devices can have their
    // user group's current epoch in this hub, and not erased.
    const holders = await services.conversations.threadHolders(hubId, channelType, eligibleVolunteers.map(v => v.pubkey))
    if (holders.length === 0) {
      // Said, not swallowed: the conversation waits for a manual claim, and an
      // admin reading the log learns why nobody on shift received it.
      logger.warn('Auto-assignment left a conversation waiting: no eligible on-shift volunteer can hold its thread yet (each must open the app once in this hub)', {
        conversationId,
        hubId,
        eligible: eligibleVolunteers.length,
      })
      return
    }

    // 5. Load is counted per PERSON, across every hub they belong to — on purpose.
    // `maxConcurrentPerUser` lives on the deployment-wide messaging config and caps
    // how many conversations one volunteer is holding at once, which is a limit on
    // that person's attention, not on one hub's queue: a volunteer at the cap in
    // hub A has no spare capacity for hub B. Only the count leaves the service, so
    // no other hub's conversation is disclosed here (#2395).
    const loads = await services.conversations.getAllVolunteerLoads()

    // 6. Find least-loaded volunteer under max capacity
    let bestCandidate: string | null = null
    let lowestLoad = Infinity

    for (const pubkey of holders) {
      const currentLoad = loads[pubkey] || 0
      if (currentLoad < maxConcurrent && currentLoad < lowestLoad) {
        lowestLoad = currentLoad
        bestCandidate = pubkey
      }
    }

    if (!bestCandidate) return // All volunteers at capacity

    // 7. Auto-assign the conversation via service
    await services.conversations.claim(conversationId, bestCandidate)

    // Publish assignment to the conversation's hub — clients subscribe per hub
    publishEvent(env, KIND_CONVERSATION_ASSIGNED, {
      type: 'conversation:assigned',
      conversationId,
      assignedTo: bestCandidate,
      autoAssigned: true,
    }, hubId)

    logger.info('Auto-assigned conversation', { conversationId, assignedTo: bestCandidate.slice(0, 8) })
  } catch (err) {
    logger.error('Auto-assignment failed', err)
  }
}
