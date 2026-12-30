@backend @global-setting
Feature: Assigning messaging channels and numbers to hubs
  Only the instance administrator says which hub a messaging channel or a
  receiving number belongs to (#3943), so the app has to let them: it lists every
  configured channel with the hub it is assigned to, and shows a channel nobody
  has been given as unassigned, because its deliveries are refused until someone
  gives it a hub. A delivery reaches only the hub its channel or receiving number
  was given to, wherever the provider still sends it, and it is never refused
  without this list saying so: archiving a hub keeps what it held, listed as held
  by an archived hub, and its deliveries are refused until an instance
  administrator gives it to another hub or the hub is reactivated (#3954). Deleting
  a hub releases what it held, listed as unassigned and refused the same way (#4013). A channel
  given to a hub that has switched it off is listed as switched off.

  The messaging config is deployment-wide, hence the "global-setting" tag. In every
  scenario "the hub" is the hub the channel was first given to. A scenario that
  archives a hub makes one of its own to archive.

  Scenario Outline: The instance administrator sees a <channel> channel no hub has been given and assigns it
    Given inbound "<channel>" messaging is configured for the deployment
    And the hub has an admin who can read its messages
    And a second hub has its own admin
    And no hub has been given the channel
    When the provider delivers a signed message "Nobody's yet"
    Then the webhook refuses it with status 503
    When the instance administrator lists the channel assignments
    Then the channel is listed as unassigned
    When the instance administrator assigns the channel to the hub
    Then the channel is listed as assigned to the hub
    When the provider redelivers that exact message
    Then the webhook accepts the message
    And the hub admin can decrypt the message "Nobody's yet"

    Examples:
      | channel    |
      | telegram   |
      | rcs        |
      | signal     |
      | vonage sms |

  # The webhook URL the provider still has names the first hub. Only the assignment
  # decides: a signed URL (Twilio) proves where the provider was told to send, not
  # whose the message is now.
  Scenario Outline: Giving a <channel> channel to another hub moves its deliveries there
    Given inbound "<channel>" messaging is configured for the deployment
    And the hub has an admin who can read its messages
    And a second hub has its own admin
    And no hub has been given the channel
    When the instance administrator assigns the channel to the hub
    And the instance administrator assigns the channel to the second hub
    And the second hub's admin switches the channel on
    Then the channel is listed as assigned to the second hub
    When the provider delivers a signed message "Moved on"
    Then the webhook accepts the message
    And the hub has no conversation
    And the second hub's admin can decrypt the message "Moved on"

    Examples:
      | channel    |
      | telegram   |
      | rcs        |
      | signal     |
      | sms        |
      | vonage sms |

  # A hub's own switch still turns its channel off (#2384), so a channel given to a hub
  # that has it off is refused. The list says so: it is never shown as working.
  Scenario Outline: A <channel> channel given to a hub that has switched it off is listed so, and refused
    Given inbound "<channel>" messaging is configured for the deployment
    And the hub has an admin who can read its messages
    And a second hub has its own admin
    And no hub has been given the channel
    When the second hub's admin switches the channel off
    And the instance administrator assigns the channel to the second hub
    Then the channel is listed as switched off by the second hub
    When the provider delivers a signed message "Switched off"
    Then the webhook refuses it with status 403
    And the second hub has no conversation
    And the hub has no conversation
    When the second hub's admin switches the channel on
    And the instance administrator lists the channel assignments
    Then the channel is listed as assigned to the second hub
    When the provider redelivers that exact message
    Then the webhook accepts the message
    And the second hub's admin can decrypt the message "Switched off"

    Examples:
      | channel    |
      | telegram   |
      | signal     |
      | sms        |

  Scenario: A hub's own administrator cannot assign a channel
    Given inbound "telegram" messaging is configured for the deployment
    And the hub has an admin who can read its messages
    And a second hub has its own admin
    And no hub has been given the channel
    When the second hub's admin tries to assign the channel to their hub
    Then the assignment is refused as forbidden
    When the instance administrator lists the channel assignments
    Then the channel is listed as unassigned

  Scenario Outline: The instance administrator gives a <channel> receiving number to a hub
    Given inbound "<channel>" messaging is configured for the deployment
    And the hub has an admin who can read its messages
    And a second hub has its own admin
    And no hub has been given the channel
    When the instance administrator gives the receiving number to the second hub
    Then the receiving number is listed under the second hub
    When the instance administrator gives the receiving number to the hub
    Then the receiving number is listed under the hub
    When the provider delivers a signed message "To the number"
    Then the webhook accepts the message
    And the hub admin can decrypt the message "To the number"
    When the instance administrator releases the receiving number
    Then the receiving number is listed under no hub

    Examples:
      | channel    |
      | signal     |
      | whatsapp   |
      | sms        |
      | vonage sms |

  # Archiving moves nothing. Handing what the hub held to another hub would seal its
  # contacts' messages to people they never wrote to.
  Scenario Outline: Archiving the hub keeps its <channel> deliveries refused, and listed so, until they are moved
    Given inbound "<channel>" messaging is configured for the deployment
    And the channel is given to a hub made for this scenario
    And a second hub has its own admin
    When the instance administrator archives the hub
    Then the archive moves nothing
    When the instance administrator lists the channel assignments
    Then what the hub held is listed as held by an archived hub
    When the provider delivers a signed message "While archived"
    Then the webhook refuses it with status 503
    And the refusal tells the provider when to retry
    And the second hub has no conversation
    When the instance administrator moves the channel to the second hub
    And the second hub's admin switches the channel on
    And the provider redelivers that exact message
    Then the webhook accepts the message
    And the second hub's admin can decrypt the message "While archived"

    Examples:
      | channel    |
      | telegram   |
      | rcs        |
      | signal     |
      | whatsapp   |
      | sms        |
      | vonage sms |

  Scenario Outline: Reactivating an archived hub gives it back its <channel> deliveries
    Given inbound "<channel>" messaging is configured for the deployment
    And the channel is given to a hub made for this scenario
    And the hub has an admin who can read its messages
    When the instance administrator archives the hub
    And the provider delivers a signed message "Back soon"
    Then the webhook refuses it with status 503
    When the instance administrator reactivates the hub
    And the instance administrator lists the channel assignments
    Then what the hub held is listed as the hub's again
    When the provider redelivers that exact message
    Then the webhook accepts the message
    And the hub admin can decrypt the message "Back soon"

    Examples:
      | channel  |
      | telegram |
      | signal   |
      | sms      |

  # No hub is left to hold it, and it still goes to none by default.
  Scenario Outline: Deleting the hub keeps its <channel> deliveries refused, and listed so, until they are assigned
    Given inbound "<channel>" messaging is configured for the deployment
    And the channel is given to a hub made for this scenario
    And a second hub has its own admin
    When the instance administrator deletes the hub
    And the instance administrator lists the channel assignments
    Then what the hub held is listed as released
    When the provider delivers a signed message "After deletion"
    Then the webhook refuses it with status 503
    And the refusal tells the provider when to retry
    And the second hub has no conversation
    When the instance administrator moves the channel to the second hub
    And the second hub's admin switches the channel on
    And the provider redelivers that exact message
    Then the webhook accepts the message
    And the second hub's admin can decrypt the message "After deletion"

    Examples:
      | channel  |
      | telegram |
      | signal   |
      | sms      |

  Scenario: An archived hub cannot be given a channel
    Given inbound "telegram" messaging is configured for the deployment
    And the channel is given to a hub made for this scenario
    And a second hub has its own admin
    When the instance administrator archives the hub
    And the instance administrator assigns the channel to the hub
    Then the assignment is refused as a conflict
