@backend
Feature: Availability and shift-management permissions are grantable by name
  As a hub admin
  I want to give a coordinator exactly the shift permissions their job needs
  So that seeing availability does not require making them an admin

  # #2821: these routes were gated on a permission no role could be granted.

  Background:
    Given I am authenticated as a volunteer
    And I have an active hub

  Scenario: A coordinator granted availability reading lists blocks and opens a reason
    Given a hub coordinator whose role grants only "shifts:read-availability"
    When I save a reason sealed to the hub's admin and availability readers
    Then the response status should be 200
    And the coordinator lists availability and opens that reason

  Scenario: Managing others' blocks does not let a coordinator read them
    Given I have an availability block
    And a hub coordinator whose role grants only "shifts:manage"
    When the coordinator lists availability
    Then the response status should be 403

  Scenario: A coordinator granted shift management removes another user's block
    Given I have an availability block
    And a hub coordinator whose role grants only "shifts:manage"
    When the coordinator deletes that availability block
    Then the response status should be 200
