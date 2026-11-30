#!/usr/bin/env bash
# Build the dashboard image on a workstation (never on the 1 GB instance) and
# ship it over SSH.
#
#   ./deploy/push-image.sh ubuntu@34.200.211.181 /opt/tracker-app
#
# For a repeatable pipeline, build the same Dockerfile in GitHub Actions and
# push to ECR instead; this script is the quick path.
set -euo pipefail

REMOTE_HOST="${1:-}"
REMOTE_DIR="${2:-/opt/tracker-app}"
IMAGE="${IMAGE:-tracker-app:latest}"

if [[ -z $REMOTE_HOST ]]; then
    echo "usage: $0 user@host [remote-dir]" >&2
    exit 1
fi

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

echo "== building $IMAGE =="
docker build -t "$IMAGE" .

echo "== exporting =="
TARBALL="$(mktemp -t tracker-app-XXXXXX.tar)"
trap 'rm -f "$TARBALL"' EXIT
docker save "$IMAGE" -o "$TARBALL"
gzip -f "$TARBALL"
TARBALL="${TARBALL}.gz"

echo "== uploading to $REMOTE_HOST =="
scp "$TARBALL" "$REMOTE_HOST:/tmp/tracker-app.tar.gz"

echo "== loading on $REMOTE_HOST =="
ssh "$REMOTE_HOST" "gunzip -f /tmp/tracker-app.tar.gz && docker load -i /tmp/tracker-app.tar && rm -f /tmp/tracker-app.tar"

cat <<EOF

Image loaded on $REMOTE_HOST.

Start the stack from $REMOTE_DIR:
  cd $REMOTE_DIR && docker compose --env-file deploy/.env.prod -f docker-compose.prod.yml up -d

EOF
