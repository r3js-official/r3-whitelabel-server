/**
 * The update loop: pull the feed every POLL_SECONDS (or at once when a signed webhook arrives),
 * install with the vendored pullDeliveries, switch live, prune.
 *
 * What never happens here: deleting a served folder because of an error, or stopping the HTTP server.
 *  - 401 / 404 from the feed = R3 unpaired this receiver (token revoked, target gone): state gets
 *    `unpairedAt`, polling stops, `UNPAIRED: run r3-whitelabel pair <code>` is logged once an hour,
 *    everything installed keeps being served. Pairing again resumes.
 *  - Network errors and 5xx: back off 60 s → 120 s → … → 1 h, then back to the interval on success.
 *  - A delivery that fails to verify or install: logged by name, retried next poll (the cursor only
 *    moves past fully installed pages), the live copy untouched.
 */
import {openSync, closeSync, writeSync, readFileSync, rmSync, mkdirSync} from 'node:fs';
import path from 'node:path';

import {pullDeliveries} from './vendor/r3-delivery/pull.js';
import {applyInstalled, listVersions} from './install.js';

const BACKOFF_START = 60;
const BACKOFF_MAX = 3600;
const UNPAIRED_LOG_EVERY_MS = 3600 * 1000;
const UNPAIRED_RECHECK_SECONDS = 5;

/**
 * One pull at a time per DATA_DIR (the `serve` loop and a manual `r3-whitelabel pull` share it):
 * DATA_DIR/.pull.lock holds the holder's pid; a lock whose process is gone is taken over.
 * @returns {?Function} release, or null when another live process holds the lock
 */
function takePullLock(dataDir) {
  mkdirSync(dataDir, {recursive: true});
  const file = path.join(dataDir, '.pull.lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(file, 'wx');
      writeSync(fd, `${process.pid}\n`);
      closeSync(fd);
      return () => rmSync(file, {force: true});
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const pid = Number(readFileSync(file, 'utf8').trim());
      let alive = false;
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
        try { process.kill(pid, 0); alive = true; } catch (e) { alive = e.code === 'EPERM'; }
      }
      if (alive) return null;
      rmSync(file, {force: true});
    }
  }
  return null;
}

export function createPoller({config, store, log, fetch: fetchFn = globalThis.fetch, now = () => new Date()}) {
  let errors = 0;
  let lastUnpairedLog = 0;
  let running = null;
  let pending = false;
  let timer = null;
  let started = false;
  let last = null;

  const intervalFor = (state) => config.pollSeconds ?? state.pollSeconds;
  const allFolders = () => new Set([...listVersions(store.dataDir).values()].flat().map((v) => v.folder));

  function noteUnpaired(state, reason) {
    const at = now();
    if (!state.unpairedAt) {
      store.writeState({...state, unpairedAt: at.toISOString()});
      lastUnpairedLog = 0;
    }
    if (at.getTime() - lastUnpairedLog >= UNPAIRED_LOG_EVERY_MS) {
      lastUnpairedLog = at.getTime();
      log.error(`UNPAIRED: run r3-whitelabel pair <code> (R3 answered ${reason || 'that this receiver is unpaired'}). Installed projects keep being served; no new updates arrive until you pair again.`);
    }
    return {outcome: 'unpaired'};
  }

  async function pullOnce() {
    const release = takePullLock(store.dataDir);
    if (!release) {
      log.info('another pull is running on this DATA_DIR; skipped');
      return {outcome: 'busy', nextDelaySeconds: BACKOFF_START};
    }
    try {
      return await pullLocked();
    } finally {
      release();
    }
  }

  async function pullLocked() {
    const state = store.readState();
    const token = store.readSecret('delivery-token');
    if (!state || !state.target || !token) return {outcome: 'not_paired'};
    if (state.unpairedAt) return noteUnpaired(state, null);

    const api = state.api;
    const feedPrefix = `${api}/deliveries/${state.target}?`;
    let feedAnswer = null;
    const watched = async (url, init) => {
      const res = await fetchFn(url, init);
      if (String(url).startsWith(feedPrefix)) {
        feedAnswer = {status: res.status, code: null};
        if (res.status !== 200) {
          try { feedAnswer.code = JSON.parse(await res.clone().text()).code || null; } catch { /* the status says it */ }
        }
      }
      return res;
    };

    const before = allFolders();
    let out;
    try {
      const keyRes = await fetchFn(`${api}/.well-known/r3-export-keys.json`, {redirect: 'error'});
      if (keyRes.status !== 200) throw new Error(`the key list answered ${keyRes.status}`);
      const keyList = await keyRes.json();
      out = await pullDeliveries({api, target: state.target, token, root: store.versionsDir, pinnedKeyIds: state.pinnedKeyIds, keyList,
        fetch: watched, log: (line) => log.info(line)});
      store.writeKeyList(keyList);
    } catch (error) {
      const at = now().toISOString();
      if (feedAnswer && (feedAnswer.status === 401 || (feedAnswer.status === 404 && feedAnswer.code === 'target_not_found'))) {
        store.writeStatus({lastPollAt: at, lastError: `unpaired: the feed answered ${feedAnswer.status}${feedAnswer.code ? ` ${feedAnswer.code}` : ''}`});
        errors = 0;
        return noteUnpaired(state, `${feedAnswer.status}${feedAnswer.code ? ` ${feedAnswer.code}` : ''}`);
      }
      errors += 1;
      const nextDelaySeconds = Math.min(BACKOFF_START * 2 ** (errors - 1), BACKOFF_MAX);
      const why = error.cause ? `${error.message} (${error.cause.code || error.cause.message})` : error.message;
      store.writeStatus({lastPollAt: at, lastError: why});
      log.warn(`PULL FAILED: ${why}; next try in ${nextDelaySeconds} s`);
      return {outcome: 'error', error: why, nextDelaySeconds};
    }
    errors = 0;
    // Folders that appeared during this run are new, even when reporting them to R3 failed.
    const fresh = [...allFolders()].filter((f) => !before.has(f));
    const switched = applyInstalled({dataDir: store.dataDir, folders: fresh, keepVersions: config.keepVersions, log: (l) => log.info(l)});
    const lastError = out.failed.length ? out.failed.map((f) => `${f.folder}: ${f.error}`).join('; ') : null;
    store.writeStatus({lastPollAt: now().toISOString(), lastError});
    return {outcome: out.failed.length ? 'failed' : 'ok', installed: out.installed, failed: out.failed, switched, nextDelaySeconds: intervalFor(state)};
  }

  async function runUntilQuiet() {
    do {
      pending = false;
      try {
        last = await pullOnce();
      } catch (error) {
        errors += 1;
        const nextDelaySeconds = Math.min(BACKOFF_START * 2 ** (errors - 1), BACKOFF_MAX);
        log.error(`UPDATE ERROR: ${error.stack || error.message}; still serving; next try in ${nextDelaySeconds} s`);
        last = {outcome: 'error', error: error.message, nextDelaySeconds};
      }
    } while (pending);
  }

  function schedule() {
    if (!started) return;
    clearTimeout(timer);
    const waiting = last && (last.outcome === 'not_paired' || last.outcome === 'unpaired');
    const seconds = waiting ? UNPAIRED_RECHECK_SECONDS : last.nextDelaySeconds;
    timer = setTimeout(trigger, seconds * 1000);
  }

  /** Pull now (a webhook, boot); a pull already running is followed by exactly one more. */
  function trigger() {
    if (running) { pending = true; return running; }
    running = runUntilQuiet().finally(() => { running = null; schedule(); });
    return running;
  }

  return {
    pullOnce,
    trigger,
    idle: () => running || Promise.resolve(),
    start() { started = true; return trigger(); },
    stop() { started = false; clearTimeout(timer); },
  };
}
