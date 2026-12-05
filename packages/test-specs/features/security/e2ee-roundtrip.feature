@backend @desktop @ios @android @security
Feature: E2EE Roundtrip
  As the encryption system
  I want end-to-end encryption to work across all platforms
  So that data is never readable by the server

  @backend
  Scenario: Note encrypt-store-decrypt roundtrip
    Given a volunteer with a known keypair
    And an admin with a known keypair
    When the volunteer encrypts a note "Confidential information"
    And the encrypted envelope is stored on the server
    And the volunteer retrieves and decrypts the note
    Then the decrypted text should be "Confidential information"

  @backend
  Scenario: Admin can decrypt volunteer's note via admin envelope
    Given a volunteer with a known keypair
    And an admin with a known keypair
    When the volunteer encrypts a note "Admin should read this"
    And the encrypted envelope is stored on the server
    And the admin retrieves and decrypts the note with their key
    Then the decrypted text should be "Admin should read this"

  @backend
  Scenario: Third party cannot decrypt note without key
    Given a volunteer with a known keypair
    And a third party with a different keypair
    When the volunteer encrypts a note "Secret data"
    And the third party attempts to decrypt the note
    Then decryption should fail

  @backend
  Scenario: Message encrypt-store-decrypt roundtrip
    Given a volunteer with a known keypair
    And the volunteer has registered a device encryption key
    And an admin with a known keypair
    And the admin has registered a device encryption key
    When a message "Help me" is encrypted for volunteer and admin
    And the encrypted message is stored on the server
    Then the volunteer can decrypt the message to "Help me"
    And the admin can decrypt the message to "Help me"
    And the message is sealed to its thread and never to an auth key

  @backend
  Scenario: A conversation is never assigned to someone who could not read it
    Given a volunteer with a known keypair
    And an admin with a known keypair
    And the admin has registered a device encryption key
    When a message "No device key yet" arrives and is assigned to the volunteer before their app has opened the hub
    Then the assignment is refused with code "assignee_has_no_user_group"
    And the admin can decrypt the message to "No device key yet"
    And the message is sealed to its thread and never to an auth key

  @backend
  Scenario: Multi-admin envelope verification
    Given a hub with 3 admins with known keypairs
    When a volunteer encrypts a note "Multi-admin test"
    Then all 3 admins can decrypt the note independently
    And each admin's key wrap is unique
