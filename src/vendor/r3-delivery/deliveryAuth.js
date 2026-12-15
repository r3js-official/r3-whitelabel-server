/**
 * @file The pull feed's credentials (CLIENT_DELIVERY.md §5.1 / §5.2, DL-3).
 *
 * 1. **Target delivery token** `r3dlv_<43 base64url>` (256 random bits). Made by `r3 delivery:token`,
 *    printed ONCE, stored only as its sha256 (`delivery_tokens.tokenHash`). Sent as
 *    `Authorization: Bearer r3dlv_…`. Read-only, one target, revocable.
 * 2. **Signed bundle link** `/deliveries/<id>/bundle.tar?exp=<unix s>&sig=<hex>`: HMAC-SHA256 of
 *    `"<id>\n<exp>"` under a key derived from JWT_SECRET with the purpose `r3 delivery link v1`
 *    (util/mailTokens.js's rule: one key per purpose, the api and the consumer of one environment
 *    agree). Valid 15 minutes; the link alone gets the bytes, so it never goes into a mail.
 * 3. **Webhook signature** `R3-Signature: t=<unix s>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>` (key =
 *    the secret string's UTF-8 bytes; during the 24 h after a rotation `v1=<new>,v1=<old>`). The
 *    per-target secret is DERIVED, never stored: `r3whsec_` + base64url(HMAC(K, "<target>\n<secretId>"))
 *    with K = HMAC(JWT_SECRET, `r3 delivery webhook v1`). Mongo holds only the random `secretId`
 *    (rotation = a new id), so a copy of the database holds no usable secret: the property
 *    EXTERNAL_CONNECTIONS.md §5's envelope encryption gives connection secrets, without a key file in
 *    the consumer (only the connector holds that KEK, by design). Rotating JWT_SECRET changes every
 *    webhook secret (the client sets the new one, `r3 delivery:webhook --rotate-secret` prints it).
 *
 * `verifyWebhookSignature` is the client's side (also exported from delivery/pull.js).
 * Node crypto only. Tests: test/server/delivery/deliveryAuth.test.js.
 */
import crypto from 'node:crypto';

export const DELIVERY_TOKEN_PREFIX = 'r3dlv_';
export const WEBHOOK_SECRET_PREFIX = 'r3whsec_';
export const BUNDLE_LINK_SECONDS = 15 * 60;
export const WEBHOOK_TOLERANCE_SECONDS = 300;
export const WEBHOOK_SIGNATURE_HEADER = 'R3-Signature';
const LINK_PURPOSE = 'r3 delivery link v1';
const WEBHOOK_PURPOSE = 'r3 delivery webhook v1';
const TOKEN_RE = /^r3dlv_[A-Za-z0-9_-]{43}$/;
const TAG = '[deliveryAuth]';

const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const sha256Hex = (text) => crypto.createHash('sha256').update(text).digest('hex');

function purposeKey(env, purpose) {
  const secret = env && env.JWT_SECRET;
  if (typeof secret !== 'string' || secret === '') throw new Error(`${TAG} JWT_SECRET is unset: delivery links and webhook secrets cannot be made or checked`);
  return crypto.createHmac('sha256', secret).update(purpose).digest();
}

function equalHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || !/^[0-9a-f]+$/.test(a)) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

/** @returns {{token: string, tokenHash: string}} the token is shown once, only the hash is kept */
export function newDeliveryToken() {
  const token = `${DELIVERY_TOKEN_PREFIX}${b64url(crypto.randomBytes(32))}`;
  return {token, tokenHash: sha256Hex(token)};
}

export function hashDeliveryToken(token) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) throw new Error(`${TAG} not a delivery token`);
  return sha256Hex(token);
}

/** The token of `Authorization: Bearer r3dlv_…`, or null for anything else. */
export function readBearerToken(header) {
  if (typeof header !== 'string') return null;
  const m = /^Bearer (r3dlv_[A-Za-z0-9_-]{43})$/.exec(header.trim());
  return m ? m[1] : null;
}

const linkMac = (deliveryId, exp, env) => crypto.createHmac('sha256', purposeKey(env, LINK_PURPOSE)).update(`${deliveryId}\n${exp}`).digest('hex');

/** @returns {{exp: number, sig: string}} */
export function signBundleLink({deliveryId, nowSeconds, env}) {
  if (typeof deliveryId !== 'string' || deliveryId === '') throw new Error(`${TAG} a link needs the delivery id`);
  if (!Number.isInteger(nowSeconds)) throw new Error(`${TAG} nowSeconds must be an integer`);
  const exp = nowSeconds + BUNDLE_LINK_SECONDS;
  return {exp, sig: linkMac(deliveryId, exp, env)};
}

/** 'ok' | 'expired' | 'bad' (forged, cut, another delivery, a stretched expiry). */
export function checkBundleLink({deliveryId, exp, sig, nowSeconds, env}) {
  if (typeof exp !== 'string' || !/^[1-9][0-9]{0,11}$/.test(exp) || typeof sig !== 'string' || !/^[0-9a-f]{64}$/.test(sig)) return 'bad';
  if (!equalHex(linkMac(deliveryId, Number(exp), env), sig)) return 'bad';
  return Number(exp) < nowSeconds ? 'expired' : 'ok';
}

export function webhookSecret({target, secretId, env}) {
  if (typeof target !== 'string' || !target || typeof secretId !== 'string' || !secretId) throw new Error(`${TAG} a webhook secret needs the target and its secretId`);
  const k = purposeKey(env, WEBHOOK_PURPOSE);
  return `${WEBHOOK_SECRET_PREFIX}${b64url(crypto.createHmac('sha256', k).update(`${target}\n${secretId}`).digest())}`;
}

export function webhookSignatureHeader({secret, secrets, body, timestamp}) {
  const list = secrets !== undefined ? secrets : [secret];
  if (!Array.isArray(list) || list.length === 0 || list.length > 2 || list.some((x) => typeof x !== 'string' || !x)) throw new Error(`${TAG} one or two webhook secrets (new, old during a rotation)`);
  if (typeof body !== 'string') throw new Error(`${TAG} the body is signed as the exact string sent`);
  if (!Number.isInteger(timestamp)) throw new Error(`${TAG} timestamp must be unix seconds`);
  return `t=${timestamp},${list.map((k) => `v1=${crypto.createHmac('sha256', Buffer.from(k, 'utf8')).update(`${timestamp}.${body}`).digest('hex')}`).join(',')}`;
}

/**
 * The client's check of a webhook: throws by name, true when valid. `body` is the raw request body
 * (the exact bytes, as a string), never a re-serialised object. During the 24 h after a rotation the
 * header carries two `v1=` values (new, old): one matching value is enough.
 */
export function verifyWebhookSignature({header, body, secret, nowSeconds, toleranceSeconds = WEBHOOK_TOLERANCE_SECONDS}) {
  const m = typeof header === 'string' ? /^t=([0-9]{1,12})((?:,v1=[0-9a-f]{64}){1,2})$/.exec(header.trim()) : null;
  if (!m) throw new Error(`${WEBHOOK_SIGNATURE_HEADER} must be t=<ts>,v1=<hex>[,v1=<hex>]`);
  const t = Number(m[1]);
  if (Math.abs(nowSeconds - t) > toleranceSeconds) throw new Error(`${WEBHOOK_SIGNATURE_HEADER} is older than ${toleranceSeconds} s (or from the future): refused as a replay`);
  const expected = crypto.createHmac('sha256', Buffer.from(secret, 'utf8')).update(`${t}.${body}`).digest('hex');
  const given = m[2].split(',').filter(Boolean).map((v) => v.slice(3));
  if (!given.some((g) => equalHex(expected, g))) throw new Error(`${WEBHOOK_SIGNATURE_HEADER} does not match the body`);
  return true;
}
