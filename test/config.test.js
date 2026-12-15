import {test} from 'node:test';
import assert from 'node:assert/strict';

import {loadConfig} from '../src/config.js';

test('defaults are the table in WHITELABEL_SERVER.md §8.3', () => {
  const c = loadConfig({});
  assert.equal(c.api, 'https://api.r3js.org');
  assert.equal(c.dataDir, '/data');
  assert.equal(c.port, 8080);
  assert.equal(c.pollSeconds, null, 'unset: the pairing answer (300) decides');
  assert.equal(c.keepVersions, 3);
  assert.equal(c.logFormat, 'text');
  assert.equal(c.publicUrl, null);
  assert.equal(c.pinKeyIds, null);
  assert.deepEqual([...c.domains], []);
});

test('plain http only for a dot-less host (a docker alias or localhost)', () => {
  assert.equal(loadConfig({R3_API: 'http://fake-r3:8790'}).api, 'http://fake-r3:8790');
  assert.throws(() => loadConfig({R3_API: 'http://api.example.com'}), /R3_API/);
  assert.throws(() => loadConfig({R3_API: 'https://api.example.com/path'}), /R3_API/);
  assert.throws(() => loadConfig({R3_API: 'nonsense'}), /R3_API/);
});

test('every bad value is refused by its name', () => {
  assert.throws(() => loadConfig({POLL_SECONDS: '59'}), /POLL_SECONDS/);
  assert.throws(() => loadConfig({POLL_SECONDS: '86401'}), /POLL_SECONDS/);
  assert.equal(loadConfig({POLL_SECONDS: '60'}).pollSeconds, 60);
  assert.throws(() => loadConfig({KEEP_VERSIONS: '0'}), /KEEP_VERSIONS/);
  assert.equal(loadConfig({KEEP_VERSIONS: 'all'}).keepVersions, Infinity);
  assert.throws(() => loadConfig({PORT: 'x'}), /PORT/);
  assert.throws(() => loadConfig({DATA_DIR: 'relative'}), /DATA_DIR/);
  assert.throws(() => loadConfig({DOMAINS: 'example.com'}), /DOMAINS/);
  assert.throws(() => loadConfig({DOMAINS: 'example.com=Bad_Slug'}), /DOMAINS/);
  assert.throws(() => loadConfig({R3_PIN_KEY_IDS: 'abc'}), /R3_PIN_KEY_IDS/);
  assert.throws(() => loadConfig({LOG_FORMAT: 'xml'}), /LOG_FORMAT/);
  assert.throws(() => loadConfig({PUBLIC_URL: 'http://receiver.example.com'}), /PUBLIC_URL/);
});

test('DOMAINS maps hosts to slugs; DOMAIN is the receiver\'s own host', () => {
  const c = loadConfig({DOMAINS: 'Game.Example.com=space-game, other.example=x2', DOMAIN: 'r.example.com', PUBLIC_URL: 'https://r.example.com'});
  assert.equal(c.domains.get('game.example.com'), 'space-game');
  assert.equal(c.domains.get('other.example'), 'x2');
  assert.equal(c.domain, 'r.example.com');
  assert.equal(c.publicUrl, 'https://r.example.com');
});
