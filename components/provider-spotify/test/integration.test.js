'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const path = require('node:path');

const BASE_URL = process.env.TEST_BASE_URL || 'http://localhost:8081/api/provider-spotify/v1';
const EVENT_ID = process.env.TEST_EVENT_ID || 'demo';
const INFINISPAN_BIN = process.env.INFINISPAN_BIN || '/Users/dfroehli/RedHat/Demos/datagrid/infinispan-server-15.2.6.Final/bin/server.sh';
const INFINISPAN_URL = process.env.DATAGRID_URL || 'localhost:11222';
const TEST_PLAYBACK = process.env.TEST_PLAYBACK === 'true';
const TEST_TRACK_ID = process.env.TEST_TRACK_ID || '5ftamIDoDRpEvlZinDuNNW';

const STARTUP_TIMEOUT = 30000;
const REQUEST_TIMEOUT = 10000;

let infinispanProcess = null;
let appProcess = null;
let infinispanWasRunning = false;
let appWasRunning = false;

async function isReachable (url) {
    try {
        const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
        return res.ok;
    } catch (_e) {
        return false;
    }
}

async function waitForReady (url, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (await isReachable(url)) return;
        await new Promise(r => setTimeout(r, 1000));
    }
    throw new Error(`Service at ${url} did not become ready within ${timeoutMs}ms`);
}

function stopProcess (proc, label) {
    return new Promise((resolve) => {
        if (!proc || proc.killed) {
            resolve();
            return;
        }
        proc.on('close', () => resolve());
        process.stderr.write(`[${label}] Stopping...\n`);
        proc.kill('SIGTERM');
        setTimeout(() => {
            if (!proc.killed) proc.kill('SIGKILL');
            resolve();
        }, 5000);
    });
}

async function fetchJSON (urlPath, options = {}) {
    const url = `${BASE_URL}${urlPath}`;
    const res = await fetch(url, {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT),
        ...options,
    });
    return { status: res.status, ok: res.ok, body: await res.text(), res };
}

function parseJSON (text) {
    try {
        return JSON.parse(text);
    } catch (_e) {
        return null;
    }
}

// ---------------------------------------------------------------------------
// Lifecycle — reuse already-running services, start only what's missing
// ---------------------------------------------------------------------------

before(async () => {
    const infinispanHealthURL = `http://${INFINISPAN_URL}/rest/v2/cache-managers/default/health/status`;

    infinispanWasRunning = await isReachable(infinispanHealthURL);
    if (infinispanWasRunning) {
        process.stderr.write('[infinispan] Already running — reusing\n');
    } else {
        process.stderr.write('[infinispan] Starting...\n');
        infinispanProcess = spawn(INFINISPAN_BIN, [], {
            stdio: ['ignore', 'pipe', 'pipe'],
            detached: false,
        });
        infinispanProcess.stdout.on('data', (d) => process.stderr.write(`[infinispan] ${d}`));
        infinispanProcess.stderr.on('data', (d) => process.stderr.write(`[infinispan] ${d}`));
        await waitForReady(infinispanHealthURL, STARTUP_TIMEOUT);
        process.stderr.write('[infinispan] Ready\n');
    }

    appWasRunning = await isReachable(`${BASE_URL}/ready`);
    if (appWasRunning) {
        process.stderr.write('[app] Already running — reusing\n');
    } else {
        process.stderr.write('[app] Starting...\n');
        const appDir = path.resolve(__dirname, '..');
        appProcess = spawn('node', ['.'], {
            cwd: appDir,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: { ...process.env },
        });
        appProcess.stdout.on('data', (d) => process.stderr.write(`[app] ${d}`));
        appProcess.stderr.on('data', (d) => process.stderr.write(`[app] ${d}`));
        await waitForReady(`${BASE_URL}/ready`, STARTUP_TIMEOUT);
        process.stderr.write('[app] Ready\n');
    }

    process.stderr.write('\n');
}, { timeout: STARTUP_TIMEOUT * 2 + 5000 });

after(async () => {
    if (!appWasRunning) await stopProcess(appProcess, 'app');
    if (!infinispanWasRunning) await stopProcess(infinispanProcess, 'infinispan');
});

// ---------------------------------------------------------------------------
// Health & readiness
// ---------------------------------------------------------------------------

describe('Health checks', () => {
    it('GET /ready returns 200', async () => {
        const { status } = await fetchJSON('/ready');
        assert.strictEqual(status, 200);
    });

    it('GET /health returns 200', async () => {
        const { status } = await fetchJSON('/health');
        assert.strictEqual(status, 200);
    });
});

// ---------------------------------------------------------------------------
// Internal / diagnostic
// ---------------------------------------------------------------------------

describe('Internal endpoints', () => {
    it('GET /internal/dump returns JSON array', async () => {
        const { status, body } = await fetchJSON('/internal/dump');
        assert.strictEqual(status, 200);
        const data = parseJSON(body);
        assert.ok(Array.isArray(data), 'Expected an array');
    });
});

// ---------------------------------------------------------------------------
// Spotify auth
// ---------------------------------------------------------------------------

describe('Spotify auth', () => {
    it('GET /events/:eventID/providers/spotify/login redirects to Spotify', async () => {
        const url = `${BASE_URL}/events/${EVENT_ID}/providers/spotify/login`;
        const res = await fetch(url, {
            redirect: 'manual',
            signal: AbortSignal.timeout(REQUEST_TIMEOUT),
        });
        assert.strictEqual(res.status, 302);
        const location = res.headers.get('location');
        assert.ok(location, 'Expected Location header');
        assert.ok(location.includes('accounts.spotify.com'), `Expected Spotify redirect, got: ${location}`);
    });
});

// ---------------------------------------------------------------------------
// Devices
// ---------------------------------------------------------------------------

describe('Devices', () => {
    it('GET /events/:eventID/providers/spotify/devices returns device map', async () => {
        const { status, body } = await fetchJSON(`/events/${EVENT_ID}/providers/spotify/devices`);
        assert.strictEqual(status, 200);
        const data = parseJSON(body);
        assert.ok(data !== null, 'Expected valid JSON');
        assert.strictEqual(typeof data, 'object', 'Expected an object');
    });
});

// ---------------------------------------------------------------------------
// Current track
// ---------------------------------------------------------------------------

describe('Current track', () => {
    it('GET /events/:eventID/providers/spotify/currentTrack returns playback state or empty', async () => {
        const { status } = await fetchJSON(`/events/${EVENT_ID}/providers/spotify/currentTrack`);
        assert.strictEqual(status, 200);
    });
});

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

describe('Search', () => {
    it('GET .../search?q=Michael+Jackson returns 20 tracks', async () => {
        const { status, body } = await fetchJSON(`/events/${EVENT_ID}/providers/spotify/search?q=Michael+Jackson`);
        assert.strictEqual(status, 200);
        const data = parseJSON(body);
        assert.ok(data !== null, 'Expected valid JSON');
        assert.ok(Array.isArray(data), 'Expected search results array');
        assert.strictEqual(data.length, 20, 'Expected 20 search results (default limit)');
    });

    it('every search result has the full track schema', async () => {
        const { body } = await fetchJSON(`/events/${EVENT_ID}/providers/spotify/search?q=Michael+Jackson`);
        const data = parseJSON(body);
        const expectedFields = {
            id: 'string', name: 'string', artist: 'string', year: 'number',
            image_url: 'string', image_url_ref: 'string', duration_ms: 'number',
            popularity: 'number', provider: 'string',
        };
        for (const [i, track] of data.entries()) {
            for (const [field, type] of Object.entries(expectedFields)) {
                assert.strictEqual(typeof track[field], type, `results[${i}].${field} should be ${type}`);
            }
            assert.strictEqual(track.provider, 'spotify', `results[${i}].provider should be "spotify"`);
            assert.ok(track.image_url.startsWith('https://'), `results[${i}].image_url should be https URL`);
            assert.ok(track.duration_ms > 0, `results[${i}].duration_ms should be positive`);
            assert.ok(track.year >= 1900 && track.year <= new Date().getFullYear() + 1, `results[${i}].year should be plausible`);
        }
    });

    it('search for "Michael+Jackson" includes Billie Jean', async () => {
        const { body } = await fetchJSON(`/events/${EVENT_ID}/providers/spotify/search?q=Michael+Jackson`);
        const data = parseJSON(body);
        const billieJean = data.find(t => t.id === '7J1uxwnxfQLu4APicE5Rnj');
        assert.ok(billieJean, 'Expected Billie Jean (7J1uxwnxfQLu4APicE5Rnj) in results');
        assert.strictEqual(billieJean.name, 'Billie Jean');
        assert.strictEqual(billieJean.artist, 'Michael Jackson');
        assert.strictEqual(billieJean.year, 1982);
        assert.strictEqual(billieJean.duration_ms, 293802);
        assert.strictEqual(billieJean.provider, 'spotify');
    });

    it('search with empty query returns error or empty', async () => {
        const { status } = await fetchJSON(`/events/${EVENT_ID}/providers/spotify/search?q=`);
        assert.ok([200, 400, 500].includes(status), 'Expected a defined response');
    });
});

// ---------------------------------------------------------------------------
// Track details
// ---------------------------------------------------------------------------

describe('Track details', () => {
    it('GET .../tracks/:trackID returns correct track', async () => {
        const { status, body } = await fetchJSON(`/events/${EVENT_ID}/providers/spotify/tracks/${TEST_TRACK_ID}`);
        assert.strictEqual(status, 200);
        const data = parseJSON(body);
        assert.strictEqual(data.id, '5ftamIDoDRpEvlZinDuNNW');
        assert.strictEqual(data.name, 'Flip Ya Lid');
        assert.strictEqual(data.artist, 'Nightmares On Wax');
        assert.strictEqual(data.year, 2006);
        assert.strictEqual(data.duration_ms, 324173);
        assert.strictEqual(data.provider, 'spotify');
    });

    it('track details include genre and metrics', async () => {
        const { body } = await fetchJSON(`/events/${EVENT_ID}/providers/spotify/tracks/${TEST_TRACK_ID}`);
        const data = parseJSON(body);
        assert.strictEqual(typeof data.genre, 'string');
        assert.strictEqual(typeof data.genreSimple, 'string');
        assert.strictEqual(typeof data.genreSimpleNum, 'number');
        assert.strictEqual(typeof data.genreMap, 'object');
        assert.strictEqual(typeof data.danceability, 'number');
        assert.strictEqual(typeof data.energy, 'number');
        assert.strictEqual(typeof data.image_url, 'string');
        assert.ok(data.image_url.startsWith('https://'), 'Expected image_url to be an https URL');
    });

    it('invalid track ID returns error', async () => {
        const { status } = await fetchJSON(`/events/${EVENT_ID}/providers/spotify/tracks/invalid_track_id_12345`);
        assert.ok(status >= 400, 'Expected error status for invalid track ID');
    });
});

// ---------------------------------------------------------------------------
// Playlists
// ---------------------------------------------------------------------------

describe('Playlists', () => {
    it('GET .../playlists returns playlist array', async () => {
        const { status, body } = await fetchJSON(`/events/${EVENT_ID}/providers/spotify/playlists`);
        assert.strictEqual(status, 200);
        const data = parseJSON(body);
        assert.ok(data !== null, 'Expected valid JSON');
        assert.ok(Array.isArray(data), 'Expected array of playlists');
        assert.ok(data.length > 0, 'Expected at least one playlist');
    });

    it('every playlist has the expected schema', async () => {
        const { body } = await fetchJSON(`/events/${EVENT_ID}/providers/spotify/playlists`);
        const data = parseJSON(body);
        for (const [i, pl] of data.entries()) {
            assert.strictEqual(typeof pl.id, 'string', `playlists[${i}].id should be string`);
            assert.strictEqual(typeof pl.name, 'string', `playlists[${i}].name should be string`);
            assert.strictEqual(typeof pl.numTracks, 'number', `playlists[${i}].numTracks should be number`);
            assert.strictEqual(typeof pl.desc, 'string', `playlists[${i}].desc should be string`);
            assert.ok(pl.id.length > 0, `playlists[${i}].id should be non-empty`);
            assert.ok(pl.numTracks >= 0, `playlists[${i}].numTracks should be non-negative`);
        }
    });

    it('playlists include known playlist "GuteLauneKurz"', async () => {
        const { body } = await fetchJSON(`/events/${EVENT_ID}/providers/spotify/playlists`);
        const data = parseJSON(body);
        const known = data.find(p => p.id === '3NdC9h0g7klfLaNiazEouY');
        assert.ok(known, 'Expected playlist 3NdC9h0g7klfLaNiazEouY in results');
        assert.strictEqual(known.name, 'GuteLauneKurz');
        assert.ok(known.numTracks > 0, 'Expected non-empty playlist');
    });
});

// ---------------------------------------------------------------------------
// Invalid event
// ---------------------------------------------------------------------------

describe('Unknown event ID', () => {
    it('devices for unknown event returns empty device map', async () => {
        const { status, body } = await fetchJSON('/events/nonexistent_event_xyz/providers/spotify/devices');
        assert.strictEqual(status, 200);
        const data = parseJSON(body);
        assert.strictEqual(typeof data, 'object', 'Expected an object');
        assert.strictEqual(Object.keys(data).length, 0, 'Expected empty device map for event with no accounts');
    });

    it('search for unknown event returns error (no accounts)', async () => {
        const { status } = await fetchJSON('/events/nonexistent_event_xyz/providers/spotify/search?q=test');
        assert.ok(status >= 400, 'Expected error for event with no Spotify accounts');
    });
});

// ---------------------------------------------------------------------------
// Playback (opt-in via TEST_PLAYBACK=true)
// ---------------------------------------------------------------------------

describe('Playback', { skip: !TEST_PLAYBACK && 'Set TEST_PLAYBACK=true to run playback tests' }, () => {
    it('GET .../play/:trackID starts playback', async () => {
        const { status } = await fetchJSON(`/events/${EVENT_ID}/providers/spotify/play/${TEST_TRACK_ID}`);
        assert.strictEqual(status, 200);
        await new Promise(r => setTimeout(r, 2000));
    });

    it('currentTrack shows playing after play', async () => {
        const { status, body } = await fetchJSON(`/events/${EVENT_ID}/providers/spotify/currentTrack`);
        assert.strictEqual(status, 200);
        const data = parseJSON(body);
        assert.ok(data !== null, 'Expected playback state');
        assert.ok(data.is_playing, 'Expected is_playing to be true');
    });

    it('GET .../pause stops playback', async () => {
        const { status } = await fetchJSON(`/events/${EVENT_ID}/providers/spotify/pause`);
        assert.strictEqual(status, 200);
    });
});
