@backend @security @crypto
Feature: Group key lifecycle (format 2)
  As the encryption system
  I want each hub group's epoch granted to every member device and rotated on departure
  So that only current members can open what the hub seals after they leave

  # The hub key is gone (#2961): hub vocabulary is sealed to the hub's `members`
  # group. Every epoch is fresh randomness made by an admin's device, named on the
  # hub chain by a signed group_epoch link, and granted per device (§2.8). The
  # steps play the admin client's jobs with the real crate keyring.

  # ── Distribution ─────────────────────────────────────────────────

  Scenario: The members epoch is granted to every member device
    Given a hub with 3 members: "Alice", "Bob", and "Carol"
    When the admin's device creates the hub's groups and grants their epochs
    Then "Alice" should hold the members epoch
    And "Bob" should hold the members epoch
    And "Carol" should hold the members epoch
    And each member should hold a grant of their own

  # ── Revocation on removal ────────────────────────────────────────

  Scenario: A removed member cannot open what is sealed after the rotation
    Given a hub with 3 members: "Alice", "Bob", and "Carol"
    And the admin's device has granted the hub's epochs
    When "Carol" leaves the hub
    Then the members group should be due a rotation
    When the admin's device rotates the members group and grants the new epoch
    Then "Alice" should hold the new members epoch
    And "Carol" should not hold the new members epoch
    When the admin seals a hub value after the rotation
    Then "Alice" should be able to open the hub value
    And "Carol" should not be able to open the hub value

  # Whoever could hold the current epoch counts as departed, not only whoever
  # was a member when it was made: a later joiner is granted it too.
  Scenario: A member who joined after the current epoch is rotated out when removed
    Given a hub with 3 members: "Alice", "Bob", and "Carol"
    And the admin's device has granted the hub's epochs
    When "Dave" joins the hub
    And the admin's device grants the pending epochs
    Then "Dave" should hold the members epoch
    When "Dave" leaves the hub
    Then the members group should be due a rotation naming "Dave"
    When the admin's device rotates the members group and grants the new epoch
    Then "Alice" should hold the new members epoch
    And "Dave" should not hold the new members epoch
    When the admin seals a hub value after the rotation
    Then "Alice" should be able to open the hub value
    And "Dave" should not be able to open the hub value

  # Deleting the rows covers a grant the member's device never fetched; the
  # rotation above covers what is sealed afterwards. Both are needed.
  Scenario: A member removed while offline has no grant left on the server
    Given a hub with 3 members: "Alice", "Bob", and "Carol"
    And the admin's device creates the hub's groups and grants their epochs
    And the server holds a grant for "Carol" that no device of theirs has adopted
    When "Carol" leaves the hub
    Then the server should hold no grant addressed to "Carol"'s devices
    And the audit log should not mark "Carol"'s removal as erasure-driven

  Scenario: A remaining member still opens what was sealed before the rotation
    Given a hub with 3 members: "Alice", "Bob", and "Carol"
    And the admin's device has granted the hub's epochs
    And the admin seals a hub value before any rotation
    When "Carol" leaves the hub
    And the admin's device rotates the members group and grants the new epoch
    Then "Alice" should be able to open the hub value

  # Erasure signs no chain link, so the admin's device takes the erased member
  # off the chain before anything can rotate (#2961 Model 3).
  Scenario: An erased member cannot open what is sealed after the rotation
    Given a hub with 3 members: "Alice", "Bob", and "Carol"
    And the admin's device has granted the hub's epochs
    When the admin erases "Carol"'s account
    And the admin's device signs the erased members out of the hub
    Then the audit log should mark "Carol"'s removal as erasure-driven, naming the signing device
    And the members group should be due a rotation
    When the admin's device rotates the members group and grants the new epoch
    Then "Alice" should hold the new members epoch
    When the admin seals a hub value after the rotation
    Then "Alice" should be able to open the hub value
    And "Carol" should not be able to open the hub value

  # ── A remaining member's second device ──────────────────────────
  # The gate's second half (#2961): a device the member links later is granted
  # every epoch the member is entitled to, old ones included, by the admin's
  # pending-grant job, and opens everything. No client links a device until
  # K-E (#2975), so this runs at the crate and server tier; the real-client
  # positive case is a #2975 acceptance criterion (planning ruling on #2961).
  # tests/group-key-gate.spec.ts holds, on the desktop client, the property
  # that never flips: a device key the hub chain never admitted is refused.

  Scenario: A remaining member's second device opens what was sealed before and after a rotation
    Given a hub with 3 members: "Alice", "Bob", and "Carol"
    And the admin's device has granted the hub's epochs
    And the admin seals a hub value before any rotation
    When "Carol" leaves the hub
    And the admin's device rotates the members group and grants the new epoch
    And the admin seals a hub value after the rotation
    And "Alice" links a second device
    And the admin's device grants the pending epochs
    Then "Alice"'s second device should hold every members epoch
    And "Alice"'s second device should open every hub value sealed in this scenario

  # ── Auth guards ──────────────────────────────────────────────────

  Scenario: Unauthenticated request for grants returns 401
    Given a hub exists with a member "Alice"
    When an unauthenticated client requests the hub's grants
    Then the grants response status should be 401

  Scenario: Non-member cannot read a hub's grants
    Given a hub exists with a member "Alice"
    And a volunteer "Eve" who is not a hub member
    When "Eve" requests the hub's grants
    Then the grants response status should be 403
