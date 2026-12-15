/**
 * POST /_r3/webhook: R3's `delivery.ready` wake-up. The `R3-Signature` header is checked against the
 * webhook secret from pairing (vendored verifyWebhookSignature, 300 s tolerance); the body is never
 * trusted as content: a valid call only triggers a pull. 204 valid, 401 anything else.
 */
import {verifyWebhookSignature} from '../vendor/r3-delivery/deliveryAuth.js';

const BODY_MAX = 64 * 1024;

export function handleWebhook({req, res, store, poller, log, nowSeconds = () => Math.floor(Date.now() / 1000)}) {
  const chunks = [];
  let size = 0;
  let tooBig = false;
  req.on('data', (c) => {
    size += c.length;
    if (size > BODY_MAX) { tooBig = true; return; }
    chunks.push(c);
  });
  req.on('end', () => {
    const deny = (why) => {
      log.warn(`WEBHOOK refused: ${why}`);
      res.writeHead(401, {'content-type': 'application/json'});
      res.end('{"ok":false}');
    };
    if (tooBig) return deny(`body over ${BODY_MAX} bytes`);
    const secret = store.readSecret('webhook-secret');
    if (!secret || !store.isPaired()) return deny('this receiver has no webhook secret (not paired, or paired without PUBLIC_URL)');
    try {
      verifyWebhookSignature({header: req.headers['r3-signature'], body: Buffer.concat(chunks).toString('utf8'), secret, nowSeconds: nowSeconds()});
    } catch (error) {
      return deny(error.message);
    }
    res.writeHead(204);
    res.end();
    log.info('WEBHOOK delivery.ready: pulling now');
    poller.trigger();
  });
}
