'use strict';

// OpenDJ load test
//
// Simulates N concurrent event participants. Each virtual user behaves like the
// frontend: logs in via service-web, holds a Socket.IO connection to the event
// namespace, and then randomly views the playlist, searches, adds tracks and
// likes/hates tracks.
//
// Besides latency/error metrics, it verifies that the system stays *correct*
// under load:
//   - vote integrity:   server like/hate counters == sum of all accepted votes
//   - lost adds:        every accepted track add shows up in a broadcast / final state
//   - vanished tracks:  no track disappears from the middle of the list without a skip
//   - socket state:     every connected client converges to the final playlist
//
// Run against a DEDICATED event without other participants or curators, otherwise
// their actions will show up as false positives in the correctness checks.

const io = require('socket.io-client');

// ---------------------------------------------------------------------------
// ------------------------------ configuration ------------------------------
// ---------------------------------------------------------------------------
const env = process.env;
const BASE_URL = (env.BASE_URL || '').replace(/\/$/, '');

function serviceUrl(name, localPort) {
    return BASE_URL
        ? `${BASE_URL}/api/${name}/v1`
        : `http://localhost:${localPort}/api/${name}/v1`;
}

const cfg = {
    playlistUrl: env.PLAYLIST_PROVIDER_URL || serviceUrl('service-playlist', 8082),
    spotifyUrl: env.SPOTIFY_PROVIDER_URL || serviceUrl('provider-spotify', 8081),
    webUrl: env.WEB_PROVIDER_URL || serviceUrl('service-web', 3000),
    wsHost: env.WS_HOST || BASE_URL || 'http://localhost:3000',
    wsPath: env.WS_PATH || '/api/service-web/socket',
    // Websocket only: with several service-web replicas, polling relies on the
    // router's sticky cookie, which this Node client does not keep:
    wsTransports: (env.WS_TRANSPORTS || 'websocket').split(','),

    eventID: env.EVENT_ID || 'loadtest',
    allowDemoEvent: (env.ALLOW_DEMO_EVENT || 'false') === 'true',

    users: parseInt(env.USERS || '100'),
    rampUpSeconds: parseInt(env.RAMP_UP_SECONDS || '30'),
    durationSeconds: parseInt(env.DURATION_SECONDS || '180'),
    thinkMinMs: parseInt(env.THINK_MIN_MS || '3000'),
    thinkMaxMs: parseInt(env.THINK_MAX_MS || '10000'),
    requestTimeoutMs: parseInt(env.REQUEST_TIMEOUT_MS || '10000'),
    quiesceSeconds: parseInt(env.QUIESCE_SECONDS || '5'),

    // Relative weights of user actions:
    weights: {
        feedback: parseInt(env.WEIGHT_FEEDBACK || '40'),
        view: parseInt(env.WEIGHT_VIEW || '20'),
        refresh: parseInt(env.WEIGHT_REFRESH || '20'),
        add: parseInt(env.WEIGHT_ADD || '12'),
        // Every search hits the Spotify Web API (not cached) - keep this low
        // to avoid measuring Spotify rate limits instead of OpenDJ:
        search: parseInt(env.WEIGHT_SEARCH || '3'),
        duplicate: parseInt(env.WEIGHT_DUPLICATE || '5'),
    },
    seedSearchTerms: (env.SEED_SEARCH_TERMS || 'queen,abba,daft punk,madonna,beatles,coldplay,prince,adele,u2,dua lipa').split(','),
    searchTerms: (env.SEARCH_TERMS || 'love,dance,night,summer,party,rock,disco,happy,fire,dream').split(','),

    // Pass/fail thresholds:
    maxErrorRate: parseFloat(env.MAX_ERROR_RATE || '0.01'),
    p95Ms: parseInt(env.P95_MS || '1000'),
    searchP95Ms: parseInt(env.SEARCH_P95_MS || '3000'),
};

const RUN_ID = Date.now().toString(36);

// ---------------------------------------------------------------------------
// --------------------------------- helpers ---------------------------------
// ---------------------------------------------------------------------------
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const randomInt = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
const pick = (array) => array[Math.floor(Math.random() * array.length)];
const now = () => performance.now();

function pickWeighted(weights) {
    const total = Object.values(weights).reduce((a, b) => a + b, 0);
    let r = Math.random() * total;
    for (const [key, weight] of Object.entries(weights)) {
        r -= weight;
        if (r < 0) return key;
    }
    return Object.keys(weights)[0];
}

function percentile(sorted, p) {
    if (sorted.length === 0) return 0;
    const idx = Math.min(sorted.length - 1, Math.ceil(p / 100 * sorted.length) - 1);
    return sorted[Math.max(0, idx)];
}

function tracksOf(playlist) {
    if (!playlist) return [];
    const list = playlist.nextTracks ? [...playlist.nextTracks] : [];
    if (playlist.currentTrack) list.unshift(playlist.currentTrack);
    return list;
}

// ---------------------------------------------------------------------------
// --------------------------------- metrics ---------------------------------
// ---------------------------------------------------------------------------
const metrics = {
    timings: new Map(),     // name -> [ms]
    results: new Map(),     // name -> { ok, rejected, failed, statuses: Map }
    sockets: { connected: 0, connectErrors: 0, disconnects: 0, reconnects: 0, welcomeTimeouts: 0 },
    errorSamples: [],

    time(name, ms) {
        if (!this.timings.has(name)) this.timings.set(name, []);
        this.timings.get(name).push(ms);
    },

    request(name, ms, status, rejected, detail) {
        this.time(name, ms);
        if (!this.results.has(name)) this.results.set(name, { ok: 0, rejected: 0, failed: 0, statuses: new Map() });
        const r = this.results.get(name);
        r.statuses.set(status, (r.statuses.get(status) || 0) + 1);
        if (rejected) r.rejected++;
        else if (status >= 200 && status < 300) r.ok++;
        else {
            r.failed++;
            if (this.errorSamples.length < 20) this.errorSamples.push(`${name} -> ${status} ${detail || ''}`.trim());
        }
    },
};

// ---------------------------------------------------------------------------
// ----------------------- shared state for correctness ----------------------
// ---------------------------------------------------------------------------
const state = {
    trackPool: new Map(),       // trackID -> name; candidates for adding
    everAdded: new Set(),       // trackIDs added successfully (never re-added, keeps one lifetime per ID)
    addedAt: new Map(),         // trackID -> { t, user } for accepted adds
    seenInBroadcast: new Set(), // trackIDs observed in socket broadcasts
    baseline: new Map(),        // trackID -> { likes, hates } at first sighting
    voteDelta: new Map(),       // trackID -> { likes, hates } from accepted votes
    tainted: new Set(),         // trackIDs excluded from vote checks (duplicates / reappeared)
    vanished: new Map(),        // trackID -> description
    duplicateAccepted: [],
    running: false,
};

function registerSighting(playlist) {
    for (const t of tracksOf(playlist)) {
        if (!state.baseline.has(t.id)) {
            state.baseline.set(t.id, { likes: t.numLikes || 0, hates: t.numHates || 0 });
        }
    }
    if (playlist && playlist.nextTracks) {
        const ids = playlist.nextTracks.map(t => t.id);
        if (new Set(ids).size !== ids.length) {
            ids.filter((id, i) => ids.indexOf(id) !== i).forEach(id => state.tainted.add(id));
        }
    }
}

function applyVoteDelta(trackID, oldFb, newFb) {
    const d = state.voteDelta.get(trackID) || { likes: 0, hates: 0 };
    if (oldFb === 'L') d.likes--;
    if (oldFb === 'H') d.hates--;
    if (newFb === 'L') d.likes++;
    if (newFb === 'H') d.hates++;
    state.voteDelta.set(trackID, d);
}

// ---------------------------------------------------------------------------
// ---------------------------------- http -----------------------------------
// ---------------------------------------------------------------------------
async function call(name, method, url, body) {
    const t0 = now();
    try {
        const res = await fetch(url, {
            method,
            headers: body ? { 'Content-Type': 'application/json' } : undefined,
            body: body ? JSON.stringify(body) : undefined,
            signal: AbortSignal.timeout(cfg.requestTimeoutMs),
        });
        const text = await res.text();
        const ms = now() - t0;
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch (e) { data = text; }

        // service-playlist answers business rule violations (duplicate, playlist full, ...)
        // with 406 and a PLYLST-xxx code. That is expected behavior, not a failure:
        const rejected = res.status === 406 && data && typeof data.code === 'string' && data.code.startsWith('PLYLST-');
        metrics.request(name, ms, res.status, rejected, typeof text === 'string' ? text.slice(0, 120) : '');
        return { status: res.status, data, rejected, ok: res.ok };
    } catch (err) {
        metrics.request(name, now() - t0, err.name === 'TimeoutError' ? 'TIMEOUT' : 'NETWORK', false, err.message);
        return { status: 0, data: null, rejected: false, ok: false, error: err };
    }
}

const playlistApi = () => `${cfg.playlistUrl}/events/${encodeURIComponent(cfg.eventID)}/playlists/${state.activePlaylist}`;

// ---------------------------------------------------------------------------
// ------------------------------ virtual user -------------------------------
// ---------------------------------------------------------------------------
class VirtualUser {
    constructor(index) {
        this.username = `lt-${RUN_ID}-${index}`;
        this.feedback = new Map();  // trackID -> 'L' | 'H'
        this.playlist = null;       // last known playlist (socket or REST)
        this.lastBroadcast = null;  // last playlist received via socket
        this.connectedAt = null;
        this.socket = null;
        this.pendingRefresh = null;
        this.firstPlaylist = null;
    }

    async run(deadline) {
        await call('web.login', 'POST', `${cfg.webUrl}/events/${encodeURIComponent(cfg.eventID)}/user/login`, {
            userState: { username: this.username, isLoggedIn: true, isCurator: false, currentEventID: cfg.eventID },
            platform: { platforms: ['loadtest'], width: 0, height: 0, url: 'loadtest' },
        });

        if (!await this.connectSocket()) return;

        while (state.running && now() < deadline) {
            await sleep(randomInt(cfg.thinkMinMs, cfg.thinkMaxMs));
            if (!state.running || now() >= deadline) break;
            await this[pickWeighted(cfg.weights)]();
        }
    }

    connectSocket() {
        return new Promise(resolve => {
            const t0 = now();
            this.firstPlaylist = new Promise(r => { this.resolveFirstPlaylist = r; });

            this.socket = io(`${cfg.wsHost}/event/${cfg.eventID}`, {
                path: cfg.wsPath,
                query: { user: this.username },
                transports: cfg.wsTransports,
                forceNew: true,  // one physical connection per virtual user, like separate browsers
                reconnection: true,
                reconnectionDelay: 1000,
                reconnectionDelayMax: 5000,
                timeout: cfg.requestTimeoutMs,
            });

            let settled = false;
            this.socket.on('connect', () => {
                if (!settled) {
                    settled = true;
                    metrics.time('ws.connect', now() - t0);
                    metrics.sockets.connected++;
                    this.connectedAt = now();
                    resolve(true);
                }
            });
            this.socket.on('connect_error', (err) => {
                metrics.sockets.connectErrors++;
                if (!settled) {
                    settled = true;
                    if (metrics.errorSamples.length < 20) metrics.errorSamples.push(`ws.connect -> ${err.message || err}`);
                    this.socket.close();
                    resolve(false);
                }
            });
            this.socket.on('disconnect', (reason) => {
                if (state.running && reason !== 'io client disconnect') metrics.sockets.disconnects++;
            });
            this.socket.on('reconnect', () => metrics.sockets.reconnects++);
            this.socket.on('current-playlist', (playlist) => this.onBroadcast(playlist, t0));
        });
    }

    onBroadcast(playlist, connectStart) {
        const t = now();
        if (!this.lastBroadcast) metrics.time('ws.welcome', t - connectStart);
        this.resolveFirstPlaylist(playlist);

        if (this.pendingRefresh) {
            metrics.time('ws.refresh', t - this.pendingRefresh);
            this.pendingRefresh = null;
        }

        registerSighting(playlist);
        for (const track of tracksOf(playlist)) {
            state.seenInBroadcast.add(track.id);
            const added = state.addedAt.get(track.id);
            // Propagation latency: accepted add -> visible on this client:
            if (added && this.connectedAt < added.t && !(this.seenAdds || (this.seenAdds = new Set())).has(track.id)) {
                this.seenAdds.add(track.id);
                metrics.time('ws.propagation', t - added.t);
            }
        }

        this.detectVanished(this.lastBroadcast, playlist);
        this.lastBroadcast = playlist;
        this.playlist = playlist;
    }

    // Tracks only leave the list from the head (skip / hate skip). If the current
    // track did not change, nothing may have been removed - unless a curator
    // deleted it, which this test does not do. Anything else is a lost update.
    detectVanished(prev, cur) {
        if (!prev || !cur || !prev.currentTrack || !cur.currentTrack) return;
        if (prev.currentTrack.id !== cur.currentTrack.id) return;
        const curIDs = new Set(cur.nextTracks.map(t => t.id));
        for (const t of prev.nextTracks) {
            if (!curIDs.has(t.id) && !state.vanished.has(t.id)) {
                state.vanished.set(t.id, `"${t.name}" (added by ${t.added_by}) disappeared while "${cur.currentTrack.name}" kept playing`);
            }
        }
    }

    async view() {
        const res = await call('playlist.get', 'GET', playlistApi());
        if (res.ok && res.data) {
            registerSighting(res.data);
            this.playlist = res.data;
        }
    }

    async refresh() {
        this.pendingRefresh = now();
        this.socket.emit('refresh-playlist');
    }

    async search() {
        const q = pick(cfg.searchTerms);
        const res = await call('spotify.search', 'GET',
            `${cfg.spotifyUrl}/events/${encodeURIComponent(cfg.eventID)}/providers/spotify/search?q=${encodeURIComponent(q)}`);
        if (res.ok && Array.isArray(res.data)) {
            res.data.forEach(t => state.trackPool.set(t.id, t.name));
        }
    }

    async add() {
        const inList = new Set(tracksOf(this.playlist).map(t => t.id));
        const candidates = [...state.trackPool.keys()].filter(id => !state.everAdded.has(id) && !inList.has(id));
        if (candidates.length === 0) return this.view();

        const trackID = pick(candidates);
        state.everAdded.add(trackID);  // reserve, so no other VU picks it concurrently
        const res = await call('playlist.addTrack', 'POST', `${playlistApi()}/tracks`,
            { provider: 'spotify', id: trackID, user: this.username });
        if (res.ok) {
            state.addedAt.set(trackID, { t: now(), user: this.username });
            state.baseline.set(trackID, { likes: 0, hates: 0 });
            if (res.data && res.data.nextTracks) this.playlist = res.data;
        } else if (res.rejected && res.data.code === 'PLYLST-115') {
            state.everAdded.delete(trackID);  // playlist full - may be retried later
        }
    }

    // Try to add a track that is already queued - must be rejected (PLYLST-110).
    // Positions 0-2 are skipped to avoid racing with a skip.
    async duplicate() {
        const next = (this.playlist && this.playlist.nextTracks) || [];
        if (next.length < 4) return this.view();
        const track = pick(next.slice(3));
        const res = await call('playlist.addDuplicate', 'POST', `${playlistApi()}/tracks`,
            { provider: 'spotify', id: track.id, user: this.username });
        if (res.ok) {
            state.duplicateAccepted.push(`"${track.name}" by ${this.username}`);
            state.tainted.add(track.id);
        }
    }

    async feedback() {
        const tracks = tracksOf(this.playlist);
        if (tracks.length === 0) return this.view();
        const track = pick(tracks);
        const oldFb = this.feedback.get(track.id) || '';
        const newFb = pick(['L', 'H', ''].filter(f => f !== oldFb));

        const res = await call('playlist.feedback', 'POST',
            `${playlistApi()}/tracks/${encodeURIComponent('spotify:' + track.id)}/feedback`,
            { old: oldFb, new: newFb, user: this.username });

        // The server answers with the playlist if the vote was applied and with
        // an empty 200 if the track is no longer in the list:
        if (res.ok && res.data && typeof res.data === 'object') {
            applyVoteDelta(track.id, oldFb, newFb);
            if (newFb) this.feedback.set(track.id, newFb);
            else this.feedback.delete(track.id);
            registerSighting(res.data);
            this.playlist = res.data;
        } else if (res.ok) {
            this.feedback.delete(track.id);
        }
    }

    async logout() {
        if (this.socket) this.socket.close();
        await call('web.logout', 'POST', `${cfg.webUrl}/events/${encodeURIComponent(cfg.eventID)}/user/logout`,
            { userState: { username: this.username } });
    }
}

// ---------------------------------------------------------------------------
// -------------------------------- lifecycle --------------------------------
// ---------------------------------------------------------------------------
async function preflight() {
    console.log('OpenDJ load test run %s', RUN_ID);
    console.log('  playlist: %s\n  spotify:  %s\n  web:      %s\n  socket:   %s%s',
        cfg.playlistUrl, cfg.spotifyUrl, cfg.webUrl, cfg.wsHost, cfg.wsPath);
    console.log('  event=%s users=%d rampUp=%ds duration=%ds think=%d-%dms\n',
        cfg.eventID, cfg.users, cfg.rampUpSeconds, cfg.durationSeconds, cfg.thinkMinMs, cfg.thinkMaxMs);

    if (cfg.eventID === 'demo' && !cfg.allowDemoEvent) {
        throw new Error('Refusing to load test the shared "demo" event (real visitors cause false positives and get disturbed). ' +
            'Create a dedicated event or set ALLOW_DEMO_EVENT=true.');
    }

    for (const [name, url] of [['service-playlist', cfg.playlistUrl], ['provider-spotify', cfg.spotifyUrl], ['service-web', cfg.webUrl]]) {
        const res = await call('preflight', 'GET', `${url}/ready`);
        if (!res.ok) throw new Error(`${name} is not ready (${url}/ready -> ${res.status})`);
    }

    const ev = await call('preflight', 'GET', `${cfg.playlistUrl}/events/${encodeURIComponent(cfg.eventID)}`);
    if (!ev.ok || !ev.data || !ev.data.eventID) {
        throw new Error(`Event "${cfg.eventID}" does not exist - create it in the UI first and log in with Spotify as provider.`);
    }
    if (!ev.data.providers || ev.data.providers.length === 0) {
        throw new Error(`Event "${cfg.eventID}" has no Spotify provider - track lookups and search will fail.`);
    }
    state.activePlaylist = ev.data.activePlaylist;
    state.event = ev.data;

    const pl = await call('preflight', 'GET', playlistApi());
    registerSighting(pl.data);

    // Seed the track pool, so that adds do not depend on searches:
    for (const term of cfg.seedSearchTerms) {
        const res = await call('preflight', 'GET',
            `${cfg.spotifyUrl}/events/${encodeURIComponent(cfg.eventID)}/providers/spotify/search?q=${encodeURIComponent(term)}`);
        if (res.ok && Array.isArray(res.data)) res.data.forEach(t => state.trackPool.set(t.id, t.name));
    }
    tracksOf(pl.data).forEach(t => state.trackPool.delete(t.id));
    console.log('Track pool seeded with %d tracks; playlist currently has %d tracks (max %d)\n',
        state.trackPool.size, (pl.data.nextTracks || []).length, state.event.maxTracksInPlaylist);
    if (state.trackPool.size === 0) throw new Error('Could not seed track pool via Spotify search.');

    metrics.timings.delete('preflight');
    metrics.results.delete('preflight');
}

function startProgress(startedAt) {
    return setInterval(() => {
        const elapsed = Math.round((now() - startedAt) / 1000);
        const total = [...metrics.results.values()].reduce((a, r) => a + r.ok + r.rejected + r.failed, 0);
        const failed = [...metrics.results.values()].reduce((a, r) => a + r.failed, 0);
        console.log('[%ss] sockets=%d requests=%d failed=%d disconnects=%d adds=%d',
            String(elapsed).padStart(4), metrics.sockets.connected, total, failed,
            metrics.sockets.disconnects, state.addedAt.size);
    }, 10000);
}

async function verify(users) {
    console.log('\nQuiescing for %ds, then verifying final state ...', cfg.quiesceSeconds);
    await sleep(cfg.quiesceSeconds * 1000);

    // Ask every client for a fresh playlist and wait for the (throttled) answers:
    const connected = users.filter(u => u.socket && u.socket.connected);
    connected.forEach(u => u.socket.emit('refresh-playlist'));
    await sleep(3000);

    const signature = (playlist) => tracksOf(playlist).map(t => `${t.id}:${t.numLikes || 0}:${t.numHates || 0}`).join(',');
    const final = (await call('verify', 'GET', playlistApi())).data;
    const finalTracks = tracksOf(final);
    const finalIDs = new Set(finalTracks.map(t => t.id));
    const finalSignature = signature(final);

    // A skip (e.g. demoAutoskip) during verification legitimately changes the
    // playlist - only judge client state if the server state is stable:
    await sleep(2000);
    const stable = signature((await call('verify', 'GET', playlistApi())).data) === finalSignature;
    if (!stable) console.log('Playlist changed during verification (skip?) - client state check skipped.');

    const voteMismatches = [];
    for (const t of finalTracks) {
        const delta = state.voteDelta.get(t.id);
        if (!delta || state.tainted.has(t.id)) continue;
        const base = state.baseline.get(t.id) || { likes: 0, hates: 0 };
        const expected = { likes: base.likes + delta.likes, hates: base.hates + delta.hates };
        const actual = { likes: t.numLikes || 0, hates: t.numHates || 0 };
        if (expected.likes !== actual.likes || expected.hates !== actual.hates) {
            voteMismatches.push(`"${t.name}": expected ${expected.likes}L/${expected.hates}H, server has ${actual.likes}L/${actual.hates}H`);
        }
    }

    const lostAdds = [...state.addedAt.entries()]
        .filter(([id]) => !finalIDs.has(id) && !state.seenInBroadcast.has(id))
        .map(([id, a]) => `${state.trackPool.get(id) || id} (added by ${a.user})`);

    const staleClients = stable ? connected.filter(u => signature(u.lastBroadcast) !== finalSignature) : [];

    return { voteMismatches, lostAdds, staleClients, connected, votedTracks: state.voteDelta.size };
}

function report(v, wallSeconds) {
    console.log('\n=============================== RESULTS ===============================');
    console.log('%s  %s  %s  %s  %s  %s  %s  %s',
        'endpoint'.padEnd(22), 'count'.padStart(6), 'ok'.padStart(6), 'rej'.padStart(5), 'fail'.padStart(5),
        'p50'.padStart(6), 'p95'.padStart(6), 'p99'.padStart(6));

    let total = 0, failed = 0;
    const failures = [];
    const names = new Set([...metrics.timings.keys()].filter(n => n !== 'verify'));
    for (const name of [...names].sort()) {
        const sorted = [...metrics.timings.get(name)].sort((a, b) => a - b);
        const r = metrics.results.get(name);
        const p95 = percentile(sorted, 95);
        console.log('%s  %s  %s  %s  %s  %s  %s  %s',
            name.padEnd(22), String(sorted.length).padStart(6),
            String(r ? r.ok : '-').padStart(6), String(r ? r.rejected : '-').padStart(5), String(r ? r.failed : '-').padStart(5),
            `${Math.round(percentile(sorted, 50))}`.padStart(6), `${Math.round(p95)}`.padStart(6), `${Math.round(percentile(sorted, 99))}`.padStart(6));
        if (r) { total += r.ok + r.rejected + r.failed; failed += r.failed; }

        const limit = name === 'spotify.search' ? cfg.searchP95Ms : cfg.p95Ms;
        if (!name.startsWith('ws.') && !name.startsWith('web.logout') && p95 > limit) {
            failures.push(`${name} p95 ${Math.round(p95)}ms > ${limit}ms`);
        }
    }
    console.log('(latencies in ms; rej = expected business rejections like duplicate / playlist full)');
    console.log('\nThroughput: %s req/s over %ss', (total / wallSeconds).toFixed(1), Math.round(wallSeconds));
    console.log('Sockets: %d/%d connected, %d connect errors, %d unexpected disconnects, %d reconnects',
        metrics.sockets.connected, cfg.users, metrics.sockets.connectErrors, metrics.sockets.disconnects, metrics.sockets.reconnects);

    const errorRate = total ? failed / total : 1;
    if (errorRate > cfg.maxErrorRate) failures.push(`error rate ${(errorRate * 100).toFixed(2)}% > ${(cfg.maxErrorRate * 100).toFixed(2)}%`);
    if (metrics.sockets.connected < cfg.users) failures.push(`only ${metrics.sockets.connected}/${cfg.users} sockets connected`);
    if (metrics.sockets.disconnects > 0) failures.push(`${metrics.sockets.disconnects} unexpected socket disconnects`);

    console.log('\nCorrectness:');
    const check = (label, items, detail) => {
        console.log('  %s %s: %d', items.length ? 'FAIL' : ' ok ', label, items.length);
        items.slice(0, 5).forEach(i => console.log('         - %s', detail ? detail(i) : i));
        if (items.length) failures.push(`${label}: ${items.length}`);
    };
    console.log('   (%d accepted adds, %d tracks voted on)', state.addedAt.size, v.votedTracks);
    check('vote counter mismatches', v.voteMismatches);
    check('accepted adds never visible', v.lostAdds);
    check('tracks vanished without skip', [...state.vanished.values()]);
    check('duplicate adds accepted', state.duplicateAccepted);
    check('clients with stale final playlist', v.staleClients, u => u.username);

    if (metrics.errorSamples.length) {
        console.log('\nError samples:');
        metrics.errorSamples.slice(0, 10).forEach(e => console.log('  %s', e));
    }

    console.log('\n%s', failures.length ? 'RESULT: FAIL' : 'RESULT: PASS');
    failures.forEach(f => console.log('  - %s', f));
    return failures.length === 0;
}

async function main() {
    await preflight();

    const users = Array.from({ length: cfg.users }, (_, i) => new VirtualUser(i + 1));
    const startedAt = now();
    const deadline = startedAt + (cfg.rampUpSeconds + cfg.durationSeconds) * 1000;
    const progress = startProgress(startedAt);
    state.running = true;

    const runs = users.map((u, i) => sleep(i * cfg.rampUpSeconds * 1000 / cfg.users).then(() => u.run(deadline)));
    process.on('SIGINT', () => { console.log('\nInterrupted - stopping virtual users ...'); state.running = false; });
    await Promise.all(runs);
    state.running = false;
    clearInterval(progress);
    const wallSeconds = (now() - startedAt) / 1000;

    const verification = await verify(users);
    const passed = report(verification, wallSeconds);

    await Promise.all(users.map(u => u.logout()));
    process.exit(passed ? 0 : 1);
}

main().catch(err => {
    console.error('\nABORTED: %s', err.message);
    process.exit(2);
});
