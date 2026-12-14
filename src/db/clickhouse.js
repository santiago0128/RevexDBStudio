'use strict';
const { createClient } = require('@clickhouse/client');
const crypto = require('crypto');
const { BaseDriver } = require('./base');
const { isReadOnly } = require('../shared/sqlsplit');

const SYS = `('system','INFORMATION_SCHEMA','information_schema')`;

class ClickHouseDriver extends BaseDriver {
  get defaultSchema() { return this.cfg.database || 'default'; }
  get dialect() { return 'clickhouse'; }
  get supportsRoutines() { return false; }
  get capabilities() {
    // ClickHouse no tiene UPDATE/DELETE por fila con clave primaria: la grilla es de solo lectura.
    return { ...super.capabilities, edit: false, cancel: true, alter: false, import: true, compare: true, setSchema: true };
  }
  quote(id) { return '`' + String(id).replace(/`/g, '\\`') + '`'; }
  ph(i) { return `{p${i}:String}`; }

  /** ClickHouse fija la base de datos por cliente HTTP: se mantiene un cliente por base usada. */
  clientFor(database) {
    const c = this.cfg;
    const proto = c.ssl ? 'https' : 'http';
    this.clients = this.clients || {};
    if (!this.clients[database]) {
      this.clients[database] = createClient({
        url: `${proto}://${c.host || 'localhost'}:${Number(c.port) || 8123}`,
        username: c.user || 'default',
        password: c.password || '',
        database,
        request_timeout: 10 * 60 * 1000,
        clickhouse_settings: c.mode === 'readonly' ? { readonly: '1' } : {},
      });
    }
    return this.clients[database];
  }

  async applySchema(schema) { this.client = this.clientFor(schema || this.defaultSchema); }

  async connect() {
    this.client = this.clientFor(this.defaultSchema);
    const ok = await this.client.ping();
    if (!ok.success) throw ok.error || new Error('No se pudo conectar con ClickHouse');
  }

  async close() { for (const cl of Object.values(this.clients || {})) await cl.close().catch(() => {}); }

  async q(query, params = []) {
    const query_params = Object.fromEntries(params.map((v, i) => [`p${i + 1}`, v]));
    const rs = await this.client.query({ query, query_params, format: 'JSONEachRow' });
    return rs.json();
  }

  async run(sql) {
    const text = sql.trim().replace(/;\s*$/, '');
    const id = crypto.randomUUID();
    this.currentId = id;
    try {
      if (isReadOnly(text, 'clickhouse') && !/^\s*(use)\b/i.test(text)) {
        const rs = await this.client.query({ query: text, format: 'JSONCompact', query_id: id });
        const j = await rs.json();
        return [{ columns: j.meta.map((m) => m.name), rows: j.data, affected: j.rows }];
      }
      const r = await this.client.command({ query: text, query_id: id });
      const written = r.summary ? Number(r.summary.written_rows || 0) : null;
      return [{ columns: [], rows: null, affected: written }];
    } finally { this.currentId = null; }
  }

  async cancel() {
    if (!this.currentId) return false;
    await this.client.command({ query: `KILL QUERY WHERE query_id = '${this.currentId}'` });
    return true;
  }

  async serverVersion() { return 'ClickHouse ' + (await this.q('select version() as v'))[0].v; }

  async transaction(fn) {
    // ClickHouse no tiene transacciones: se ejecuta en orden.
    await fn(async (sql, params) => {
      const query_params = Object.fromEntries(params.map((v, i) => [`p${i + 1}`, v === null ? null : String(v)]));
      await this.client.command({ query: sql, query_params });
      return 1;
    });
  }

  async insertRows({ schema, table, columns, rows }) {
    const values = rows.map((r) => Object.fromEntries(columns.map((c, i) => [c, r[i]])));
    await this.client.insert({ table: `${this.quote(schema)}.${this.quote(table)}`, values, format: 'JSONEachRow', columns });
    return { inserted: rows.length };
  }

  async listSchemas() {
    const rows = await this.q(`select name from system.databases order by name in ${SYS}, name`);
    return rows.map((r) => r.name);
  }

  async listTables(schema) {
    return (await this.q(`select name from system.tables where database = {p1:String}
      and engine not in ('View', 'MaterializedView', 'LiveView') and not is_temporary order by name`, [schema])).map((r) => r.name);
  }

  async listViews(schema) {
    return (await this.q(`select name from system.tables where database = {p1:String}
      and engine in ('View', 'MaterializedView', 'LiveView') order by name`, [schema])).map((r) => r.name);
  }

  async listRoutines() { return []; }

  async listColumns(schema, table) {
    const rows = await this.q(`select name, type, default_expression as dflt, is_in_primary_key as pk
      from system.columns where database = {p1:String} and table = {p2:String} order by position`, [schema, table]);
    return rows.map((r) => ({ name: r.name, type: r.type, nullable: /^Nullable\(/.test(r.type), default: r.dflt || null }));
  }

  async listIndexes(schema, table) {
    const t = await this.q(`select sorting_key as sk, primary_key as pk from system.tables
      where database = {p1:String} and name = {p2:String}`, [schema, table]);
    const out = [];
    if (t[0] && t[0].sk) out.push({ name: 'ORDER BY', unique: false, primary: true, columns: t[0].sk });
    const skip = await this.q(`select name, expr, type from system.data_skipping_indices
      where database = {p1:String} and table = {p2:String}`, [schema, table]).catch(() => []);
    for (const s of skip) out.push({ name: s.name, unique: false, columns: `${s.expr} · ${s.type}` });
    return out;
  }

  async listForeignKeys() { return []; }

  async primaryKey() { return []; }

  async ddl({ schema, name }) {
    const r = await this.q(`select create_table_query as q from system.tables where database = {p1:String} and name = {p2:String}`, [schema, name]);
    if (!r.length) throw new Error('Objeto no encontrado');
    return r[0].q + ';\n';
  }

  async explain(sql) {
    const rs = await this.client.query({ query: `EXPLAIN indexes = 1 ${sql.replace(/;\s*$/, '')}`, format: 'TabSeparatedRaw' });
    return { format: 'text', data: await rs.text() };
  }

  async completionRows() {
    return this.q(`select database as s, table as t, name as c from system.columns
      where database not in ${SYS} order by database, table, position limit 50000`);
  }
}

module.exports = ClickHouseDriver;
