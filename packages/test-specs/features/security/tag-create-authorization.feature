@security
Feature: Tag creation is refused by authorization, not by key possession
  A tag's label and category are one `hub`-tier value sealed to the hub's
  `members` reader group (#2961). Sealing needs only the epoch's public key, so
  holding a key no longer decides who may create a tag: a member whose device
  holds no `members` epoch can still store one (platform/mobile/admin/
  tag-management.feature). What refuses a tag is the `tags:create` permission,
  checked by the server on `POST /api/hubs/:hubId/tags` — the client hiding its
  create control is not the gate. EP03 D5, amended by #3247 (it amends E8 of
  the v2 document-definitions spec).

  The member's role is a custom hub role that carries `tags:view` and nothing
  else: a permission bundle without `tags:create`, chosen by what it grants,
  never by a role's name. The tag they submit is sealed correctly to the
  members group's current epoch, so the server's answer can only be about the
  permission. Nothing is stored is proved by reading the hub's tags back
  through the API as the hub admin, not by any screen.

  # The client platforms drive the request the member's own identity signs:
  # Android through the app's ApiService, signed by the device key the scenario
  # signed in with; desktop and iOS through their test harness, signed by the
  # member's key. This file is shipped to the Android device runner
  # (copyFeatureFiles in apps/android/app/build.gradle.kts).

  @desktop @ios @android
  Scenario: A member without the tag-create permission is refused by the server and nothing is stored
    Given a hub member whose role grants viewing tags but not creating them
    When that member submits a tag named "Refused" sealed to the hub's members group
    Then the server should refuse the tag for want of the tag-create permission
    And the hub admin reading the hub's tags through the API should find no tag named "refused"

  @backend
  Scenario: Creating a tag without the tag-create permission is refused and stores nothing
    Given a hub member whose role grants viewing tags but not creating them
    When that member submits a tag named "Refused" sealed to the hub's members group
    Then the server should refuse the tag for want of the tag-create permission
    And the hub admin reading the hub's tags through the API should find no tag named "refused"
    And the member can still list the hub's tags
