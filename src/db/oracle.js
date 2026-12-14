'use strict';
const oracledb = require('oracledb');
const { BaseDriver } = require('./base');

// Modo "thin": JavaScript puro, no necesita Oracle Instant Client.
oracledb.fetchAsString = [oracledb.CLOB, oracledb.NCLOB];
oracledb.fetchAsBuffer = [oracledb.BLOB];

const IS_PLSQL = /^\s*(DECLARE|BEGIN|CREATE\s+(OR\s+REPLACE\s+)?((NON)?EDITIONABLE\s+)?(PROCEDURE|FUNCTION|TRIGGER|PACKAGE|TYPE))\b/i;

class OracleDriver extends BaseDriver {
  get defaultSchema() { return (this.cfg.user || '').toUpperCase(); }
  get dialect() { return 'oracle'; }
  get capabilities() { return { ...super.capabilities, cancel: true, transactions: true, setSchema: true }; }

  async applySchema(schema) {
    const s = schema || this.defaultSchema;
    if (s) await this.run(`ALTER SESSION SET CURRENT_SCHEMA = ${this.quote(s)}`);
  }

  async beginTx() { this.inTx = true; }
  async commitTx() { try { await this.conn.commit(); } finally { this.inTx = false; } }
  async rollbackTx() { try { await this.conn.rollback(); } finally { this.inTx = false; } }
  get maxParams() { return 1000; }
  ph(i) { return ':' + i; }

  pageSql(base, orderBy, limit, offset) {
    let s = base;
    if (orderBy) s += ` ORDER BY ${orderBy}`;
    if (limit) s += ` OFFSET ${offset | 0} ROWS FETCH NEXT ${limit | 0} ROWS ONLY`;
    return s;
  }

  defaultInsert() { throw new Error('En Oracle hay que indicar al menos un valor para insertar una fila.'); }

  async connect() {
    const c = this.cfg;
    const service = c.database || 'XEPDB1';
    this.conn = await oracledb.getConnection({
      user: c.user,
      password: c.password,
      connectString: `${c.host || 'localhost'}:${Number(c.port) || 1521}/${service}`,
      connectTimeout: 10,
    });
    // Fechas como texto con un formato estable (sin conversiones de zona horaria)
    await this.conn.execute(`ALTER SESSION SET NLS_DATE_FORMAT = 'YYYY-MM-DD HH24:MI:SS'
      NLS_TIMESTAMP_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF' NLS_TIMESTAMP_TZ_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF TZH:TZM'`);
  }

  async afterConnect() {
    if (this.cfg.mode === 'readonly') await this.conn.execute('SET TRANSACTION READ ONLY');
  }

  async close() { if (this.conn) await this.conn.close().catch(() => {}); }

  async cancel() { if (!this.conn) return false; await this.conn.break(); return true; }

  execOpts(extra) {
    return {
      outFormat: oracledb.OUT_FORMAT_ARRAY,
      autoCommit: this.cfg.mode !== 'readonly' && !this.inTx,
      fetchTypeHandler: (meta) => {
        if ([oracledb.DB_TYPE_DATE, oracledb.DB_TYPE_TIMESTAMP, oracledb.DB_TYPE_TIMESTAMP_TZ, oracledb.DB_TYPE_TIMESTAMP_LTZ].includes(meta.dbType)) {
          return { type: oracledb.STRING };
        }
        if (meta.dbType === oracledb.DB_TYPE_NUMBER && (meta.precision > 15 || meta.precision === 0)) return { type: oracledb.STRING };
        return undefined;
      },
      ...extra,
    };
  }

  async q(sql, params = []) {
    const r = await this.conn.execute(sql, params, { outFormat: oracledb.OUT_FORMAT_OBJECT });
    // Oracle devuelve los alias en mayúsculas: se normalizan a minúsculas.
    return (r.rows || []).map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k.toLowerCase().replace(/_(\w)/g, (_m, ch) => ch.toUpperCase()), v])));
  }

  async run(sql) {
    let text = sql.trim();
    if (!IS_PLSQL.test(text)) text = text.replace(/;\s*$/, '');
    const r = await this.conn.execute(text, [], this.execOpts());
    if (r.metaData) return [{ columns: r.metaData.map((m) => m.name), rows: r.rows || [], affected: (r.rows || []).length }];
    return [{ columns: [], rows: null, affected: r.rowsAffected }];
  }

  async serverVersion() {
    const r = await this.q("select banner as v from v$version where rownum = 1").catch(() => [{ v: 'Oracle ' + this.conn.oracleServerVersionString }]);
    return r[0].v;
  }

  async transaction(fn) {
    const exec = async (sql, params) => (await this.conn.execute(sql, params, { autoCommit: false })).rowsAffected || 0;
    if (this.inTx) { await fn(exec); return; }
    try {
      await fn(exec);
      await this.conn.commit();
    } catch (e) {
      await this.conn.rollback().catch(() => {});
      throw e;
    }
  }

  async listSchemas() {
    const rows = await this.q(`select username as name from all_users
      where oracle_maintained = 'N' or username = user order by case when username = user then 0 else 1 end, username`)
      .catch(() => this.q('select username as name from all_users order by username'));
    return rows.map((r) => r.name);
  }

  async listTables(schema) {
    return (await this.q(`select table_name as name from all_tables where owner = :1 and nested = 'NO'
      and table_name not like 'BIN$%' order by 1`, [schema])).map((r) => r.name);
  }

  async listViews(schema) {
    return (await this.q(`select view_name as name from all_views where owner = :1
      union all select mview_name from all_mviews where owner = :1 order by 1`, [schema])).map((r) => r.name);
  }

  async listRoutines(schema) {
    return this.q(`select object_name as name, object_type || ':' || object_name as id, object_type as type from all_objects
      where owner = :1 and object_type in ('PROCEDURE', 'FUNCTION', 'PACKAGE') order by 1`, [schema]);
  }

  async listColumns(schema, table) {
    const rows = await this.q(`select column_name as name, data_type as dt, data_length as len, data_precision as prec,
        data_scale as scale, nullable as nul, data_default as dflt
      from all_tab_columns where owner = :1 and table_name = :2 order by column_id`, [schema, table]);
    return rows.map((r) => {
      let type = r.dt;
      if (['VARCHAR2', 'NVARCHAR2', 'CHAR', 'NCHAR', 'RAW'].includes(r.dt)) type += `(${r.len})`;
      else if (r.dt === 'NUMBER' && r.prec != null) type += `(${r.prec}${r.scale ? ',' + r.scale : ''})`;
      return { name: r.name, type, nullable: r.nul === 'Y', default: r.dflt != null ? String(r.dflt).trim() : null };
    });
  }

  async listIndexes(schema, table) {
    const rows = await this.q(`select i.index_name as name, i.uniqueness as uq, c.column_name as col
      from all_indexes i join all_ind_columns c on c.index_owner = i.owner and c.index_name = i.index_name
      where i.table_owner = :1 and i.table_name = :2 order by i.index_name, c.column_position`, [schema, table]);
    const pk = await this.q(`select index_name as name from all_constraints where owner = :1 and table_name = :2 and constraint_type = 'P'`, [schema, table]);
    const pkName = pk[0] && pk[0].name;
    const map = new Map();
    for (const r of rows) {
      if (!map.has(r.name)) map.set(r.name, { name: r.name, unique: r.uq === 'UNIQUE', primary: r.name === pkName, cols: [] });
      map.get(r.name).cols.push(r.col);
    }
    return [...map.values()].map((x) => ({ name: x.name, unique: x.unique, primary: x.primary, columns: x.cols.join(', ') }));
  }

  async listForeignKeys(schema, table) {
    const rows = await this.q(`select c.constraint_name as name, cc.column_name as col, r.owner as ref_schema,
        r.table_name as ref_name, rc.column_name as ref_col
      from all_constraints c
      join all_cons_columns cc on cc.owner = c.owner and cc.constraint_name = c.constraint_name
      join all_constraints r on r.owner = c.r_owner and r.constraint_name = c.r_constraint_name
      join all_cons_columns rc on rc.owner = r.owner and rc.constraint_name = r.constraint_name and rc.position = cc.position
      where c.constraint_type = 'R' and c.owner = :1 and c.table_name = :2 order by c.constraint_name, cc.position`, [schema, table]);
    const map = new Map();
    for (const r of rows) {
      if (!map.has(r.name)) map.set(r.name, { name: r.name, cols: [], refCols: [], refSchema: r.refSchema, refName: r.refName });
      map.get(r.name).cols.push(r.col);
      map.get(r.name).refCols.push(r.refCol);
    }
    return [...map.values()].map((f) => ({ name: f.name, column: f.cols.join(', '), refSchema: f.refSchema, refName: f.refName, refColumn: f.refCols.join(', ') }));
  }

  async primaryKey(schema, table) {
    const rows = await this.q(`select cc.column_name as name from all_constraints c
      join all_cons_columns cc on cc.owner = c.owner and cc.constraint_name = c.constraint_name
      where c.constraint_type = 'P' and c.owner = :1 and c.table_name = :2 order by cc.position`, [schema, table]);
    return rows.map((r) => r.name);
  }

  async ddl({ kind, schema, name, routine }) {
    let type = kind === 'view' ? 'VIEW' : 'TABLE';
    let obj = name;
    if (kind === 'routine') [type, obj] = String(routine).split(':');
    if (type === 'PACKAGE') type = 'PACKAGE';
    const r = await this.q('select dbms_metadata.get_ddl(:1, :2, :3) as ddl from dual', [type, obj, schema]);
    return String(r[0].ddl).trim() + (kind === 'routine' ? '\n/\n' : ';\n');
  }

  async explain(sql) {
    const id = 'RX' + Date.now();
    await this.conn.execute(`EXPLAIN PLAN SET STATEMENT_ID = '${id}' FOR ${sql.replace(/;\s*$/, '')}`);
    const r = await this.conn.execute(`select plan_table_output from table(dbms_xplan.display('PLAN_TABLE', '${id}', 'TYPICAL'))`, [], { outFormat: oracledb.OUT_FORMAT_ARRAY });
    return { format: 'text', data: r.rows.map((x) => x[0]).join('\n') };
  }

  async completionRows() {
    return this.q(`select owner as s, table_name as t, column_name as c from all_tab_columns
      where owner = :1 order by table_name, column_id fetch first 50000 rows only`, [this.defaultSchema]);
  }

  async completionRoutines() {
    return this.q(`select owner as "schema", object_name as name from all_objects
      where owner = :1 and object_type in ('PROCEDURE','FUNCTION','PACKAGE') order by 2`, [this.defaultSchema]);
  }
}

module.exports = OracleDriver;
