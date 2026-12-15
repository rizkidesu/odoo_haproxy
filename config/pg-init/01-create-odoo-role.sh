#!/bin/sh
set -eu

ODOO_ROLE="${ODOO_DB_USER:-odoo}"

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v odoo_role="$ODOO_ROLE" -v odoo_pass="$POSTGRES_PASSWORD" <<'EOSQL'
SELECT format('CREATE ROLE %I WITH LOGIN CREATEDB PASSWORD %L', :'odoo_role', :'odoo_pass')
WHERE NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = :'odoo_role')
\gexec
EOSQL
