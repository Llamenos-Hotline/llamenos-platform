@ios
Feature: Tag Management (Mobile)
  Admins manage hub tags and volunteers assign tags to directory contacts from
  the contact form. A tag's label and category are one `hub`-tier value sealed
  to the hub's `members` reader group (#2961). Sealing needs only the epoch's
  public key, which the verified chain carries, so a member whose device holds
  no `members` epoch yet can still write a tag; it reads the label only once an
  admin grants it the group. Mirrors the desktop tags-section, tag-input and
  tag-badge components.

  Background:
    Given the app is launched and authenticated as admin

  @ios @regression
  Scenario: Tags admin lists tags with decrypted labels
    Given a tag exists in the hub
    When I navigate to the Tags admin screen
    Then I should see the tag's decrypted label in the list
    And I should see the tag's color indicator

  @ios @regression
  Scenario: Admin creates a tag with label and color
    Given this device has been granted the hub's members group
    When I navigate to the Tags admin screen
    And I create a tag named "Urgent" with the red color
    Then the tag should appear in the list under its label
    And the server should hold the tag's color and a label sealed only to the members group's current epoch
    And another member holding that epoch should be able to open the stored label

  @ios @regression
  Scenario: A member without a members epoch stores a tag that a granted member opens
    Given another admin made the hub's members group before I joined
    And no device holding its epoch has granted it to me
    When I navigate to the Tags admin screen
    And I create a tag named "Unheld"
    Then the tag should appear in the list under its slug, not its label
    And the server should hold the label sealed only to the members group's current epoch
    And another member holding that epoch should be able to open the stored label
    When an admin grants me the members group
    And I open the Tags admin screen again
    Then the tag should appear in the list under its label

  @ios @regression
  Scenario: Creating a tag in a hub with no members group creates the group
    Given the hub has no members group yet
    When my app has created the hub's members group
    And I navigate to the Tags admin screen
    And I create a tag named "First"
    Then the tag should appear in the list under its label
    And the server should hold the label sealed only to the members group's current epoch

  @ios @regression
  Scenario: Admin deletes a tag
    Given a tag exists in the hub
    When I navigate to the Tags admin screen
    And I delete the tag
    Then the tag should no longer appear in the list

  @ios @regression
  Scenario: Tag picker in contact form shows selected tags as badges
    Given a tag exists in the hub
    When I open the create contact form
    And I select the tag in the tag picker
    Then the selected tag should appear as a badge in the form

  # "Contact form saves selected tags into the contact" is not specified here
  # yet. Saving a contact no longer needs a hub key (#2792) and the stored
  # summary tier carries the tags, so the scenario can be added once the
  # contact screens list directory contacts.

  @ios @regression
  Scenario: Tags admin is hidden without the tags view permission
    Given the app is launched and authenticated as volunteer
    When I open the main tab view
    Then the Tags admin screen should not be reachable
