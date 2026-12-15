/**
 * Pairing: redeem a one-time code made in R3 (Pair a server).
 *
 *   POST <R3_API>/deliveries/_pair  {code, receiver: {version, url?, capabilities}}
 *   200 {target, token, pinnedKeyIds, webhookSecret|null, pollSeconds, protocol: 'r3-receiver/1'}
 *   400 / 404 pairing_code_invalid (unknown, used or expired) · 429 rate_limited
 *
 * The answer's key ids become this receiver's pins (trust on first use over HTTPS). With
 * R3_PIN_KEY_IDS set, every answered id must be in that list, or nothing is written.
 */
import {existsSync, rmSync} from 'node:fs';
import path from 'node:path';

import {CAPABILITIES, PROTOCOL} from './version.js';
import {CURSOR_FILE} from './vendor/r3-delivery/pull.js';

const CODE = /^R3P-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/;
const TARGET = /^[a-z][a-z0-9-]{1,63}$/;
const TOKEN = /^r3dlv_[A-Za-z0-9_-]{43}$/;
const KEY_ID = /^[0-9a-f]{64}$/;

export class PairingRefused extends Error {}
const refuse = (msg) => { throw new PairingRefused(msg); };

/** The code as people type it (any case, spaces) → R3P-XXXX-XXXX-XXXX, or a refusal. */
export function normaliseCode(raw) {
  const code = String(raw || '').trim().toUpperCase().replace(/\s+/g, '');
  if (!CODE.test(code)) refuse(`the pairing code must look like R3P-XXXX-XXXX-XXXX (got ${JSON.stringify(String(raw || ''))})`);
  return code;
}

/** The answer's target: its name (W1 may answer the target row; its `name` is what the feed needs). */
function readTarget(target) {
  const name = typeof target === 'string' ? target : (target && typeof target.name === 'string' ? target.name : null);
  if (!name || !TARGET.test(name)) refuse(`R3's answer names no valid target (${JSON.stringify(target)})`);
  return name;
}

/**
 * @returns {Promise<{target: string, pinnedKeyIds: string[], webhook: boolean}>}
 */
export async function pairReceiver({config, store, code: rawCode, version, log = () => {}, fetch: fetchFn = globalThis.fetch, now = () => new Date()}) {
  const code = normaliseCode(rawCode);
  const receiver = {version, ...(config.publicUrl ? {url: config.publicUrl} : {}), capabilities: [...CAPABILITIES]};
  let res;
  try {
    res = await fetchFn(`${config.api}/deliveries/_pair`, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({code, receiver}), redirect: 'error'});
  } catch (error) {
    refuse(`cannot reach ${config.api} (${error.cause ? error.cause.code || error.cause.message : error.message}): check R3_API and this host's outbound HTTPS`);
  }
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* the status says it */ }
  if (res.status !== 200) {
    const why = body && body.code ? body.code : `HTTP ${res.status}`;
    const hint = why === 'pairing_code_invalid' ? ': the code is unknown, already used or older than 15 minutes; make a new one in R3'
      : why === 'rate_limited' ? ': too many attempts from this address; wait a minute'
        : why === 'not_found' ? `: ${config.api} offers no pairing (POST /deliveries/_pair); check R3_API` : '';
    refuse(`R3 refused the pairing: ${why}${hint}`);
  }
  if (!body || typeof body !== 'object') refuse('R3 answered the pairing with something that is not JSON');
  if (body.protocol !== PROTOCOL) refuse(`R3 answered in protocol ${JSON.stringify(body.protocol)}; this receiver speaks ${PROTOCOL}: upgrade the receiver`);
  const target = readTarget(body.target);
  if (typeof body.token !== 'string' || !TOKEN.test(body.token)) refuse('R3\'s answer carries no valid delivery token');
  const pinnedKeyIds = body.pinnedKeyIds;
  if (!Array.isArray(pinnedKeyIds) || !pinnedKeyIds.length || !pinnedKeyIds.every((k) => typeof k === 'string' && KEY_ID.test(k))) refuse('R3\'s answer carries no valid pinnedKeyIds');
  if (config.pinKeyIds) {
    const outside = pinnedKeyIds.filter((k) => !config.pinKeyIds.includes(k));
    if (outside.length) refuse(`R3 answered key id(s) ${outside.join(', ')}, which R3_PIN_KEY_IDS does not list: nothing was paired (check R3_API and the README's key ids)`);
  }
  if (body.webhookSecret !== null && body.webhookSecret !== undefined && (typeof body.webhookSecret !== 'string' || !body.webhookSecret.startsWith('r3whsec_'))) refuse('R3\'s answer carries a malformed webhookSecret');
  if (!Number.isInteger(body.pollSeconds) || body.pollSeconds < 60 || body.pollSeconds > 86400) refuse('R3\'s answer carries no valid pollSeconds');

  store.writeSecret('delivery-token', body.token);
  const webhook = typeof body.webhookSecret === 'string';
  if (webhook) store.writeSecret('webhook-secret', body.webhookSecret);
  else store.deleteSecret('webhook-secret');
  store.writeState({api: config.api, target, pinnedKeyIds, pairedAt: now().toISOString(), pollSeconds: body.pollSeconds, webhook, unpairedAt: null});
  // The feed restarts from the beginning: folders already installed are skipped by bundle hash.
  const cursor = path.join(store.versionsDir, CURSOR_FILE);
  if (existsSync(cursor)) rmSync(cursor);
  log(`PAIRED ${target} (key ids ${pinnedKeyIds.map((k) => `${k.slice(0, 12)}…`).join(', ')}; webhook ${webhook ? 'on' : 'off'})`);
  return {target, pinnedKeyIds, webhook};
}
