/**
 * GET /_r3/caddy-ask?domain=<host>: Caddy's on-demand TLS `ask` check. 200 only for DOMAIN and the
 * hosts in DOMAINS, so nobody can make Caddy request certificates for names you did not configure.
 */
export function allowedHosts(config) {
  return new Set([...(config.domain ? [config.domain] : []), ...config.domains.keys()]);
}

export function handleCaddyAsk({res, url, config}) {
  const domain = (url.searchParams.get('domain') || '').trim().toLowerCase();
  const ok = domain !== '' && allowedHosts(config).has(domain);
  res.writeHead(ok ? 200 : 404, {'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store'});
  res.end(ok ? 'ok' : '');
}
