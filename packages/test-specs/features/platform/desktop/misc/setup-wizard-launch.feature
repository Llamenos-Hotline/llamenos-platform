@desktop @mode:default
Feature: Setup Wizard launch
  As a new admin
  I want to launch the hotline from the setup wizard
  So that the deployment is set up and I can invite my first volunteer

  # Launching founds the deployment's first hub, names the instance and flips its
  # one setup-completed flag. That is deployment-wide, not any one admin's
  # progress (#3522), so the scenarios that launch take turns (@mode:default)
  # and put the deployment back in progress first, as setup-completion.feature does.
  # They sign in as the deployment's own admin: founding a hub needs the signed
  # chain this admin was bootstrapped with.

  Background:
    Given I am logged in as an admin
    And the admin has saved no setup wizard progress

  # Inviting comes after launch: an invite admits someone into a hub, and the
  # hub only exists once setup completes (#2194).
  Scenario: Step 6 - after launch, invite a volunteer into the new hub
    Given setup on this deployment is still in progress
    And I have launched the hotline from the setup wizard
    When I fill in the volunteer name
    And I fill in the volunteer phone
    And I choose the volunteer role in the form
    Then the "Generate Invite" button should be enabled
    When I click "Generate Invite"
    Then I should see "Generated Invites"
    And the volunteer name should appear with an invite code
    And the invite should name the hub the wizard launched and the role chosen
    And the "Back" button should not be visible

  Scenario: Complete setup - full flow to dashboard
    Given setup on this deployment is still in progress
    When I complete the entire setup wizard
    And I click "Launch Hotline"
    And I click "Go to Dashboard"
    Then I should be redirected to the dashboard
