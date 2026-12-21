@backend @simulated-telephony @calls @permissions
Feature: Call recording playback
  A hub that records calls keeps its OWN sealed copy of the audio (#2309): the
  provider's copy is fetched once and deleted there, and playback reads only the
  server's copy, under the request's hub. The volunteer who answered may play the
  recording back for as long as their own call history reaches the call (#1342),
  as may a holder of calls:read-recording in that hub — nobody else. Anyone else
  gets one refusal, whether there is a recording, no recording or no such call. A
  call of another hub reads as missing, so a foreign user cannot even tell it
  exists. Every playback is written to the hub's audit log, which its admins
  alone read.

  These play the provider: the recording arrives as a SIGNED /call-recording
  webhook from the mock, so it goes through the same signature check, handler and
  processing a real provider's does. That webhook also ends the call, so every
  playback here is of a finished call, as in production.

  Background:
    Given 2 volunteers are on shift
    And the hub uses the mock telephony provider with signed webhooks
    When the admin simulates an incoming call
    And volunteer 0 answers the simulated call

  Scenario: The volunteer who answered plays back the recording once the call has ended
    Given the provider's webhook delivers the call's recording
    When volunteer 0 plays back the recording of the call
    Then the response status should be 200
    And the playback should be the audio the provider recorded
    And the call status should be "completed"
    And the hub's recording posture should show 0 recordings still held at the provider

  Scenario: A holder of the recording permission plays back a call they did not take
    Given the provider's webhook delivers the call's recording
    And a hub admin of this hub
    When the hub admin plays back the recording of the call
    Then the response status should be 200
    And the playback should be the audio the provider recorded
    When the admin plays back the recording of the call
    Then the response status should be 200
    And the playback should be the audio the provider recorded

  Scenario: A volunteer who did not take the call is refused the recording
    Given the provider's webhook delivers the call's recording
    When volunteer 1 plays back the recording of the call
    Then the response status should be 403
    And the refusal should carry the error "Forbidden"
    And the refusal should not carry audio

  Scenario: Past the call-history access window the answerer is refused, and the admin is not
    Given the provider's webhook delivers the call's recording
    And the recorded call was answered 8 days ago
    When volunteer 0 plays back the recording of the call
    Then the response status should be 403
    And the refusal should not carry audio
    When the admin plays back the recording of the call
    Then the response status should be 200
    And the playback should be the audio the provider recorded

  Scenario: A volunteer who did not take the call cannot tell whether it was recorded
    Given volunteer 0 hangs up the call
    When volunteer 1 plays back the recording of the call
    Then the response status should be 403
    And the refusal should carry the error "Forbidden"
    Given the provider's webhook delivers the call's recording
    When volunteer 1 plays back the recording of the call
    Then the two refusals should be indistinguishable
    When volunteer 1 plays back the recording of a call that does not exist
    Then the two refusals should be indistinguishable

  Scenario: Past the access window the answerer cannot tell whether the call was recorded
    Given volunteer 0 hangs up the call
    And the recorded call was answered 8 days ago
    When volunteer 0 plays back the recording of the call
    Then the response status should be 403
    And the refusal should carry the error "Forbidden"
    Given the provider's webhook delivers the call's recording
    When volunteer 0 plays back the recording of the call
    Then the two refusals should be indistinguishable

  Scenario: Each playback is written to the hub's audit log, naming who played which call
    Given the provider's webhook delivers the call's recording
    And a hub admin of this hub
    When volunteer 0 plays back the recording of the call
    Then the response status should be 200
    When the hub admin plays back the recording of the call
    Then the response status should be 200
    And the hub audit log should record one playback of this call by volunteer 0 and one by the hub admin
    And each playback entry should hold only the call's keyed reference, sealed at rest
    And the hub audit chain should verify

  Scenario: Only the hub's admins can read who played a recording
    Given the provider's webhook delivers the call's recording
    And a hub admin of this hub
    And an admin of a second hub only
    When volunteer 0 plays back the recording of the call
    Then the response status should be 200
    And the hub admin should see the playback by volunteer 0 in the hub audit log
    And volunteer 0 should be refused the hub audit log
    And volunteer 1 should be refused the hub audit log
    And the other hub's admin should be refused the hub audit log

  Scenario: A refused playback and a missing recording are not recorded as playbacks
    When volunteer 0 plays back the recording of the call
    Then the response status should be 404
    When volunteer 1 plays back the recording of the call
    Then the response status should be 403
    Given the provider's webhook delivers the call's recording
    When volunteer 1 plays back the recording of the call
    Then the response status should be 403
    And the hub audit log should record no recording playback

  Scenario: A hub member without any call permission is refused
    Given the provider's webhook delivers the call's recording
    And a hub member with the reviewer role
    When the reviewer plays back the recording of the call
    Then the response status should be 403
    And the refusal should name the missing permission "calls:read-active"
    And the refusal should not carry audio

  Scenario: A request with no credentials is refused
    Given the provider's webhook delivers the call's recording
    When someone without credentials plays back the recording of the call
    Then the response status should be 401
    And the refusal should not carry audio

  Scenario: A call with no recording reads as having none, for the answerer and the admin alike
    When volunteer 0 plays back the recording of the call
    Then the response status should be 404
    And the refusal should carry the error "No recording available for this call"
    When the admin plays back the recording of the call
    Then the response status should be 404
    And the refusal should carry the error "No recording available for this call"

  Scenario: A volunteer of another hub only cannot tell that the call exists
    Given the provider's webhook delivers the call's recording
    And a volunteer who belongs only to a second hub
    When the other-hub volunteer plays back the recording of the call in the first hub
    Then the response status should be 403
    And the refusal should not carry audio
    When the other-hub volunteer plays back the recording of a call that does not exist in the first hub
    Then the two refusals should be indistinguishable

  Scenario: Another hub's admin is refused in this hub and finds no such call in their own
    Given the provider's webhook delivers the call's recording
    And an admin of a second hub only
    When the other hub's admin plays back the recording of the call in the first hub
    Then the response status should be 403
    And the refusal should not carry audio
    When the other hub's admin plays back the recording of the call via the second hub
    Then the response status should be 404
    And the refusal should be identical to a call that does not exist in the second hub

  Scenario: A member of both hubs cannot reach the call through the other hub
    Given the provider's webhook delivers the call's recording
    And a second hub the same volunteers are members of
    When volunteer 0 plays back the recording of the call via the second hub
    Then the response status should be 403
    And the refusal should be identical to a call that does not exist in the second hub
