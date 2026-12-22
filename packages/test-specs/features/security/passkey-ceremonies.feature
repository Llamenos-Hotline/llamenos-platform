@backend @security @webauthn
Feature: Registering and signing in with a passkey
  As a member of a hotline
  I want my passkey to sign me in and nothing else to
  So that a stolen response, a cloned key or a removed account opens no session

  # The passkeys here are real: tests/helpers/software-authenticator.ts answers the
  # server's own options the way a platform authenticator does, and is checked
  # against the W3C WebAuthn test vectors.

  # ─── Success paths ────────────────────────────────────────────────

  Scenario: A member registers a passkey
    Given a member with a passkey labelled "Work laptop"
    Then the member has exactly 1 passkey, labelled "Work laptop"
    And the "webauthnRegistered" audit entry names the member and the passkey

  Scenario: A passkey sign-in opens a session as its owner
    Given a member with a passkey labelled "Work laptop"
    When the member signs in with their passkey
    Then the response status is 200
    And the new session acts as the member
    And the "webauthnLogin" audit entry names the member and the passkey
    And no audit entry carries the session token

  # ─── Nobody is named before the authenticator answers ─────────────

  Scenario: Registration requires a passkey the authenticator can find by itself
    Given a member without a passkey
    When the member asks to register a passkey
    Then the authenticator is required to keep the account with the passkey

  Scenario: Sign-in options name no passkey, whoever is registered
    Given an anonymous caller has asked for sign-in options
    And a member with a passkey labelled "Work laptop"
    When an anonymous caller asks for sign-in options again
    Then both sets of sign-in options name no passkey and differ only in their challenge

  Scenario: A passkey response that names no account is refused
    Given a member with a passkey labelled "Work laptop"
    When the member's passkey signs in without naming an account
    Then the passkey sign-in is refused with status 401
    And the member's open session count is 0

  Scenario: A passkey response that names someone else's account is refused
    Given a member with a passkey labelled "Work laptop"
    When the member's passkey signs in naming another member's account
    Then the passkey sign-in is refused with status 401
    And the member's open session count is 0

  Scenario: A passkey response that names the member's public key is refused
    Given a member with a passkey labelled "Work laptop"
    When the member's passkey signs in naming the member's public key
    Then the passkey sign-in is refused with status 401
    And the member's open session count is 0

  # ─── What the authenticator keeps identifies nobody ───────────────

  Scenario: A member keeps one random user handle
    Given a member without a passkey
    When the member asks to register a passkey twice at once
    And another member asks to register a passkey
    Then the member's two registrations carry the same 32-byte user handle
    And the other member's user handle is different

  Scenario: A registration's user handle is not derived from the member's public key
    Given a member without a passkey
    When the member asks to register a passkey
    And the member's account is removed and created again with the same public key
    And the member asks to register a passkey
    Then the member's two registrations carry different user handles

  Scenario: A passkey is stored under a name that identifies nobody
    Given a member without a passkey
    When the member asks to register a passkey
    Then the passkey's account name identifies nobody

  # ─── A response is good for one challenge, once ───────────────────

  Scenario: A captured passkey sign-in cannot be sent again
    Given a member with a passkey labelled "Work laptop"
    When the member signs in with their passkey
    Then the response status is 200
    When the same passkey response is sent again
    Then the passkey sign-in is refused with status 400
    And the member's open session count is 1

  Scenario: A passkey sign-in challenge expires
    Given a member with a passkey labelled "Work laptop"
    When the member answers a sign-in challenge issued 6 minutes ago
    Then the passkey sign-in is refused with status 400
    And the member's open session count is 0

  Scenario: A passkey response for one challenge does not answer another
    Given a member with a passkey labelled "Work laptop"
    When the member's answer to one sign-in challenge is sent for another
    Then the passkey sign-in is refused with status 401
    And the member's open session count is 0

  Scenario: A registration challenge cannot be used to sign in
    Given a member with a passkey labelled "Work laptop"
    When the member's passkey answers a registration challenge as a sign-in
    Then the passkey sign-in is refused with status 400
    And the member's open session count is 0

  # ─── Only the real key, on the real site, with its owner present ──

  Scenario: A different key cannot sign in under someone's passkey ID
    Given a member with a passkey labelled "Work laptop"
    When a different key signs in under the member's passkey ID
    Then the passkey sign-in is refused with status 401
    And the member's open session count is 0

  Scenario: A cloned passkey that is behind the original is refused
    Given a member with a passkey labelled "Work laptop"
    When the member signs in with their passkey
    Then the response status is 200
    When a copy of the passkey made before that sign-in is used
    Then the passkey sign-in is refused with status 401
    And the member's open session count is 1

  Scenario: A passkey response collected by another site is refused
    Given a member with a passkey labelled "Work laptop"
    When the member's passkey answers the challenge on "https://hotline-login.example"
    Then the passkey sign-in is refused with status 401
    And the member's open session count is 0

  Scenario: A passkey used without verifying its owner is refused
    Given a member with a passkey labelled "Work laptop"
    When the member's passkey signs in without a PIN or biometric check
    Then the passkey sign-in is refused with status 401
    And the member's open session count is 0

  # ─── Accounts and passkeys that are gone ──────────────────────────

  Scenario: A deactivated member cannot sign in with their passkey
    Given a member with a passkey labelled "Work laptop"
    And that member is deactivated
    When the member signs in with their passkey
    Then the passkey sign-in is refused with status 401
    And the member's open session count is 0
    And there is no "webauthnLogin" audit entry for the member

  Scenario: Deactivating a member ends their passkey session
    Given a member with a passkey labelled "Work laptop"
    When the member signs in with their passkey
    Then the response status is 200
    When that member is deactivated
    Then the member's passkey session no longer works
    And the member's open session count is 0

  Scenario: A deleted passkey no longer signs in
    Given a member with a passkey labelled "Work laptop"
    When the member deletes that passkey
    Then the response status is 200
    And the member has no passkeys
    And the "webauthnDeleted" audit entry names the member and the passkey
    When the member signs in with their passkey
    Then the passkey sign-in is refused with status 401
    And the member's open session count is 0

  Scenario: A member cannot delete someone else's passkey
    Given a member with a passkey labelled "Work laptop"
    When another member deletes that passkey
    Then the response status is 404
    And the member has exactly 1 passkey, labelled "Work laptop"
    And there is no "webauthnDeleted" audit entry for the member
    When the member signs in with their passkey
    Then the response status is 200

  # ─── Registration challenges ──────────────────────────────────────

  Scenario: A captured registration cannot be sent again
    Given a member with a passkey labelled "Work laptop"
    When the member deletes that passkey
    And the same registration response is sent again
    Then the passkey registration is refused
    And the member has no passkeys

  Scenario: A registration challenge expires
    Given a member without a passkey
    When the member answers a registration challenge issued 6 minutes ago
    Then the passkey registration is refused
    And the member has no passkeys

  Scenario: A member cannot answer a registration challenge issued to someone else
    Given a member without a passkey
    When the member answers a registration challenge issued to another member
    Then the passkey registration is refused
    And the member has no passkeys

  Scenario: A sign-in challenge cannot be used to register a passkey
    Given a member without a passkey
    When the member answers a sign-in challenge as a registration
    Then the passkey registration is refused
    And the member has no passkeys

  Scenario: A passkey that already belongs to someone cannot be registered again
    Given a member with a passkey labelled "Work laptop"
    When another member registers that same passkey
    Then the passkey registration is refused
    When the member signs in with their passkey
    Then the response status is 200
    And the new session acts as the member

  # ─── Behind the TLS proxy ─────────────────────────────────────────

  Scenario: A passkey works on an instance served over HTTPS by its proxy
    Given the instance is reached over HTTPS through its proxy
    And a member with a passkey labelled "Work laptop"
    When the member signs in with their passkey
    Then the response status is 200
    And the new session acts as the member

  # ─── Lock-out guard (instance-wide setting: serial project) ───────

  @global-setting
  Scenario: An admin cannot delete their last passkey while passkeys are required
    Given an admin with a passkey while passkeys are required for admins
    When the member deletes that passkey
    Then the response status is 409
    And the response error code is "WEBAUTHN_CREDENTIAL_REQUIRED"
    And the member has exactly 1 passkey, labelled "Admin key"
