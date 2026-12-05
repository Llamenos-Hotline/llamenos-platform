@ios
Feature: iOS shift screens state the hub's time zone
  A shift's start time, end time and weekdays are wall-clock values in the hub's IANA
  time zone (#1054), so a screen that shows or lets someone pick against them must say
  which zone it means. The zone is read from the hub's own record, never from the device,
  and times are shown as the server sent them, never converted (#2625).

  Scenario: A hub in a zone other than the device's shows the hub's zone
    Given a volunteer who belongs to a hub whose time zone is not the device's
    When the hub is the active hub and the shift schedule is shown
    Then the shift screen states the hub's time zone
    And it does not state the device's time zone

  Scenario: The shift time zone note follows the active hub
    Given a volunteer who belongs to two hubs in different time zones
    When they switch the active hub
    Then the shift screen states the newly active hub's time zone

  Scenario: The shift time zone note is omitted without a hub zone
    Given the hub list has not loaded or no hub is active
    When the shift schedule is shown
    Then no time zone is stated rather than the device's being guessed
