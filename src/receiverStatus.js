/**
 * The receiver's own facts for R3's **Test server** (WHITELABEL_SERVER.md §10): the same object is
 * answered by the signed `GET /_r3/selftest` and sent on every feed poll as the `R3-Receiver-Status`
 * header (compact JSON), so a receiver without PUBLIC_URL reports too.
 *
 *   {version, protocol, pinnedKeyIds, now, writable, freeBytes, lastPollAt, lastErrorCode, lastInstallAt}
 *
 * Codes and times only: never a path, a slug, or an error message (those stay in status.json and the
 * log for the person on the box). `lastErrorCode` is one of POLL_ERROR_CODES or null (the last poll was fine).
 */
import {statfsSync, writeFileSync, rmSync} from 'node:fs';
import path from 'node:path';

import {PROTOCOL} from './version.js';

export const STATUS_HEADER = 'R3-Receiver-Status';

/**
 *   unpaired         the feed answered 401 / 404 target_not_found (R3 unpaired this receiver)
 *   unreachable      R3 could not be reached (DNS, TCP, TLS)
 *   keys_http_<n>    R3's key list answered HTTP n
 *   feed_http_<n>    the feed answered HTTP n
 *   delivery_failed  a delivery did not verify or install (retried next poll)
 *   internal         anything else (the log names it)
 */
export const POLL_ERROR_CODE = /^(unpaired|unreachable|keys_http_[1-5][0-9]{2}|feed_http_[1-5][0-9]{2}|delivery_failed|internal)$/;

/** Can the receiver write into DATA_DIR right now (a temp file written and removed)? */
function writableDir(dir) {
  const probe = path.join(dir, `.r3-write-check.${process.pid}`);
  try {
    writeFileSync(probe, 'ok');
    rmSync(probe, {force: true});
    return true;
  } catch {
    return false;
  }
}

/** Bytes free for this (non-root) process on DATA_DIR's file system; null when the folder is missing. */
function freeBytesOf(dir) {
  try {
    const s = statfsSync(dir);
    return Number(BigInt(s.bavail) * BigInt(s.bsize));
  } catch {
    return null;
  }
}

export function receiverStatus({store, version, now = () => new Date()}) {
  const state = store.readState();
  const status = store.readStatus();
  const code = status.lastErrorCode ?? null;
  const lastErrorCode = code === null ? null : (POLL_ERROR_CODE.test(code) ? code : 'internal');
  return {
    version,
    protocol: PROTOCOL,
    pinnedKeyIds: state && Array.isArray(state.pinnedKeyIds) ? [...state.pinnedKeyIds] : [],
    now: now().toISOString(),
    writable: writableDir(store.dataDir),
    freeBytes: freeBytesOf(store.dataDir),
    lastPollAt: status.lastPollAt ?? null,
    lastErrorCode,
    lastInstallAt: status.lastInstallAt ?? null,
  };
}
