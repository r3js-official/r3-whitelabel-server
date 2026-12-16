import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

import {startFakeR3} from './helpers/fakeR3.js';
import {makeBundle} from './helpers/bundle.js';
import {loadConfig} from '../src/config.js';
import {createStore} from '../src/state.js';
import {pairReceiver} from '../src/pair.js';
import {createPoller} from '../src/poller.js';
import {createReceiverServer} from '../src/http/server.js';
import {webhookSignatureHeader} from '../src/vendor/r3-delivery/deliveryAuth.js';

const SECRET = 'r3whsec_http-test';
const quietLog = {info() {}, warn() {}, error() {}};
let r3; let server; let base; let store; let poller; let bundle; let dataDir;

before(async () => {
  r3 = await startFakeR3({webhookSecret: SECRET});
  dataDir = mkdtempSync(path.join(os.tmpdir(), 'wl-http-'));
  const config = loadConfig({R3_API: r3.origin, DATA_DIR: dataDir, DOMAINS: 'play.example.com=space', DOMAIN: 'r.example.com'});
  store = createStore(dataDir);
  await pairReceiver({config, store, code: r3.addCode('R3P-HTTP-0000-0001'), version: '1.0.0', log: () => {}});
  bundle = makeBundle({key: r3.key, slug: 'space', network: {origins: ['https://rooms.example.com'], rooms: {endpoint: 'wss://rooms.example.com/r'}, connectSrc: "'self' blob: data: https://rooms.example.com", styleSrc: "'self' 'sha256-xyz='"}});
  r3.addDelivery({bundle, slug: 'space', n: 1});
  r3.addDelivery({bundle: makeBundle({key: r3.key, slug: 'plain', network: {origins: [], styleSrc: "'self'"}}), slug: 'plain', n: 1});
  poller = createPoller({config, store, log: quietLog});
  await poller.pullOnce();
  server = createReceiverServer({config, store, poller, version: '1.0.0', log: quietLog});
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server.closeAllConnections(); await new Promise((r) => server.close(r)); await r3.close(); });

/** A raw request so the Host header can be chosen. */
function request(pathname, {method = 'GET', host = '127.0.0.1', headers = {}, body} = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(`${base}${pathname}`, {method, headers: {host, ...headers}}, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8')}));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test('health is public and minimal: ok, version, protocol, paired, target; no slugs, no errors', async () => {
  const res = await request('/_r3/health');
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), {ok: true, version: '1.0.0', protocol: 'r3-receiver/1', paired: true, target: r3.target});
  assert.ok(!res.body.includes('space'));
});

test('/_r3/rooms is reserved: 404 (the multiplayer seam), also for a websocket upgrade', async () => {
  assert.equal((await request('/_r3/rooms')).status, 404);
  assert.equal((await request('/_r3/anything')).status, 404);
  const upgraded = await new Promise((resolve) => {
    const req = http.request(`${base}/_r3/rooms`, {headers: {connection: 'Upgrade', upgrade: 'websocket'}});
    req.on('response', (res) => resolve(res.statusCode));
    req.on('upgrade', () => resolve('upgraded'));
    req.on('error', () => resolve('closed'));
    req.end();
  });
  assert.notEqual(upgraded, 'upgraded');
});

test('/ on an unmapped host is an empty 404 (white label: no listing)', async () => {
  const res = await request('/');
  assert.equal(res.status, 404);
  assert.equal(res.body, '');
});

test('/<slug>/ serves the live bundle with the manifest\'s CSP and the cache rules', async () => {
  const redirect = await request('/space');
  assert.equal(redirect.status, 301);
  assert.equal(redirect.headers.location, '/space/');
  const index = await request('/space/');
  assert.equal(index.status, 200);
  assert.equal(index.body, bundle.files.get('index.html').toString());
  assert.equal(index.headers['content-type'], 'text/html; charset=utf-8');
  assert.equal(index.headers['content-security-policy'], "connect-src 'self' blob: data: https://rooms.example.com; style-src 'self' 'sha256-xyz='");
  assert.equal(index.headers['cache-control'], 'no-cache');
  const asset = await request('/space/project/files/aaaa.png');
  assert.equal(asset.status, 200);
  assert.equal(asset.headers['content-type'], 'image/png');
  assert.equal(asset.headers['cache-control'], 'public, max-age=31536000, immutable');
  const js = await request('/space/r3.js');
  assert.equal(js.headers['content-type'], 'text/javascript; charset=utf-8');
  assert.equal((await request('/space/manifest.json')).headers['cache-control'], 'no-cache');
});

test('a bundle without network.connectSrc gets connect-src \'self\' (same origin only)', async () => {
  const res = await request('/plain/');
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-security-policy'], "connect-src 'self'; style-src 'self'");
});

test('only bundle files are served: delivery records, unknown paths and traversal are 404', async () => {
  for (const p of ['/space/HANDOFF.md', '/space/DELIVERY.json', '/space/nope.js', '/space/../state.json', '/space/%2e%2e/state.json', '/nope/', '/space/project%2F..%2Findex.html', '/space/%2e%2e%2fsecrets/delivery-token']) {
    assert.equal((await request(p)).status, 404, p);
  }
  assert.equal((await request('/space/', {method: 'POST', body: ''})).status, 405);
});

test('a DOMAINS host serves its slug at /', async () => {
  const res = await request('/', {host: 'play.example.com'});
  assert.equal(res.status, 200);
  assert.equal(res.body, bundle.files.get('index.html').toString());
  assert.equal((await request('/r3.js', {host: 'play.example.com:443'})).status, 200);
  assert.equal((await request('/_r3/health', {host: 'play.example.com'})).status, 200, '/_r3 stays the receiver\'s');
});

test('caddy ask: 200 only for DOMAIN and the DOMAINS hosts', async () => {
  assert.equal((await request('/_r3/caddy-ask?domain=play.example.com')).status, 200);
  assert.equal((await request('/_r3/caddy-ask?domain=r.example.com')).status, 200);
  assert.equal((await request('/_r3/caddy-ask?domain=evil.example.com')).status, 404);
  assert.equal((await request('/_r3/caddy-ask')).status, 404);
});

test('webhook: a bad signature is 401 and pulls nothing; a valid one is 204 and pulls at once', async () => {
  const body = JSON.stringify({type: 'delivery.ready', target: r3.target});
  const before = r3.feedRequests;
  const bad = await request('/_r3/webhook', {method: 'POST', body, headers: {'content-type': 'application/json', 'r3-signature': `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}`}});
  assert.equal(bad.status, 401);
  const stale = webhookSignatureHeader({secret: SECRET, body, timestamp: Math.floor(Date.now() / 1000) - 3600});
  assert.equal((await request('/_r3/webhook', {method: 'POST', body, headers: {'r3-signature': stale}})).status, 401);
  assert.equal(r3.feedRequests, before);

  r3.addDelivery({bundle: makeBundle({key: r3.key, slug: 'space', html: '<p>r2</p>'}), slug: 'space', n: 2});
  const header = webhookSignatureHeader({secret: SECRET, body, timestamp: Math.floor(Date.now() / 1000)});
  const ok = await request('/_r3/webhook', {method: 'POST', body, headers: {'r3-signature': header}});
  assert.equal(ok.status, 204);
  await poller.idle();
  assert.ok(r3.feedRequests > before);
  assert.equal((await request('/space/')).body, '<p>r2</p>');
});

test('keep serving on 401: after an unpair the installed copy is still served and health says paired:false', async () => {
  r3.feedStatus = {status: 401, code: 'delivery_token_revoked'};
  assert.equal((await poller.pullOnce()).outcome, 'unpaired');
  const res = await request('/space/');
  assert.equal(res.status, 200);
  assert.equal(res.body, '<p>r2</p>');
  assert.equal(JSON.parse((await request('/_r3/health')).body).paired, false);
  r3.feedStatus = null;
});
