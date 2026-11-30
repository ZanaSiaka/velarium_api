// FINANCE F03 — runs test/finance-f03-integration.pg.ts on a DISPOSABLE local PostgreSQL cluster.
// Creates a throwaway cluster in the OS temp directory (port VELARIUM_TEST_PG_PORT, default 54329; trust auth on 127.0.0.1 only),
// applies the repository migrations with `prisma migrate deploy`, runs the test, then stops and
// deletes the cluster. It never reads the DATABASE_URL of .env and refuses any other target.
// Usage: PG_BIN="C:/Program Files/PostgreSQL/18/bin" node test/finance-f03-integration.run.cjs [test/finance-<name>.pg.ts]
// (FINANCE F04.2: optional test file; after `migrate deploy`, `migrate diff --exit-code` proves that
// the migrations reproduce prisma/schema.prisma exactly.)
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const bin = process.env.PG_BIN
if (!bin || !fs.existsSync(path.join(bin, process.platform === 'win32' ? 'initdb.exe' : 'initdb'))) {
  console.error('PG_BIN must point to the PostgreSQL bin directory (initdb, pg_ctl, psql).')
  process.exit(2)
}
const testFile = (process.argv[2] || 'test/finance-f03-integration.pg.ts').replace(/\\/g, '/')
// DEV-01.2: the authentication suites (test/auth-<name>.pg.ts) reuse the same disposable cluster.
if (!/^test\/(finance|auth)-[a-z0-9-]+\.pg\.ts$/.test(testFile) || !fs.existsSync(path.resolve(__dirname, '..', testFile))) {
  console.error('Test file must be an existing test/finance-<name>.pg.ts or test/auth-<name>.pg.ts')
  process.exit(2)
}
// Port configurable: Windows may reserve dynamic TCP port ranges (Hyper-V/WinNAT), e.g. 55340-55439.
const PORT = process.env.VELARIUM_TEST_PG_PORT || '54329'
if (!/^\d{4,5}$/.test(PORT)) { console.error('Invalid VELARIUM_TEST_PG_PORT'); process.exit(2) }
const DB = 'velarium_f03_test'
const URL = `postgresql://postgres@127.0.0.1:${PORT}/${DB}`
const root = path.resolve(__dirname, '..')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'velarium-f03-pg-'))
const data = path.join(dir, 'data')
// The child environment never inherits a DATABASE_URL: only the local disposable target.
const env = { ...process.env, DATABASE_URL: URL, PGHOST: '127.0.0.1', PGPORT: PORT, PGUSER: 'postgres', VELARIUM_TEST_PG_PORT: PORT }
delete env.DIRECT_URL

const run = (command, args, options = {}) => {
  console.log(`> ${path.basename(command)} ${args.filter(a => !String(a).includes(dir)).join(' ')}`)
  const result = spawnSync(command, args, { stdio: 'inherit', env, cwd: root, shell: false, ...options })
  if (result.status !== 0) throw new Error(`${path.basename(command)} failed (${result.status})`)
}
const tool = name => path.join(bin, process.platform === 'win32' ? `${name}.exe` : name)

let started = false
let code = 1
try {
  run(tool('initdb'), ['-D', data, '-U', 'postgres', '--auth=trust', '--encoding=UTF8', '--no-locale'])
  fs.appendFileSync(path.join(data, 'postgresql.conf'), `\nlisten_addresses = '127.0.0.1'\nport = ${PORT}\nmax_connections = 50\n`)
  run(tool('pg_ctl'), ['-D', data, '-l', path.join(dir, 'server.log'), '-w', 'start'])
  started = true
  run(tool('psql'), ['-v', 'ON_ERROR_STOP=1', '-d', 'postgres', '-c', `CREATE DATABASE ${DB}`])
  if (env.DATABASE_URL !== `postgresql://postgres@127.0.0.1:${PORT}/velarium_f03_test`) throw new Error('Unexpected target')
  run(process.execPath, [path.join(root, 'node_modules/prisma/build/index.js'), 'migrate', 'deploy'])
  run(process.execPath, [path.join(root, 'node_modules/prisma/build/index.js'), 'migrate', 'diff', '--from-config-datasource', '--to-schema', 'prisma/schema.prisma', '--exit-code'])
  // DEV-01.4: HTTP suites (test/auth-*-http.pg.ts) boot real NestJS modules, whose dependency injection
  // needs decorator metadata: tsx/esbuild does not emit it, ts-node (transpile-only, already installed) does.
  if (/^test\/auth-[a-z0-9-]+-http\.pg\.ts$/.test(testFile)) {
    run(process.execPath, ['-r', 'ts-node/register', '--test', '--test-concurrency=1', testFile], { env: { ...env, TS_NODE_TRANSPILE_ONLY: 'true' } })
  } else {
    run(process.execPath, ['--import', 'tsx', '--test', '--test-concurrency=1', testFile])
  }
  code = 0
} catch (error) {
  console.error(String(error && error.message || error))
  // Diagnostic: last lines of the disposable server log (the directory is removed below).
  const log = path.join(dir, 'server.log')
  if (fs.existsSync(log)) console.error(fs.readFileSync(log, 'utf8').split(/\r?\n/).slice(-15).join('\n'))
} finally {
  if (started) spawnSync(tool('pg_ctl'), ['-D', data, '-m', 'fast', '-w', 'stop'], { stdio: 'inherit', env })
  fs.rmSync(dir, { recursive: true, force: true })
  console.log(`Disposable cluster removed (${fs.existsSync(dir) ? 'NOT removed' : 'ok'}).`)
}
process.exit(code)
