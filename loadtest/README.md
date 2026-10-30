# OpenDJ Load Test

Simulates up to N (default 100) concurrent event participants and checks that OpenDJ
stays **fast and correct** while they use it.

Each virtual user acts like the frontend does. It logs in via service-web, keeps a Socket.IO
connection to `/event/<eventID>` open, and then, with 3–10 s of think time between actions:

| Action | Weight | Endpoint |
| ------ | ------ | -------- |
| like / hate / un-vote a track | 40 | `POST service-playlist …/tracks/spotify:<id>/feedback` |
| view playlist | 20 | `GET service-playlist …/playlists/<id>` |
| refresh via socket | 20 | socket `refresh-playlist` → `current-playlist` |
| add a track | 12 | `POST service-playlist …/tracks` |
| add an already queued track (must be rejected) | 5 | `POST service-playlist …/tracks` |
| search | 3 | `GET provider-spotify …/search` (hits the Spotify API every time) |

All weights can be changed with `WEIGHT_*` env vars.

## Correctness checks

Once the load phase ends, the test waits for things to settle and then compares what clients did with what the server ended up with:

- **Vote counter mismatches**: for each track, `numLikes`/`numHates` must equal the baseline plus all votes the server accepted.
- **Accepted adds never visible**: a track whose add returned 200 but never showed up in any broadcast or in the final playlist.
- **Tracks vanished without skip**: a track left the list while the current track stayed the same.
- **Duplicate adds accepted**: re-adding a track that is already queued must return `PLYLST-110`.
- **Clients with stale final playlist**: every connected socket must end up with the same playlist as the REST API.

It also collects p50/p95/p99 per endpoint, socket connect, welcome, refresh and add→broadcast
propagation latency, plus unexpected disconnects. The exit code is `0` for PASS, `1` for FAIL, and `2` if the test aborted.

## Prerequisites

1. **A dedicated event** (default ID `loadtest`). Create it in the UI and log in with Spotify as
   the provider: track lookups and searches need the event's Spotify account. Don't use the
   public `demo` event. Real visitors would get disturbed, and their actions show up as false
   positives in the correctness checks. The test refuses `demo` unless you set `ALLOW_DEMO_EVENT=true`.
2. No curator actions on that event during the run. Deleting or moving tracks would trip the "vanished" check.
3. Node.js 18 or newer.

## Run

```bash
cd loadtest
npm install

# Smoke test: 5 users, 30 s
BASE_URL=https://www.opendj.io EVENT_ID=loadtest npm run smoke

# Full test: 100 users, 30 s ramp-up, 3 min steady state
BASE_URL=https://www.opendj.io EVENT_ID=loadtest npm start

# Local services (default ports 8082/8081/3000)
EVENT_ID=loadtest npm start
```

## Configuration

| Variable | Default | Meaning |
| -------- | ------- | ------- |
| `BASE_URL` | – | e.g. `https://www.opendj.io`; derives all `/api/<service>/v1` URLs. Without it, local ports are used |
| `PLAYLIST_PROVIDER_URL`, `SPOTIFY_PROVIDER_URL`, `WEB_PROVIDER_URL`, `WS_HOST`, `WS_PATH` | derived | override individual endpoints |
| `WS_TRANSPORTS` | `websocket` | `polling,websocket` only works against a single service-web replica (no cookie stickiness in this client) |
| `EVENT_ID` | `loadtest` | event under test |
| `USERS` | `100` | concurrent virtual users |
| `RAMP_UP_SECONDS` / `DURATION_SECONDS` | `30` / `180` | ramp-up and steady state |
| `THINK_MIN_MS` / `THINK_MAX_MS` | `3000` / `10000` | pause between actions per user |
| `MAX_ERROR_RATE` | `0.01` | failed (non-2xx, non-business-rejection) requests |
| `P95_MS` / `SEARCH_P95_MS` | `1000` / `3000` | p95 latency limits |
| `WEIGHT_FEEDBACK`, `WEIGHT_VIEW`, `WEIGHT_REFRESH`, `WEIGHT_ADD`, `WEIGHT_DUPLICATE`, `WEIGHT_SEARCH` | see above | action mix |

To push harder than real users do (stress test), lower the think time: `THINK_MIN_MS=500 THINK_MAX_MS=1500`.

## Notes

- Spotify rate-limits its Web API, and an app in Spotify development mode only allows allowlisted
  accounts. A high search weight ends up measuring Spotify rather than OpenDJ. Track details are
  cached in Data Grid, so adds only reach Spotify the first time a track is seen.
- The playlist fills up at `maxTracksInPlaylist` (50 by default). After that, adds are rejected with
  `PLYLST-115`. These count as business rejections (`rej`), not failures.
- Test users are named `lt-<runId>-<n>` and show up in the event's activity feed and user statistics.
