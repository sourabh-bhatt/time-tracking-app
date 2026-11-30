#!/usr/bin/env bash
# One-time host preparation for the Ubuntu EC2 instance.
# Safe to re-run: every step checks before it changes anything.
#
#   sudo bash deploy/ec2-setup.sh
#
# Creates a 2 GB swap file (the instance has 1 GB RAM and the stack needs it),
# installs Docker Engine + the Compose plugin, and opens only 80/443 in ufw.
set -euo pipefail

SWAP_FILE=/swapfile
SWAP_SIZE=2G

if [[ $EUID -ne 0 ]]; then
    echo "Run this with sudo." >&2
    exit 1
fi

echo "== swap =="
if swapon --show | grep -q "$SWAP_FILE"; then
    echo "swap already active"
else
    if [[ ! -f $SWAP_FILE ]]; then
        fallocate -l "$SWAP_SIZE" "$SWAP_FILE" || dd if=/dev/zero of="$SWAP_FILE" bs=1M count=2048
        chmod 600 "$SWAP_FILE"
        mkswap "$SWAP_FILE"
    fi
    swapon "$SWAP_FILE"
    grep -q "$SWAP_FILE" /etc/fstab || echo "$SWAP_FILE none swap sw 0 0" >> /etc/fstab
    echo "swap enabled"
fi
# Use swap only under real pressure so the container memory stays in RAM.
sysctl -w vm.swappiness=10 >/dev/null
grep -q '^vm.swappiness' /etc/sysctl.conf || echo 'vm.swappiness=10' >> /etc/sysctl.conf

echo "== docker =="
if command -v docker >/dev/null 2>&1; then
    echo "docker already installed: $(docker --version)"
else
    apt-get update
    apt-get install -y ca-certificates curl gnupg
    install -m 0755 -d /etc/apt/keyrings
    curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
    chmod a+r /etc/apt/keyrings/docker.asc
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
        > /etc/apt/sources.list.d/docker.list
    apt-get update
    apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
fi

# Ubuntu's `docker.io` package does NOT include the Compose v2 plugin, so an
# instance that already has docker may still lack `docker compose`. Without
# this the stack cannot start at all.
if docker compose version >/dev/null 2>&1; then
    echo "docker compose available: $(docker compose version --short 2>/dev/null || echo ok)"
else
    echo "installing the Docker Compose v2 plugin"
    apt-get update
    if ! apt-get install -y docker-compose-v2 2>/dev/null; then
        if ! apt-get install -y docker-compose-plugin 2>/dev/null; then
            echo "ERROR: could not install the Compose v2 plugin." >&2
            echo "Install it manually, then re-run:" >&2
            echo "  sudo apt-get install -y docker-compose-v2" >&2
            exit 1
        fi
    fi
    docker compose version
fi

# The stack runs four containers on 1 GB; keep Docker's own log files bounded
# (docker-compose.prod.yml also sets per-service limits).
mkdir -p /etc/docker
if [[ ! -f /etc/docker/daemon.json ]]; then
    cat > /etc/docker/daemon.json <<'JSON'
{
  "log-driver": "json-file",
  "log-opts": { "max-size": "10m", "max-file": "3" }
}
JSON
    systemctl restart docker
fi

echo "== firewall =="
if command -v ufw >/dev/null 2>&1; then
    ufw allow 22/tcp
    ufw allow 80/tcp
    ufw allow 443/tcp
    echo "ufw rules present (SSH, HTTP, HTTPS). 3000/4000 stay closed."
else
    echo "ufw not installed; rely on the EC2 security group for 80/443 and 22."
fi

echo "Done. Next: deploy/.env.prod, then docker compose -f docker-compose.prod.yml up -d --build"
