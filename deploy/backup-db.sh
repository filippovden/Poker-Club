#!/bin/bash
# Makes a consistent SQLite snapshot in ./backups and prunes copies older
# than 30 days. A plain cp can capture a database mid-transaction.
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DB_FILE="$APP_DIR/data.sqlite"
BACKUP_DIR="$APP_DIR/backups"
RETENTION_DAYS=30

if [ ! -f "$DB_FILE" ]; then
  echo "No database found at $DB_FILE — nothing to back up." >&2
  exit 1
fi

mkdir -p "$BACKUP_DIR"
TIMESTAMP="$(date +%Y%m%d-%H%M%S)"
BACKUP_FILE="$BACKUP_DIR/data-$TIMESTAMP.sqlite"
if ! command -v sqlite3 >/dev/null 2>&1; then
  echo "sqlite3 is required for a consistent backup." >&2
  exit 1
fi
sqlite3 -readonly "$DB_FILE" ".backup '$BACKUP_FILE'"
chmod 600 "$BACKUP_FILE"

find "$BACKUP_DIR" -name "data-*.sqlite" -mtime "+$RETENTION_DAYS" -delete

echo "Backed up to $BACKUP_FILE"
