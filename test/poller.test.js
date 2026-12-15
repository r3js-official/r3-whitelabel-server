import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, existsSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {startFakeR3} from './helpers/fakeR3.js';
import {makeBundle, newKey} from './helpers/bundle.js';
import {loadConfig} from '../src/config.js';
import {createStore} from '../src/state.js';
import {pairReceiver} from '../src/pair.js';
import {createPoller} from '../src/poller.js';
import {liveFolder} from '../src/install.js';

let r3;
before(async () => { r3 = await startFakeR3(); });
after(() => r3.close());

let seq = 0;
async function paired(env = {}) {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'wl-poll-'));
  const config = loadConfig({R3_API: r3.origin, DATA_DIR: dataDir, ...env});
  const store = createStore(dataDir);
  const lines = [];
  const log = {info: (m) => lines.push(`INFO ${m}`), warn: (m) => lines.push(`WARN ${m}`), error: (m) => lines.push(`ERROR ${m}`)};
  seq += 1;
  await pairReceiver({config, store, code: r3.addCode(`R3P-POLL-0000-${String(seq).padStart(4, '0')}`), version: '1.0.0', log: () => {}});
  return {config, store, dataDir, lines, poller: createPoller({config, store, log})};
}

test('a pull installs every new delivery, reports it installed, and switches live/<slug>', async () => {
  r3.feedStatus = null;
  r3.deliveries.length = 0;
  const {poller, dataDir, store, lines} = await paired();
  const b1 = makeBundle({key: r3.key, slug: 'space', releaseNumber: 4});
  const id = r3.addDelivery({bundle: b1, slug: 'space', n: 1});
  const out = await poller.pullOnce();
  assert.equal(out.outcome, 'ok');
  // The serve loop's own log (docker logs) names every install and switch (README §6 relies on it).
  assert.ok(lines.some((l) => /^INFO INSTALLED\s+space-r1\s+release 4\b/.test(l)), lines.join('\n'));
  assert.ok(lines.some((l) => /^INFO LIVE\s+\/space\/ → space-r1$/.test(l)), lines.join('\n'));
  assert.equal(liveFolder(dataDir, 'space'), 'space-r1');
  assert.ok(r3.installedReports.includes(id));
  assert.ok(existsSync(path.join(dataDir, 'versions', 'space-r1', 'HANDOFF.md')));
  const status = store.readStatus();
  assert.ok(status.lastPollAt);
  assert.equal(status.lastError, null);
  // r2 replaces r1 on the next pull.
  r3.addDelivery({bundle: makeBundle({key: r3.key, slug: 'space', releaseNumber: 5, html: '<p>r2</p>'}), slug: 'space', n: 2});
  await poller.pullOnce();
  assert.equal(liveFolder(dataDir, 'space'), 'space-r2');
  assert.equal(readFileSync(path.join(dataDir, 'live', 'space', 'index.html'), 'utf8'), '<p>r2</p>');
});

test('signature refusal through the feed: nothing installed, the error is recorded, the live copy stays', async () => {
  r3.feedStatus = null;
  r3.deliveries.length = 0;
  const {poller, dataDir, store} = await paired();
  r3.addDelivery({bundle: makeBundle({key: r3.key, slug: 'ok'}), slug: 'ok', n: 1});
  await poller.pullOnce();
  r3.addDelivery({bundle: makeBundle({key: newKey(), slug: 'ok', html: '<p>forged</p>'}), slug: 'ok', n: 2});
  const out = await poller.pullOnce();
  assert.equal(out.outcome, 'failed');
  assert.equal(existsSync(path.join(dataDir, 'versions', 'ok-r2')), false);
  assert.equal(liveFolder(dataDir, 'ok'), 'ok-r1');
  assert.match(store.readStatus().lastError, /not pinned/);
});

test('401 (token revoked / unpaired): stop updating, keep what is installed, log UNPAIRED clearly', async () => {
  r3.feedStatus = null;
  r3.deliveries.length = 0;
  const {poller, dataDir, store, lines} = await paired();
  r3.addDelivery({bundle: makeBundle({key: r3.key, slug: 'kept'}), slug: 'kept', n: 1});
  await poller.pullOnce();
  r3.feedStatus = {status: 401, code: 'delivery_token_revoked'};
  const out = await poller.pullOnce();
  assert.equal(out.outcome, 'unpaired');
  assert.ok(store.readState().unpairedAt, 'state records the unpair');
  assert.equal(liveFolder(dataDir, 'kept'), 'kept-r1', 'nothing deleted');
  assert.ok(lines.some((l) => /UNPAIRED: run r3-whitelabel pair <code>/.test(l)), lines.join('\n'));
  const before = r3.feedRequests;
  assert.equal((await poller.pullOnce()).outcome, 'unpaired');
  assert.equal(r3.feedRequests, before, 'no more feed requests once unpaired');
  r3.feedStatus = null;
});

test('404 target_not_found is an unpair too', async () => {
  r3.feedStatus = {status: 404, code: 'target_not_found'};
  const {poller} = await paired();
  assert.equal((await poller.pullOnce()).outcome, 'unpaired');
  r3.feedStatus = null;
});

test('5xx and network errors back off exponentially from 60 s to 1 h and never unpair', async () => {
  r3.feedStatus = {status: 503};
  const {poller, store} = await paired();
  const delays = [];
  for (let i = 0; i < 8; i++) {
    const out = await poller.pullOnce();
    assert.equal(out.outcome, 'error');
    delays.push(out.nextDelaySeconds);
  }
  assert.deepEqual(delays, [60, 120, 240, 480, 960, 1920, 3600, 3600]);
  assert.equal(store.readState().unpairedAt, null);
  r3.feedStatus = null;
  const ok = await poller.pullOnce();
  assert.equal(ok.outcome, 'ok');
  assert.equal(ok.nextDelaySeconds, 300, 'back to the poll interval');
});

test('POLL_SECONDS overrides the paired interval', async () => {
  r3.feedStatus = null;
  const {poller} = await paired({POLL_SECONDS: '90'});
  assert.equal((await poller.pullOnce()).nextDelaySeconds, 90);
});

test('not paired: pullOnce says so and calls nothing', async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'wl-poll-'));
  const config = loadConfig({R3_API: r3.origin, DATA_DIR: dataDir});
  const before = r3.feedRequests;
  const out = await createPoller({config, store: createStore(dataDir), log: {info() {}, warn() {}, error() {}}}).pullOnce();
  assert.equal(out.outcome, 'not_paired');
  assert.equal(r3.feedRequests, before);
});

test('one pull at a time per DATA_DIR: a second process finds the lock and stands aside; a dead holder\'s lock is taken over', async () => {
  r3.feedStatus = null;
  const {poller, dataDir} = await paired();
  const {writeFileSync} = await import('node:fs');
  const lock = path.join(dataDir, '.pull.lock');
  writeFileSync(lock, `${process.ppid}\n`); // a live process that is not us
  const before = r3.feedRequests;
  const busy = await poller.pullOnce();
  assert.equal(busy.outcome, 'busy');
  assert.equal(r3.feedRequests, before);
  writeFileSync(lock, '999999999\n'); // no such process
  assert.equal((await poller.pullOnce()).outcome, 'ok');
  assert.equal(existsSync(lock), false, 'released after the pull');
});
