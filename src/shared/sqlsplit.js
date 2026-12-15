/*
 * Divisor de scripts SQL en sentencias.
 * Respeta cadenas, identificadores entre comillas, comentarios, bloques $$ de PostgreSQL
 * y cuerpos BEGIN ... END de CREATE TRIGGER / PROCEDURE / FUNCTION (MySQL y SQLite).
 * Funciona tanto en Node (main) como en el navegador (renderer).
 */
(function (root) {
  'use strict';

  function skipQuoted(text, i, q, dialect) {
    const n = text.length;
    let j = i + 1;
    while (j < n) {
      const ch = text[j];
      if (ch === '\\' && dialect === 'mysql' && q !== '`') { j += 2; continue; }
      if (ch === q) {
        if (text[j + 1] === q) { j += 2; continue; }
        return j + 1;
      }
      j++;
    }
    return n;
  }

  const BLOCK_CREATE = /^\s*CREATE\b[\s\S]*?\b(TRIGGER|PROCEDURE|FUNCTION|EVENT)\b/i;
  const ORA_BLOCK = /^\s*CREATE\s+(OR\s+REPLACE\s+)?((NON)?EDITIONABLE\s+)?(PROCEDURE|FUNCTION|TRIGGER|PACKAGE|TYPE\s+BODY)\b/i;
  const NO_DECREMENT_AFTER_END = new Set(['IF', 'LOOP', 'WHILE', 'REPEAT']);

  function splitSql(text, opts) {
    opts = opts || {};
    const dialect = opts.dialect || 'generic';
    const blockAware = dialect === 'mysql' || dialect === 'sqlite' || dialect === 'oracle';
    if (dialect === 'oracle') text = text.replace(/^[ \t]*\/[ \t]*$/gm, (m) => ' '.repeat(m.length));
    const out = [];
    const n = text.length;
    let start = 0;
    let i = 0;
    let depth = 0;
    let plsql = null; // null = aún no se sabe
    let closed = false;

    function push(end, keepSemicolon) {
      const raw = text.slice(start, end) + (keepSemicolon ? ';' : '');
      const trimmed = raw.trim();
      if (!trimmed) return;
      // Ignorar "sentencias" que solo contienen comentarios
      const noComments = trimmed.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '').trim();
      if (!noComments) return;
      const lead = raw.length - raw.trimStart().length;
      out.push({ sql: trimmed, start: start + lead, end: start + lead + trimmed.length });
    }

    while (i < n) {
      const c = text[i];
      const c2 = text[i + 1];

      if (c === '-' && c2 === '-') {
        const j = text.indexOf('\n', i);
        i = j < 0 ? n : j;
        continue;
      }
      if (c === '#' && dialect === 'mysql') {
        const j = text.indexOf('\n', i);
        i = j < 0 ? n : j;
        continue;
      }
      if (c === '/' && c2 === '*') {
        const j = text.indexOf('*/', i + 2);
        i = j < 0 ? n : j + 2;
        continue;
      }
      if (c === "'" || c === '"' || c === '`') {
        i = skipQuoted(text, i, c, dialect);
        continue;
      }
      if (c === '[' && dialect === 'mssql') {
        const j = text.indexOf(']', i + 1);
        i = j < 0 ? n : j + 1;
        continue;
      }
      if (c === '$' && dialect === 'postgres') {
        const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(text.slice(i, i + 64));
        if (m) {
          const tag = m[0];
          const j = text.indexOf(tag, i + tag.length);
          i = j < 0 ? n : j + tag.length;
          continue;
        }
      }
      if (blockAware && /[A-Za-z_]/.test(c) && (i === 0 || !/[A-Za-z0-9_$]/.test(text[i - 1]))) {
        let j = i + 1;
        while (j < n && /[A-Za-z0-9_$]/.test(text[j])) j++;
        const word = text.slice(i, j).toUpperCase();
        if (plsql === null) {
          // Primera palabra de la sentencia: ¿es un bloque PL/SQL de Oracle?
          plsql = dialect === 'oracle' && (word === 'DECLARE' || word === 'BEGIN');
          closed = false;
        }
        if (dialect === 'oracle' && !plsql && word !== 'CREATE' && ORA_BLOCK.test(text.slice(start, j))) plsql = true;
        if (word === 'BEGIN') {
          if (plsql || depth > 0 || BLOCK_CREATE.test(text.slice(start, i))) depth++;
        } else if (word === 'CASE' && (depth > 0 || plsql)) {
          depth++;
        } else if (word === 'END' && (depth > 0 || plsql)) {
          const m = /^\s+([A-Za-z]+)/.exec(text.slice(j, j + 20));
          const next = m ? m[1].toUpperCase() : '';
          if (!NO_DECREMENT_AFTER_END.has(next)) {
            depth = Math.max(0, depth - 1);
            if (depth === 0) closed = true;
          }
        }
        i = j;
        continue;
      }
      if (c === ';' && depth === 0 && (!plsql || closed)) {
        push(i, plsql);
        start = i + 1;
        plsql = null;
      }
      i++;
    }
    push(n);
    return out;
  }

  /** Divide un script de SQL Server en lotes separados por líneas "GO". */
  function splitBatches(text) {
    const parts = [];
    const re = /^[ \t]*GO[ \t]*(?:--[^\n]*)?$/gim;
    let last = 0;
    let m;
    while ((m = re.exec(text))) {
      parts.push(text.slice(last, m.index));
      last = m.index + m[0].length;
    }
    parts.push(text.slice(last));
    return parts.map((p) => p.trim()).filter((p) => p.replace(/--[^\n]*/g, '').trim());
  }

  /** Quita comentarios y literales para poder analizar las palabras clave de una sentencia. */
  function stripSql(text, dialect, keepIdents) {
    let out = '';
    const n = text.length;
    let i = 0;
    while (i < n) {
      const c = text[i];
      const c2 = text[i + 1];
      if (c === '-' && c2 === '-') { const j = text.indexOf('\n', i); i = j < 0 ? n : j; continue; }
      if (c === '/' && c2 === '*') { const j = text.indexOf('*/', i + 2); i = j < 0 ? n : j + 2; out += ' '; continue; }
      if (c === "'" || c === '"' || c === '`') {
        const j = skipQuoted(text, i, c, dialect);
        // Con keepIdents se conservan los nombres entre comillas (`tabla`, "tabla") para poder leerlos
        out += keepIdents && (c === '`' || (c === '"' && dialect !== 'mysql')) ? text.slice(i, j) : ' ? ';
        i = j;
        continue;
      }
      if (c === '$' && dialect === 'postgres') {
        const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(text.slice(i, i + 64));
        if (m) { const j = text.indexOf(m[0], i + m[0].length); i = j < 0 ? n : j + m[0].length; out += ' ? '; continue; }
      }
      out += c;
      i++;
    }
    return out;
  }

  const READ_START = /^\s*(select|with|show|explain|describe|desc|values|table|pragma|use|help)\b/i;
  const WRITE_WORDS = /\b(insert|update|delete|merge|upsert|replace|drop|alter|create|truncate|grant|revoke|rename|call|exec|execute|copy|vacuum|attach|detach|lock|into|set|optimize|kill|reindex|cluster|comment|refresh|load|import|system)\b/i;
  const REDIS_READ = new Set(('GET MGET GETRANGE STRLEN HGET HMGET HGETALL HKEYS HVALS HLEN HEXISTS HSCAN LRANGE LLEN LINDEX ' +
    'SMEMBERS SCARD SISMEMBER SMISMEMBER SRANDMEMBER SSCAN ZRANGE ZREVRANGE ZRANGEBYSCORE ZCARD ZSCORE ZRANK ZREVRANK ZCOUNT ZSCAN ' +
    'XRANGE XREVRANGE XLEN XINFO SCAN KEYS TYPE TTL PTTL EXISTS INFO DBSIZE PING ECHO TIME OBJECT MEMORY SELECT DUMP ' +
    'BITCOUNT GETBIT PFCOUNT GEOPOS GEODIST GEOSEARCH JSON.GET LASTSAVE ROLE CLIENT COMMAND').split(' '));
  const MONGO_WRITE = /\.(insert\w*|update\w*|replace\w*|delete\w*|remove|drop\w*|create\w*|rename\w*|bulkWrite|findOneAnd\w*|findAndModify)\s*\(|\$out\b|\$merge\b|runCommand|adminCommand/;

  /**
   * ¿La sentencia solo lee datos? Es conservador: ante la duda responde false.
   * Se usa para el modo de solo lectura y para pedir confirmación antes de modificar.
   */
  function isReadOnly(sql, dialect) {
    if (dialect === 'redis') {
      const first = (sql.trim().match(/^"?([A-Za-z.]+)/) || [])[1];
      if (!first) return true;
      const cmd = first.toUpperCase();
      if (cmd === 'CONFIG') return /^\s*config\s+get\b/i.test(sql);
      if (cmd === 'CLIENT') return /^\s*client\s+(list|info|getname)\b/i.test(sql);
      return REDIS_READ.has(cmd);
    }
    if (dialect === 'mongo') {
      const s = stripSql(sql, 'generic');
      if (/^\s*(show|use|help)\b/i.test(s)) return true;
      return !MONGO_WRITE.test(s);
    }
    const s = stripSql(sql, dialect).trim();
    if (!s) return true;
    if (!READ_START.test(s)) return false;
    if (/^\s*explain\b/i.test(s) && /\banaly[sz]e\b/i.test(s)) {
      return !WRITE_WORDS.test(s.replace(/^\s*explain\b[^(]*?(\([^)]*\))?\s*/i, '').replace(/^\s*analy[sz]e\b\s*/i, ''));
    }
    if (/^\s*(pragma)\b/i.test(s)) return !/=/.test(s);
    if (/^\s*use\b/i.test(s)) return true;
    return !WRITE_WORDS.test(s.replace(/^\s*(show|describe|desc|explain)\b/i, ''));
  }

  const api = { splitSql: splitSql, splitBatches: splitBatches, isReadOnly: isReadOnly, stripSql: stripSql };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else { root.splitSql = splitSql; root.splitBatches = splitBatches; root.isReadOnlySql = isReadOnly; root.stripSql = stripSql; }
})(this);
