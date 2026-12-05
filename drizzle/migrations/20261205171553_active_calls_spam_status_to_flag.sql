-- #2028: a spam report used to overwrite active_calls.status with 'spam', a value no API status
-- schema accepts, so GET /calls/active answered 500 for the whole hub. The report is now the
-- `reported_by` flag alone and `status` stays the telephony lifecycle.
-- A row the previous release flagged keeps its reporter; its status goes back to the one the
-- report found it in (a call can only be reported once answered, so in-progress).
UPDATE active_calls SET status = 'in-progress' WHERE status = 'spam';
