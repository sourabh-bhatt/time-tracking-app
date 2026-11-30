/* eslint-disable @typescript-eslint/no-require-imports */
const { app, BrowserWindow, desktopCapturer, screen, ipcMain, powerMonitor, shell } = require('electron');
const { execFile, spawn } = require('child_process');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { pathToFileURL } = require('url');
const screenshot = require('screenshot-desktop');
const { captureWindowsScreenshot } = require('./lib/windows-capture');
const { checkS3Reachability } = require('./lib/s3-health');
const { createUploadQueue } = require('./lib/upload-queue');
const { resolveDashboardBaseUrl } = require('./lib/dashboard-url');
const { promisify } = require('util');
const {
    IDLE_THRESHOLD_SECONDS,
    TRACKING_TIME_LABEL,
    TRACKING_TIMEZONE,
    createFlag,
    deleteLogById,
    getLogById,
    getTrackingStats,
    listFlagsForUser,
    getUserState,
    normalizeUserId,
    saveLogEntry,
    saveUserState,
} = require('./lib/s3-storage');

const ON_CALL_CHECKIN_INTERVAL_MS = (process.env.ON_CALL_CHECKIN_MINUTES ? Number(process.env.ON_CALL_CHECKIN_MINUTES) : 30) * 60 * 1000;
const ON_CALL_GRACE_PERIOD_MS = (process.env.ON_CALL_GRACE_MINUTES ? Number(process.env.ON_CALL_GRACE_MINUTES) : 5) * 60 * 1000;

// Dashboard the tray app links to ("View diary"). DASHBOARD_BASE_URL in
// .env.desktop overrides the default; see lib/dashboard-url.js for the rules.
function getDashboardBaseUrl() {
    return resolveDashboardBaseUrl(process.env.DASHBOARD_BASE_URL);
}

let mainWindow;
let intervalId;
let heartbeatIntervalId;
let statusIntervalId;
let isTracking = false;
let currentUserId = null;
let currentMemo = '';
let todaySeconds = 0;
let weekSeconds = 0;
let scheduledCaptureTimeoutIds = new Set();
let sessionWorkedSeconds = 0;
let trackingStartedAt = null;
let activeSince = null;
let idleSince = null;
let onCall = false;
let onCallCheckinTimerId = null;
let onCallGraceCheckIntervalId = null;
let onCallCheckinActive = false;
let onCallCheckinStartTime = null;
let onCallCheckinDeadline = null;
let onCallCheckinDueAt = null;
let onCallWarningSent = { 5: false, 3: false, 1: false };
let lastInputAt = null;
let inputMonitoringReady = false;
let exitPresenceSaved = false;
let presenceSyncInFlight = false;
let pendingPresenceReason = null;
let uIOhook = null;
let inputMonitoringLoadAttempted = false;
let linuxInputProcess = null;
let systemIdleErrorLogged = false;
let uploadQueue = null;
let uploadQueueFlushInFlight = false;
let uploadQueueIntervalId = null;
let lastStorageWarningAt = 0;
const execFileAsync = promisify(execFile);

const INTERVAL_MS = 10 * 60 * 1000;
const HEARTBEAT_INTERVAL_MS = 30 * 1000;
const STATUS_INTERVAL_MS = 1000;
const STORAGE_RETRY_INTERVAL_MS = 60 * 1000;
const STORAGE_WARNING_INTERVAL_MS = 15 * 60 * 1000;
const IDLE_THRESHOLD_MS = IDLE_THRESHOLD_SECONDS * 1000;
const MIN_RANDOM_CAPTURE_DELAY_MS = 30 * 1000;
const MAX_RANDOM_CAPTURE_DELAY_MS = INTERVAL_MS - (30 * 1000);
const MIN_RANDOM_CAPTURE_GAP_MS = 90 * 1000;
const hasSingleInstanceLock = app.requestSingleInstanceLock();

if (!hasSingleInstanceLock) {
    app.quit();
} else {
    app.on('second-instance', () => {
        if (!mainWindow) {
            return;
        }

        if (mainWindow.isMinimized()) {
            mainWindow.restore();
        }

        mainWindow.show();
        mainWindow.focus();
    });
}

let inputCounts = {
    mouseClicks: 0,
    keyPresses: 0,
    mouseMoves: 0,
};

function writeStartupLog(message) {
    try {
        const baseDir = app.isReady()
            ? app.getPath('userData')
            : path.join(process.env.APPDATA || process.cwd(), 'employee-monitor');
        fs.mkdirSync(baseDir, { recursive: true });
        const logPath = path.join(baseDir, 'tracker_debug.log');
        const timestamp = new Date().toISOString();
        fs.appendFileSync(logPath, `[${timestamp}] ${message}\n`);
    } catch (error) {
        console.error('Failed to write startup log:', error);
    }
}

function logToFile(message) {
    writeStartupLog(message);
}

function getS3TargetConfig() {
    return {
        bucket: process.env.AWS_S3_BUCKET || '',
        region: process.env.AWS_REGION || '',
    };
}

function getUploadQueue() {
    if (!uploadQueue) {
        uploadQueue = createUploadQueue({
            directory: path.join(app.getPath('userData'), 'pending-uploads'),
            logger: logToFile,
        });
    }

    return uploadQueue;
}

async function checkStorageReachability() {
    try {
        return await checkS3Reachability(getS3TargetConfig());
    } catch (error) {
        return { reachable: false, host: null, error: error.message };
    }
}

function formatStorageBlockDetail(reachability) {
    if (!reachability.host) {
        return reachability.error || 'S3 storage configuration is missing.';
    }

    return `Unable to reach ${reachability.host}: ${reachability.error || 'network or firewall block'}. `
        + 'Run setup-windows-firewall.bat as administrator and confirm network access to S3.';
}

async function notifyStorageBlock(reason, error) {
    const reachability = await checkStorageReachability();
    const detail = reachability.reachable
        ? `S3 is reachable but the upload failed (${error?.message || 'unknown error'}). Check the employee IAM permissions and storage configuration.`
        : formatStorageBlockDetail(reachability);

    logToFile(`Storage check (${reason}): ${detail}`);

    if (!mainWindow || mainWindow.isDestroyed()) {
        return { blocked: !reachability.reachable, detail };
    }

    const now = Date.now();
    if (now - lastStorageWarningAt < STORAGE_WARNING_INTERVAL_MS) {
        return { blocked: !reachability.reachable, detail };
    }

    lastStorageWarningAt = now;
    mainWindow.webContents.send('show-notification', {
        title: reachability.reachable ? 'S3 Upload Failed' : 'S3 Blocked by Network/Firewall',
        body: detail,
    });

    return { blocked: !reachability.reachable, detail };
}

async function queueScreenshotForRetry(record, storageError) {
    const queued = await getUploadQueue().enqueue(record);
    const reachability = await checkStorageReachability();
    const blocked = !reachability.reachable;

    logToFile(`Screenshot ${queued.id} stored in the local upload queue: ${storageError.message}`);
    logToFile(blocked
        ? `S3 unreachable while queueing: ${reachability.error || 'network or firewall block'}`
        : 'S3 is reachable; the queued upload will be retried automatically.');

    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('new-screenshot', {
            _id: queued.id,
            timestamp: record.timestamp,
            image: `data:image/png;base64,${record.imageBuffer.toString('base64')}`,
            type: record.type,
            pendingUpload: true,
        });
        mainWindow.webContents.send('show-notification', {
            title: 'Screenshot Saved Locally',
            body: blocked
                ? 'Windows Firewall/network is blocking S3. The screenshot is stored on this PC and will upload automatically. If this repeats, run setup-windows-firewall.bat as administrator.'
                : 'The S3 upload failed, so the screenshot is stored on this PC and will upload automatically shortly.',
        });
    }

    return queued;
}

async function flushPendingUploads(reason = 'retry-timer') {
    if (uploadQueueFlushInFlight) {
        return { uploaded: 0, remaining: 0 };
    }

    const queue = getUploadQueue();
    uploadQueueFlushInFlight = true;

    try {
        const pending = await queue.list();
        if (pending.length === 0) {
            return { uploaded: 0, remaining: 0 };
        }

        const result = await queue.flush(async (item) => {
            // If a previous attempt uploaded the record but failed to delete the
            // local copy, skip the re-upload so the time count cannot double.
            const existing = await getLogById(item.id);
            if (existing) {
                logToFile(`Queued screenshot ${item.id} was already uploaded; removing the local copy.`);
                return;
            }

            await saveLogEntry({
                id: item.id,
                userId: item.userId,
                timestamp: new Date(item.timestamp),
                imageBuffer: item.imageBuffer,
                activity: item.activity,
                memo: item.memo,
                project: item.project,
                client: item.client,
                type: item.type,
                countsTowardTime: Boolean(item.countsTowardTime),
            });
        });

        if (result.uploaded > 0) {
            logToFile(`Uploaded ${result.uploaded} queued screenshot(s) to S3 (${reason}).`);
            const uploadedItems = pending.slice(0, result.uploaded);
            if (currentUserId && uploadedItems.some((item) => item.userId === currentUserId)) {
                await fetchStats(currentUserId);
            }

            if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('show-notification', {
                    title: 'Queued Screenshots Uploaded',
                    body: `${result.uploaded} screenshot(s) waiting locally are now saved to S3.`,
                });
            }
        }

        if (result.error) {
            logToFile(`Queued screenshot upload failed (${reason}): ${result.error.message}`);
            await notifyStorageBlock(`queue-${reason}`, result.error);
        }

        return result;
    } finally {
        uploadQueueFlushInFlight = false;
    }
}

function ensureUploadQueueLoop() {
    if (uploadQueueIntervalId) {
        return;
    }

    uploadQueueIntervalId = setInterval(() => {
        flushPendingUploads('retry-timer').catch((error) => {
            logToFile(`Queued upload retry failed: ${error.message}`);
        });
    }, STORAGE_RETRY_INTERVAL_MS);
}

function toIso(value) {
    return new Date(value).toISOString();
}

function getSystemIdleSnapshot(now = Date.now()) {
    try {
        const idleSeconds = Math.max(0, Number(powerMonitor.getSystemIdleTime() || 0));
        return {
            idleSeconds,
            lastActivityAt: now - (idleSeconds * 1000),
        };
    } catch (error) {
        if (!systemIdleErrorLogged) {
            systemIdleErrorLogged = true;
            logToFile(`System idle monitoring unavailable: ${error.message}`);
        }

        return null;
    }
}

function getIdleStartIso(now = Date.now()) {
    if (!lastInputAt) {
        return toIso(now);
    }

    return toIso(lastInputAt + IDLE_THRESHOLD_MS);
}

function isIdleAt(now = Date.now()) {
    if (!isTracking) {
        return false;
    }

    if (onCall) {
        return false;
    }

    if (!lastInputAt) {
        return true;
    }

    return (now - lastInputAt) >= IDLE_THRESHOLD_MS;
}

function buildPresenceState(now = Date.now()) {
    const idle = isIdleAt(now);
    const nextActiveSince = isTracking && !idle ? (activeSince || toIso(lastInputAt || now)) : null;
    const nextIdleSince = isTracking && idle ? (idleSince || getIdleStartIso(now)) : null;

    return {
        isOnline: Boolean(currentUserId),
        isTracking,
        isIdle: idle,
        onCall: Boolean(isTracking && onCall),
        onCallCheckinDueAt: onCall && onCallCheckinDueAt ? toIso(onCallCheckinDueAt) : null,
        onCallCheckinActive: Boolean(onCall && onCallCheckinActive),
        onCallCheckinDeadline: onCall && onCallCheckinActive && onCallCheckinDeadline ? toIso(onCallCheckinDeadline) : null,
        trackingStartedAt: isTracking ? trackingStartedAt : null,
        activeSince: nextActiveSince,
        idleSince: nextIdleSince,
        lastHeartbeatAt: currentUserId ? toIso(now) : null,
        lastActivityAt: lastInputAt ? toIso(lastInputAt) : null,
        platform: process.platform,
    };
}

function buildRendererPresence(now = Date.now()) {
    const presence = buildPresenceState(now);

    return {
        ...presence,
        sessionWorkedSeconds,
        idleThresholdSeconds: IDLE_THRESHOLD_SECONDS,
        onCall: Boolean(isTracking && onCall),
        onCallCheckinDueAt: onCall ? onCallCheckinDueAt : null,
        onCallCheckinActive: Boolean(onCall && onCallCheckinActive),
        onCallCheckinDeadline: onCall ? onCallCheckinDeadline : null,
        onCallCheckinSecondsRemaining: onCall
            ? (onCallCheckinActive && onCallCheckinDeadline
                ? Math.max(0, Math.ceil((onCallCheckinDeadline - now) / 1000))
                : (onCallCheckinDueAt ? Math.max(0, Math.ceil((onCallCheckinDueAt - now) / 1000)) : null))
            : null,
        trackingTimeZone: TRACKING_TIMEZONE,
        trackingTimeLabel: TRACKING_TIME_LABEL,
    };
}

function sendTrackingConfig() {
    if (!mainWindow) return;

    mainWindow.webContents.send('tracking-config', {
        trackingTimeZone: TRACKING_TIMEZONE,
        trackingTimeLabel: TRACKING_TIME_LABEL,
        idleThresholdSeconds: IDLE_THRESHOLD_SECONDS,
        onCall,
        dashboardBaseUrl: getDashboardBaseUrl(),
    });
}

function sendPresenceUpdate() {
    if (!mainWindow) return;
    mainWindow.webContents.send('presence-update', buildRendererPresence());
}

async function persistPresence(reason = 'heartbeat') {
    if (!currentUserId) {
        return;
    }

    try {
        await saveUserState(currentUserId, buildPresenceState());
    } catch (error) {
        console.error(`Error syncing presence (${reason}):`, error);
        logToFile(`Error syncing presence (${reason}): ${error.message}`);
    }
}

function queuePresenceSync(reason = 'heartbeat') {
    if (presenceSyncInFlight) {
        pendingPresenceReason = reason;
        return;
    }

    presenceSyncInFlight = true;

    persistPresence(reason)
        .finally(() => {
            presenceSyncInFlight = false;

            if (pendingPresenceReason) {
                const nextReason = pendingPresenceReason;
                pendingPresenceReason = null;
                queuePresenceSync(nextReason);
            }
        });
}

function clearTrackingSchedule() {
    if (intervalId) {
        clearInterval(intervalId);
        intervalId = null;
    }

    for (const timeoutId of scheduledCaptureTimeoutIds) {
        clearTimeout(timeoutId);
    }

    scheduledCaptureTimeoutIds = new Set();
}

function resetActivityCounters() {
    inputCounts = { mouseClicks: 0, keyPresses: 0, mouseMoves: 0 };
}

function updateIdleState(now = Date.now()) {
    if (!isTracking) {
        activeSince = null;
        idleSince = null;
        return false;
    }

    if (onCall) {
        if (!activeSince) {
            activeSince = toIso(lastInputAt || now);
        }
        idleSince = null;
        return false;
    }

    if (isIdleAt(now)) {
        if (!idleSince) {
            idleSince = getIdleStartIso(now);
            activeSince = null;
            resetActivityCounters();
            logToFile('User marked idle after 15 minutes of inactivity. Screenshots and time are paused.');
            queuePresenceSync('idle');
        }

        return true;
    }

    if (!activeSince) {
        activeSince = toIso(lastInputAt || now);
    }

    idleSince = null;
    return false;
}

function markActivityDetected(now = Date.now()) {
    const wasIdle = isIdleAt(now);
    lastInputAt = now;

    if (isTracking && (wasIdle || !activeSince)) {
        activeSince = toIso(now);
        idleSince = null;
        logToFile('Activity resumed.');
        queuePresenceSync('activity-resumed');
    }
}

function syncSystemActivity(now = Date.now()) {
    const snapshot = getSystemIdleSnapshot(now);
    if (!snapshot) {
        return;
    }

    const previousLastInputAt = lastInputAt;
    const systemActivityIsNewer = !previousLastInputAt
        || snapshot.lastActivityAt > previousLastInputAt + 500;

    if (systemActivityIsNewer) {
        const wasIdle = isIdleAt(now);
        lastInputAt = snapshot.lastActivityAt;

        // System idle changes supplement native hooks and keep activity bars
        // useful on Linux display servers that expose only part of the input stream.
        if (isTracking) {
            inputCounts.mouseMoves += 1;
        }

        if (isTracking && (wasIdle || !activeSince)) {
            activeSince = toIso(snapshot.lastActivityAt);
            idleSince = null;
            logToFile('Activity resumed from system idle monitoring.');
            queuePresenceSync('activity-resumed');
        }
    }
}

function clearOnCallCheckin(options = {}) {
    if (onCallCheckinTimerId) {
        clearTimeout(onCallCheckinTimerId);
        onCallCheckinTimerId = null;
    }
    if (onCallGraceCheckIntervalId) {
        clearInterval(onCallGraceCheckIntervalId);
        onCallGraceCheckIntervalId = null;
    }
    onCallCheckinActive = false;
    onCallCheckinStartTime = null;
    onCallCheckinDeadline = null;
    onCallCheckinDueAt = null;
    onCallWarningSent = { 5: false, 3: false, 1: false };

    if (mainWindow && !mainWindow.isDestroyed()) {
        try {
            mainWindow.setAlwaysOnTop(false);
            mainWindow.flashFrame(false);
            if (options.notifyRenderer) {
                mainWindow.webContents.send('on-call-checkin-cancel');
            }
        } catch {
            // ignore window destroyed race condition
        }
    }
}

function startOnCallCheckinCycle(explicitDueAt = null) {
    clearOnCallCheckin({ notifyRenderer: true });
    onCallCheckinDueAt = explicitDueAt && explicitDueAt > Date.now() ? explicitDueAt : (Date.now() + ON_CALL_CHECKIN_INTERVAL_MS);
    const delay = Math.max(1000, onCallCheckinDueAt - Date.now());
    logToFile(`Starting on-call check-in timer for ${Math.round(delay / 60000)} mins.`);
    sendPresenceUpdate();
    queuePresenceSync('on-call-cycle-started');
    onCallCheckinTimerId = setTimeout(() => {
        triggerOnCallCheckin();
    }, delay);
}

async function triggerOnCallCheckin() {
    if (!isTracking || !onCall) {
        clearOnCallCheckin();
        return;
    }

    onCallCheckinActive = true;
    onCallCheckinStartTime = Date.now();
    onCallCheckinDeadline = onCallCheckinStartTime + ON_CALL_GRACE_PERIOD_MS;
    onCallWarningSent = { 5: true, 3: false, 1: false };

    logToFile('On-call 30-min check-in triggered. Starting 5-minute countdown grace period.');

    if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.setAlwaysOnTop(true, 'screen-saver');
        mainWindow.flashFrame(true);

        mainWindow.webContents.send('on-call-checkin-start', {
            durationSeconds: Math.floor(ON_CALL_GRACE_PERIOD_MS / 1000),
            deadline: onCallCheckinDeadline,
        });

        if (process.platform !== 'linux') {
            mainWindow.webContents.send('play-sound');
        }
        mainWindow.webContents.send('show-notification', {
            title: '📞 On-Call Check-In (5 mins remaining)',
            body: 'Are you still on call? Please confirm within 5 minutes to keep time tracking active.',
            silent: false,
        });
    }

    let graceRemoteCheckCounter = 0;
    onCallGraceCheckIntervalId = setInterval(async () => {
        if (!onCallCheckinActive || !isTracking || !onCall) {
            clearOnCallCheckin({ notifyRenderer: true });
            return;
        }

        // Check if employee confirmed on-call checkin remotely from web dashboard
        if (graceRemoteCheckCounter++ % 2 === 0 && currentUserId) {
            try {
                const remoteState = await getUserState(currentUserId);
                if (remoteState && !remoteState.onCallCheckinActive && remoteState.onCallCheckinDueAt) {
                    const remoteDueMs = new Date(remoteState.onCallCheckinDueAt).getTime();
                    if (remoteDueMs > Date.now()) {
                        logToFile('Teammate confirmed on-call check-in remotely from web dashboard. Resuming on-call cycle.');
                        clearOnCallCheckin();
                        if (mainWindow && !mainWindow.isDestroyed()) {
                            mainWindow.webContents.send('on-call-checkin-dismissed');
                        }
                        startOnCallCheckinCycle(remoteDueMs);
                        return;
                    }
                }
            } catch {
                // Ignore transient S3 read error in grace check
            }
        }

        const msRemaining = onCallCheckinDeadline - Date.now();
        const secondsRemaining = Math.max(0, Math.ceil(msRemaining / 1000));

        // Stage 2 (3 mins remaining <= 180s)
        if (secondsRemaining <= 180 && secondsRemaining > 60 && !onCallWarningSent[3]) {
            onCallWarningSent[3] = true;
            logToFile('On-call check-in: 3 minutes remaining warning sent.');
            if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.flashFrame(true);
                if (process.platform !== 'linux') {
                    mainWindow.webContents.send('play-sound');
                }
                mainWindow.webContents.send('show-notification', {
                    title: '⚠️ On-Call Alert (3 mins remaining)',
                    body: 'Please confirm you are still on call. Tracking will stop in 3 minutes.',
                    silent: false,
                });
            }
        }

        // Stage 3 (1 min remaining <= 60s)
        if (secondsRemaining <= 60 && secondsRemaining > 0 && !onCallWarningSent[1]) {
            onCallWarningSent[1] = true;
            logToFile('On-call check-in: 1 minute remaining urgent warning sent.');
            if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.flashFrame(true);
                if (process.platform !== 'linux') {
                    mainWindow.webContents.send('play-sound');
                }
                mainWindow.webContents.send('show-notification', {
                    title: '🚨 URGENT: On-Call Expiring (1 min remaining)',
                    body: 'Tracker will stop and session will be flagged as discontinued in 1 minute.',
                    silent: false,
                });
            }
        }

        if (msRemaining <= 0) {
            if (onCallGraceCheckIntervalId) {
                clearInterval(onCallGraceCheckIntervalId);
                onCallGraceCheckIntervalId = null;
            }
            await handleOnCallDiscontinued();
        }
    }, 1000);
}

async function handleOnCallDiscontinued() {
    logToFile('On-call check-in expired with no response. Auto-stopping tracking and creating flag.');
    const checkinStartIso = new Date(onCallCheckinStartTime || (Date.now() - ON_CALL_GRACE_PERIOD_MS)).toISOString();
    const nowIso = new Date().toISOString();
    const flaggedUserId = currentUserId;

    clearOnCallCheckin();

    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('on-call-checkin-expired');
        if (process.platform !== 'linux') {
            mainWindow.webContents.send('play-sound');
        }
        mainWindow.webContents.send('show-notification', {
            title: '🛑 Tracker Stopped',
            body: 'On-call session discontinued due to no response and flagged for review.',
            silent: false,
        });
    }

    isTracking = false;
    trackingStartedAt = null;
    activeSince = null;
    idleSince = null;
    onCall = false;
    clearTrackingSchedule();

    sendPresenceUpdate();
    queuePresenceSync('tracking-stopped');
    resetActivityCounters();

    try {
        if (flaggedUserId) {
            await createFlag({
                userId: flaggedUserId,
                targetType: 'time-block',
                reason: 'Flagged due to discontinued',
                memo: 'Teammate did not respond to on-call check-in after 30 minutes + 5 min grace period.',
                startTimestamp: checkinStartIso,
                endTimestamp: nowIso,
            });
            logToFile(`Auto-flag created for ${flaggedUserId}: Flagged due to discontinued`);
            await fetchFlags(flaggedUserId);
        }
    } catch (flagErr) {
        console.error('Failed to create auto-flag:', flagErr);
        logToFile(`Failed to create auto-flag: ${flagErr.message}`);
    }
}

async function setOnCallMode(nextOnCall) {
    onCall = Boolean(nextOnCall && isTracking);

    if (onCall) {
        activeSince = activeSince || toIso(lastInputAt || Date.now());
        idleSince = null;
        startOnCallCheckinCycle();
    } else {
        clearOnCallCheckin({ notifyRenderer: true });
    }

    sendTrackingConfig();
    sendPresenceUpdate();
    queuePresenceSync(onCall ? 'on-call-enabled' : 'on-call-disabled');
}

function recordInput(counterKey) {
    if (isTracking) {
        inputCounts[counterKey] += 1;
    }

    const now = Date.now();
    markActivityDetected(now);

    sendPresenceUpdate();
}

function createWindow() {
    writeStartupLog('Creating main window.');
    mainWindow = new BrowserWindow({
        width: 450,
        height: 760,
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            preload: path.join(__dirname, 'preload.js'),
        },
        autoHideMenuBar: true,
        backgroundColor: '#121212',
        icon: path.join(__dirname, 'public', 'time-tracker-linux.png'),
        show: true,
    });

    mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());
    mainWindow.webContents.on('will-attach-webview', (event) => event.preventDefault());

    mainWindow.loadFile(path.join(__dirname, 'index.html')).catch((error) => {
        writeStartupLog(`loadFile failed: ${error.message}`);
    });

    mainWindow.once('ready-to-show', () => {
        writeStartupLog('Main window ready to show.');
        mainWindow.webContents.send('set-env-user', normalizeUserId(process.env.USER_ID || ''));
        sendTrackingConfig();
        sendPresenceUpdate();
        mainWindow.show();
    });

    mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription) => {
        writeStartupLog(`Renderer failed to load: ${errorCode} ${errorDescription}`);
    });

    mainWindow.webContents.on('render-process-gone', (_event, details) => {
        writeStartupLog(`Renderer process gone: ${JSON.stringify(details)}`);
    });

    mainWindow.on('closed', () => {
        writeStartupLog('Main window closed.');
        mainWindow = null;
    });
}

function setupLinuxInputMonitoring() {
    if (process.platform !== 'linux' || linuxInputProcess) {
        return;
    }

    let outputBuffer = '';
    const child = spawn('xinput', ['test-xi2', '--root'], {
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
    });

    linuxInputProcess = child;
    inputMonitoringReady = true;

    child.stdout.on('data', (chunk) => {
        outputBuffer += chunk.toString();
        const lines = outputBuffer.split(/\r?\n/);
        outputBuffer = lines.pop() || '';

        for (const line of lines) {
            if (line.includes('RawKeyPress')) {
                recordInput('keyPresses');
            } else if (line.includes('RawButtonPress')) {
                recordInput('mouseClicks');
            } else if (line.includes('RawMotion')) {
                recordInput('mouseMoves');
            }
        }
    });

    child.on('spawn', () => {
        writeStartupLog('Linux input monitoring started with xinput.');
    });

    child.on('error', (error) => {
        inputMonitoringReady = false;
        linuxInputProcess = null;
        writeStartupLog(`Linux xinput monitoring unavailable: ${error.message}`);
    });

    child.on('exit', (code, signal) => {
        inputMonitoringReady = false;
        linuxInputProcess = null;
        writeStartupLog(`Linux xinput monitoring stopped (${code ?? signal ?? 'unknown'}).`);
    });
}

function setupInputMonitoring() {
    if (inputMonitoringReady) {
        return;
    }

    if (!inputMonitoringLoadAttempted) {
        inputMonitoringLoadAttempted = true;

        try {
            ({ uIOhook } = require('uiohook-napi'));
        } catch (error) {
            writeStartupLog(`Input monitoring unavailable: ${error.message}`);
            console.error('Input monitoring unavailable:', error);
        }
    }

    if (!uIOhook) {
        setupLinuxInputMonitoring();
        return;
    }

    uIOhook.on('keydown', () => {
        recordInput('keyPresses');
    });
    uIOhook.on('mousedown', () => {
        recordInput('mouseClicks');
    });
    uIOhook.on('mousemove', () => {
        recordInput('mouseMoves');
    });
    uIOhook.start();
    inputMonitoringReady = true;
    writeStartupLog('Input monitoring started.');
}

async function sendStatsUpdate(manualData) {
    if (!mainWindow) return;

    const hourlyRate = 5;
    const todayEarnings = (todaySeconds / 3600) * hourlyRate;
    const weekEarnings = (weekSeconds / 3600) * hourlyRate;

    mainWindow.webContents.send('update-stats', {
        todaySeconds,
        weekSeconds,
        todayEarnings,
        weekEarnings,
    });

    if (!currentUserId) return;

    if (manualData) {
        mainWindow.webContents.send('update-manual-earnings-data', manualData);
        return;
    }

    try {
        const state = await getUserState(currentUserId);
        mainWindow.webContents.send('update-manual-earnings-data', {
            weeklyPaid: Number(state.manual_weekly_paid || 0),
            weeklyPending: Number(state.manual_weekly_pending || 0),
            totalPending: Number(state.manual_total_pending || 0),
        });
    } catch (error) {
        console.error('Error loading manual earnings:', error);
    }
}

async function fetchStats(userId) {
    if (!userId) return;

    try {
        const stats = await getTrackingStats(userId, new Date());
        todaySeconds = stats.todaySeconds;
        weekSeconds = stats.weekSeconds;

        await sendStatsUpdate(stats.manual);
    } catch (error) {
        console.error('Error fetching stats:', error);
        logToFile(`Error fetching stats: ${error.message}`);
    }
}

async function fetchFlags(userId) {
    if (!userId || !mainWindow || mainWindow.isDestroyed()) return;
    try {
        mainWindow.webContents.send('flags-update', await listFlagsForUser(userId));
    } catch (error) {
        console.error('Error fetching flags:', error);
        logToFile(`Error fetching flags: ${error.message}`);
    }
}

function scheduleCapture(delayMs, callback) {
    const timeoutId = setTimeout(async () => {
        scheduledCaptureTimeoutIds.delete(timeoutId);
        await callback();
    }, delayMs);

    scheduledCaptureTimeoutIds.add(timeoutId);
}

function pickRandomCaptureDelays() {
    const delays = [];

    while (delays.length < 2) {
        const candidate = Math.floor(
            Math.random() * (MAX_RANDOM_CAPTURE_DELAY_MS - MIN_RANDOM_CAPTURE_DELAY_MS + 1),
        ) + MIN_RANDOM_CAPTURE_DELAY_MS;

        const tooClose = delays.some((delay) => Math.abs(delay - candidate) < MIN_RANDOM_CAPTURE_GAP_MS);
        if (!tooClose) {
            delays.push(candidate);
        }
    }

    return delays.sort((left, right) => left - right);
}

function getLinuxScreenshotInstallHint() {
    return 'Install a Linux screenshot tool, for example: sudo apt install -y gnome-screenshot imagemagick scrot';
}

async function captureLinuxScreenshotBuffer() {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'time-tracker-shot-'));
    const filePath = path.join(tempDir, `capture-${Date.now()}.png`);
    const attempts = [
        { command: 'gnome-screenshot', args: ['-f', filePath] },
        { command: 'grim', args: [filePath] },
        { command: 'spectacle', args: ['-b', '-n', '-o', filePath] },
        { command: 'scrot', args: [filePath] },
        { command: 'maim', args: [filePath] },
        { command: 'import', args: ['-window', 'root', filePath] },
    ];
    const errors = [];

    try {
        for (const attempt of attempts) {
            try {
                await execFileAsync(attempt.command, attempt.args, {
                    env: process.env,
                    timeout: 15000,
                    windowsHide: true,
                });

                const buffer = await fs.promises.readFile(filePath);
                if (buffer.length > 0) {
                    logToFile(`Captured Linux screenshot using ${attempt.command}.`);
                    return buffer;
                }

                errors.push(`${attempt.command}: empty output`);
            } catch (error) {
                errors.push(`${attempt.command}: ${error.code || error.message}`);
            }
        }

        throw new Error(`No Linux screenshot command succeeded. ${errors.join(' | ')}. ${getLinuxScreenshotInstallHint()}`);
    } finally {
        await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
}

async function captureScreenshotBuffer() {
    if (process.platform === 'win32') {
        return captureWindowsScreenshot({ desktopCapturer, screen });
    }

    if (process.platform === 'linux') {
        return captureLinuxScreenshotBuffer();
    }

    return screenshot({ format: 'png' });
}

async function captureAndLog(type = 'auto', options = {}) {
    if (!currentUserId || !isTracking) return null;

    const captureUserId = currentUserId;
    const captureSession = trackingStartedAt;
    const captureStartedAt = Date.now();
    syncSystemActivity(captureStartedAt);

    if (updateIdleState(captureStartedAt)) {
        logToFile(`Skipped ${type} screenshot because the user has been idle for 15 minutes.`);
        return null;
    }

    try {
        let imgBuffer;

        try {
            imgBuffer = await captureScreenshotBuffer();
        } catch (screenshotErr) {
            console.error('Screenshot failed:', screenshotErr);
            logToFile(`Screenshot failed: ${screenshotErr.message}`);

            const blockedByPolicy = /device guard|application control|blocked by.*policy/i.test(
                [screenshotErr.message, screenshotErr.stderr].filter(Boolean).join('\n'),
            );

            if (mainWindow) {
                mainWindow.webContents.send('show-notification', {
                    title: blockedByPolicy ? 'Screenshot Blocked by Security Policy' : 'Screenshot Failed',
                    body: blockedByPolicy
                        ? 'Windows blocked the capture helper. Ask your device administrator to approve it. This screenshot was not saved.'
                        : process.platform === 'linux'
                        ? 'Install gnome-screenshot or another Linux screenshot tool.'
                        : 'Unable to capture the screen.',
                });
            }

            return null;
        }

        syncSystemActivity(Date.now());
        if (!isTracking || currentUserId !== captureUserId || trackingStartedAt !== captureSession || updateIdleState(Date.now())) {
            logToFile(`Discarded ${type} screenshot because tracking stopped or the user became idle.`);
            return null;
        }

        const timestamp = new Date();
        const record = {
            userId: captureUserId,
            timestamp,
            imageBuffer: imgBuffer,
            activity: { ...inputCounts },
            memo: currentMemo,
            project: 'Internal Work',
            client: 'Time Tracker',
            type,
            countsTowardTime: Boolean(options.countsTowardTime),
        };

        let savedLog;
        try {
            savedLog = await saveLogEntry(record);
        } catch (storageError) {
            console.error('Screenshot storage failed:', storageError);
            logToFile(`Screenshot storage failed: ${storageError.message}`);

            try {
                // Keep tracking and capture running even when a firewall, proxy
                // or outage blocks S3; the retry loop uploads this file later.
                const queued = await queueScreenshotForRetry(record, storageError);
                resetActivityCounters();
                return {
                    _id: queued.id,
                    userId: captureUserId,
                    timestamp,
                    activity: record.activity,
                    memo: record.memo,
                    project: record.project,
                    client: record.client,
                    type,
                    countsTowardTime: record.countsTowardTime,
                    pendingUpload: true,
                };
            } catch (queueError) {
                console.error('Local upload queue failed:', queueError);
                logToFile(`Local upload queue failed: ${queueError.message}`);
                if (mainWindow && !mainWindow.isDestroyed()) {
                    mainWindow.webContents.send('show-notification', {
                        title: 'Screenshot Save Failed',
                        body: 'The screen was captured, but neither S3 nor the local upload queue accepted it. Check disk space and storage configuration.',
                    });
                }
                return null;
            }
        }

        if (currentUserId !== captureUserId || trackingStartedAt !== captureSession) return savedLog;
        await fetchStats(currentUserId);

        if (mainWindow) {
            mainWindow.webContents.send('new-screenshot', {
                _id: savedLog._id,
                timestamp,
                image: `data:image/png;base64,${imgBuffer.toString('base64')}`,
                type,
            });
            if (process.platform !== 'linux') {
                mainWindow.webContents.send('play-sound');
            }
            mainWindow.webContents.send('show-notification', {
                title: 'Screenshot Taken',
                body: 'Your activity has been logged.',
                silent: process.platform === 'linux',
            });
        }

        console.log(`Logged (${type}) for ${currentUserId}`);
        logToFile(`Logged (${type}) successfully.`);
        resetActivityCounters();
        return savedLog;
    } catch (error) {
        console.error('Error capturing/logging:', error);
        logToFile(`Capture cycle failed: ${error.message}`);
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('show-notification', {
                title: 'Screenshot Error',
                body: 'The capture cycle failed unexpectedly. Tracking will continue and the next screenshot will retry.',
            });
        }
        return null;
    }
}

function startRandomCycle() {
    function scheduleBlockCaptures() {
        if (!isTracking) return;

        const [firstDelay, secondDelay] = pickRandomCaptureDelays();
        const blockState = { firstCapturePromise: Promise.resolve(null) };

        console.log('Scheduled 2 random screenshots in current 10-minute block.');

        scheduleCapture(firstDelay, () => {
            blockState.firstCapturePromise = captureAndLog('sample', { countsTowardTime: false });
            return blockState.firstCapturePromise;
        });

        scheduleCapture(secondDelay, async () => {
            const firstCapture = await blockState.firstCapturePromise;
            return captureAndLog('auto', {
                countsTowardTime: Boolean(firstCapture),
            });
        });
    }

    scheduleBlockCaptures();
    intervalId = setInterval(scheduleBlockCaptures, INTERVAL_MS);
}

function ensureStatusLoop() {
    if (statusIntervalId) {
        return;
    }

    statusIntervalId = setInterval(() => {
        const now = Date.now();
        syncSystemActivity(now);
        const idle = updateIdleState(now);

        if (isTracking && !idle) {
            sessionWorkedSeconds += 1;
        }

        sendPresenceUpdate();
    }, STATUS_INTERVAL_MS);
}

function ensureHeartbeatLoop() {
    if (heartbeatIntervalId) {
        return;
    }

    heartbeatIntervalId = setInterval(async () => {
        if (!currentUserId) {
            return;
        }

        queuePresenceSync('heartbeat');
        fetchFlags(currentUserId);

        // Check if on-call timer was extended remotely from web dashboard
        if (isTracking && onCall && !onCallCheckinActive) {
            try {
                const remoteState = await getUserState(currentUserId);
                if (remoteState && remoteState.onCallCheckinDueAt) {
                    const remoteDueMs = new Date(remoteState.onCallCheckinDueAt).getTime();
                    if (remoteDueMs > (onCallCheckinDueAt || 0) + 10000) {
                        logToFile('Detected remote on-call timer extension from web dashboard. Rescheduling check-in cycle.');
                        startOnCallCheckinCycle(remoteDueMs);
                    }
                }
            } catch {
                // Ignore transient check error
            }
        }
    }, HEARTBEAT_INTERVAL_MS);
}

async function markUserOffline() {
    if (!currentUserId) {
        return;
    }

    try {
        await saveUserState(currentUserId, {
            isOnline: false,
            isTracking: false,
            isIdle: false,
            onCall: false,
            trackingStartedAt: null,
            activeSince: null,
            idleSince: null,
            lastHeartbeatAt: new Date().toISOString(),
            lastActivityAt: lastInputAt ? new Date(lastInputAt).toISOString() : null,
            platform: process.platform,
        });
    } catch (error) {
        console.error('Error saving offline presence:', error);
        logToFile(`Error saving offline presence: ${error.message}`);
    }
}

function onRendererMessage(channel, handler) {
    ipcMain.on(channel, (event, ...args) => {
        if (!mainWindow || mainWindow.isDestroyed()
            || event.sender !== mainWindow.webContents
            || event.senderFrame !== mainWindow.webContents.mainFrame
            || event.senderFrame.url !== pathToFileURL(path.join(__dirname, 'index.html')).href) return;
        Promise.resolve().then(() => handler(event, ...args)).catch((error) => {
            logToFile(`Tracker command ${channel} failed: ${error.message}`);
        });
    });
}

onRendererMessage('user-login', async (event, userId) => {
    const nextUserId = normalizeUserId(userId);
    const configuredUser = normalizeUserId(process.env.USER_ID || '');
    if (!['sourabh', 'prayash'].includes(nextUserId) || (configuredUser && nextUserId !== configuredUser)) return;

    if (currentUserId && currentUserId !== nextUserId) {
        await markUserOffline();
    }

    currentUserId = nextUserId;
    exitPresenceSaved = false;
    sessionWorkedSeconds = 0;
    trackingStartedAt = null;
    activeSince = null;
    idleSince = null;
    onCall = false;
    lastInputAt = Date.now();

    console.log(`User logged in: ${currentUserId}`);
    event.sender.send('init-user', currentUserId);
    sendTrackingConfig();
    sendPresenceUpdate();
    queuePresenceSync('login');

    await fetchStats(currentUserId);
    await fetchFlags(currentUserId);
    await flushPendingUploads('login').catch((error) => {
        logToFile(`Queued upload flush after login failed: ${error.message}`);
    });
});

onRendererMessage('update-memo', (_event, memo) => {
    if (typeof memo === 'string' && memo.length <= 10000) currentMemo = memo;
});

onRendererMessage('set-on-call', async (_event, value) => {
    await setOnCallMode(value);
});

onRendererMessage('start-tracking', async () => {
    if (isTracking) return;

    const now = Date.now();
    const state = currentUserId ? await getUserState(currentUserId) : null;
    isTracking = true;
    sessionWorkedSeconds = 0;
    trackingStartedAt = toIso(now);
    activeSince = toIso(now);
    idleSince = null;
    onCall = Boolean(state?.onCall);
    lastInputAt = getSystemIdleSnapshot(now)?.lastActivityAt || now;
    resetActivityCounters();

    console.log('Tracking started');
    logToFile('Tracking started.');

    sendPresenceUpdate();
    queuePresenceSync('tracking-started');
    if (onCall) {
        startOnCallCheckinCycle();
    }
    startRandomCycle();
    await flushPendingUploads('tracking-started').catch((error) => {
        logToFile(`Queued upload flush at tracking start failed: ${error.message}`);
    });
});

onRendererMessage('stop-tracking', async () => {
    isTracking = false;
    trackingStartedAt = null;
    activeSince = null;
    idleSince = null;
    onCall = false;
    clearTrackingSchedule();
    clearOnCallCheckin({ notifyRenderer: true });

    console.log('Tracking stopped');
    logToFile('Tracking stopped.');

    sendPresenceUpdate();
    queuePresenceSync('tracking-stopped');
    resetActivityCounters();
});

onRendererMessage('confirm-on-call-checkin', () => {
    if (!onCallCheckinActive) return;
    logToFile('Teammate confirmed on-call check-in. Resuming on-call cycle.');
    clearOnCallCheckin();
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('on-call-checkin-dismissed');
    }
    startOnCallCheckinCycle();
});

onRendererMessage('delete-screenshot', async (_event, id) => {
    if (!currentUserId) return;

    try {
        if (typeof id !== 'string') return;
        const record = await getLogById(id);
        if (!record || record.userId !== currentUserId) return;
        await deleteLogById(id);
        await fetchStats(currentUserId);
    } catch (error) {
        console.error('Error deleting screenshot:', error);
        logToFile(`Error deleting screenshot: ${error.message}`);
    }
});

onRendererMessage('get-manual-earnings', async (event) => {
    if (!currentUserId) return;

    try {
        const state = await getUserState(currentUserId);
        event.sender.send('update-manual-earnings-data', {
            weeklyPaid: Number(state.manual_weekly_paid || 0),
            weeklyPending: Number(state.manual_weekly_pending || 0),
            totalPending: Number(state.manual_total_pending || 0),
        });
    } catch (error) {
        console.error('Error fetching manual earnings:', error);
    }
});

onRendererMessage('update-manual-earnings', async (event, data) => {
    if (!currentUserId) return;

    try {
        const updatedState = await saveUserState(currentUserId, {
            manual_weekly_paid: parseFloat(data.weeklyPaid) || 0,
            manual_weekly_pending: parseFloat(data.weeklyPending) || 0,
            manual_total_pending: parseFloat(data.totalPending) || 0,
        });

        event.sender.send('update-manual-earnings-data', {
            weeklyPaid: Number(updatedState.manual_weekly_paid || 0),
            weeklyPending: Number(updatedState.manual_weekly_pending || 0),
            totalPending: Number(updatedState.manual_total_pending || 0),
        });
    } catch (error) {
        console.error('Error updating manual earnings:', error);
        logToFile(`Error updating manual earnings: ${error.message}`);
    }
});

onRendererMessage('open-external', (_event, url) => {
    if (typeof url !== 'string') return;
    let target;
    try {
        target = new URL(url);
    } catch {
        return;
    }
    // Only the configured dashboard origin may be opened from the renderer.
    if (target.origin !== getDashboardBaseUrl() || target.pathname !== '/diary') return;
    return shell.openExternal(target.href);
});

app.on('ready', async () => {
    writeStartupLog('App ready event fired.');
    createWindow();
    ensureStatusLoop();
    ensureHeartbeatLoop();
    ensureUploadQueueLoop();

    try {
        const reachability = await checkStorageReachability();
        writeStartupLog(reachability.reachable
            ? `S3 endpoint reachable (HTTP ${reachability.statusCode ?? 'n/a'}): ${reachability.host}.`
            : `S3 endpoint unreachable: ${formatStorageBlockDetail(reachability)}`);
    } catch (error) {
        writeStartupLog(`S3 reachability check failed: ${error.message}`);
    }

    flushPendingUploads('startup').catch((error) => {
        logToFile(`Queued upload flush at startup failed: ${error.message}`);
    });

    try {
        setupInputMonitoring();
    } catch (error) {
        writeStartupLog(`Input monitoring failed to start: ${error.message}`);
        console.error('Input monitoring failed to start:', error);
    }
});

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
    if (mainWindow === null) createWindow();
});

app.on('before-quit', async (event) => {
    if (exitPresenceSaved || !currentUserId) {
        return;
    }

    event.preventDefault();
    exitPresenceSaved = true;
    await markUserOffline();
    app.quit();
});

app.on('will-quit', () => {
    if (inputMonitoringReady && uIOhook) {
        uIOhook.stop();
    }

    if (linuxInputProcess) {
        linuxInputProcess.kill();
        linuxInputProcess = null;
    }

    clearTrackingSchedule();

    if (uploadQueueIntervalId) {
        clearInterval(uploadQueueIntervalId);
        uploadQueueIntervalId = null;
    }

    if (heartbeatIntervalId) {
        clearInterval(heartbeatIntervalId);
    }

    if (statusIntervalId) {
        clearInterval(statusIntervalId);
    }
});

process.on('uncaughtException', (error) => {
    writeStartupLog(`Uncaught exception: ${error.stack || error.message}`);
});

process.on('unhandledRejection', (error) => {
    writeStartupLog(`Unhandled rejection: ${error?.stack || error?.message || error}`);
});
