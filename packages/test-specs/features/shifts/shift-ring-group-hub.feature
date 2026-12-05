@backend @shifts @hub-isolation
Feature: A shift's ring group is in the shift's hub (#3442)
  Creating a shift passed `ringGroupId` straight into the insert, and the database
  only checked that the ring group existed. A hub-A shift could name hub B's ring
  group, and approving a join request on it would write a hub-A volunteer into hub
  B's group. A ring group of another hub is now the same 404 as one that does not
  exist, so the response never says whether an id lives elsewhere.

  Background:
    Given I am authenticated as an admin
    And I have an active hub

  Scenario: A shift can name a ring group of its own hub
    Given a ring group exists in the hub
    When I create a shift in the hub naming that ring group
    Then the response status should be 201

  Scenario: A shift cannot name another hub's ring group
    Given a ring group exists in another hub
    When I create a shift in the hub naming that ring group
    Then the response status should be 404

  Scenario: A shift cannot name a ring group that does not exist
    When I create a shift in the hub naming a ring group that does not exist
    Then the response status should be 404
