import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, writeFileSync, existsSync} from 'node:fs';
import {execFile} from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {startFakeR3} from './helpers/fakeR3.js';
import {makeBundle} from './helpers/bundle.js';

const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.js');
let r3;
before(async () => { r3 = await startFakeR3(); });
after(() => r3.close());

function run(args, env) {
  return new Promise((resolve) => {
    execFile(process.execPath, [cli, ...args], {env: {PATH: process.env.PATH, ...env}}, (error, stdout, stderr) => {
      resolve({code: error ? error.code : 0, stdout, stderr});
    });
  });
}

test('pair <code> prints PAIRED <target>; status --json shows it; install <tar> serves it; verify names a tampered file', async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'wl-cli-'));
  const env = {R3_API: r3.origin, DATA_DIR: dataDir};
  const paired = await run(['pair', r3.addCode('R3P-CLII-0000-0001')], env);
  assert.equal(paired.code, 0, paired.stderr);
  assert.match(paired.stdout, new RegExp(`^PAIRED ${r3.target} \\(key ids [0-9a-f]{12}…; webhook off\\)$`, 'm'));
  assert.equal((paired.stdout + paired.stderr).match(/PAIRED/g).length, 1, 'PAIRED is printed once');

  const b = makeBundle({key: r3.key, slug: 'tool', releaseNumber: 7});
  const tarFile = path.join(mkdtempSync(path.join(os.tmpdir(), 'wl-dl-')), 'tool-r3.tar');
  writeFileSync(tarFile, b.tar);
  const installed = await run(['install', tarFile], env);
  assert.equal(installed.code, 0, installed.stderr);
  assert.match(installed.stdout, /INSTALLED\s+tool-r3/);

  const status = await run(['status', '--json'], env);
  assert.equal(status.code, 0, status.stderr);
  const s = JSON.parse(status.stdout);
  assert.equal(s.paired, true);
  assert.equal(s.target, r3.target);
  assert.deepEqual(s.slugs, [{slug: 'tool', live: 'tool-r3', releaseNumber: 7, bundleHash: b.bundleHash, keyId: r3.key.keyId, versions: ['tool-r3']}]);

  const ok = await run(['verify', tarFile], env);
  assert.equal(ok.code, 0, ok.stderr);
  const folderOk = await run(['verify', path.join(dataDir, 'versions', 'tool-r3')], env);
  assert.equal(folderOk.code, 0, folderOk.stderr);
  const tampered = Buffer.from(b.tar);
  tampered[tampered.indexOf(Buffer.from('png-bytes'))] = 'q'.charCodeAt(0);
  const badFile = `${tarFile}.bad.tar`;
  writeFileSync(badFile, tampered);
  const bad = await run(['verify', badFile], env);
  assert.equal(bad.code, 1);
  assert.match(bad.stdout + bad.stderr, /project\/files\/aaaa\.png/);
});

test('install refuses a tar whose name is not <slug>-r<n>.tar unless --as names the folder', async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'wl-cli-'));
  const env = {R3_API: r3.origin, DATA_DIR: dataDir};
  await run(['pair', r3.addCode('R3P-CLII-0000-0002')], env);
  const tarFile = path.join(dataDir, 'download.tar');
  writeFileSync(tarFile, makeBundle({key: r3.key, slug: 'x'}).tar);
  const refused = await run(['install', tarFile], env);
  assert.equal(refused.code, 2);
  assert.match(refused.stderr, /--as <slug>-r<n>/);
  const ok = await run(['install', tarFile, '--as', 'x-r1'], env);
  assert.equal(ok.code, 0, ok.stderr);
});

test('unpair-local deletes the secrets and keeps the versions; switch rolls back by number', async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'wl-cli-'));
  const env = {R3_API: r3.origin, DATA_DIR: dataDir};
  await run(['pair', r3.addCode('R3P-CLII-0000-0003')], env);
  for (const n of [1, 2]) {
    const f = path.join(dataDir, `g-r${n}.tar`);
    writeFileSync(f, makeBundle({key: r3.key, slug: 'g', html: `<p>${n}</p>`}).tar);
    assert.equal((await run(['install', f], env)).code, 0);
  }
  const back = await run(['switch', 'g', '1'], env);
  assert.equal(back.code, 0, back.stderr);
  assert.equal(JSON.parse((await run(['status', '--json'], env)).stdout).slugs[0].live, 'g-r1');
  const un = await run(['unpair-local'], env);
  assert.equal(un.code, 0, un.stderr);
  assert.equal(existsSync(path.join(dataDir, 'secrets', 'delivery-token')), false);
  assert.ok(existsSync(path.join(dataDir, 'versions', 'g-r2')));
  assert.equal(JSON.parse((await run(['status', '--json'], env)).stdout).paired, false);
});

test('switch takes the folder name too (switch <slug>-r<n> or switch <slug> <slug>-r<n>); n is the folder number, never the release number', async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'wl-cli-'));
  const env = {R3_API: r3.origin, DATA_DIR: dataDir};
  await run(['pair', r3.addCode('R3P-CLII-0000-0004')], env);
  for (const n of [1, 2]) {
    const f = path.join(dataDir, `h-r${n}.tar`);
    writeFileSync(f, makeBundle({key: r3.key, slug: 'h', releaseNumber: n + 4, html: `<p>${n}</p>`}).tar);
    assert.equal((await run(['install', f], env)).code, 0);
  }
  const live = async () => JSON.parse((await run(['status', '--json'], env)).stdout).slugs[0].live;
  const byFolder = await run(['switch', 'h-r1'], env);
  assert.equal(byFolder.code, 0, byFolder.stderr);
  assert.match(byFolder.stdout, /LIVE \/h\/ → h-r1 \(release 5\)/);
  assert.equal(await live(), 'h-r1');
  const both = await run(['switch', 'h', 'h-r2'], env);
  assert.equal(both.code, 0, both.stderr);
  assert.equal(await live(), 'h-r2');
  const mismatch = await run(['switch', 'h', 'g-r1'], env);
  assert.equal(mismatch.code, 2);
  // A release number that is no folder here: refused, naming the folders there are.
  const release = await run(['switch', 'h', '5'], env);
  assert.equal(release.code, 1);
  assert.match(release.stderr, /h-r5 is not installed.*installed: h-r2, h-r1/s);
  assert.equal(await live(), 'h-r2');
});

test('an unknown command exits 2 with the usage', async () => {
  const r = await run(['frobnicate'], {DATA_DIR: mkdtempSync(path.join(os.tmpdir(), 'wl-cli-'))});
  assert.equal(r.code, 2);
  assert.match(r.stderr, /usage/i);
});

test('pull when not paired exits 1 with a clear message (and calls nothing)', async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'wl-cli-'));
  const before = r3.feedRequests;
  const r = await run(['pull'], {R3_API: r3.origin, DATA_DIR: dataDir});
  assert.equal(r.code, 1);
  assert.match(r.stderr, /NOT PAIRED: make a code in R3 \(Pair a server\) and run r3-whitelabel pair <code>/);
  assert.equal(r3.feedRequests, before);
});

test('pull after an unpair exits 1 and says how to pair again', async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'wl-cli-'));
  const env = {R3_API: r3.origin, DATA_DIR: dataDir};
  assert.equal((await run(['pair', r3.addCode('R3P-CLII-0000-0005')], env)).code, 0);
  assert.equal((await run(['unpair-local'], env)).code, 0);
  const r = await run(['pull'], env);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /UNPAIRED.*r3-whitelabel pair <code>/s);
});

test('status shows the local facts Test server reads: writable, free space, clock, protocol', async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'wl-cli-'));
  const env = {R3_API: r3.origin, DATA_DIR: dataDir};
  await run(['pair', r3.addCode('R3P-CLII-0000-0006')], env);
  const s = JSON.parse((await run(['status', '--json'], env)).stdout);
  assert.equal(s.receiver.writable, true);
  assert.ok(s.receiver.freeBytes > 0);
  assert.equal(s.receiver.protocol, 'r3-receiver/1');
  assert.ok(Date.parse(s.receiver.now) > 0);
  const text = await run(['status'], env);
  assert.match(text.stdout, /^data dir: writable, [0-9,.]+ MB free; clock \S+Z$/m);
});
