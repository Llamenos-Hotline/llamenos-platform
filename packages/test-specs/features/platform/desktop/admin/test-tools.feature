@desktop
Feature: Admin Test tools
  As an admin running a test instance
  I want to simulate calls and messages from inside the app
  So that testers can exercise the hotline with no phone number, curl or shell

  # The section is offered only where the server allows simulation (`devSurfacesEnabled`, which
  # refuses ENVIRONMENT=production before reading any flag). The API behaviour is pinned by the
  # @backend scenarios in simulated-telephony.feature and simulated-messaging.feature; these
  # scenarios drive the same routes through the screen an admin actually uses.

  Background:
    Given I am logged in as an admin

  Scenario: The Test tools section is offered on a test instance
    When I navigate to the admin "test-tools" section
    Then I should see the Test tools calls and messages panels

  Scenario: An admin turns the simulated phone provider off and on
    Given the simulated phone provider is on for the active hub
    When I navigate to the admin "test-tools" section
    And I turn the simulated phone provider off
    Then the Test tools result of kind "provider" should be recorded
    And the simulated phone provider switch should be off
    When I turn the simulated phone provider on
    Then the simulated phone provider switch should be on

  @smoke
  Scenario: An admin simulates a call that an on-shift volunteer answers and takes a note on
    Given a volunteer is on shift in the active hub
    And the simulated phone provider is on for the active hub
    When I navigate to the admin "test-tools" section
    And I simulate an incoming call from the Test tools section
    Then the Test tools result of kind "call" should be recorded
    When the on-shift volunteer answers the simulated call
    And the on-shift volunteer takes a note on the simulated call
    Then the simulated call should have a note

  Scenario: The caller hangs up before anyone answers
    Given a volunteer is on shift in the active hub
    And the simulated phone provider is on for the active hub
    When I navigate to the admin "test-tools" section
    And I simulate an incoming call from the Test tools section
    And the simulated caller hangs up from the Test tools section
    Then the Test tools result of kind "hangup" should be recorded

  Scenario: The caller leaves a voicemail
    Given a volunteer is on shift in the active hub
    And the simulated phone provider is on for the active hub
    When I navigate to the admin "test-tools" section
    And I simulate an incoming call from the Test tools section
    And the simulated caller leaves a voicemail from the Test tools section
    Then the Test tools result of kind "voicemail" should be recorded

  Scenario: An admin simulates an inbound message and an on-shift volunteer claims it
    Given a volunteer is on shift in the active hub
    When I navigate to the admin "test-tools" section
    And I simulate an inbound "whatsapp" message from the Test tools section
    Then the Test tools result of kind "message" should be recorded
    When the on-shift volunteer claims the simulated conversation
    Then the simulated conversation should be active
