'use strict';
const { app, safeStorage } = require('electron');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const dir = () => app.getPath('userData');
const file = (name) => path.join(dir(), name);

function readJson(name, def) {
  try { return JSON.parse(fs.readFileSync(file(name), 'utf8')); } catch { return def; }
}

function writeJson(name, data) {
  fs.mkdirSync(dir(), { recursive: true });
  const p = file(name);
  fs.writeFileSync(p + '.tmp', JSON.stringify(data, null, 2));
  fs.renameSync(p + '.tmp', p);
}

function enc(s) {
  if (!s) return '';
  if (safeStorage.isEncryptionAvailable()) return 'enc:' + safeStorage.encryptString(s).toString('base64');
  return 'b64:' + Buffer.from(s, 'utf8').toString('base64');
}

function dec(s) {
  if (!s) return '';
  try {
    if (s.startsWith('enc:')) return safeStorage.decryptString(Buffer.from(s.slice(4), 'base64'));
    if (s.startsWith('b64:')) return Buffer.from(s.slice(4), 'base64').toString('utf8');
  } catch { /* clave del sistema distinta */ }
  return '';
}

/* ---------- Conexiones ---------- */
function decSsh(ssh) {
  return ssh ? { ...ssh, password: dec(ssh.password), passphrase: dec(ssh.passphrase) } : ssh;
}

function listConnections() {
  return readJson('connections.json', []).map((c) => ({ ...c, password: dec(c.password), ssh: decSsh(c.ssh) }));
}

function getConnection(id) {
  const c = listConnections().find((x) => x.id === id);
  if (!c) throw new Error('La conexión no existe.');
  return c;
}

function saveConnection(conn) {
  const raw = readJson('connections.json', []);
  const c = { ...conn };
  if (!c.id) c.id = crypto.randomUUID();
  c.password = enc(c.password || '');
  if (c.ssh) c.ssh = { ...c.ssh, password: enc(c.ssh.password || ''), passphrase: enc(c.ssh.passphrase || '') };
  const i = raw.findIndex((x) => x.id === c.id);
  if (i >= 0) raw[i] = c; else raw.push(c);
  writeJson('connections.json', raw);
  return { ...c, password: conn.password || '', ssh: conn.ssh };
}

function deleteConnection(id) {
  writeJson('connections.json', readJson('connections.json', []).filter((c) => c.id !== id));
  writeJson('history.json', readJson('history.json', []).filter((h) => h.connId !== id));
}

/* ---------- Historial ---------- */
let history = null;
let saveTimer = null;
const MAX_HISTORY = 2000;

function loadHistory() { if (!history) history = readJson('history.json', []); return history; }

function addHistory(entry) {
  const h = loadHistory();
  const prev = h[0];
  if (prev && prev.connId === entry.connId && prev.sql === entry.sql) h.shift();
  h.unshift({ id: crypto.randomUUID(), ts: Date.now(), ...entry });
  if (h.length > MAX_HISTORY) h.length = MAX_HISTORY;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => writeJson('history.json', h), 500);
}

function listHistory(connId) {
  const h = loadHistory();
  return connId ? h.filter((x) => x.connId === connId) : h;
}

function clearHistory(connId) {
  history = connId ? loadHistory().filter((x) => x.connId !== connId) : [];
  writeJson('history.json', history);
}

function flush() { if (history) { clearTimeout(saveTimer); writeJson('history.json', history); } }

/* ---------- Consultas guardadas ---------- */
function listSaved() { return readJson('saved-queries.json', []); }

function saveQuery(q) {
  const list = listSaved();
  const item = { ...q, id: q.id || crypto.randomUUID(), updated: Date.now() };
  const i = list.findIndex((x) => x.id === item.id);
  if (i >= 0) list[i] = { ...list[i], ...item }; else list.push({ ...item, created: Date.now() });
  writeJson('saved-queries.json', list);
  return item;
}

function deleteSaved(id) { writeJson('saved-queries.json', listSaved().filter((x) => x.id !== id)); }

/* ---------- Auditoría ---------- */
function auditFile() { return file('audit.jsonl'); }

function addAudit(entry) {
  fs.mkdirSync(dir(), { recursive: true });
  const os = require('os');
  const line = JSON.stringify({ ts: Date.now(), osUser: os.userInfo().username, host: os.hostname(), ...entry });
  fs.appendFileSync(auditFile(), line + '\n');
}

function listAudit({ connId, q, limit = 2000 } = {}) {
  let lines = [];
  try { lines = fs.readFileSync(auditFile(), 'utf8').trim().split('\n').filter(Boolean); } catch { return []; }
  const out = [];
  for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
    try {
      const e = JSON.parse(lines[i]);
      if (connId && e.connId !== connId) continue;
      if (q && !`${e.sql} ${e.connName} ${e.action}`.toLowerCase().includes(q.toLowerCase())) continue;
      out.push(e);
    } catch { /* línea dañada */ }
  }
  return out;
}

/* ---------- Secretos sueltos (clave de API) ---------- */
function setSecret(name, value) {
  const s = readJson('secrets.json', {});
  if (value) s[name] = enc(value); else delete s[name];
  writeJson('secrets.json', s);
}
function getSecret(name) { return dec(readJson('secrets.json', {})[name] || ''); }

/* ---------- Bloqueo con PIN ---------- */
function setPin(pin) {
  const st = readJson('state.json', {});
  if (!pin) { delete st.lock; writeJson('state.json', st); return true; }
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(pin), salt, 32).toString('hex');
  st.lock = { salt, hash };
  writeJson('state.json', st);
  return true;
}
function checkPin(pin) {
  const st = readJson('state.json', {});
  if (!st.lock) return true;
  const hash = crypto.scryptSync(String(pin), st.lock.salt, 32).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(st.lock.hash, 'hex'));
}
function hasPin() { return !!readJson('state.json', {}).lock; }

/* ---------- Exportar / importar conexiones ---------- */
function exportConnections(ids) {
  return listConnections().filter((c) => !ids || ids.includes(c.id)).map((c) => {
    const { password, ...rest } = c;
    const out = { ...rest };
    if (out.ssh) { const { password: p, passphrase, ...ssh } = out.ssh; out.ssh = ssh; }
    delete out.id;
    return out;
  });
}

function importConnections(list) {
  const current = listConnections();
  let n = 0;
  for (const c of list) {
    if (!c || !c.engine) continue;
    const name = current.some((x) => x.name === c.name) ? `${c.name} (importada)` : c.name;
    saveConnection({ ...c, id: undefined, name, password: '' });
    n++;
  }
  return n;
}

/* ---------- Ajustes / borradores de consolas ---------- */
function getState() { return readJson('state.json', {}); }
function setState(s) { writeJson('state.json', s); }

module.exports = {
  listConnections, getConnection, saveConnection, deleteConnection,
  addHistory, listHistory, clearHistory, flush, getState, setState, listSaved, saveQuery, deleteSaved,
  addAudit, listAudit, setSecret, getSecret, setPin, checkPin, hasPin, exportConnections, importConnections,
};
