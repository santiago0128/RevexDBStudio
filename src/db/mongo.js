'use strict';
const vm = require('vm');
const { MongoClient, ObjectId, Decimal128, Long, Int32, Double, Timestamp, BSON } = require('mongodb');
const { BaseDriver } = require('./base');

const { EJSON } = BSON;
const MAX_COLUMNS = 300;

/** Envoltorio de cursor que permite encadenar .sort().limit()… como en mongosh. */
class ShellCursor {
  constructor(cursor) { this.cursor = cursor; }
  sort(s) { this.cursor.sort(s); return this; }
  limit(n) { this.cursor.limit(n); this._limit = n; return this; }
  skip(n) { this.cursor.skip(n); return this; }
  project(p) { this.cursor.project(p); return this; }
  projection(p) { return this.project(p); }
  hint(h) { this.cursor.hint(h); return this; }
  batchSize(n) { this.cursor.batchSize(n); return this; }
  collation(c) { this.cursor.collation(c); return this; }
  toArray() { return this.cursor.toArray(); }
  count() { return this.cursor.count ? this.cursor.count() : this.cursor.toArray().then((a) => a.length); }
  explain(v) { return this.cursor.explain(v || 'queryPlanner'); }
  pretty() { return this; }
}

function wrapCollection(col) {
  const passthrough = ['findOne', 'countDocuments', 'estimatedDocumentCount', 'distinct', 'insertOne', 'insertMany', 'updateOne',
    'updateMany', 'replaceOne', 'deleteOne', 'deleteMany', 'bulkWrite', 'findOneAndUpdate', 'findOneAndReplace',
    'findOneAndDelete', 'createIndex', 'createIndexes', 'dropIndex', 'dropIndexes', 'indexes', 'drop', 'rename', 'stats'];
  const w = {
    find: (filter = {}, projection) => new ShellCursor(col.find(filter, projection ? { projection } : undefined)),
    aggregate: (pipeline = [], opts) => new ShellCursor(col.aggregate(pipeline, opts)),
    count: (filter = {}) => col.countDocuments(filter),
    getIndexes: () => col.indexes(),
    remove: (filter = {}) => col.deleteMany(filter),
    insert: (doc) => (Array.isArray(doc) ? col.insertMany(doc) : col.insertOne(doc)),
  };
  for (const m of passthrough) w[m] = (...a) => col[m](...a);
  return w;
}

function shellDb(client, dbName, state) {
  const db = client.db(dbName);
  const api = {
    getName: () => dbName,
    getCollection: (n) => wrapCollection(db.collection(n)),
    getCollectionNames: () => db.listCollections({}, { nameOnly: true }).toArray().then((a) => a.map((c) => c.name).sort()),
    createCollection: (n, o) => db.createCollection(n, o).then(() => ({ ok: 1 })),
    dropDatabase: () => db.dropDatabase(),
    runCommand: (c) => db.command(c),
    adminCommand: (c) => client.db('admin').command(c),
    stats: () => db.stats(),
    getSiblingDB: (n) => { state.db = n; return shellDb(client, n, state); },
  };
  return new Proxy(api, { get: (t, k) => (k in t ? t[k] : typeof k === 'string' ? wrapCollection(db.collection(k)) : undefined) });
}

/** Convierte el texto de una celda en un valor de Mongo. */
function parseCell(v) {
  if (v === null || v === undefined) return v;
  if (typeof v !== 'string') return v;
  const s = v.trim();
  if (/^-?\d+$/.test(s) && Math.abs(Number(s)) <= Number.MAX_SAFE_INTEGER) return Number(s);
  if (/^-?\d*\.\d+(e[+-]?\d+)?$/i.test(s)) return Number(s);
  if (s === 'true' || s === 'false') return s === 'true';
  if (/^[[{]/.test(s)) { try { return EJSON.parse(s, { relaxed: true }); } catch { /* texto */ } }
  return v;
}

function parseId(v) {
  if (typeof v === 'string' && /^[0-9a-f]{24}$/i.test(v)) return new ObjectId(v);
  return parseCell(v);
}

function docsToTable(docs) {
  const cols = [];
  const seen = new Set();
  for (const d of docs) {
    if (!d || typeof d !== 'object' || Array.isArray(d)) continue;
    for (const k of Object.keys(d)) {
      if (!seen.has(k) && cols.length < MAX_COLUMNS) { seen.add(k); cols.push(k); }
    }
  }
  if (!cols.length) return { columns: ['valor'], rows: docs.map((d) => [d]) };
  return { columns: cols, rows: docs.map((d) => cols.map((c) => (d && typeof d === 'object' ? d[c] : undefined)).map((x) => (x === undefined ? null : x))) };
}

class MongoDriver extends BaseDriver {
  get dialect() { return 'mongo'; }
  get defaultSchema() { return this.dbName; }
  get supportsRoutines() { return false; }
  get capabilities() {
    return { kind: 'document', language: 'javascript', edit: true, explain: true, cancel: false, ddl: true, routines: false, alter: false, import: true, er: false, compare: false, setSchema: true };
  }

  async connect() {
    const c = this.cfg;
    let uri = c.uri;
    if (!uri) {
      const auth = c.user ? `${encodeURIComponent(c.user)}:${encodeURIComponent(c.password || '')}@` : '';
      uri = `mongodb://${auth}${c.host || 'localhost'}:${Number(c.port) || 27017}/${c.database || ''}${c.user ? '?authSource=' + (c.authSource || 'admin') : ''}`;
    }
    this.client = new MongoClient(uri, { serverSelectionTimeoutMS: 10000, tls: c.ssl ? true : undefined, tlsAllowInvalidCertificates: c.ssl ? true : undefined });
    await this.client.connect();
    this.dbName = c.database || this.client.options.dbName || 'test';
    this.state = { db: this.dbName };
  }

  async close() { if (this.client) await this.client.close().catch(() => {}); }

  /** En MongoDB el «esquema» de la consola es la base de datos a la que apunta `db`. */
  async applySchema(schema) { this.state.db = schema || this.dbName; }

  async serverVersion() {
    const info = await this.client.db('admin').command({ buildInfo: 1 });
    return 'MongoDB ' + info.version;
  }

  /** Evalúa una instrucción estilo mongosh y devuelve el valor resultante. */
  async evaluate(code) {
    const text = code.trim().replace(/;\s*$/, '');
    let m;
    if ((m = /^use\s+([\w$-]+)$/i.exec(text))) { this.state.db = m[1]; return { __msg: `Base de datos actual: ${m[1]}` }; }
    if (/^show\s+(dbs|databases)$/i.test(text)) {
      const r = await this.client.db('admin').admin().listDatabases();
      return r.databases.map((d) => ({ name: d.name, sizeOnDisk: d.sizeOnDisk, empty: d.empty }));
    }
    if (/^show\s+collections$/i.test(text)) {
      return (await this.client.db(this.state.db).listCollections().toArray()).map((c) => ({ name: c.name, type: c.type }));
    }
    const ctx = {
      db: shellDb(this.client, this.state.db, this.state),
      ObjectId: (v) => new ObjectId(v), ISODate: (v) => (v ? new Date(v) : new Date()), Date,
      NumberDecimal: (v) => Decimal128.fromString(String(v)), NumberLong: (v) => Long.fromString(String(v)),
      NumberInt: (v) => new Int32(Number(v)), Double: (v) => new Double(Number(v)), Timestamp, Math, JSON, RegExp,
      print: (x) => x, printjson: (x) => x,
    };
    let val = vm.runInNewContext(text, ctx, { timeout: 5000, filename: 'consola' });
    if (val instanceof ShellCursor) val = await val.toArray();
    else if (val && typeof val.then === 'function') val = await val;
    if (val instanceof ShellCursor) val = await val.toArray();
    return val;
  }

  async run(code) {
    const val = await this.evaluate(code);
    if (val && val.__msg) return [{ columns: [], rows: null, affected: null, message: val.__msg }];
    if (Array.isArray(val)) {
      const t = docsToTable(val);
      return [{ ...t, affected: val.length }];
    }
    if (val && typeof val === 'object' && ('acknowledged' in val || 'insertedId' in val || 'modifiedCount' in val || 'deletedCount' in val)) {
      const affected = val.insertedCount ?? (val.insertedId ? 1 : undefined) ?? val.modifiedCount ?? val.deletedCount ?? val.upsertedCount ?? null;
      const t = docsToTable([val]);
      return [{ ...t, affected }];
    }
    if (val && typeof val === 'object') return [{ ...docsToTable([val]), affected: 1 }];
    return [{ columns: ['resultado'], rows: [[val === undefined ? null : val]], affected: 1 }];
  }

  async transaction(fn) { await fn(async () => 0); }

  async listSchemas() {
    try {
      const r = await this.client.db('admin').admin().listDatabases({ nameOnly: true });
      const names = r.databases.map((d) => d.name);
      if (!names.includes(this.dbName)) names.unshift(this.dbName);
      return names.sort((a, b) => (a === this.dbName ? -1 : b === this.dbName ? 1 : ['admin', 'config', 'local'].includes(a) - ['admin', 'config', 'local'].includes(b) || a.localeCompare(b)));
    } catch { return [this.dbName]; }
  }

  async tree(node) {
    if (node && node.kind === 'schema') {
      return [
        { kind: 'folder-tables', label: 'colecciones', schema: node.schema, hasChildren: true },
        { kind: 'folder-views', label: 'vistas', schema: node.schema, hasChildren: true },
      ];
    }
    if (node && node.kind === 'table') {
      return [
        { kind: 'folder-columns', label: 'campos (muestra)', schema: node.schema, table: node.table, hasChildren: true },
        { kind: 'folder-indexes', label: 'índices', schema: node.schema, table: node.table, hasChildren: true },
      ];
    }
    return super.tree(node);
  }

  async listTables(schema) {
    return (await this.client.db(schema).listCollections({ type: 'collection' }, { nameOnly: true }).toArray())
      .map((c) => c.name).filter((n) => !n.startsWith('system.')).sort();
  }

  async listViews(schema) {
    return (await this.client.db(schema).listCollections({ type: 'view' }, { nameOnly: true }).toArray()).map((c) => c.name).sort();
  }

  async listRoutines() { return []; }

  typeOf(v) {
    if (v === null) return 'null';
    if (Array.isArray(v)) return 'array';
    if (v instanceof Date) return 'date';
    if (v && v._bsontype) return v._bsontype.toLowerCase();
    return typeof v === 'object' ? 'object' : typeof v;
  }

  async listColumns(schema, table, sample = 100) {
    const docs = await this.client.db(schema).collection(table).find({}).limit(sample).toArray();
    const map = new Map();
    for (const d of docs) for (const [k, v] of Object.entries(d)) {
      if (!map.has(k)) map.set(k, new Set());
      map.get(k).add(this.typeOf(v));
    }
    return [...map.entries()].map(([name, types]) => ({ name, type: [...types].join(' | '), nullable: true, default: null }));
  }

  async listIndexes(schema, table) {
    const idx = await this.client.db(schema).collection(table).indexes();
    return idx.map((i) => ({ name: i.name, unique: !!i.unique, primary: i.name === '_id_', columns: Object.entries(i.key).map(([k, v]) => `${k}: ${v}`).join(', ') }));
  }

  async listForeignKeys() { return []; }
  async primaryKey() { return ['_id']; }

  parseJs(text, fallback) {
    if (!text || !text.trim()) return fallback;
    const ctx = { ObjectId: (v) => new ObjectId(v), ISODate: (v) => new Date(v), Date, NumberDecimal: (v) => Decimal128.fromString(String(v)) };
    return vm.runInNewContext(`(${text})`, ctx, { timeout: 1000 });
  }

  async tableData({ schema, table, where, orderBy, limit, offset, withCount = true }) {
    const col = this.client.db(schema).collection(table);
    const filter = this.parseJs(where, {});
    const sort = this.parseJs(orderBy, { _id: 1 });
    let cur = col.find(filter).sort(sort).skip(offset | 0);
    if (limit) cur = cur.limit(limit);
    const docs = await cur.toArray();
    const t = docsToTable(docs);
    if (!t.columns.includes('_id')) t.columns.unshift('_id');
    const total = withCount ? await col.countDocuments(filter) : null;
    const colsMeta = await this.listColumns(schema, table, 50).catch(() => []);
    return {
      columns: t.columns, rows: t.rows, total, pk: ['_id'], colsMeta, fks: [],
      sql: `db.getCollection(${JSON.stringify(table)}).find(${where && where.trim() ? where.trim() : '{}'}).sort(${orderBy && orderBy.trim() ? orderBy.trim() : '{ _id: 1 }'})`,
    };
  }

  async applyChanges({ schema, table, updates = [], inserts = [], deletes = [] }) {
    const col = this.client.db(schema).collection(table);
    let affected = 0;
    for (const d of deletes) affected += (await col.deleteOne({ _id: parseId(d._id) })).deletedCount;
    for (const u of updates) {
      const set = {};
      const unset = {};
      for (const [k, v] of Object.entries(u.set)) { if (v === null) unset[k] = ''; else set[k] = parseCell(v); }
      const op = {};
      if (Object.keys(set).length) op.$set = set;
      if (Object.keys(unset).length) op.$unset = unset;
      const r = await col.updateOne({ _id: parseId(u.where._id) }, op);
      if (!r.matchedCount) throw new Error(`No se encontró el documento ${u.where._id}`);
      affected += r.modifiedCount;
    }
    for (const ins of inserts) {
      const doc = Object.fromEntries(Object.entries(ins).map(([k, v]) => [k, k === '_id' ? parseId(v) : parseCell(v)]));
      await col.insertOne(doc);
      affected++;
    }
    return { affected, statements: [] };
  }

  async insertRows({ schema, table, columns, rows }) {
    const docs = rows.map((r) => Object.fromEntries(columns.map((c, i) => [c, parseCell(r[i])]).filter(([, v]) => v !== null && v !== '')));
    if (docs.length) await this.client.db(schema).collection(table).insertMany(docs, { ordered: true });
    return { inserted: docs.length };
  }

  async ddl({ schema, name }) {
    const db = this.client.db(schema);
    const info = (await db.listCollections({ name }).toArray())[0];
    if (!info) throw new Error('Colección no encontrada');
    const opts = { ...(info.options || {}) };
    let out = `db.createCollection(${JSON.stringify(name)}, ${EJSON.stringify(opts, null, 2, { relaxed: true })});\n`;
    if (info.type === 'collection') {
      for (const i of await db.collection(name).indexes()) {
        if (i.name === '_id_') continue;
        const { key, v, ns, ...rest } = i;
        out += `db.getCollection(${JSON.stringify(name)}).createIndex(${JSON.stringify(key)}, ${JSON.stringify(rest)});\n`;
      }
    }
    return out;
  }

  async explain(code) {
    const text = code.trim().replace(/;\s*$/, '');
    if (!/\.(find|aggregate)\s*\(/.test(text)) throw new Error('El plan solo está disponible para find(...) y aggregate(...).');
    const plan = await this.evaluate(`${text}.explain('executionStats')`);
    return { format: 'json', data: JSON.parse(EJSON.stringify(plan, { relaxed: true })) };
  }

  async completion() {
    const tables = [];
    for (const name of (await this.listTables(this.dbName)).slice(0, 80)) {
      const cols = await this.listColumns(this.dbName, name, 20).catch(() => []);
      tables.push({ schema: this.dbName, name, columns: cols.map((c) => c.name) });
    }
    return { defaultSchema: this.dbName, tables, routines: [] };
  }
}

module.exports = MongoDriver;
module.exports.parseCell = parseCell;
