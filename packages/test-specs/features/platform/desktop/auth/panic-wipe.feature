@desktop
Feature: Desktop panic wipe
  As a volunteer whose laptop may be seized
  I want a deliberate emergency wipe that Escape cannot trigger by accident
  So that I can destroy my identity and the server address on the device, and never lose them while closing dialogs

  Background:
    Given I am logged in as an admin
    And I am on the dashboard

  @smoke
  Scenario: The panic wipe shortcut pressed three times wipes the device
    When I press the panic wipe shortcut three times quickly
    Then the panic wipe overlay should appear
    And I should be redirected to the login page
    And all local storage should be cleared
    And all session storage should be cleared

  @regression
  Scenario: Pressing the shortcut only twice does not wipe the device
    When I press the panic wipe shortcut twice
    Then the panic wipe overlay should not appear
    And I should still be on the dashboard
    And the encrypted key should still be in storage

  @regression
  Scenario: Pressing Escape repeatedly to close dialogs does not wipe the device
    When I press Escape six times quickly
    Then the panic wipe overlay should not appear
    And I should still be on the dashboard
    And the encrypted key should still be in storage

  @regression
  Scenario: The emergency wipe control in settings explains the shortcut
    When I navigate to the "Settings" page
    And I open the emergency wipe settings
    Then I should see the emergency wipe shortcut explained
