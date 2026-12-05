import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual } from 'node:crypto';
import { WarehouseClient } from '../warehouse-client/client.js';

const htmlPath = fileURLToPath(new URL('./public/index.html', import.meta.url));
const json = (res, status, value) => { res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(JSON.stringify(value)); };

export function createWarehouseServer(client, { password, trustedProxyHost } = {}) {
  if (trustedProxyHost !== undefined && !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(trustedProxyHost)) throw new Error('Trusted proxy host must be an IPv4 address');
  if (!trustedProxyHost && (typeof password !== 'string' || password.length < 32 || password.includes(':'))) throw new Error('A local password of at least 32 characters is required');
  const expected = password ? Buffer.from(`warehouse:${password}`) : null;
  return http.createServer(async (req, res) => {
    // The trusted proxy mode is only for a loopback server behind authenticated Nginx.
    const host = req.headers.host || '';
    const proxied = trustedProxyHost && (host === trustedProxyHost || host === `${trustedProxyHost}:80`) && ['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
    if (!proxied && !/^(localhost|127\.0\.0\.1|\[::1\]):\d+$/.test(host)) return json(res, 403, { error: 'Forbidden' });
    if (req.headers.origin && req.headers.origin !== `http://${host}`) return json(res, 403, { error: 'Forbidden' });
    const auth = req.headers.authorization || '';
    const provided = auth.startsWith('Basic ') ? Buffer.from(auth.slice(6), 'base64') : Buffer.alloc(0);
    if (!proxied && (!expected || provided.length !== expected.length || !timingSafeEqual(provided, expected))) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Warehouse", charset="UTF-8"', 'Cache-Control': 'no-store' });
      return res.end('Authentication required');
    }
    const url = new URL(req.url, `http://${host}`);
    if (url.search || url.hash) return json(res, 404, { error: 'Not found' });
    try {
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        return res.end(await readFile(htmlPath));
      }
      if (req.method === 'GET' && url.pathname === '/api/pending') return json(res, 200, await client.status());
      if (req.method === 'GET') return json(res, 200, await client.get(url.pathname));
      if (req.method !== 'POST' || !['/api/stock', '/api/bundles', '/api/pending/retry'].includes(url.pathname)) return json(res, 404, { error: 'Not found' });
      if (req.headers.origin !== `http://${host}` || !/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return json(res, 403, { error: 'Forbidden' });
      if (url.pathname === '/api/stock' || url.pathname === '/api/bundles') {
        let raw = '';
        for await (const chunk of req) { raw += chunk; if (raw.length > 4096) return json(res, 413, { error: 'Request too large' }); }
        let data; try { data = JSON.parse(raw); } catch { return json(res, 400, { error: 'Invalid request' }); }
        if (url.pathname === '/api/bundles') data.kind = 'bundle';
        else if (data?.kind === 'bundle') return json(res, 400, { error: 'Invalid stock operation' });
        try { await client.begin(data); } catch (error) {
          if (error.code === 'EEXIST') return json(res, 409, { error: 'A previous operation needs attention' });
          if (error.message === 'Invalid warehouse operation' || error instanceof TypeError) return json(res, 400, { error: 'Invalid warehouse operation' });
          throw error;
        }
      }
      try { return json(res, 200, await client.submitPending()); }
      catch (error) {
        if (['Not enough stock', 'Item unavailable', 'Invalid stock operation', 'Invalid bundle operation'].includes(error.message)) return json(res, 409, { error: error.message });
        return json(res, 503, { error: 'Outcome unknown. Check the pending operation and retry it.' });
      }
    } catch {
      return json(res, 503, { error: 'Service unavailable. Check connection and pending operation.' });
    }
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { WAREHOUSE_WORKER_URL, WAREHOUSE_API_TOKEN, WAREHOUSE_PENDING_FILE } = process.env;
  if (!WAREHOUSE_PENDING_FILE || !WAREHOUSE_PENDING_FILE.startsWith('/')) throw new Error('An absolute WAREHOUSE_PENDING_FILE is required');
  const client = new WarehouseClient({ baseUrl: WAREHOUSE_WORKER_URL, token: WAREHOUSE_API_TOKEN, pendingFile: WAREHOUSE_PENDING_FILE, allowLocalHttp: process.env.WAREHOUSE_ALLOW_LOCAL_HTTP === '1' });
  const port = Number(process.env.PORT || 5050);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid port');
  createWarehouseServer(client, { password: process.env.WAREHOUSE_LOCAL_PASSWORD, trustedProxyHost: process.env.WAREHOUSE_TRUSTED_PROXY_HOST }).listen(port, '127.0.0.1', () => console.log(`Warehouse local UI listening on 127.0.0.1:${port}`));
}
