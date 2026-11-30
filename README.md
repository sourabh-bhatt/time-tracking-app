# Time Tracker

Run the desktop app with `npm start`. Run the dashboard with `npm run dev`.

Production is a single Ubuntu EC2 instance behind the existing host nginx
(gitea/excalidraw/crm): see [deploy/README.md](deploy/README.md) for the
docker-compose stack, vhost templates and runbook.

Windows screenshots use Electron's built-in screen capture API and stay in memory
until uploaded. The old `screenshot-desktop` Windows helper compiled an executable
under `%TEMP%`; Device Guard began blocking it on November 16, 2026. The new
implementation does not require disabling Windows security. It captures the
primary display at its native pixel size. Linux and macOS retain their existing
capture paths. Capture failures and storage failures now have separate messages.

Dashboard authentication requires these server environment variables:

- `AUTH_SESSION_SECRET`: at least 32 random characters, shared across dashboard instances.
- `AUTH_ADMIN_PASSWORD_HASH`, `AUTH_SOURABH_PASSWORD_HASH`, `AUTH_PRAYASH_PASSWORD_HASH`:
  salted scrypt hashes. Run `npm run auth:hash-password` in an interactive terminal
  for each new password; input is hidden. Copy the resulting hash into the variable.

Use `.env.local` for local dashboard configuration and your hosting provider's
environment settings in production. There are no default passwords. Missing
configuration rejects logins. Existing unsigned cookies are invalid; users must
log in again. Rotating `AUTH_SESSION_SECRET` invalidates all signed sessions.
The local configuration was migrated to salted hashes without changing existing
passwords. **Rotate all old passwords before deploying**: they previously appeared
in source control. Configure login throttling at the hosting perimeter for a
public deployment; the app has no distributed brute-force limiter.

Desktop configuration is separate: `.env.desktop` contains only storage credentials,
`USER_ID`, tracking timezone and on-call settings. The local file was copied from
the existing storage settings. New Windows and electron-builder packages exclude
`.env`, `.env.local`, dashboard code, Google credentials, and web authentication
secrets. Build the portable Windows app with `npm run build:portable-win`; the
existing launchers will use that output after the running app is closed.

**Windows launch requirement:** Windows Smart App Control blocks executables whose
publisher it cannot verify. Packaging a Windows build rewrites the app executable
(product name, version, icon), which turns the trusted Electron runtime into a new,
unsigned binary ("An Application Control policy has blocked this file"). That is
application control, not Windows Firewall, and can look like the app being
"stopped by Windows security". Keep Windows security enabled. The Windows build now
keeps its launcher (`Time Tracker.exe`) byte-identical to the Electron runtime that
Windows already trusts, so the packaged app starts normally. `start-*.bat` calls
`scripts/launch-tracker.js`, which repairs an existing repackaged build in place,
skips candidates Smart App Control would block, avoids a second copy when the app is
already running, and falls back to the `node_modules` Electron runtime. Repair a
build manually with `npm run repair:win-runtime`; add `--no-repair` to skip the
automatic repair. A signed release is still required to distribute a standalone EXE
with a verified publisher; see [Windows signing setup](docs/windows-signing.md). Use
`npm run build:portable-win:dev` only for an explicitly unsigned development
artifact; it is placed in a separate folder and is repaired the same way.

### Windows Firewall and screenshot uploads

Windows Firewall allows outbound HTTPS by default, but restrictive policy, a
proxy or a dropped connection can still stop an S3 upload. The desktop now:

- checks the S3 endpoint at startup (`lib/s3-health.js`) and logs whether the
  block is network/firewall or IAM;
- bounds every S3 request with connection/request timeouts and retries
  (`lib/s3-storage.js`);
- writes any screenshot that cannot be uploaded to
  `%APPDATA%\employee-monitor\pending-uploads` and retries every minute, also at
  startup, login and tracking start (`lib/upload-queue.js`). Capture and tracking
  never stop because of an upload failure; files are removed after a successful
  upload and the local queue keeps at most 200 screenshots.

To allow the tracker through Windows Firewall explicitly while keeping Windows
security enabled, right-click `setup-windows-firewall.bat` and choose **Run as
administrator**, or run these from an elevated PowerShell:

```powershell
npm run firewall:allow
npm run firewall:check
```

The rules cover every tracker executable present in this checkout (portable app,
installed app, Electron runtime and Node.js) for outbound traffic on all firewall
profiles. No inbound rule is added because the tracker does not accept incoming
connections; only the S3 upload path needs outbound HTTPS.

**Remaining architecture risk:** the desktop still accesses S3 directly. Anyone
who receives its AWS credentials can exercise the IAM permissions attached to
those credentials, independent of the app's user selector. Give each employee
a narrowly scoped identity with access only to their own images, logs, indexes
and state. Do not distribute this local `.env.desktop` with an administrator key.
Use a server API with authenticated, scoped uploads to remove AWS keys from
distributed clients. Previously distributed builds may include broader AWS and
Google credentials; rotate them and review access logs. This code review does
not establish whether any credentials were misused.

Private screenshot responses now use `Cache-Control: private, no-store`. When
deploying, purge previously cached `/api/image/*` responses from any CDN/cache
you control; changing the response header cannot revoke an already cached copy.

Verification:

- `npm test`: capture failure cases, local upload queue retry/spool behavior, S3
  reachability classification, session forgery/tampering/expiry, login,
  screenshot access and cache headers, and server-action authorization.
- `npm run firewall:check`: reports whether the tracker Firewall allow rules are
  present (add them with `npm run firewall:allow` from an elevated shell).
- `npm run verify:s3`: checks DNS/TCP/TLS reachability to the configured bucket
  endpoint and identifies a firewall/network block.
- `npm run verify:capture-upload`: captures the screen in memory, uploads it
  through the real S3 log path, reads the image back, then deletes the
  verification log without adding tracked time.
- `npm run verify:desktop`: captures one image in memory, checks the native input
  hook, and exercises the isolated renderer and screenshot preview. It uploads
  nothing and records no tracked time.
- `node scripts/verify-storage.js`: uploads, reads and deletes a temporary 1-pixel
  image in the configured employee's S3 image prefix without creating logs or time.
- `npx tsc --noEmit` and `npm run build`: dashboard checks.
- `npm audit` and `npm audit --omit=dev`: dependency advisories.

The November 17, 2026 checks passed: 12 regression tests, TypeScript, targeted lint,
the production dashboard build, native Windows capture/input/UI, and an S3 image
upload/read/delete. The production dependency audit reports zero advisories.
The full audit retains six moderate development packaging advisories associated
with electron-builder's minimatch dependencies. No critical or high advisories
remain; avoid `npm audit fix --force`, which proposes an older builder release.
