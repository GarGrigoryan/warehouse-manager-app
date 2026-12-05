import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WarehouseClient } from '../warehouse-client/client.js';
import { createWarehouseServer } from '../warehouse-refactor/server.js';

const dir = await mkdtemp(join(tmpdir(), 'warehouse-package-test-'));
const token = 'synthetic-worker-secret-0123456789';
const password = 'synthetic-local-password-0123456789';
const authorization = `Basic ${Buffer.from(`warehouse:${password}`).toString('base64')}`;
const saved = new Map();
let stock = 5, bundle = null, drop = false, server;
const worker = async (url, options) => {
  assert.equal(options.headers.Authorization, `Bearer ${token}`);
  if (!options.method) return Response.json([]);
  const operation = JSON.parse(options.body);
  let body = saved.get(operation.operation_id);
  if (!body) {
    if (url.endsWith('/api/stock-operations')) {
      stock -= operation.quantity;
      body = {message:'Stock operation processed',quantity:stock};
    } else {
      bundle = operation.quantity_needed;
      body = {message:'Bundle operation processed'};
    }
    saved.set(operation.operation_id,body);
  }
  if (drop) {drop = false; throw new Error('synthetic lost response');}
  return Response.json(body);
};
const pendingFile = join(dir, 'pending.json');
const client = () => new WarehouseClient({baseUrl:'https://synthetic.example',token,pendingFile,fetchImpl:worker});
async function start() {
  server = createWarehouseServer(client(),{password});
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  return `http://127.0.0.1:${server.address().port}`;
}
async function stop() { await new Promise((resolve,reject) => server.close(error => error ? reject(error) : resolve())); }
try {
  let origin = await start();
  const get = async path => { const response=await fetch(origin+path,{headers:{Authorization:authorization}}); return {status:response.status,body:await response.json()}; };
  const post = async (path,body) => { const response=await fetch(origin+path,{method:'POST',headers:{Authorization:authorization,Origin:origin,'Content-Type':'application/json'},body:JSON.stringify(body)}); return {status:response.status,body:await response.json()}; };
  assert.equal((await fetch(origin+'/api/items')).status,401);
  drop=true;
  assert.equal((await post('/api/stock',{item_id:1,kind:'sale',quantity:2})).status,503);
  const pending=(await get('/api/pending')).body.pending;
  await stop(); origin=await start();
  assert.deepEqual((await get('/api/pending')).body.pending,pending);
  assert.equal((await post('/api/pending/retry',{})).status,200);
  assert.equal(stock,3);
  drop=true;
  assert.equal((await post('/api/bundles',{bundle_id:1,component_id:2,quantity_needed:3})).status,503);
  await stop(); origin=await start();
  assert.equal((await post('/api/pending/retry',{})).status,200);
  assert.equal(bundle,3);
  assert.equal(saved.size,2);
  console.log('Packaged warehouse server recovery checks passed');
} finally { if (server?.listening) await stop(); await rm(dir,{recursive:true,force:true}); }
