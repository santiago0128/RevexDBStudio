'use strict';

function csvCell(v, sep) {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /["\r\n]/.test(s) || s.includes(sep) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function quoteIdent(name, engine) {
  if (engine === 'mysql') return '`' + String(name).replace(/`/g, '``') + '`';
  if (engine === 'mssql') return '[' + String(name).replace(/]/g, ']]') + ']';
  return '"' + String(name).replace(/"/g, '""') + '"';
}

function sqlLiteral(v, engine) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  if (typeof v === 'boolean') return engine === 'postgres' ? (v ? 'TRUE' : 'FALSE') : (v ? '1' : '0');
  const s = String(v);
  if (engine === 'mssql' && /^0x[0-9a-f]*$/i.test(s)) return s;
  return (engine === 'mssql' ? 'N' : '') + "'" + s.replace(/'/g, "''") + "'";
}

function format({ format, columns, rows, tableName, engine }) {
  switch (format) {
    case 'csv':
    case 'tsv': {
      const sep = format === 'csv' ? ',' : '\t';
      const lines = [columns.map((c) => csvCell(c, sep)).join(sep)];
      for (const r of rows) lines.push(r.map((v) => csvCell(v, sep)).join(sep));
      return '﻿' + lines.join('\r\n') + '\r\n';
    }
    case 'json': {
      const arr = rows.map((r) => Object.fromEntries(columns.map((c, i) => [c, r[i]])));
      return JSON.stringify(arr, null, 2);
    }
    case 'sql': {
      const t = (tableName || 'tabla').split('.').map((p) => quoteIdent(p, engine)).join('.');
      const cols = columns.map((c) => quoteIdent(c, engine)).join(', ');
      return rows.map((r) => `INSERT INTO ${t} (${cols}) VALUES (${r.map((v) => sqlLiteral(v, engine)).join(', ')});`).join('\n') + '\n';
    }
    case 'markdown': {
      const esc = (v) => (v === null || v === undefined ? 'NULL' : String(v).replace(/\|/g, '\\|').replace(/\r?\n/g, ' '));
      const lines = [`| ${columns.map(esc).join(' | ')} |`, `| ${columns.map(() => '---').join(' | ')} |`];
      for (const r of rows) lines.push(`| ${r.map(esc).join(' | ')} |`);
      return lines.join('\n') + '\n';
    }
    default:
      throw new Error('Formato desconocido: ' + format);
  }
}

const EXT = { csv: 'csv', tsv: 'tsv', json: 'json', sql: 'sql', markdown: 'md' };

module.exports = { format, EXT, sqlLiteral, quoteIdent };
