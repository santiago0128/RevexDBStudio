'use strict';
const { Worker } = require('worker_threads');
const { BaseDriver } = require('./base');
const WORKER_CODE = require('./sqlite-worker');

/**
 * SQLite. Por defecto ejecuta en un hilo aparte (no bloquea la interfaz y permite cancelar).
 * Si el hilo no se puede crear, usa better-sqlite3 directamente en el proceso principal.
 */
class SqliteDriver extends BaseDriver {
  get defaultSchema() { return 'main'; }
  get dialect() { return 'sqlite'; }
  get supportsRoutines() { return false; }
  get maxParams() { return 30000; }
  get capabilities() { return { ...super.capabilities, cancel: !!this.worker, transactions: true }; }

  dbOpts() { return { readonly: this.cfg.mode === 'readonly', fileMustExist: this.cfg.mode === 'readonly' }; }

  async connect() {
    if (!this.cfg.file) throw new Error('Selecciona un archivo de base de datos SQLite.');
    try {
      await this.startWorker();
    } catch (e) {
      if (e && e.sqlite) throw new Error(e.message);
      // Sin hilos de trabajo: modo directo
      const Database = require('better-sqlite3');
      this.db = new Database(this.cfg.file, this.dbOpts());
    }
  }

  startWorker() {
    return new Promise((resolve, reject) => {
      const w = new Worker(WORKER_CODE, {
        eval: true,
        workerData: { file: this.cfg.file, opts: this.dbOpts(), modulePath: require.resolve('better-sqlite3') },
      });
      this.pending = new Map();
      this.seq = 0;
      let ready = false;
      w.on('message', (m) => {
        if (m.id === 0) {
          ready = true;
          if (m.error) { w.terminate(); reject(Object.assign(new Error(m.error.message), { sqlite: true })); } else { this.worker = w; resolve(); }
          return;
        }
        const p = this.pending.get(m.id);
        if (!p) return;
        this.pending.delete(m.id);
        if (m.error) p.reject(Object.assign(new Error(m.error.message), { code: m.error.code })); else p.resolve(m.result);
      });
      w.on('error', (e) => { if (!ready) reject(e); this.failAll(e); });
      w.on('exit', () => { if (this.worker === w) { this.worker = null; this.failAll(new Error('La conexión SQLite se cerró.')); } });
    });
  }

  failAll(err) {
    if (!this.pending) return;
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }

  call(op, sql, params) {
    if (this.db) {
      // Modo directo
      switch (op) {
        case 'all': return Promise.resolve(this.db.prepare(sql).all(...(params || [])));
        case 'run': {
          const st = this.db.prepare(sql);
          if (st.reader) return Promise.resolve({ reader: true, columns: st.columns().map((c) => c.name), rows: st.raw(true).all() });
          return Promise.resolve({ reader: false, changes: st.run().changes });
        }
        case 'change': return Promise.resolve(this.db.prepare(sql).run(...(params || [])).changes);
        case 'exec': this.db.exec(sql); return Promise.resolve(true);
        case 'inTx': return Promise.resolve(this.db.inTransaction);
        case 'close': this.db.close(); return Promise.resolve(true);
        default: return Promise.reject(new Error(op));
      }
    }
    if (!this.worker) return Promise.reject(new Error('La conexión SQLite está cerrada.'));
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, op, sql, params });
    });
  }

  async close() {
    if (this.worker) { const w = this.worker; await this.call('close').catch(() => {}); this.worker = null; await w.terminate(); }
    if (this.db) this.db.close();
  }

  /** Cancelar: se termina el hilo (se pierde una transacción abierta) y se vuelve a abrir la base. */
  async cancel() {
    if (!this.worker || !this.pending || !this.pending.size) return false;
    const w = this.worker;
    this.worker = null;
    this.failAll(new Error('Consulta cancelada por el usuario (interrupted)'));
    this.inTx = false;
    // SQLite no se puede interrumpir desde fuera del hilo: se abandona el hilo ocupado
    // (termina solo en segundo plano) y se abre otro para seguir trabajando de inmediato.
    w.removeAllListeners('exit');
    w.terminate().catch(() => {});
    await this.startWorker();
    return true;
  }

  async q(sql, params = []) { return this.call('all', sql, params); }

  async run(sql) {
    const r = await this.call('run', sql);
    if (r.reader) return [{ columns: r.columns, rows: r.rows, affected: r.rows.length }];
    return [{ columns: [], rows: null, affected: r.changes }];
  }

  async serverVersion() { return 'SQLite ' + (await this.q('select sqlite_version() as v'))[0].v; }

  async beginTx() { await this.call('exec', 'BEGIN'); this.inTx = true; }
  async commitTx() { try { await this.call('exec', 'COMMIT'); } finally { this.inTx = false; } }
  async rollbackTx() { try { await this.call('exec', 'ROLLBACK'); } finally { this.inTx = false; } }

  async transaction(fn) {
    const exec = (sql, params) => this.call('change', sql, params);
    if (this.inTx) { await fn(exec); return; }
    await this.call('exec', 'BEGIN');
    try {
      await fn(exec);
      await this.call('exec', 'COMMIT');
    } catch (e) {
      await this.call('exec', 'ROLLBACK').catch(() => {});
      throw e;
    }
  }

  async ddl({ kind, schema, name }) {
    const type = kind === 'view' ? 'view' : 'table';
    const rows = await this.q(`SELECT type, sql FROM ${this.quote(schema)}.sqlite_master
      WHERE (type = ? AND name = ?) OR (type IN ('index', 'trigger') AND tbl_name = ? AND sql IS NOT NULL)
      ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'view' THEN 0 WHEN 'index' THEN 1 ELSE 2 END`, [type, name, name]);
    if (!rows.length) throw new Error('Objeto no encontrado');
    return rows.map((r) => r.sql + ';').join('\n\n') + '\n';
  }

  async explain(sql) {
    return { format: 'sqlite', data: await this.q(`EXPLAIN QUERY PLAN ${sql}`) };
  }

  async listSchemas() {
    return (await this.q('PRAGMA database_list')).map((r) => r.name).filter((n) => n !== 'temp');
  }

  async listTables(schema) {
    return (await this.q(`SELECT name FROM ${this.quote(schema)}.sqlite_master
      WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)).map((r) => r.name);
  }

  async listViews(schema) {
    return (await this.q(`SELECT name FROM ${this.quote(schema)}.sqlite_master WHERE type = 'view' ORDER BY name`)).map((r) => r.name);
  }

  async listRoutines() { return []; }

  async listColumns(schema, table) {
    const rows = await this.q(`PRAGMA ${this.quote(schema)}.table_info(${this.quote(table)})`);
    return rows.map((r) => ({ name: r.name, type: r.type, nullable: !r.notnull && !r.pk, default: r.dflt_value, pk: r.pk }));
  }

  async listIndexes(schema, table) {
    const list = await this.q(`PRAGMA ${this.quote(schema)}.index_list(${this.quote(table)})`);
    const out = [];
    for (const ix of list) {
      const cols = await this.q(`PRAGMA ${this.quote(schema)}.index_info(${this.quote(ix.name)})`);
      out.push({ name: ix.name, unique: !!ix.unique, primary: ix.origin === 'pk', columns: cols.map((c) => c.name).join(', ') });
    }
    return out;
  }

  async listForeignKeys(schema, table) {
    const rows = await this.q(`PRAGMA ${this.quote(schema)}.foreign_key_list(${this.quote(table)})`);
    const map = new Map();
    for (const r of rows) {
      if (!map.has(r.id)) map.set(r.id, { name: `fk_${table}_${r.id}`, cols: [], refCols: [], refSchema: schema, refName: r.table });
      map.get(r.id).cols.push(r.from);
      map.get(r.id).refCols.push(r.to || '');
    }
    const out = [];
    for (const f of map.values()) {
      if (f.refCols.some((c) => !c)) {
        try { f.refCols = await this.primaryKey(schema, f.refName); } catch { /* ignorar */ }
      }
      out.push({ name: f.name, column: f.cols.join(', '), refSchema: f.refSchema, refName: f.refName, refColumn: f.refCols.join(', ') });
    }
    return out;
  }

  async primaryKey(schema, table) {
    const cols = await this.listColumns(schema, table);
    return cols.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
  }

  async completionRows() {
    const out = [];
    for (const s of await this.listSchemas()) {
      const objs = [...(await this.listTables(s)), ...(await this.listViews(s))];
      for (const t of objs) {
        const cols = await this.q(`PRAGMA ${this.quote(s)}.table_info(${this.quote(t)})`);
        if (!cols.length) out.push({ s, t, c: null });
        for (const c of cols) out.push({ s, t, c: c.name });
      }
    }
    return out;
  }
}

module.exports = SqliteDriver;
