#!/bin/bash
# النسخ الاحتياطي لقاعدة بيانات الإنتاج على سيرفر أوراكل. وضعان:
#
#   backup.sh            (daily)  النسخة الكاملة المجمّعة — كل الوجهات. الافتراضي.
#   backup.sh hourly     (hourly) نسخة خفيفة كل ساعة لتقليص ما يضيع عند العطل.
#
# التثبيت على السيرفر: /var/www/zsystems/backup.sh ويُشغَّل من crontab المستخدم ubuntu:
#   0 3 * * *  /var/www/zsystems/backup.sh        >> /var/backups/zsystems/backup.log 2>&1
#   30 * * * * /var/www/zsystems/backup.sh hourly >> /var/backups/zsystems/backup.log 2>&1
#
# --- الوضع اليومي (daily) ---
# الناتج ملف واحد مجمّع (bundle) فيه:
#   full/zsystems_db.sql.gz   نسخة السيرفر كله (pg_dump) لإعادة بناء سيرفر كامل
#   tenants/<slug>__<id>.zsbak حزمة جاهزة لكل عميل، لنقله لنسخة الديسكتوب أو استرجاعه وحده
#   uploads/purchases.tar.gz  مرفقات فواتير المشتريات (تُضمَّن تلقائياً إن كان المجلد غير فارغ)
#   manifest.json             القائمة وبصمة كل ملف
# الوجهات: محلياً في /var/backups/zsystems (14 يوماً)، وOracle Object Storage عبر رابط PAR في
# /etc/zsystems/backup-par-url، وGoogle Drive عبر rclone remote اسمه gdrive (90 يوماً).
#
# --- الوضع الساعي (hourly) — DEPLOY-7 ---
# النسخة اليومية وحدها تعني أن عطلاً الساعة الخامسة مساءً يضيّع يوم عمل كامل (RPO = 24 ساعة).
# الوضع الساعي يقصّ ذلك إلى ساعة واحدة: `pg_dump` مضغوط ومشفَّر، بلا تجميع حزم العملاء (وهو
# الجزء الثقيل)، يُحفظ محلياً 3 أيام ويُرفع إلى Google Drive بعمر 7 أيام.
# **لا يُرفع إلى Oracle Object Storage عمداً:** رابط الـPAR للكتابة فقط ولا يستطيع حذف القديم،
# فرفع 24 ملفاً يومياً إلى حساب Free Tier يملأ الحاوية بلا حدّ. الحماية الجغرافية الكاملة تبقى
# على النسخة اليومية، والساعية تحمي من الأعطال والحذف الخاطئ وفساد القاعدة.
#
# يُرفض التشغيل إذا غاب /etc/zsystems/backup-passphrase؛ كل نسخة تغادر السيرفر مشفرة
# (متوافق مع openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -md sha256).
# الاسترجاع: deploy/scripts/zsystems-restore.sh — ودليل كامل في docs/DISASTER_RECOVERY.md.
# تمرين استرجاع آلي أسبوعي: deploy/scripts/zsystems-restore-drill.sh (DEPLOY-8).
#
# الوجهتان الخارجيتان مستقلتان: فشل واحدة لا يمنع الأخرى، لكن السكربت يخرج بخطأ ويرسل تنبيه تليجرام.
#
# لو فشل تجميع الحزم لأي سبب، تُرفع نسخة pg_dump مشفرة بدلاً منها؛ لا يُسمح برفع dump خام.
set -euo pipefail
umask 077 # INV-CORE6-BACKUP-UMASK: dumps/keys never world-readable

MODE="${1:-daily}"
case "$MODE" in
  daily|hourly) ;;
  *) echo "Usage: $0 [daily|hourly]" >&2; exit 1 ;;
esac

BACKUP_DIR="/var/backups/zsystems"
PAR_URL_FILE="/etc/zsystems/backup-par-url"
PASSPHRASE_FILE="/etc/zsystems/backup-passphrase"
TELEGRAM_FILE="/etc/zsystems/telegram.env"
APP_BACKEND="/var/www/zsystems/app/backend"
GDRIVE_REMOTE="gdrive"
GDRIVE_DIR="zsystems-backups"
GDRIVE_KEEP_DAYS=90
GDRIVE_HOURLY_KEEP_DAYS=7
CONTAINER="zsystems-postgres"
DB_NAME="zsystems_db"
DB_USER="postgres"
KEEP_DAYS=14
HOURLY_KEEP_DAYS=3
HOST_LABEL="$(hostname)"

DAILY_OK_FILE="$BACKUP_DIR/.last-daily-ok"
GDRIVE_OK_FILE="$BACKUP_DIR/.last-gdrive-ok"
DAILY_ERROR_FILE="$BACKUP_DIR/.last-daily-error"
HOURLY_ERROR_FILE="$BACKUP_DIR/.last-hourly-error"
if [ "$MODE" = "hourly" ]; then
  ERROR_STATUS_FILE="$HOURLY_ERROR_FILE"
else
  ERROR_STATUS_FILE="$DAILY_ERROR_FILE"
fi

ts_now() {
  date -u +"%Y-%m-%dT%H:%M:%SZ"
}

send_telegram() {
  local text="$1"
  if [ -r "$TELEGRAM_FILE" ]; then
    # Non-blocking / fail-soft inside subshell so Telegram outage never breaks backup exit flow
    (
      # shellcheck disable=SC1090
      source "$TELEGRAM_FILE"
      if [ -n "${TELEGRAM_BOT_TOKEN:-}" ] && [ -n "${TELEGRAM_CHAT_ID:-}" ]; then
        printf 'url = "https://api.telegram.org/bot%s/sendMessage"\n' "$TELEGRAM_BOT_TOKEN" | curl -s -m 15 -K - -X POST \
          --data-urlencode "chat_id=${TELEGRAM_CHAT_ID}" \
          --data-urlencode "text=${text}" > /dev/null 2>&1 || true
      fi
    ) || true
  fi
}

record_error() {
  local msg="$1"
  local now
  now="$(ts_now)"
  echo "[$now] ERROR: $msg" >&2
  mkdir -p "$BACKUP_DIR" 2>/dev/null || true
  printf '[%s] [%s] ERROR: %s\n' "$now" "$MODE" "$msg" > "$ERROR_STATUS_FILE" 2>/dev/null || true
  send_telegram "تنبيه النسخ الاحتياطي - ${HOST_LABEL} (${MODE}): فشل — ${msg}"
}

# النسخ الخارجية تحتوي بيانات كل العملاء. لا نبدأ النسخ أصلاً من غير مفتاح تشفير صالح؛
# رفع dump خام أو bundle غير مشفر أخطر من تأخير النسخة والإبلاغ بالفشل.
if [ ! -s "$PASSPHRASE_FILE" ]; then
  record_error "$PASSPHRASE_FILE is missing or empty; refusing to create or upload an unencrypted backup"
  exit 1
fi

mkdir -p "$BACKUP_DIR"
TIMESTAMP=$(date +"%Y%m%d_%H%M%S")
if [ "$MODE" = "hourly" ]; then
  DUMP_FILE="$BACKUP_DIR/zsystems_hourly_$TIMESTAMP.sql.gz"
else
  DUMP_FILE="$BACKUP_DIR/zsystems_db_$TIMESTAMP.sql.gz"
fi
TMP_FILE="$DUMP_FILE.partial"
FAILED=0

# بدون -t: الطرفية الوهمية تحقن \r في المخرجات فتفسد ملف SQL.
if ! sudo docker exec "$CONTAINER" pg_dump -U "$DB_USER" "$DB_NAME" | gzip > "$TMP_FILE"; then
  rm -f "$TMP_FILE"
  record_error "pg_dump failed for database $DB_NAME"
  exit 1
fi

# نسخة سليمة يجب أن تنتهي بسطر إكمال pg_dump.
if ! gzip -cd "$TMP_FILE" | tail -n 5 | grep -q "PostgreSQL database dump complete"; then
  rm -f "$TMP_FILE"
  record_error "pg_dump output incomplete, backup discarded"
  exit 1
fi
mv "$TMP_FILE" "$DUMP_FILE"
echo "[$(ts_now)] [$MODE] Database dump created: $DUMP_FILE ($(du -h "$DUMP_FILE" | cut -f1))"

if [ "$MODE" = "hourly" ]; then
  # نسخة الساعة: تشفير مباشر بلا تجميع حزم العملاء. نفس خوارزمية الملف المجمّع
  # حتى يفكّها نفس الأمر المذكور في دليل الاسترجاع.
  UPLOAD_FILE="$DUMP_FILE"
  ENC_FILE="$DUMP_FILE.enc"
  if openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -md sha256 -salt -in "$DUMP_FILE" -out "$ENC_FILE" -pass "file:$PASSPHRASE_FILE"; then
    rm -f "$DUMP_FILE"
    UPLOAD_FILE="$ENC_FILE"
  else
    rm -f "$DUMP_FILE" "$ENC_FILE"
    record_error "hourly encryption failed - deleting the plain dump and uploading nothing"
    exit 1
  fi

  # Retention cleanup must never fail the backup (or the deploy that
  # runs it pre-migration): an undeletable old file is a warning.
  find "$BACKUP_DIR" -type f -name "zsystems_hourly_*" -mtime +"$HOURLY_KEEP_DAYS" -delete || echo "[$(ts_now)] WARNING: hourly retention cleanup incomplete" >&2

  if command -v rclone > /dev/null && rclone listremotes --contimeout 10s --timeout 15s 2>/dev/null | grep -qx "$GDRIVE_REMOTE:"; then
    # Background upload so that neither the deployment pipeline nor crontab blocks indefinitely on Google Drive network latency.
    # Timeouts are strictly enforced: 15s connect, 180s transfer, 2 retries.
    (
      if rclone copy "$UPLOAD_FILE" "$GDRIVE_REMOTE:$GDRIVE_DIR" --contimeout 15s --timeout 180s --retries 2; then
        echo "[$(ts_now)] [hourly] Google Drive copy uploaded: $(basename "$UPLOAD_FILE")"
        ts_now > "$GDRIVE_OK_FILE" 2>/dev/null || true
        rm -f "$HOURLY_ERROR_FILE" 2>/dev/null || true
        rclone delete "$GDRIVE_REMOTE:$GDRIVE_DIR" --min-age "${GDRIVE_HOURLY_KEEP_DAYS}d" \
          --include "zsystems_hourly_*" \
          || echo "[$(ts_now)] WARNING: Google Drive cleanup of old hourly backups failed" >&2
      else
        record_error "[hourly] Google Drive upload failed for $(basename "$UPLOAD_FILE") (check rclone/OAuth token)"
      fi
    ) >> "$BACKUP_DIR/backup.log" 2>&1 &
    echo "[$(ts_now)] [hourly] Local encrypted snapshot ready; Google Drive upload dispatched in background (PID $!)"
  else
    record_error "[hourly] Google Drive unavailable: rclone missing or remote '$GDRIVE_REMOTE' not configured/unreachable"
  fi

  exit 0
fi

# الملف المجمّع
UPLOAD_FILE="$DUMP_FILE"
BUNDLE_FILE="$BACKUP_DIR/zsystems_backup_$TIMESTAMP.zip"
PASS_ARGS=()
BUNDLE_FILE="$BUNDLE_FILE.enc"
PASS_ARGS=(--passphrase-file "$PASSPHRASE_FILE")

# إدراج مرفقات فواتير المشتريات (./uploads/purchases) داخل الحزمة اليومية إن كانت موجودة وغير فارغة.
PURCHASES_UPLOADS_DIR="$APP_BACKEND/uploads/purchases"
UPLOADS_ARCHIVE=""
UPLOADS_ARGS=()
if [ -d "$PURCHASES_UPLOADS_DIR" ] && [ -n "$(find "$PURCHASES_UPLOADS_DIR" -mindepth 1 -type f -print -quit 2>/dev/null)" ]; then
  UPLOADS_ARCHIVE="$BACKUP_DIR/.uploads_purchases_$TIMESTAMP.tar.gz"
  if tar -czf "$UPLOADS_ARCHIVE" -C "$APP_BACKEND" uploads/purchases; then
    UPLOADS_ARGS=(--uploads "$UPLOADS_ARCHIVE")
    echo "[$(ts_now)] Purchase attachments archived: $UPLOADS_ARCHIVE ($(du -h "$UPLOADS_ARCHIVE" | cut -f1))"
  else
    rm -f "$UPLOADS_ARCHIVE"
    UPLOADS_ARCHIVE=""
    FAILED=1
    record_error "failed to archive purchase attachments from $PURCHASES_UPLOADS_DIR"
  fi
fi

set +e
(cd "$APP_BACKEND" && /usr/bin/node --env-file=.env dist/tools/zs-backup-tool.js bundle \
  --full "$DUMP_FILE" --out "$BUNDLE_FILE" "${UPLOADS_ARGS[@]}" "${PASS_ARGS[@]}")
BUNDLE_STATUS=$?
set -e
[ -n "$UPLOADS_ARCHIVE" ] && rm -f "$UPLOADS_ARCHIVE"

if [ "$BUNDLE_STATUS" -eq 0 ] || [ "$BUNDLE_STATUS" -eq 2 ]; then
  if [ "$BUNDLE_STATUS" -eq 2 ]; then
    FAILED=1
    record_error "daily bundle had partial tenant packaging failures (exit 2); full dump preserved"
  fi
  UPLOAD_FILE="$BUNDLE_FILE"
  rm -f "$DUMP_FILE"                        # the bundle contains it
  echo "[$(ts_now)] Bundle created: $BUNDLE_FILE ($(du -h "$BUNDLE_FILE" | cut -f1))"
else
  rm -f "$BUNDLE_FILE"
  FAILED=1
  ENC_DUMP_FILE="$DUMP_FILE.enc"
  if ! openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -md sha256 -salt -in "$DUMP_FILE" -out "$ENC_DUMP_FILE" -pass "file:$PASSPHRASE_FILE"; then
    rm -f "$DUMP_FILE" "$ENC_DUMP_FILE"
    record_error "bundle failed (exit $BUNDLE_STATUS) and encrypted dump fallback failed; nothing uploaded"
    exit 1
  fi
  rm -f "$DUMP_FILE"
  UPLOAD_FILE="$ENC_DUMP_FILE"
  record_error "bundle failed (exit $BUNDLE_STATUS) - uploading encrypted full-database fallback"
fi

find "$BACKUP_DIR" -type f \( -name "zsystems_db_*.sql.gz*" -o -name "zsystems_backup_*" \) -mtime +"$KEEP_DAYS" -delete || echo "[$(ts_now)] WARNING: daily retention cleanup incomplete" >&2

OBJECT_NAME=$(basename "$UPLOAD_FILE")

if [ -r "$PAR_URL_FILE" ]; then
  PAR_URL=$(tr -d '[:space:]' < "$PAR_URL_FILE")
  HTTP_CODE=$(curl -sS -o /dev/null -w "%{http_code}" --max-time 900 -X PUT \
    --data-binary @"$UPLOAD_FILE" "${PAR_URL%/}/$OBJECT_NAME" || echo "000")
  if [ "$HTTP_CODE" = "200" ]; then
    echo "[$(ts_now)] Oracle Object Storage copy uploaded: $OBJECT_NAME"
  else
    record_error "Oracle Object Storage upload failed (HTTP $HTTP_CODE)"
    FAILED=1
  fi
else
  echo "[$(ts_now)] WARNING: $PAR_URL_FILE missing - no Oracle Object Storage copy" >&2
fi

if command -v rclone > /dev/null && rclone listremotes --contimeout 10s --timeout 15s 2>/dev/null | grep -qx "$GDRIVE_REMOTE:"; then
  if rclone copy "$UPLOAD_FILE" "$GDRIVE_REMOTE:$GDRIVE_DIR" --contimeout 15s --timeout 300s --retries 2; then
    echo "[$(ts_now)] Google Drive copy uploaded: $OBJECT_NAME"
    ts_now > "$GDRIVE_OK_FILE" 2>/dev/null || true
    rclone delete "$GDRIVE_REMOTE:$GDRIVE_DIR" --min-age "${GDRIVE_KEEP_DAYS}d" \
      --include "zsystems_db_*.sql.gz*" --include "zsystems_backup_*" \
      || echo "[$(ts_now)] WARNING: Google Drive cleanup of old backups failed" >&2
  else
    record_error "Google Drive upload failed for $OBJECT_NAME (check rclone/OAuth token)"
    FAILED=1
  fi
else
  record_error "Google Drive unavailable: rclone missing or remote '$GDRIVE_REMOTE' not configured/unreachable"
  FAILED=1
fi

if [ "$FAILED" -eq 0 ]; then
  ts_now > "$DAILY_OK_FILE" 2>/dev/null || true
  rm -f "$DAILY_ERROR_FILE" 2>/dev/null || true
fi

exit "$FAILED"
