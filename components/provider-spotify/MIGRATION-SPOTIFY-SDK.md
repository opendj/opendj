# Migration Plan: spotify-web-api-node → @spotify/web-api-ts-sdk

**Date:** 2026-10-07
**Status:** Planned
**Estimated effort:** Medium (half-day to one day)

## Why

`spotify-web-api-node` was **archived** by its maintainer in May 2026. It will receive no further updates, bug fixes, or Spotify API compatibility patches. The official replacement is Spotify's own `@spotify/web-api-ts-sdk`, which ships both ESM and CommonJS builds and uses native `fetch`.

## Current State

### Library instantiation pattern

```js
const SpotifyWebApi = require('spotify-web-api-node');

// Factory: create instance with client credentials
function getTemporarySpotifyApi() {
    return new SpotifyWebApi({
        clientId: spotifyClientID,
        clientSecret: spotifyClientSecret,
        redirectUri: spotifyRedirectUri
    });
}

// Per-account: set tokens on the instance
spotifyApi.setAccessToken(token);
spotifyApi.setRefreshToken(refreshToken);
```

### Auth flow: Authorization Code Flow

1. **Login** (`/events/:eventID/providers/spotify/login`): Generates authorize URL via `spotifyApi.createAuthorizeURL(scopes, state)`, redirects user to Spotify consent page.
2. **Callback** (`/auth_callback`): Receives auth code, trades it for tokens via `spotifyApi.authorizationCodeGrant(code)`, stores tokens in Infinispan cache.
3. **Token refresh**: Background job calls `api.refreshAccessToken()` for each account, stores new tokens.

### API methods used (30 call sites across app.js)

| Method | Call sites | Category |
|--------|-----------|----------|
| `new SpotifyWebApi(config)` | 1 | Instantiation |
| `createAuthorizeURL(scopes, state)` | 1 | Auth |
| `authorizationCodeGrant(code)` | 1 | Auth |
| `setAccessToken(token)` | 3 | Auth |
| `setRefreshToken(token)` | 2 | Auth |
| `getAccessToken()` | 1 | Auth |
| `getRefreshToken()` | 1 | Auth |
| `refreshAccessToken()` | 2 | Auth |
| `getMe()` | 2 | User profile |
| `play(options)` | 4 | Playback |
| `pause(options?)` | 2 | Playback |
| `seek(posMs)` | 0 (not found) | Playback |
| `setVolume(vol, options)` | 1 | Playback |
| `getMyCurrentPlaybackState()` | 3 | Playback |
| `getMyDevices()` | 2 | Devices |
| `transferMyPlayback(options)` | 1 | Devices |
| `searchTracks(query, options)` | 1 | Search |
| `searchPlaylists(query)` | 1 | Search |
| `getTrack(id)` | 1 | Tracks |
| `getAlbum(id)` | 1 | Tracks |
| `getArtist(id)` | 1 | Tracks |
| `getUserPlaylists(options)` | 1 | Playlists |
| `getPlaylist(id, options)` | 2 | Playlists |

### Response shape difference

**Old library** wraps all responses in `{ body: <data>, headers: <headers>, statusCode: <number> }`.
Code accesses data via `.body` everywhere (e.g., `tokenData.body.access_token`, `data.body.tracks`).

**New SDK** returns the data directly (no `.body` wrapper).

This is the **most pervasive change** — every response access needs `.body` removed.

## Test Gating

Every phase below is gated by the integration test suite. Before starting a phase, run:

```bash
npm test                           # standard suite (16+ tests)
TEST_PLAYBACK=true npm test        # full suite including playback (play, pause, currentTrack)
```

Both must pass **before** the phase begins (baseline) and **after** the phase is complete (regression check). Do not proceed to the next phase until the full playback suite passes. If a test fails after a change, fix it before moving on.

The test suite covers: health/readiness, Spotify auth redirect, devices, current track, search (schema + known result), track details (exact values), playlists (schema + known playlist), unknown event handling, and playback (play/pause/currentTrack state). This is the safety net that makes a 30-call-site migration survivable.

## Migration Steps

### Phase 1: Install and instantiation

1. **Run baseline:** `TEST_PLAYBACK=true npm test` — all tests must pass
2. `npm install @spotify/web-api-ts-sdk`
3. `npm uninstall spotify-web-api-node`
4. Replace `require('spotify-web-api-node')` with `require('@spotify/web-api-ts-sdk')`
5. Rewrite `getTemporarySpotifyApi()`:
   ```js
   // Old
   return new SpotifyWebApi({ clientId, clientSecret, redirectUri });

   // New — the SDK doesn't take redirectUri at construction.
   // For auth code flow, use SpotifyApi.withUserAuthorization()
   // or manage tokens manually with SpotifyApi.withAccessToken()
   ```

6. **Run regression:** `TEST_PLAYBACK=true npm test` — all tests must pass before proceeding

### Phase 2: Auth flow rewrite

1. **Run baseline:** `TEST_PLAYBACK=true npm test` — confirm Phase 1 left everything green

This is the most complex part. The old library has built-in methods for the Authorization Code Flow (`createAuthorizeURL`, `authorizationCodeGrant`). The new SDK has different auth strategies.

**Option A — Use the SDK's built-in auth:**
The new SDK supports Authorization Code Flow with PKCE via `SpotifyApi.withUserAuthorization()`. However, it's designed for a different flow (client-side PKCE) and may not fit the server-side redirect pattern.

**Option B — Manual auth + SDK for API calls (recommended):**
Keep the OAuth flow manual (construct URLs and exchange codes using `fetch` directly — the Spotify auth endpoints are simple REST calls), then create SDK instances with the resulting tokens:

```js
// Manual: build authorize URL
const authorizeURL = `https://accounts.spotify.com/authorize?${new URLSearchParams({
    response_type: 'code',
    client_id: spotifyClientID,
    scope: spotifyScopes.join(' '),
    redirect_uri: spotifyRedirectUri,
    state: state
})}`;

// Manual: exchange code for tokens
const tokenResponse = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Authorization': 'Basic ' + btoa(spotifyClientID + ':' + spotifyClientSecret)
    },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: spotifyRedirectUri })
});
const tokenData = await tokenResponse.json();

// Manual: refresh token
const refreshResponse = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Authorization': 'Basic ' + btoa(spotifyClientID + ':' + spotifyClientSecret)
    },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken })
});
const refreshData = await refreshResponse.json();

// Create SDK instance with tokens for API calls
const sdk = SpotifyApi.withAccessToken(spotifyClientID, {
    access_token: tokenData.access_token,
    token_type: 'Bearer',
    expires_in: tokenData.expires_in,
    refresh_token: tokenData.refresh_token
});
```

This approach is cleanest because:
- The current code already manages token storage in Infinispan manually
- Multiple SDK instances exist (one per account) with different tokens
- The auth flow is server-side redirect, not PKCE

6. **Run regression:** `TEST_PLAYBACK=true npm test` — all tests must pass before proceeding

### Phase 3: API method mapping

1. **Run baseline:** `TEST_PLAYBACK=true npm test` — confirm Phase 2 left everything green

| Old method | New SDK equivalent |
|------------|-------------------|
| `api.getMe()` | `sdk.currentUser.profile()` |
| `api.play(options)` | `sdk.player.startResumePlayback(deviceId, contextUri, uris, offset, positionMs)` |
| `api.pause()` | `sdk.player.pausePlayback(deviceId)` |
| `api.setVolume(vol, opts)` | `sdk.player.setPlaybackVolume(vol, deviceId)` |
| `api.getMyCurrentPlaybackState()` | `sdk.player.getPlaybackState()` |
| `api.getMyDevices()` | `sdk.player.getAvailableDevices()` |
| `api.transferMyPlayback(opts)` | `sdk.player.transferPlayback(deviceIds, play)` |
| `api.searchTracks(q, opts)` | `sdk.search(q, ['track'], undefined, opts.limit)` |
| `api.searchPlaylists(q)` | `sdk.search(q, ['playlist'])` |
| `api.getTrack(id)` | `sdk.tracks.get(id)` |
| `api.getAlbum(id)` | `sdk.albums.get(id)` |
| `api.getArtist(id)` | `sdk.artists.get(id)` |
| `api.getUserPlaylists(opts)` | `sdk.currentUser.playlists.playlists(opts.limit)` |
| `api.getPlaylist(id, opts)` | `sdk.playlists.getPlaylist(id)` |

2. Migrate each API method per the mapping table above, one category at a time (search, tracks, playback, devices, playlists, user profile). Run `TEST_PLAYBACK=true npm test` after each category to catch regressions early.
3. **Run regression:** `TEST_PLAYBACK=true npm test` — all tests must pass before proceeding

### Phase 4: Response shape migration

1. **Run baseline:** `TEST_PLAYBACK=true npm test` — confirm Phase 3 left everything green

Remove `.body` from all response accesses. The new SDK returns data directly.

```js
// Old
let spotifyUser = await api.getMe();
account.display = spotifyUser.body.display_name;

// New
let spotifyUser = await sdk.currentUser.profile();
account.display = spotifyUser.display_name;
```

**Every `.body` access across ~30 call sites needs updating.** Search for `\.body\.` and `\.body\[` to find them all.

2. **Run regression:** `TEST_PLAYBACK=true npm test` — all tests must pass before proceeding

### Phase 5: Instance management rewrite

1. **Run baseline:** `TEST_PLAYBACK=true npm test` — confirm Phase 4 left everything green

The current code maintains a `mapOfSpotifyApis` — a map of `SpotifyWebApi` instances keyed by `eventID-accountID`, with tokens set/updated on the instance via `setAccessToken`/`setRefreshToken`.

The new SDK doesn't have `setAccessToken()`. Instead, create a new `SpotifyApi.withAccessToken()` instance when tokens change, or implement a custom `IAccessTokenStrategy` that reads tokens from the Infinispan cache.

**Recommended approach:** Replace `mapOfSpotifyApis` with a factory function that creates a fresh SDK instance from the account's current tokens each time. The SDK is lightweight and stateless — no need to cache instances.

```js
function getSpotifyApiForAccount(account) {
    return SpotifyApi.withAccessToken(spotifyClientID, {
        access_token: account.access_token,
        token_type: 'Bearer',
        expires_in: 3600,
        refresh_token: account.refresh_token
    });
}
```

2. **Run final regression:** `TEST_PLAYBACK=true npm test` — all tests must pass. This is the migration-complete gate.

## Risk Assessment

| # | Risk | Severity | Mitigation |
|---|------|----------|------------|
| 1 | **Response shape change (.body removal)** — 30+ sites. Missing one causes a silent `undefined` at runtime. | **High** | Grep for all `.body.` and `.body[` accesses. Add a smoke test that exercises each endpoint. |
| 2 | **Auth flow differences** — the new SDK's built-in auth strategies may not match the existing server-side redirect flow. | **Medium** | Use Option B (manual auth + SDK for API calls). The Spotify auth endpoints are stable REST and don't need a library. |
| 3 | **Player API parameter differences** — `play()` takes positional args instead of an options object. | **Medium** | Map each call site carefully. The new SDK's `startResumePlayback(deviceId, contextUri, uris, offset, positionMs)` has a different signature than the old `play({device_id, uris, position_ms})`. |
| 4 | **Instance lifecycle change** — old code mutates token state on cached instances. New SDK instances are created with tokens. | **Medium** | Replace instance cache with factory function. Simpler and eliminates stale-token bugs. |
| 5 | **Error shape change** — old library throws `WebapiAuthenticationError` with `.body`, `.statusCode`, `.headers`. New SDK may throw differently. | **Medium** | Review all catch blocks that inspect error properties. Test with invalid tokens. |
| 6 | **Missing API methods** — some old library methods may not have direct equivalents. | **Low** | All methods used are standard Spotify Web API endpoints. The official SDK covers the full API. |

## Testing Plan

The automated integration test suite (`test/integration.test.js`) covers the following. Run with `npm test` (standard) or `TEST_PLAYBACK=true npm test` (full):

| Area | Tests | What's verified |
|------|-------|----------------|
| Health/readiness | 2 | `/ready` and `/health` return 200 |
| Internal | 1 | `/internal/dump` returns JSON array |
| Auth | 1 | Login endpoint redirects to `accounts.spotify.com` |
| Devices | 1 | Device map is a valid object |
| Current track | 1 | Playback state endpoint returns 200 |
| Search | 4 | Returns 20 results; full schema on every result; "Billie Jean" found with exact values; empty query handled |
| Track details | 3 | Exact values for known track (Flip Ya Lid); genre/metrics types; invalid ID → error |
| Playlists | 3 | Array response; schema on every item; known playlist "GuteLauneKurz" found |
| Unknown event | 2 | Empty device map; search error for missing accounts |
| Playback | 3 | Play track → currentTrack shows playing → pause (requires `TEST_PLAYBACK=true`) |

**Manual checks** (not yet automated — verify these at least once after the full migration):
1. **Auth flow end-to-end**: Login → Spotify consent → callback → tokens stored in Infinispan
2. **Token refresh**: Let a token expire, verify background refresh job renews it
3. **Volume control**: `setVolume` endpoint
4. **Device transfer**: `transferMyPlayback` endpoint

## Dependencies After Migration

```
compression, cors, express, infinispan, log4js, @spotify/web-api-ts-sdk
eslint (dev)
```

This removes the last third-party HTTP client dependency (`superagent`, bundled inside `spotify-web-api-node`) from the production stack.

## References

- [@spotify/web-api-ts-sdk (npm)](https://www.npmjs.com/package/@spotify/web-api-ts-sdk)
- [@spotify/web-api-ts-sdk (GitHub)](https://github.com/spotify/spotify-web-api-ts-sdk)
- [Introducing the TypeScript SDK](https://developer.spotify.com/blog/2023-07-03-typescript-sdk)
- [Spotify Web API Reference](https://developer.spotify.com/documentation/web-api)
