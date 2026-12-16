import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, chmodSync} from 'node:fs';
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
import {receiverStatus, STATUS_HEADER} from '../src/receiverStatus.js';
import {webhookSignatureHeader} from '../src/vendor/r3-delivery/deliveryAuth.js';

const SECRET = 'r3whsec_selftest-secret';
const FIELDS = ['freeBytes', 'lastErrorCode', 'lastInstallAt', 'lastPollAt', 'now', 'pinnedKeyIds', 'protocol', 'version', 'writable'];
const quietLog = {info() {}, warn() {}, error() {}};
let r3; let r3NoHook; let seq = 0;

before(async () => {
  r3 = await startFakeR3({webhookSecret: SECRET});
  r3NoHook = await startFakeR3();
});
after(async () => { await r3.close(); await r3NoHook.close(); });

async function receiver(fake, env = {}) {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'wl-self-'));
  const config = loadConfig({R3_API: fake.origin, DATA_DIR: dataDir, ...env});
  const store = createStore(dataDir);
  seq += 1;
  await pairReceiver({config, store, code: fake.addCode(`R3P-SELF-0000-${String(seq).padStart(4, '0')}`), version: '0.2.0', log: () => {}});
  const poller = createPoller({config, store, log: quietLog});
  const server = createReceiverServer({config, store, poller, version: '0.2.0', log: quietLog});
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const close = async () => { server.closeAllConnections(); await new Promise((r) => server.close(r)); };
  return {dataDir, store, poller, base, close};
}

function get(base, pathname, {method = 'GET', headers = {}} = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(`${base}${pathname}`, {method, headers}, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8')}));
    });
    req.on('error', reject);
    req.end();
  });
}

const signed = (secret, timestamp = Math.floor(Date.now() / 1000)) => ({'r3-signature': webhookSignatureHeader({secret, body: '', timestamp})});

test('health carries protocol r3-receiver/1 next to ok / version / paired / target, and nothing else', async () => {
  const rx = await receiver(r3);
  try {
    const res = await get(rx.base, '/_r3/health');
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(res.body), {ok: true, version: '0.2.0', protocol: 'r3-receiver/1', paired: true, target: r3.target});
  } finally { await rx.close(); }
});

test('selftest: unsigned, forged, stale or future signatures are 401 with no facts; other methods 405', async () => {
  const rx = await receiver(r3);
  try {
    const now = Math.floor(Date.now() / 1000);
    for (const headers of [{}, {'r3-signature': `t=${now},v1=${'0'.repeat(64)}`}, signed('r3whsec_wrong'), signed(SECRET, now - 301), signed(SECRET, now + 301), {'r3-signature': 'garbage'}]) {
      const res = await get(rx.base, '/_r3/selftest', {headers});
      assert.equal(res.status, 401, JSON.stringify(headers));
      assert.deepEqual(JSON.parse(res.body), {ok: false});
    }
    assert.equal((await get(rx.base, '/_r3/selftest', {method: 'POST', headers: signed(SECRET)})).status, 405);
  } finally { await rx.close(); }
});

test('selftest: a signature over "<t>." with the webhook secret answers the facts, codes only (no paths, no slugs, no messages)', async () => {
  r3.feedStatus = null;
  r3.deliveries.length = 0;
  const rx = await receiver(r3);
  try {
    r3.addDelivery({bundle: makeBundle({key: r3.key, slug: 'secret-slug'}), slug: 'secret-slug', n: 1});
    assert.equal((await rx.poller.pullOnce()).outcome, 'ok');
    const res = await get(rx.base, '/_r3/selftest', {headers: signed(SECRET)});
    assert.equal(res.status, 200);
    assert.equal(res.headers['cache-control'], 'no-store');
    const body = JSON.parse(res.body);
    assert.deepEqual(Object.keys(body).sort(), FIELDS);
    assert.equal(body.version, '0.2.0');
    assert.equal(body.protocol, 'r3-receiver/1');
    assert.deepEqual(body.pinnedKeyIds, r3.pinnedKeyIds);
    assert.ok(Math.abs(Date.parse(body.now) - Date.now()) < 5000, 'the receiver clock as ISO time');
    assert.equal(body.writable, true);
    assert.ok(Number.isSafeInteger(body.freeBytes) && body.freeBytes > 0);
    assert.ok(Date.parse(body.lastPollAt) > 0);
    assert.equal(body.lastErrorCode, null);
    assert.ok(Date.parse(body.lastInstallAt) > 0);
    assert.ok(!res.body.includes(rx.dataDir) && !res.body.includes('secret-slug') && !res.body.includes(os.tmpdir()));
    // During a webhook-secret rotation the header carries two v1 values: either is enough.
    const t = Math.floor(Date.now() / 1000);
    const two = {'r3-signature': webhookSignatureHeader({secrets: ['r3whsec_new', SECRET], body: '', timestamp: t})};
    assert.equal((await get(rx.base, '/_r3/selftest', {headers: two})).status, 200);
  } finally { await rx.close(); }
});

test('selftest after a failing poll reports the error CODE, never its message', async () => {
  r3.feedStatus = {status: 503};
  const rx = await receiver(r3);
  try {
    assert.equal((await rx.poller.pullOnce()).outcome, 'error');
    const body = JSON.parse((await get(rx.base, '/_r3/selftest', {headers: signed(SECRET)})).body);
    assert.equal(body.lastErrorCode, 'feed_http_503');
    assert.equal(body.lastInstallAt, null);
    assert.match(rx.store.readStatus().lastError, /503/, 'the message stays in status.json for the person on the box');
  } finally { r3.feedStatus = null; await rx.close(); }
});

test('selftest on a receiver paired without a webhook secret (no PUBLIC_URL) is 401: its facts ride on the polls', async () => {
  const rx = await receiver(r3NoHook);
  try {
    assert.equal((await get(rx.base, '/_r3/selftest', {headers: signed(SECRET)})).status, 401);
  } finally { await rx.close(); }
});

test('R3-Receiver-Status: every feed poll carries the same facts as compact JSON (the vendored pull.js is untouched)', async () => {
  r3NoHook.feedStatus = null;
  r3NoHook.deliveries.length = 0;
  const rx = await receiver(r3NoHook);
  try {
    r3NoHook.feedHeaders.length = 0;
    r3NoHook.addDelivery({bundle: makeBundle({key: r3NoHook.key, slug: 'polled'}), slug: 'polled', n: 1});
    assert.equal((await rx.poller.pullOnce()).outcome, 'ok');
    assert.equal(STATUS_HEADER, 'R3-Receiver-Status');
    assert.ok(r3NoHook.feedHeaders.length >= 1);
    const first = JSON.parse(r3NoHook.feedHeaders[0]['r3-receiver-status']);
    assert.deepEqual(Object.keys(first).sort(), FIELDS);
    assert.equal(first.protocol, 'r3-receiver/1');
    assert.deepEqual(first.pinnedKeyIds, r3NoHook.pinnedKeyIds);
    assert.equal(first.lastPollAt, null, 'the first poll: never polled before');
    assert.equal(r3NoHook.feedHeaders[0].authorization, `Bearer ${r3NoHook.token}`, 'the feed auth still goes along');
    await rx.poller.pullOnce();
    const second = JSON.parse(r3NoHook.feedHeaders.at(-1)['r3-receiver-status']);
    assert.ok(Date.parse(second.lastPollAt) > 0);
    assert.ok(Date.parse(second.lastInstallAt) > 0);
    assert.ok(!JSON.stringify(r3NoHook.feedHeaders.map((h) => h['r3-receiver-status'])).includes(rx.dataDir));
  } finally { await rx.close(); }
});

test('receiverStatus: a DATA_DIR the receiver cannot write reports writable:false', {skip: process.getuid && process.getuid() === 0 && 'root writes anywhere'}, async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'wl-ro-'));
  const store = createStore(dataDir);
  chmodSync(dataDir, 0o555);
  try {
    const s = receiverStatus({store, version: '0.2.0'});
    assert.equal(s.writable, false);
    assert.deepEqual(s.pinnedKeyIds, []);
    assert.equal(s.lastPollAt, null);
  } finally { chmodSync(dataDir, 0o755); }
});
