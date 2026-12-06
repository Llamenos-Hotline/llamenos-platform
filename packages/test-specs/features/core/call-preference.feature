@backend
Feature: Volunteer call preference and held phone number
  A volunteer chooses how they are rung and can see, correct or remove the phone number the
  organisation holds for them. The server tells them the truth about both, so a volunteer who uses
  only a mobile app is never rung on a personal phone they cannot see or opt out of (#2193).

  @call-preference
  Scenario: A volunteer sees the number the admin entered and how they are rung
    Given a volunteer was invited with the phone number "+15557001001"
    When the volunteer reads their own profile
    Then their profile shows the phone number "+15557001001"
    And their profile shows the call preference "phone"

  @call-preference
  Scenario: A volunteer chooses to be rung in the app only
    Given a volunteer was invited with the phone number "+15557001002"
    When the volunteer chooses the call preference "browser"
    And the volunteer reads their own profile
    Then their profile shows the call preference "browser"

  @call-preference
  Scenario: A volunteer corrects the number the organisation holds
    Given a volunteer was invited with the phone number "+15557001003"
    When the volunteer sets their phone number to "+15557009999"
    And the volunteer reads their own profile
    Then their profile shows the phone number "+15557009999"

  @call-preference
  Scenario: A volunteer removes the number the organisation holds
    Given a volunteer was invited with the phone number "+15557001004"
    When the volunteer removes their phone number
    And the volunteer reads their own profile
    Then their profile shows no phone number

  @call-preference
  Scenario: A number that is not E.164 is refused and the held number is unchanged
    Given a volunteer was invited with the phone number "+15557001005"
    When the volunteer tries to set their phone number to "555-1234"
    Then the change is refused
    When the volunteer reads their own profile
    Then their profile shows the phone number "+15557001005"

  # #2192: a national-format number read as international is another country's
  # number that the hotline would ring.
  @call-preference
  Scenario: A national-format number is refused and the held number is unchanged
    Given a volunteer was invited with the phone number "+15557001006"
    When the volunteer tries to set their phone number to "(555) 555-0133"
    Then the change is refused
    When the volunteer tries to set their phone number to "+5555550"
    Then the change is refused
    When the volunteer reads their own profile
    Then their profile shows the phone number "+15557001006"
