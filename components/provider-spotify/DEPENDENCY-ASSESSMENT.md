# Dependency Assessment: provider-spotify

**Date:** 2026-10-07
**Node.js:** v26.10.0 | **npm:** 11.19.1

## Critical Issues (action required)

| Package | Current | Latest | Issue |
|---------|---------|--------|-------|
| **`request`** | 2.88.2 | — | **Deprecated since 2020.** No security patches. |
| **`request-promise`** | 4.2.5 | — | **Deprecated.** Wrapper around `request`. |
| **`license-reporter`** | 1.2.2 | — | **Deprecated** ("no longer maintained"). |
| **`szero`** | 1.0.0 | — | **Deprecated** ("no longer maintained"). Pulls in vulnerable `yargs`. |
| **`nsp`** (in scripts) | — | — | **Shut down in 2018.** The `security-check` script is dead code; `npm audit` replaced it. |

**104 known vulnerabilities** (18 critical, 42 high) — driven by deprecated transitive deps.

## Recommended Updates

| Package | Current | Wanted | Latest | Notes |
|---------|---------|--------|--------|-------|
| **`express`** | 4.16.0 | 4.16.0 | **5.2.1** | Pinned exactly (no `^`), so `npm update` won't touch it. At minimum bump to `^4.22.3`. |
| **`body-parser`** | 1.19.0 | 1.20.8 | **2.3.0** | In Express 4.16+ `express.json()` and `express.urlencoded()` exist — `body-parser` may be removable. In Express 5 it's built in. |
| **`log4js`** | 4.5.1 | 4.5.1 | **6.9.1** | Two major versions behind. v5+ dropped Node < 10 support and changed config format slightly. |
| **`spotify-web-api-node`** | 5.0.2 | 5.0.2 | 5.0.2 | Current, but **last published Jan 2021** — effectively unmaintained. Watch for a maintained fork or consider using the Spotify Web API directly with `fetch`. |
| **`compression`** | 1.7.4 | 1.8.2 | 1.8.2 | Minor update, safe. |
| **`cors`** | 2.8.5 | 2.8.6 | 2.8.6 | Patch update, safe. |
| **`infinispan`** | 0.16.0 | 0.16.3 | 0.16.3 | Patch update, safe. |
| **`promise-retry`** | 1.1.1 | 1.1.1 | **2.0.1** | Major bump (ESM). Low usage — straightforward update. |
| **`js-yaml`** (dev) | 3.14.1 | 3.15.2 | **5.4.3** | v3 has known prototype pollution. v4+ is safe. |

## Dev Dependencies (lower priority)

| Package | Current | Latest | Notes |
|---------|---------|--------|-------|
| `xo` | 0.38.2 | 5.0.1 | Very far behind. Major linter overhaul. |
| `supertest` | 3.4.2 | 7.3.1 | Four majors behind. |
| `tape` | 4.13.3 | 5.10.2 | Major bump available. |
| `nyc` | 15.1.0 | 18.0.0 | Three majors behind. |
| `nodeshift` | 8.1.1 | 14.0.0 | Only relevant if still deploying via nodeshift (scripts reference `nodejs-10` image — likely dead). |
| `coveralls` | 3.1.0 | 3.1.1 | Patch available. |

## Other Observations

- **No `engines` field** — should add one matching the actual minimum Node version (e.g., `>=18`).
- **`package-lock.json` exists** — verify it's committed to the repo.
- The `openshift` npm script references `nodejs-10` — obsolete, update if still in use.
- The `prepare` script references `nsp check` which shut down in 2018 — remove it.
- **`body-parser`** can likely be replaced with `express.json()` / `express.urlencoded()` built into Express 4.16+.

## Suggested Priority

1. **Replace `request` / `request-promise`** with `fetch` — same as service-playlist, coordinate across both.
2. **Remove `license-reporter`, `szero`, `nsp`** references — all deprecated/dead, just adding vulnerability noise.
3. **Bump `express` to `^4.22.3`** and remove `body-parser` (use `express.json()` instead).
4. **Bump `js-yaml` to 4.x+** — fixes prototype pollution CVE.
5. **Bump `log4js` to 6.x** — same as service-playlist.
6. **Evaluate `spotify-web-api-node`** — works today but unmaintained. Plan for eventual replacement.
7. **Modernize dev tooling** (xo, supertest, tape, nyc, nodeshift) — lowest priority.

## Cross-Component Notes

Both `service-playlist` and `provider-spotify` share the same core problems: deprecated `request`/`request-promise`, old `express`, old `log4js`, and the same `infinispan` client. A coordinated update across both components is recommended.
