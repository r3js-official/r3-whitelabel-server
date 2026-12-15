/**
 * @file The delivered bundle as ONE plain ustar file (CLIENT_DELIVERY.md §5.1, DL-3).
 *
 * R3 stores each delivery as `<deliveriesDir>/<id>.tar` (util/deliveries.js) and serves it at
 * `GET /deliveries/<id>/bundle.tar`; the client's pull script (delivery/pull.js) reads it. Both sides
 * use this file, so no tar binary or package is needed anywhere.
 *
 *  - `tarPack(files)`: regular files only (parents as directory entries), sorted by path, mtime 0,
 *    owner 0:0, files 0644 / dirs 0755: the same bundle always gives the same bytes.
 *  - `tarUnpack(buffer)`: regular files + directories only; refuses (throws by name) an absolute path,
 *    a `..` segment, any other entry type (links, devices, pax / GNU headers), a bad checksum, a
 *    truncated archive and a file named twice. A refused archive unpacks nothing.
 *  - `tarRead(buffer, path)`: one file's bytes (or null), checked the same way.
 *
 * Node builtins only (Buffer). Tests: test/server/delivery/tar.test.js.
 */

const TAG = '[delivery tar]';
const BLOCK = 512;
const SEGMENT = /^[A-Za-z0-9_@+=,-][A-Za-z0-9._@+=,-]*$/;

/** A relative path of plain segments: no leading slash, no `.` / `..`, no empty segment. */
export function assertTarPath(p) {
  if (typeof p !== 'string' || p === '' || p.length > 255 || p.startsWith('/')) throw new Error(`${TAG} refusing path ${JSON.stringify(p)}`);
  for (const s of p.split('/')) {
    if (s === '.' || s === '..' || !SEGMENT.test(s)) throw new Error(`${TAG} refusing path ${JSON.stringify(p)}`);
  }
  return p;
}

function octal(value, width) {
  const text = value.toString(8);
  if (text.length > width - 1) throw new Error(`${TAG} field overflow (${value})`);
  return text.padStart(width - 1, '0') + '\0';
}

function splitName(p) {
  if (Buffer.byteLength(p) <= 100) return {name: p, prefix: ''};
  for (let cut = p.indexOf('/'); cut > 0; cut = p.indexOf('/', cut + 1)) {
    const prefix = p.slice(0, cut);
    const name = p.slice(cut + 1);
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(name) <= 100 && name) return {name, prefix};
  }
  throw new Error(`${TAG} path too long for a ustar entry: ${JSON.stringify(p)}`);
}

function checksum(header) {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += (i >= 148 && i < 156) ? 0x20 : header[i];
  return sum;
}

function header(p, size, type, mode) {
  const h = Buffer.alloc(BLOCK, 0);
  const {name, prefix} = splitName(p);
  h.write(name, 0, 100, 'utf8');
  h.write(octal(mode, 8), 100, 8, 'ascii');
  h.write(octal(0, 8), 108, 8, 'ascii');
  h.write(octal(0, 8), 116, 8, 'ascii');
  h.write(octal(size, 12), 124, 12, 'ascii');
  h.write(octal(0, 12), 136, 12, 'ascii');
  h.write(type, 156, 1, 'ascii');
  h.write('ustar\0', 257, 6, 'ascii');
  h.write('00', 263, 2, 'ascii');
  h.write(prefix, 345, 155, 'utf8');
  h.write(checksum(h).toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return h;
}

/**
 * @param {{path: string, content: Buffer}[]} files
 * @returns {Buffer}
 */
export function tarPack(files) {
  if (!Array.isArray(files)) throw new Error(`${TAG} tarPack takes a list of files`);
  const seen = new Set();
  for (const f of files) {
    assertTarPath(f && f.path);
    if (!Buffer.isBuffer(f.content)) throw new Error(`${TAG} ${f.path}: content must be a Buffer`);
    if (seen.has(f.path)) throw new Error(`${TAG} ${f.path} is named twice`);
    seen.add(f.path);
  }
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const blocks = [];
  const dirs = new Set();
  for (const {path: p, content} of sorted) {
    const parts = p.split('/');
    for (let i = 1; i < parts.length; i++) {
      const dir = `${parts.slice(0, i).join('/')}/`;
      if (dirs.has(dir)) continue;
      dirs.add(dir);
      blocks.push(header(dir, 0, '5', 0o755));
    }
    blocks.push(header(p, content.length, '0', 0o644), content);
    const pad = (BLOCK - (content.length % BLOCK)) % BLOCK;
    if (pad) blocks.push(Buffer.alloc(pad, 0));
  }
  blocks.push(Buffer.alloc(BLOCK * 2, 0));
  return Buffer.concat(blocks);
}

const cstr = (buf, start, len) => {
  const slice = buf.subarray(start, start + len);
  const end = slice.indexOf(0);
  return slice.subarray(0, end === -1 ? len : end).toString('utf8');
};

/** Every entry, checked; `onFile(path, bytes)` per regular file. */
function walk(buffer, onFile) {
  if (!Buffer.isBuffer(buffer)) throw new Error(`${TAG} a tar is a Buffer`);
  const names = new Set();
  let at = 0;
  for (;;) {
    if (at + BLOCK > buffer.length) throw new Error(`${TAG} the archive is truncated (it ends at byte ${buffer.length} without its end blocks)`);
    const h = buffer.subarray(at, at + BLOCK);
    if (h.every((b) => b === 0)) return;
    const stored = parseInt(cstr(h, 148, 8).trim() || 'x', 8);
    if (!Number.isInteger(stored) || stored !== checksum(h)) throw new Error(`${TAG} bad header checksum at byte ${at}`);
    if (cstr(h, 257, 6) !== 'ustar') throw new Error(`${TAG} not a ustar entry at byte ${at}`);
    const type = String.fromCharCode(h[156] || 0x30);
    const name = cstr(h, 0, 100);
    const prefix = cstr(h, 345, 155);
    const full = prefix ? `${prefix}/${name}` : name;
    const size = parseInt(cstr(h, 124, 12).trim() || '0', 8);
    if (!Number.isInteger(size) || size < 0) throw new Error(`${TAG} bad size at byte ${at}`);
    if (type !== '0' && type !== '5') throw new Error(`${TAG} refusing entry ${JSON.stringify(full)} of type ${type} (only files and directories)`);
    const p = type === '5' ? full.replace(/\/$/, '') : full;
    assertTarPath(p);
    const dataStart = at + BLOCK;
    const dataEnd = dataStart + size;
    if (dataEnd > buffer.length) throw new Error(`${TAG} the archive is truncated inside ${JSON.stringify(p)}`);
    if (type === '0') {
      if (names.has(p)) throw new Error(`${TAG} ${p} is in the archive twice`);
      names.add(p);
      onFile(p, buffer.subarray(dataStart, dataEnd));
    }
    at = dataStart + Math.ceil(size / BLOCK) * BLOCK;
  }
}

/** @returns {{path: string, content: Buffer}[]} the regular files, in archive order */
export function tarUnpack(buffer) {
  const out = [];
  walk(buffer, (p, bytes) => out.push({path: p, content: Buffer.from(bytes)}));
  return out;
}

/** One file's bytes, or null; the whole archive is still checked. */
export function tarRead(buffer, wanted) {
  let found = null;
  walk(buffer, (p, bytes) => { if (p === wanted) found = Buffer.from(bytes); });
  return found;
}
