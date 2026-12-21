@backend @simulated-telephony @calls @permissions
Feature: Call recording playback
  A hub that records calls keeps its OWN sealed copy of the audio (#2309): the
  provider's copy is fetched once and deleted there, and playback reads only the
  server's copy, under the request's hub. The volunteer who answered may play the
  recording back, as may an admin holding calls:read-recording — nobody else. A
  call of another hub reads as missing, so a foreign user cannot even tell it
  exists. These drive the real recording-processing path through the
  MockTelephonyAdapter (the simulate/call-recording affordance runs the same
  processCallRecording the /call-recording webhook runs), then the ordinary
  GET /hubs/:hubId/calls/:callId/recording endpoint as each actor. The playback
  route writes no audit entry of its own; the processing path's fail-loud ledger
  audits are covered by provider-recording-retention.feature.

  Background:
    Given 2 volunteers are on shift
    And the hub uses the mock telephony provider

  Scenario: The volunteer who answered plays back the call's recording
    When the admin simulates an incoming call
    And volunteer 0 answers the simulated call
    And the simulated provider delivers a completed call recording
    And volunteer 0 plays back the recording of the simulated call
    Then the response status should be 200
    And the playback should be the audio the provider recorded
    And the hub's recording posture should show 0 recordings still held at the provider

  Scenario: An admin with the recording permission plays back a recording after the call ended
    When the admin simulates an incoming call
    And volunteer 0 answers the simulated call
    And the simulated provider delivers a completed call recording
    And volunteer 0 hangs up the simulated call
    And the admin plays back the recording of the simulated call
    Then the response status should be 200
    And the playback should be the audio the provider recorded
    And the call status should be "completed"

  Scenario: Another volunteer of the same hub is refused the recording
    When the admin simulates an incoming call
    And volunteer 0 answers the simulated call
    And the simulated provider delivers a completed call recording
    And volunteer 1 plays back the recording of the simulated call
    Then the response status should be 403
    And the refusal should carry the error "Forbidden"
    And the refusal should not carry audio

  Scenario: A call with no recording reads as having none, for the answerer and the admin alike
    When the admin simulates an incoming call
    And volunteer 0 answers the simulated call
    And volunteer 0 plays back the recording of the simulated call
    Then the response status should be 404
    And the refusal should carry the error "No recording available for this call"
    When the admin plays back the recording of the simulated call
    Then the response status should be 404
    And the refusal should carry the error "No recording available for this call"

  Scenario: A user who belongs only to another hub cannot tell that the call exists
    Given a volunteer who belongs only to a second hub
    When the admin simulates an incoming call
    And volunteer 0 answers the simulated call
    And the simulated provider delivers a completed call recording
    When the other-hub volunteer plays back the recording of the simulated call in the first hub
    Then the response status should be 403
    When the other-hub volunteer plays back the recording of a call that does not exist in the first hub
    Then the two refusals should be indistinguishable

  Scenario: A member of both hubs cannot reach the call through the other hub
    Given a second hub the same volunteers are members of
    When the admin simulates an incoming call
    And volunteer 0 answers the simulated call
    And the simulated provider delivers a completed call recording
    When volunteer 0 plays back the recording of the simulated call via the second hub
    Then the response status should be 404
    And the refusal should be identical to a call that does not exist in the second hub
