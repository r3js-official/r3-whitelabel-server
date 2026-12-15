/**
 * Serving a live bundle. Only the files the bundle's manifest lists (plus manifest.json and
 * signature.json) are ever served, so nothing else on disk (HANDOFF.md, DELIVERY.json, state,
 * secrets) is reachable, whatever the URL says.
 *
 * Headers come from the bundle, never guessed:
 *   Content-Security-Policy: connect-src <bundle.network.connectSrc, or 'self' when absent>;
 *     style-src <bundle.network.styleSrc> (only when the manifest carries it)
 *   project/files/*: public, max-age=31536000, immutable (content-addressed); everything else no-cache
 *   ETag: the file's sha256 from the manifest
 */
import {createReadStream, readFileSync, realpathSync, statSync} from 'node:fs';
import path from 'node:path';

import {MANIFEST_FILE, SIGNATURE_FILE} from '../vendor/r3-delivery/bundleIntegrity.js';

const MIME = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8', '.xml': 'application/xml',
  '.wasm': 'application/wasm',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.avif': 'image/avif', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.bmp': 'image/bmp',
  '.hdr': 'application/octet-stream', '.exr': 'image/x-exr', '.ktx2': 'image/ktx2',
  '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.flac': 'audio/flac', '.aac': 'audio/aac',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.ogv': 'video/ogg',
  '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json', '.bin': 'application/octet-stream',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
};
export const mimeOf = (p) => MIME[path.extname(p).toLowerCase()] || 'application/octet-stream';

/** realpath of a version folder → {files: Map<path, {sha256, bytes}>, entry, csp}; a folder never changes once installed. */
const cache = new Map();

function bundleOf(realDir) {
  if (cache.has(realDir)) return cache.get(realDir);
  const manifestText = readFileSync(path.join(realDir, MANIFEST_FILE), 'utf8');
  const manifest = JSON.parse(manifestText);
  const b = manifest.bundle;
  const files = new Map(b.files.map((f) => [f.path, {sha256: f.sha256, bytes: f.bytes}]));
  files.set(MANIFEST_FILE, {sha256: null, bytes: Buffer.byteLength(manifestText)});
  files.set(SIGNATURE_FILE, {sha256: null, bytes: null});
  const network = b.network || {};
  const csp = [
    // No connectSrc in the manifest: the page talks to nobody outside the bundle, so same origin only.
    `connect-src ${typeof network.connectSrc === 'string' ? network.connectSrc : "'self'"}`,
    typeof network.styleSrc === 'string' ? `style-src ${network.styleSrc}` : null,
  ].filter(Boolean).join('; ');
  const out = {files, entry: typeof b.entry === 'string' ? b.entry : 'index.html', csp};
  if (cache.size > 200) cache.clear();
  cache.set(realDir, out);
  return out;
}

/** The live folder of a slug, resolved once per request (a switch mid-request does not affect it). */
export function resolveLive(liveDir, slug) {
  try {
    return realpathSync(path.join(liveDir, slug));
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

/** Decoded bundle path from the URL remainder, or null when it cannot be a bundle path. */
export function bundlePath(rest) {
  let p;
  try { p = decodeURIComponent(rest); } catch { return null; }
  if (p.includes('\0') || p.includes('\\')) return null;
  if (p.split('/').some((s) => s === '..' || s === '.')) return null;
  return p;
}

/**
 * Serve `rest` ('' = the entry) from the live folder `realDir`. Returns false when the path is not
 * a file of this bundle (the caller answers 404).
 */
export function serveBundleFile({req, res, realDir, rest}) {
  const bundle = bundleOf(realDir);
  const p = rest === '' ? bundle.entry : bundlePath(rest);
  if (p === null || !bundle.files.has(p)) return false;
  const file = path.join(realDir, p);
  let st;
  try { st = statSync(file); } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  if (!st.isFile()) return false;
  const meta = bundle.files.get(p);
  const headers = {
    'content-type': mimeOf(p),
    'content-length': st.size,
    'cache-control': p.startsWith('project/files/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    'x-content-type-options': 'nosniff',
  };
  if (bundle.csp) headers['content-security-policy'] = bundle.csp;
  if (meta.sha256) {
    headers.etag = `"${meta.sha256}"`;
    if (req.headers['if-none-match'] === headers.etag) {
      delete headers['content-length'];
      res.writeHead(304, headers);
      res.end();
      return true;
    }
  }
  res.writeHead(200, headers);
  if (req.method === 'HEAD') { res.end(); return true; }
  createReadStream(file).on('error', (error) => res.destroy(error)).pipe(res);
  return true;
}
