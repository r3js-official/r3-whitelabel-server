# Changelog

All notable changes to this project are listed here. Versions follow [semver](https://semver.org);
the pairing protocol is versioned separately (`r3-receiver/1`).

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
