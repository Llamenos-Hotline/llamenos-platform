# Revoking a device ends its access on every path at once (#3945): the
# sessions that belong to it — passkey sessions included — the passkeys it
# registered, and its keys. The member's other devices keep working.
#
# The member here has two registered devices. The phone holds the member's
# identity signing key: it signs requests, and the passkey it registered signs
# it in. The laptop is a second device with keys of its own, a session of its
# own and a passkey of its own.
#
# Revocation is permanent, so the server refuses to revoke the device that
# holds the account's identity key — until #3051 gives every device its own
# key, that key signs for every linked device — and refuses a device revoking
# itself.

@backend @security
Feature: Revoking a device ends every session and key it holds
  As a member whose device was lost or seized
  I want revoking it to end its access everywhere, at once
  So that whoever holds it cannot use it, while my other devices keep working

  Background:
    Given a member whose phone and laptop are both registered devices
    And the member has signed in on the phone with a passkey the phone registered
    And the laptop holds a session of its own
    And the laptop has signed in with a passkey the laptop registered

  @backend
  Scenario: Revoking the laptop ends its sessions and leaves the phone working
    When the member revokes the laptop from the phone
    Then the laptop's session is refused on every authenticated route
    And the laptop's passkey session is refused on every authenticated route
    And the phone's passkey session still works on every authenticated route
    And requests signed by the phone's key still work on every authenticated route

  @backend
  Scenario: A passkey the revoked device registered cannot sign in again
    When the member revokes the laptop from the phone
    And the laptop signs in with its passkey again
    Then that passkey sign-in is refused
    And the member's only passkey is the phone's

  @backend
  Scenario: A revoked device's keys cannot be registered again
    When the member revokes the laptop from the phone
    And the phone registers the laptop's keys as a device
    Then the response status is 409
    And the member's devices are the phone alone

  @backend
  Scenario: A revoked device's key cannot redeem an invite
    Given an invite to the member's hub exists
    When the member revokes the laptop from the phone
    And the laptop's key redeems the invite
    Then the redemption is refused with the uniform authentication failure

  @backend
  Scenario: The device holding the account's identity key cannot be revoked
    When the member tries to revoke the phone from the laptop
    Then the response status is 409
    And the member's devices are the phone and the laptop
    And requests signed by the phone's key still work on every authenticated route
    And the phone's passkey session still works on every authenticated route

  @backend
  Scenario: A device cannot revoke itself
    When the laptop tries to revoke itself
    Then the response status is 409
    And the member's devices are the phone and the laptop
    And the laptop's session still works on every authenticated route

  @backend
  Scenario: Every session records the device it belongs to
    Then the member's session list names the phone for the phone's passkey session and the laptop for both of the laptop's sessions
