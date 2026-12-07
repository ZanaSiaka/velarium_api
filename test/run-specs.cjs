// Runs the historical src/**/*.spec.ts files with node:test (ts-node transpile-only: Nest needs decorator metadata).
const { readdirSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { spawnSync } = require('node:child_process');

const root = resolve(__dirname, '..');
const find = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
  entry.isDirectory() ? find(join(dir, entry.name)) : entry.name.endsWith('.spec.ts') ? [join(dir, entry.name)] : []);
const result = spawnSync(process.execPath, ['-r', 'ts-node/register', '--test', ...find(join(root, 'src'))], {
  cwd: root, stdio: 'inherit', env: { ...process.env, TS_NODE_TRANSPILE_ONLY: 'true' },
});
process.exit(result.status ?? 1);
