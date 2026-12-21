@backend @calls @permissions
Feature: Reporting a call as spam
  The volunteer who answered a call may flag it as spam (POST
  /hubs/:hubId/calls/:callId/spam). The flag is the call's reportedBy column —
  the call's telephony status stays what it was, so the hub's active-call list
  keeps working (#2028) and the call can still be hung up. Reporting does NOT ban
  the caller: the ban list is a separate, deliberate action. Who reported stays
  on the server; the list only says that a report happened. Only the answerer
  may report — an admin who did not answer is refused like any other volunteer,
  and a member without calls:report-spam is refused at the permission guard. A
  call of another hub reads as missing, and an ended call is no longer reportable.

  Background:
    Given 2 volunteers are on shift

  Scenario: The volunteer who answered reports the call as spam
    Given volunteer 0 is on an active call with a unique caller
    When volunteer 0 reports the call as spam
    Then the response status should be 200
    And the active call list should show the call as spam-reported and still in progress
    And the active call list should not name who reported it
    And the ban list should be unchanged

  Scenario: A reported call can still be hung up and lands in history as completed
    Given volunteer 0 is on an active call with a unique caller
    When volunteer 0 reports the call as spam
    And volunteer 0 hangs up the call
    Then the call status should be "completed"
    And the active call list should not contain the call

  Scenario: Another volunteer cannot report a call they did not answer
    Given volunteer 0 is on an active call with a unique caller
    When volunteer 1 reports the call as spam
    Then the response status should be 403
    And the refusal should carry the error "Not your call"
    And the active call list should show the call as not spam-reported

  Scenario: An admin who did not answer cannot report the call
    Given volunteer 0 is on an active call with a unique caller
    When the admin reports the call as spam
    Then the response status should be 403
    And the refusal should carry the error "Not your call"
    And the active call list should show the call as not spam-reported

  Scenario: A hub member without the report-spam permission is refused
    Given volunteer 0 is on an active call with a unique caller
    And a hub member with the reviewer role
    When the reviewer reports the call as spam
    Then the response status should be 403
    And the refusal should name the missing permission "calls:report-spam"
    And the active call list should show the call as not spam-reported

  Scenario: A request with no credentials cannot report a call
    Given volunteer 0 is on an active call with a unique caller
    When someone without credentials reports the call as spam
    Then the response status should be 401
    And the active call list should show the call as not spam-reported

  Scenario: Reporting the same call twice changes nothing further
    Given volunteer 0 is on an active call with a unique caller
    When volunteer 0 reports the call as spam
    Then the response status should be 200
    When volunteer 0 reports the call as spam
    Then the response status should be 200
    And the active call list should show the call as spam-reported and still in progress
    And the ban list should be unchanged

  Scenario: A call that ended cannot be reported as spam
    Given volunteer 0 is on an active call with a unique caller
    When the call is ended
    And volunteer 0 reports the call as spam
    Then the response status should be 404
    And the refusal should carry the error "Call not found"

  Scenario: A user who belongs only to another hub cannot tell that the call exists
    Given volunteer 0 is on an active call with a unique caller
    And a volunteer who belongs only to a second hub
    When the other-hub volunteer reports the call as spam in the first hub
    Then the response status should be 403
    When the other-hub volunteer reports a call that does not exist in the first hub
    Then the two refusals should be indistinguishable

  Scenario: Another hub's admin is refused in this hub and finds no such call in their own
    Given volunteer 0 is on an active call with a unique caller
    And an admin of a second hub only
    When the other hub's admin reports the call as spam in the first hub
    Then the response status should be 403
    When the other hub's admin reports the call as spam via the second hub
    Then the response status should be 404
    And the refusal should be identical to a call that does not exist in the second hub
    And the active call list should show the call as not spam-reported

  Scenario: A member of both hubs cannot report the call through the other hub
    Given volunteer 0 is on an active call with a unique caller
    And a second hub the same volunteers are members of
    When volunteer 0 reports the call as spam via the second hub
    Then the response status should be 404
    And the refusal should be identical to a call that does not exist in the second hub
