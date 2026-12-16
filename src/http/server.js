/**
 * The receiver's HTTP server.
 *
 *   GET  /<slug>/…              the live bundle of <slug> (any host)
 *   GET  /…  on a DOMAINS host  that host's slug at /   (/_r3 stays the receiver's)
 *   GET  /_r3/health            {ok: true, version, protocol, paired, target|null}  public, nothing else
 *   GET  /_r3/selftest          R3-Signature over "<t>." checked → 200 receiverStatus(), else 401
 *   POST /_r3/webhook           R3-Signature checked → 204 + an immediate pull, else 401
 *   GET  /_r3/caddy-ask?domain= 200 for DOMAIN / DOMAINS hosts, else 404
 *   /_r3/<name>                 a plugin's (src/plugins), else 404 (`rooms` is reserved)
 *   anything else               404 with an empty body (no listing: white label)
 *
 * An error while answering one request is logged and answered 500; it never stops the server.
 */
import http from 'node:http';

import {plugins as defaultPlugins} from '../plugins/index.js';
import {resolveLive, serveBundleFile} from './static.js';
import {handleWebhook} from './webhook.js';
import {handleSelftest} from './selftest.js';
import {PROTOCOL} from '../version.js';
import {handleCaddyAsk} from './caddyAsk.js';

const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;

const empty = (res, status, headers = {}) => { res.writeHead(status, {'content-length': 0, ...headers}); res.end(); };

export function createReceiverServer({config, store, poller, version, log, plugins = defaultPlugins}) {
  const pluginFor = (name, kind) => plugins.find((p) => p.name === name && typeof p[kind] === 'function') || null;

  function handleR3(req, res, name, url) {
    if (name === 'health') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return empty(res, 405);
      const paired = store.isPaired();
      const body = JSON.stringify({ok: true, version, protocol: PROTOCOL, paired, target: paired ? store.readState().target : null});
      res.writeHead(200, {'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store'});
      return res.end(req.method === 'HEAD' ? undefined : body);
    }
    if (name === 'webhook') {
      if (req.method !== 'POST') return empty(res, 405);
      return handleWebhook({req, res, store, poller, log});
    }
    if (name === 'selftest') {
      if (req.method !== 'GET') return empty(res, 405, {allow: 'GET'});
      return handleSelftest({req, res, store, version, log});
    }
    if (name === 'caddy-ask') return handleCaddyAsk({res, url, config});
    const plugin = pluginFor(name, 'handleRequest');
    if (plugin) return plugin.handleRequest(req, res, {config, store, log});
    return empty(res, 404);
  }

  function handle(req, res) {
    const raw = (req.url || '/').split('?')[0];
    const url = new URL(req.url || '/', 'http://receiver.local');
    if (raw === '/_r3' || raw.startsWith('/_r3/')) return handleR3(req, res, raw.slice(5).split('/')[0], url);
    if (req.method !== 'GET' && req.method !== 'HEAD') return empty(res, 405, {allow: 'GET, HEAD'});

    const host = String(req.headers.host || '').toLowerCase().replace(/:[0-9]+$/, '');
    const mapped = config.domains.get(host);
    if (mapped) {
      const realDir = resolveLive(store.liveDir, mapped);
      if (realDir && serveBundleFile({req, res, realDir, rest: raw.slice(1)})) return undefined;
    }
    const m = /^\/([^/]+)(\/.*)?$/.exec(raw);
    if (!m || !SLUG.test(m[1])) return empty(res, 404);
    const realDir = resolveLive(store.liveDir, m[1]);
    if (!realDir) return empty(res, 404);
    if (m[2] === undefined) return empty(res, 301, {location: `/${m[1]}/`});
    if (!serveBundleFile({req, res, realDir, rest: m[2].slice(1)})) return empty(res, 404);
    return undefined;
  }

  const server = http.createServer((req, res) => {
    try {
      handle(req, res);
    } catch (error) {
      log.error(`HTTP ${req.method} ${(req.url || '').split('?')[0]}: ${error.stack || error.message}`);
      if (!res.headersSent) empty(res, 500);
      else res.destroy();
    }
  });

  server.on('upgrade', (req, socket, head) => {
    const raw = (req.url || '/').split('?')[0];
    const plugin = raw.startsWith('/_r3/') ? pluginFor(raw.slice(5).split('/')[0], 'handleUpgrade') : null;
    if (plugin) return plugin.handleUpgrade(req, socket, head, {config, store, log});
    socket.end('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
    return undefined;
  });
  return server;
}
