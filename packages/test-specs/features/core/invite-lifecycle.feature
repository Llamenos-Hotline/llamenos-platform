@backend @security
Feature: Invite Lifecycle
  As an admin
  I want to create, validate, and redeem invite codes
  So that only authorized people can join the system

  @backend
  Scenario: Admin creates an invite
    Given I am logged in as an admin
    When the admin creates an invite for "New Volunteer" with phone "+15551234567"
    Then the response status is 201
    And the invite has a valid UUID code
    And the invite has an expiration date

  @backend
  Scenario: Validate a valid invite code
    Given I am logged in as an admin
    And an invite exists for "Val Test" with phone "+15551234568"
    When the invite code is validated
    Then the response status is 200
    And the invite is valid

  @backend
  Scenario: Validate a nonexistent invite code
    When a random UUID is validated as an invite
    Then the response status is 200
    And the invite is not valid with error "not_found"

  @backend
  Scenario: Redeem an invite to register a new user
    Given I am logged in as an admin
    And an invite exists for "Redeemer" with phone "+15551234569"
    When a new user redeems the invite
    Then the response status is 200

  @backend
  Scenario: Redeemed invite cannot be reused
    Given I am logged in as an admin
    And an invite exists for "Single Use" with phone "+15551234570"
    And the invite has been redeemed by a user
    When the invite code is validated
    Then the invite is not valid with error "already_used"

  @backend
  Scenario: Redeeming an invite makes a pending member, whom the admin's device signs in
    # Membership is a signed role_grant on the hub chain (#3133): redemption
    # admits no one directly. Once the admin's device signs the invited bundle
    # the volunteer is a member — in the hub user list, so selectable for a
    # shift or a ring group (#1037).
    Given I am logged in as an admin
    And an invite exists for "Hub Member" with phone "+15551234590"
    And the invite has been redeemed by a user
    Then the redeemed user is pending in the hub, holding no role there
    When the admin's device signs the pending member in
    Then the redeemed user is a member of the hub

  @backend
  Scenario: Signing in a member whose inviter has left rotates the reader group they are first of
    # An admin's approval (`signMemberIn`) rotates, in the same pass, every
    # reader group the grant gives its first member (#4077); left to some admin
    # client's `maintain-groups` backstop, anything sealed or read in between
    # races that job. The chain refuses an invite whose bundle exceeds its
    # inviter (`invite_exceeds_inviter`), so the inviter is in every group the
    # invitee joins, until the inviter leaves. The hub's own admin holds
    # role-hub-admin, which confers every permission a default role does; the
    # group here is of the one hub permission it does not, a recovery custodian's.
    Given a hub of its own admin, with a custodian role whose only holder invites a user to it
    And the invite has been redeemed by a user
    And the inviter leaves the hub, so the custodian group has no member
    When the hub admin's device signs the pending member in
    Then the sign-in rotated the custodian group for its first member
    And no reader group of the hub is due a rotation

  @backend
  Scenario: The pending member's record is the inviter's signature, naming the bundles the inviter chose
    # The server cannot fabricate a pending member or widen one's bundles
    # (#3142): an admin device signs a member in only against a record its
    # inviter signed, which it verifies in the crate against the hub chain.
    Given I am logged in as an admin
    And an invite exists for "Signed Member" with phone "+15551234592"
    And the invite has been redeemed by a user
    Then the redeemed user's pending record is signed by the admin for the volunteer bundle

  @backend
  Scenario: An invite its inviter did not sign is refused
    Given I am logged in as an admin
    When the admin creates an invite carrying no inviter signature
    Then the response status is 400

  @backend
  Scenario: An invite whose roles differ from what the inviter signed is refused
    Given I am logged in as an admin
    When the admin creates an invite for the hub-admin role signed for the volunteer role
    Then the response status is 400
    And the refusal names the code "invite_bad_signature"

  @backend
  Scenario: An invite signed by a device that is not the creator's is refused
    Given I am logged in as an admin
    When the admin creates an invite signed by another key
    Then the response status is 400
    And the refusal names the code "invite_unauthorised_inviter"

  @backend
  Scenario: A pending member, then a member, can read the user chains their hub's chain names
    # Every member device verifies its hub's authority chain before it seals
    # anything there (#3133), which needs each signer's user chain. The server
    # refused those to anyone but a super-admin, so no volunteer could verify a
    # hub and none could write a note. Chains no hub of theirs names stay closed.
    Given I am logged in as an admin
    And an invite exists for "Chain Verifier" with phone "+15551234591"
    And the invite has been redeemed by a user
    Then the redeemed user can read the user chain of everyone the hub's chain names
    When the admin's device signs the pending member in
    Then the redeemed user can read the user chain of everyone the hub's chain names
    And the redeemed user cannot read the user chain of a user no hub of theirs names

  @backend
  Scenario: An existing user redeeming a second invite is admitted, not rejected
    # Being invited again is not an error: the user is pending again, and the
    # admin's device signs them in. It used to answer 409 and admit nobody.
    Given I am logged in as an admin
    And an invite exists for "First Invite" with phone "+15551234580"
    And the invite has been redeemed by a user
    And an invite exists for "Second Invite" with phone "+15551234581"
    When the same user redeems the invite
    Then the response status is 200
    And the redeemed user is pending in the hub, holding no role there
    When the admin's device signs the pending member in
    Then the redeemed user is a member of the hub
    When the invite code is validated
    Then the invite is not valid with error "already_used"

  @backend
  Scenario: Admin can list invites
    Given I am logged in as an admin
    And an invite exists for "List Test" with phone "+15551234571"
    When the admin lists invites
    Then the response status is 200
    And the invite list is not empty

  @backend
  Scenario: Admin can revoke an invite
    Given I am logged in as an admin
    And an invite exists for "Revoke Test" with phone "+15551234572"
    When the admin revokes the invite
    Then the response status is 200
    And the invite code is no longer valid

  @backend
  Scenario: Invite validation is rate limited
    When a client floods invite validation 10 times
    Then at least one response is 429

  # --- The page an https invite link opens in a browser (#2385) ---

  @backend
  Scenario: A valid invite link opened in a browser renders a page that names nothing
    # The link goes to someone who has no app yet, and is seen by link-preview
    # bots and mail providers first. Assert on the BODY — title and meta included.
    Given I am logged in as an admin
    And an invite exists for "Browser Visitor" with phone "+15551234600"
    When the invite link is opened in a browser
    Then the response status is 200
    And the page offers to open the app
    And the page names no organisation, hub, invitee or product

  @backend
  Scenario: An unusable invite link renders the same neutral page whatever the cause
    Given I am logged in as an admin
    And an invite exists for "Used Visitor" with phone "+15551234601"
    And the invite has been redeemed by a user
    When the invite link is opened in a browser
    Then the response status is 404
    And the page says the link cannot be used
    And the page names no organisation, hub, invitee or product
    And a link that was never issued renders exactly the same page

  @backend
  Scenario: The Open in app link on the page round-trips through redemption
    Given I am logged in as an admin
    And an invite exists for "Deep Link" with phone "+15551234602"
    When the invite link is opened in a browser
    And the Open in app link on the page is followed
    Then the browser is sent to the app deep link for the invite
    When a new user redeems the invite from that deep link
    Then the response status is 200

  @backend
  Scenario: The invite page cannot be used to guess invite tokens
    When a client opens 10 invite links in a browser
    Then at least one response is 429

  @backend
  Scenario: Volunteer cannot create invites
    Given a registered volunteer user
    When the volunteer tries to create an invite
    Then the response status is 403
