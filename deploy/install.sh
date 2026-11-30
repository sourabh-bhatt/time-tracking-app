#!/usr/bin/env bash
# One-command installer for the Time Tracker dashboard + LiteLLM gateway on the
# existing Ubuntu host (which already serves gitea/excalidraw/crm via nginx).
#
#   cd /opt/tracker-app
#   sudo bash deploy/install.sh
#
# Idempotent: safe to re-run. It does NOT modify the existing nginx vhosts, and
# it does not stop or reconfigure the containers already running here.
#
# What it does:
#   1. swap + docker + ufw            (delegates to deploy/ec2-setup.sh)
#   2. validates deploy/.env.prod
#   3. loads the tracker image        (expects /tmp/tracker.tar if not present)
#   4. docker compose up -d           (tracker + litellm + postgres)
#   5. installs the two nginx vhosts and reloads nginx
#   6. runs certbot once DNS points at this host
#   7. prints the verification URLs
set -euo pipefail

TRACKER_HOST="${TRACKER_HOST:-resources.blueskyonline.org}"
LITELLM_HOST="${LITELLM_HOST:-litellm.blueskyonline.org}"
LETSENCRYPT_EMAIL="${LETSENCRYPT_EMAIL:-}"
IMAGE="${IMAGE:-tracker-app:latest}"

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

ENV_FILE=deploy/.env.prod
COMPOSE=(docker compose --env-file "$ENV_FILE" -f docker-compose.prod.yml)

info() { printf '\n== %s ==\n' "$*"; }
ok()   { printf '   [ok] %s\n' "$*"; }
warn() { printf '   [!!] %s\n' "$*"; }
die()  { printf '\nERROR: %s\n' "$*" >&2; exit 1; }

[[ $EUID -eq 0 ]] || die "run this with sudo:  sudo bash deploy/install.sh"

# ---------------------------------------------------------------- 1. host prep
info "host preparation (swap, docker, ufw)"
if bash deploy/ec2-setup.sh >/tmp/ec2-setup.log 2>&1; then
    ok "swap/docker/ufw ready (log: /tmp/ec2-setup.log)"
else
    tail -20 /tmp/ec2-setup.log || true
    die "deploy/ec2-setup.sh failed - see /tmp/ec2-setup.log"
fi

# ------------------------------------------------------------------ 2. secrets
info "checking $ENV_FILE"
[[ -f $ENV_FILE ]] || die "missing $ENV_FILE. Run:
  cp deploy/.env.prod.example deploy/.env.prod
  chmod 600 deploy/.env.prod
  nano deploy/.env.prod"

REQUIRED=(AUTH_SESSION_SECRET AUTH_ADMIN_PASSWORD_HASH AUTH_SOURABH_PASSWORD_HASH
          AUTH_PRAYASH_PASSWORD_HASH AWS_REGION AWS_S3_BUCKET
          GOOGLE_SERVICE_ACCOUNT_EMAIL GOOGLE_PRIVATE_KEY
          LITELLM_MASTER_KEY LITELLM_SALT_KEY POSTGRES_PASSWORD DEEPSEEK_API_KEY)

blank=()
for key in "${REQUIRED[@]}"; do
    value="$(grep -E "^${key}=" "$ENV_FILE" | head -1 | cut -d= -f2- || true)"
    if [[ -z ${value//[[:space:]]/} || $value == "sk-" ]]; then
        blank+=("$key")
    fi
done
if (( ${#blank[@]} )); then
    die "these are still blank/placeholder in $ENV_FILE: ${blank[*]}"
fi
ok "all required values present"

PORT_TRACKER="$(grep -E '^TRACKER_PORT=' "$ENV_FILE" | cut -d= -f2 || true)"
PORT_LLM="$(grep -E '^LLM_PORT=' "$ENV_FILE" | cut -d= -f2 || true)"
PORT_TRACKER="${PORT_TRACKER:-3100}"
PORT_LLM="${PORT_LLM:-4100}"

for port in "$PORT_TRACKER" "$PORT_LLM"; do
    if ss -tlnH "sport = :$port" | grep -q .; then
        die "port $port is already in use on this host. Change TRACKER_PORT/LLM_PORT in $ENV_FILE and re-run."
    fi
done
ok "loopback ports $PORT_TRACKER and $PORT_LLM are free"

# -------------------------------------------------------------------- 3. image
info "tracker image"
if docker image inspect "$IMAGE" >/dev/null 2>&1; then
    ok "$IMAGE already loaded"
elif [[ -f /tmp/tracker.tar ]]; then
    docker load -i /tmp/tracker.tar >/dev/null
    ok "loaded $IMAGE from /tmp/tracker.tar"
else
    die "$IMAGE not found and no /tmp/tracker.tar. On your workstation run
  docker build -t $IMAGE .
  docker save $IMAGE -o tracker.tar
  scp tracker.tar ubuntu@<this-host>:/tmp/
(do not build on this 1 GB instance - it will run out of memory)"
fi

# ----------------------------------------------------------------- 4. compose
info "starting containers"
"${COMPOSE[@]}" up -d
"${COMPOSE[@]}" ps

wait_for_port() {
    local port=$1 name=$2 i
    for i in $(seq 1 90); do
        if (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then
            exec 3>&- 3<&-
            ok "$name listening on 127.0.0.1:$port"
            return 0
        fi
        sleep 2
    done
    warn "$name did not open 127.0.0.1:$port in 3 minutes"
    return 1
}

wait_for_port "$PORT_TRACKER" "tracker" || "${COMPOSE[@]}" logs --tail 40 tracker
wait_for_port "$PORT_LLM" "litellm" || "${COMPOSE[@]}" logs --tail 40 litellm

# ------------------------------------------------------------------- 5. nginx
info "nginx vhosts"
for conf in resources.blueskyonline.org litellm.blueskyonline.org; do
    install -m 0644 "deploy/nginx/$conf.conf" "/etc/nginx/sites-available/$conf.conf"
    ln -sfn "/etc/nginx/sites-available/$conf.conf" "/etc/nginx/sites-enabled/$conf.conf"
done
if nginx -t 2>/tmp/nginx-test.log; then
    systemctl reload nginx
    ok "nginx reloaded with both vhosts"
else
    cat /tmp/nginx-test.log
    die "nginx -t failed - the two new vhosts are enabled but nginx is still running the previous config"
fi

# --------------------------------------------------------------------- 6. TLS
info "TLS certificates"
public_ip="$(curl -fsS --max-time 10 https://checkip.amazonaws.com 2>/dev/null | tr -d '[:space:]' || true)"
resolved_t="$(getent ahostsv4 "$TRACKER_HOST" | awk 'NR==1{print $1}' || true)"
resolved_l="$(getent ahostsv4 "$LITELLM_HOST" | awk 'NR==1{print $1}' || true)"

if [[ -z $public_ip || $resolved_t != "$public_ip" || $resolved_l != "$public_ip" ]]; then
    warn "DNS is not pointing here yet, so TLS was skipped."
    warn "  $TRACKER_HOST -> ${resolved_t:-<no record>}"
    warn "  $LITELLM_HOST -> ${resolved_l:-<no record>}"
    warn "  this host     -> ${public_ip:-<unknown>}"
    warn "Add the two A records, wait for propagation, then re-run this script."
elif ! command -v certbot >/dev/null 2>&1; then
    warn "certbot is not installed. Install it, then re-run:
   sudo snap install --classic certbot && sudo ln -sf /snap/bin/certbot /usr/bin/certbot"
elif [[ -z $LETSENCRYPT_EMAIL ]]; then
    warn "certbot needs an account email. Re-run with:
   sudo LETSENCRYPT_EMAIL=you@blueskyonline.org bash deploy/install.sh"
else
    if certbot --nginx -d "$TRACKER_HOST" -d "$LITELLM_HOST" \
            --redirect --non-interactive --agree-tos -m "$LETSENCRYPT_EMAIL"; then
        nginx -t && systemctl reload nginx
        ok "certificates issued; HTTP now redirects to HTTPS"
    else
        warn "certbot failed - see its output above. The sites still work over HTTP."
    fi
fi

# -------------------------------------------------------------- 7. verification
info "verification"
for url in "https://$TRACKER_HOST/login" "https://$LITELLM_HOST/health/liveliness"; do
    code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 "$url" || echo 000)"
    printf '   %-58s HTTP %s\n' "$url" "$code"
done
master_key="$(grep -E '^LITELLM_MASTER_KEY=' "$ENV_FILE" | cut -d= -f2-)"
printf '   %-58s\n' "GET https://$LITELLM_HOST/v1/models with the master key:"
curl -s -o /dev/null -w '      HTTP %{http_code}\n' --max-time 20 \
    -H "Authorization: Bearer $master_key" "https://$LITELLM_HOST/v1/models" || true

cat <<EOF

==========================================================================
Done.

  Time Tracker   https://$TRACKER_HOST
  LiteLLM UI     https://$LITELLM_HOST/ui      (username: admin)
  LiteLLM API    https://$LITELLM_HOST/v1      (model: deepseek-v4-flash)

  LiteLLM admin password = LITELLM_MASTER_KEY from $ENV_FILE

Next steps:
  1. Log into the dashboard and open /report to confirm S3 access works.
  2. In the LiteLLM UI create one virtual key per person/app, set a budget,
     then send one request and confirm it shows under Usage / Logs.
  3. Install the nightly database backup:
       sudo crontab -e
       15 3 * * * /bin/bash $ROOT_DIR/deploy/backup-postgres.sh >> /var/log/tracker-backup.log 2>&1

Rollback (leaves gitea/excalidraw/crm untouched):
  sudo rm /etc/nginx/sites-enabled/resources.blueskyonline.org.conf \\
          /etc/nginx/sites-enabled/litellm.blueskyonline.org.conf
  sudo systemctl reload nginx
  cd $ROOT_DIR && ${COMPOSE[*]} down
==========================================================================
EOF

