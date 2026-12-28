@backend
Feature: Data Retention Policies
  As an admin
  I want to configure data retention periods
  So that old data is purged in compliance with privacy regulations

  # ── Backend: Hub retention settings ────────────────────────────────

  Scenario: A hub has a retention setting for every category before any admin touches it
    Given a hub admin user in hub "test-hub"
    When the retention admin GETs "/hubs/test-hub/retention"
    Then the response status should be 200
    And the response should contain a setting for every retention category

  Scenario: Hub admin configures call record retention
    Given a hub admin user in hub "test-hub"
    When the admin PATCHes "/hubs/test-hub/retention" with call_records 365 days
    Then the response status should be 200
    And the settings should show call_records with retentionDays 365

  Scenario: Hub admin configures multiple retention categories
    Given a hub admin user in hub "test-hub"
    When the admin PATCHes "/hubs/test-hub/retention" with notes 730 days and messages 180 days
    Then the response status should be 200
    And the settings should show notes with retentionDays 730
    And the settings should show messages with retentionDays 180
    And the settings should still contain a setting for every retention category

  Scenario: Retention cannot be set above the platform maximum
    Given a hub admin user in hub "test-hub"
    When the admin PATCHes "/hubs/test-hub/retention" with broadcasts 3650 days
    Then the response status should be 400
    And the response should contain error about platform maximum

  Scenario: A category that spans every hub's members cannot be set by one hub
    Given a hub admin user in hub "test-hub"
    When the admin PATCHes "/hubs/test-hub/retention" with security 30 days
    Then the response status should be 400

  Scenario: Retention cannot be set below platform floor
    Given a super admin user
    And a hub admin user in hub "test-hub"
    And a platform floor of 90 days for call_records
    When the admin PATCHes "/hubs/test-hub/retention" with call_records 30 days
    Then the response status should be 400
    And the response should contain error about platform floor

  Scenario: Invalid category is rejected
    Given a hub admin user in hub "test-hub"
    When the admin PATCHes "/hubs/test-hub/retention" with category "invalid_category"
    Then the response status should be 400

  # ── Backend: Platform retention floors ──────────────────────────────

  Scenario: Super admin reads platform retention floors
    Given a super admin user
    When the retention admin GETs "/retention/platform-floors"
    Then the response status should be 200
    And the response should contain a floors list

  Scenario: Super admin sets the audit log's platform retention floor
    Given a super admin user
    When the admin PATCHes "/retention/platform-floors" with audit_log minimum 730 days
    Then the response status should be 200
    And the floors should show audit_log with minRetentionDays 730

  Scenario: The audit log's retention floor cannot be set below 730 days
    Given a super admin user
    When the admin PATCHes "/retention/platform-floors" with audit_log minimum 90 days
    Then the response status should be 400
    When the retention admin GETs "/retention/platform-floors"
    Then the floors should show audit_log with minRetentionDays 730

  Scenario: Super admin reads the floor, default and maximum of every category
    Given a super admin user
    When the retention admin GETs "/retention/platform-floors"
    Then the response status should be 200
    And every retention category has a floor, a default and a maximum in order

  Scenario: Platform limits that are out of order are refused
    Given a super admin user
    When the admin PATCHes "/retention/platform-floors" with bans default 10 days and minimum 30 days
    Then the response status should be 400

  Scenario: Super admin reads the orphan report without deleting anything
    Given a super admin user
    When the retention admin GETs "/retention/orphans"
    Then the response status should be 200
    And the orphan report states counts and bytes only

  Scenario: An orphan deletion that does not match what was reported is refused
    Given a super admin user
    When the super admin confirms deleting 999999 orphans
    Then the response status should be 409

  Scenario: Non-admin cannot read the orphan report
    Given a non-admin volunteer user
    When the non-admin GETs "/retention/orphans"
    Then the response status should be 403

  Scenario: Non-admin cannot access platform floors endpoint
    Given a non-admin volunteer user
    When the non-admin GETs "/retention/platform-floors"
    Then the response status should be 403
