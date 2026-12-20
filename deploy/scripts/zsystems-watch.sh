#!/bin/bash
# مراقبة السيرفر من الداخل وإرسال تنبيه تليجرام لو حصل حاجة من غير ما حد يقول.
# السبب: أوراكل خفّضت حد السيرفرات المجانية للنص (يونيو 2026) من غير إعلان، ووقفت سيرفرات.
#
# التثبيت على السيرفر: /var/www/zsystems/watch.sh ويُشغَّل من crontab المستخدم ubuntu:
#   @reboot sleep 90 && /var/www/zsystems/watch.sh reboot >> /var/backups/zsystems/watch.log 2>&1
#   0 7 * * * /var/www/zsystems/watch.sh daily >> /var/backups/zsystems/watch.log 2>&1
#
# الفحوص:
#   - عدد الأنوية والرام أقل من المتوقع (المتوقع يُحفظ أول مرة في /etc/zsystems/expected-shape)
#   - السيرفر عمل restart (أوراكل بتعمل restart لما تغيّر المواصفات أو للصيانة)
#   - مفيش نسخة احتياطية جديدة من أكتر من 26 ساعة، أو فشل النسخة اليومية/الساعية/رفع Drive خلال آخر 24 ساعة
#   - القرص أكتر من 85%
#   - الباك إند أو قاعدة البيانات مش شغالين
#
# إعداد تليجرام في /etc/zsystems/telegram.env (صاحبه ubuntu، صلاحية 600):
#   TELEGRAM_BOT_TOKEN=...
#   TELEGRAM_CHAT_ID=...
# بدونه تُكتب التنبيهات في السجل فقط.
set -uo pipefail

MODE="${1:-daily}"
EXPECTED_FILE="/etc/zsystems/expected-shape"
TELEGRAM_FILE="/etc/zsystems/telegram.env"
BACKUP_DIR="/var/backups/zsystems"
BACKUP_LOG="$BACKUP_DIR/backup.log"
DAILY_OK_FILE="$BACKUP_DIR/.last-daily-ok"
GDRIVE_OK_FILE="$BACKUP_DIR/.last-gdrive-ok"
DAILY_ERROR_FILE="$BACKUP_DIR/.last-daily-error"
HOURLY_ERROR_FILE="$BACKUP_DIR/.last-hourly-error"
HOST_LABEL="$(hostname) ($(curl -s -m 5 https://ifconfig.me 2>/dev/null || echo '?'))"

CPUS=$(nproc)
MEM_GB=$(awk '/MemTotal/ {printf "%d", $2/1024/1024}' /proc/meminfo)
ALERTS=()
INFO=()

send() {
  local text="$1"
  echo "[$(date)] $text"
  if [ -r "$TELEGRAM_FILE" ]; then
    # shellcheck disable=SC1090
    source "$TELEGRAM_FILE"
    if [ -n "${TELEGRAM_BOT_TOKEN:-}" ] && [ -n "${TELEGRAM_CHAT_ID:-}" ]; then
      printf 'url = "https://api.telegram.org/bot%s/sendMessage"\n' "$TELEGRAM_BOT_TOKEN" | curl -s -m 15 -K - -X POST \
        --data-urlencode "chat_id=${TELEGRAM_CHAT_ID}" --data-urlencode "text=${text}" > /dev/null \
        || echo "[$(date)] WARNING: Telegram send failed"
    fi
  fi
}

# 1. Shape: first run records the current shape as expected.
if [ ! -r "$EXPECTED_FILE" ]; then
  if sudo mkdir -p /etc/zsystems && printf 'CPUS=%s\nMEM_GB=%s\n' "$CPUS" "$MEM_GB" | sudo tee "$EXPECTED_FILE" > /dev/null; then
    INFO+=("تم تسجيل المواصفات المتوقعة: ${CPUS} نواة و${MEM_GB} جيجا رام")
  fi
else
  EXP_CPUS=$(grep -E '^CPUS=' "$EXPECTED_FILE" | cut -d= -f2)
  EXP_MEM=$(grep -E '^MEM_GB=' "$EXPECTED_FILE" | cut -d= -f2)
  if [ "$CPUS" -lt "$EXP_CPUS" ] || [ "$MEM_GB" -lt "$((EXP_MEM - 1))" ]; then
    ALERTS+=("مواصفات السيرفر اتغيرت! دلوقتي ${CPUS} نواة و${MEM_GB} جيجا، والمتوقع ${EXP_CPUS} نواة و${EXP_MEM} جيجا. غالباً أوراكل صغّرت السيرفر.")
  elif [ "$CPUS" -gt "$EXP_CPUS" ] || [ "$MEM_GB" -gt "$((EXP_MEM + 1))" ]; then
    INFO+=("المواصفات زادت إلى ${CPUS} نواة و${MEM_GB} جيجا. لو ده مقصود حدّث ${EXPECTED_FILE}، ولو مش مقصود راجع الفاتورة.")
  fi
fi

# 2. Reboot notice
if [ "$MODE" = "reboot" ]; then
  INFO+=("السيرفر عمل restart الساعة $(uptime -s). لو إنت ماعملتوش، يبقى أوراكل (صيانة أو تغيير مواصفات).")
fi

# 3. Backup freshness + status-file & 24h error window (immune to hourly log volume)
LATEST=$(find "$BACKUP_DIR" -maxdepth 1 -type f \( -name 'zsystems_backup_*' -o -name 'zsystems_db_*.sql.gz*' \) -mmin -1560 -printf '%T@ %p\n' 2>/dev/null | sort -nr | head -1 | cut -d' ' -f2-)
if [ -z "$LATEST" ]; then
  ALERTS+=("مفيش نسخة احتياطية يومية جديدة من أكتر من 26 ساعة. راجع ${BACKUP_LOG}")
fi

BACKUP_ERR_REPORTED=0
if [ -s "$DAILY_ERROR_FILE" ]; then
  DAILY_ERR_LINE=$(head -n 1 "$DAILY_ERROR_FILE" | cut -c1-220)
  ALERTS+=("فشل في آخر نسخة يومية: ${DAILY_ERR_LINE}")
  BACKUP_ERR_REPORTED=1
fi

if [ -s "$HOURLY_ERROR_FILE" ]; then
  HOURLY_ERR_LINE=$(head -n 1 "$HOURLY_ERROR_FILE" | cut -c1-220)
  ALERTS+=("فشل في آخر نسخة ساعية: ${HOURLY_ERR_LINE}")
  BACKUP_ERR_REPORTED=1
fi

if [ -f "$GDRIVE_OK_FILE" ]; then
  if [ -z "$(find "$GDRIVE_OK_FILE" -mmin -1560 -print -quit 2>/dev/null)" ]; then
    ALERTS+=("آخر رفع ناجح إلى Google Drive أقدم من 26 ساعة — راجع rclone وتوكن OAuth في ${BACKUP_LOG}")
  fi
fi

# Fallback 24h scan of backup.log (ISO-8601 UTC lines) in case backup exited before writing status files.
if [ "$BACKUP_ERR_REPORTED" -eq 0 ] && [ -r "$BACKUP_LOG" ]; then
  CUTOFF_ISO=$(date -u -d '24 hours ago' +"%Y-%m-%dT%H:%M:%SZ" 2>/dev/null || true)
  DAILY_OK_ISO=""
  [ -r "$DAILY_OK_FILE" ] && DAILY_OK_ISO=$(tr -d '[:space:]' < "$DAILY_OK_FILE" 2>/dev/null || true)
  if [ -n "$CUTOFF_ISO" ]; then
    EFFECTIVE_CUTOFF="$CUTOFF_ISO"
    if [ -n "$DAILY_OK_ISO" ] && [[ "$DAILY_OK_ISO" > "$EFFECTIVE_CUTOFF" ]]; then
      EFFECTIVE_CUTOFF="$DAILY_OK_ISO"
    fi
    RECENT_ERR=$(awk -v cutoff="$EFFECTIVE_CUTOFF" '
      /ERROR/ && match($0, /^\[[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z\]/) {
        ts = substr($0, 2, 20)
        if (ts >= cutoff) last = $0
      }
      END { print last }
    ' "$BACKUP_LOG" 2>/dev/null)
    if [ -n "$RECENT_ERR" ]; then
      ALERTS+=("خطأ في سجل النسخ الاحتياطي خلال آخر 24 ساعة: $(printf '%s' "$RECENT_ERR" | cut -c1-220)")
    fi
  fi
fi

# 3-b. Hourly backup freshness (DEPLOY-7). Only checked on a server where hourly backups are
# actually installed: the absence of any hourly file at all means the cron line was never added,
# which is a setup choice, not an incident. Once they exist, a gap means they stopped.
HOURLY_ANY=$(find "$BACKUP_DIR" -maxdepth 1 -type f -name 'zsystems_hourly_*' -print -quit 2>/dev/null)
if [ -n "$HOURLY_ANY" ]; then
  HOURLY_FRESH=$(find "$BACKUP_DIR" -maxdepth 1 -type f -name 'zsystems_hourly_*' -mmin -185 -print -quit 2>/dev/null)
  if [ -z "$HOURLY_FRESH" ]; then
    ALERTS+=("النسخة الساعية متوقفة من أكتر من 3 ساعات — اللي ممكن يضيع رجع لـ24 ساعة. راجع ${BACKUP_LOG}")
  fi
fi

# 3-c. Weekly restore drill (DEPLOY-8): same logic — only judged where it is installed.
DRILL_LOG="$BACKUP_DIR/restore-drill.log"
if [ -r "$DRILL_LOG" ]; then
  if [ -z "$(find "$DRILL_LOG" -mmin -12960 -print -quit 2>/dev/null)" ]; then
    ALERTS+=("تمرين الاسترجاع الأسبوعي ما اشتغلش من أكتر من 9 أيام. راجع ${DRILL_LOG}")
  elif ! tail -n 40 "$DRILL_LOG" | grep -q "RESTORE DRILL OK"; then
    ALERTS+=("آخر تمرين استرجاع فشل: $(tail -n 40 "$DRILL_LOG" | grep -i "فشل\|ERROR" | tail -1 | cut -c1-200)")
  fi
fi

# 4. Disk
DISK=$(df --output=pcent / | tail -1 | tr -dc '0-9')
if [ "${DISK:-0}" -ge 85 ]; then
  ALERTS+=("القرص ممتلئ ${DISK}%")
fi

# 5. Application
READY=$(curl -s -m 10 -o /dev/null -w "%{http_code}" http://127.0.0.1:3000/api/health/ready || echo 000)
if [ "$READY" != "200" ]; then
  ALERTS+=("الباك إند أو قاعدة البيانات مش شغالين (health/ready = ${READY})")
fi

if [ ${#ALERTS[@]} -gt 0 ]; then
  MSG="تنبيه Z-Systems - ${HOST_LABEL}"
  for a in "${ALERTS[@]}"; do MSG+=$'\n- '"$a"; done
  for i in "${INFO[@]}"; do MSG+=$'\n- '"$i"; done
  send "$MSG"
  exit 1
fi

if [ ${#INFO[@]} -gt 0 ]; then
  MSG="Z-Systems - ${HOST_LABEL}"
  for i in "${INFO[@]}"; do MSG+=$'\n- '"$i"; done
  send "$MSG"
fi
echo "[$(date)] OK: ${CPUS} cpu, ${MEM_GB} GB, disk ${DISK}%, backup ${LATEST:-none}, ready ${READY}"
