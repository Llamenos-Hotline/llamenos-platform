/**
 * Desktop steps for security/tag-create-authorization.feature (#3247): the
 * `tags:create` permission, not key possession, refuses a tag. The member signs
 * its own request with its key; the API halves are shared with the backend
 * steps (tests/tag-authorization-helpers.ts).
 */
import { Given, When, Then } from '../fixtures'
import {
  expectNoTagStored,
  expectRefusedForTagCreate,
  memberWithoutTagCreate,
  submitTagAsMember,
  type TagMember,
  type TagSubmission,
} from '../../tag-authorization-helpers'

/**
 * The scenario's member and submission. A worker runs one scenario at a time and
 * the Given replaces both, so nothing leaks from one scenario into the next.
 */
let member: TagMember | undefined
let submission: TagSubmission | undefined

function theMember(): TagMember {
  if (!member) throw new Error('No member: the "a hub member whose role grants viewing tags but not creating them" step did not run')
  return member
}

function theSubmission(): TagSubmission {
  if (!submission) throw new Error('No tag was submitted: the "that member submits a tag" step did not run')
  return submission
}

Given('a hub member whose role grants viewing tags but not creating them', async ({ backendRequest, workerHub }) => {
  submission = undefined
  member = await memberWithoutTagCreate(backendRequest, workerHub)
})

When('that member submits a tag named {string} sealed to the hub\'s members group', async ({ backendRequest, workerHub }, label: string) => {
  submission = await submitTagAsMember(backendRequest, workerHub, theMember(), label)
})

Then('the server should refuse the tag for want of the tag-create permission', async () => {
  expectRefusedForTagCreate(theSubmission())
})

Then('the hub admin reading the hub\'s tags through the API should find no tag named {string}', async ({ backendRequest, workerHub }, slug: string) => {
  if (theSubmission().slug !== slug) throw new Error(`The scenario submitted "${theSubmission().slug}", not "${slug}"`)
  await expectNoTagStored(backendRequest, workerHub, slug)
})
