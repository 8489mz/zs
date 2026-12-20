#!/bin/bash
# استرجاع من الملف المجمّع اليومي أو النسخة الساعية المشفّرة مباشرة، مع تحقق إلزامي قبل الضخ.
# التثبيت: يُشغَّل من داخل المستودع على السيرفر:
#   bash /var/www/zsystems/app/deploy/scripts/zsystems-restore.sh <أمر> ...
#
#   list   <bundle>                       عرض محتوى الملف (العملاء والنسخة الكاملة والمرفقات)
#   full   <bundle|hourly.sql.gz.enc|dump.sql.gz>
#                                         السيرفر كله — على قاعدة بيانات فاضية فقط (سيرفر جديد)
#   uploads <bundle> [target-backend-dir] استخراج مرفقات المشتريات (uploads/purchases) من الحزمة اليومية
#   tenant <bundle> <slug أو tenant-id>   استرجاع عميل واحد من الملف، باقي العملاء لا يُمسّون
#   tenant-file <file.zsbak> <tenant-id>  استرجاع عميل من حزمة منفردة (مثلاً راجعة من الديسكتوب)
#
# قبل أي استرجاع لعميل تُؤخذ نسخة أمان كاملة من القاعدة في /var/backups/zsystems/pre-restore-*.
# الملف المشفّر يُفك تلقائياً بـ /etc/zsystems/backup-passphrase (PBKDF2 200,000 iter مع توافق خلفي للنسخ الأقدم).
set -euo pipefail
umask 077 # INV-CORE6-BACKUP-UMASK: dumps/keys never world-readable

APP_BACKEND="/var/www/zsystems/app/backend"
PASSPHRASE_FILE="/etc/zsystems/backup-passphrase"
CONTAINER="zsystems-postgres"
DB_NAME="zsystems_db"
DB_USER="postgres"
BACKUP_DIR="/var/backups/zsystems"
WORK_DIR=""

cleanup() {
  if [ -n "${WORK_DIR:-}" ] && [ -d "$WORK_DIR" ]; then
    rm -rf "$WORK_DIR"
  fi
}
trap cleanup EXIT

usage() { sed -n '2,14p' "$0" >&2; exit 1; }
[ $# -ge 2 ] || usage

COMMAND="$1"
INPUT=$(readlink -f "$2")
[ -r "$INPUT" ] || { echo "Cannot read $2" >&2; exit 1; }

PASS_ARGS=()
[ -r "$PASSPHRASE_FILE" ] && PASS_ARGS=(--passphrase-file "$PASSPHRASE_FILE")

tool() { (cd "$APP_BACKEND" && /usr/bin/node --env-file=.env dist/tools/zs-backup-tool.js "$@"); }
psql_q() { sudo docker exec "$CONTAINER" psql -U "$DB_USER" -d "$DB_NAME" -At -c "$1"; }

decrypt_sql_gz() {
  local src="$1"
  local dst="$2"
  if [ ! -s "$PASSPHRASE_FILE" ]; then
    echo "Passphrase file $PASSPHRASE_FILE is missing or empty" >&2
    return 1
  fi
  # المعيار الموحّد (PBKDF2 200,000 iter + sha256) مع التحقق الفوري من سلامة gzip.
  if openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -md sha256 \
    -in "$src" -out "$dst" -pass "file:$PASSPHRASE_FILE" 2>/dev/null \
    && gzip -t "$dst" 2>/dev/null; then
    return 0
  fi
  rm -f "$dst"
  # توافق خلفي مؤقت للنسخ الساعية الأقدم من 2026-12-16 (الافتراضي في OpenSSL: 10,000 iter).
  if openssl enc -d -aes-256-cbc -pbkdf2 \
    -in "$src" -out "$dst" -pass "file:$PASSPHRASE_FILE" 2>/dev/null \
    && gzip -t "$dst" 2>/dev/null; then
    echo "NOTE: Decrypted legacy hourly backup using OpenSSL default PBKDF2 iterations (10000)." >&2
    return 0
  fi
  rm -f "$dst"
  echo "Failed to decrypt $(basename "$src") with $PASSPHRASE_FILE (tried iter=200000 and legacy iter=10000)." >&2
  return 1
}

verify_sql_gz() {
  local gz_file="$1"
  if [ ! -s "$gz_file" ]; then
    echo "Extracted dump file is missing or empty." >&2
    return 1
  fi
  if ! gzip -t "$gz_file"; then
    echo "Gzip integrity check (gzip -t) failed — refusing to restore corrupted dump." >&2
    return 1
  fi
  if ! gzip -cd "$gz_file" | tail -n 5 | grep -q "PostgreSQL database dump complete"; then
    echo "Dump is incomplete (missing 'PostgreSQL database dump complete' footer) — refusing to restore." >&2
    return 1
  fi
}

safety_dump() {
  mkdir -p "$BACKUP_DIR"
  local file="$BACKUP_DIR/pre-restore-$(date +%Y%m%d_%H%M%S).sql.gz"
  sudo docker exec "$CONTAINER" pg_dump -U "$DB_USER" "$DB_NAME" | gzip > "$file"
  gzip -t "$file" || { echo "Safety dump failed gzip integrity check - stopping" >&2; exit 1; }
  gzip -cd "$file" | tail -n 5 | grep -q "PostgreSQL database dump complete" || { echo "Safety dump failed - stopping" >&2; exit 1; }
  echo "Safety copy of the current database: $file"
}

tenant_account() {
  # the account id most users of this tenant carry (tenancy column, not the chart of accounts)
  local acc
  acc=$(psql_q "select account_id from users where tenant_id = '$1' group by 1 order by count(*) desc limit 1")
  echo "${acc:-$1}"
}

case "$COMMAND" in
  list)
    tool list --in "$INPUT" "${PASS_ARGS[@]}"
    ;;

  uploads)
    TARGET_BACKEND="${3:-$APP_BACKEND}"
    [ -d "$TARGET_BACKEND" ] || { echo "Target backend directory does not exist: $TARGET_BACKEND" >&2; exit 1; }
    WORK_DIR=$(mktemp -d /tmp/zs-restore-XXXXXX)
    UPLOADS_TAR="$WORK_DIR/purchases.tar.gz"
    tool extract --in "$INPUT" --entry uploads/purchases.tar.gz --out "$UPLOADS_TAR" "${PASS_ARGS[@]}"
    gzip -t "$UPLOADS_TAR" || { echo "Corrupted uploads/purchases.tar.gz archive" >&2; exit 1; }
    tar -xzf "$UPLOADS_TAR" -C "$TARGET_BACKEND"
    echo "Purchase attachments restored into $TARGET_BACKEND/uploads/purchases"
    ;;

  full)
    TABLES=$(psql_q "select count(*) from pg_tables where schemaname = 'public'")
    if [ "$TABLES" != "0" ]; then
      echo "The database already has $TABLES tables. A full restore is only for an EMPTY database (new server)." >&2
      echo "To restore one shop, use: $0 tenant <bundle> <slug>" >&2
      exit 1
    fi

    WORK_DIR=$(mktemp -d /tmp/zs-restore-XXXXXX)
    SQL_GZ="$WORK_DIR/dump.sql.gz"
    RESTORE_LOG="$WORK_DIR/restore.log"

    case "$INPUT" in
      *.zip|*.zip.enc)
        tool extract --in "$INPUT" --entry full/zsystems_db.sql.gz --out "$SQL_GZ" "${PASS_ARGS[@]}"
        ;;
      *.sql.gz.enc)
        decrypt_sql_gz "$INPUT" "$SQL_GZ"
        ;;
      *.sql.gz)
        cp "$INPUT" "$SQL_GZ"
        ;;
      *)
        echo "Unsupported backup file format: $(basename "$INPUT") (expected .zip.enc, .zip, .sql.gz.enc, or .sql.gz)" >&2
        exit 1
        ;;
    esac

    verify_sql_gz "$SQL_GZ"

    set +e
    gzip -cd "$SQL_GZ" | sudo docker exec -i "$CONTAINER" psql -U "$DB_USER" -d "$DB_NAME" -q > "$RESTORE_LOG" 2>&1
    PIPE_STATUSES=("${PIPESTATUS[@]}")
    set -e

    GUNZIP_STATUS="${PIPE_STATUSES[0]:-1}"
    PSQL_STATUS="${PIPE_STATUSES[1]:-1}"
    ERROR_COUNT=$(grep -cE '^(ERROR|FATAL):' "$RESTORE_LOG" || true)

    if [ "$GUNZIP_STATUS" -ne 0 ] || [ "$PSQL_STATUS" -ne 0 ] || [ "${ERROR_COUNT:-0}" -gt 0 ]; then
      echo "Full restore FAILED (gunzip=$GUNZIP_STATUS, psql=$PSQL_STATUS, errors=${ERROR_COUNT:-0}):" >&2
      grep -E '^(ERROR|FATAL):' "$RESTORE_LOG" | head -n 20 >&2 || tail -n 20 "$RESTORE_LOG" >&2
      exit 1
    fi

    echo "Full restore completed cleanly with 0 errors from $(basename "$INPUT")."
    ;;

  tenant|tenant-file)
    [ $# -ge 3 ] || usage
    PICK="$3"
    [[ "$PICK" =~ ^[A-Za-z0-9_-]+$ ]] || { echo "Invalid tenant name: $PICK" >&2; exit 1; }
    if [ "$COMMAND" = "tenant" ]; then
      TENANT_ID=$(psql_q "select id from tenants where id = '$PICK' or slug = '$PICK' limit 1")
    else
      TENANT_ID=$(psql_q "select id from tenants where id = '$PICK' limit 1")
    fi
    [ -n "$TENANT_ID" ] || { echo "No tenant '$PICK' on this server" >&2; exit 1; }
    ACCOUNT_ID=$(tenant_account "$TENANT_ID")
    echo "Restoring tenant $TENANT_ID (account $ACCOUNT_ID). Other tenants are not touched."
    safety_dump
    if [ "$COMMAND" = "tenant" ]; then
      tool import-tenant --in "$INPUT" --pick "$PICK" --tenant "$TENANT_ID" --account "$ACCOUNT_ID" --mode cloud "${PASS_ARGS[@]}"
    else
      tool import-tenant --in "$INPUT" --tenant "$TENANT_ID" --account "$ACCOUNT_ID" --mode cloud "${PASS_ARGS[@]}"
    fi
    ;;

  *)
    usage
    ;;
esac
