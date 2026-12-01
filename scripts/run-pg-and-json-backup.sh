#!/usr/bin/env bash
# Daily PG dump + JSON snapshot backup for FACTS Money.
# Invoked by PM2 cron_restart (03:00 UTC) via ecosystem.config.js.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/facts-money}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "${BACKUP_DIR}"

if [[ -z "${DATABASE_URL:-}" ]]; then
  if [[ -f "${ROOT_DIR}/.env.production" ]]; then
    # shellcheck disable=SC1091
    set -a
    source "${ROOT_DIR}/.env.production"
    set +a
  elif [[ -f "${ROOT_DIR}/.env" ]]; then
    # shellcheck disable=SC1091
    set -a
    source "${ROOT_DIR}/.env"
    set +a
  fi
fi

if [[ -z "${DATABASE_URL:-}" ]]; then
  echo "[backup] ERROR: DATABASE_URL is not set" >&2
  exit 1
fi

PG_DUMP_FILE="${BACKUP_DIR}/facts_pg_${STAMP}.sql.gz"
JSON_DIR="${BACKUP_DIR}/json"
mkdir -p "${JSON_DIR}"

echo "[backup] Starting pg_dump → ${PG_DUMP_FILE}"
# Prefer pg_dump when available; never echo credentials
if command -v pg_dump >/dev/null 2>&1; then
  pg_dump --no-owner --no-acl --format=plain "${DATABASE_URL}" \
    | gzip -c > "${PG_DUMP_FILE}"
  echo "[backup] pg_dump complete ($(du -h "${PG_DUMP_FILE}" | cut -f1))"
else
  echo "[backup] WARN: pg_dump not found — skipping SQL dump"
fi

echo "[backup] Starting JSON snapshot via prod-db-ops"
cd "${ROOT_DIR}"
# prod-db-ops writes under ./backups; copy into BACKUP_DIR afterward
node scripts/prod-db-ops.js backup
LATEST_JSON="$(ls -1t "${ROOT_DIR}/backups"/facts_snapshot_*.json 2>/dev/null | head -n1 || true)"
if [[ -n "${LATEST_JSON}" ]]; then
  cp "${LATEST_JSON}" "${JSON_DIR}/facts_snapshot_${STAMP}.json"
  echo "[backup] JSON snapshot copied → ${JSON_DIR}/facts_snapshot_${STAMP}.json"
else
  echo "[backup] WARN: no JSON snapshot produced"
fi

# Retain 14 days of dumps
find "${BACKUP_DIR}" -type f -name 'facts_pg_*.sql.gz' -mtime +14 -delete 2>/dev/null || true
find "${JSON_DIR}" -type f -name 'facts_snapshot_*.json' -mtime +14 -delete 2>/dev/null || true

echo "[backup] Done ${STAMP}"
