# Revoking a device ends its access on every path at once (#3945): the
# sessions that belong to it — passkey sessions included — the passkeys it
# registered, and its signing key. The member's other devices keep working.
#
# The member here has two registered devices. The phone holds the member's
# signing key: it signs requests, and the passkey it registered signs it in.
# The laptop is a second device with keys of its own and a session of its own.
@backend @security
Feature: Revoking a device ends every session and key it holds
  As a member whose device was lost or seized
  I want revoking it to end its access everywhere, at once
  So that whoever holds it cannot use it, while my other devices keep working

  Background:
    Given a member whose phone and laptop are both registered devices
    And the member has signed in on the phone with a passkey the phone registered
    And the laptop holds a session of its own

  @backend
  Scenario: A revoked device's passkey session is refused on every authenticated route
    When the member revokes the phone from the laptop
    Then the phone's passkey session is refused on every authenticated route
    And the laptop's session still works on every authenticated route

  @backend
  Scenario: A revoked device's signing key no longer authenticates
    When the member revokes the phone from the laptop
    Then requests signed by the phone's key are refused on every authenticated route
    And the laptop's session still works on every authenticated route

  @backend
  Scenario: Signing in with a revoked key gets the same refusal as any other failure
    When the member revokes the phone from the laptop
    And the phone signs in with its key
    Then the sign-in is refused exactly as a sign-in by a key nobody holds is

  @backend
  Scenario: A passkey the revoked device registered cannot sign in again
    When the member revokes the phone from the laptop
    And the phone signs in with its passkey again
    Then that passkey sign-in is refused
    And the member has no passkeys left

  @backend
  Scenario: Revoking the laptop leaves the phone working
    When the member revokes the laptop from the phone
    Then the laptop's session is refused on every authenticated route
    And the phone's passkey session still works on every authenticated route
    And requests signed by the phone's key still work on every authenticated route

  @backend
  Scenario: A revoked device's keys cannot be registered again
    When the member revokes the laptop from the phone
    And the phone registers the laptop's keys as a device
    Then the response status is 409
    And the member's devices are the phone alone

  @backend
  Scenario: Every session records the device it belongs to
    Then the member's session list names the phone for the passkey session and the laptop for the laptop's session
