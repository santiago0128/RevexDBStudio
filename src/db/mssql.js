'use strict';
const sql = require('mssql');
const sql_ = sql;
const { BaseDriver } = require('./base');

class MssqlDriver extends BaseDriver {
  get defaultSchema() { return 'dbo'; }
  get dialect() { return 'mssql'; }
  quote(id) { return '[' + String(id).replace(/]/g, ']]') + ']'; }
  ph(i) { return '@p' + i; }

  pageSql(base, orderBy, limit, offset) {
    if (!limit) return orderBy ? `${base} ORDER BY ${orderBy}` : base;
    return `${base} ORDER BY ${orderBy || '(SELECT NULL)'} OFFSET ${offset | 0} ROWS FETCH NEXT ${limit | 0} ROWS ONLY`;
  }

  async connect() {
    const c = this.cfg;
    let server = c.host || 'localhost';
    let instanceName;
    if (server.includes('\\')) [server, instanceName] = server.split('\\');
    this.pool = new sql.ConnectionPool({
      server,
      port: instanceName ? undefined : Number(c.port) || 1433,
      user: c.user || undefined,
      password: c.password || undefined,
      database: c.database || undefined,
      connectionTimeout: 10000,
      requestTimeout: 10 * 60 * 1000,
      pool: { max: 4, min: 0 },
      options: { encrypt: !!c.ssl, trustServerCertificate: true, instanceName, appName: 'RevexDBStudio' },
    });
    this.pool.on('error', () => { this.broken = true; });
    await this.pool.connect();
  }

  get capabilities() { return { ...super.capabilities, cancel: true, transactions: true }; }
  get maxParams() { return 2000; }

  async cancel() {
    if (!this.current) return false;
    this.current.cancel();
    return true;
  }

  async ddl({ kind, schema, name }) {
    if (kind === 'view' || kind === 'routine') {
      const r = await this.q('select object_definition(object_id(@p1)) as def', [`${this.quote(schema)}.${this.quote(name)}`]);
      if (!r[0] || !r[0].def) throw new Error('No se pudo obtener la definición (¿permisos?).');
      return r[0].def.trim() + '\nGO\n';
    }
    return this.generateTableDdl(schema, name);
  }

  async explain(sql) {
    // SHOWPLAN necesita una conexión fija: se usa una transacción para reservarla.
    const tx = new sql_.Transaction(this.pool);
    await tx.begin();
    try {
      await new sql_.Request(tx).batch('SET SHOWPLAN_XML ON');
      const r = await new sql_.Request(tx).batch(sql);
      await new sql_.Request(tx).batch('SET SHOWPLAN_XML OFF');
      const row = r.recordset && r.recordset[0];
      const xml = row ? Object.values(row)[0] : '';
      return { format: 'mssql', data: String(xml) };
    } finally {
      await tx.rollback().catch(() => {});
    }
  }

  async completionRoutines() {
    return this.q(`select top 5000 routine_schema as [schema], routine_name as name from information_schema.routines order by 1, 2`);
  }

  async close() {
    if (this.tx) await this.tx.rollback().catch(() => {});
    if (this.pool) await this.pool.close().catch(() => {});
  }

  request(target) {
    return new sql.Request(target || this.tx || this.pool);
  }

  async beginTx() { this.tx = new sql.Transaction(this.pool); await this.tx.begin(); this.inTx = true; }
  async commitTx() { try { await this.tx.commit(); } finally { this.tx = null; this.inTx = false; } }
  async rollbackTx() { try { await this.tx.rollback(); } finally { this.tx = null; this.inTx = false; } }

  async listReferencingKeys(schema, table) {
    const rows = await this.q(`select schema_name(pt.schema_id) as [schema], pt.name as [table], fk.name as name,
        c1.name as [column], c2.name as refColumn
      from sys.foreign_keys fk
      join sys.foreign_key_columns fkc on fkc.constraint_object_id = fk.object_id
      join sys.tables pt on pt.object_id = fk.parent_object_id
      join sys.columns c1 on c1.object_id = fkc.parent_object_id and c1.column_id = fkc.parent_column_id
      join sys.columns c2 on c2.object_id = fkc.referenced_object_id and c2.column_id = fkc.referenced_column_id
      where fk.referenced_object_id = object_id(@p1) order by 2, 3, fkc.constraint_column_id`, [`${this.quote(schema)}.${this.quote(table)}`]);
    const map = new Map();
    for (const r of rows) {
      const k = `${r.schema}.${r.table}.${r.name}`;
      if (!map.has(k)) map.set(k, { schema: r.schema, table: r.table, name: r.name, cols: [], refCols: [] });
      map.get(k).cols.push(r.column); map.get(k).refCols.push(r.refColumn);
    }
    return [...map.values()].map((x) => ({ schema: x.schema, table: x.table, name: x.name, column: x.cols.join(', '), refColumn: x.refCols.join(', ') }));
  }

  async q(text, params = []) {
    const req = this.request();
    params.forEach((v, i) => req.input('p' + (i + 1), v));
    return (await req.query(text)).recordset || [];
  }

  async run(text) {
    const req = this.request();
    req.arrayRowMode = true;
    this.current = req;
    let r;
    try { r = await req.query(text); } finally { this.current = null; }
    const out = [];
    (r.recordsets || []).forEach((rs, i) => {
      const cols = (r.columns && r.columns[i]) || [];
      out.push({ columns: cols.map((c) => c.name || ''), rows: rs, affected: rs.length });
    });
    const affected = (r.rowsAffected || []).reduce((a, b) => a + b, 0);
    if (!out.length) out.push({ columns: [], rows: null, affected });
    return out;
  }

  async serverVersion() { return (await this.q('select @@version as v'))[0].v.split('\n')[0]; }

  async transaction(fn) {
    if (this.inTx) {
      await fn(async (text, params) => {
        const req = this.request();
        params.forEach((v, i) => req.input('p' + (i + 1), v));
        const r = await req.query(text);
        return (r.rowsAffected || []).reduce((a, b) => a + b, 0);
      });
      return;
    }
    const tx = new sql.Transaction(this.pool);
    await tx.begin();
    try {
      await fn(async (text, params) => {
        const req = this.request(tx);
        params.forEach((v, i) => req.input('p' + (i + 1), v));
        const r = await req.query(text);
        return (r.rowsAffected || []).reduce((a, b) => a + b, 0);
      });
      await tx.commit();
    } catch (e) {
      await tx.rollback().catch(() => {});
      throw e;
    }
  }

  async listSchemas() {
    const rows = await this.q(`select s.name from sys.schemas s
      where s.name not in ('sys','INFORMATION_SCHEMA','guest') and s.name not like 'db[_]%'
      order by case when s.name = 'dbo' then 0 else 1 end, s.name`);
    return rows.map((r) => r.name);
  }

  async listTables(schema) {
    const rows = await this.q(`select table_name as name from information_schema.tables
      where table_schema = @p1 and table_type = 'BASE TABLE' order by 1`, [schema]);
    return rows.map((r) => r.name);
  }

  async listViews(schema) {
    const rows = await this.q(`select table_name as name from information_schema.views where table_schema = @p1 order by 1`, [schema]);
    return rows.map((r) => r.name);
  }

  async listRoutines(schema) {
    return this.q(`select routine_name as name, routine_type as type from information_schema.routines
      where routine_schema = @p1 order by 1`, [schema]);
  }

  async listColumns(schema, table) {
    const rows = await this.q(`select column_name as name, data_type as dt, character_maximum_length as len,
        numeric_precision as prec, numeric_scale as scale, is_nullable as nullable, column_default as dflt
      from information_schema.columns where table_schema = @p1 and table_name = @p2 order by ordinal_position`, [schema, table]);
    return rows.map((r) => {
      let type = r.dt;
      if (r.len != null) type += `(${r.len === -1 ? 'max' : r.len})`;
      else if (['decimal', 'numeric'].includes(r.dt)) type += `(${r.prec},${r.scale})`;
      return { name: r.name, type, nullable: r.nullable === 'YES', default: r.dflt };
    });
  }

  async listIndexes(schema, table) {
    const rows = await this.q(`select i.name as name, i.is_unique as uq, i.is_primary_key as pk, c.name as col
      from sys.indexes i
      join sys.index_columns ic on ic.object_id = i.object_id and ic.index_id = i.index_id
      join sys.columns c on c.object_id = ic.object_id and c.column_id = ic.column_id
      where i.object_id = object_id(@p1) and i.name is not null
      order by i.is_primary_key desc, i.name, ic.key_ordinal`, [`${this.quote(schema)}.${this.quote(table)}`]);
    const map = new Map();
    for (const r of rows) {
      if (!map.has(r.name)) map.set(r.name, { name: r.name, unique: !!r.uq, primary: !!r.pk, cols: [] });
      map.get(r.name).cols.push(r.col);
    }
    return [...map.values()].map((x) => ({ name: x.name, unique: x.unique, primary: x.primary, columns: x.cols.join(', ') }));
  }

  async listForeignKeys(schema, table) {
    const rows = await this.q(`select fk.name as name, c1.name as [column],
        schema_name(rt.schema_id) as refSchema, rt.name as refName, c2.name as refColumn
      from sys.foreign_keys fk
      join sys.foreign_key_columns fkc on fkc.constraint_object_id = fk.object_id
      join sys.columns c1 on c1.object_id = fkc.parent_object_id and c1.column_id = fkc.parent_column_id
      join sys.columns c2 on c2.object_id = fkc.referenced_object_id and c2.column_id = fkc.referenced_column_id
      join sys.tables rt on rt.object_id = fk.referenced_object_id
      where fk.parent_object_id = object_id(@p1) order by fk.name, fkc.constraint_column_id`, [`${this.quote(schema)}.${this.quote(table)}`]);
    const map = new Map();
    for (const r of rows) {
      if (!map.has(r.name)) map.set(r.name, { name: r.name, cols: [], refCols: [], refSchema: r.refSchema, refName: r.refName });
      map.get(r.name).cols.push(r.column);
      map.get(r.name).refCols.push(r.refColumn);
    }
    return [...map.values()].map((f) => ({ name: f.name, column: f.cols.join(', '), refSchema: f.refSchema, refName: f.refName, refColumn: f.refCols.join(', ') }));
  }

  async primaryKey(schema, table) {
    const rows = await this.q(`select kcu.column_name as name
      from information_schema.table_constraints tc
      join information_schema.key_column_usage kcu
        on kcu.constraint_name = tc.constraint_name and kcu.table_schema = tc.table_schema and kcu.table_name = tc.table_name
      where tc.constraint_type = 'PRIMARY KEY' and tc.table_schema = @p1 and tc.table_name = @p2
      order by kcu.ordinal_position`, [schema, table]);
    return rows.map((r) => r.name);
  }

  async completionRows() {
    return this.q(`select top 50000 table_schema as s, table_name as t, column_name as c from information_schema.columns
      order by table_schema, table_name, ordinal_position`);
  }
}

module.exports = MssqlDriver;
