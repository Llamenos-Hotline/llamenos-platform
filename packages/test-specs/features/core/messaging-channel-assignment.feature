@backend @global-setting
Feature: Assigning messaging channels and numbers to hubs
  Only the instance administrator says which hub a messaging channel or a
  receiving number belongs to (#3943), so the app has to let them: it lists every
  configured channel with the hub it is assigned to, and shows a channel nobody
  has been given as unassigned, because its deliveries are refused until someone
  gives it a hub. Changing the hubs never stops delivery without saying so:
  archiving a hub releases what it held and reports it (#3954).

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

  Scenario Outline: Giving a <channel> channel to another hub moves it, and the first hub's deliveries are refused
    Given inbound "<channel>" messaging is configured for the deployment
    And the hub has an admin who can read its messages
    And a second hub has its own admin
    And no hub has been given the channel
    When the instance administrator assigns the channel to the hub
    And the instance administrator assigns the channel to the second hub
    Then the channel is listed as assigned to the second hub
    When the provider delivers a signed message "Moved on"
    Then the webhook refuses it with status 403
    And the hub has no conversation

    Examples:
      | channel  |
      | telegram |
      | rcs      |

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
      | vonage sms |

  Scenario Outline: Archiving the hub releases its <channel> assignment and says so
    Given inbound "<channel>" messaging is configured for the deployment
    And the channel is given to a hub made for this scenario
    And a second hub has its own admin
    When the instance administrator archives the hub
    Then the archive reports the hub's assignment released
    When the instance administrator lists the channel assignments
    Then the channel is assigned to no hub
    And nothing is listed under the hub
    When the instance administrator assigns the channel to the second hub
    Then the channel is listed as assigned to the second hub

    Examples:
      | channel    |
      | telegram   |
      | rcs        |
      | signal     |
      | whatsapp   |
      | vonage sms |

  Scenario: A number an archived hub held can be given to another hub
    Given inbound "signal" messaging is configured for the deployment
    And the channel is given to a hub made for this scenario
    And a second hub has its own admin
    When the instance administrator archives the hub
    And the instance administrator gives the receiving number to the second hub
    Then the receiving number is listed under the second hub

  Scenario: An archived hub cannot be given a channel
    Given inbound "telegram" messaging is configured for the deployment
    And the channel is given to a hub made for this scenario
    And a second hub has its own admin
    When the instance administrator archives the hub
    And the instance administrator assigns the channel to the hub
    Then the assignment is refused as a conflict
