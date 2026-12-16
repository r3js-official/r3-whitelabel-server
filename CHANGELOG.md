# Changelog

All notable changes to this project are listed here. Versions follow [semver](https://semver.org);
the pairing protocol is versioned separately (`r3-receiver/1`).

## 0.2.0 (2026-12-16)

- Test server support (R3's **Test server**, formerly Test connection): `/_r3/health` also answers
  `protocol` (`r3-receiver/1`). New signed `GET /_r3/selftest` (`R3-Signature` over `"<t>."` with the
  webhook secret, 300 s window; 401 otherwise) answers `{version, protocol, pinnedKeyIds, now, writable,
  freeBytes, lastPollAt, lastErrorCode, lastInstallAt}`: codes and times only, never paths, slugs or messages.
- Every feed poll carries the same facts in the `R3-Receiver-Status` request header (compact JSON), so R3
  sees them for receivers without `PUBLIC_URL` too. The vendored delivery files are unchanged.
- `status.json` also records `lastErrorCode` and `lastInstallAt`; `r3-whitelabel status` prints whether
  `DATA_DIR` is writable, the free space and the clock (`--json`: under `receiver`).
- `pair` prints `PAIRED <target> (key ids …; webhook on|off)` once (it printed two lines before).
- `pull` on a receiver that is not paired (or was unpaired) exits 1 with `NOT PAIRED: …` /
  `UNPAIRED since …` and how to pair, instead of a bare `not_paired`.

## 0.1.1 (2026-12-15)

- CI: manual image build trigger. The workflow can be started by hand (`workflow_dispatch`); run it
  on a `vX.Y.Z` tag to build and push that version's image to `ghcr.io/r3js-official/r3-whitelabel-server`.

## 0.1.0 (2026-12-15)

- First version: pair with a one-time code, poll R3's delivery feed (plus a signed webhook as a
  wake-up), verify every bundle against pinned Ed25519 key ids, install into version folders,
  switch live with an atomic symlink rename, keep 3 versions, serve `/<slug>/` (and `/` per host via
  `DOMAINS`) with the bundle's CSP, `/_r3/health`, Caddy on-demand TLS limited to configured hosts.
- CLI: `serve`, `pair`, `status`, `pull`, `install`, `verify`, `switch`, `unpair-local`. `switch` takes the
  version folder (`switch space-game-r3`, or `switch space-game 3`) and refuses one that is not installed.
