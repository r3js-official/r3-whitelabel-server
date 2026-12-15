#!/usr/bin/env node
/**
 * @file The client's pull script (CLIENT_DELIVERY.md §5.1, DL-3): `@r3js/lib-r3/delivery/pull.js`.
 * No R3 cli, no R3 account, no other package: Node 20+ and this file's two siblings (tar.js,
 * bundleIntegrity.js) and deliveryAuth.js.
 *
 *   R3_DELIVERY_TOKEN=r3dlv_… node node_modules/@r3js/lib-r3/src/server/delivery/pull.js \
 *     --api https://api.r3js.org --target <target> --root /srv/games --pin <R3 key id>[,<key id>]
 *
 * One run:
 *   1. R3's public keys: GET <api>/.well-known/r3-export-keys.json; only the entries whose id is
 *      PINNED (--pin) are trusted, each re-hashed (bundleIntegrity.js trustedKeysFromList).
 *   2. The feed: GET <api>/deliveries/<target>?after=<cursor> with `Authorization: Bearer <token>`,
 *      oldest first, until `hasMore` is false; the page's `nextCursor` is kept in <root>/.r3-delivery-cursor.json and moves only past a page
 *      whose every item was installed (or was already there), so a failed item is tried again next run.
 *   3. Per delivery, into <root>/<folder> (folder = <slug>-r<n>, n = the target's delivery number):
 *      - the folder exists with the SAME bundle hash: nothing to do but report it installed;
 *      - the folder exists with ANOTHER bundle: refused, never overwritten;
 *      - else: download the signed link (200, the exact tar), check its size, unpack in memory,
 *        verify every file + R3's signature by a pinned key, write <folder>.partial (a leftover one is
 *        removed first) with HANDOFF.md + DELIVERY.json beside the bundle, rename to <folder>, then
 *        POST <api>/deliveries/<id>/installed {bundleHash}.
 *   Exit 0 when nothing failed; 1 otherwise (each failure printed by name); 2 on a bad command line.
 *
 * Also exported: `verifyWebhookSignature` (the `R3-Signature` check for the client's webhook
 * receiver) and `verifyBundleIntegrity` / `trustedKeysFromList`.
 *
 * Tests: test/server/delivery/pull.test.js (end to end against a running delivery api).
 */
import {existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

import {tarUnpack} from './tar.js';
import {verifyBundleIntegrity, trustedKeysFromList, bundleHashOf, MANIFEST_FILE, DELIVERY_RECORD_FILES} from './bundleIntegrity.js';
import {verifyWebhookSignature} from './deliveryAuth.js';

export {verifyWebhookSignature, verifyBundleIntegrity, trustedKeysFromList};

export const CURSOR_FILE = '.r3-delivery-cursor.json';
const FOLDER = /^[a-z0-9][a-z0-9-]{0,62}-r[1-9][0-9]{0,5}$/;
const TARGET = /^[a-z][a-z0-9-]{1,63}$/;
const KEY_ID = /^[0-9a-f]{64}$/;
const TAG = '[r3 pull]';

/** argv + env → the run's options. The token comes ONLY from R3_DELIVERY_TOKEN (never argv: ps shows argv). */
export function parsePullArgs(argv, env) {
  const known = ['--api', '--target', '--root', '--pin'];
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!known.includes(argv[i])) throw new Error(`${TAG} unknown option ${argv[i]} (the token is read from R3_DELIVERY_TOKEN, never argv)`);
    if (argv[i + 1] === undefined) throw new Error(`${TAG} ${argv[i]} needs a value`);
    out[argv[i].slice(2)] = argv[i + 1];
  }
  let api;
  try { api = new URL(out.api); } catch { throw new Error(`${TAG} --api must be R3's api origin, e.g. https://api.r3js.org`); }
  if (api.protocol !== 'https:') throw new Error(`${TAG} --api must be https`);
  if (!TARGET.test(out.target || '')) throw new Error(`${TAG} --target must be the export target's name`);
  if (!out.root || !path.isAbsolute(out.root)) throw new Error(`${TAG} --root must be an absolute folder`);
  if (!out.pin) throw new Error(`${TAG} --pin <R3 key id>[,<id>] is required: the key ids you trust`);
  const pinnedKeyIds = out.pin.split(',').map((s) => s.trim()).filter(Boolean);
  if (!pinnedKeyIds.length || !pinnedKeyIds.every((k) => KEY_ID.test(k))) throw new Error(`${TAG} --pin takes sha256 key ids (64 hex)`);
  const token = env.R3_DELIVERY_TOKEN;
  if (typeof token !== 'string' || !/^r3dlv_[A-Za-z0-9_-]{43}$/.test(token)) throw new Error(`${TAG} set R3_DELIVERY_TOKEN to the target's delivery token (r3dlv_…)`);
  return {api: api.origin, target: out.target, root: out.root, pinnedKeyIds, token};
}

async function getJson(fetchFn, url, headers, what) {
  const res = await fetchFn(url, {headers, redirect: 'error'});
  const text = await res.text();
  if (res.status !== 200) {
    let code = '';
    try { code = JSON.parse(text).code || ''; } catch { /* not JSON: the status says it */ }
    throw new Error(`${TAG} ${what} answered ${res.status}${code ? ` ${code}` : ''}`);
  }
  return JSON.parse(text);
}

function folderBundleHash(dir) {
  const file = path.join(dir, MANIFEST_FILE);
  if (!existsSync(file)) return null;
  return bundleHashOf(JSON.parse(readFileSync(file, 'utf8')));
}

/**
 * @param {{api: string, target: string, token: string, root: string, pinnedKeyIds: string[],
 *   keyList?: object, fetch?: Function, log?: Function, pageSize?: number}} args
 * @returns {Promise<{installed: object[], alreadyThere: object[], failed: object[]}>}
 */
export async function pullDeliveries({api, target, token, root, pinnedKeyIds, keyList = null, fetch: fetchFn = globalThis.fetch, log = (l) => console.log(l), pageSize = 20}) {
  const auth = {authorization: `Bearer ${token}`};
  const list = keyList || await getJson(fetchFn, `${api}/.well-known/r3-export-keys.json`, {}, 'the key list');
  const trustedKeys = trustedKeysFromList(list, pinnedKeyIds);
  mkdirSync(root, {recursive: true});
  const cursorFile = path.join(root, CURSOR_FILE);
  let after = existsSync(cursorFile) ? JSON.parse(readFileSync(cursorFile, 'utf8')).after : null;
  const out = {installed: [], alreadyThere: [], failed: []};

  const reportInstalled = async (d) => {
    const res = await fetchFn(`${api}/deliveries/${d.id}/installed`, {method: 'POST', headers: {...auth, 'content-type': 'application/json'}, body: JSON.stringify({bundleHash: d.bundleHash}), redirect: 'error'});
    if (res.status !== 200) throw new Error(`reporting installed answered ${res.status}`);
  };

  for (;;) {
    const page = await getJson(fetchFn, `${api}/deliveries/${target}?limit=${pageSize}${after ? `&after=${encodeURIComponent(after)}` : ''}`, auth, 'the feed');
    let pageOk = true;
    for (const d of page.deliveries) {
      try {
        if (!FOLDER.test(d.folder || '')) throw new Error(`the feed names folder ${JSON.stringify(d.folder)}`);
        const dir = path.join(root, d.folder);
        if (existsSync(dir)) {
          const held = folderBundleHash(dir);
          if (held !== d.bundleHash) throw new Error(`${d.folder} already exists and holds another bundle (${held ? held.slice(0, 12) : 'no manifest'}…): not overwritten`);
          if (!d.installedAt) await reportInstalled(d);
          out.alreadyThere.push({id: d.id, folder: d.folder});
          continue;
        }
        const res = await fetchFn(d.url, {redirect: 'error'});
        if (res.status !== 200) throw new Error(`the download answered ${res.status}`);
        const tar = Buffer.from(await res.arrayBuffer());
        if (tar.length !== d.sizeBytes) throw new Error(`downloaded ${tar.length} bytes, the feed says ${d.sizeBytes}`);
        const files = new Map(tarUnpack(tar).map((f) => [f.path, f.content]));
        const check = verifyBundleIntegrity({files, trustedKeys});
        if (check.problems.length) throw new Error(`the bundle does not verify${check.code ? ` (${check.code})` : ''}: ${check.problems.slice(0, 5).join('; ')}`);
        if (check.bundleHash !== d.bundleHash) throw new Error(`the bundle hashes to ${check.bundleHash}, the feed says ${d.bundleHash}`);
        for (const name of DELIVERY_RECORD_FILES) {
          if (files.has(name)) throw new Error(`the tar carries ${name}, which only sits beside a bundle`);
          if (typeof (d.records && d.records[name]) !== 'string') throw new Error(`the feed item has no ${name}`);
        }
        const partial = `${dir}.partial`;
        rmSync(partial, {recursive: true, force: true});
        for (const [p, bytes] of files) {
          const at = path.join(partial, p);
          if (!at.startsWith(`${partial}${path.sep}`)) throw new Error(`refusing ${p}`);
          mkdirSync(path.dirname(at), {recursive: true});
          writeFileSync(at, bytes);
        }
        for (const name of DELIVERY_RECORD_FILES) writeFileSync(path.join(partial, name), d.records[name]);
        renameSync(partial, dir);
        await reportInstalled(d);
        out.installed.push({id: d.id, folder: d.folder, releaseNumber: d.releaseNumber, bundleHash: d.bundleHash});
        log(`INSTALLED  ${d.folder}  release ${d.releaseNumber}  ${d.bundleHash.slice(0, 12)}…  key ${check.keyId.slice(0, 12)}…`);
      } catch (error) {
        pageOk = false;
        rmSync(path.join(root, `${d.folder}.partial`), {recursive: true, force: true});
        out.failed.push({id: d.id, folder: d.folder, error: error.message});
        log(`FAILED     ${d.folder}: ${error.message}`);
      }
    }
    if (!pageOk) break;
    if (page.nextCursor) {
      after = page.nextCursor;
      writeFileSync(cursorFile, `${JSON.stringify({target, after})}\n`);
    }
    if (!page.hasMore) break;
  }
  return out;
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  let args;
  try {
    args = parsePullArgs(process.argv.slice(2), process.env);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(2);
  }
  pullDeliveries(args).then((out) => {
    process.stdout.write(`${out.installed.length} installed, ${out.alreadyThere.length} already there, ${out.failed.length} failed\n`);
    process.exitCode = out.failed.length ? 1 : 0;
  }).catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
