'use strict';
/*
 * Herramientas de datos: comparar datos entre tablas, copiar tablas entre conexiones,
 * generar datos de prueba y respaldos / restauración.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');
const { serRows } = require('./db/base');
const { sqlLiteral, quoteIdent } = require('./export');
const ddlgen = require('./shared/ddlgen');
const { splitSql, splitBatches } = require('./shared/sqlsplit');

const MAX_COMPARE = 200000;

function qt(engine, schema, table) { return ddlgen.qualified(engine, schema, table); }

async function allRows(d, schema, table, limit = MAX_COMPARE) {
  const r = await d.tableData({ schema, table, where: '', orderBy: '', limit, offset: 0, withCount: false });
  return { columns: r.columns, rows: serRows(r.rows, 0).rows, pk: r.pk, colsMeta: r.colsMeta };
}

const isNum = (v) => typeof v === 'number' || (typeof v === 'string' && /^-?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(v.trim()));
const DT = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}:\d{2}))?(\.\d+)?(?:Z|[+-]\d{2}(?::?\d{2})?)?$/;
function same(a, b, loose) {
  if (a === null || a === undefined) return b === null || b === undefined;
  if (b === null || b === undefined) return false;
  if (loose && typeof a === 'string' && typeof b === 'string') {
    // Entre motores distintos, las fechas se comparan hasta los segundos (sin zona ni fracción)
    const ma = DT.exec(a.trim()); const mb = DT.exec(b.trim());
    if (ma && mb) return ma[1] === mb[1] && (ma[2] || '00:00:00') === (mb[2] || '00:00:00');
  }
  if (isNum(a) && isNum(b)) return Number(a) === Number(b);
  if (typeof a === 'boolean' || typeof b === 'boolean') return String(a === true || a === 1 || a === '1' || a === 't' || a === 'true') === String(b === true || b === 1 || b === '1' || b === 't' || b === 'true');
  return String(a) === String(b);
}

/* ===================== Comparar datos ===================== */
async function compareData(src, dst, { keyColumns } = {}) {
  const a = await allRows(src.d, src.schema, src.table);
  const b = await allRows(dst.d, dst.schema, dst.table);
  const keys = keyColumns && keyColumns.length ? keyColumns : a.pk;
  if (!keys.length) throw new Error('La tabla de origen no tiene clave primaria: elige las columnas que identifican cada fila.');
  for (const k of keys) {
    if (!a.columns.includes(k) || !b.columns.includes(k)) throw new Error(`La columna clave «${k}» no existe en las dos tablas.`);
  }
  const cols = a.columns.filter((c) => b.columns.includes(c));
  const ai = cols.map((c) => a.columns.indexOf(c));
  const bi = cols.map((c) => b.columns.indexOf(c));
  const ka = keys.map((k) => a.columns.indexOf(k));
  const kb = keys.map((k) => b.columns.indexOf(k));
  const loose = src.d.cfg.engine !== dst.d.cfg.engine;
  const keyOf = (row, idx) => JSON.stringify(idx.map((i) => (isNum(row[i]) ? Number(row[i]) : row[i])));
  const mapB = new Map(b.rows.map((r) => [keyOf(r, kb), r]));
  const seen = new Set();
  const inserts = [];
  const updates = [];
  let equal = 0;
  for (const r of a.rows) {
    const k = keyOf(r, ka);
    seen.add(k);
    const o = mapB.get(k);
    if (!o) { inserts.push(r); continue; }
    const diff = cols.filter((c, i) => !keys.includes(c) && !same(r[ai[i]], o[bi[i]], loose));
    if (diff.length) updates.push({ row: r, old: o, cols: diff }); else equal++;
  }
  const deletes = b.rows.filter((r) => !seen.has(keyOf(r, kb)));

  const engine = dst.d.cfg.engine;
  const t = qt(engine, dst.schema, dst.table);
  const q = (c) => quoteIdent(c, engine);
  const lit = (v) => {
    if (loose && typeof v === 'string') {
      const m = DT.exec(v.trim());
      if (m) return sqlLiteral(m[2] ? `${m[1]} ${m[2]}` : m[1], engine);
    }
    return sqlLiteral(v, engine);
  };
  const where = (r, idx) => keys.map((k, j) => `${q(k)} = ${lit(r[idx[j]])}`).join(' AND ');
  const lines = [`-- Sincronizar ${dst.schema ? dst.schema + '.' : ''}${dst.table} con los datos de ${src.schema ? src.schema + '.' : ''}${src.table}`,
    `-- ${inserts.length} filas nuevas, ${updates.length} modificadas, ${deletes.length} que sobran`, ''];
  for (const r of inserts) lines.push(`INSERT INTO ${t} (${cols.map(q).join(', ')}) VALUES (${ai.map((i) => lit(r[i])).join(', ')});`);
  for (const u of updates) lines.push(`UPDATE ${t} SET ${u.cols.map((c) => `${q(c)} = ${lit(u.row[a.columns.indexOf(c)])}`).join(', ')} WHERE ${where(u.row, ka)};`);
  for (const r of deletes) lines.push(`DELETE FROM ${t} WHERE ${where(r, kb)};`);
  const sample = (list, fn) => list.slice(0, 300).map(fn);
  return {
    keys, columns: cols, equal,
    counts: { inserts: inserts.length, updates: updates.length, deletes: deletes.length, src: a.rows.length, dst: b.rows.length },
    truncated: a.rows.length >= MAX_COMPARE || b.rows.length >= MAX_COMPARE,
    inserts: sample(inserts, (r) => ai.map((i) => r[i])),
    updates: sample(updates, (u) => ({ key: ka.map((i) => u.row[i]), cols: u.cols, from: u.cols.map((c) => u.old[b.columns.indexOf(c)]), to: u.cols.map((c) => u.row[a.columns.indexOf(c)]) })),
    deletes: sample(deletes, (r) => bi.map((i) => r[i])),
    script: lines.join('\n') + '\n',
    statements: lines.filter((l) => l && !l.startsWith('--')),
  };
}

/* ===================== Copiar tabla entre conexiones ===================== */
function genericType(type) {
  const t = String(type || '').toLowerCase();
  const len = Number((/\((\d+)/.exec(t) || [])[1]) || 0;
  if (/bool|bit\b|tinyint\(1\)/.test(t)) return ['boolean', 0];
  if (/^(big|small|tiny|medium)?int|integer|serial|number\(\d+\)$|^long|int(8|16|32|64)/.test(t)) return ['integer', 0];
  if (/numeric|decimal|real|float|double|money|number/.test(t)) return ['decimal', 0];
  if (/timestamp|datetime/.test(t)) return ['datetime', 0];
  if (/^date/.test(t)) return ['date', 0];
  return ['text', len || 255];
}

async function copyTable(src, dst, { mode = 'create', onProgress } = {}) {
  const se = src.d.cfg.engine;
  const de = dst.d.cfg.engine;
  const cols = await src.d.listColumns(src.schema, src.table);
  const pk = await src.d.primaryKey(src.schema, src.table).catch(() => []);
  const targetName = dst.table || src.table;
  const existing = await dst.d.listTables(dst.schema).catch(() => []);
  const exists = existing.some((t) => t.toLowerCase() === targetName.toLowerCase());
  const run = async (sql) => {
    const stmts = de === 'mssql' ? [sql] : splitSql(sql, { dialect: de }).map((x) => x.sql);
    for (const s of stmts) await dst.d.run(s);
  };
  if (exists && mode === 'create') throw new Error(`La tabla «${targetName}» ya existe en el destino. Elige «añadir filas» o «reemplazar».`);
  if (exists && mode === 'replace') await run(`DROP TABLE ${qt(de, dst.schema, targetName)}`);
  if (!exists || mode === 'replace') {
    const columns = cols.map((c) => {
      let type = c.type;
      if (se !== de) { const [g, len] = genericType(c.type); type = ddlgen.typeFor(de, g, len); }
      else if (/^nextval\(/i.test(String(c.default || ''))) type = /bigint/i.test(c.type) ? 'bigserial' : 'serial';
      return { name: c.name, type: String(type).replace(/\s*auto_increment/i, ''), nullable: c.nullable !== false || pk.includes(c.name) ? c.nullable : false, pk: pk.includes(c.name) };
    });
    await run(ddlgen.createTable(de, { schema: dst.schema, name: targetName, columns }).replace(/;\s*$/, ''));
  }
  const names = cols.map((c) => c.name);
  // Conversión de valores entre motores (fechas con zona horaria, booleanos…)
  const conv = cols.map((c) => {
    if (se === de) return (v) => v;
    const [g] = genericType(c.type);
    if (g === 'datetime' || g === 'date') {
      return (v) => {
        if (v === null || v === undefined) return v;
        const m = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}(?::\d{2})?)(\.\d+)?)?/.exec(String(v));
        if (!m) return v;
        return g === 'date' || !m[2] ? m[1] : `${m[1]} ${m[2].length === 5 ? m[2] + ':00' : m[2]}`;
      };
    }
    if (g === 'boolean') return (v) => (v === null || v === undefined ? v : de === 'postgres' ? !!(v === true || v === 1 || v === '1' || v === 't' || v === 'true') : (v === true || v === 1 || v === '1' || v === 't' || v === 'true' ? 1 : 0));
    return (v) => (typeof v === 'boolean' && de !== 'postgres' ? (v ? 1 : 0) : v);
  });
  let offset = 0;
  let copied = 0;
  const page = 5000;
  for (;;) {
    const r = await src.d.tableData({ schema: src.schema, table: src.table, where: '', orderBy: '', limit: page, offset, withCount: false });
    const rows = serRows(r.rows, 0).rows;
    if (!rows.length) break;
    const idx = names.map((n) => r.columns.indexOf(n));
    try {
      await dst.d.insertRows({ schema: dst.schema, table: targetName, columns: names, rows: rows.map((x) => idx.map((i, j) => conv[j](x[i]))) });
    } catch (e) {
      throw new Error(`Error copiando filas ${offset + 1}–${offset + rows.length}: ${String(e.message).split('\n')[0]}`);
    }
    copied += rows.length;
    offset += rows.length;
    if (onProgress) onProgress({ copied });
    if (rows.length < page) break;
  }
  return { copied, table: targetName, created: !exists || mode === 'replace' };
}

/* ===================== Datos de prueba ===================== */
const NOMBRES = ['Ana', 'Luis', 'María', 'Carlos', 'Sofía', 'Juan', 'Valentina', 'Andrés', 'Camila', 'Diego', 'Laura', 'Santiago', 'Isabella', 'Mateo', 'Daniela', 'Sebastián', 'Paula', 'Felipe', 'Natalia', 'Javier'];
const APELLIDOS = ['García', 'Rodríguez', 'Martínez', 'López', 'González', 'Pérez', 'Sánchez', 'Ramírez', 'Torres', 'Flores', 'Gómez', 'Díaz', 'Vargas', 'Castro', 'Rojas', 'Moreno', 'Jiménez', 'Herrera'];
const CIUDADES = ['Bogotá', 'Medellín', 'Cali', 'Barranquilla', 'Cartagena', 'Bucaramanga', 'Pereira', 'Lima', 'Quito', 'Ciudad de México', 'Madrid', 'Buenos Aires', 'Santiago'];
const PAISES = ['Colombia', 'Perú', 'Ecuador', 'México', 'España', 'Argentina', 'Chile'];
const CALLES = ['Calle', 'Carrera', 'Avenida', 'Diagonal', 'Transversal'];
const PALABRAS = 'lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua producto servicio cliente pedido entrega calidad'.split(' ');
const DOMINIOS = ['gmail.com', 'outlook.com', 'yahoo.com', 'empresa.co', 'correo.com'];

const rnd = (n) => Math.floor(Math.random() * n);
const pick = (a) => a[rnd(a.length)];
const pad = (n) => String(n).padStart(2, '0');
const sin = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
function randDate(withTime) {
  const d = new Date(Date.now() - rnd(3 * 365) * 86400000 - rnd(86400) * 1000);
  const base = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return withTime ? `${base} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` : base;
}

/** Decide cómo generar cada columna a partir de su nombre y su tipo. */
function columnGenerator(c, ctx) {
  const n = sin(c.name);
  const t = String(c.type || '').toLowerCase();
  const maxLen = Number((/char\w*\((\d+)/.exec(t) || [])[1]) || 0;
  const cut = (s) => (maxLen ? String(s).slice(0, maxLen) : s);
  const [g] = genericType(t);
  if (ctx.fkValues[c.name]) { const vals = ctx.fkValues[c.name]; return () => (vals.length ? pick(vals) : null); }
  if (/uuid|uniqueidentifier/.test(t) || /(^|_)uuid$|guid/.test(n)) return () => crypto.randomUUID();
  if (/json/.test(t)) return () => JSON.stringify({ origen: 'prueba', valor: rnd(100) });
  if (/correo|email|mail/.test(n)) return (i) => cut(`${sin(pick(NOMBRES))}.${sin(pick(APELLIDOS))}${i}@${pick(DOMINIOS)}`);
  if (/apellido|last_?name|surname/.test(n)) return () => cut(pick(APELLIDOS));
  if (/^(nombre|name|first_?name|nombres)$|nombre_completo|full_?name|cliente$|usuario$|username/.test(n)) {
    return (i) => cut(/user/.test(n) ? `${sin(pick(NOMBRES))}${i}` : /complet|full/.test(n) ? `${pick(NOMBRES)} ${pick(APELLIDOS)}` : pick(NOMBRES));
  }
  if (/telefono|phone|celular|movil|tel$/.test(n)) return () => cut(`3${rnd(10)}${rnd(10)} ${100 + rnd(900)} ${1000 + rnd(9000)}`);
  if (/ciudad|city/.test(n)) return () => cut(pick(CIUDADES));
  if (/pais|country/.test(n)) return () => cut(pick(PAISES));
  if (/direccion|address|domicilio/.test(n)) return () => cut(`${pick(CALLES)} ${1 + rnd(150)} # ${1 + rnd(99)}-${1 + rnd(99)}`);
  if (/url|web|sitio/.test(n)) return () => cut(`https://www.${sin(pick(APELLIDOS))}.com`);
  if (/codigo|code|sku|referencia/.test(n) && g === 'text') return (i) => cut(`COD-${String(i + 1).padStart(6, '0')}`);
  if (g === 'boolean' || /^(es_|is_|activo|active|enabled|habilitado)/.test(n)) {
    return () => (ctx.engine === 'postgres' && /bool/.test(t) ? Math.random() < 0.7 : Math.random() < 0.7 ? 1 : 0);
  }
  if (g === 'datetime') return () => randDate(true);
  if (g === 'date' || /fecha|date|_at$|creado|nacimiento/.test(n)) return () => randDate(/time/.test(t) || ctx.engine === 'mssql' && /datetime/.test(t));
  if (g === 'integer') {
    if (/edad|age/.test(n)) return () => 18 + rnd(60);
    if (/cantidad|qty|quantity|stock|unidades/.test(n)) return () => rnd(200);
    if (/anio|year/.test(n)) return () => 1990 + rnd(36);
    const max = /tinyint/.test(t) ? 100 : /smallint/.test(t) ? 30000 : 100000;
    return () => 1 + rnd(max);
  }
  if (g === 'decimal') {
    if (/precio|price|valor|monto|total|saldo|amount|costo|cost/.test(n)) return () => Math.round((1 + Math.random() * 999) * 100) / 100;
    if (/porcentaje|percent|tasa|rate/.test(n)) return () => Math.round(Math.random() * 10000) / 100;
    return () => Math.round(Math.random() * 100000) / 100;
  }
  if (/descripcion|description|comentario|comment|nota|observacion|detalle|texto|text|mensaje/.test(n) || /text|clob/.test(t)) {
    return () => cut(Array.from({ length: 4 + rnd(10) }, () => pick(PALABRAS)).join(' ').replace(/^./, (x) => x.toUpperCase()) + '.');
  }
  if (/estado|status/.test(n)) return () => cut(pick(['activo', 'inactivo', 'pendiente', 'completado']));
  if (/tipo|type|categoria|category/.test(n)) return () => cut(pick(['A', 'B', 'C', 'general', 'especial']));
  return (i) => cut(`${pick(PALABRAS)} ${i + 1}`);
}

async function generateTestData(d, schema, table, count, { onProgress } = {}) {
  const cols = await d.listColumns(schema, table);
  const pk = await d.primaryKey(schema, table).catch(() => []);
  const fks = await d.listForeignKeys(schema, table).catch(() => []);
  const engine = d.cfg.engine;
  const fkValues = {};
  for (const f of fks) {
    if (String(f.column).includes(',')) continue;
    const r = await d.tableData({ schema: f.refSchema || schema, table: f.refName, where: '', orderBy: '', limit: 2000, offset: 0, withCount: false });
    const i = r.columns.indexOf(String(f.refColumn));
    fkValues[f.column] = i >= 0 ? r.rows.map((x) => x[i]).filter((v) => v !== null && v !== undefined).map((v) => (typeof v === 'bigint' ? v.toString() : v)) : [];
    if (!fkValues[f.column].length) throw new Error(`La tabla referenciada «${f.refName}» está vacía: genera primero sus datos (la columna ${f.column} es clave foránea).`);
  }
  // Columnas que el motor llena solo (autoincrementales, identidad, serial)
  const auto = (c) => /nextval\(|auto_increment|identity|generated/i.test(`${c.default || ''} ${c.type || ''}`) || c.identity
    || (engine === 'sqlite' && pk.length === 1 && pk[0] === c.name && /^integer$/i.test(c.type || ''));
  const use = cols.filter((c) => !auto(c));
  // Claves primarias numéricas que no son automáticas: continuar desde el máximo
  let nextPk = {};
  for (const c of use.filter((x) => pk.includes(x.name) && genericType(x.type)[0] === 'integer')) {
    const r = await d.run(`SELECT MAX(${d.quote(c.name)}) FROM ${d.qname(schema, table)}`);
    nextPk[c.name] = Number(r[0].rows[0][0] || 0) + 1;
  }
  const ctx = { engine, fkValues };
  const gens = use.map((c) => {
    if (nextPk[c.name] !== undefined) return () => nextPk[c.name]++;
    const gfn = columnGenerator(c, ctx);
    const nullable = c.nullable !== false && !pk.includes(c.name) && !fkValues[c.name];
    return (i) => (nullable && Math.random() < 0.05 ? null : gfn(i));
  });
  const names = use.map((c) => c.name);
  let done = 0;
  const batch = 1000;
  while (done < count) {
    const n = Math.min(batch, count - done);
    const rows = Array.from({ length: n }, (_x, k) => gens.map((g) => g(done + k)));
    await d.insertRows({ schema, table, columns: names, rows });
    done += n;
    if (onProgress) onProgress({ done, count });
  }
  return { inserted: done, columns: names };
}

/* ===================== Respaldos ===================== */
function which(cmd) {
  return new Promise((resolve) => {
    execFile(process.platform === 'win32' ? 'where' : 'which', [cmd], (err, out) => resolve(err ? null : String(out).split(/\r?\n/)[0].trim() || null));
  });
}

async function backupTools(cfg) {
  const out = { native: null };
  if (cfg.ssh && cfg.ssh.enabled) return out;
  if (cfg.engine === 'postgres') out.native = await which('pg_dump');
  if (cfg.engine === 'mysql') out.native = (await which('mysqldump')) || (await which('mariadb-dump'));
  return out;
}

/** Orden de creación: primero las tablas referenciadas. */
function orderTables(model) {
  const byName = new Map(model.tables.map((t) => [t.name, t]));
  const done = new Set();
  const out = [];
  const visit = (t, stack = new Set()) => {
    if (done.has(t.name) || stack.has(t.name)) return;
    stack.add(t.name);
    for (const f of t.fks) { const r = byName.get(f.refName); if (r && r.name !== t.name) visit(r, stack); }
    done.add(t.name);
    out.push(t);
  };
  model.tables.forEach((t) => visit(t));
  return out;
}

async function backup(d, schema, file, { useNative, onProgress } = {}) {
  const engine = d.cfg.engine;
  if (engine === 'sqlite') {
    if (fs.existsSync(file)) fs.unlinkSync(file);
    await d.run(`VACUUM ${d.quote(schema)} INTO ${sqlLiteral(file, 'sqlite')}`);
    return { file, kind: 'copia del archivo SQLite', size: fs.statSync(file).size };
  }
  if (engine === 'redis') throw new Error('Para Redis usa el respaldo del propio servidor (comando BGSAVE / archivo RDB).');
  if (engine === 'mongo') return backupMongo(d, schema, file, onProgress);
  if (useNative) return backupNative(d.cfg, schema, file, useNative);

  const model = await d.schemaModel(schema, { maxTables: 5000 });
  const tables = orderTables(model);
  const out = fs.createWriteStream(file, { encoding: 'utf8' });
  const w = (s) => new Promise((res) => (out.write(s) ? res() : out.once('drain', res)));
  const go = engine === 'mssql' ? '\nGO\n' : '\n';
  await w(`-- Respaldo de «${schema}» (${engine}) generado por RevexDBStudio el ${new Date().toLocaleString()}\n`);
  await w(`-- Equipo: ${os.hostname()} · ${tables.length} tablas, ${model.views.length} vistas\n\n`);
  if (engine === 'mysql') await w('SET FOREIGN_KEY_CHECKS = 0;\n\n');
  let rowsTotal = 0;
  for (let ti = 0; ti < tables.length; ti++) {
    const t = tables[ti];
    let ddl;
    try { ddl = await d.ddl({ kind: 'table', schema, name: t.name }); } catch { ddl = await d.generateTableDdl(schema, t.name); }
    await w(`-- Tabla ${t.name}\n${ddl.trim()}${engine === 'mssql' ? '' : ''}${go}\n`);
    const cols = t.columns.map((c) => c.name);
    const q = cols.map((c) => quoteIdent(c, engine)).join(', ');
    // MySQL: nombres sin base de datos (como mysqldump) para poder restaurar en otra base
    const tn = engine === 'mysql' ? quoteIdent(t.name, engine) : qt(engine, schema, t.name);
    let offset = 0;
    let n = 0;
    for (;;) {
      const r = await d.tableData({ schema, table: t.name, where: '', orderBy: '', limit: 2000, offset, withCount: false });
      const rows = serRows(r.rows, 0).rows;
      if (!rows.length) break;
      const idx = cols.map((c) => r.columns.indexOf(c));
      let chunk = '';
      for (const row of rows) { chunk += `INSERT INTO ${tn} (${q}) VALUES (${idx.map((i) => sqlLiteral(row[i], engine)).join(', ')});\n`; n++; }
      await w(chunk + (engine === 'mssql' ? 'GO\n' : ''));
      offset += rows.length;
      if (onProgress) onProgress({ table: t.name, tableIndex: ti + 1, tables: tables.length, rows: rowsTotal + n });
      if (rows.length < 2000) break;
    }
    rowsTotal += n;
    if (engine === 'postgres') {
      // Ajustar las secuencias (serial / identity) al máximo cargado
      for (const c of t.columns.filter((x) => /^nextval\(/i.test(String(x.default || '')) || x.identity)) {
        await w(`SELECT setval(pg_get_serial_sequence(${sqlLiteral(`${quoteIdent(schema, engine)}.${quoteIdent(t.name, engine)}`, engine)}, ${sqlLiteral(c.name, engine)}), COALESCE((SELECT MAX(${quoteIdent(c.name, engine)}) FROM ${tn}), 0) + 1, false);\n`);
      }
    }
    await w('\n');
  }
  for (const v of model.views) {
    try { await w(`-- Vista ${v}\n${(await d.ddl({ kind: 'view', schema, name: v })).trim()}${go}\n`); } catch { /* sin permiso */ }
  }
  if (engine === 'mysql') await w('SET FOREIGN_KEY_CHECKS = 1;\n');
  await new Promise((res) => out.end(res));
  return { file, kind: 'script SQL', tables: tables.length, rows: rowsTotal, size: fs.statSync(file).size };
}

function backupNative(cfg, schema, file, bin) {
  return new Promise((resolve, reject) => {
    let args; const env = { ...process.env };
    if (cfg.engine === 'postgres') {
      args = ['-h', cfg.host || 'localhost', '-p', String(cfg.port || 5432), '-U', cfg.user || 'postgres', '-d', cfg.database || 'postgres', '-n', schema, '--no-owner', '-f', file];
      env.PGPASSWORD = cfg.password || '';
    } else {
      args = ['-h', cfg.host || 'localhost', '-P', String(cfg.port || 3306), '-u', cfg.user || 'root', '--routines', '--single-transaction', `--result-file=${file}`, schema];
      env.MYSQL_PWD = cfg.password || '';
    }
    const p = spawn(bin, args, { env });
    let err = '';
    p.stderr.on('data', (x) => { err += x; });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve({ file, kind: path.basename(bin), size: fs.statSync(file).size }) : reject(new Error(err.trim() || `${bin} terminó con código ${code}`))));
  });
}

async function backupMongo(d, schema, file, onProgress) {
  const { BSON } = require('mongodb');
  const db = d.client.db(schema);
  const names = await d.listTables(schema);
  const out = { format: 'revexdbstudio-mongo', database: schema, created: new Date().toISOString(), collections: {} };
  let i = 0;
  for (const n of names) {
    const docs = await db.collection(n).find({}).toArray();
    const idx = (await db.collection(n).indexes()).filter((x) => x.name !== '_id_').map(({ key, name, unique }) => ({ key, name, unique }));
    out.collections[n] = { indexes: idx, documents: JSON.parse(BSON.EJSON.stringify(docs, { relaxed: false })) };
    if (onProgress) onProgress({ table: n, tableIndex: ++i, tables: names.length });
  }
  fs.writeFileSync(file, JSON.stringify(out));
  return { file, kind: 'JSON (EJSON)', tables: names.length, size: fs.statSync(file).size };
}

async function restore(d, file, { schema, continueOnError = false, onProgress } = {}) {
  const engine = d.cfg.engine;
  if (engine === 'mongo') {
    const { BSON } = require('mongodb');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data.format !== 'revexdbstudio-mongo') throw new Error('El archivo no es un respaldo de MongoDB de RevexDBStudio.');
    const db = d.client.db(schema || data.database);
    let n = 0;
    for (const [name, c] of Object.entries(data.collections)) {
      const docs = BSON.EJSON.parse(JSON.stringify(c.documents), { relaxed: false });
      if (docs.length) await db.collection(name).insertMany(docs, { ordered: false });
      for (const ix of c.indexes || []) await db.collection(name).createIndex(ix.key, { name: ix.name, unique: ix.unique });
      n += docs.length;
      if (onProgress) onProgress({ done: n });
    }
    return { executed: n, errors: [] };
  }
  const text = fs.readFileSync(file, 'utf8');
  const stmts = engine === 'mssql' ? splitBatches(text) : splitSql(text, { dialect: engine }).map((x) => x.sql);
  const errors = [];
  let executed = 0;
  for (let i = 0; i < stmts.length; i++) {
    try { await d.run(stmts[i]); executed++; } catch (e) {
      errors.push({ index: i + 1, sql: stmts[i].slice(0, 300), error: e.message });
      if (!continueOnError) throw Object.assign(new Error(`Error en la sentencia ${i + 1} de ${stmts.length}: ${e.message}\n${stmts[i].slice(0, 200)}`), { executed });
    }
    if (onProgress && (i % 200 === 0 || i === stmts.length - 1)) onProgress({ done: i + 1, total: stmts.length });
  }
  return { executed, total: stmts.length, errors };
}

module.exports = { compareData, copyTable, generateTestData, backup, restore, backupTools, genericType };
