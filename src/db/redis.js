'use strict';
const { createClient } = require('redis');
const { BaseDriver } = require('./base');

const MAX_KEYS = 2000;

/** Divide una línea de comando respetando comillas: SET "mi clave" 'un valor' */
function tokenize(line) {
  const out = [];
  const re = /"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|(\S+)/g;
  let m;
  while ((m = re.exec(line))) {
    if (m[1] !== undefined) out.push(m[1].replace(/\\(.)/g, (_x, c) => ({ n: '\n', t: '\t', r: '\r' }[c] || c)));
    else if (m[2] !== undefined) out.push(m[2].replace(/\\(.)/g, '$1'));
    else out.push(m[3]);
  }
  return out;
}

function flatten(v) {
  if (v === null || v === undefined) return null;
  if (Buffer.isBuffer(v)) return v.toString('utf8');
  if (v instanceof Map) return Object.fromEntries([...v.entries()].map(([k, x]) => [String(k), flatten(x)]));
  if (Array.isArray(v)) return v.map(flatten);
  if (typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, flatten(x)]));
  return v;
}

class RedisDriver extends BaseDriver {
  get dialect() { return 'redis'; }
  get defaultSchema() { return 'db' + this.dbIndex; }
  get supportsRoutines() { return false; }
  get capabilities() {
    return { kind: 'kv', language: 'plaintext', edit: true, explain: false, cancel: false, ddl: false, routines: false, alter: false, import: false, er: false, compare: false };
  }

  get dbIndex() { const n = parseInt(String(this.cfg.database || '0').replace(/^db/i, ''), 10); return Number.isFinite(n) ? n : 0; }

  async connect() {
    const c = this.cfg;
    this.client = createClient({
      socket: { host: c.host || 'localhost', port: Number(c.port) || 6379, tls: !!c.ssl, rejectUnauthorized: false, connectTimeout: 10000, reconnectStrategy: false },
      username: c.user || undefined,
      password: c.password || undefined,
      database: this.dbIndex,
    });
    this.client.on('error', () => { this.broken = true; });
    await this.client.connect();
    this.current = this.dbIndex;
  }

  async close() { if (this.client) await this.client.quit().catch(() => this.client.disconnect().catch(() => {})); }

  async cmd(args) { return flatten(await this.client.sendCommand(args.map(String))); }

  async use(schema) {
    const n = parseInt(String(schema).replace(/^db/i, ''), 10) || 0;
    if (n !== this.current) { await this.cmd(['SELECT', n]); this.current = n; }
  }

  async serverVersion() {
    const info = await this.cmd(['INFO', 'server']);
    const m = /redis_version:([^\r\n]+)/.exec(info || '');
    return 'Redis ' + (m ? m[1] : '');
  }

  /** Cada línea es un comando. */
  async run(text) {
    const out = [];
    for (const line of text.split(/\r?\n/)) {
      const l = line.trim();
      if (!l || l.startsWith('#') || l.startsWith('//')) continue;
      const args = tokenize(l.replace(/;\s*$/, ''));
      if (!args.length) continue;
      const res = await this.cmd(args);
      if (args[0].toUpperCase() === 'SELECT') this.current = Number(args[1]) || 0;
      out.push(this.toTable(res));
    }
    return out.length ? out : [{ columns: [], rows: null, affected: 0 }];
  }

  toTable(res) {
    if (Array.isArray(res)) {
      // SCAN devuelve [cursor, [claves]]
      if (res.length === 2 && typeof res[0] === 'string' && Array.isArray(res[1])) {
        return { columns: ['clave'], rows: res[1].map((k) => [k]), affected: res[1].length, message: `cursor: ${res[0]}` };
      }
      return { columns: ['#', 'valor'], rows: res.map((v, i) => [i, typeof v === 'object' && v !== null ? JSON.stringify(v) : v]), affected: res.length };
    }
    if (res && typeof res === 'object') {
      const e = Object.entries(res);
      return { columns: ['campo', 'valor'], rows: e.map(([k, v]) => [k, typeof v === 'object' && v !== null ? JSON.stringify(v) : v]), affected: e.length };
    }
    return { columns: ['resultado'], rows: [[res]], affected: 1 };
  }

  async transaction(fn) { await fn(async () => 0); }

  async listSchemas() {
    let count = 16;
    try { const r = await this.cmd(['CONFIG', 'GET', 'databases']); count = Number(Array.isArray(r) ? r[1] : r && r.databases) || 16; } catch { /* sin permiso */ }
    const info = await this.cmd(['INFO', 'keyspace']).catch(() => '');
    const used = new Map([...String(info).matchAll(/db(\d+):keys=(\d+)/g)].map((m) => [Number(m[1]), Number(m[2])]));
    const list = [];
    for (let i = 0; i < count; i++) if (i === this.dbIndex || used.has(i)) list.push(`db${i}`);
    this.keyCounts = used;
    return list;
  }

  async tree(node) {
    if (!node) {
      const dbs = await this.listSchemas();
      return dbs.map((s) => ({ kind: 'schema', label: s, schema: s, hasChildren: true, isDefault: s === this.defaultSchema,
        detail: this.keyCounts && this.keyCounts.has(Number(s.slice(2))) ? `${this.keyCounts.get(Number(s.slice(2)))} claves` : '' }));
    }
    if (node.kind === 'schema') return [{ kind: 'folder-tables', label: 'claves', schema: node.schema, hasChildren: true }];
    if (node.kind === 'folder-tables') {
      const keys = (await this.scanKeys(node.schema, '*', MAX_KEYS)).sort();
      const types = await this.keyTypes(keys);
      const items = keys.map((k, i) => ({ kind: 'table', label: k, schema: node.schema, table: k, hasChildren: false, detail: types[i] }));
      if (keys.length >= MAX_KEYS) items.push({ kind: 'note', label: `… se muestran las primeras ${MAX_KEYS} claves`, hasChildren: false });
      return items;
    }
    return [];
  }

  async scanKeys(schema, pattern, max) {
    await this.use(schema);
    const keys = [];
    let cursor = '0';
    do {
      const [next, batch] = await this.cmd(['SCAN', cursor, 'MATCH', pattern, 'COUNT', 1000]);
      cursor = next;
      keys.push(...batch);
    } while (cursor !== '0' && keys.length < max);
    return keys.slice(0, max);
  }

  async keyTypes(keys) {
    const out = [];
    for (let i = 0; i < keys.length; i += 200) {
      const multi = this.client.multi();
      for (const k of keys.slice(i, i + 200)) multi.addCommand(['TYPE', k]);
      out.push(...(await multi.exec()).map(String));
    }
    return out;
  }

  async listTables(schema) { return this.scanKeys(schema, '*', MAX_KEYS); }
  async listViews() { return []; }
  async listRoutines() { return []; }
  async listColumns() { return []; }
  async listIndexes() { return []; }
  async listForeignKeys() { return []; }
  async primaryKey() { return []; }

  async tableData({ schema, table: key, limit, offset }) {
    await this.use(schema);
    const type = String(await this.cmd(['TYPE', key]));
    const ttl = Number(await this.cmd(['TTL', key]));
    const lim = limit || 100000;
    const off = offset | 0;
    let columns; let rows; let total; let pk = [];
    switch (type) {
      case 'string': columns = ['valor']; rows = [[await this.cmd(['GET', key])]]; total = 1; pk = ['valor']; break;
      case 'hash': {
        const h = await this.cmd(['HGETALL', key]);
        const e = Array.isArray(h) ? Array.from({ length: h.length / 2 }, (_x, i) => [h[2 * i], h[2 * i + 1]]) : Object.entries(h || {});
        total = e.length; columns = ['campo', 'valor']; rows = e.slice(off, off + lim); pk = ['campo']; break;
      }
      case 'list': {
        total = Number(await this.cmd(['LLEN', key]));
        const vals = await this.cmd(['LRANGE', key, off, off + lim - 1]);
        columns = ['índice', 'valor']; rows = vals.map((v, i) => [off + i, v]); pk = ['índice']; break;
      }
      case 'set': {
        const m = (await this.cmd(['SMEMBERS', key])).sort();
        total = m.length; columns = ['miembro']; rows = m.slice(off, off + lim).map((x) => [x]); pk = ['miembro']; break;
      }
      case 'zset': {
        total = Number(await this.cmd(['ZCARD', key]));
        const z = await this.cmd(['ZRANGE', key, off, off + lim - 1, 'WITHSCORES']);
        columns = ['miembro', 'puntaje']; rows = [];
        if (Array.isArray(z[0])) for (const [m, sc] of z) rows.push([m, Number(sc)]);
        else for (let i = 0; i < z.length; i += 2) rows.push([z[i], Number(z[i + 1])]);
        pk = ['miembro']; break;
      }
      case 'stream': {
        const s = await this.cmd(['XRANGE', key, '-', '+', 'COUNT', off + lim]);
        total = Number(await this.cmd(['XLEN', key]));
        columns = ['id', 'campos'];
        rows = s.slice(off).map(([id, f]) => [id, JSON.stringify(Array.isArray(f) ? Object.fromEntries(Array.from({ length: f.length / 2 }, (_x, i) => [f[2 * i], f[2 * i + 1]])) : f)]);
        break;
      }
      case 'none': throw new Error(`La clave «${key}» ya no existe.`);
      default: columns = ['valor']; rows = [[`(tipo ${type}: usa la consola)`]]; total = 1;
    }
    return {
      columns, rows, total, pk, fks: [], sql: `${type.toUpperCase()} ${key}${ttl >= 0 ? ` · expira en ${ttl} s` : ''}`,
      colsMeta: columns.map((c) => ({ name: c, type: c === 'valor' || c === 'campo' || c === 'miembro' ? type : '' })),
      keyType: type,
    };
  }

  async applyChanges({ schema, table: key, updates = [], inserts = [], deletes = [] }) {
    await this.use(schema);
    const type = String(await this.cmd(['TYPE', key]));
    const multi = this.client.multi();
    const add = (args) => multi.addCommand(args.map((x) => String(x ?? '')));
    let n = 0;
    if (type === 'string' || (type === 'none' && inserts.length)) {
      const v = updates[0] ? updates[0].set.valor : inserts[0] && inserts[0].valor;
      if (v !== undefined) { add(['SET', key, v, 'KEEPTTL']); n++; }
      if (deletes.length) { add(['DEL', key]); n++; }
    } else if (type === 'hash') {
      for (const d of deletes) { add(['HDEL', key, d.campo]); n++; }
      for (const u of updates) {
        const field = u.set.campo !== undefined ? u.set.campo : u.where.campo;
        const old = (await this.cmd(['HGET', key, u.where.campo]));
        if (u.set.campo !== undefined && u.set.campo !== u.where.campo) add(['HDEL', key, u.where.campo]);
        add(['HSET', key, field, u.set.valor !== undefined ? u.set.valor : old]); n++;
      }
      for (const i of inserts) { add(['HSET', key, i.campo, i.valor ?? '']); n++; }
    } else if (type === 'list') {
      for (const u of updates) { add(['LSET', key, u.where['índice'], u.set.valor]); n++; }
      for (const i of inserts) { add(['RPUSH', key, i.valor ?? '']); n++; }
      if (deletes.length) {
        const marker = `__revex_del_${Date.now()}__`;
        for (const d of deletes) add(['LSET', key, d['índice'], marker]);
        add(['LREM', key, 0, marker]); n += deletes.length;
      }
    } else if (type === 'set') {
      for (const d of deletes) { add(['SREM', key, d.miembro]); n++; }
      for (const u of updates) { add(['SREM', key, u.where.miembro]); add(['SADD', key, u.set.miembro]); n++; }
      for (const i of inserts) { add(['SADD', key, i.miembro ?? '']); n++; }
    } else if (type === 'zset') {
      for (const d of deletes) { add(['ZREM', key, d.miembro]); n++; }
      for (const u of updates) {
        const member = u.set.miembro !== undefined ? u.set.miembro : u.where.miembro;
        const score = u.set.puntaje !== undefined ? u.set.puntaje : await this.cmd(['ZSCORE', key, u.where.miembro]);
        if (member !== u.where.miembro) add(['ZREM', key, u.where.miembro]);
        add(['ZADD', key, score, member]); n++;
      }
      for (const i of inserts) { add(['ZADD', key, i.puntaje ?? 0, i.miembro ?? '']); n++; }
    } else {
      throw new Error(`No se pueden editar claves de tipo ${type} desde la grilla.`);
    }
    await multi.exec();
    return { affected: n, statements: [] };
  }

  async completion() { return { defaultSchema: this.defaultSchema, tables: [], routines: [] }; }
}

module.exports = RedisDriver;
module.exports.tokenize = tokenize;
