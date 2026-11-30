#!/usr/bin/env bash
# Nightly LiteLLM database backup: pg_dump -> gzip -> S3.
#
#   sudo bash deploy/backup-postgres.sh
#
# Requires the AWS CLI and an instance role allowed to s3:PutObject on the
# backup prefix. Install the cron entry with:
#   sudo crontab -e
#   15 3 * * * /bin/bash /opt/tracker-app/deploy/backup-postgres.sh >> /var/log/tracker-backup.log 2>&1
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

# Read only the variables this script needs. Sourcing the whole file would run
# values containing spaces (e.g. TRACKING_TIME_LABEL=Eastern Time) as commands.
ENV_FILE="${ENV_FILE:-./deploy/.env.prod}"
read_env() {
    grep -E "^$1=" "$ENV_FILE" | head -1 | cut -d= -f2- || true
}

AWS_S3_BUCKET="$(read_env AWS_S3_BUCKET)"
AWS_S3_PREFIX="$(read_env AWS_S3_PREFIX)"
AWS_S3_PREFIX="${AWS_S3_PREFIX:-time-tracker}"
export AWS_S3_BUCKET AWS_S3_PREFIX

# The instance role (AmazonLightsailInstanceRole) has no S3 access, so the
# scoped IAM user keys from the env file are used for the upload.
AWS_ACCESS_KEY_ID="$(read_env AWS_ACCESS_KEY_ID)"
AWS_SECRET_ACCESS_KEY="$(read_env AWS_SECRET_ACCESS_KEY)"
AWS_REGION="$(read_env AWS_REGION)"
AWS_REGION="${AWS_REGION:-us-east-1}"
export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_REGION

: "${AWS_S3_BUCKET:?AWS_S3_BUCKET is not set in deploy/.env.prod}"
: "${AWS_ACCESS_KEY_ID:?AWS_ACCESS_KEY_ID is not set in deploy/.env.prod}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/tracker}"
RETENTION_DAYS="${RETENTION_DAYS:-14}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
FILE="$BACKUP_DIR/litellm-$STAMP.sql.gz"

mkdir -p "$BACKUP_DIR"

echo "[$(date -u +%FT%TZ)] dumping litellm database"
docker compose --env-file ./deploy/.env.prod -f docker-compose.prod.yml exec -T db \
    pg_dump --clean --if-exists -U litellm litellm | gzip -9 > "$FILE"

if [[ ! -s $FILE ]]; then
    echo "backup file is empty; aborting" >&2
    exit 1
fi

KEY="${AWS_S3_PREFIX:-time-tracker}/backups/litellm/$(basename "$FILE")"
echo "[$(date -u +%FT%TZ)] uploading to s3://$AWS_S3_BUCKET/$KEY"
aws s3 cp "$FILE" "s3://$AWS_S3_BUCKET/$KEY" --only-show-errors

find "$BACKUP_DIR" -name 'litellm-*.sql.gz' -mtime +"$RETENTION_DAYS" -delete
echo "[$(date -u +%FT%TZ)] done: $KEY"
