@backend @global-setting
Feature: Inbound messaging webhooks
  A provider delivers a text message by calling the hotline's public webhook.
  Only a delivery the provider authenticated is accepted, it lands in the hub its
  channel or receiving number was given to, the hub's own readers can open it,
  and its text is never stored in the clear.

  Every delivery here is authenticated the way its provider builds it: SMS with
  Twilio's request signature, or Vonage's `sig` or signed token, WhatsApp with
  Meta's X-Hub-Signature-256, Telegram with the secret token header, Signal with
  the Basic auth the bridge takes from its webhook URL, and RCS with Google's
  X-Goog-Signature. Messaging config is deployment-wide, hence the
  "global-setting" tag.

  Vonage signs the time it sends a delivery, which is accepted for five minutes
  with sixty seconds of clock skew either way. An RCS event is accepted only for
  the configured agent.

  Only the instance administrator says which hub a message is for: by giving a
  hub the receiving number (SMS, WhatsApp, Signal) or by assigning it the channel
  (Telegram, RCS). The hub a webhook URL names is not read, even where the
  provider signs the URL (Twilio): the signature says where the provider was told
  to send, not whose the message is (#3954). In every scenario "the hub" is the
  hub the channel was given to.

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
      | channel         |
      | sms             |
      | whatsapp        |
      | signal          |
      | telegram        |
      | rcs             |
      | vonage sms      |
      | vonage messages |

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
      | channel         | fault                                  |
      | sms             | no signature                           |
      | sms             | the wrong secret                       |
      | sms             | an altered body                        |
      | whatsapp        | no signature                           |
      | whatsapp        | the wrong secret                       |
      | whatsapp        | an altered body                        |
      | vonage sms      | no signature                           |
      | vonage sms      | the wrong secret                       |
      | vonage sms      | an altered body                        |
      | vonage messages | no signature                           |
      | vonage messages | the wrong secret                       |
      | vonage messages | an altered body                        |
      | signal          | no signature                           |
      | signal          | the wrong secret                       |
      | telegram        | no signature                           |
      | telegram        | the wrong secret                       |
      | rcs             | no signature                           |
      | rcs             | the wrong secret                       |
      | rcs             | an altered body                        |
      | rcs             | an agent other than the configured one |
      | vonage sms      | a signing time ten minutes old         |
      | vonage sms      | a signing time five minutes ahead      |
      | vonage sms      | no signing time                        |
      | vonage messages | a signing time ten minutes old         |
      | vonage messages | a signing time five minutes ahead      |
      | vonage messages | no signing time                        |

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

  Scenario Outline: A <channel> message that could not be stored is stored once when the provider retries
    Given inbound "<channel>" messaging is configured for the deployment
    And the hub has an admin who can read its messages
    When the hub's messages cannot be stored
    And the provider delivers a signed message "I need somewhere to sleep"
    Then the webhook refuses it with status 500
    And the hub has no conversation
    And no table stores the text "I need somewhere to sleep"
    When the hub's messages can be stored again
    And the provider redelivers that exact message
    Then the webhook accepts the message
    And the hub admin can decrypt the message "I need somewhere to sleep"
    And the conversation holds 1 inbound messages
    When that exact delivery is replayed
    Then the replay is acknowledged without being processed
    And the conversation holds 1 inbound messages

    Examples:
      | channel  |
      | sms      |
      | whatsapp |
      | signal   |
      | telegram |
      | rcs      |

  Scenario Outline: One <channel> message delivered several times at the same moment is stored once
    Given inbound "<channel>" messaging is configured for the deployment
    And the hub has an admin who can read its messages
    When the provider delivers one signed message "Are you there" 4 times at the same moment
    Then exactly one copy is processed and the others are acknowledged
    And the hub has one "<channel>" conversation
    And the conversation holds 1 inbound messages

    Examples:
      | channel  |
      | sms      |
      | whatsapp |
      | signal   |
      | telegram |
      | rcs      |

  Scenario: A Signal envelope that carries no message is acknowledged and stores nothing
    Given inbound "signal" messaging is configured for the deployment
    And the hub has an admin who can read its messages
    When the Signal bridge delivers an envelope that carries no message
    Then the webhook accepts the message
    And the hub has no conversation

  Scenario: A message redelivered long after it was stored is not stored again
    Given inbound "telegram" messaging is configured for the deployment
    And the hub has an admin who can read its messages
    When the provider delivers a signed message "Still here"
    And the server no longer remembers that delivery
    And the provider redelivers that exact message
    Then the replay is acknowledged without being processed
    And the hub has one "telegram" conversation
    And the conversation holds 1 inbound messages

  # Telegram numbers messages within each chat, so two people's messages can share an id.
  Scenario: Two people whose Telegram messages share an id both reach the hub
    Given inbound "telegram" messaging is configured for the deployment
    And the hub has an admin who can read its messages
    When the provider delivers a signed message "First person"
    And another person sends "Second person" under the same message id
    Then the webhook accepts the message
    And the hub has 2 conversations with one message each

  # Telegram numbers messages per chat in both directions, so replies to two people
  # can carry the same id, and so can a reply and a later message.
  Scenario: Replies to two Telegram chats that carry the same message id are both stored
    Given inbound "telegram" messaging is configured for the deployment
    And the hub has an admin who can read its messages
    When the provider delivers a signed message "First person"
    And another person sends "Second person" under the same message id
    And the hub admin's reply in each chat is sent as Telegram message 57
    Then each of the 2 conversations holds the reply
    When the same sender delivers "Are you still there" as Telegram message 57
    Then the webhook accepts the message
    And one conversation holds 2 inbound messages and the reply

  # A person writing to the bot privately and in a group it is in sends messages from
  # two chats, each with its own numbering.
  Scenario: One person's Telegram messages with the same id in two chats are both stored
    Given inbound "telegram" messaging is configured for the deployment
    And the hub has an admin who can read its messages
    When the same sender delivers "In private" as Telegram message 57
    And the same sender delivers "In the group" as message 57 of a Telegram group
    Then the webhook accepts the message
    And the hub holds exactly the inbound messages "In private, In the group"
    When the server no longer remembers that delivery
    And the provider redelivers that exact message
    Then the replay is acknowledged without being processed
    And the hub holds exactly the inbound messages "In private, In the group"
    And no table stores the Telegram group's id

  # Meta leaves out a sender's phone number when it cannot share it, and names them by
  # a business-scoped user id alone.
  Scenario: A WhatsApp message with no phone number is stored once under the sender's user id
    Given inbound "whatsapp" messaging is configured for the deployment
    And the hub has an admin who can read its messages
    When Meta delivers the message "No number here" with a user id and no phone number
    Then the webhook accepts the message
    And the hub admin can decrypt the message "No number here"
    When that exact delivery is replayed
    Then the replay is acknowledged without being processed
    When the server no longer remembers that delivery
    And the provider redelivers that exact message
    Then the replay is acknowledged without being processed
    When Meta delivers the message "Me again" with a user id and no phone number
    Then the webhook accepts the message
    And the hub has one "whatsapp" conversation
    And the conversation holds 2 inbound messages
    And no table stores the sender's user id

  Scenario: A batch from two people with no phone number keeps their threads apart
    Given inbound "whatsapp" messaging is configured for the deployment
    And the hub has an admin who can read its messages
    When Meta delivers one webhook batching "First" and "Second" from two user ids with no phone numbers
    Then the webhook accepts the message
    And the hub has 2 conversations with one message each
    And the hub holds exactly the inbound messages "First, Second"

  # Meta can put several messages and statuses in one delivery, under more than one
  # entry, and may group them differently when it retries.
  Scenario: Every message of a batched WhatsApp delivery is stored exactly once
    Given inbound "whatsapp" messaging is configured for the deployment
    And the hub has an admin who can read its messages
    When Meta delivers one webhook batching the messages "First, Second, Third"
    Then the webhook accepts the message
    And the hub holds exactly the inbound messages "First, Second, Third"
    When that exact delivery is replayed
    Then the replay is acknowledged without being processed
    When the server no longer remembers that delivery
    And the provider redelivers that exact message
    Then the replay is acknowledged without being processed
    When Meta redelivers only the message "Second" from that batch
    Then the replay is acknowledged without being processed
    And the hub holds exactly the inbound messages "First, Second, Third"

  Scenario: A batched WhatsApp message that could not be stored is retried without duplicating the others
    Given inbound "whatsapp" messaging is configured for the deployment
    And the hub has an admin who can read its messages
    When the second message the hub stores cannot be written
    And Meta delivers one webhook batching the messages "First, Second, Third"
    Then the webhook refuses it with status 500
    And the hub holds exactly the inbound messages "First, Third"
    When the provider redelivers that exact message
    Then the webhook accepts the message
    And the hub holds exactly the inbound messages "First, Second, Third"
    When that exact delivery is replayed
    Then the replay is acknowledged without being processed
    And the hub holds exactly the inbound messages "First, Second, Third"

  Scenario: Every status of a batched WhatsApp delivery is recorded, beside a new message
    Given inbound "whatsapp" messaging is configured for the deployment
    And the hub has an admin who can read its messages
    When Meta delivers one webhook batching the messages "First, Second"
    And the provider accepts a reply to "First" and a reply to "Second"
    And Meta reports the first reply delivered and the second read, batched with the message "Third"
    Then the webhook accepts the message
    And the replies show as "delivered" and "read"
    And the hub holds exactly the inbound messages "First, Second, Third"

  Scenario: Each message of a batched WhatsApp delivery lands in the hub its number belongs to
    Given inbound "whatsapp" messaging is configured for the deployment
    And the hub has an admin who can read its messages
    And a second hub has its own admin
    And the second hub's admin switches the channel on
    When Meta delivers one webhook batching "Ours" for the hub and "Theirs" for the second hub's number
    Then the webhook accepts the message
    And the hub holds exactly the inbound messages "Ours"
    And the second hub's admin can decrypt the message "Theirs"
    And no table stores the text "Theirs"

  # A provider left with another hub's webhook URL (or one whose hub was moved off
  # the channel) still delivers to the hub the channel was given to, never to the one
  # the URL names, and never into a refusal nothing on the admin's screen explains.
  Scenario Outline: A <channel> delivery that arrives at another hub's webhook reaches the hub it was given to
    Given inbound "<channel>" messaging is configured for the deployment
    And the hub has an admin who can read its messages
    And a second hub has its own admin
    When a signed message "Wrong door" made for the hub arrives at the second hub's webhook
    Then the webhook accepts the message
    And the hub admin can decrypt the message "Wrong door"
    And the second hub has no conversation and its admin cannot open the message
    And no table stores the text "Wrong door"
    When that exact delivery is sent to the second hub's webhook
    Then the replay is acknowledged without being processed
    And the conversation holds 1 inbound messages

    Examples:
      | channel    |
      | sms        |
      | whatsapp   |
      | signal     |
      | telegram   |
      | rcs        |
      | vonage sms |

  Scenario Outline: A hub admin's channel switches never stop another hub's <channel> messages
    Given inbound "<channel>" messaging is configured for the deployment
    And the hub has an admin who can read its messages
    And a second hub has its own admin
    When the second hub's admin switches the channel on
    And the provider delivers a signed message "Still with you"
    Then the webhook accepts the message
    When the second hub's admin switches the channel off
    And the same sender delivers a signed message "And now"
    Then the webhook accepts the message
    And the conversation holds 2 inbound messages
    And the second hub has no conversation and its admin cannot open the message

    Examples:
      | channel    |
      | telegram   |
      | rcs        |
      | signal     |
      | vonage sms |

  # With several hubs and nothing assigned, nothing says whose a message is. It is
  # refused recoverably rather than guessed, and only an instance admin settles it.
  Scenario Outline: A <channel> message no hub has been given is refused until the instance admin gives it one
    Given inbound "<channel>" messaging is configured for the deployment
    And the hub has an admin who can read its messages
    And a second hub has its own admin
    And no hub has been given the channel
    When the provider delivers a signed message "Which of you is this"
    Then the webhook refuses it with status 503
    And the refusal tells the provider when to retry
    And the hub has no conversation
    And the second hub has no conversation
    And no table stores the text "Which of you is this"
    When the second hub's admin switches the channel on
    And the second hub's admin claims the channel for their own hub
    And the provider redelivers that exact message
    Then the webhook refuses it with status 503
    And the second hub has no conversation
    When the instance administrator gives the channel to the hub
    And the provider redelivers that exact message
    Then the webhook accepts the message
    And the hub admin can decrypt the message "Which of you is this"

    Examples:
      | channel    |
      | telegram   |
      | rcs        |
      | signal     |
      | vonage sms |

  # A message is sealed to the hub's reader groups, which its admin's app creates.
  # Until it has, there is nobody to seal to, so the message is refused
  # recoverably: the provider is told to retry, and the retry must be processed
  # once the groups exist.
  Scenario Outline: A <channel> message nobody could read is refused, then accepted on redelivery
    Given inbound "<channel>" messaging is configured for the deployment
    And the message is for a hub whose reader groups do not exist yet
    When the provider delivers a signed message "Nobody can read this yet"
    Then the webhook refuses it with status 503
    And the refusal tells the provider when to retry
    And the hub has no conversation
    And no table stores the text "Nobody can read this yet"
    When the hub admin's app creates the hub's reader groups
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

  Scenario: Google verifies the RCS webhook with the configured client token
    Given inbound "rcs" messaging is configured for the deployment
    When Google verifies the RCS webhook with the configured client token
    Then the verification answers with the challenge

  Scenario: Google's verification of the RCS webhook is refused with a wrong client token
    Given inbound "rcs" messaging is configured for the deployment
    When Google verifies the RCS webhook with a wrong client token
    Then the verification is refused without echoing the challenge

  Scenario: The RCS webhook address serves nothing to a GET
    Given inbound "rcs" messaging is configured for the deployment
    When the RCS webhook address is read with a GET
    Then the GET is turned away as unauthenticated
