# Deploying to AWS (single Ubuntu EC2 instance)

This is the production layout that replaces the Vercel project behind
`time-tracking-app-two-nu.vercel.app`.

| Piece | Runs on | Notes |
|---|---|---|
| Dashboard (Next.js) | `tracker` container | Stateless. Data lives in S3 + Google Sheets. |
| LiteLLM gateway + Admin UI | `litellm` container | DB-backed, so the UI, virtual keys, budgets and spend history work. |
| Postgres 16 | `db` container | Only reachable from the Docker network. |
| TLS + routing | **existing host nginx** | Already serves gitea/excalidraw/crm on 80/443. We add two vhosts to it; we do not replace it. |
| Desktop tracker (Electron) | employees' PCs | Unchanged; still uploads straight to S3. |

The two app containers publish on `127.0.0.1` only (`3100` and `4100` by
default). nginx terminates TLS and proxies the new subdomains to them, so this
stack cannot conflict with the sites already on the box.

Nothing in this folder touches the Electron build. `Dockerfile` builds the web
app only.

---

## 0. What you need before starting

1. **Static IP.** Confirm `34.200.211.37` is attached as a Lightsail **Static
   IP**. A plain dynamic public IP changes on stop/start and breaks DNS and
   certificates.
2. **Lightsail firewall.** Inbound `443` and `80` open to `0.0.0.0/0`. For
   `22`, note that the console's **browser SSH only works when SSH is allowed
   from "Any IPv4 address"** — restricting it to your own IP means you must use
   your own SSH client with the downloaded key. Do **not** open `3000`, `3100`,
   `4000` or `4100`; those stay on loopback.

3. **AWS credentials for S3 (Lightsail-specific).** Lightsail attaches
   `AmazonLightsailInstanceRole` to every instance, but **that role has no S3
   permissions and you cannot attach policies to it**. Pointing
   `getS3Client()` at the default credential chain therefore produces
   `AccessDenied` on every page. Put a scoped IAM user's keys in
   `deploy/.env.prod` instead (the same keys the Vercel deployment used):

   ```bash
   AWS_ACCESS_KEY_ID=...
   AWS_SECRET_ACCESS_KEY=...
   ```

   Give that user only what it needs:

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       {
         "Effect": "Allow",
         "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
         "Resource": "arn:aws:s3:::YOUR-TRACKER-BUCKET/time-tracker/*"
       },
       {
         "Effect": "Allow",
         "Action": ["s3:ListBucket"],
         "Resource": "arn:aws:s3:::YOUR-TRACKER-BUCKET",
         "Condition": { "StringLike": { "s3:prefix": ["time-tracker/*"] } }
       }
     ]
   }
   ```

4. **DNS.** In Route 53 → hosted zone `blueskyonline.org` → **Create record**,
   add `A` records for `resources` and `litellm` pointing at the Static IP
   (`34.200.211.37`, TTL 300). Both names are currently NXDOMAIN (there is no
   wildcard record), so they must be created before certbot can issue
   certificates. `gitea.` and `excalidraw.` are A records to the same IP;
   `crm.` is a CNAME to a Lightsail container service and is unrelated.



## 1. Preflight, then prepare the host (once)

This box is shared. Look before you install:

```bash
# who already owns 80/443, and are our ports free?
sudo ss -tlnp | grep -E ':(80|443|3000|3100|4000|4100)\b'
# what is already running?
docker ps --format 'table {{.Names}}\t{{.Image}}\t{{.Ports}}' 2>/dev/null || echo "no docker yet"
ls /etc/nginx/sites-enabled/
free -m; nproc; df -h /
```

Pick `TRACKER_PORT` / `LLM_PORT` from whatever is actually free (`3100`/`4100`
unless those are taken). `crm.blueskyonline.org` is itself a Next.js app, so
`3000` is very likely occupied — do not reuse it.

Then:

```bash
sudo apt-get update && sudo apt-get install -y git
sudo git clone <your-repo-url> /opt/tracker-app   # or rsync the checkout up
cd /opt/tracker-app
sudo bash deploy/ec2-setup.sh
```

`deploy/ec2-setup.sh` is idempotent and does three things:

- creates a **2 GB swapfile** — the instance has 1 GB RAM and already runs
  Gitea, Excalidraw and the CRM, so this stack needs the headroom (swappiness
  is lowered so containers stay in RAM);
- installs Docker Engine + the Compose plugin if absent;
- opens `22/80/443` in `ufw` (nginx already needs those).

It does **not** touch nginx, the existing vhosts, or any running container.
`daemon.json` is only written and Docker only restarted if no daemon config
exists yet — if Docker restarts, your existing containers come back via their
`restart:` policies.

You can also run `aws s3 cp` from this host for backups; install the AWS CLI
with `sudo snap install aws-cli --classic`.


## 2. Configure secrets

```bash
cd /opt/tracker-app
cp deploy/.env.prod.example deploy/.env.prod
chmod 600 deploy/.env.prod
nano deploy/.env.prod
```

Fill in:

- `TRACKER_PORT`, `LLM_PORT` (only if the preflight check showed different
  free ports)

- the four `AUTH_*` values (copy from `.env.local` / the old Vercel project —
  `AUTH_*_PASSWORD_HASH` must be the `scrypt:...` form; rotate them while you
  are here, the old ones were previously in source control)
- `AWS_REGION`, `AWS_S3_BUCKET`, `AWS_S3_PREFIX`, `USER_ID`,
  `TRACKING_TIMEZONE`, `TRACKING_TIME_LABEL`
- `GOOGLE_SERVICE_ACCOUNT_EMAIL`, `GOOGLE_PRIVATE_KEY` (keep newlines as the
  literal `\n` characters — `lib/google-sheets.ts` expands them)
- `LITELLM_MASTER_KEY`, `LITELLM_SALT_KEY`, `POSTGRES_PASSWORD`,
  `DEEPSEEK_API_KEY`

Leave `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / `AWS_SESSION_TOKEN`
empty (or out): the instance role handles them. Static keys stay only in the
employees' `.env.desktop`.

## 3. Build and start

> **Shortcut:** once `deploy/.env.prod` is filled in and the image has been
> copied to `/tmp/tracker.tar`, `sudo bash deploy/install.sh` performs sections
> 3, 3b and the TLS issuance in one idempotent pass, then prints the
> verification URLs. The manual steps below are exactly what it runs — kept
> here for reference and for partial re-runs.

Total RAM is the real constraint, so build the image **off the instance**.

On Windows (PowerShell, Docker Desktop running, and the Lightsail default key
downloaded from *Lightsail → Account → SSH keys*):

```powershell
# once: Windows refuses to use a key with open permissions
icacls "$env:USERPROFILE\.ssh\lightsail.pem" /inheritance:r /grant:r "$($env:USERNAME):(R)"

.\deploy\push-image.ps1 -RemoteHost ubuntu@34.200.211.37 `
    -KeyPath "$env:USERPROFILE\.ssh\lightsail.pem"
```

On macOS/Linux:

```bash
SSH_KEY=~/.ssh/lightsail.pem ./deploy/push-image.sh ubuntu@34.200.211.37 /opt/tracker-app
```

Then on the server:

```bash
cd /opt/tracker-app
COMPOSE="docker compose --env-file deploy/.env.prod -f docker-compose.prod.yml"
$COMPOSE up -d
$COMPOSE ps
```

`--env-file` is not optional: Compose resolves `${POSTGRES_PASSWORD}` and
`${LITELLM_IMAGE}` from the project env file, while `env_file:` only feeds the
containers.

If you do want to build on the server, add swap first (step 1) and expect it to
be slow: `$COMPOSE up -d --build`.

The `litellm` image runs its own Postgres migrations on first start when
`DATABASE_URL` is set. Watch it come up, and confirm the loopback ports are
listening:

```bash
$COMPOSE logs -f litellm db
ss -tlnp | grep -E ':(3100|4100)\b'   # 127.0.0.1:3100 and 127.0.0.1:4100
```

## 3b. Publish through the existing nginx

The vhost files are in `deploy/nginx/`. They are **HTTP-only on purpose**:
`certbot --nginx` clones each block for `:443` and keeps the proxy directives,
which is how the rest of the box is already set up.

```bash
cd /opt/tracker-app

sudo cp deploy/nginx/resources.blueskyonline.org.conf /etc/nginx/sites-available/
sudo cp deploy/nginx/litellm.blueskyonline.org.conf     /etc/nginx/sites-available/
sudo ln -sfn /etc/nginx/sites-available/resources.blueskyonline.org.conf /etc/nginx/sites-enabled/
sudo ln -sfn /etc/nginx/sites-available/litellm.blueskyonline.org.conf     /etc/nginx/sites-enabled/

sudo nginx -t && sudo systemctl reload nginx
```

Then issue certificates (requires the DNS records from step 0 to be live):

```bash
sudo certbot --nginx -d resources.blueskyonline.org -d litellm.blueskyonline.org \
     --redirect --non-interactive --agree-tos -m you@blueskyonline.org

sudo nginx -t && sudo systemctl reload nginx
```

`--redirect` makes certbot add the HTTP→HTTPS redirect. Your existing
`gitea`, `excalidraw` and `crm` vhosts are not modified.

Undo at any time by removing the two symlinks from `/etc/nginx/sites-enabled/`
and reloading nginx.

## 4. Verify before switching traffic


Dashboard:

- `https://resources.blueskyonline.org/login` loads and a login succeeds.
- `/report` renders a week with real tracked time — this proves the IAM role
  can read S3.
- A screenshot opens from `/api/image/<id>` (same S3 read path, plus the
  `Cache-Control: private, no-store` header).
- Start the desktop tracker on a workstation and confirm a new upload appears.

LiteLLM:

```bash
curl -s -H "Authorization: Bearer $LITELLM_MASTER_KEY" https://litellm.blueskyonline.org/health
curl -s -H "Authorization: Bearer $LITELLM_MASTER_KEY" https://litellm.blueskyonline.org/v1/models
```

- `https://litellm.blueskyonline.org/ui` signs in with username `admin` and the
  `LITELLM_MASTER_KEY` value.

- **Virtual Keys** → create one key, make a chat request with it, confirm the
  request and spend appear under **Usage**.
- `/docs`, `/redoc` and `/openapi.json` must be disabled (`NO_DOCS`,
  `NO_REDOC`, `NO_OPENAPI` are set in the compose file).

## 5. Backups

```bash
sudo bash deploy/backup-postgres.sh          # manual run
sudo crontab -e
# 15 3 * * * /bin/bash /opt/tracker-app/deploy/backup-postgres.sh >> /var/log/tracker-backup.log 2>&1
```

The script dumps the LiteLLM database to
`s3://$AWS_S3_BUCKET/$AWS_S3_PREFIX/backups/litellm/` and keeps 14 days
locally. Also enable Lightsail **automatic snapshots** for the instance (daily)
— that covers `/etc/nginx`, the certbot certificates, the compose files and the
Postgres volume on disk.


Dashboard data itself needs no new backup: it already lives in S3 and Google
Sheets. Make sure the S3 bucket has versioning enabled.

## 6. Updating the app

```bash
# workstation: rebuild + ship the image
./deploy/push-image.sh ubuntu@34.200.211.37 /opt/tracker-app

# server: roll the dashboard only
cd /opt/tracker-app
COMPOSE="docker compose --env-file deploy/.env.prod -f docker-compose.prod.yml"
$COMPOSE up -d tracker
```

## 7. Updating LiteLLM

LiteLLM schema changes with its version. Run migrations **before** starting a
newer image, using the same `--skip_server_startup` pattern as
`litellm/init-db.ps1`:

```bash
cd /opt/tracker-app
COMPOSE="docker compose --env-file deploy/.env.prod -f docker-compose.prod.yml"
$COMPOSE run --rm litellm --config /app/config.yaml --skip_server_startup
$COMPOSE up -d litellm
```

Pin `LITELLM_IMAGE` in `deploy/.env.prod` for production instead of tracking
`:latest`, and re-run the migration command on every bump.

Never change `LITELLM_SALT_KEY` after the first start: it encrypts the provider
keys already stored in Postgres, so rotating it makes them unreadable.

## 8. Cutover from Vercel

1. Verify everything in step 4 over the real hostnames.
2. The new subdomains already resolve to this instance, so there is no DNS
   switch to make: use `https://resources.blueskyonline.org` from now on. Keep
   the Vercel deployment of `time-tracking-app-two-nu` alive for a few days as
   a rollback, and optionally add a redirect from it.
3. Purge cached `/api/image/*` responses at any CDN in front of the old
   deployment — the `no-store` header cannot revoke copies already cached.

4. Desktop builds: set `DASHBOARD_BASE_URL=https://resources.blueskyonline.org`
   in `.env.desktop`, then repackage (`npm run build:portable-win`) and
   redistribute. That only changes the tray app's **View diary** link — the
   uploader talks to S3 directly, so employee tracking is unaffected and old
   `.exe` files keep working. Until the new build is out, the old builds simply
   keep opening the Vercel dashboard.

5. Once stable, delete the Vercel services config (`vercel.json` rewrites for
   `/ui`, `/v1`, …). They are not used by this stack.

## 9. Sizing and resource notes

This box already runs **Gitea**, and nginx also serves the static Excalidraw
build. The CRM is *not* here — `crm.blueskyonline.org` is a CNAME to a Lightsail
container service, so it uses a different machine's memory. Measure before you
add three containers:

```bash
free -m
docker stats --no-stream         # if the existing services are containers
ps aux --sort=-rss | head -15    # if they are systemd services
```

| Workload | Typical RSS |
|---|---|
| Gitea | ~120–200 MB |
| Excalidraw (static files via nginx) | ~0 (served by nginx) |
| **existing subtotal** | **~120–200 MB** |
| tracker (Next standalone) | ~180–250 MB |
| litellm (Python + Prisma) | ~350–500 MB |
| postgres | ~80–120 MB |
| **new subtotal** | **~610–870 MB** |

Roughly 750 MB – 1.05 GB combined, before page cache, nginx and the OS. On a
1 GB instance that is right at the edge: it will work with the swapfile, but
LiteLLM's health check can flap and the dashboard will feel slow under load.

Recommendations, in order:

1. If `free -m` shows under ~300 MB available, resize first. Lightsail cannot
   change a plan in place: instance → **Snapshots** → Create snapshot →
   Snapshots → *Create new instance* from it → choose the **2 GB plan** →
   reattach the Static IP. ~$12/month.
2. Until then, the 2 GB swapfile from `deploy/ec2-setup.sh` keeps the box alive
   — it is a crash guard, not a performance plan.
3. If you cannot resize, run LiteLLM + Postgres on a second small instance (or
   a Lightsail container service) and point the `litellm` vhost at it, keeping
   only the tracker here.
4. The tracker container is stateless, so it can move elsewhere later without
   touching S3 or the desktop apps.



## 10. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `certbot` fails `challenge failed` | `resources.`/`litellm.` A records missing (currently NXDOMAIN) or port 80 blocked in the Lightsail firewall. Verify with `dig +short resources.blueskyonline.org`. |
| nginx `502 Bad Gateway` on the new subdomains | The container is not listening on the expected loopback port. Check `ss -tlnp \| grep -E ':(3100\|4100)'` and `$COMPOSE ps`; adjust `TRACKER_PORT`/`LLM_PORT` if the port was taken. |
| nginx `nginx -t` fails after copying a vhost | Another vhost already claims that `server_name`; `grep -r blueskyonline /etc/nginx/sites-enabled/`. |
| LiteLLM exits with a Prisma/database error | `POSTGRES_PASSWORD` missing in `deploy/.env.prod`; check `docker compose logs db`. |
| Report page shows "Missing AWS S3 configuration" | `AWS_S3_BUCKET`/`AWS_REGION` not set, or the instance has no IAM role. |
| Report page 500s with `AccessDenied` | Role policy prefix does not match `AWS_S3_PREFIX`. |
| Login returns "server is not configured" | One of the four `AUTH_*` values is missing or not a valid scrypt hash. The API logs variable *names* only. |
| `docker compose up` fails on the `litellm` ports | The old `litellm/compose.yaml` binds a Tailscale IP (`100.106.104.37`) that does not exist on EC2. This stack binds nothing publicly — use `docker-compose.prod.yml`, not `litellm/compose.yaml`. |
| LiteLLM UI assets 404 | You are proxying it under a path prefix. Use the dedicated `litellm.blueskyonline.org` vhost; that is why this layout does not reuse the ~40 Vercel rewrites. |
| Streaming completions arrive all at once | nginx is buffering. The provided `llm` vhost sets `proxy_buffering off` and `proxy_read_timeout 600s`; keep those in the `:443` block certbot generated. |
| Build killed during `npm run build` on the instance | Out of memory. Build on the workstation with `deploy/push-image.sh`. |
| Every dashboard page 500s, logs show `AccessDenied` from S3 | `AmazonLightsailInstanceRole` has no S3 permissions and cannot be edited. Set `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` in `deploy/.env.prod` and recreate the `tracker` container. |
| LiteLLM never binds port 4000; `docker logs` is empty; process sits in `state: D` | Not enough RAM. It needs ~1 GB resident; on a 1 GB instance it thrashes instead of starting. Use the 2 GB plan. |
| After restoring a snapshot, port 80 answers but 443 times out | Lightsail does not reliably carry firewall rules across snapshot restores. Re-open them: `aws lightsail put-instance-public-ports --instance-name <name> --port-infos file://ports.json` with 22/80/443. |
| `certbot` renews fine but the site 502s after a reboot | A container did not come back. `docker compose --env-file deploy/.env.prod -f docker-compose.prod.yml up -d` restarts the stack. |


## 11. Known limitation carried over

The desktop app still holds its own scoped AWS keys and uploads directly to S3.
That is pre-existing behaviour documented in the root `README.md`; this AWS
migration does not change it. The next step, if you want it, is a server-side
`POST /api/upload` so distributed clients no longer carry AWS credentials.

