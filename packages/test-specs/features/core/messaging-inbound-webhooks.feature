@backend @global-setting
Feature: Inbound messaging webhooks
  A provider delivers a text message by calling the hotline's public webhook.
  Only a delivery the provider authenticated is accepted, it lands in the hub the
  webhook URL names, the hub's own readers can open it, and its text is never
  stored in the clear.

  Every delivery here is authenticated the way the channel's webhook route checks
  it: SMS with Twilio's request signature, WhatsApp with Meta's
  X-Hub-Signature-256, Telegram with the secret token header, and Signal and RCS
  with a bearer secret. Messaging config is deployment-wide, hence
  @global-setting.

  Scenario Outline: A signed <channel> message reaches its own hub and only that hub can read it
    Given inbound "<channel>" messaging is configured for the deployment
    And the hub has an admin who can read its messages
    And a second hub has its own admin
    When the provider delivers a signed message "I am not safe at home"
    Then the webhook accepts the message
    And the hub has one "<channel>" conversation
    And the hub admin can decrypt the message "I am not safe at home"
    And the second hub has no conversation and its admin cannot open the message
    And no table stores the text "I am not safe at home"
    When the same sender delivers a signed message "Please call me back"
    Then the webhook accepts the message
    And the hub has one "<channel>" conversation
    And the hub admin can decrypt the message "Please call me back"
    And the conversation holds 2 inbound messages
    And no table stores the text "Please call me back"

    Examples:
      | channel  |
      | sms      |
      | whatsapp |
      | signal   |
      | telegram |
      | rcs      |

  Scenario Outline: A <channel> delivery with <fault> is refused and does not block the genuine one
    Given inbound "<channel>" messaging is configured for the deployment
    And the hub has an admin who can read its messages
    When a delivery of "They followed me here" arrives with <fault>
    Then the webhook refuses it with status 403
    And the hub has no conversation
    And no table stores the text "They followed me here"
    When the provider delivers that message correctly signed
    Then the webhook accepts the message
    And the hub admin can decrypt the message "They followed me here"

    Examples:
      | channel  | fault               |
      | sms      | no signature        |
      | sms      | the wrong secret    |
      | sms      | an altered body     |
      | whatsapp | no signature        |
      | whatsapp | the wrong secret    |
      | whatsapp | an altered body     |
      | signal   | no signature        |
      | signal   | the wrong secret    |
      | telegram | no signature        |
      | telegram | the wrong secret    |
      | rcs      | no signature        |
      | rcs      | the wrong secret    |

  Scenario Outline: A replayed <channel> delivery is acknowledged and stores nothing more
    Given inbound "<channel>" messaging is configured for the deployment
    And the hub has an admin who can read its messages
    When the provider delivers a signed message "Meet me at the usual place"
    And that exact delivery is replayed
    Then the replay is acknowledged without being processed
    And the hub has one "<channel>" conversation
    And the conversation holds 1 inbound messages

    Examples:
      | channel  |
      | sms      |
      | whatsapp |
      | signal   |
      | telegram |
      | rcs      |

  # Twilio signs the URL, and the URL names the hub.
  Scenario: A delivery signed for one hub's webhook is refused at another hub's
    Given inbound "sms" messaging is configured for the deployment
    And the hub has an admin who can read its messages
    And a second hub has its own admin
    When the provider delivers a signed message "Wrong door"
    And that exact delivery is sent to the second hub's webhook
    Then the webhook refuses it with status 403
    And the second hub has no conversation and its admin cannot open the message

  # With no admin device and no escrow key there is nobody to seal to, so the
  # message is refused recoverably: the provider is told to retry, and the retry
  # must be processed once an admin can read.
  Scenario Outline: A <channel> message nobody could read is refused, then accepted on redelivery
    Given inbound "<channel>" messaging is configured for the deployment
    And the message is for a hub whose admin has not registered a device
    When the provider delivers a signed message "Nobody can read this yet"
    Then the webhook refuses it with status 503
    And the refusal tells the provider when to retry
    And the hub has no conversation
    And no table stores the text "Nobody can read this yet"
    When the hub admin registers a device
    And the provider redelivers that exact message
    Then the webhook accepts the message
    And the hub admin can decrypt the message "Nobody can read this yet"
    And no table stores the text "Nobody can read this yet"

    Examples:
      | channel  |
      | sms      |
      | whatsapp |
      | signal   |
      | telegram |
      | rcs      |

  Scenario: WhatsApp webhook verification succeeds with the configured token
    Given inbound "whatsapp" messaging is configured for the deployment
    When Meta verifies the WhatsApp webhook with the configured token
    Then the verification answers with the challenge

  Scenario: WhatsApp webhook verification is refused with a wrong token
    Given inbound "whatsapp" messaging is configured for the deployment
    When Meta verifies the WhatsApp webhook with a wrong token
    Then the verification is refused without echoing the challenge

  # This route is a reachability probe only: it checks no token. Google's RCS
  # webhook handshake is a signed POST, which the server does not implement (#3935).
  Scenario: The RCS webhook address answers a probe and stores nothing
    Given inbound "rcs" messaging is configured for the deployment
    And the hub has an admin who can read its messages
    When the RCS webhook address is probed
    Then the probe is answered
    And the hub has no conversation
