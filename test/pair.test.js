import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, statSync, readFileSync, existsSync, writeFileSync, mkdirSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {startFakeR3, TARGET} from './helpers/fakeR3.js';
import {loadConfig} from '../src/config.js';
import {createStore} from '../src/state.js';
import {pairReceiver} from '../src/pair.js';
import {newKey} from './helpers/bundle.js';

let r3;
before(async () => { r3 = await startFakeR3({webhookSecret: 'r3whsec_test-secret'}); });
after(() => r3.close());

const quiet = () => {};
const setup = (env = {}) => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'wl-pair-'));
  const config = loadConfig({R3_API: r3.origin, DATA_DIR: dataDir, ...env});
  return {config, store: createStore(dataDir), dataDir};
};

test('pairing exchange: the code goes to POST /deliveries/_pair with version, url and capabilities; the answer is stored', async () => {
  const {config, store, dataDir} = setup({PUBLIC_URL: 'https://games.example.com'});
  const code = r3.addCode('R3P-ABCD-EFGH-JKMN');
  const out = await pairReceiver({config, store, code: code.toLowerCase(), version: '1.2.3', log: quiet});
  assert.equal(out.target, TARGET);
  const sent = r3.pairRequests.at(-1);
  assert.deepEqual(sent, {code, receiver: {version: '1.2.3', url: 'https://games.example.com', capabilities: []}});
  const state = store.readState();
  assert.equal(state.format, 'r3-whitelabel-state/1');
  assert.equal(state.api, r3.origin);
  assert.equal(state.target, TARGET);
  assert.deepEqual(state.pinnedKeyIds, [r3.key.keyId]);
  assert.equal(state.webhook, true);
  assert.equal(state.pollSeconds, 300);
  assert.equal(state.unpairedAt, null);
  assert.equal(store.readSecret('delivery-token'), r3.token);
  assert.equal(store.readSecret('webhook-secret'), 'r3whsec_test-secret');
  for (const name of ['delivery-token', 'webhook-secret']) {
    assert.equal(statSync(path.join(dataDir, 'secrets', name)).mode & 0o777, 0o600, `${name} is 0600`);
  }
  assert.ok(!readFileSync(path.join(dataDir, 'state.json'), 'utf8').includes(r3.token), 'the token never sits in state.json');
});

test('without PUBLIC_URL nothing but version and capabilities is sent', async () => {
  const {config, store} = setup();
  const code = r3.addCode('R3P-0000-1111-2222');
  await pairReceiver({config, store, code, version: '1.0.0', log: quiet});
  assert.deepEqual(r3.pairRequests.at(-1).receiver, {version: '1.0.0', capabilities: []});
});

test('an unknown or used code is refused by name and nothing is written', async () => {
  const {config, store, dataDir} = setup();
  await assert.rejects(pairReceiver({config, store, code: 'R3P-ZZZZ-ZZZZ-ZZZZ', version: '1.0.0', log: quiet}), /pairing_code_invalid/);
  assert.equal(existsSync(path.join(dataDir, 'state.json')), false);
});

test('a malformed code is refused before anything is sent', async () => {
  const {config, store} = setup();
  const before = r3.pairRequests.length;
  await assert.rejects(pairReceiver({config, store, code: 'hello', version: '1.0.0', log: quiet}), /R3P-XXXX-XXXX-XXXX/);
  assert.equal(r3.pairRequests.length, before);
});

test('R3_PIN_KEY_IDS: pairing refuses an answered key id outside the pin list', async () => {
  const other = newKey();
  const {config, store, dataDir} = setup({R3_PIN_KEY_IDS: other.keyId});
  const code = r3.addCode('R3P-PPPP-QQQQ-RRRR');
  await assert.rejects(pairReceiver({config, store, code, version: '1.0.0', log: quiet}), /R3_PIN_KEY_IDS/);
  assert.equal(existsSync(path.join(dataDir, 'state.json')), false);
  const ok = setup({R3_PIN_KEY_IDS: `${other.keyId},${r3.key.keyId}`});
  await pairReceiver({...ok, code: r3.addCode('R3P-PPPP-QQQQ-SSSS'), version: '1.0.0', log: quiet});
  assert.deepEqual(ok.store.readState().pinnedKeyIds, [r3.key.keyId]);
});

test('an answer in another protocol is refused (upgrade the receiver)', async () => {
  const {config, store} = setup();
  const code = r3.addCode('R3P-VVVV-WWWW-XXXX', {protocol: 'r3-receiver/2'});
  await assert.rejects(pairReceiver({config, store, code, version: '1.0.0', log: quiet}), /r3-receiver\/2/);
});

test('re-pairing restarts the feed cursor (folders already there are skipped by bundle hash)', async () => {
  const {config, store, dataDir} = setup();
  mkdirSync(path.join(dataDir, 'versions'), {recursive: true});
  writeFileSync(path.join(dataDir, 'versions', '.r3-delivery-cursor.json'), '{"after":"5"}\n');
  await pairReceiver({config, store, code: r3.addCode('R3P-CCCC-DDDD-EEEE'), version: '1.0.0', log: quiet});
  assert.equal(existsSync(path.join(dataDir, 'versions', '.r3-delivery-cursor.json')), false);
});
