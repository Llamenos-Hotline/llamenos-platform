@backend @security @crypto @recovery
Feature: Proving who is recovering an account
  As a member who lost their device
  I want only me, with enough of my hub's share holders, to be able to recover my account
  So that a stranger can neither take it over nor learn that I am a member

  # Starting a recovery and answering its code are unauthenticated: the caller has
  # no device yet. So the server says the same thing whether or not the person,
  # the contact or the session exists.

  Background:
    Given a hub is available for recovery group tests

  # ─── Starting a recovery ──────────────────────────────────────────
  # @signal: only the signal-notifier sidecar can tell whose contact was typed.

  @signal
  Scenario: A member can start a recovery with the Signal contact they registered
    Given a recovery group is enrolled for the hub
    And a member of the hub who registered the Signal contact "+1 (555) 010-7788"
    When a new device starts a recovery with "+1 555 010 7788"
    Then a recovery is waiting for the member's code
    And the answer is the one a contact nobody registered gets

  @signal
  Scenario: The contact of someone outside the hub starts no recovery
    Given a recovery group is enrolled for the hub
    And someone outside the hub who registered the Signal contact "+1 (555) 010-7799"
    When a new device starts a recovery with "+1 (555) 010-7799"
    Then the answer is the one a contact nobody registered gets
    And no recovery is waiting for that person

  @signal
  Scenario: A deactivated member's contact starts no recovery
    Given a recovery group is enrolled for the hub
    And a member of the hub who registered the Signal contact "+1 (555) 010-7711"
    And the member's account is deactivated
    When a new device starts a recovery with "+1 (555) 010-7711"
    Then the answer is the one a contact nobody registered gets
    And no recovery is waiting for that person

  # ─── Answering the code ───────────────────────────────────────────

  Scenario: The right code verifies the recovery and starts its waiting period
    Given a recovery group is enrolled for the hub
    And a recovery waiting for the member's code
    When the new device enters the right code
    Then the response status is 200
    And the recovery is "verified"
    And the recovery's waiting period of 24 hours has just started

  Scenario: A wrong code leaves the recovery unverified and closed to shares
    Given a recovery group is enrolled for the hub
    And a recovery waiting for the member's code
    When the new device enters a wrong code
    Then the code is refused
    And the recovery is "pending"
    And a share holder cannot submit a share to it

  Scenario: A code works once
    Given a recovery group is enrolled for the hub
    And a recovery waiting for the member's code
    When the new device enters the right code
    Then the response status is 200
    When the new device enters the right code
    Then the code is refused

  Scenario: Five wrong codes end the recovery
    Given a recovery group is enrolled for the hub
    And a recovery waiting for the member's code
    When the new device enters a wrong code 5 times
    And the new device enters the right code
    Then the code is refused
    And the recovery is "expired"

  Scenario: Guessing many codes at once does not buy more guesses
    Given a recovery group is enrolled for the hub
    And a recovery waiting for the member's code
    When 20 wrong codes are entered at the same moment
    And the new device enters the right code
    Then the code is refused

  Scenario: A code entered after the recovery expired is refused
    Given a recovery group is enrolled for the hub
    And a recovery whose code expired
    When the new device enters the right code
    Then the code is refused
    And the recovery is "expired"

  Scenario: Nobody can tell a real recovery from an invented one
    Given a recovery group is enrolled for the hub
    And a recovery waiting for the member's code
    Then a wrong code gets the same answer for that recovery and an invented one
    And completing it gets the same answer for that recovery and an invented one
    And asking for its envelope gets the same answer for that recovery and an invented one

  # ─── Shares arriving ──────────────────────────────────────────────

  Scenario: Shares sent at the same moment always reach the threshold
    Given a recovery group is enrolled with two real contributing holders
    When both holders submit their shares at the same moment, for 25 recoveries
    Then every one of those 25 recoveries is "active" with 2 shares

  Scenario: A holder's share sent again is counted once and not refused
    Given a recovery group is enrolled with two real contributing holders
    When the first holder submits their share 5 times at the same moment
    Then the recovery is left "verified" with 1 share
    When each contributing holder submits their share to the new device
    Then the recovery is left "active" with 2 shares
    When only the first holder submits their share
    Then the recovery is left "active" with 2 shares

  # ─── Completing with the hub's share holders ──────────────────────

  Scenario: Too few shares do not recover an account
    Given a recovery group is enrolled with two real contributing holders
    When only the first holder submits their share
    And the new device completes the recovery naming both holders
    Then the response status is 400
    And no device was added and the envelope stays sealed

  Scenario: One holder named twice does not count as two
    Given a recovery group is enrolled with two real contributing holders
    When each contributing holder submits their share to the new device
    And the new device completes the recovery naming the first holder twice
    Then the response status is 400
    And no device was added to the member's account

  Scenario: Shares given for one member do not recover another
    Given a recovery group is enrolled with two real contributing holders
    When each contributing holder submits their share to the new device
    And the same device tries to recover another member of the hub with those shares
    Then the response status is 400
    And no device was added to the other member's account

  Scenario: A link made for one recovery does not complete another
    Given a recovery group is enrolled with two real contributing holders
    When each contributing holder submits their share to the new device
    And the new device completes the recovery with a link naming a different recovery
    Then the response status is 400
    And no device was added to the member's account

  Scenario: Only the device that asked can complete the recovery
    Given a recovery group is enrolled with two real contributing holders
    When each contributing holder submits their share to the new device
    And a different device signs the completion
    Then the response status is 403
    And no device was added to the member's account

  Scenario: Enough shares do not shorten the waiting period
    Given a recovery group is enrolled with two real contributing holders
    And the recovery's waiting period is still running
    When each contributing holder submits their share to the new device
    And the new device completes the recovery naming both holders
    Then the response status is 403
    And no device was added and the envelope stays sealed

  Scenario: A recovery completes once and is recorded
    Given a recovery group is enrolled with two real contributing holders
    When each contributing holder submits their share to the new device
    And the new device completes the recovery naming both holders
    Then the response status is 200
    And the hub's audit log records the recovery once
    When the new device completes the recovery naming both holders
    Then the response status is 400
    And exactly 1 device was added to the member's account
