/**
 * Environment → configuration. Every value is checked and a bad one is refused BY ITS NAME; nothing
 * is defaulted beyond the table below (README "Configuration").
 *
 *   R3_API          https://api.r3js.org   R3's api origin (http: only for a dot-less host, e.g. tests)
 *   PAIRING_CODE    -                      redeemed at boot when not paired yet
 *   DATA_DIR        /data                  state, secrets, versions, live
 *   PORT            8080
 *   PUBLIC_URL      -                      https://host of this receiver (webhook + test connection)
 *   POLL_SECONDS    - (pairing says 300)   60..86400
 *   KEEP_VERSIONS   3                      1..100 or "all"
 *   DOMAINS         -                      host=slug,host=slug   (also Caddy's allow-list)
 *   DOMAIN          -                      this receiver's own host (Caddy's allow-list)
 *   R3_PIN_KEY_IDS  -                      comma list of key ids; pairing refuses ids outside it
 *   LOG_FORMAT      text                   text | json
 */
import path from 'node:path';

export const DEFAULT_API = 'https://api.r3js.org';
const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
const HOST = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;
const KEY_ID = /^[0-9a-f]{64}$/;

class ConfigError extends Error {}
const bad = (name, why) => { throw new ConfigError(`${name}: ${why}`); };
const given = (v) => typeof v === 'string' && v.trim() !== '';

/** An origin; plain http only for a host without a dot (a docker alias or localhost). */
function readOrigin(name, value) {
  let url;
  try { url = new URL(value); } catch { bad(name, `${JSON.stringify(value)} is not a URL (e.g. https://api.r3js.org)`); }
  if (url.pathname !== '/' || url.search || url.hash || url.username || url.password) bad(name, 'must be an origin only (scheme://host[:port]), no path');
  if (url.protocol === 'http:' && url.hostname.includes('.')) bad(name, 'must be https (plain http only for a dot-less host such as a docker alias)');
  if (url.protocol !== 'https:' && url.protocol !== 'http:') bad(name, 'must be https');
  return url.origin;
}

function readInt(name, value, min, max) {
  if (!/^[0-9]+$/.test(value.trim())) bad(name, `must be a whole number from ${min} to ${max}`);
  const n = Number(value.trim());
  if (n < min || n > max) bad(name, `must be from ${min} to ${max} (got ${n})`);
  return n;
}

function readHost(name, value) {
  const host = value.trim().toLowerCase();
  if (!HOST.test(host)) bad(name, `${JSON.stringify(value)} is not a host name`);
  return host;
}

export function loadConfig(env) {
  const api = given(env.R3_API) ? readOrigin('R3_API', env.R3_API.trim()) : DEFAULT_API;
  const dataDir = given(env.DATA_DIR) ? env.DATA_DIR.trim() : '/data';
  if (!path.isAbsolute(dataDir)) bad('DATA_DIR', 'must be an absolute folder');
  const port = given(env.PORT) ? readInt('PORT', env.PORT, 1, 65535) : 8080;
  const publicUrl = given(env.PUBLIC_URL) ? readOrigin('PUBLIC_URL', env.PUBLIC_URL.trim()) : null;
  const pollSeconds = given(env.POLL_SECONDS) ? readInt('POLL_SECONDS', env.POLL_SECONDS, 60, 86400) : null;
  let keepVersions = 3;
  if (given(env.KEEP_VERSIONS)) keepVersions = env.KEEP_VERSIONS.trim() === 'all' ? Infinity : readInt('KEEP_VERSIONS', env.KEEP_VERSIONS, 1, 100);
  const domains = new Map();
  if (given(env.DOMAINS)) {
    for (const pair of env.DOMAINS.split(',').map((s) => s.trim()).filter(Boolean)) {
      const m = /^([^=\s]+)=([^=\s]+)$/.exec(pair);
      if (!m) bad('DOMAINS', `${JSON.stringify(pair)} must be host=slug`);
      const host = readHost('DOMAINS', m[1]);
      if (!SLUG.test(m[2])) bad('DOMAINS', `${JSON.stringify(m[2])} is not a slug (lower-case letters, digits, dashes)`);
      if (domains.has(host)) bad('DOMAINS', `${host} is listed twice`);
      domains.set(host, m[2]);
    }
  }
  const domain = given(env.DOMAIN) ? readHost('DOMAIN', env.DOMAIN) : null;
  let pinKeyIds = null;
  if (given(env.R3_PIN_KEY_IDS)) {
    pinKeyIds = env.R3_PIN_KEY_IDS.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (!pinKeyIds.length || !pinKeyIds.every((k) => KEY_ID.test(k))) bad('R3_PIN_KEY_IDS', 'must be a comma list of key ids (64 hex characters each)');
  }
  const logFormat = given(env.LOG_FORMAT) ? env.LOG_FORMAT.trim() : 'text';
  if (logFormat !== 'text' && logFormat !== 'json') bad('LOG_FORMAT', 'must be text or json');
  const pairingCode = given(env.PAIRING_CODE) ? env.PAIRING_CODE.trim() : null;
  return {api, dataDir, port, publicUrl, pollSeconds, keepVersions, domains, domain, pinKeyIds, logFormat, pairingCode};
}

export {ConfigError};
