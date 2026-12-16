@desktop @ios @android
Feature: Role Deletion
  As an admin
  I want a custom role to be deletable and the seeded system roles to stay
  So that removing a role never strips authority the deployment depends on

  # These scenarios live in their own file so the Android device runner can ship them:
  # `copyFeatureFiles` ships whole files, and volunteer-lifecycle.feature is not one of
  # them. Each of their steps drives the role API as the signed-in admin and reads the
  # role list back, so it fails when deletion does not do what the scenario says.

  @desktop @ios @android
  Scenario: Delete a custom role
    Given I am logged in as an admin
    And a custom role "Temp Role" exists
    When I delete the "Temp Role" role
    Then the role should be removed

  @desktop @ios @android
  Scenario: Cannot delete system roles
    Given I am logged in as an admin
    When I attempt to delete the "Super Admin" role
    Then the deletion should fail with a 403 error

  @desktop @ios @android
  Scenario: Delete non-existent role returns error
    Given I am logged in as an admin
    When I attempt to delete a role that does not exist
    Then I should receive a not found error
