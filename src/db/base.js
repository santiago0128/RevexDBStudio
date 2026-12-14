'use strict';

/** Convierte cualquier valor devuelto por un driver en algo serializable por IPC. */
function ser(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'bigint') return v.toString();
  if (typeof v === 'number') return Number.isFinite(v) ? v : String(v);
  if (typeof v === 'boolean' || typeof v === 'string') return v;
  if (Buffer.isBuffer(v)) return '0x' + v.toString('hex');
  if (v instanceof Uint8Array) return '0x' + Buffer.from(v).toString('hex');
  if (v instanceof Date) {
    if (isNaN(v.getTime())) return null;
    return v.toISOString().replace('T', ' ').replace('Z', '').replace(/\.000$/, '');
  }
  if (v && v._bsontype === 'ObjectId') return v.toHexString();
  if (v && (v._bsontype === 'Decimal128' || v._bsontype === 'Long' || v._bsontype === 'Int32' || v._bsontype === 'Double')) return v.toString();
  try {
    return JSON.stringify(v, (_k, x) => {
      if (typeof x === 'bigint') return x.toString();
      if (x && x.type === 'Buffer' && Array.isArray(x.data)) return '0x' + Buffer.from(x.data).toString('hex');
      return x;
    });
  } catch { return String(v); }
}

function serRows(rows, maxRows) {
  const truncated = maxRows > 0 && rows.length > maxRows;
  const src = truncated ? rows.slice(0, maxRows) : rows;
  return { rows: src.map((r) => r.map(ser)), truncated };
}

class BaseDriver {
  constructor(cfg) {
    this.cfg = cfg;
  }

  /** Lo que el motor sabe hacer; la interfaz se adapta a esto. */
  get capabilities() {
    return {
      kind: 'sql', language: 'sql', edit: true, explain: true, cancel: false, ddl: true,
      routines: this.supportsRoutines, alter: true, import: true, er: true, compare: true, transactions: false,
      setSchema: false,
    };
  }

  /**
   * Esquema por defecto de la sesión, elegido en cada consola: las tablas sin esquema se buscan ahí.
   * null = el predeterminado de la conexión. Se recuerda para no repetir el cambio en cada consulta.
   */
  async useSchema(schema) {
    const want = schema || null;
    if (this._schema === want || (this._schema === undefined && !want)) return;
    if (!this.capabilities.setSchema) return;
    await this.applySchema(want);
    this._schema = want;
  }

  /** Olvida el esquema aplicado (p. ej. tras un ROLLBACK que deshizo el cambio). */
  forgetSchema() { if (this._schema !== undefined) this._schema = '__desconocido__'; }

  async applySchema() { /* cada motor que lo admite lo implementa */ }

  get defaultSchema() { return null; }
  get supportsRoutines() { return true; }
  get dialect() { return 'generic'; }

  quote(id) { return '"' + String(id).replace(/"/g, '""') + '"'; }
  ph() { return '?'; }

  qname(schema, table) {
    return schema ? `${this.quote(schema)}.${this.quote(table)}` : this.quote(table);
  }

  pageSql(base, orderBy, limit, offset) {
    let s = base;
    if (orderBy) s += ` ORDER BY ${orderBy}`;
    if (limit) s += ` LIMIT ${limit | 0} OFFSET ${offset | 0}`;
    return s;
  }

  defaultInsert(t) { return `INSERT INTO ${t} DEFAULT VALUES`; }

  /** Ajustes de sesión tras conectar (modo solo lectura, formatos…). */
  async afterConnect() {}

  /* Transacciones manuales (auto-commit desactivado) */
  async beginTx() { throw new Error('Este motor no admite transacciones manuales.'); }
  async commitTx() { throw new Error('Este motor no admite transacciones manuales.'); }
  async rollbackTx() { throw new Error('Este motor no admite transacciones manuales.'); }

  /** Claves foráneas de otras tablas que apuntan a esta (navegación inversa). */
  async listReferencingKeys(schema, table) {
    const out = [];
    for (const t of await this.listTables(schema)) {
      for (const f of await this.listForeignKeys(schema, t).catch(() => [])) {
        if (f.refName === table && (f.refSchema || schema) === schema) out.push({ schema, table: t, name: f.name, column: f.column, refColumn: f.refColumn });
      }
    }
    return out;
  }

  /** Cancela la consulta en curso. Devuelve true si se pudo pedir la cancelación. */
  async cancel() { return false; }

  /** Árbol de navegación con carga perezosa. */
  async tree(node) {
    if (!node) {
      const schemas = await this.listSchemas();
      return schemas.map((s) => ({ kind: 'schema', label: s, schema: s, hasChildren: true, isDefault: s === this.defaultSchema }));
    }
    const { schema, table } = node;
    switch (node.kind) {
      case 'schema': {
        const out = [
          { kind: 'folder-tables', label: 'tablas', schema, hasChildren: true },
          { kind: 'folder-views', label: 'vistas', schema, hasChildren: true },
        ];
        if (this.supportsRoutines) out.push({ kind: 'folder-routines', label: 'rutinas', schema, hasChildren: true });
        return out;
      }
      case 'folder-tables':
        return (await this.listTables(schema)).map((t) => ({ kind: 'table', label: t, schema, table: t, hasChildren: true }));
      case 'folder-views':
        return (await this.listViews(schema)).map((t) => ({ kind: 'view', label: t, schema, table: t, hasChildren: true }));
      case 'folder-routines':
        return (await this.listRoutines(schema)).map((r) => ({
          kind: 'routine', label: r.name, routine: r.id || r.name, routineType: r.type, detail: (r.type || '').toLowerCase(), schema, hasChildren: false,
        }));
      case 'table':
        return [
          { kind: 'folder-columns', label: 'columnas', schema, table, hasChildren: true },
          { kind: 'folder-indexes', label: 'índices', schema, table, hasChildren: true },
          { kind: 'folder-fks', label: 'claves foráneas', schema, table, hasChildren: true },
        ];
      case 'view':
        return [{ kind: 'folder-columns', label: 'columnas', schema, table, hasChildren: true }];
      case 'folder-columns': {
        const cols = await this.listColumns(schema, table);
        let pk = [];
        try { pk = await this.primaryKey(schema, table); } catch { /* vistas */ }
        return cols.map((c) => ({
          kind: 'column', label: c.name, schema, table, hasChildren: false, pk: pk.includes(c.name),
          detail: `${c.type || ''}${c.nullable === false ? ' not null' : ''}${c.default != null ? ' = ' + c.default : ''}`.trim(),
        }));
      }
      case 'folder-indexes':
        return (await this.listIndexes(schema, table)).map((i) => ({
          kind: 'index', label: i.name, schema, table, hasChildren: false,
          detail: `${i.unique ? 'unique ' : ''}(${i.columns})`,
        }));
      case 'folder-fks':
        return (await this.listForeignKeys(schema, table)).map((f) => ({
          kind: 'fk', label: f.name, schema, table, hasChildren: false,
          detail: `${f.column} → ${f.refSchema && f.refSchema !== schema ? f.refSchema + '.' : ''}${f.refName}.${f.refColumn}`,
        }));
      default:
        return [];
    }
  }

  async tableData({ schema, table, where, orderBy, limit, offset, withCount = true }) {
    const from = this.qname(schema, table);
    const w = where && where.trim() ? ` WHERE ${where}` : '';
    let pk = [];
    try { pk = await this.primaryKey(schema, table); } catch { /* sin PK */ }
    // Sin ORDER BY explícito, ordenar por la clave primaria para que la paginación sea estable
    const order = (orderBy && orderBy.trim()) || pk.map((c) => this.quote(c)).join(', ');
    const sql = this.pageSql(`SELECT * FROM ${from}${w}`, order, limit, offset);
    const [res] = await this.run(sql);
    let total = null;
    if (withCount) {
      const cnt = await this.run(`SELECT COUNT(*) FROM ${from}${w}`);
      total = Number(cnt[0].rows[0][0]);
    }
    let colsMeta = [];
    try { colsMeta = await this.listColumns(schema, table); } catch { /* ignorar */ }
    let fks = [];
    try { fks = await this.listForeignKeys(schema, table); } catch { /* ignorar */ }
    return { columns: res.columns, rows: res.rows || [], total, pk, sql, colsMeta, fks };
  }

  /**
   * Aplica cambios de la grilla dentro de una transacción.
   * `exact`: la tabla no tiene clave primaria y cada fila se identifica por sus columnas;
   * entonces cada UPDATE/DELETE debe afectar exactamente a UNA fila o se revierte todo.
   */
  async applyChanges({ schema, table, updates = [], inserts = [], deletes = [], exact = false }) {
    const t = this.qname(schema, table);
    const stmts = [];
    // Igualdad que también encuentra los NULL (col = NULL nunca es cierto en SQL)
    const whereOf = (obj, start) => {
      const params = [];
      let i = start;
      const sql = Object.keys(obj).map((k) => {
        if (obj[k] === null || obj[k] === undefined) return `${this.quote(k)} IS NULL`;
        params.push(obj[k]);
        return `${this.quote(k)} = ${this.ph(++i)}`;
      }).join(' AND ');
      return { sql, params };
    };
    for (const d of deletes) {
      const w = whereOf(d, 0);
      stmts.push({ sql: `DELETE FROM ${t} WHERE ${w.sql}`, params: w.params, expectOne: true });
    }
    for (const u of updates) {
      const set = Object.keys(u.set);
      const w = whereOf(u.where, set.length);
      const sql = `UPDATE ${t} SET ${set.map((c, i) => `${this.quote(c)} = ${this.ph(i + 1)}`).join(', ')} WHERE ${w.sql}`;
      stmts.push({ sql, params: [...set.map((c) => u.set[c]), ...w.params], expectOne: true });
    }
    for (const ins of inserts) {
      const cols = Object.keys(ins);
      if (!cols.length) { stmts.push({ sql: this.defaultInsert(t), params: [] }); continue; }
      stmts.push({
        sql: `INSERT INTO ${t} (${cols.map((c) => this.quote(c)).join(', ')}) VALUES (${cols.map((_, i) => this.ph(i + 1)).join(', ')})`,
        params: cols.map((c) => ins[c]),
      });
    }
    let affected = 0;
    await this.transaction(async (exec) => {
      for (const s of stmts) {
        const n = await exec(s.sql, s.params);
        if (s.expectOne && n === 0) throw new Error(`Ninguna fila coincidió (¿la modificó otra sesión?):\n${s.sql}`);
        if (s.expectOne && exact && n > 1) {
          throw new Error(`Hay ${n} filas idénticas y la tabla no tiene clave primaria: no se puede saber cuál cambiar, así que no se guardó nada.\n${s.sql}`);
        }
        affected += n;
      }
    });
    return { affected, statements: stmts.map((s) => s.sql) };
  }

  /** Máximo de parámetros por sentencia para las inserciones masivas. */
  get maxParams() { return 30000; }

  /** Inserción masiva (importación) en lotes, dentro de una transacción. */
  async insertRows({ schema, table, columns, rows }) {
    const t = this.qname(schema, table);
    const cols = columns.map((c) => this.quote(c)).join(', ');
    const perRow = Math.max(1, columns.length);
    const batch = Math.max(1, Math.min(500, Math.floor(this.maxParams / perRow)));
    let inserted = 0;
    await this.transaction(async (exec) => {
      for (let i = 0; i < rows.length; i += batch) {
        const chunk = rows.slice(i, i + batch);
        let p = 0;
        const values = chunk.map(() => `(${columns.map(() => this.ph(++p)).join(', ')})`).join(', ');
        const params = chunk.flat();
        await exec(`INSERT INTO ${t} (${cols}) VALUES ${values}`, params);
        inserted += chunk.length;
      }
    });
    return { inserted };
  }

  /** Modelo completo de un esquema (tablas, columnas, PK, FK, índices): diagrama ER y comparación. */
  async schemaModel(schema, { maxTables = 300 } = {}) {
    const names = (await this.listTables(schema)).slice(0, maxTables);
    const tables = [];
    for (const name of names) {
      // En orden: muchos drivers usan una sola conexión
      const columns = await this.listColumns(schema, name).catch(() => []);
      const pk = await this.primaryKey(schema, name).catch(() => []);
      const fks = await this.listForeignKeys(schema, name).catch(() => []);
      const indexes = await this.listIndexes(schema, name).catch(() => []);
      tables.push({ name, schema, columns, pk, fks, indexes });
    }
    let views = [];
    try { views = await this.listViews(schema); } catch { /* ignorar */ }
    return { engine: this.cfg.engine, schema, tables, views, truncated: names.length >= maxTables };
  }

  /** DDL de un objeto. Por defecto se genera a partir de los metadatos. */
  async ddl({ kind, schema, name }) {
    if (kind === 'table') return this.generateTableDdl(schema, name);
    throw new Error('Este motor no puede mostrar el DDL de este tipo de objeto.');
  }

  async generateTableDdl(schema, name) {
    const cols = await this.listColumns(schema, name);
    const pk = await this.primaryKey(schema, name).catch(() => []);
    const fks = await this.listForeignKeys(schema, name).catch(() => []);
    const idx = await this.listIndexes(schema, name).catch(() => []);
    const t = this.qname(schema, name);
    const lines = cols.map((c) => {
      let type = c.type;
      let dflt = c.default;
      if (this.dialect === 'postgres' && /^nextval\(/i.test(String(dflt || ''))) {
        type = /bigint/i.test(type) ? 'bigserial' : /smallint/i.test(type) ? 'smallserial' : 'serial';
        dflt = null;
      }
      if (c.identity) type += ' GENERATED BY DEFAULT AS IDENTITY';
      return `  ${this.quote(c.name)} ${type}${c.nullable === false ? ' NOT NULL' : ''}${dflt != null ? ' DEFAULT ' + dflt : ''}`;
    });
    if (pk.length) lines.push(`  PRIMARY KEY (${pk.map((c) => this.quote(c)).join(', ')})`);
    const byName = new Map();
    for (const f of fks) {
      if (!byName.has(f.name)) byName.set(f.name, { ...f, cols: [], refCols: [] });
      byName.get(f.name).cols.push(...String(f.column).split(/,\s*/));
      byName.get(f.name).refCols.push(...String(f.refColumn).split(/,\s*/));
    }
    for (const f of byName.values()) {
      lines.push(`  CONSTRAINT ${this.quote(f.name)} FOREIGN KEY (${[...new Set(f.cols)].map((c) => this.quote(c)).join(', ')}) REFERENCES ${this.qname(f.refSchema || schema, f.refName)} (${[...new Set(f.refCols)].map((c) => this.quote(c)).join(', ')})`);
    }
    let out = `CREATE TABLE ${t} (\n${lines.join(',\n')}\n);\n`;
    for (const i of idx) {
      if (i.primary || (pk.length && i.columns === pk.join(', '))) continue;
      if (i.def) { out += `${i.def};\n`; continue; }
      out += `CREATE ${i.unique ? 'UNIQUE ' : ''}INDEX ${this.quote(i.name)} ON ${t} (${String(i.columns).split(/,\s*/).map((c) => this.quote(c)).join(', ')});\n`;
    }
    return out;
  }

  /** Plan de ejecución. Devuelve {format, data}. */
  async explain(sql) {
    const res = await this.run(`EXPLAIN ${sql}`);
    return { format: 'table', columns: res[0].columns, rows: res[0].rows || [] };
  }

  /** Lista de tablas/columnas/rutinas para el autocompletado y el buscador global. */
  async completion() {
    const rows = await this.completionRows();
    const map = new Map();
    for (const r of rows) {
      const key = `${r.s}.${r.t}`;
      if (!map.has(key)) map.set(key, { schema: r.s, name: r.t, columns: [] });
      if (r.c) map.get(key).columns.push(r.c);
    }
    let routines = [];
    try { routines = await this.completionRoutines(); } catch { /* opcional */ }
    return { defaultSchema: this.defaultSchema, tables: [...map.values()], routines };
  }

  async completionRoutines() { return []; }
}

module.exports = { BaseDriver, ser, serRows };
