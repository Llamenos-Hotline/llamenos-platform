@backend @security @auth @global-setting @first-admin
Feature: Claiming a new instance as its first admin
  As the person setting up a hotline
  I want exactly one key to be able to claim an instance that has no admin
  So that nobody can take it over later, or alongside me

  # Whether the instance has had an admin is instance-wide, so these run in the
  # serial project. The Given makes the instance one that never had an admin and
  # the After hook puts back exactly what it took.

  Background:
    Given an instance that has never had an admin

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
    And the instance still has no admin

  Scenario: Keys racing to claim the instance leave exactly one admin
    When 8 new keys claim the instance at the same moment
    Then exactly one claim succeeds and the others are told an admin exists
    And that key is the instance's only active super-admin

  # ─── The claim is made once ─────────────────────────────────────

  Scenario: Deactivating the last super-admin is refused and does not reopen the claim
    Given a new key claims the instance
    When the first admin deactivates their own account
    Then the response status is 409
    When another key claims the instance
    Then the response status is 403
    And that key is the instance's only active super-admin
    And the other key has no account

  Scenario: The last super-admin cannot give up the role or delete the account
    Given a new key claims the instance
    When the first admin gives up the super-admin role
    Then the response status is 409
    When the first admin deletes their own account
    Then the response status is 409
    And that key can use the API as a super-admin

  Scenario: A super-admin with a colleague can be deactivated
    Given a new key claims the instance
    And the first admin creates a second super-admin
    When the second super-admin deactivates the first admin
    Then the response status is 200
    And the second super-admin is the instance's only active super-admin

  Scenario: Two super-admins deactivating each other at once leave one
    Given a new key claims the instance
    When the super-admins deactivate each other at the same moment, 10 times over
    Then each time exactly one super-admin was left

  Scenario: An instance whose admin account is gone still cannot be claimed
    Given a new key claims the instance
    And the first admin's account is removed from the database
    When another key claims the instance
    Then the response status is 403
    And the instance still has no active admin

