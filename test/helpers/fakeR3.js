/**
 * A fake R3 api for the receiver's tests: the routes the receiver calls, with R3's answer shapes
 * (lib-r3 util/deliveryRoutes.js + deliveries.js deliveryFeed, WHITELABEL_SERVER.md §8.2 `_pair`).
 * Listens on every interface; the receiver reaches it as http://localhost:<port> (a dot-less host,
 * the only kind for which the receiver accepts plain http).
 */
import http from 'node:http';
import crypto from 'node:crypto';

import {newKey, keyList} from './bundle.js';

export const TARGET = 'rcv-abcdefghij';

export async function startFakeR3({key = newKey(), webhookSecret = null} = {}) {
  const token = `r3dlv_${crypto.randomBytes(32).toString('base64url')}`;
  const r3 = {
    key, token, target: TARGET, webhookSecret,
    codes: new Map(),
    deliveries: [],
    pairRequests: [],
    feedRequests: 0,
    feedHeaders: [], // the request headers of every feed poll (R3-Receiver-Status rides on them)
    installedReports: [],
    feedStatus: null, // e.g. {status: 401, code: 'delivery_token_revoked'} or {status: 503}
    pinnedKeyIds: [key.keyId],
    keyList: keyList(key),
    origin: null,
  };

  r3.addCode = (code, overrides = {}) => { r3.codes.set(code, {used: false, overrides}); return code; };
  r3.addDelivery = ({bundle, slug, n}) => {
    const id = crypto.randomUUID();
    r3.deliveries.push({id, projectSlug: slug, folder: `${slug}-r${n}`, releaseNumber: bundle.manifest.bundle.release.number, bundleHash: bundle.bundleHash,
      sizeBytes: bundle.tar.length, tar: bundle.tar, installedAt: null});
    return id;
  };

  const json = (res, status, body) => { res.writeHead(status, {'content-type': 'application/json'}); res.end(JSON.stringify(body)); };
  const readBody = (req) => new Promise((resolve) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => resolve(b)); });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    if (p === '/.well-known/r3-export-keys.json') return json(res, 200, r3.keyList);
    if (p === '/deliveries/_pair' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req));
      r3.pairRequests.push(body);
      const entry = r3.codes.get(body.code);
      if (!entry || entry.used) return json(res, 404, {error: 'That pairing code is unknown, used or expired.', code: 'pairing_code_invalid'});
      entry.used = true;
      return json(res, 200, {target: r3.target, token: r3.token, pinnedKeyIds: r3.pinnedKeyIds, webhookSecret: r3.webhookSecret, pollSeconds: 300, protocol: 'r3-receiver/1', ...entry.overrides});
    }
    const bundle = /^\/deliveries\/([0-9a-f-]{36})\/bundle\.tar$/.exec(p);
    if (bundle) {
      const d = r3.deliveries.find((x) => x.id === bundle[1]);
      if (!d) return json(res, 404, {code: 'not_found'});
      res.writeHead(200, {'content-type': 'application/x-tar', 'content-length': d.tar.length});
      return res.end(d.tar);
    }
    const authOk = req.headers.authorization === `Bearer ${r3.token}`;
    const installed = /^\/deliveries\/([0-9a-f-]{36})\/installed$/.exec(p);
    if (installed && req.method === 'POST') {
      if (!authOk) return json(res, 401, {code: 'unauthenticated'});
      const body = JSON.parse(await readBody(req));
      const d = r3.deliveries.find((x) => x.id === installed[1]);
      if (!d) return json(res, 404, {code: 'not_found'});
      if (body.bundleHash !== d.bundleHash) return json(res, 409, {code: 'bundle_hash_mismatch'});
      d.installedAt = d.installedAt || new Date().toISOString();
      r3.installedReports.push(d.id);
      return json(res, 200, {id: d.id, installedAt: d.installedAt});
    }
    const feed = /^\/deliveries\/([a-z][a-z0-9-]{1,63})$/.exec(p);
    if (feed && req.method === 'GET') {
      r3.feedRequests += 1;
      r3.feedHeaders.push(req.headers);
      if (r3.feedStatus) return json(res, r3.feedStatus.status, {error: 'refused', code: r3.feedStatus.code || 'error'});
      if (!authOk) return json(res, 401, {code: 'unauthenticated'});
      if (feed[1] !== r3.target) return json(res, 404, {code: 'target_not_found'});
      const after = url.searchParams.get('after');
      const start = after === null || after === 'start' ? 0 : Number(after);
      const limit = Number(url.searchParams.get('limit') || 20);
      const page = r3.deliveries.slice(start, start + limit);
      return json(res, 200, {
        deliveries: page.map((d) => ({id: d.id, projectSlug: d.projectSlug, folder: d.folder, releaseNumber: d.releaseNumber, bundleHash: d.bundleHash,
          keyId: key.keyId, contracts: [], sizeBytes: d.sizeBytes, storedAt: new Date().toISOString(), installedAt: d.installedAt,
          url: `${r3.origin}/deliveries/${d.id}/bundle.tar?exp=1&sig=00`, urlExpiresAt: new Date().toISOString(),
          records: {'HANDOFF.md': `# Hand-off ${d.folder}\n`, 'DELIVERY.json': `${JSON.stringify({folder: d.folder})}\n`}})),
        nextCursor: String(start + page.length),
        hasMore: start + page.length < r3.deliveries.length,
      });
    }
    return json(res, 404, {code: 'not_found'});
  });
  await new Promise((resolve) => server.listen(0, resolve));
  r3.origin = `http://localhost:${server.address().port}`;
  r3.close = () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); });
  return r3;
}
