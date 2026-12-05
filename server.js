const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const configPath = process.env.WAREHOUSE_CONFIG_PATH || path.join(require('node:os').homedir(), '.config', 'warehouse-d1.env');
if (fs.existsSync(configPath)) {
  const stats = fs.statSync(configPath);
  if (!stats.isFile() || stats.uid !== process.getuid() || (stats.mode & 0o077)) throw new Error('Warehouse config must be a private file owned by the service user');
  require('dotenv').config({path:configPath, override:true, quiet:true});
}
if (process.env.WAREHOUSE_BACKEND === 'd1') {
  const child = spawn(process.execPath, [path.join(__dirname, 'd1-prototype', 'warehouse-refactor', 'server.js')], {stdio:'inherit', env:process.env});
  for (const signal of ['SIGTERM','SIGINT']) process.on(signal, () => child.kill(signal));
  child.on('error', () => { console.error('Warehouse D1 process failed to start'); process.exit(1); });
  child.on('exit', (code, signal) => { if (signal) process.exit(1); process.exit(code ?? 1); });
} else if (!process.env.WAREHOUSE_BACKEND || process.env.WAREHOUSE_BACKEND === 'postgres') {
  require('./legacy-server.cjs');
} else {
  throw new Error('Unsupported warehouse backend');
}
