'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
// xlsx pesa ~6 MB y tarda ~0,7 s en cargar: solo se carga al importar un archivo
let XLSX_ = null;
const xlsx = () => (XLSX_ || (XLSX_ = require('xlsx')));

const cache = new Map(); // token -> { wb, file, sheet, columns, rows }

function pad(n) { return String(n).padStart(2, '0'); }
function fmtDate(d) {
  const base = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  if (d.getHours() || d.getMinutes() || d.getSeconds()) return `${base} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  return base;
}

function readWorkbook(file) {
  const ext = path.extname(file).toLowerCase();
  if (['.csv', '.tsv', '.txt'].includes(ext)) {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const first = text.split(/\r?\n/, 1)[0] || '';
    const counts = { ',': 0, ';': 0, '\t': 0, '|': 0 };
    for (const ch of first) if (ch in counts) counts[ch]++;
    const FS = Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0];
    return xlsx().read(text, { type: 'string', raw: true, FS, cellDates: false });
  }
  return xlsx().readFile(file, { cellDates: true });
}

function sheetData(wb, sheetName) {
  const ws = wb.Sheets[sheetName];
  const aoa = xlsx().utils.sheet_to_json(ws, { header: 1, defval: null, raw: true, blankrows: false });
  const header = (aoa[0] || []).map((h, i) => (h === null || h === '' ? `columna_${i + 1}` : String(h).trim()));
  const seen = new Map();
  const columns = header.map((h) => { const n = (seen.get(h) || 0) + 1; seen.set(h, n); return n > 1 ? `${h}_${n}` : h; });
  const rows = aoa.slice(1).map((r) => columns.map((_c, i) => {
    const v = r[i];
    if (v === undefined || v === null || v === '') return null;
    if (v instanceof Date) return fmtDate(v);
    return v;
  }));
  return { columns, rows };
}

/** Deduce un tipo genérico por columna: integer, decimal, boolean, date, datetime, text. */
function inferTypes(columns, rows) {
  return columns.map((_c, i) => {
    let type = null;
    let maxLen = 0;
    for (const r of rows.slice(0, 5000)) {
      const v = r[i];
      if (v === null) continue;
      const s = String(v).trim();
      maxLen = Math.max(maxLen, s.length);
      let t;
      if (typeof v === 'boolean' || /^(true|false)$/i.test(s)) t = 'boolean';
      else if (/^-?\d{1,18}$/.test(s) && !/^-?0\d/.test(s)) t = 'integer';
      else if (/^-?\d+([.,]\d+)?([eE][+-]?\d+)?$/.test(s) && !/^-?0\d/.test(s)) t = 'decimal';
      else if (/^\d{4}-\d{2}-\d{2}$/.test(s)) t = 'date';
      else if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?/.test(s)) t = 'datetime';
      else t = 'text';
      if (!type) type = t;
      else if (type !== t) {
        if ((type === 'integer' && t === 'decimal') || (type === 'decimal' && t === 'integer')) type = 'decimal';
        else if ((type === 'date' && t === 'datetime') || (type === 'datetime' && t === 'date')) type = 'datetime';
        else type = 'text';
      }
    }
    return { type: type || 'text', maxLen };
  });
}

function open(file) {
  const wb = readWorkbook(file);
  const token = crypto.randomUUID();
  const entry = { wb, file };
  cache.set(token, entry);
  return { token, ...selectSheet(token, wb.SheetNames[0]) };
}

function selectSheet(token, sheet) {
  const entry = cache.get(token);
  if (!entry) throw new Error('El archivo ya no está cargado; ábrelo de nuevo.');
  const { columns, rows } = sheetData(entry.wb, sheet);
  Object.assign(entry, { sheet, columns, rows });
  return {
    fileName: path.basename(entry.file), sheets: entry.wb.SheetNames, sheet, columns,
    preview: rows.slice(0, 50), total: rows.length, types: inferTypes(columns, rows),
  };
}

/** Filas listas para insertar según el mapeo [{source: índice de columna, target: nombre}]. */
function mappedRows(token, mapping) {
  const entry = cache.get(token);
  if (!entry) throw new Error('El archivo ya no está cargado; ábrelo de nuevo.');
  return {
    columns: mapping.map((m) => m.target),
    rows: entry.rows.map((r) => mapping.map((m) => {
      const v = r[m.source];
      if (v === null || v === undefined) return null;
      if (typeof v === 'boolean') return v ? 1 : 0;
      if (m.decimalComma && typeof v === 'string' && /^-?\d+,\d+$/.test(v.trim())) return v.trim().replace(',', '.');
      return v;
    })),
  };
}

function release(token) { cache.delete(token); }

module.exports = { open, selectSheet, mappedRows, release, inferTypes };
