/**
 * GET /_r3/selftest: the receiver's private facts for R3's Test server (WHITELABEL_SERVER.md §10).
 *
 * Signed exactly like the webhook: `R3-Signature: t=<unix s>,v1=<hex HMAC-SHA256(webhook secret, "<t>.")>`
 * (the signed body is the empty string), checked with the vendored verifyWebhookSignature, 300 s window,
 * two `v1=` values accepted during a secret rotation. 200 + receiverStatus() when valid; 401 {"ok":false}
 * otherwise, including on a receiver paired without a webhook secret (no PUBLIC_URL: its facts ride on
 * its feed polls as the R3-Receiver-Status header instead).
 */
import {verifyWebhookSignature} from '../vendor/r3-delivery/deliveryAuth.js';
import {receiverStatus} from '../receiverStatus.js';

export function handleSelftest({req, res, store, version, log, nowSeconds = () => Math.floor(Date.now() / 1000)}) {
  const deny = (why) => {
    log.warn(`SELFTEST refused: ${why}`);
    res.writeHead(401, {'content-type': 'application/json', 'cache-control': 'no-store'});
    res.end('{"ok":false}');
  };
  const secret = store.readSecret('webhook-secret');
  if (!secret || !store.isPaired()) return deny('this receiver has no webhook secret (not paired, or paired without PUBLIC_URL)');
  try {
    verifyWebhookSignature({header: req.headers['r3-signature'], body: '', secret, nowSeconds: nowSeconds()});
  } catch (error) {
    return deny(error.message);
  }
  const body = JSON.stringify(receiverStatus({store, version}));
  res.writeHead(200, {'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store'});
  res.end(body);
  return undefined;
}
