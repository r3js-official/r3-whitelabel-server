/**
 * What the receiver keeps on disk, all under DATA_DIR:
 *
 *   state.json              {format: 'r3-whitelabel-state/1', api, target, pinnedKeyIds, pairedAt,
 *                            pollSeconds, webhook, unpairedAt}       (no secret in it)
 *   status.json             {lastPollAt, lastError, lastErrorCode, lastInstallAt}  (poller; install)
 *   r3-export-keys.json     R3's public key list as last fetched (so verify / install work offline)
 *   secrets/delivery-token  0600
 *   secrets/webhook-secret  0600 (only when R3 will call the webhook)
 *   versions/<slug>-r<n>/   one folder per delivery, never overwritten (+ .r3-delivery-cursor.json)
 *   live/<slug>             symlink → ../versions/<slug>-r<n>
 *
 * Every JSON file is written to a temp file and renamed: a crash never leaves half a file.
 */
import {existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, chmodSync} from 'node:fs';
import path from 'node:path';

export const STATE_FORMAT = 'r3-whitelabel-state/1';
const SECRET_NAMES = ['delivery-token', 'webhook-secret'];

function writeAtomic(file, text, mode = 0o644) {
  mkdirSync(path.dirname(file), {recursive: true});
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, {mode});
  chmodSync(tmp, mode);
  renameSync(tmp, file);
}

function readJson(file) {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`${file} cannot be read (${error.message}): fix or delete it`);
  }
}

export function createStore(dataDir) {
  const file = (name) => path.join(dataDir, name);
  const secretFile = (name) => {
    if (!SECRET_NAMES.includes(name)) throw new Error(`[state] unknown secret ${name}`);
    return path.join(dataDir, 'secrets', name);
  };
  return {
    dataDir,
    versionsDir: path.join(dataDir, 'versions'),
    liveDir: path.join(dataDir, 'live'),

    readState() {
      const s = readJson(file('state.json'));
      if (s !== null && s.format !== STATE_FORMAT) throw new Error(`${file('state.json')} is not ${STATE_FORMAT}`);
      return s;
    },
    writeState(state) { writeAtomic(file('state.json'), `${JSON.stringify({format: STATE_FORMAT, ...state}, null, 2)}\n`); },

    readStatus() { return readJson(file('status.json')) || {lastPollAt: null, lastError: null, lastErrorCode: null, lastInstallAt: null}; },
    writeStatus(status) { writeAtomic(file('status.json'), `${JSON.stringify(status, null, 2)}\n`); },

    readKeyList() { return readJson(file('r3-export-keys.json')); },
    writeKeyList(list) { writeAtomic(file('r3-export-keys.json'), `${JSON.stringify(list, null, 2)}\n`); },

    readSecret(name) {
      const f = secretFile(name);
      return existsSync(f) ? readFileSync(f, 'utf8').trim() : null;
    },
    writeSecret(name, value) {
      mkdirSync(path.join(dataDir, 'secrets'), {recursive: true, mode: 0o700});
      writeAtomic(secretFile(name), `${value}\n`, 0o600);
    },
    deleteSecret(name) { rmSync(secretFile(name), {force: true}); },
    deleteSecrets() { for (const name of SECRET_NAMES) rmSync(secretFile(name), {force: true}); },

    /** Paired = R3 gave us a target and a token, and has not unpaired us since. */
    isPaired() {
      const s = this.readState();
      return Boolean(s && s.target && !s.unpairedAt && this.readSecret('delivery-token'));
    },
  };
}
