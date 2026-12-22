@backend @security @auth
Feature: Signing in with a device key
  As a member of a hotline
  I want a sign-in to succeed only when my own device signed it, just now, for this server
  So that nobody can sign in as me with something they copied

  # POST /auth/login answers "is this key a member, and what are they?". It is
  # unauthenticated, so every refusal reads the same: a caller learns nothing
  # about which keys exist or why one was turned away.

  Scenario: A member signs in with a request their device signed
    Given a member of the hotline
    When the member signs in with a fresh signed request
    Then the response status is 200
    And the sign-in answers with the member's roles and nothing else

  Scenario: A captured sign-in request cannot be sent again
    Given a member of the hotline
    When the member signs in with a fresh signed request
    Then the response status is 200
    When the same signed sign-in request is sent again
    Then the sign-in is refused

  Scenario: A sign-in signed by a different key is refused
    Given a member of the hotline
    When someone else's key signs a sign-in request naming the member
    Then the sign-in is refused

  Scenario: A signature made for another endpoint does not sign in
    Given a member of the hotline
    When the member's signature for "/api/auth/me" is sent as a sign-in
    Then the sign-in is refused

  Scenario: A sign-in signed two hours ago is refused
    Given a member of the hotline
    When the member signs in with a request signed 120 minutes ago
    Then the sign-in is refused

  Scenario: A sign-in dated two hours ahead is refused
    Given a member of the hotline
    When the member signs in with a request signed -120 minutes ago
    Then the sign-in is refused

  Scenario: A key that belongs to nobody is refused like a bad signature
    When a key that belongs to nobody signs in
    Then the sign-in is refused

  Scenario: A deactivated member cannot sign in
    Given a member of the hotline
    And an admin deactivates the member
    When the member signs in with a fresh signed request
    Then the sign-in is refused

  Scenario: A reactivated member can sign in again
    Given a member of the hotline
    And an admin deactivates the member
    And an admin reactivates the member
    When the member signs in with a fresh signed request
    Then the response status is 200
    And the sign-in answers with the member's roles and nothing else
