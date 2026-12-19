#!/bin/sh
# Migrate, then start the server in this process (exec, so it receives SIGTERM).
# Migrations run through `dist/migrate.js` (node-pg-migrate's runner with the
# server's own Postgres TLS settings), not the node-pg-migrate CLI, which would take
# TLS from DATABASE_URL, where decision Q1 refuses it. See apps/server/src/migrate.ts.
#
# DATABASE_MIGRATION_URL (SEC129, docs/security.md §7), when set, is the schema owner's role:
# migrate.js connects as it, and it is dropped from the environment the server starts with, so
# the running server holds only DATABASE_URL's role (DEPLOYMENT.md "A database role for the
# server"). Unset, migrations run as DATABASE_URL, as before.
set -e

echo "Running database migrations..."
node dist/migrate.js migrations
echo "Migrations complete."

exec env -u DATABASE_MIGRATION_URL node --max-old-space-size=4096 --max-http-header-size=16384 dist/index.js
