@backend
Feature: Provider Setup PBAC Permission Enforcement
  As a security-conscious admin
  I want provider setup endpoints to enforce PBAC permissions
  So that volunteers cannot access or modify provider configurations

  Scenario: Unauthenticated request to provider configure is rejected
    When I POST to configure provider "twilio" without authentication
    Then the provider setup response is 401

  Scenario: Unauthenticated request to provider status is rejected
    When I GET provider status for "twilio" without authentication
    Then the provider setup response is 401

  Scenario: Unauthenticated request to phone numbers is rejected
    When I GET phone numbers for "twilio" without authentication
    Then the provider setup response is 401

  Scenario: Admin can access provider setup under hub scope
    Given I am a provider setup admin
    And a provider setup hub exists
    When I POST to configure provider "twilio" under that hub
    Then the provider configure response is 200

  Scenario: Hub-scoped configure stores config for that hub
    Given I am a provider setup admin
    And a provider setup hub exists
    When I POST to configure provider "twilio" under that hub
    And I GET the provider status for "twilio" under that hub
    Then the provider status is "connected"

  Scenario: Configure-webhooks requires manage-providers permission
    Given I am a provider setup volunteer
    When I POST to configure webhooks for a number
    Then the provider setup response is 403

  Scenario: Create-sip-trunk requires manage-providers permission
    Given I am a provider setup volunteer
    When I POST to create a SIP trunk
    Then the provider setup response is 403

  # The provider issues SIP credentials or nobody does: the server makes none up (#1333).
  # Writes the instance-wide provider, like the webhooks scenario below (#1071).
  @global-setting
  Scenario: A hosted provider's trunk comes with no generated SIP credentials
    Given I am a provider setup admin
    And provider "twilio" is configured for tests
    When I POST to create a SIP trunk with provider "twilio" and domain "pbx.example.org"
    Then the SIP trunk response is 200
    And the SIP trunk answer names a trunk and no SIP credentials

  Scenario: A provider with no saved configuration holds no SIP trunk
    Given I am a provider setup admin
    And a provider setup hub exists
    When I GET the SIP trunk of provider "twilio" under that hub
    Then the SIP trunk response is 200
    And the SIP trunk status says no trunk is provisioned

  Scenario: Reading the SIP trunk requires view-providers permission
    Given I am a provider setup volunteer
    When I GET the SIP trunk of provider "asterisk" as a volunteer
    Then the SIP trunk response is 403

  # The self-hosted PBX has ONE trunk for every hub, and it routes volunteer ringing, so whoever
  # sets its carrier decides where every volunteer's number goes. A hub's provider permission is
  # not that authority (#1332).
  Scenario: A hub provider administrator cannot provision the self-hosted PBX's trunk
    Given I am a volunteer with telephony:manage-providers permission
    When I POST to create a SIP trunk for the self-hosted PBX
    Then the provider setup response is 403

  # Reading it back names the operator's carrier host and account, so it takes the same authority
  # as writing it (#3580).
  Scenario: A hub provider viewer cannot read the self-hosted PBX's trunk
    Given I am a volunteer with telephony:view-providers permission
    When I GET the SIP trunk of provider "asterisk" as a volunteer
    Then the SIP trunk response is 403

  Scenario: The self-hosted PBX's trunk is not read under a hub, whoever asks
    Given I am a provider setup admin
    And a provider setup hub exists
    When I GET the SIP trunk of provider "asterisk" under that hub
    Then the SIP trunk response is 400

  # Writes the instance-wide provider every hub without its own falls back to (#1071).
  @global-setting
  Scenario: Admin can configure webhooks
    Given I am a provider setup admin
    And provider "twilio" is configured for tests
    When I POST to configure webhooks for number "PN123" with provider "twilio"
    Then the webhooks response is 200
    And the response contains ok=true
