/**
 * Version folders and the live switch.
 *
 *  - A delivery is installed as DATA_DIR/versions/<slug>-r<n>/ (n = the delivery number R3 gives this
 *    receiver's target) and is never overwritten.
 *  - Switch: `live/.<slug>.tmp` → `../versions/<folder>` (a relative symlink), then rename it over
 *    `live/<slug>`. rename(2) is atomic: a request sees the old folder or the new one, never neither.
 *  - Only a NEW delivery with a higher n switches automatically; `r3-whitelabel switch <slug> <n>` is
 *    the rollback, and it stays until a newer delivery arrives.
 *  - Retention (KEEP_VERSIONS) runs only right after a newer version switched live: it keeps the
 *    newest KEEP folders of that slug and the live one, and deletes only older ones.
 */
import {existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync, statSync} from 'node:fs';
import path from 'node:path';

import {tarUnpack} from './vendor/r3-delivery/tar.js';
import {verifyBundleIntegrity, bundleHashOf, MANIFEST_FILE, DELIVERY_RECORD_FILES} from './vendor/r3-delivery/bundleIntegrity.js';

const FOLDER = /^([a-z0-9][a-z0-9-]{0,62})-r([1-9][0-9]{0,5})$/;
const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** `<slug>-r<n>` → {slug, n}, or null. */
export function parseFolder(folder) {
  const m = FOLDER.exec(folder || '');
  return m ? {slug: m[1], n: Number(m[2])} : null;
}

const versionsDir = (dataDir) => path.join(dataDir, 'versions');
const liveDir = (dataDir) => path.join(dataDir, 'live');

/** The folder live/<slug> points at, or null when the slug has no live link. */
export function liveFolder(dataDir, slug) {
  const link = path.join(liveDir(dataDir), slug);
  let st;
  try { st = lstatSync(link); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!st.isSymbolicLink()) throw new Error(`${link} is not a symlink: it was changed by hand; move it away`);
  return path.basename(readlinkSync(link));
}

/** slug → installed folders, newest first. */
export function listVersions(dataDir) {
  const out = new Map();
  if (!existsSync(versionsDir(dataDir))) return out;
  for (const name of readdirSync(versionsDir(dataDir))) {
    const parsed = parseFolder(name);
    if (!parsed || !statSync(path.join(versionsDir(dataDir), name)).isDirectory()) continue;
    if (!out.has(parsed.slug)) out.set(parsed.slug, []);
    out.get(parsed.slug).push({folder: name, n: parsed.n});
  }
  for (const list of out.values()) list.sort((a, b) => b.n - a.n);
  return out;
}

export function switchLive({dataDir, slug, folder}) {
  if (!SLUG.test(slug || '')) throw new Error(`${JSON.stringify(slug)} is not a slug`);
  const parsed = parseFolder(folder);
  if (!parsed || parsed.slug !== slug) throw new Error(`${folder} is not a version of ${slug}`);
  if (!existsSync(path.join(versionsDir(dataDir), folder, MANIFEST_FILE))) throw new Error(`${folder} is not installed (no ${path.join('versions', folder, MANIFEST_FILE)})`);
  mkdirSync(liveDir(dataDir), {recursive: true});
  const tmp = path.join(liveDir(dataDir), `.${slug}.tmp`);
  rmSync(tmp, {force: true});
  symlinkSync(path.join('..', 'versions', folder), tmp);
  renameSync(tmp, path.join(liveDir(dataDir), slug));
}

function prune({dataDir, slug, keepVersions, log}) {
  if (keepVersions === Infinity) return [];
  const live = liveFolder(dataDir, slug);
  const liveN = live ? parseFolder(live).n : Infinity;
  const list = listVersions(dataDir).get(slug) || [];
  const keep = new Set(list.slice(0, keepVersions).map((v) => v.folder));
  if (live) keep.add(live);
  const removed = [];
  for (const v of list) {
    if (keep.has(v.folder) || v.n >= liveN) continue;
    rmSync(path.join(versionsDir(dataDir), v.folder), {recursive: true, force: true});
    removed.push(v.folder);
  }
  if (removed.length) log(`PRUNED     ${removed.join(', ')} (KEEP_VERSIONS=${keepVersions})`);
  return removed;
}

/**
 * After an install run: for each slug among the newly installed folders, switch to its highest n
 * when that is newer than what is live; and give every slug with no live link its newest folder
 * (a crash between install and switch). Then prune the slugs that switched.
 * @returns {{slug: string, folder: string}[]} the switches made
 */
export function applyInstalled({dataDir, folders, keepVersions, log = () => {}}) {
  const best = new Map();
  for (const f of folders) {
    const p = parseFolder(f);
    if (!p) throw new Error(`${f} is not a <slug>-r<n> folder`);
    if (!best.has(p.slug) || best.get(p.slug).n < p.n) best.set(p.slug, {folder: f, n: p.n});
  }
  for (const [slug, list] of listVersions(dataDir)) {
    if (!best.has(slug) && liveFolder(dataDir, slug) === null) best.set(slug, list[0]);
  }
  const switched = [];
  for (const [slug, {folder, n}] of best) {
    const live = liveFolder(dataDir, slug);
    if (live !== null && parseFolder(live).n >= n) continue;
    switchLive({dataDir, slug, folder});
    log(`LIVE       /${slug}/ → ${folder}${live ? ` (was ${live})` : ''}`);
    switched.push({slug, folder});
    prune({dataDir, slug, keepVersions, log});
  }
  return switched;
}

/** Unpack + verify a delivery tar against the trusted keys. Throws only on an unreadable archive. */
export function verifyTar({tar, trustedKeys}) {
  let files;
  try {
    files = new Map(tarUnpack(tar).map((f) => [f.path, f.content]));
  } catch (error) {
    return {problems: [`the archive: ${error.message}`], bundleHash: null, keyId: null, files: null};
  }
  const check = verifyBundleIntegrity({files, trustedKeys});
  return {...check, files};
}

/** Every file under a folder as path → bytes (for `verify <folder>`). */
export function readFolderFiles(dir) {
  const out = new Map();
  const walk = (rel) => {
    for (const entry of readdirSync(path.join(dir, rel), {withFileTypes: true})) {
      const p = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(p);
      else if (entry.isFile()) out.set(p, readFileSync(path.join(dir, p)));
      else throw new Error(`${path.join(dir, p)} is neither a file nor a folder`);
    }
  };
  walk('');
  return out;
}

/**
 * `r3-whitelabel install <tar>`: verify → versions/<folder> (via .partial + rename) → switch.
 * The same folder with the same bundle: nothing to do. With another bundle: refused.
 * @returns {{folder: string, bundleHash: string, keyId: string, installed: boolean, switched: object[]}}
 */
export function installTar({dataDir, tar, folder, trustedKeys, keepVersions, log = () => {}}) {
  if (!parseFolder(folder)) throw new Error(`${JSON.stringify(folder)} is not a <slug>-r<n> folder name`);
  const check = verifyTar({tar, trustedKeys});
  if (check.problems.length) throw new Error(`the bundle does not verify${check.code ? ` (${check.code})` : ''}: ${check.problems.slice(0, 5).join('; ')}`);
  for (const name of DELIVERY_RECORD_FILES) {
    if (check.files.has(name)) throw new Error(`the tar carries ${name}, which only sits beside a bundle`);
  }
  const dir = path.join(versionsDir(dataDir), folder);
  let installed = false;
  if (existsSync(dir)) {
    const manifestFile = path.join(dir, MANIFEST_FILE);
    const held = existsSync(manifestFile) ? bundleHashOf(JSON.parse(readFileSync(manifestFile, 'utf8'))) : null;
    if (held !== check.bundleHash) throw new Error(`${folder} already exists and holds another bundle (${held ? held.slice(0, 12) : 'no manifest'}…): not overwritten`);
  } else {
    const partial = `${dir}.partial`;
    rmSync(partial, {recursive: true, force: true});
    try {
      for (const [p, bytes] of check.files) {
        const at = path.join(partial, p);
        if (!at.startsWith(`${partial}${path.sep}`)) throw new Error(`refusing ${p}`);
        mkdirSync(path.dirname(at), {recursive: true});
        writeFileSync(at, bytes);
      }
      renameSync(partial, dir);
    } catch (error) {
      rmSync(partial, {recursive: true, force: true});
      throw error;
    }
    installed = true;
    log(`INSTALLED  ${folder}  ${check.bundleHash.slice(0, 12)}…  key ${check.keyId.slice(0, 12)}…`);
  }
  const switched = applyInstalled({dataDir, folders: [folder], keepVersions, log});
  return {folder, bundleHash: check.bundleHash, keyId: check.keyId, installed, switched};
}
