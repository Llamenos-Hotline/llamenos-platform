@backend @security @auth @global-setting @first-admin
Feature: Claiming a new instance as its first admin
  As the person setting up a hotline
  I want exactly one key to be able to claim an instance that has no admin
  So that nobody can take it over later, or alongside me

  # "Is there an admin?" is instance-wide, so these run in the serial project. The
  # Given takes every super-admin out of service and the After hook puts exactly
  # those back.

  Background:
    Given an instance with no active admin

  Scenario: The first key to claim the instance becomes its admin
    When a new key claims the instance
    Then the response status is 200
    And that key is the instance's only active super-admin
    And that key can use the API as a super-admin

  Scenario: A second key cannot claim an instance that has an admin
    Given a new key claims the instance
    When another key claims the instance
    Then the response status is 403
    And that key is the instance's only active super-admin
    And the other key has no account

  Scenario: A claim that its key did not sign is refused
    When a claim naming a new key is signed by a different key
    Then the response status is 401
    And the instance still has no active admin

  Scenario: Keys racing to claim the instance leave exactly one admin
    When 8 new keys claim the instance at the same moment
    Then exactly one claim succeeds and the others are told an admin exists
    And that key is the instance's only active super-admin
