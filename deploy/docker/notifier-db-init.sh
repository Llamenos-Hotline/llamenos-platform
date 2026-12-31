#!/bin/sh
# Create (or re-key) the Signal notifier's own database role and schema (#2147).
#
# The notifier used to connect as `llamenos`, the database owner the app uses, so
# a compromised sidecar — the one service that holds decryptable volunteer Signal
# identifiers — could read every table the app has. It now connects as
# `llamenos_notifier`, which:
#   - can log in and nothing else (no superuser, createdb, createrole, replication),
#   - owns the `signal_notifier` schema and so creates and uses its own tables
#     (signal_contacts, signal_audit_log) there, via a search_path set on the role,
#   - has no privilege on `public`, where the app's tables live.
#
# It also drops the tables a notifier of an earlier release left in `public`, where the app can
# read them (#2137). The app's migration does the same, but only where this schema already exists.
#
# Idempotent. It re-sets the password every run, so rotating NOTIFIER_DB_PASSWORD is
# "edit .env, docker compose up". Runs as the database owner (PG* variables); the
# password reaches psql as a variable and is quoted by format(%L), never spliced
# into the SQL text by the shell.
set -eu

: "${NOTIFIER_DB_PASSWORD:?NOTIFIER_DB_PASSWORD is required}"

psql -v ON_ERROR_STOP=1 -v "pw=${NOTIFIER_DB_PASSWORD}" <<'SQL'
SELECT format('CREATE ROLE llamenos_notifier LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD %L', :'pw')
  WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'llamenos_notifier')
\gexec

SELECT format('ALTER ROLE llamenos_notifier LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD %L', :'pw')
\gexec

SELECT format('GRANT CONNECT ON DATABASE %I TO llamenos_notifier', current_database())
\gexec

CREATE SCHEMA IF NOT EXISTS signal_notifier AUTHORIZATION llamenos_notifier;
ALTER SCHEMA signal_notifier OWNER TO llamenos_notifier;
ALTER ROLE llamenos_notifier SET search_path = signal_notifier;
REVOKE ALL ON SCHEMA public FROM llamenos_notifier;
DROP TABLE IF EXISTS public.signal_identifiers, public.signal_audit_log;
SQL

echo "notifier-db-init: role llamenos_notifier and schema signal_notifier are in place"
