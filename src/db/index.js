'use strict';
const fs = require('fs');
const net = require('net');
const { splitSql, splitBatches, isReadOnly } = require('../shared/sqlsplit');
const { serRows } = require('./base');

const DRIVERS = {
  postgres: () => require('./postgres'),
  mysql: () => require('./mysql'),
  sqlite: () => require('./sqlite'),
  mssql: () => require('./mssql'),
  oracle: () => require('./oracle'),
  clickhouse: () => require('./clickhouse'),
  mongo: () => require('./mongo'),
  redis: () => require('./redis'),
};

const DEFAULT_PORTS = { postgres: 5432, mysql: 3306, mssql: 1433, oracle: 1521, clickhouse: 8123, mongo: 27017, redis: 6379 };

const active = new Map(); // connId -> Promise<driver>

/* ---------------- Túnel SSH ---------------- */
async function openTunnel(cfg) {
  const { Client } = require('ssh2');
  const s = cfg.ssh;
  const ssh = new Client();
  const opts = {
    host: s.host, port: Number(s.port) || 22, username: s.user,
    readyTimeout: 15000, keepaliveInterval: 15000,
  };
  if (s.auth === 'key') {
    if (!s.keyFile) throw new Error('SSH: selecciona el archivo de clave privada.');
    opts.privateKey = fs.readFileSync(s.keyFile);
    if (s.passphrase) opts.passphrase = s.passphrase;
  } else {
    opts.password = s.password;
    opts.tryKeyboard = true;
    ssh.on('keyboard-interactive', (_n, _i, _l, prompts, finish) => finish(prompts.map(() => s.password || '')));
  }
  await new Promise((resolve, reject) => {
    ssh.once('ready', resolve);
    ssh.once('error', (e) => reject(new Error('SSH: ' + (e.message || e.level || 'no se pudo conectar'))));
    ssh.connect(opts);
  });
  const dstHost = cfg.host || 'localhost';
  const dstPort = Number(cfg.port) || DEFAULT_PORTS[cfg.engine];
  const server = net.createServer((sock) => {
    ssh.forwardOut('127.0.0.1', sock.remotePort || 0, dstHost, dstPort, (err, stream) => {
      if (err) { sock.destroy(); return; }
      sock.pipe(stream).pipe(sock);
      stream.on('error', () => sock.destroy());
      sock.on('error', () => stream.destroy());
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    close() { try { server.close(); } catch { /* ya cerrado */ } try { ssh.end(); } catch { /* ya cerrado */ } },
  };
}

async function createDriver(cfg) {
  const factory = DRIVERS[cfg.engine];
  if (!factory) throw new Error(`Motor no soportado: ${cfg.engine}`);
  const Driver = factory();
  let tunnel = null;
  const driverCfg = { ...cfg };
  if (cfg.ssh && cfg.ssh.enabled && cfg.engine !== 'sqlite') {
    tunnel = await openTunnel(cfg);
    driverCfg.host = '127.0.0.1';
    driverCfg.port = tunnel.port;
  }
  const d = new Driver(driverCfg);
  try {
    await d.connect();
    await d.afterConnect();
  } catch (e) {
    await d.close().catch(() => {});
    if (tunnel) tunnel.close();
    throw e;
  }
  if (tunnel) {
    const close = d.close.bind(d);
    d.close = async () => { try { await close(); } finally { tunnel.close(); } };
  }
  return d;
}

async function test(cfg) {
  const d = await createDriver(cfg);
  try { return await d.serverVersion(); } finally { await d.close(); }
}

async function get(cfg) {
  const cur = active.get(cfg.id);
  if (cur) {
    const d = await cur.catch(() => null);
    if (d && !d.broken) return d;
    active.delete(cfg.id);
    if (d) await d.close().catch(() => {});
  }
  const p = createDriver(cfg);
  active.set(cfg.id, p);
  try { return await p; } catch (e) { active.delete(cfg.id); throw e; }
}

function isConnected(id) { return active.has(id); }

async function disconnect(id) {
  const p = active.get(id);
  active.delete(id);
  if (p) { const d = await p.catch(() => null); if (d) await d.close().catch(() => {}); }
}

async function disconnectAll() { await Promise.all([...active.keys()].map(disconnect)); }

function splitStatements(d, text) {
  if (d.dialect === 'mssql') return splitBatches(text);
  if (d.dialect === 'redis') return text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#') && !l.startsWith('//'));
  return splitSql(text, { dialect: d.dialect }).map((s) => s.sql);
}

/** Error de modo solo lectura, con un mensaje claro. */
function readOnlyError(sql) {
  const e = new Error(`La conexión está en modo SOLO LECTURA: no se permite ejecutar\n${sql.replace(/\s+/g, ' ').slice(0, 160)}`);
  e.readOnly = true;
  return e;
}

function assertWritable(cfg) {
  if (cfg.mode === 'readonly') throw readOnlyError('cambios de datos o de estructura');
}

/** Ejecuta un script: lo divide en sentencias y devuelve un elemento por sentencia. */
async function query(cfg, text, opts = {}) {
  const d = await get(cfg);
  // Varias consolas pueden usar la misma conexión con esquemas distintos: el cambio de esquema
  // y sus sentencias se ejecutan juntos, sin intercalarse con los de otra consola.
  const run = () => runQuery(d, cfg, text, opts);
  if (!d.capabilities.setSchema) return run();
  const p = (d._queue || Promise.resolve()).then(run, run);
  d._queue = p.catch(() => {});
  return p;
}

async function runQuery(d, cfg, text, { maxRows = 1000, confirmed = false, autoCommit = true, onStatement, schema = null } = {}) {
  const statements = splitStatements(d, text);
  if (cfg.mode === 'confirm' && !confirmed) {
    const writes = statements.filter((s) => !isReadOnly(s, d.dialect));
    if (writes.length) return { needsConfirm: true, statements: writes };
  }
  try { await d.useSchema(schema); } catch (e) { return { items: [{ sql: text, ms: 0, error: `No se pudo usar el esquema «${schema}»: ${errMsg(e)}` }], txActive: !!d.inTx }; }
  const items = [];
  // Auto-commit desactivado: abrir una transacción antes de la primera sentencia
  if (!autoCommit && d.capabilities.transactions && !d.inTx && statements.length) await d.beginTx();
  for (const sql of statements) {
    const t0 = Date.now();
    try {
      if (cfg.mode === 'readonly' && !isReadOnly(sql, d.dialect)) throw readOnlyError(sql);
      const results = await d.run(sql);
      // Si la propia consulta cambia el esquema o deshace la transacción, el esquema recordado deja de ser fiable
      if (/^\s*(use\b|set\s+(session\s+)?search_path|alter\s+session\s+set\s+current_schema|rollback\b)/i.test(sql)) d.forgetSchema();
      const ms = Date.now() - t0;
      for (const r of results) {
        const item = { sql, ms, columns: r.columns, affected: r.affected, command: r.command, message: r.message };
        if (r.rows) Object.assign(item, serRows(r.rows, maxRows), { total: r.rows.length });
        items.push(item);
      }
      const rowsCount = results.reduce((a, r) => a + (r.rows ? r.rows.length : (r.affected || 0)), 0);
      if (onStatement) onStatement({ sql, ms, ok: true, rows: rowsCount });
    } catch (e) {
      const ms = Date.now() - t0;
      const msg = errMsg(e);
      items.push({ sql, ms, error: msg, position: e.position ? Number(e.position) : null, cancelled: /cancel|interrupt|killed|query execution was interrupted/i.test(msg) });
      if (onStatement) onStatement({ sql, ms, ok: false, error: msg });
      break;
    }
  }
  return { items, txActive: !!d.inTx };
}

async function txAction(id, action) {
  const p = active.get(id);
  const d = p && (await p.catch(() => null));
  if (!d || !d.inTx) return { txActive: false };
  if (action === 'commit') await d.commitTx(); else { await d.rollbackTx(); d.forgetSchema(); }
  return { txActive: !!d.inTx };
}

function txState(id) {
  const p = active.get(id);
  if (!p) return Promise.resolve(false);
  return p.then((d) => !!d.inTx).catch(() => false);
}

/** Ejecuta una consulta de lectura sin límite de filas (para exportar el resultado completo). */
async function queryAll(cfg, text, schema = null) {
  const d = await get(cfg);
  if (d.capabilities.setSchema) {
    const run = async () => { await d.useSchema(schema); return queryAllOn(d, text); };
    const p = (d._queue || Promise.resolve()).then(run, run);
    d._queue = p.catch(() => {});
    return p;
  }
  return queryAllOn(d, text);
}

async function queryAllOn(d, text) {
  const statements = splitStatements(d, text);
  if (statements.length !== 1) throw new Error('Para exportar el resultado completo, ejecuta una sola consulta.');
  if (!isReadOnly(statements[0], d.dialect)) throw new Error('Solo se pueden volver a ejecutar consultas de lectura para exportar.');
  const results = await d.run(statements[0]);
  const r = results.filter((x) => x.rows).pop();
  if (!r) throw new Error('La consulta no devolvió filas.');
  return { columns: r.columns, rows: serRows(r.rows, 0).rows };
}

async function cancel(id) {
  const p = active.get(id);
  if (!p) return false;
  const d = await p.catch(() => null);
  return d ? d.cancel() : false;
}

async function tableData(cfg, args) {
  const d = await get(cfg);
  const res = await d.tableData(args);
  const s = serRows(res.rows, 0);
  return { ...res, rows: s.rows };
}

async function applyChanges(cfg, changes) {
  assertWritable(cfg);
  return (await get(cfg)).applyChanges(changes);
}

async function insertRows(cfg, args) {
  assertWritable(cfg);
  return (await get(cfg)).insertRows(args);
}

async function explain(cfg, sql, opts) {
  if (cfg.mode === 'readonly' && opts && opts.analyze && !isReadOnly(sql, cfg.engine)) throw readOnlyError(sql);
  const d = await get(cfg);
  const o = opts || {};
  if (!d.capabilities.setSchema) return d.explain(sql, o);
  const run = async () => { await d.useSchema(o.schema || null); return d.explain(sql, o); };
  const p = (d._queue || Promise.resolve()).then(run, run);
  d._queue = p.catch(() => {});
  return p;
}

function errMsg(e) {
  if (!e) return 'Error desconocido';
  if (Array.isArray(e.errors) && e.errors.length) return e.errors.map(errMsg).join('; ');
  if (e.originalError && e.originalError.message && !e.message) return e.originalError.message;
  return e.message || e.code || String(e);
}

module.exports = {
  test, get, isConnected, disconnect, disconnectAll, query, cancel, tableData, applyChanges, insertRows, explain, txAction, txState, queryAll,
  assertWritable, errMsg, DEFAULT_PORTS,
};
