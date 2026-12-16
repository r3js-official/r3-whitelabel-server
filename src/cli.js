#!/usr/bin/env node
/**
 * r3-whitelabel — the receiver's command line. Configuration comes from the environment only
 * (see README "Configuration"). Exit codes: 0 done, 1 failed (printed by name), 2 bad command line.
 */
import {existsSync, readFileSync, statSync} from 'node:fs';
import path from 'node:path';

import {loadConfig} from './config.js';
import {createLog} from './log.js';
import {createStore} from './state.js';
import {pairReceiver} from './pair.js';
import {createPoller} from './poller.js';
import {createReceiverServer} from './http/server.js';
import {applyInstalled, installTar, listVersions, liveFolder, parseFolder, readFolderFiles, switchLive, verifyTar} from './install.js';
import {trustedKeysFromList, verifyBundleIntegrity, bundleHashOf, MANIFEST_FILE, SIGNATURE_FILE} from './vendor/r3-delivery/bundleIntegrity.js';
import {VERSION} from './version.js';
import {receiverStatus} from './receiverStatus.js';

const USAGE = `usage: r3-whitelabel <command>

  serve                 run the web server and the update loop (the default)
  pair <code>           pair with R3 using a one-time code (R3P-XXXX-XXXX-XXXX); or set PAIRING_CODE
  status [--json]       what is paired and what is live
  pull                  check R3 for new deliveries once
  install <file.tar> [--as <slug>-r<n>]
                        install a downloaded delivery (named <slug>-r<n>.tar) and switch it live
  verify <file.tar|folder>
                        check a delivery's files and R3's signature without installing
  switch <slug>-r<n>    serve that installed version folder (rollback); also: switch <slug> <n>
                        n is the folder's -r<n> on this receiver (see status), not R3's release number
  unpair-local          forget the credentials (installed versions stay and keep being served)
  version               print the receiver's version`;

class UsageError extends Error {}

function out(line) { process.stdout.write(`${line}\n`); }

/** The pinned keys for verify / install: from pairing (or R3_PIN_KEY_IDS), PEMs from the cached list (fetched once if needed). */
async function trustedKeys(config, store) {
  const state = store.readState();
  const pins = (state && state.pinnedKeyIds) || config.pinKeyIds;
  if (!pins) throw new Error('no pinned R3 key ids: pair first (r3-whitelabel pair <code>) or set R3_PIN_KEY_IDS');
  let list = store.readKeyList();
  if (!list || !Array.isArray(list.keys) || !pins.some((k) => list.keys.some((e) => e && e.keyId === k))) {
    const api = (state && state.api) || config.api;
    const res = await fetch(`${api}/.well-known/r3-export-keys.json`, {redirect: 'error'});
    if (res.status !== 200) throw new Error(`R3's key list (${api}/.well-known/r3-export-keys.json) answered ${res.status}`);
    list = await res.json();
    store.writeKeyList(list);
  }
  return trustedKeysFromList(list, pins);
}

function signatureKeyId(dir) {
  const file = path.join(dir, SIGNATURE_FILE);
  if (!existsSync(file)) return null;
  const sig = JSON.parse(readFileSync(file, 'utf8'));
  if (sig.format === 'r3-release-export-signature/1') return sig.publicKeySha256 || null;
  const r3 = Array.isArray(sig.signatures) ? sig.signatures.find((s) => s && s.by === 'r3') : null;
  return r3 ? r3.keyId : null;
}

function statusOf(store) {
  const state = store.readState();
  const status = store.readStatus();
  const slugs = [];
  for (const [slug, versions] of [...listVersions(store.dataDir)].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const live = liveFolder(store.dataDir, slug);
    let releaseNumber = null; let bundleHash = null; let keyId = null;
    if (live) {
      const dir = path.join(store.versionsDir, live);
      const manifest = JSON.parse(readFileSync(path.join(dir, MANIFEST_FILE), 'utf8'));
      releaseNumber = manifest.bundle.release ? manifest.bundle.release.number : null;
      bundleHash = bundleHashOf(manifest);
      keyId = signatureKeyId(dir);
    }
    slugs.push({slug, live, releaseNumber, bundleHash, keyId, versions: versions.map((v) => v.folder)});
  }
  return {paired: store.isPaired(), target: state ? state.target : null, unpairedAt: state ? state.unpairedAt : null,
    lastPollAt: status.lastPollAt, lastError: status.lastError, slugs, receiver: receiverStatus({store, version: VERSION})};
}

async function serve(config, store, log) {
  log.info(`r3-whitelabel-server ${VERSION} starting (R3_API ${config.api}, DATA_DIR ${config.dataDir})`);
  const state = store.readState();
  if (config.pairingCode) {
    if (state && state.target && !state.unpairedAt) {
      log.info(`PAIRING_CODE ignored: already paired with ${state.target} (remove it from the environment)`);
    } else {
      try {
        await pairReceiver({config, store, code: config.pairingCode, version: VERSION, log: (l) => log.info(l)});
      } catch (error) {
        log.error(`PAIRING FAILED: ${error.message}. Still serving what is installed; make a new code and run r3-whitelabel pair <code>.`);
      }
    }
  } else if (!state) {
    log.warn('NOT PAIRED: make a code in R3 (Pair a server) and run r3-whitelabel pair <code>');
  }
  applyInstalled({dataDir: store.dataDir, folders: [], keepVersions: config.keepVersions, log: (l) => log.info(l)});
  const poller = createPoller({config, store, log});
  const server = createReceiverServer({config, store, poller, version: VERSION, log});
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(config.port, '0.0.0.0', resolve); });
  log.info(`listening on :${config.port}`);
  poller.start();
  const stop = (signal) => {
    log.info(`${signal}: stopping`);
    poller.stop();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}

async function main(argv) {
  const [command = 'serve', ...args] = argv;
  if (command === 'help' || command === '--help' || command === '-h') { out(USAGE); return 0; }
  if (command === 'version' || command === '--version') { out(VERSION); return 0; }
  const config = loadConfig(process.env);
  const log = createLog(config.logFormat);
  const store = createStore(config.dataDir);

  switch (command) {
    case 'serve':
      await serve(config, store, log);
      return null; // keeps running
    case 'pair': {
      const code = args[0] || config.pairingCode;
      if (!code) throw new UsageError('pair needs a code: r3-whitelabel pair R3P-XXXX-XXXX-XXXX (or set PAIRING_CODE)');
      // pairReceiver's one log line is `PAIRED <target> (key ids …; webhook on|off)`: printed once, on stdout.
      await pairReceiver({config, store, code, version: VERSION, log: out});
      try { await trustedKeys(config, store); } catch (error) { process.stderr.write(`note: R3's key list could not be cached yet (${error.message}); the first pull fetches it\n`); }
      return 0;
    }
    case 'status': {
      const s = statusOf(store);
      if (args.includes('--json')) { out(JSON.stringify(s, null, 2)); return 0; }
      out(s.paired ? `paired with ${s.target}` : s.unpairedAt ? `UNPAIRED since ${s.unpairedAt} (was ${s.target}): serving what is installed, no updates` : 'not paired');
      out(`last poll: ${s.lastPollAt || 'never'}${s.lastError ? `   last error: ${s.lastError}` : ''}`);
      if (!s.slugs.length) out('nothing installed yet');
      const mb = s.receiver.freeBytes === null ? '?' : (s.receiver.freeBytes / 1e6).toFixed(0);
      out(`data dir: ${s.receiver.writable ? 'writable' : 'NOT WRITABLE'}, ${mb} MB free; clock ${s.receiver.now}`);
      for (const x of s.slugs) out(`/${x.slug}/  live ${x.live || '(none)'}  release ${x.releaseNumber ?? '-'}  bundle ${x.bundleHash ? `${x.bundleHash.slice(0, 12)}…` : '-'}  versions ${x.versions.join(', ')}`);
      return 0;
    }
    case 'pull': {
      const state = store.readState();
      if (!store.readSecret('delivery-token') || !state || !state.target) {
        const was = state && state.unpairedAt ? `UNPAIRED since ${state.unpairedAt} (was ${state.target}): ` : 'NOT PAIRED: ';
        throw new Error(`${was}make a code in R3 (Pair a server) and run r3-whitelabel pair <code>`);
      }
      const result = await createPoller({config, store, log}).pullOnce();
      out(`${result.outcome}${result.error ? `: ${result.error}` : ''}`);
      return result.outcome === 'ok' ? 0 : 1;
    }
    case 'verify': {
      const target = args[0];
      if (!target) throw new UsageError('verify needs a .tar file or a folder');
      const keys = await trustedKeys(config, store);
      const check = statSync(target).isDirectory()
        ? verifyBundleIntegrity({files: readFolderFiles(target), trustedKeys: keys})
        : verifyTar({tar: readFileSync(target), trustedKeys: keys});
      if (check.problems.length) {
        out(`NOT VERIFIED ${target}`);
        for (const p of check.problems) out(`  ${p}`);
        return 1;
      }
      out(`VERIFIED ${target}  bundle ${check.bundleHash}  key ${check.keyId}  ${check.files} files`);
      return 0;
    }
    case 'install': {
      const file = args[0];
      if (!file) throw new UsageError('install needs a .tar file');
      const asAt = args.indexOf('--as');
      const folder = asAt >= 0 ? args[asAt + 1] : path.basename(file).replace(/\.tar$/, '');
      if (!parseFolder(folder)) throw new UsageError(`cannot tell the version folder from ${JSON.stringify(path.basename(file))}: keep the downloaded name (<slug>-r<n>.tar) or pass --as <slug>-r<n>`);
      const result = installTar({dataDir: store.dataDir, tar: readFileSync(file), folder, trustedKeys: await trustedKeys(config, store), keepVersions: config.keepVersions, log: out});
      if (!result.installed) out(`ALREADY THERE  ${folder}`);
      else store.writeStatus({...store.readStatus(), lastInstallAt: new Date().toISOString()});
      return 0;
    }
    case 'switch': {
      // <slug>-r<n> | <slug> <slug>-r<n> | <slug> <n>: n is the folder number on THIS receiver (status lists them), not R3's release number.
      const [a, b] = args;
      let folder;
      if (a && b === undefined && parseFolder(a)) folder = a;
      else if (a && b && parseFolder(b)) folder = b;
      else if (a && /^[1-9][0-9]*$/.test(b || '')) folder = `${a}-r${b}`;
      else throw new UsageError('switch needs a version folder as status lists it: switch space-game-r3 (or switch space-game 3)');
      const slug = parseFolder(folder) ? parseFolder(folder).slug : a;
      if (b !== undefined && slug !== a) throw new UsageError(`${folder} is not a version of ${a}`);
      const installed = (listVersions(store.dataDir).get(slug) || []).map((v) => v.folder);
      if (!installed.includes(folder)) {
        throw new Error(`${folder} is not installed; installed: ${installed.join(', ') || 'none'} (the number is the folder's -r<n>, not the release number)`);
      }
      switchLive({dataDir: store.dataDir, slug, folder});
      const manifest = JSON.parse(readFileSync(path.join(store.versionsDir, folder, MANIFEST_FILE), 'utf8'));
      const release = manifest.bundle.release ? manifest.bundle.release.number : null;
      out(`LIVE /${slug}/ → ${folder}${release !== null ? ` (release ${release})` : ''}`);
      return 0;
    }
    case 'unpair-local': {
      const state = store.readState();
      store.deleteSecrets();
      if (state) store.writeState({...state, unpairedAt: state.unpairedAt || new Date().toISOString()});
      out('credentials deleted; installed versions stay and keep being served. Pair again with r3-whitelabel pair <code>.');
      return 0;
    }
    default:
      throw new UsageError(`unknown command ${JSON.stringify(command)}`);
  }
}

main(process.argv.slice(2)).then((code) => {
  if (code !== null) process.exitCode = code;
}).catch((error) => {
  if (error instanceof UsageError) {
    process.stderr.write(`${error.message}\n\n${USAGE}\n`);
    process.exitCode = 2;
  } else {
    process.stderr.write(`r3-whitelabel: ${error.message}\n`);
    process.exitCode = 1;
  }
});
