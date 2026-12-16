# r3-whitelabel-server

Serve the projects you export from R3 on your own server, or your client's, under your own domain. **Quick start** (Docker with automatic HTTPS):

```sh
git clone https://github.com/r3js-official/r3-whitelabel-server.git && cd r3-whitelabel-server
cp .env.example .env   # set DOMAIN, ACME_EMAIL and PAIRING_CODE (the one-time code from R3, see §3 Pairing)
docker compose up -d --build
docker compose logs receiver | grep PAIRED   # expected: ... INFO  PAIRED rcv-xxxxxxxxxx (key ids ...; webhook on)
```

Next, in R3, export a project to this server. It shows up at `https://<DOMAIN>/<slug>/` within 5 minutes, or straight away
when R3 can reach the server. You need DNS for `DOMAIN` pointing at this host, ports 80 and 443 open, and outbound HTTPS to `api.r3js.org`.

---

## What it does

- **Pairs once** with your R3 account using a one-time code. After that, no R3 login is stored here, only a
  read-only delivery token for this one server.
- **Fetches every export you send** to this server. It checks R3's feed every 5 minutes, and R3 also sends a signed
  wake-up call when it can reach the server. Every file is checked against R3's Ed25519 signature before anything is installed.
- **Installs each delivery into its own version folder** and switches it live in one atomic step. Visitors never see a
  half-installed project, and the last 3 versions stay on disk so you can roll back.
- **Serves your projects** at `/<slug>/`, or at `/` of their own host (`DOMAINS`), with the security headers the
  project was built with. The pages carry no R3 branding and make no calls back to R3.
- **Has nothing that switches it off.** It has no licence check, no clock and no kill switch. If your R3 plan ends or the
  server is unpaired, **your installed projects keep running; new updates stop.**

One Node.js 20 process with **no npm dependencies** (node:http, node:crypto, node:fs only), so you can read all
of it in one sitting. `src/vendor/r3-delivery/` holds R3's own delivery-checking code, copied byte for byte
(`VENDOR.json` lists their checksums).

## Contents

1. [Install with Docker and Caddy (HTTPS included)](#1-install-with-docker-and-caddy-https-included)
2. [Install behind your own proxy, on localhost only, or with plain Node](#2-install-behind-your-own-proxy-on-localhost-only-or-with-plain-node)
3. [Pairing](#3-pairing)
4. [Configuration](#4-configuration)
5. [How projects are served](#5-how-projects-are-served)
6. [Updating](#6-updating)
7. [Installing a downloaded file](#7-installing-a-downloaded-file)
8. [When a plan ends, or you unpair](#8-when-a-plan-ends-or-you-unpair)
9. [Signing keys and pinning](#9-signing-keys-and-pinning)
10. [Files on disk and backups](#10-files-on-disk-and-backups)
11. [Troubleshooting](#11-troubleshooting)
12. [For AI agents](#12-for-ai-agents)

## 1. Install with Docker and Caddy (HTTPS included)

You need: a Linux host with Docker (with the compose plugin), a DNS `A`/`AAAA` record for your host name pointing
at it, inbound ports **80 and 443** open, and outbound HTTPS.

```sh
git clone https://github.com/r3js-official/r3-whitelabel-server.git
cd r3-whitelabel-server
cp .env.example .env
```

Edit `.env`:

```sh
DOMAIN=games.example.com          # this server's host name
ACME_EMAIL=you@example.com        # for Let's Encrypt
PAIRING_CODE=R3P-XXXX-XXXX-XXXX   # from R3, valid 15 minutes, works once
```

Start it:

```sh
docker compose up -d --build
docker compose logs receiver
```

`--build` builds the image from this folder. You can drop `--build` to use the published image
`ghcr.io/r3js-official/r3-whitelabel-server` instead (pin a version with `RECEIVER_VERSION=0.2.0` in `.env`).

The compose file runs two containers:

- `receiver`: this server, listening on port 8080 inside the compose network only. Its data lives in the volume `receiver-data`.
- `caddy`: the official `caddy:2` image. It gets and renews Let's Encrypt certificates on its own. It asks the
  receiver (`/_r3/caddy-ask`) before each certificate, and the receiver allows **only `DOMAIN` and the hosts in
  `DOMAINS`**, so nobody can make your server request certificates for other names.

Check it:

```sh
curl -s https://games.example.com/_r3/health      # or: wget -qO- https://games.example.com/_r3/health
# {"ok":true,"version":"0.2.0","protocol":"r3-receiver/1","paired":true,"target":"rcv-xxxxxxxxxx"}
docker compose exec receiver r3-whitelabel status
```

The commands in the rest of this README are written for compose. With the `docker run` routes of §2, use the
container name instead; see [Commands for each route](#commands-for-each-route).

## 2. Install behind your own proxy, on localhost only, or with plain Node

If the host already runs nginx, Traefik, Apache or another proxy that handles HTTPS, run only the receiver.

**Docker without Caddy:**

```sh
git clone https://github.com/r3js-official/r3-whitelabel-server.git && cd r3-whitelabel-server
docker build -t r3-whitelabel-server .
docker run -d --name r3-receiver --restart unless-stopped \
  -p 127.0.0.1:8080:8080 -v r3-receiver-data:/data \
  -e PUBLIC_URL=https://games.example.com \
  -e PAIRING_CODE=R3P-XXXX-XXXX-XXXX \
  r3-whitelabel-server
docker logs r3-receiver | grep PAIRED
```

`R3_API=https://api.r3js.org` is the default: leave it out when you pair with a code from r3js.org. Only for R3's
own dev / testing environment use `R3_API=https://api.dev.r3js.org`: a pairing code works only on the R3 that made it.

**Docker, localhost only (no DNS, no inbound ports):**

For a test, or a host whose proxy you set up later. Nothing listens beyond `127.0.0.1`, and the receiver only
makes outbound HTTPS calls to R3 (`R3_API`, default `https://api.r3js.org`):

```sh
git clone https://github.com/r3js-official/r3-whitelabel-server.git && cd r3-whitelabel-server
docker build -t r3-whitelabel-server .
docker run -d --name r3-receiver --restart unless-stopped \
  -p 127.0.0.1:8080:8080 -v r3-receiver-data:/data \
  -e PAIRING_CODE=R3P-XXXX-XXXX-XXXX \
  r3-whitelabel-server
docker logs r3-receiver | grep -E 'PAIRED|PAIRING FAILED'   # expected: INFO  PAIRED rcv-… (…; webhook off)
wget -qO- http://127.0.0.1:8080/_r3/health                  # or curl -s; expected "paired":true
```

(`R3_API` is left out: production is the default. Add `-e R3_API=https://api.dev.r3js.org` only for R3's dev / testing environment.)
`PUBLIC_URL` is left out here, which is fine, but you lose two things: R3 has no address to send the wake-up call
to (the log says `webhook off`), so an export arrives at the next check (within 5 minutes) or at once when you run
`docker exec r3-receiver r3-whitelabel pull`; and R3's **Test connection** button cannot ask the server
itself: it reports when the receiver last checked in instead (fine within the last day; "never polled" until
its first check).
The projects are at `http://127.0.0.1:8080/<slug>/`. To go public later, put a proxy in front of it, then
pair again with `PUBLIC_URL` set (recreate the container with `-e PUBLIC_URL=https://…`, run `pair <new code>`).

**Plain Node 20+ (no Docker, no `npm install`):**

```sh
git clone https://github.com/r3js-official/r3-whitelabel-server.git && cd r3-whitelabel-server
export DATA_DIR=$PWD/data PUBLIC_URL=https://games.example.com
node src/cli.js pair R3P-XXXX-XXXX-XXXX      # prints once: PAIRED rcv-xxxxxxxxxx (key ids …; webhook on)
node src/cli.js serve                        # listens on :8080 (PORT to change)
```

Keep `serve` running with your process manager (systemd, pm2, supervisord). Every command reads the same
environment, so set `DATA_DIR` the same way for each of them.

**Proxy it** (nginx example). Pass the `Host` header through, because `DOMAINS` relies on it:

```nginx
server {
    server_name games.example.com;
    # ... your TLS settings ...
    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host $host;
    }
}
```

`PUBLIC_URL` is optional. When it is set, R3 can wake the receiver the moment you export (`/_r3/webhook`), and
R3's **Test server** button (called **Test connection** in older R3 versions) asks the server itself: the public
`/_r3/health` and the signed `/_r3/selftest` (§5). Without it, the receiver still gets every export by polling, and
**Test server** reads what the receiver reported on its last check (the `R3-Receiver-Status` header, §5): how long
ago it checked in, its version, clock, disk space and last error code.

### Commands for each route

Every `r3-whitelabel` command runs inside the container. `r3-receiver` is the `--name` from `docker run`:

| What | Docker Compose (§1) | `docker run` (§2) | Plain Node (§2) |
|---|---|---|---|
| any command | `docker compose exec receiver r3-whitelabel <cmd>` | `docker exec r3-receiver r3-whitelabel <cmd>` | `node src/cli.js <cmd>` |
| service log | `docker compose logs -f receiver` | `docker logs -f r3-receiver` | the output of `serve` |
| health | `docker compose exec receiver wget -qO- http://127.0.0.1:8080/_r3/health` | `wget -qO- http://127.0.0.1:8080/_r3/health` (or `curl -s`) | same as `docker run` |
| restart | `docker compose restart receiver` | `docker restart r3-receiver` | your process manager |

The image has `wget` but no `curl`; on the host, either works. Straight to the receiver (no TLS) the answer is
`HTTP/1.1 200`; through Caddy or another HTTPS proxy you usually see `HTTP/2 200`.

**What shows in the service log.** The background `serve` process logs what it does on its own checks and wake-up
calls: `INSTALLED <slug>-r<n> release <R> …`, `LIVE /<slug>/ → <slug>-r<n>`, `PRUNED …`, `FAILED …`. A command you
run yourself (`pull`, `install`, `switch`) prints its own lines to your terminal instead; they do **not** appear in
`docker logs`. After a manual `pull`, `r3-whitelabel status` shows what is live.

A restart (`docker restart`, a reboot with `--restart unless-stopped`) keeps the pairing and everything installed:
both live in the `/data` volume, and `PAIRING_CODE` is ignored once paired.

## 3. Pairing

1. In R3, open **Settings → Clients → (your client) → Pair a server**. R3 shows a code like `R3P-7K2Q-M9XD-4TNB`. It works **once** and expires after **15 minutes**.
2. Give the code to the receiver, either way:
   - set `PAIRING_CODE` before the first start (it is redeemed at boot, then ignored; you may delete it afterwards), or
   - run `r3-whitelabel pair <code>`: `docker compose exec receiver r3-whitelabel pair R3P-…`,
     `docker exec r3-receiver r3-whitelabel pair R3P-…`, or `node src/cli.js pair R3P-…`. A running `serve` picks up the new pairing within 5 seconds.
3. Success prints one line, `PAIRED <target> (key ids …; webhook on|off)`, and R3 shows **Paired ✓**.

What pairing stores: the target name, the token (in `secrets/delivery-token`, mode 0600) and the key ids R3 signs with.

**Pair again** if you lose the disk, move to a new machine, or the server was unpaired. In R3, use **Pair again** on the
server and run `pair` with the new code. Projects already installed are kept. The receiver re-reads the feed and
skips anything it already has.

## 4. Configuration

Everything is set through environment variables; no file needs editing. An invalid value stops the program with a message naming the variable.

| Variable | Default | Meaning |
|---|---|---|
| `R3_API` | `https://api.r3js.org` | R3's api address. For dev / testing use `https://api.dev.r3js.org` (a pairing code is valid only on the R3 that made it) |
| `PAIRING_CODE` | — | one-time code, redeemed at the first start (or after an unpair), then ignored |
| `DATA_DIR` | `/data` | where state, secrets and projects live |
| `PORT` | `8080` | HTTP port |
| `PUBLIC_URL` | — | `https://host` of this receiver, sent at pairing (webhook + Test connection). Compose sets it to `https://$DOMAIN` |
| `POLL_SECONDS` | what pairing says (300) | how often to check for updates, 60 to 86400 |
| `KEEP_VERSIONS` | `3` | versions kept per project for rollback, 1 to 100 or `all` |
| `DOMAINS` | — | `host=slug,host=slug`: serve a project at `/` of its own host (also allowed for HTTPS) |
| `DOMAIN` | — | this server's own host name (compose and Caddy) |
| `ACME_EMAIL` | — | Let's Encrypt e-mail (compose and Caddy) |
| `R3_PIN_KEY_IDS` | — | comma list of R3 signing key ids to accept at pairing ([§9](#9-signing-keys-and-pinning)) |
| `LOG_FORMAT` | `text` | `text` or `json` |

After you change `.env`, run `docker compose up -d` again to apply it.

## 5. How projects are served

- Each project you export is served at **`/<slug>/`** on every host that reaches this server. The slug is set in
  R3's Export dialog, for example `https://games.example.com/space-game/`.
- `DOMAINS=play.example.com=space-game` also serves that project at `https://play.example.com/`. Point
  `play.example.com`'s DNS at this server too, and Caddy gets its certificate the first time someone visits.
- `/` on any other host answers an empty 404. There is no listing of projects.
- `/_r3/` belongs to the receiver: `/_r3/health` (public; reports only whether the server is paired), `/_r3/selftest`
  (signed; for R3's **Test server**, below), `/_r3/webhook` (R3's signed wake-up call). `/_r3/rooms` is reserved for
  multiplayer in a later version and answers 404.
- Only the files a project's signed manifest lists are served. The headers come from the manifest:
  `Content-Security-Policy` (`connect-src` and `style-src`, exactly as the project was built; a project with no outside
  connections gets `connect-src 'self'`), `immutable` caching
  for content-addressed files under `project/files/`, and `no-cache` for `index.html` and `manifest.json`.

### What R3's Test server sees

R3's **Test server** button runs a list of checks (paired, reachable, certificate, version, keys, clock, disk,
polling) and shows a fix next to each one that fails. The receiver gives it these facts and nothing else: no paths,
no project names, no error messages (those stay in `status` and the log on your server).

| Field | Meaning |
|---|---|
| `version` | this receiver's version (`package.json`) |
| `protocol` | the delivery protocol it speaks, `r3-receiver/1` |
| `pinnedKeyIds` | the R3 signing key ids it trusts (§9) |
| `now` | its clock (ISO time); R3 warns above 60 s off and fails above 300 s, where webhooks are refused |
| `writable`, `freeBytes` | whether `DATA_DIR` can be written right now, and the bytes free on it |
| `lastPollAt`, `lastErrorCode` | its last check of R3 and how it ended: `null` (fine), `unpaired`, `unreachable`, `keys_http_<n>`, `feed_http_<n>`, `delivery_failed` or `internal` |
| `lastInstallAt` | when it last installed a delivery (`null`: never) |

How R3 gets them:

- **With `PUBLIC_URL`** (a webhook secret from pairing): R3 calls `GET /_r3/selftest` with the header
  `R3-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(webhook secret, "<t>.")>`, signed like the webhook with an empty
  body. A valid call within 300 s answers the fields above as JSON; anything else answers `401 {"ok":false}` and is
  logged as `SELFTEST refused: …`. `/_r3/health` additionally answers `protocol`.
- **Without `PUBLIC_URL`**: R3 cannot call the server, so every check of the feed carries the same fields as compact
  JSON in the request header `R3-Receiver-Status` (every receiver sends it, from version 0.2.0). R3 shows what the
  last check reported; a receiver that is not running reports nothing, and Test server says when it last checked in.

`r3-whitelabel status` prints the same local facts on the box (`data dir: writable, … MB free; clock …`; with
`--json` under `receiver`).

## 6. Updating

**Projects** update themselves: export again in R3. The new version is installed beside the old one and switched live
in one step. A visitor's page that is already open finishes loading from the old version.

**Two numbers.** Each version folder is named `<slug>-r<n>`, where `n` counts the deliveries of that project to
*this* server (1, 2, 3 …). The **release** number is R3's own count of the project's releases. They are often
different: the first delivery of release 2 is installed as `space-game-r1`. `status` shows both
(`live space-game-r1  release 2`).

Roll back to an earlier version that is still on disk, by its folder:

```sh
docker compose exec receiver r3-whitelabel status                 # lists the version folders of each project
docker compose exec receiver r3-whitelabel switch space-game-r3   # prints: LIVE /space-game/ → space-game-r3 (release …)
```

`switch space-game 3` means the same folder (`-r3`); the number is never the release number. A folder that is not
installed is refused, and the message lists the ones that are. A rollback stays in place until the next new export arrives.

**The receiver itself:**

```sh
git pull && docker compose up -d --build                   # compose, built from source
# or set RECEIVER_VERSION=X.Y.Z in .env, then: docker compose pull && docker compose up -d
```

Plain Node: `git pull`, then restart `serve`. Updating never touches `DATA_DIR`.

## 7. Installing a downloaded file

R3's **Download** button gives you the same signed delivery as a file named `<slug>-r<n>.tar`. You can hand
that file to someone who has no receiver (`tar -xf` unpacks it on Windows 10+, macOS and Linux) or install it here:

```sh
docker compose cp space-game-r4.tar receiver:/tmp/
docker compose exec receiver r3-whitelabel install /tmp/space-game-r4.tar   # verify → install → switch live
docker compose exec receiver r3-whitelabel verify /tmp/space-game-r4.tar    # only check it
```

`install` also accepts `--as <slug>-r<n>` if the file was renamed. `verify` checks every file and R3's signature,
and exits 1 naming each problem.

## 8. When a plan ends, or you unpair

**Your installed projects keep running; new updates stop.** In detail:

- If your R3 plan or the client's slot ends, R3 stops making new deliveries. Nothing changes on this server: it keeps
  serving exactly what it has, with no time limit.
- If you unpair the server in R3, or its token is revoked, the receiver gets `401` on its next check. It logs
  `UNPAIRED: run r3-whitelabel pair <code>` once an hour, stops checking, and **keeps serving**. Nothing is deleted.
- If R3 cannot be reached (network or outage), the receiver retries after 60 s, 2 min, 4 min and so on, up to once an hour, and keeps serving.
- `r3-whitelabel unpair-local` deletes the credentials on this side. Installed versions stay and keep being served.

To get updates again, pair with a new code ([§3](#3-pairing)).

## 9. Signing keys and pinning

R3 signs every delivery with an Ed25519 key. The receiver installs a delivery only if the signature verifies against
a **pinned** key id. A key id is the sha256 of the public key; R3 publishes its keys at
`https://api.r3js.org/.well-known/r3-export-keys.json`.

Each R3 environment signs with its **own** key: production (`https://api.r3js.org`) and dev / testing
(`https://api.dev.r3js.org`) have different key ids, and a delivery from one never verifies with the other's pin.

Pinning ahead is **optional**. By default the pins are the key ids R3 returns during pairing, which happens over
HTTPS to `R3_API` (trust on first pair); that is how a dev / testing receiver gets its key, and it is fine for most
setups. For a stricter production setup, set the ids yourself before pairing. Pairing then refuses any key id that
is not in your list:

```sh
R3_PIN_KEY_IDS=0fc5abe0998a82d394fa476acc3b25fb60ecc9905f2f5e7c9858e0b8167ee609
```

That is R3's production signing key (active since 2026-11-26). Do not set it when pairing with dev / testing: pairing
would refuse dev's key. Leave `R3_PIN_KEY_IDS` empty there. When R3 rotates its key, the new id is announced
and pairing returns both ids for a while. Add the new id to `R3_PIN_KEY_IDS` and pair again.

## 10. Files on disk and backups

```
DATA_DIR/
  state.json              what this server is paired with (no secrets)
  status.json             last check time, last error (and its code), last install time
  r3-export-keys.json     R3's public keys as last fetched (so verify works offline)
  secrets/delivery-token  0600
  secrets/webhook-secret  0600 (only when PUBLIC_URL was set at pairing)
  versions/<slug>-r<n>/   one folder per delivery (n = delivery count to this server, §6); never changed once installed
  live/<slug>             symlink to the version being served
```

To back up, copy `DATA_DIR` (or the `receiver-data` volume). Without `secrets/`, restoring is enough to keep serving.
To get updates again, pair again.

## 11. Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `R3 refused the pairing: pairing_code_invalid` | The code is wrong, already used, or older than 15 minutes. Make a new one in R3 and run `pair` within 15 minutes. |
| `cannot reach https://api.r3js.org` | No outbound HTTPS from the host or container. Check the firewall, proxy and DNS (`curl -I https://api.r3js.org` from the host). |
| `R3_PIN_KEY_IDS ... does not list` | R3 answered with a key you did not pin: a rotated key or the wrong `R3_API`. Compare with §9. |
| `NOT PAIRED` in the log, health shows `"paired":false` | No pairing yet. Run `r3-whitelabel pair <code>`. |
| `pull` says `NOT PAIRED: …` or `UNPAIRED since …` and exits 1 | There is nothing to check without a pairing. Make a code in R3 (Pair a server) and run `r3-whitelabel pair <code>`. |
| `UNPAIRED: run r3-whitelabel pair <code>` | R3 revoked the token (unpaired in R3, or Pair again was used elsewhere). Projects keep being served. Pair again to get updates. |
| An export doesn't arrive | Without `PUBLIC_URL` (`webhook off` in the log) there is no wake-up call: wait for the next check (`POLL_SECONDS`, 5 minutes by default) or run `r3-whitelabel pull`. Then `r3-whitelabel status` shows `lastError`. Check that the export in R3 went to *this* server. |
| `FAILED <folder>: the bundle does not verify` | The download was damaged or the signature does not match a pinned key. Nothing was installed and the old version stays live. It is retried at the next check; if it keeps failing, report it to R3 support with the log line. |
| `FAILED <folder>: ... already exists and holds another bundle` | That folder was filled by something else (for example a manual `install --as` with the wrong name). Move the folder away and run `pull`. |
| HTTPS fails, Caddy logs `ask` refused | The host is not `DOMAIN` and not in `DOMAINS`. Add it to `.env`, then `docker compose up -d`. |
| HTTPS fails, Caddy logs ACME errors | DNS doesn't point at this host yet, or port 80 or 443 is blocked. Let's Encrypt must reach port 80 or 443. |
| A manual `pull` installed something, but `docker logs` doesn't show it | Expected: a command you run prints its lines to your terminal; the service log shows only what `serve` did itself. `r3-whitelabel status` shows what is live. |
| `switch` says `<slug>-r<n> is not installed` | `n` is the folder number from `status`, not R3's release number (§6). |
| `/` shows nothing (404) | Expected: projects live at `/<slug>/`. For `/`, map the host with `DOMAINS=host=slug`. |
| Test server (Test connection) in R3 fails | With `PUBLIC_URL` set at pairing: `https://<host>/_r3/health` cannot be reached from the internet (DNS, firewall, proxy), or it answers for another pairing. Without `PUBLIC_URL`: R3 has not heard from the receiver recently (`never_polled` before its first check, `not_polling` after that): check that `serve` is running and the log shows no `cannot reach` / `UNPAIRED`, or run `r3-whitelabel pull`. |
| Test server: `webhook_secret` (and `SELFTEST refused` in the log) | The receiver's webhook secret differs from R3's (an old `/data`, or Pair again was used elsewhere). Pair again. |
| Test server: `clock_skew` | The server's clock is off by more than 300 s, so signed calls are refused as replays. Enable NTP (`timedatectl set-ntp true`). |
| Test server: `not_writable` / `disk_low` | `DATA_DIR` is not writable by the receiver (uid 10001 in the image) or nearly full. Fix the volume's owner (`chown -R 10001 <folder>`) or free space; `r3-whitelabel status` shows both. |
| Test server: `outdated` | This receiver is older than R3 needs: update (`docker compose pull && docker compose up -d`, or `git pull` and restart). |
| `EACCES` on `/data` with plain Node | Set `DATA_DIR` to a folder your user can write, e.g. `DATA_DIR=$PWD/data`. |

Logs: `docker compose logs -f receiver`, `docker logs -f r3-receiver` (or the `serve` output). Set `LOG_FORMAT=json` to send them to a log collector.

## 12. For AI agents

You can install and pair this server without asking questions. Follow these steps in order and check each expected output.

1. **Inputs you need**: a pairing code `R3P-XXXX-XXXX-XXXX` (from the user, valid 15 minutes), and either a
   host name whose DNS points at this machine (Docker with Caddy) or a decision to run behind an existing proxy or
   only on localhost. Production is the default; for R3's dev / testing environment set `R3_API=https://api.dev.r3js.org`.
2. **Check prerequisites**: `docker compose version` succeeds, or `node --version` prints v20 or newer.
   With Caddy: ports 80 and 443 are free (`ss -ltn | grep -E ':(80|443) '` prints nothing).
3. **Get the code**: `git clone https://github.com/r3js-official/r3-whitelabel-server.git && cd r3-whitelabel-server`.
4. **Configure**: `cp .env.example .env`, then set `DOMAIN`, `ACME_EMAIL` and `PAIRING_CODE` (and `R3_API` if
   given). Leave the other lines empty.
5. **Start**: `docker compose up -d --build`. Expected: two containers running (`docker compose ps` shows
   `receiver` healthy after about 15 s, and `caddy` up).
6. **Confirm pairing**: `docker compose logs receiver | grep -E 'PAIRED|PAIRING FAILED'`. Expected:
   `PAIRED rcv-…`. On `PAIRING FAILED`, read the reason ([§11](#11-troubleshooting)). If the code expired, ask the
   user for a new one, then run `docker compose exec receiver r3-whitelabel pair <new code>` (expected stdout `PAIRED rcv-…`).
7. **Confirm health**: `docker compose exec receiver wget -qO- http://127.0.0.1:8080/_r3/health`. Expected
   `{"ok":true,...,"paired":true,"target":"rcv-…"}`. From outside: `curl -s https://$DOMAIN/_r3/health` gives the same.
8. **Wait for a project**: ask the user to export a project to this server in R3. Then run
   `docker compose exec receiver r3-whitelabel pull` to fetch it now (expected stdout `ok`), and
   `docker compose exec receiver r3-whitelabel status --json`. Expected: `slugs[0].live` is `<slug>-r<n>`
   (`n` counts deliveries to this server; `slugs[0].releaseNumber` is R3's release number, and they may differ).
9. **Confirm serving**: `curl -sI https://$DOMAIN/<slug>/` (or `wget -S --spider`) returns `HTTP/2 200` with a
   `content-security-policy` header. `https://$DOMAIN/<slug>` without the slash answers `301`, and `/` answers `404`.

**Localhost only, no DNS** (Docker, no inbound ports): replace steps 3–7 with the recipe in §2
(*Docker, localhost only*), checking `docker logs r3-receiver | grep -E 'PAIRED|PAIRING FAILED'` and
`wget -qO- http://127.0.0.1:8080/_r3/health`. Then use `docker exec r3-receiver r3-whitelabel …` wherever the steps
say `docker compose exec receiver r3-whitelabel …`, and `http://127.0.0.1:8080/...` in place of `https://$DOMAIN/...`
(expect `HTTP/1.1 200`, not `HTTP/2`). Without `PUBLIC_URL` there is no wake-up call, so step 8's `pull` is how a
project arrives straight away; its output goes to your terminal, not to `docker logs`.

Without Docker, replace steps 4–7 with:
`export DATA_DIR=$PWD/data; node src/cli.js pair <code>` (expected `PAIRED rcv-…`), then keep
`node src/cli.js serve` running and use `http://127.0.0.1:8080/...` in place of `https://$DOMAIN/...`.

Rules: never delete `DATA_DIR/versions` or `DATA_DIR/live`, because they are what visitors are served. Never put the
delivery token in a command line or a log. A `401` or `UNPAIRED` result does **not** mean the server is broken: it
keeps serving, and only pairing again restores updates.

## Development

```sh
npm test            # node --test, no dependencies; a fake R3 runs inside the tests
```

`src/vendor/r3-delivery/*.js` are copies of R3's `@r3js/lib-r3` delivery files and must stay byte-equal to them
(`VENDOR.json`; the vendor test fails on any local edit). Change them in lib-r3, then copy them again.

## License

MIT, see [LICENSE](LICENSE).

It's built — now go have fun.
