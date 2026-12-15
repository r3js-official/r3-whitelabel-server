import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync, existsSync} from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const vendorDir = path.join(here, '..', 'src', 'vendor', 'r3-delivery');
const manifest = JSON.parse(readFileSync(path.join(vendorDir, 'VENDOR.json'), 'utf8'));
const sha = (file) => crypto.createHash('sha256').update(readFileSync(file)).digest('hex');

test('the vendored delivery files are exactly the ones VENDOR.json names (no local edits)', () => {
  const onDisk = readdirSync(vendorDir).filter((f) => f.endsWith('.js')).sort();
  assert.deepEqual(onDisk, ['bundleIntegrity.js', 'deliveryAuth.js', 'pull.js', 'tar.js']);
  assert.deepEqual(Object.keys(manifest.files).sort(), onDisk);
  for (const f of onDisk) assert.equal(sha(path.join(vendorDir, f)), manifest.files[f], `${f} differs from VENDOR.json: copy it again from lib-r3, never edit it here`);
});

// In the R3 workspace only (the public repo has no lib-r3 next to it): byte-equal to lib-r3's.
const libR3 = path.join(here, '..', '..', 'lib-r3', 'src', 'server', 'delivery');
test('byte-equal to lib-r3 (R3 workspace only)', {skip: !existsSync(libR3) && 'no lib-r3 beside this repo'}, () => {
  for (const f of Object.keys(manifest.files)) assert.equal(sha(path.join(libR3, f)), manifest.files[f], `${f}: lib-r3 changed; copy it again and update VENDOR.json`);
});
