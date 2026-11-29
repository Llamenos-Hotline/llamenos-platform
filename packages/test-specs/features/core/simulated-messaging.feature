Feature: Simulated messaging
  A test instance has no SMS, WhatsApp or Signal account, so an admin injects an inbound message
  from a fictional sender with the "Test tools" section. The message travels the real conversation
  path (sealed for the hub's admin readers, filed under the sender's thread, announced on the hub's
  relay) and is then claimed and answered through the ordinary conversation endpoints.

  # Gated like the simulated telephony: the host must satisfy `devSurfacesEnabled`
  # (apps/worker/lib/dev-surfaces.ts), which refuses ENVIRONMENT=production before reading any
  # flag. Unlike the provider switch it reconfigures nothing, so these run in the parallel project.
  # The production refusal is covered by apps/worker/__tests__/unit/routes/simulated-messaging.test.ts,
  # because a live server cannot be flipped into ENVIRONMENT=production.

  @backend @simulated-messaging @messaging
  Scenario: An admin simulates an inbound message and an on-shift volunteer claims it
    Given 1 volunteers are on shift
    When the admin simulates an inbound "whatsapp" message from a new sender saying "Hello, I need to talk to someone."
    Then the response status should be 200
    And the simulated message should have opened a new "whatsapp" conversation
    And the simulated conversation status should be "waiting"
    And the hub audit log should contain a "messageSimulated" entry
    When volunteer 0 claims the simulated conversation
    Then the simulated conversation status should be "active"

  @backend @simulated-messaging @messaging
  Scenario: A second message from the same sender joins the open conversation
    Given 1 volunteers are on shift
    When the admin simulates an inbound "sms" message from a new sender saying "Are you there?"
    And the admin simulates another inbound "sms" message from the same sender saying "Hello?"
    Then the response status should be 200
    And the simulated message should have joined the existing conversation

  @backend @simulated-messaging @messaging
  Scenario: A sender is picked for the admin when none is given
    Given 1 volunteers are on shift
    When the admin simulates an inbound "signal" message with no sender saying "Hi"
    Then the response status should be 200
    And the simulated sender should be a fictional 555-01xx number

  @backend @simulated-messaging @messaging @permissions
  Scenario: A volunteer cannot simulate an inbound message
    Given 1 volunteers are on shift
    When volunteer 0 tries to simulate an inbound message
    Then the response status should be 403

  @backend @simulated-messaging @messaging @permissions
  Scenario: An unauthenticated request cannot simulate an inbound message
    Given 1 volunteers are on shift
    When an unauthenticated client tries to simulate an inbound message
    Then the response status should be 401

  @backend @simulated-messaging @messaging
  Scenario: A channel the hub does not know is refused
    Given 1 volunteers are on shift
    When the admin simulates an inbound "carrier-pigeon" message from a new sender saying "Coo"
    Then the response status should be 400
