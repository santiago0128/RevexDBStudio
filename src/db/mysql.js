'use strict';
const mysql = require('mysql2/promise');
const { BaseDriver } = require('./base');

const SYS = `('information_schema','mysql','performance_schema','sys')`;

class MySqlDriver extends BaseDriver {
  get defaultSchema() { return this.cfg.database || null; }
  get dialect() { return 'mysql'; }
  quote(id) { return '`' + String(id).replace(/`/g, '``') + '`'; }

  defaultInsert(t) { return `INSERT INTO ${t} () VALUES ()`; }

  async connect() {
    this.conn = await mysql.createConnection({
      ...this.connConfig(),
      dateStrings: true,
      supportBigNumbers: true,
      bigNumberStrings: true,
      multipleStatements: false,
    });
    this.conn.on('error', () => { this.broken = true; });
  }

  get capabilities() { return { ...super.capabilities, cancel: true, transactions: true, setSchema: true }; }

  async applySchema(schema) {
    const db = schema || this.cfg.database;
    if (db) await this.conn.query(`USE ${this.quote(db)}`);
  }

  async beginTx() { await this.conn.beginTransaction(); this.inTx = true; }
  async commitTx() { try { await this.conn.commit(); } finally { this.inTx = false; } }
  async rollbackTx() { try { await this.conn.rollback(); } finally { this.inTx = false; } }

  async listReferencingKeys(schema, table) {
    return this.q(`select table_schema as \`schema\`, table_name as \`table\`, constraint_name as name,
        group_concat(column_name order by ordinal_position separator ', ') as \`column\`,
        group_concat(referenced_column_name order by ordinal_position separator ', ') as refColumn
      from information_schema.key_column_usage
      where referenced_table_schema = ? and referenced_table_name = ?
      group by table_schema, table_name, constraint_name order by 2, 3`, [schema, table]);
  }

  async afterConnect() {
    if (this.cfg.mode === 'readonly') await this.conn.query('SET SESSION TRANSACTION READ ONLY');
  }

  connConfig() {
    const c = this.cfg;
    return {
      host: c.host || 'localhost', port: Number(c.port) || 3306, user: c.user || undefined, password: c.password || undefined,
      database: c.database || undefined, ssl: c.ssl ? { rejectUnauthorized: false } : undefined, connectTimeout: 10000,
    };
  }

  async cancel() {
    if (!this.conn) return false;
    const k = await mysql.createConnection(this.connConfig());
    try { await k.query(`KILL QUERY ${Number(this.conn.threadId)}`); } finally { await k.end().catch(() => {}); }
    return true;
  }

  async ddl({ kind, schema, name, routine }) {
    const t = this.qname(schema, name);
    if (kind === 'table') { const [r] = await this.conn.query(`SHOW CREATE TABLE ${t}`); return r[0]['Create Table'] + ';\n'; }
    if (kind === 'view') { const [r] = await this.conn.query(`SHOW CREATE VIEW ${t}`); return r[0]['Create View'] + ';\n'; }
    if (kind === 'routine') {
      const [type, rname] = String(routine).split(':');
      const [r] = await this.conn.query(`SHOW CREATE ${type === 'FUNCTION' ? 'FUNCTION' : 'PROCEDURE'} ${this.qname(schema, rname)}`);
      return (r[0]['Create Procedure'] || r[0]['Create Function'] || '') + ';\n';
    }
    return this.generateTableDdl(schema, name);
  }

  async explain(sql, { analyze = false } = {}) {
    const isMaria = /mariadb/i.test((await this.q('select version() as v'))[0].v);
    const q = analyze ? (isMaria ? `ANALYZE FORMAT=JSON ${sql}` : `EXPLAIN ANALYZE ${sql}`) : `EXPLAIN FORMAT=JSON ${sql}`;
    const [rows] = await this.conn.query({ sql: q, rowsAsArray: true });
    const val = rows[0][0];
    try { return { format: 'mysql', data: typeof val === 'string' ? JSON.parse(val) : val }; } catch { return { format: 'text', data: String(val) }; }
  }

  async completionRoutines() {
    return this.q(`select routine_schema as \`schema\`, routine_name as name from information_schema.routines
      where routine_schema not in ${SYS} order by 1, 2 limit 5000`);
  }

  async close() { if (this.conn) await this.conn.end().catch(() => {}); }

  async q(sql, params = []) { const [rows] = await this.conn.query(sql, params); return rows; }

  async run(sql) {
    const [rows, fields] = await this.conn.query({ sql, rowsAsArray: true });
    // CALL devuelve varios conjuntos de resultados
    if (Array.isArray(fields) && Array.isArray(fields[0])) {
      const out = [];
      rows.forEach((rs, i) => {
        if (Array.isArray(rs) && Array.isArray(fields[i])) out.push({ columns: fields[i].map((f) => f.name), rows: rs, affected: rs.length });
        else if (rs && typeof rs === 'object' && 'affectedRows' in rs) out.push({ columns: [], rows: null, affected: rs.affectedRows });
      });
      return out;
    }
    if (Array.isArray(rows)) return [{ columns: (fields || []).map((f) => f.name), rows, affected: rows.length }];
    return [{ columns: [], rows: null, affected: rows.affectedRows, insertId: rows.insertId }];
  }

  async serverVersion() { return (await this.q('select version() as v'))[0].v; }

  async transaction(fn) {
    const exec = async (sql, params) => { const [r] = await this.conn.execute(sql, params); return r.affectedRows; };
    if (this.inTx) { await fn(exec); return; }
    await this.conn.beginTransaction();
    try {
      await fn(exec);
      await this.conn.commit();
    } catch (e) {
      await this.conn.rollback().catch(() => {});
      throw e;
    }
  }

  async listSchemas() {
    const rows = await this.q(`select schema_name as name from information_schema.schemata
      order by schema_name in ${SYS}, schema_name`);
    return rows.map((r) => r.name);
  }

  async listTables(schema) {
    const rows = await this.q(`select table_name as name from information_schema.tables
      where table_schema = ? and table_type = 'BASE TABLE' order by 1`, [schema]);
    return rows.map((r) => r.name);
  }

  async listViews(schema) {
    const rows = await this.q(`select table_name as name from information_schema.views where table_schema = ? order by 1`, [schema]);
    return rows.map((r) => r.name);
  }

  async listRoutines(schema) {
    return this.q(`select routine_name as name, concat(routine_type, ':', routine_name) as id, routine_type as type from information_schema.routines
      where routine_schema = ? order by 1`, [schema]);
  }

  async listColumns(schema, table) {
    const rows = await this.q(`select column_name as name, column_type as type, is_nullable as nullable,
        column_default as \`default\`, extra as extra
      from information_schema.columns where table_schema = ? and table_name = ? order by ordinal_position`, [schema, table]);
    return rows.map((r) => ({ name: r.name, type: r.type + (r.extra ? ' ' + r.extra : ''), nullable: r.nullable === 'YES', default: r.default === 'NULL' ? null : r.default }));
  }

  async listIndexes(schema, table) {
    const rows = await this.q(`select index_name as name, non_unique as nu,
        group_concat(column_name order by seq_in_index separator ', ') as cols
      from information_schema.statistics where table_schema = ? and table_name = ?
      group by index_name, non_unique order by index_name = 'PRIMARY' desc, index_name`, [schema, table]);
    return rows.map((r) => ({ name: r.name, unique: Number(r.nu) === 0, primary: r.name === 'PRIMARY', columns: r.cols }));
  }

  async listForeignKeys(schema, table) {
    return this.q(`select constraint_name as name, group_concat(column_name order by ordinal_position separator ', ') as \`column\`,
        referenced_table_schema as refSchema, referenced_table_name as refName,
        group_concat(referenced_column_name order by ordinal_position separator ', ') as refColumn
      from information_schema.key_column_usage
      where table_schema = ? and table_name = ? and referenced_table_name is not null
      group by constraint_name, referenced_table_schema, referenced_table_name
      order by constraint_name`, [schema, table]);
  }

  async primaryKey(schema, table) {
    const rows = await this.q(`select column_name as name from information_schema.key_column_usage
      where table_schema = ? and table_name = ? and constraint_name = 'PRIMARY' order by ordinal_position`, [schema, table]);
    return rows.map((r) => r.name);
  }

  async completionRows() {
    return this.q(`select table_schema as s, table_name as t, column_name as c from information_schema.columns
      where table_schema not in ${SYS} order by table_schema, table_name, ordinal_position limit 50000`);
  }
}

module.exports = MySqlDriver;
