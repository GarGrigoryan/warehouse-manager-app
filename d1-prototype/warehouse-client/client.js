import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, readFile, rmdir, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';

// A pending command is a recovery record, not an offline sale or a sync queue.
export class WarehouseClient {
  constructor({ baseUrl, token, pendingFile, fetchImpl = fetch, allowLocalHttp = false }) {
    const url = new URL(baseUrl);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.username || url.password || url.search || url.hash || url.pathname !== '/' ||
        (url.protocol !== 'https:' && !(allowLocalHttp && local && url.protocol === 'http:'))) {
      throw new Error('Worker URL must be an HTTPS origin');
    }
    if (typeof token !== 'string' || token.length < 32 || !pendingFile) throw new Error('Warehouse token and pending file are required');
    this.origin = url.origin;
    this.token = token;
    this.pendingFile = pendingFile;
    this.fetch = fetchImpl;
    this.inFlight = false;
    this.storageFault = false;
  }

  async pending() {
    if (this.storageFault) throw new Error('Local storage failure; stop and investigate');
    try {
      const value = JSON.parse(await readFile(this.pendingFile, 'utf8'));
      if (!value || typeof value.operation_id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value.operation_id) ||
          !(this.validStock(value) || this.validBundle(value))) throw new Error('Invalid pending record; investigate before recovery');
      return value;
    }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }

  async status() {
    let locked = false;
    try { await lstat(this.pendingFile + '.lock'); locked = true; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    return { pending: await this.pending(), locked };
  }

  validStock(value) {
    return Number.isSafeInteger(value.item_id) && value.item_id > 0 && Number.isSafeInteger(value.quantity) && value.quantity > 0 && ['sale','deduct','restock'].includes(value.kind);
  }

  validBundle(value) {
    return value.kind === 'bundle' && Number.isSafeInteger(value.bundle_id) && value.bundle_id > 0 && Number.isSafeInteger(value.component_id) && value.component_id > 0 && value.bundle_id !== value.component_id && Number.isSafeInteger(value.quantity_needed) && value.quantity_needed >= 0 && value.quantity_needed <= 1000000;
  }

  async request(path, options = {}) {
    return this.fetch(this.origin + path, {
      signal: AbortSignal.timeout(15000), ...options, redirect: 'error', headers: { Authorization: `Bearer ${this.token}`, ...(options.headers || {}) }
    });
  }

  async get(path) {
    if (!/^\/api\/(items|bundles|sales\/(daily-total|history)|reports\/(months\/\d{4}-\d{2}\/days|year\/\d{4}|month\/\d{4}-\d{2}|day\/\d{4}-\d{2}-\d{2}))$/.test(path)) throw new Error('Unsupported warehouse read');
    const response = await this.request(path);
    if (!response.ok) throw new Error(`Warehouse read failed (${response.status})`);
    const value = await response.json();
    // Preserve the current warehouse dashboard's field name.
    if (path === '/api/sales/daily-total') value.total_sale_price_sum = value.total_items_sale_price;
    return value;
  }

  async syncDirectory() {
    try {
      const directory = await open(dirname(this.pendingFile), 'r');
      try { await directory.sync(); } finally { await directory.close(); }
    } catch (error) { this.storageFault = true; throw error; }
  }

  async locked(action) {
    const lock = this.pendingFile + ".lock";
    await mkdir(lock, { mode: 0o700 });
    try { return await action(); }
    finally { await rmdir(lock); }
  }

  async begin(data) {
    if (this.storageFault) throw new Error('Local storage failure; stop and investigate');
    if (!data || !(this.validStock(data) || this.validBundle(data))) throw new Error('Invalid warehouse operation');
    const operation = data.kind === 'bundle'
      ? { operation_id: randomUUID(), kind:'bundle', bundle_id:data.bundle_id, component_id:data.component_id, quantity_needed:data.quantity_needed }
      : { operation_id: randomUUID(), item_id:data.item_id, kind:data.kind, quantity:data.quantity };
    // Link a fully synced record into place without replacing an unresolved operation.
    return this.locked(async () => {
      const temporary = `${this.pendingFile}.${randomUUID()}.tmp`;
      const file = await open(temporary, 'wx', 0o600);
      try {
        await file.writeFile(JSON.stringify(operation)); await file.sync(); await file.close();
        await link(temporary, this.pendingFile);
        await this.syncDirectory();
      } finally { await file.close().catch(() => {}); await unlink(temporary).catch(() => {}); }
      return operation;
    });
  }

  async submitPending() {
    if (this.storageFault) throw new Error('Local storage failure; stop and investigate');
    if (this.inFlight) throw new Error('A stock request is already in progress');
    this.inFlight = true;
    try { return await this.locked(async () => {
      const operation = await this.pending();
      if (!operation) throw new Error('No pending operation');
      const isBundle = operation.kind === 'bundle';
      const response = await this.request(isBundle ? '/api/bundle-operations' : '/api/stock-operations', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(operation)
      });
      let body;
      try { body = await response.json(); } catch { throw new Error('Outcome unknown; retry the same pending operation'); }
      if (response.ok && ((isBundle && body.message === 'Bundle operation processed') || (!isBundle && body.message === 'Stock operation processed' && Number.isSafeInteger(body.quantity)))) {
        await unlink(this.pendingFile);
        await this.syncDirectory();
        return body;
      }
      // Only these exact Worker responses establish that this operation did not commit.
      if ((response.status === 409 && body.error === 'Not enough stock') ||
          (response.status === 404 && body.error === 'Item unavailable') ||
          (response.status === 400 && body.error === (isBundle ? 'Invalid bundle operation' : 'Invalid stock operation'))) {
        await unlink(this.pendingFile);
        await this.syncDirectory();
        throw new Error(body.error);
      }
      throw new Error('Outcome unknown; retry the same pending operation');
    }); } finally { this.inFlight = false; }
  }
}
