@desktop
Feature: WebRTC & Call Preference Settings
  As an admin
  I want to configure WebRTC calling and call preferences
  So that volunteers can take calls directly in the browser

  Background:
    Given I am logged in as an admin

  # --- Volunteer Settings: Call Preference ---

  Scenario: Call preference section is visible in volunteer settings
    When I navigate to the "Settings" page
    And I expand the "Call Preference" section
    Then I should see "Phone Only"
    And I should see "Browser Only"
    And I should see "Phone + Browser"

  Scenario: Phone only is selected by default
    When I navigate to the "Settings" page
    And I expand the "Call Preference" section
    Then the "Phone Only" option should be selected

  Scenario: Browser and both options are disabled when in-app calling is not available
    When I navigate to the "Settings" page
    And I expand the "Call Preference" section
    Then I should see a message that in-app calling is not available
    And the "Browser Only" option should be disabled
    And the "Phone + Browser" option should be disabled

  Scenario: Deep link to call-preference section auto-expands it
    When I navigate to "/settings?section=call-preference"
    Then I should see "Phone Only"

  # --- Hub Settings: no provider-WebRTC configuration (#3441) ---

  # In-app audio runs over our own SIP edge (#1147), not a provider browser SDK.
  # The WebRTC switch and the Twilio/SignalWire API key, secret and TwiML App SID
  # it asked for are gone: the platform never used that secret, and the switch
  # told admins volunteers could answer in the browser through the provider.
  Scenario Outline: No WebRTC configuration is offered for any provider
    When I navigate to the "Hub Settings" page
    And I expand the "Telephony Provider" section
    And I switch the provider to "<provider>"
    Then the WebRTC toggle should not be offered
    And I should not see "WebRTC Configuration"
    And I should not see "API Key SID"
    And I should not see "API Key Secret"
    And I should not see "TwiML App SID"

    Examples:
      | provider   |
      | twilio     |
      | signalwire |
      | vonage     |
      | asterisk   |

  # Only our own Asterisk can feed the SIP edge. Every vendor cloud rings
  # volunteers' phones (issue #728).
  Scenario: A provider that rings phones only is marked as carrying no in-app audio
    When I navigate to the "Hub Settings" page
    And I expand the "Telephony Provider" section
    And I switch the provider to "vonage"
    Then the in-app audio notice should mark "vonage" as "unsupported"

  Scenario: Asterisk is marked as carrying in-app audio
    When I navigate to the "Hub Settings" page
    And I expand the "Telephony Provider" section
    And I switch the provider to "asterisk"
    Then the in-app audio notice should mark "asterisk" as "supported"

  # --- initWebRtc honesty (issue #1741) ---

  # No browser audio client SDK is installed anywhere in this repo, so
  # initWebRtc() must never land in `error` (a failed load of an undeclared
  # dependency) or `ready` (nothing to carry the audio). A browser/both
  # volunteer must be told calls ring their phone — the PSTN leg carries
  # real audio — instead of a dead-end error badge. This scenario exists
  # because the ones above only check the settings panel: nothing asserted
  # that initWebRtc() reaches an honest state, which is how the unresolvable
  # `@twilio/voice-sdk` import shipped.
  Scenario: Browser-preference volunteer is told calls ring their phone, never an error
    Given a volunteer with call preference "browser" is logged in
    And the configured provider claims in-app audio
    Then the WebRTC status badge should be "unsupported"
    And the WebRTC status badge should not be "error"
    And the WebRTC status badge should not be "ready"
    And the WebRTC status badge should say that calls ring the phone
