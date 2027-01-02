@ios @android
Feature: Hub Management (Mobile)
  Admins view and manage hubs from the settings screen.
  Hub list shows connected hubs with active indicator and details.

  Background:
    Given I am logged in as an admin

  Scenario: Hub management is accessible from settings
    When I navigate to hub management
    Then I should see the hubs screen

  Scenario: Hub list shows the hub's card
    When I navigate to hub management
    Then I should see the scenario hub in the hub list

  Scenario: Active hub has indicator
    When I navigate to hub management
    Then the scenario hub should have the active indicator

  Scenario: Create hub button is visible
    When I navigate to hub management
    Then the create hub button should be visible
