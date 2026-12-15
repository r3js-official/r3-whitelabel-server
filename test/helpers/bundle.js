/**
 * Builds a real, signed delivery bundle (the bytes R3's exporter produces, reduced to what the
 * receiver checks): manifest r3-release-export/1, signature r3-release-export-signature/2 by an
 * Ed25519 key, packed with the vendored tar.js. Test-only.
 */
import crypto from 'node:crypto';

import {tarPack} from '../../src/vendor/r3-delivery/tar.js';
import {bundleHashOf, exportKeyIdOf, sha256Hex} from '../../src/vendor/r3-delivery/bundleIntegrity.js';

export function newKey() {
  const {publicKey, privateKey} = crypto.generateKeyPairSync('ed25519');
  return {publicKey, privateKey, keyId: exportKeyIdOf(publicKey), publicKeyPem: publicKey.export({type: 'spki', format: 'pem'})};
}

export function keyList(...keys) {
  return {format: 'r3-export-keys/1', keys: keys.map((k) => ({keyId: k.keyId, alg: 'Ed25519', publicKeyPem: k.publicKeyPem, env: 'test', status: 'active', since: '2026-12-01'}))};
}

/**
 * @returns {{tar: Buffer, bundleHash: string, manifest: object, files: Map<string, Buffer>}}
 */
export function makeBundle({key, slug = 'game', releaseNumber = 1, html = `<!doctype html><title>${slug}</title><script src="r3.js"></script>`, network = {origins: [], styleSrc: "'self' 'sha256-abc='"}, extraFiles = []}) {
  const content = [
    {path: 'index.html', bytes: Buffer.from(html)},
    {path: 'r3.js', bytes: Buffer.from(`console.log(${JSON.stringify(slug)});`)},
    {path: 'project/files/aaaa.png', bytes: Buffer.from('png-bytes')},
    ...extraFiles,
  ];
  const listed = content.map(({path, bytes}) => ({path, sha256: sha256Hex(bytes), bytes: bytes.length})).sort((a, b) => (a.path < b.path ? -1 : 1));
  const manifest = {
    format: 'r3-release-export/1',
    bundle: {
      format: 'r3-release-export/1',
      release: {id: crypto.randomUUID(), projectId: crypto.randomUUID(), number: releaseNumber, name: slug, environment: 'test'},
      brand: 'none',
      entry: 'index.html',
      engine: {package: '@r3js/lib-r3', version: '0.0.0', file: 'r3.js', sha256: listed.find((f) => f.path === 'r3.js').sha256},
      shell: {package: 'shell', version: '0.0.0', brand: 'none'},
      network,
      contracts: [],
      target: null,
      pictures: {preview: null, thumbnail: null},
      files: listed,
    },
    provenance: {slug},
  };
  const bundleHash = bundleHashOf(manifest);
  const sig = crypto.sign(null, Buffer.from(`r3-release-export-signature/2\nr3\n${bundleHash}`, 'utf8'), key.privateKey).toString('base64');
  const signature = {format: 'r3-release-export-signature/2', bundleHash, signatures: [{by: 'r3', alg: 'Ed25519', keyId: key.keyId, sig}]};
  const files = new Map(content.map(({path, bytes}) => [path, bytes]));
  files.set('manifest.json', Buffer.from(JSON.stringify(manifest, null, 2)));
  files.set('signature.json', Buffer.from(JSON.stringify(signature, null, 2)));
  const tar = tarPack([...files].map(([path, c]) => ({path, content: c})));
  return {tar, bundleHash, manifest, files};
}
