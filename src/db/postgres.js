'use strict';
const { Client, types } = require('pg');
const { BaseDriver } = require('./base');

// Devolver fechas y horas como texto, tal cual las entrega el servidor (sin conversión de zona horaria).
for (const oid of [1082, 1083, 1114, 1184, 1266]) types.setTypeParser(oid, (v) => v);
// Arreglos en su formato de texto de PostgreSQL ({a,b}): así se pueden editar y respaldar sin conversión
for (const oid of [1000, 1005, 1007, 1009, 1014, 1015, 1016, 1021, 1022, 1028, 1115, 1182, 1183, 1185, 1231, 2951, 199, 3807]) types.setTypeParser(oid, (v) => v);

const SYS = `('pg_catalog','information_schema')`;

class PostgresDriver extends BaseDriver {
  get defaultSchema() { return 'public'; }
  get dialect() { return 'postgres'; }
  ph(i) { return '$' + i; }

  async connect() {
    this.client = new Client(this.clientConfig());
    this.client.on('error', () => { this.broken = true; });
    await this.client.connect();
  }

  clientConfig() {
    const c = this.cfg;
    return {
      host: c.host || 'localhost',
      port: Number(c.port) || 5432,
      user: c.user || undefined,
      password: c.password || undefined,
      database: c.database || 'postgres',
      ssl: c.ssl ? { rejectUnauthorized: false } : false,
      connectionTimeoutMillis: 10000,
      application_name: 'RevexDBStudio',
    };
  }

  get capabilities() { return { ...super.capabilities, cancel: true, transactions: true, setSchema: true }; }

  async applySchema(schema) {
    // Se antepone al search_path original para seguir viendo public (extensiones, funciones)
    if (this._origPath === undefined) this._origPath = (await this.q('SHOW search_path'))[0].search_path;
    const path = schema ? `${this.quote(schema)}${this._origPath ? ', ' + this._origPath : ''}` : this._origPath;
    await this.q('SELECT set_config($1, $2, false)', ['search_path', path || '"$user", public']);
  }

  async beginTx() { await this.client.query('BEGIN'); this.inTx = true; }
  async commitTx() { try { await this.client.query('COMMIT'); } finally { this.inTx = false; } }
  async rollbackTx() { try { await this.client.query('ROLLBACK'); } finally { this.inTx = false; } }

  async listReferencingKeys(schema, table) {
    return this.q(`select n.nspname as schema, c.relname as table, con.conname as name,
        (select string_agg(a.attname, ', ' order by k.ord) from unnest(con.conkey) with ordinality k(n, ord)
           join pg_attribute a on a.attrelid = con.conrelid and a.attnum = k.n) as column,
        (select string_agg(a.attname, ', ' order by k.ord) from unnest(con.confkey) with ordinality k(n, ord)
           join pg_attribute a on a.attrelid = con.confrelid and a.attnum = k.n) as "refColumn"
      from pg_constraint con
      join pg_class c on c.oid = con.conrelid join pg_namespace n on n.oid = c.relnamespace
      join pg_class rc on rc.oid = con.confrelid join pg_namespace rn on rn.oid = rc.relnamespace
      where con.contype = 'f' and rn.nspname = $1 and rc.relname = $2 order by 2, 3`, [schema, table]);
  }

  async afterConnect() {
    if (this.cfg.mode === 'readonly') await this.client.query('SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY');
  }

  async cancel() {
    const pid = this.client && this.client.processID;
    if (!pid) return false;
    const c = new Client(this.clientConfig());
    await c.connect();
    try { await c.query('select pg_cancel_backend($1)', [pid]); } finally { await c.end().catch(() => {}); }
    return true;
  }

  async ddl({ kind, schema, name, routine }) {
    if (kind === 'view') {
      const r = await this.q(`select c.relkind as k, pg_get_viewdef(c.oid, true) as def from pg_class c
        join pg_namespace n on n.oid = c.relnamespace where n.nspname = $1 and c.relname = $2`, [schema, name]);
      if (!r.length) throw new Error('Vista no encontrada');
      const kw = r[0].k === 'm' ? 'MATERIALIZED VIEW' : 'OR REPLACE VIEW';
      return `CREATE ${kw} ${this.qname(schema, name)} AS\n${r[0].def}\n`;
    }
    if (kind === 'routine') {
      const r = await this.q('select pg_get_functiondef($1::oid) as def', [routine]);
      return r[0].def + ';\n';
    }
    return this.generateTableDdl(schema, name);
  }

  async explain(sql, { analyze = false } = {}) {
    const r = await this.client.query(`EXPLAIN (FORMAT JSON${analyze ? ', ANALYZE, BUFFERS' : ''}) ${sql}`);
    let plan = r.rows[0]['QUERY PLAN'];
    if (typeof plan === 'string') plan = JSON.parse(plan);
    return { format: 'postgres', data: plan[0] };
  }

  async completionRoutines() {
    return this.q(`select n.nspname as schema, p.proname as name from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname not in ${SYS} group by 1, 2 order by 1, 2 limit 5000`);
  }

  async close() { if (this.client) await this.client.end().catch(() => {}); }

  async q(sql, params = []) { return (await this.client.query(sql, params)).rows; }

  async run(sql) {
    const r = await this.client.query({ text: sql, rowMode: 'array' });
    const list = Array.isArray(r) ? r : [r];
    return list.map((x) => ({
      columns: x.fields ? x.fields.map((f) => f.name) : [],
      rows: x.fields && x.fields.length ? x.rows : null,
      affected: x.rowCount,
      command: x.command,
    }));
  }

  async serverVersion() { return (await this.q('select version() as v'))[0].v; }

  async transaction(fn) {
    const exec = async (sql, params) => (await this.client.query(sql, params)).rowCount;
    if (this.inTx) { await fn(exec); return; }
    await this.client.query('BEGIN');
    try {
      await fn(exec);
      await this.client.query('COMMIT');
    } catch (e) {
      await this.client.query('ROLLBACK').catch(() => {});
      throw e;
    }
  }

  async listSchemas() {
    const rows = await this.q(`select schema_name as name from information_schema.schemata
      where schema_name not in ${SYS} and schema_name not like 'pg_toast%' and schema_name not like 'pg_temp%'
      order by schema_name = 'public' desc, schema_name`);
    return rows.map((r) => r.name);
  }

  async listTables(schema) {
    const rows = await this.q(`select table_name as name from information_schema.tables
      where table_schema = $1 and table_type = 'BASE TABLE' order by 1`, [schema]);
    return rows.map((r) => r.name);
  }

  async listViews(schema) {
    const rows = await this.q(`select table_name as name from information_schema.views where table_schema = $1
      union select matviewname from pg_matviews where schemaname = $1 order by 1`, [schema]);
    return rows.map((r) => r.name);
  }

  async listRoutines(schema) {
    return this.q(`select p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as name, p.oid::text as id,
        case p.prokind when 'p' then 'procedure' when 'a' then 'aggregate' else 'function' end as type
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = $1 order by 1`, [schema]);
  }

  async listColumns(schema, table) {
    const rows = await this.q(`select a.attname as name, format_type(a.atttypid, a.atttypmod) as type,
        not a.attnotnull as nullable, pg_get_expr(d.adbin, d.adrelid) as "default", a.attidentity <> '' as identity
      from pg_attribute a
      join pg_class c on c.oid = a.attrelid
      join pg_namespace n on n.oid = c.relnamespace
      left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
      where n.nspname = $1 and c.relname = $2 and a.attnum > 0 and not a.attisdropped
      order by a.attnum`, [schema, table]);
    return rows;
  }

  async listIndexes(schema, table) {
    return this.q(`select i.relname as name, ix.indisunique as unique, ix.indisprimary as primary,
        pg_get_indexdef(ix.indexrelid) as def,
        (select string_agg(pg_get_indexdef(ix.indexrelid, k + 1, true), ', ' order by k)
           from generate_subscripts(ix.indkey, 1) as k) as columns
      from pg_index ix
      join pg_class i on i.oid = ix.indexrelid
      join pg_class t on t.oid = ix.indrelid
      join pg_namespace n on n.oid = t.relnamespace
      where n.nspname = $1 and t.relname = $2 order by 1`, [schema, table]);
  }

  async listForeignKeys(schema, table) {
    return this.q(`select con.conname as name,
        (select string_agg(a.attname, ', ' order by k.ord) from unnest(con.conkey) with ordinality k(n, ord)
           join pg_attribute a on a.attrelid = con.conrelid and a.attnum = k.n) as column,
        rn.nspname as "refSchema", rc.relname as "refName",
        (select string_agg(a.attname, ', ' order by k.ord) from unnest(con.confkey) with ordinality k(n, ord)
           join pg_attribute a on a.attrelid = con.confrelid and a.attnum = k.n) as "refColumn"
      from pg_constraint con
      join pg_class c on c.oid = con.conrelid
      join pg_namespace n on n.oid = c.relnamespace
      join pg_class rc on rc.oid = con.confrelid
      join pg_namespace rn on rn.oid = rc.relnamespace
      where con.contype = 'f' and n.nspname = $1 and c.relname = $2 order by 1`, [schema, table]);
  }

  async primaryKey(schema, table) {
    const rows = await this.q(`select a.attname as name
      from pg_index ix
      join pg_class t on t.oid = ix.indrelid
      join pg_namespace n on n.oid = t.relnamespace
      join unnest(ix.indkey) with ordinality k(attnum, ord) on true
      join pg_attribute a on a.attrelid = t.oid and a.attnum = k.attnum
      where ix.indisprimary and n.nspname = $1 and t.relname = $2 order by k.ord`, [schema, table]);
    return rows.map((r) => r.name);
  }

  async completionRows() {
    return this.q(`select table_schema as s, table_name as t, column_name as c from information_schema.columns
      where table_schema not in ${SYS} order by table_schema, table_name, ordinal_position limit 50000`);
  }
}

module.exports = PostgresDriver;
