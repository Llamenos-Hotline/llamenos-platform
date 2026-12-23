/**
 * Backend steps for security/tag-create-authorization.feature (#3247): the
 * `tags:create` permission, not key possession, refuses a tag. The API halves
 * are shared with the desktop steps (tests/tag-authorization-helpers.ts).
 */
import { Given, When, Then, getState, setState } from './fixtures'
import {
  expectMemberListsTags,
  expectNoTagStored,
  expectRefusedForTagCreate,
  memberWithoutTagCreate,
  submitTagAsMember,
  type TagMember,
  type TagSubmission,
} from '../../tag-authorization-helpers'

const STATE_KEY = 'tagAuthorization'

interface TagAuthorizationState {
  member?: TagMember
  submission?: TagSubmission
}

function state(world: Record<string, unknown>): TagAuthorizationState {
  const existing = getState<TagAuthorizationState | undefined>(world, STATE_KEY)
  if (existing) return existing
  const fresh: TagAuthorizationState = {}
  setState(world, STATE_KEY, fresh)
  return fresh
}

function theMember(world: Record<string, unknown>): TagMember {
  const { member } = state(world)
  if (!member) throw new Error('No member: the "a hub member whose role grants viewing tags but not creating them" step did not run')
  return member
}

function theSubmission(world: Record<string, unknown>): TagSubmission {
  const { submission } = state(world)
  if (!submission) throw new Error('No tag was submitted: the "that member submits a tag" step did not run')
  return submission
}

Given('a hub member whose role grants viewing tags but not creating them', async ({ request, world, workerHub }) => {
  state(world).member = await memberWithoutTagCreate(request, workerHub)
})

When('that member submits a tag named {string} sealed to the hub\'s members group', async ({ request, world, workerHub }, label: string) => {
  state(world).submission = await submitTagAsMember(request, workerHub, theMember(world), label)
})

Then('the server should refuse the tag for want of the tag-create permission', async ({ world }) => {
  expectRefusedForTagCreate(theSubmission(world))
})

Then('the hub admin reading the hub\'s tags through the API should find no tag named {string}', async ({ request, world, workerHub }, slug: string) => {
  // The slug the step names is the one the member submitted.
  if (theSubmission(world).slug !== slug) throw new Error(`The scenario submitted "${theSubmission(world).slug}", not "${slug}"`)
  await expectNoTagStored(request, workerHub, slug)
})

Then('the member can still list the hub\'s tags', async ({ request, world, workerHub }) => {
  await expectMemberListsTags(request, workerHub, theMember(world))
})
