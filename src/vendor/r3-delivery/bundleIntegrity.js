/**
 * @file A delivered bundle's integrity + R3's signature, checked against PINNED key ids
 * (CLIENT_DELIVERY.md §5.1, §6.3, DL-3). Used by the client's pull script (delivery/pull.js) before it
 * installs anything, and by R3 when it stores a delivery (util/deliveries.js: R3 never offers a bundle
 * the client would refuse).
 *
 * The rules are release:verify's (cli src/classes/releaseExport.js `verifyBundle`), the subset that
 * proves "these are exactly the bytes R3 signed": manifest format, every listed file present with its
 * size and sha256, no unlisted file (but signature.json, HANDOFF.md, DELIVERY.json), the engine entry,
 * the bundle hash (sha256 of the canonical JSON of `manifest.bundle`), and R3's Ed25519 signature
 * (format r3-release-export-signature/1 or /2) by a key in `trustedKeys`. The export-quality checks
 * (brand scan, style-src, load gate) ran at R3 before delivery and stay in the cli. That both agree on
 * the shared part is pinned by the cli's test/classes/deliveryPull.test.js (signs with the cli, checks
 * here, and the other way round).
 *
 * Node crypto only. Tests: test/server/delivery/bundleIntegrity.test.js.
 */
import crypto from 'node:crypto';

export const RELEASE_EXPORT_FORMAT = 'r3-release-export/1';
export const SIGNATURE_FORMAT_1 = 'r3-release-export-signature/1';
export const SIGNATURE_FORMAT_2 = 'r3-release-export-signature/2';
export const MANIFEST_FILE = 'manifest.json';
export const SIGNATURE_FILE = 'signature.json';
export const DELIVERY_RECORD_FILES = Object.freeze(['HANDOFF.md', 'DELIVERY.json']);
const KEY_ID = /^[0-9a-f]{64}$/;
const TAG = '[bundleIntegrity]';

export const sha256Hex = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

/** JSON with object keys sorted at every level (the cli's and lib-r3 releases.js canonicalJson). */
export function canonicalJson(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? 'null' : canonicalJson(v))).join(',')}]`;
  switch (typeof value) {
    case 'string': return JSON.stringify(value);
    case 'boolean': return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) throw new Error(`${TAG} canonicalJson: ${value} is not a finite number`);
      return JSON.stringify(value);
    case 'object':
      return `{${Object.keys(value).sort().filter((k) => value[k] !== undefined)
        .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
    default:
      throw new Error(`${TAG} canonicalJson: a ${typeof value} cannot be carried`);
  }
}

export function bundleHashOf(manifest) {
  if (!manifest || !manifest.bundle) throw new Error(`${TAG} a manifest without its bundle part`);
  return sha256Hex(Buffer.from(canonicalJson(manifest.bundle), 'utf8'));
}

/** sha256 hex of a public key's DER SPKI: what signature.json and a target's trustedKeyIds name. */
export function exportKeyIdOf(publicKey) {
  return sha256Hex(publicKey.export({type: 'spki', format: 'der'}));
}

/**
 * The keys a client trusts: the entries of R3's published key list
 * (`GET api.<domain>/.well-known/r3-export-keys.json`) whose id is PINNED, each re-hashed (an entry
 * whose key does not hash to its id is refused). Fetching the list is safe because of the pin.
 * @returns {Map<string, KeyObject>}
 */
export function trustedKeysFromList(list, pinnedKeyIds) {
  if (!Array.isArray(pinnedKeyIds) || pinnedKeyIds.length === 0 || !pinnedKeyIds.every((k) => KEY_ID.test(k))) {
    throw new Error(`${TAG} pinned key ids must be a non-empty list of sha256 key ids`);
  }
  if (!list || !Array.isArray(list.keys)) throw new Error(`${TAG} R3's key list must be {keys: [...]}`);
  const out = new Map();
  for (const entry of list.keys) {
    if (!entry || !pinnedKeyIds.includes(entry.keyId)) continue;
    const key = crypto.createPublicKey(entry.publicKeyPem);
    if (key.asymmetricKeyType !== 'ed25519') throw new Error(`${TAG} key ${entry.keyId} is not Ed25519`);
    if (exportKeyIdOf(key) !== entry.keyId) throw new Error(`${TAG} key list entry ${entry.keyId}: its key is not the sha256 it names`);
    out.set(entry.keyId, key);
  }
  if (out.size === 0) throw new Error(`${TAG} R3's key list holds none of the pinned key ids (${pinnedKeyIds.join(', ')})`);
  return out;
}

function readSignature(sig, bundleHash) {
  if (!sig || typeof sig !== 'object') return {problem: 'is not a JSON object'};
  if (sig.bundleHash !== bundleHash) return {problem: `signs bundle ${sig.bundleHash}, the manifest hashes to ${bundleHash}`};
  if (sig.format === SIGNATURE_FORMAT_1) {
    if (sig.algorithm !== 'Ed25519') return {problem: 'is not an Ed25519 signature'};
    return {keyId: sig.publicKeySha256, sig: sig.signature, text: Buffer.from(`${RELEASE_EXPORT_FORMAT}\n${bundleHash}`, 'utf8')};
  }
  if (sig.format === SIGNATURE_FORMAT_2) {
    const r3 = Array.isArray(sig.signatures) ? sig.signatures.filter((e) => e && e.by === 'r3') : [];
    if (r3.length !== 1) return {problem: `must carry exactly one R3 signature (has ${r3.length})`};
    if (r3[0].alg !== 'Ed25519') return {problem: 'R3 signature is not Ed25519'};
    return {keyId: r3[0].keyId, sig: r3[0].sig, text: Buffer.from(`${SIGNATURE_FORMAT_2}\nr3\n${bundleHash}`, 'utf8')};
  }
  return {problem: `has an unknown format ${JSON.stringify(sig.format)}`};
}

/**
 * @param {{files: Map<string, Buffer>, trustedKeys: Map<string, KeyObject>}} args
 * @returns {{bundleHash: ?string, keyId: ?string, signature: 'verified'|'failed', files: number,
 *   manifest: ?object, code: ?string, problems: string[]}}  `code` 'signature_key_not_trusted' when
 *   the only reason is a key that is not pinned
 */
export function verifyBundleIntegrity({files, trustedKeys}) {
  if (!(files instanceof Map)) throw new Error(`${TAG} files must be a Map of path -> Buffer`);
  if (!(trustedKeys instanceof Map) || trustedKeys.size === 0) throw new Error(`${TAG} at least one pinned R3 key is required`);
  const problems = [];
  const fail = (extra = {}) => ({bundleHash: null, keyId: null, signature: 'failed', files: 0, manifest: null, code: null, problems, ...extra});
  let manifest;
  try {
    manifest = JSON.parse(files.get(MANIFEST_FILE).toString('utf8'));
  } catch (error) {
    problems.push(`${MANIFEST_FILE}: cannot be read (${files.has(MANIFEST_FILE) ? error.message : 'missing'})`);
    return fail();
  }
  if (!manifest || manifest.format !== RELEASE_EXPORT_FORMAT || !manifest.bundle || !Array.isArray(manifest.bundle.files)) {
    problems.push(`${MANIFEST_FILE}: not a ${RELEASE_EXPORT_FORMAT} manifest`);
    return fail({manifest});
  }
  const bundleHash = bundleHashOf(manifest);
  const listed = new Map();
  for (const entry of manifest.bundle.files) {
    const p = entry && entry.path;
    if (typeof p !== 'string' || p.startsWith('/') || p.split('/').some((s) => s === '..' || s === '' || s === '.')) {
      problems.push(`${MANIFEST_FILE}: refusing bundle path ${JSON.stringify(p)}`);
      continue;
    }
    listed.set(p, entry);
    const bytes = files.get(p);
    if (!bytes) { problems.push(`${p}: listed in the manifest, missing from the bundle`); continue; }
    if (bytes.length !== entry.bytes) problems.push(`${p}: ${bytes.length} bytes, the manifest says ${entry.bytes}`);
    if (sha256Hex(bytes) !== entry.sha256) problems.push(`${p}: its sha256 is not the manifest's`);
  }
  for (const p of files.keys()) {
    if (p === MANIFEST_FILE || p === SIGNATURE_FILE || DELIVERY_RECORD_FILES.includes(p)) continue;
    if (!listed.has(p)) problems.push(`${p}: in the bundle, not in the manifest`);
  }
  const engine = manifest.bundle.engine;
  if (!engine || !listed.has(engine.file) || listed.get(engine.file).sha256 !== engine.sha256) {
    problems.push(`the engine entry ${JSON.stringify(engine && engine.file)} does not match a listed file`);
  }

  let signature = 'failed';
  let keyId = null;
  let code = null;
  if (!files.has(SIGNATURE_FILE)) {
    problems.push(`${SIGNATURE_FILE}: missing (the bundle is not signed)`);
  } else {
    let sig;
    try { sig = JSON.parse(files.get(SIGNATURE_FILE).toString('utf8')); } catch (error) { problems.push(`${SIGNATURE_FILE}: cannot be read (${error.message})`); }
    if (sig !== undefined) {
      const read = readSignature(sig, bundleHash);
      if (read.problem) {
        problems.push(`${SIGNATURE_FILE}: ${read.problem}`);
      } else {
        keyId = read.keyId;
        const key = trustedKeys.get(read.keyId);
        if (!key) {
          code = 'signature_key_not_trusted';
          problems.push(`${SIGNATURE_FILE}: made with key ${read.keyId}, which is not pinned (pinned: ${[...trustedKeys.keys()].join(', ')})`);
        } else if (typeof read.sig !== 'string' || !crypto.verify(null, read.text, key, Buffer.from(read.sig, 'base64'))) {
          problems.push(`${SIGNATURE_FILE}: the signature does not verify`);
        } else if (problems.length === 0) {
          signature = 'verified';
        }
      }
    }
  }
  return {bundleHash, keyId, signature, files: listed.size, manifest, code, problems};
}
