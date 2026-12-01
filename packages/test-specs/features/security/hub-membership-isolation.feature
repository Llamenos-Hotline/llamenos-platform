@backend @security
Feature: Hub membership is the isolation boundary
  Hub membership decides what a person can see and do in a hub. A role held
  anywhere else — in another hub, or as a global role that is not
  super-admin — grants nothing inside a hub the person does not belong to.

  Regression coverage for #1044 (a hub admin could list every user on the
  server, with phone numbers) and #1037 (invites granted a global role, so an
  invited volunteer could act in every hub and removal did not revoke access).

  Background:
    Given hub "A" and hub "B" exist
    # Redeeming makes her a pending member; the admin's device signs her in (#3133).
    And "Vera" is a volunteer invited to and registered in hub "A"
    And "Hugo" is an admin of hub "B" only

  Scenario: A hub admin's user list contains only that hub's members
    When "Hugo" lists the members of hub "B"
    Then the response status should be 200
    And the user list does not include "Vera"
    And no listed user carries a role assignment for hub "A"

  Scenario: A hub admin cannot fetch another hub's member by pubkey
    When "Hugo" fetches "Vera" through hub "B"
    Then the response status should be 404


  Scenario: An invite admits the invitee to its own hub only
    Then "Vera" holds a role assignment for hub "A" only
    And "Vera" can list the notes of hub "A"
    And "Vera" is refused the notes, active calls, conversations and records of hub "B"

  Scenario: Removing a volunteer from a hub revokes their access to it
    Given "Vera" can list the notes of hub "A"
    When the admin removes "Vera" from hub "A"
    Then "Vera" is refused the notes, active calls, conversations and records of hub "A"

  Scenario: A global role that is not super-admin grants nothing inside a hub
    Given "Gloria" holds the global hub-admin role and no hub membership
    Then "Gloria" is refused the users of hub "A"
    And "Gloria" is refused the notes, active calls, conversations and records of hub "A"
    And "Gloria" cannot add herself to hub "A"

  Scenario: Invites that grant hub roles cannot be issued outside a hub
    When the admin creates a volunteer invite without a hub
    Then the response status should be 400

  # #1700: a request naming a pubkey that was never enrolled used to be
  # answered with an unlogged 500. Membership is now a signed link on the hub's
  # chain (#3133), which holds identities, not accounts: granting a pubkey that
  # has not registered is a valid link, revoking it likewise, and no account
  # appears for it.
  Scenario: A role link may name a never-registered pubkey, and creates no account
    When the admin grants a role in hub "A" to a never-registered pubkey
    Then the response status should be 201
    When the admin revokes it again
    Then the response status should be 201
    And no account exists for the never-registered pubkey

  # The grant to a never-registered pubkey is valid, so its grantee may register
  # afterwards. The server's role cache — member lists, reader sets, routing,
  # its own permission guards — must then follow the chain that already lists
  # them, by whichever path the account is created (#3133).
  Scenario: A role granted before its grantee registers is theirs once they redeem an invite
    Given "Nadia" holds a key pair and no account
    And the admin grants "Nadia" the hub-admin role in hub "A"
    When "Nadia" redeems a hub-admin invite to hub "A"
    Then the member list of hub "A" shows "Nadia" holding the hub-admin role
    When "Nadia" lists the members of hub "A"
    Then the response status should be 200

  Scenario: A role granted before its grantee registers is theirs once an operator creates their account
    Given "Omar" holds a key pair and no account
    And the admin grants "Omar" the hub-admin role in hub "A"
    When the admin creates an account for "Omar" in hub "A"
    Then the member list of hub "A" shows "Omar" holding the hub-admin role
    When "Omar" lists the members of hub "A"
    Then the response status should be 200

  # A hub nobody can sign a role link for is stranded, so the chain refuses the
  # link that would leave it so — answered as the declared `chain_last_admin`
  # 409, never as a 500 from a response its route did not declare (#3133).
  Scenario: The only admin of a hub cannot revoke their own role
    When the only admin of a hub of their own revokes their role there
    Then the response status should be 409
    And the response error code is "chain_last_admin"
    And that hub's chain is unchanged
