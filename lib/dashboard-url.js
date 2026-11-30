// Resolves the dashboard origin the tray app is allowed to open ("View diary").
// Dependency-free so it can be unit tested without Electron.

const DEFAULT_DASHBOARD_BASE_URL = 'https://time-tracking-app-two-nu.vercel.app';

// Returns an https origin, or the previous deployment URL when the configured
// value is missing or unusable. Only an origin is returned, so a path or query
// in DASHBOARD_BASE_URL cannot widen the renderer allowlist.
function resolveDashboardBaseUrl(value) {
    const raw = String(value || '').trim();
    if (!raw) return DEFAULT_DASHBOARD_BASE_URL;

    try {
        const parsed = new URL(raw);
        if (parsed.protocol !== 'https:') return DEFAULT_DASHBOARD_BASE_URL;
        return parsed.origin;
    } catch {
        return DEFAULT_DASHBOARD_BASE_URL;
    }
}

module.exports = { DEFAULT_DASHBOARD_BASE_URL, resolveDashboardBaseUrl };
