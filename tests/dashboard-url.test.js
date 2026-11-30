/* eslint-disable @typescript-eslint/no-require-imports */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
    DEFAULT_DASHBOARD_BASE_URL,
    resolveDashboardBaseUrl,
} = require('../lib/dashboard-url');

test('falls back to the previous deployment when unset', () => {
    assert.equal(resolveDashboardBaseUrl(undefined), DEFAULT_DASHBOARD_BASE_URL);
    assert.equal(resolveDashboardBaseUrl(''), DEFAULT_DASHBOARD_BASE_URL);
    assert.equal(resolveDashboardBaseUrl('   '), DEFAULT_DASHBOARD_BASE_URL);
});

test('accepts an https dashboard origin', () => {
    assert.equal(
        resolveDashboardBaseUrl('https://resources.blueskyonline.org'),
        'https://resources.blueskyonline.org',
    );
});

test('reduces the configured value to its origin', () => {
    assert.equal(
        resolveDashboardBaseUrl('https://resources.blueskyonline.org/tracker/diary?user=sourabh'),
        'https://resources.blueskyonline.org',
    );
    assert.equal(
        resolveDashboardBaseUrl('  https://resources.blueskyonline.org/  '),
        'https://resources.blueskyonline.org',
    );
});

test('rejects non-https schemes so the link cannot leave TLS', () => {
    assert.equal(resolveDashboardBaseUrl('http://resources.blueskyonline.org'), DEFAULT_DASHBOARD_BASE_URL);
    assert.equal(resolveDashboardBaseUrl('file:///etc/passwd'), DEFAULT_DASHBOARD_BASE_URL);
    assert.equal(resolveDashboardBaseUrl('javascript:alert(1)'), DEFAULT_DASHBOARD_BASE_URL);
});

test('rejects values that are not absolute URLs', () => {
    assert.equal(resolveDashboardBaseUrl('resources.blueskyonline.org'), DEFAULT_DASHBOARD_BASE_URL);
    assert.equal(resolveDashboardBaseUrl('/diary'), DEFAULT_DASHBOARD_BASE_URL);
    assert.equal(resolveDashboardBaseUrl('not a url'), DEFAULT_DASHBOARD_BASE_URL);
});
