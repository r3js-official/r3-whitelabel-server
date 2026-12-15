import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, readlinkSync, existsSync, readdirSync, readFileSync, lstatSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {newKey, makeBundle} from './helpers/bundle.js';
import {trustedKeysFromList} from '../src/vendor/r3-delivery/bundleIntegrity.js';
import {switchLive, liveFolder, installTar, applyInstalled, parseFolder, verifyTar} from '../src/install.js';
import {keyList} from './helpers/bundle.js';

const key = newKey();
const trusted = trustedKeysFromList(keyList(key), [key.keyId]);
const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'wl-install-'));
const quiet = () => {};

function fakeVersion(dataDir, folder) {
  const dir = path.join(dataDir, 'versions', folder);
  mkdirSync(dir, {recursive: true});
  writeFileSync(path.join(dir, 'index.html'), folder);
  writeFileSync(path.join(dir, 'manifest.json'), '{}');
  return dir;
}

test('parseFolder reads <slug>-r<n>', () => {
  assert.deepEqual(parseFolder('space-game-r12'), {slug: 'space-game', n: 12});
  assert.deepEqual(parseFolder('a-r1-r3'), {slug: 'a-r1', n: 3});
  assert.equal(parseFolder('nope'), null);
});

test('atomic switch: live/<slug> is a relative symlink replaced by one rename, no temp link left', () => {
  const dataDir = tmp();
  fakeVersion(dataDir, 'game-r1');
  fakeVersion(dataDir, 'game-r2');
  switchLive({dataDir, slug: 'game', folder: 'game-r1'});
  const link = path.join(dataDir, 'live', 'game');
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.equal(readlinkSync(link), path.join('..', 'versions', 'game-r1'));
  // A reader holding the old folder open keeps reading it while the switch happens.
  const held = path.join(dataDir, 'live', 'game', 'index.html');
  const fdBefore = readFileSync(held, 'utf8');
  switchLive({dataDir, slug: 'game', folder: 'game-r2'});
  assert.equal(fdBefore, 'game-r1');
  assert.equal(readFileSync(held, 'utf8'), 'game-r2');
  assert.equal(liveFolder(dataDir, 'game'), 'game-r2');
  assert.deepEqual(readdirSync(path.join(dataDir, 'live')), ['game'], 'no .game.tmp left behind');
});

test('switchLive refuses a folder that is not installed', () => {
  const dataDir = tmp();
  assert.throws(() => switchLive({dataDir, slug: 'game', folder: 'game-r9'}), /not installed/);
});

test('applyInstalled switches to the highest new n, never back to a lower one, and keeps KEEP_VERSIONS', () => {
  const dataDir = tmp();
  for (const n of [1, 2, 3, 4]) fakeVersion(dataDir, `game-r${n}`);
  applyInstalled({dataDir, folders: ['game-r1', 'game-r2'], keepVersions: 3, log: quiet});
  assert.equal(liveFolder(dataDir, 'game'), 'game-r2');
  applyInstalled({dataDir, folders: ['game-r1'], keepVersions: 3, log: quiet});
  assert.equal(liveFolder(dataDir, 'game'), 'game-r2', 'an older delivery never switches back');
  applyInstalled({dataDir, folders: ['game-r3', 'game-r4'], keepVersions: 2, log: quiet});
  assert.equal(liveFolder(dataDir, 'game'), 'game-r4');
  assert.deepEqual(readdirSync(path.join(dataDir, 'versions')).sort(), ['game-r3', 'game-r4'], 'pruned to 2, the live one kept');
});

test('a slug with no live link (a crash between install and switch) goes live on the next run', () => {
  const dataDir = tmp();
  fakeVersion(dataDir, 'game-r5');
  applyInstalled({dataDir, folders: [], keepVersions: 3, log: quiet});
  assert.equal(liveFolder(dataDir, 'game'), 'game-r5');
});

test('retention never prunes the live folder after a manual rollback', () => {
  const dataDir = tmp();
  for (const n of [1, 2, 3]) fakeVersion(dataDir, `game-r${n}`);
  applyInstalled({dataDir, folders: ['game-r3'], keepVersions: 1, log: quiet});
  assert.deepEqual(readdirSync(path.join(dataDir, 'versions')), ['game-r3']);
  fakeVersion(dataDir, 'game-r1');
  switchLive({dataDir, slug: 'game', folder: 'game-r1'});
  applyInstalled({dataDir, folders: [], keepVersions: 1, log: quiet});
  assert.equal(liveFolder(dataDir, 'game'), 'game-r1', 'a rollback stays until a NEW delivery arrives');
  assert.deepEqual(readdirSync(path.join(dataDir, 'versions')).sort(), ['game-r1', 'game-r3'], 'nothing pruned without a newer switch');
  fakeVersion(dataDir, 'game-r4');
  applyInstalled({dataDir, folders: ['game-r4'], keepVersions: 1, log: quiet});
  assert.equal(liveFolder(dataDir, 'game'), 'game-r4');
  assert.deepEqual(readdirSync(path.join(dataDir, 'versions')), ['game-r4']);
});

test('install from tar: verified, written as <folder>, switched live', () => {
  const dataDir = tmp();
  const b = makeBundle({key, slug: 'shop'});
  const out = installTar({dataDir, tar: b.tar, folder: 'shop-r1', trustedKeys: trusted, keepVersions: 3, log: quiet});
  assert.equal(out.bundleHash, b.bundleHash);
  assert.equal(liveFolder(dataDir, 'shop'), 'shop-r1');
  assert.equal(readFileSync(path.join(dataDir, 'live', 'shop', 'index.html'), 'utf8'), b.files.get('index.html').toString());
  assert.equal(existsSync(path.join(dataDir, 'versions', 'shop-r1.partial')), false);
  // The same tar again: nothing to do. Another bundle under the same folder: refused, never overwritten.
  installTar({dataDir, tar: b.tar, folder: 'shop-r1', trustedKeys: trusted, keepVersions: 3, log: quiet});
  const other = makeBundle({key, slug: 'shop', html: '<p>other</p>'});
  assert.throws(() => installTar({dataDir, tar: other.tar, folder: 'shop-r1', trustedKeys: trusted, keepVersions: 3, log: quiet}), /another bundle/);
});

test('signature refusal: a bundle signed by a key that is not pinned installs nothing', () => {
  const dataDir = tmp();
  const stranger = newKey();
  const b = makeBundle({key: stranger, slug: 'shop'});
  assert.throws(() => installTar({dataDir, tar: b.tar, folder: 'shop-r1', trustedKeys: trusted, keepVersions: 3, log: quiet}), /not pinned/);
  assert.equal(existsSync(path.join(dataDir, 'versions', 'shop-r1')), false);
  assert.equal(liveFolder(dataDir, 'shop'), null);
});

test('verifyTar names the tampered file', () => {
  const b = makeBundle({key, slug: 'shop'});
  const tampered = Buffer.from(b.tar);
  const at = tampered.indexOf(Buffer.from('png-bytes'));
  tampered[at] = 'q'.charCodeAt(0);
  const check = verifyTar({tar: tampered, trustedKeys: trusted});
  assert.ok(check.problems.some((p) => p.startsWith('project/files/aaaa.png')), check.problems.join('; '));
  assert.deepEqual(verifyTar({tar: b.tar, trustedKeys: trusted}).problems, []);
});
