# Dependency Assessment: service-playlist

**Date:** 2026-10-07
**Node.js:** v26.10.0 | **npm:** 11.19.1

## Critical Issues (action required)

| Package | Current | Latest | Issue |
|---------|---------|--------|-------|
| **`request`** | 2.88.2 | — | **Deprecated since 2020.** No security patches. Used heavily (~10 call sites in `server.js` plus `EventActivityClient.js`). |
| **`request-promise-native`** | 1.0.8 | — | **Deprecated.** Wrapper around `request`, dies with it. |

**73 known vulnerabilities** in the dependency tree (7 critical, 34 high), many stemming from `request` and its transitive dependencies.

**Recommendation:** Replace both with Node's built-in `fetch` (available since Node 18) or a maintained library like `undici`. This is the single highest-priority change.

## Recommended Updates

| Package | Current | Wanted | Latest | Notes |
|---------|---------|--------|--------|-------|
| **`express`** | 4.17.1 | 4.22.3 | **5.2.1** | v5 is stable now. Update to 4.22.x first (semver-compatible), then evaluate v5 migration. |
| **`ajv`** | 6.12.6 | 6.15.0 | **8.20.0** | Has 2 moderate CVEs (prototype pollution, ReDoS). Update to 6.15.0 (drop-in) fixes both. v8 is a breaking API change. |
| **`log4js`** | 4.5.1 | 4.5.1 | **6.9.1** | Two major versions behind. v5+ dropped Node < 10 support and changed config format slightly. |
| **`compression`** | 1.7.4 | 1.8.2 | 1.8.2 | Minor update, safe to bump. |
| **`cors`** | 2.8.5 | 2.8.5 | 2.8.6 | Patch update, safe to bump. |
| **`infinispan`** | 0.16.0 | 0.16.3 | 0.16.3 | Patch update within range, safe. |

## Dev Dependencies (lower priority)

| Package | Current | Latest | Notes |
|---------|---------|--------|-------|
| `gulp` | 4.0.2 | 5.0.1 | Major bump — evaluate if you still need gulp at all. |
| `gulp-eslint` | 6.0.0 | — | Depends on ESLint 6. Consider switching to direct `eslint` with flat config. |
| `eslint-plugin-mocha` | 4.12.1 | 12.0.2 | Very far behind. |
| `eslint-plugin-node` | 5.1.1 | 11.1.0 | Very far behind. |

## Other Observations

- **`engines.node` says `>=6.11.0`** — running Node 26. Update to `>=18` or `>=20` to reflect reality and unlock modern APIs.
- **No `package-lock.json`** checked into the repo. Commit a lockfile for reproducible builds.
- The **`util`** dependency (0.12.5) is a polyfill for Node's built-in `util` module — on Node 26 it's unnecessary and can be removed.

## Suggested Priority

1. **Replace `request` / `request-promise-native`** with `fetch` or `undici` — eliminates deprecated packages and most of the 73 vulnerabilities.
2. **Bump `ajv` to 6.15.0** — fixes two CVEs, drop-in compatible.
3. **Bump `express` to 4.22.x** — picks up security and bug fixes within semver range.
4. **Bump `log4js` to 6.x** — two majors behind, moderate effort.
5. **Remove `util` dependency** — unnecessary on modern Node.
6. **Modernize dev tooling** (gulp/eslint) — lowest priority, tackle when convenient.
