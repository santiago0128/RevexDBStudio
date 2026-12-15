/* global window, document, monaco, DataGrid, splitSql */
'use strict';

/* =====================================================================
 * Utilidades
 * ===================================================================== */
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Math.random().toString(36).slice(2, 10);
// En Mac los atajos se muestran con sus símbolos (⌘ ⇧ ⌥) en lugar de «Ctrl+»
const IS_MAC = window.api.platform === 'darwin';
const MAC_KEY = { Ctrl: '⌘', Shift: '⇧', Alt: '⌥', Enter: '↩' };
const macKeys = (s) => (MAC_KEY[s.trim()] ? MAC_KEY[s.trim()] : s.replace(/Ctrl\+/g, '⌘').replace(/Shift\+/g, '⇧').replace(/Alt\+/g, '⌥'));
const macLabels = (html) => html
  .replace(/(title="[^"]*)"/g, (m) => macKeys(m))
  .replace(/(<(?:kbd|span class="kb")>)([^<]*)(<\/)/g, (m, a, b, c) => a + macKeys(b) + c);
const h = (html) => { const t = document.createElement('template'); t.innerHTML = (IS_MAC ? macLabels(html) : html).trim(); return t.content.firstElementChild; };
if (IS_MAC) {
  document.body.classList.add('mac');
  for (const el of document.querySelectorAll('[title]')) el.title = macKeys(el.title);
  for (const el of document.querySelectorAll('kbd')) el.textContent = macKeys(el.textContent);
}

/**
 * Carga bajo demanda una biblioteca UMD que se publica como variable global.
 * Monaco define un cargador AMD (`define`): se oculta mientras se carga para que la biblioteca
 * se registre como global y no como módulo AMD.
 */
const lazyLibs = {};
function loadGlobalScript(src, globalName) {
  if (window[globalName]) return Promise.resolve(window[globalName]);
  if (!lazyLibs[src]) {
    lazyLibs[src] = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      const savedDefine = window.define;
      window.define = undefined;
      const done = () => { window.define = savedDefine; };
      s.src = src;
      s.onload = () => { done(); window[globalName] ? resolve(window[globalName]) : reject(new Error(`No se pudo cargar ${globalName}`)); };
      s.onerror = () => { done(); delete lazyLibs[src]; reject(new Error(`No se pudo cargar ${src}`)); };
      document.head.appendChild(s);
    });
  }
  return lazyLibs[src];
}
const loadSqlFormatter = () => loadGlobalScript('../node_modules/sql-formatter/dist/sql-formatter.min.js', 'sqlFormatter');
const loadChartJs = () => loadGlobalScript('../node_modules/chart.js/dist/chart.umd.min.js', 'Chart');

async function call(channel, ...args) {
  const r = await window.api.invoke(channel, ...args);
  if (!r.ok) throw new Error(r.error);
  return r.data;
}

const ENGINES = {
  postgres: { label: 'PostgreSQL', short: 'PG', color: '#336791', port: 5432, user: 'postgres', db: 'postgres', scheme: 'postgresql' },
  mysql: { label: 'MySQL / MariaDB', short: 'My', color: '#d9822b', port: 3306, user: 'root', db: '', scheme: 'mysql' },
  mssql: { label: 'SQL Server', short: 'MS', color: '#c4302b', port: 1433, user: 'sa', db: 'master', scheme: 'sqlserver' },
  oracle: { label: 'Oracle', short: 'OR', color: '#b2302a', port: 1521, user: 'system', db: 'XEPDB1', scheme: 'oracle', dbLabel: 'Servicio (service name)' },
  sqlite: { label: 'SQLite', short: 'SQ', color: '#2f8fc7', scheme: 'sqlite' },
  clickhouse: { label: 'ClickHouse', short: 'CH', color: '#c9a400', port: 8123, user: 'default', db: 'default', scheme: 'http', note: 'Puerto HTTP (8123, o 8443 con SSL). Las tablas se abren en solo lectura.' },
  mongo: { label: 'MongoDB', short: 'MG', color: '#3f9e4d', port: 27017, user: '', db: 'test', scheme: 'mongodb', uri: true, note: 'La consola acepta sintaxis de mongosh: db.coleccion.find({ ... })' },
  redis: { label: 'Redis', short: 'RD', color: '#d6362b', port: 6379, user: '', db: '0', scheme: 'redis', dbLabel: 'Número de base de datos', note: 'La consola acepta un comando por línea: GET clave, HGETALL clave…' },
};
const COLORS = ['', '#e06c75', '#e5a550', '#d6c35a', '#6fbf73', '#4fb3bf', '#5c8de0', '#a77ce0'];

const state = {
  connections: [],
  connected: new Set(),
  tabs: [],
  active: null,
  completion: {},        // connId -> { defaultSchema, tables: [{schema, name, columns}], routines }
  caps: {},              // connId -> capacidades del motor (edición, explain, cancelar…)
  lastConnId: null,
  settings: { theme: 'dark', editorFont: 13, gridFont: 12, maxRows: 1000, pageSize: 500, updateUrl: '' },
};

/** Capacidades de una conexión (por defecto, las de un motor SQL). */
const capsOf = (connId) => state.caps[connId] || {
  kind: ['mongo', 'redis'].includes(dialectOf(connId)) ? (dialectOf(connId) === 'mongo' ? 'document' : 'kv') : 'sql',
  language: dialectOf(connId) === 'mongo' ? 'javascript' : dialectOf(connId) === 'redis' ? 'plaintext' : 'sql',
  edit: dialectOf(connId) !== 'clickhouse', explain: dialectOf(connId) !== 'redis', cancel: false, ddl: dialectOf(connId) !== 'redis',
  alter: !['clickhouse', 'mongo', 'redis'].includes(dialectOf(connId)), import: dialectOf(connId) !== 'redis',
  er: !['mongo', 'redis'].includes(dialectOf(connId)), compare: !['mongo', 'redis'].includes(dialectOf(connId)),
  setSchema: ['postgres', 'mysql', 'oracle', 'clickhouse', 'mongo'].includes(dialectOf(connId)),
};
const isSqlConn = (connId) => capsOf(connId).kind === 'sql';
const MODE_LABEL = { readonly: 'Solo lectura', confirm: 'Confirmar cambios' };

const connById = (id) => state.connections.find((c) => c.id === id);
const activeTab = () => state.tabs.find((t) => t.id === state.active);
const badge = (engine, on) => {
  const e = ENGINES[engine] || ENGINES.postgres;
  return `<span class="engine-badge${on ? ' on' : ''}" style="background:${e.color}">${e.short}</span>`;
};
const modeBadge = (c) => (c && c.mode && MODE_LABEL[c.mode]
  ? `<span class="mode-badge ${c.mode}" title="${MODE_LABEL[c.mode]}"><span class="i i-lock"></span></span>` : '');
const dialectOf = (connId) => {
  const c = connById(connId);
  return c ? c.engine : 'generic';
};
const quoteIdent = (engine, name) => {
  if (engine === 'mysql' || engine === 'clickhouse') return '`' + name.replace(/`/g, '``') + '`';
  if (engine === 'oracle') return /^[A-Z_][A-Z0-9_$#]*$/.test(name) ? name : '"' + name.replace(/"/g, '""') + '"';
  if (engine === 'mongo' || engine === 'redis') return name;
  if (engine === 'mssql') return '[' + name.replace(/]/g, ']]') + ']';
  return /^[a-z_][a-z0-9_$]*$/.test(name) ? name : '"' + name.replace(/"/g, '""') + '"';
};
const quoteLiteral = (v) => (v === null || v === undefined ? 'NULL' : typeof v === 'number' ? String(v) : "'" + String(v).replace(/'/g, "''") + "'");
const qualified = (connId, schema, table) => {
  const engine = dialectOf(connId);
  const def = state.completion[connId]?.defaultSchema ?? connById(connId)?.database;
  const showSchema = schema && !(engine === 'sqlite' && schema === 'main') && schema !== def;
  return (showSchema ? quoteIdent(engine, schema) + '.' : '') + quoteIdent(engine, table);
};

/* =====================================================================
 * Notificaciones, menús contextuales y modales
 * ===================================================================== */
function toast(msg, kind = '', { timeout = 4500, action } = {}) {
  const el = h(`<div class="toast ${kind}">${esc(msg)}</div>`);
  if (action) {
    const a = h(` <a>${esc(action.label)}</a>`);
    a.addEventListener('click', action.run);
    el.append(' ', a);
  }
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), kind === 'er' ? timeout * 2 : timeout);
}

function showMenu(x, y, items) {
  const m = $('#ctxmenu');
  m.innerHTML = '';
  for (const it of items) {
    if (!it) continue;
    if (it.sep) { m.appendChild(h('<div class="msep"></div>')); continue; }
    const el = h(`<div class="mitem${it.disabled ? ' disabled' : ''}${it.danger ? ' danger' : ''}">${esc(it.label)}${it.kb ? `<span class="kb">${esc(it.kb)}</span>` : ''}</div>`);
    el.addEventListener('click', () => { hideMenu(); it.action(); });
    m.appendChild(el);
  }
  m.classList.remove('hidden');
  const r = m.getBoundingClientRect();
  m.style.left = Math.min(x, window.innerWidth - r.width - 6) + 'px';
  m.style.top = Math.min(y, window.innerHeight - r.height - 6) + 'px';
}
function hideMenu() { $('#ctxmenu').classList.add('hidden'); }
window.addEventListener('mousedown', (e) => { if (!e.target.closest('#ctxmenu')) hideMenu(); });
window.addEventListener('blur', hideMenu);

function openModal({ title, body, foot, cls = '' }) {
  const bd = h(`<div class="backdrop"><div class="modal ${cls}"><div class="modal-head">${esc(title)}</div><div class="modal-body"></div><div class="modal-foot"></div></div></div>`);
  $('.modal-body', bd).append(body);
  $('.modal-foot', bd).append(...foot);
  $('#modal-root').appendChild(bd);
  const close = () => bd.remove();
  bd.addEventListener('mousedown', (e) => { if (e.target === bd) close(); });
  bd.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  return { el: bd, close };
}

function confirmDialog(title, message, { okLabel = 'Aceptar', danger = false } = {}) {
  return new Promise((resolve) => {
    const ok = h(`<button class="btn ${danger ? 'danger' : 'primary'}">${esc(okLabel)}</button>`);
    const cancel = h('<button class="btn">Cancelar</button>');
    const m = openModal({ title, cls: 'small', body: h(`<div style="white-space:pre-wrap">${esc(message)}</div>`), foot: [h('<span class="flex"></span>'), cancel, ok] });
    const done = (v) => { m.close(); resolve(v); };
    ok.addEventListener('click', () => done(true));
    cancel.addEventListener('click', () => done(false));
    const obs = new MutationObserver(() => { if (!m.el.isConnected) { obs.disconnect(); resolve(false); } });
    obs.observe($('#modal-root'), { childList: true });
    setTimeout(() => ok.focus(), 0);
  });
}

const copyText = (t) => call('clipboard:write', t).then(() => toast('Copiado al portapapeles', 'ok', { timeout: 1500 })).catch(() => {});

/* =====================================================================
 * Redimensionadores
 * ===================================================================== */
function dragResize(handle, { axis, onMove }) {
  handle.addEventListener('mousedown', (e) => {
    e.preventDefault();
    handle.classList.add('drag');
    const start = axis === 'x' ? e.clientX : e.clientY;
    const ctx = onMove(null);
    const move = (ev) => onMove((axis === 'x' ? ev.clientX : ev.clientY) - start, ctx);
    const up = () => { handle.classList.remove('drag'); window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  });
}

dragResize($('#sidebar-resizer'), {
  axis: 'x',
  onMove: (d, w0) => { const sb = $('#sidebar'); if (d === null) return sb.offsetWidth; sb.style.width = Math.max(180, Math.min(700, w0 + d)) + 'px'; },
});
dragResize($('#history-resizer'), {
  axis: 'x',
  onMove: (d, w0) => { const p = $('#history'); if (d === null) return p.offsetWidth; p.style.width = Math.max(220, Math.min(700, w0 - d)) + 'px'; },
});

/* =====================================================================
 * Conexiones
 * ===================================================================== */
async function loadConnections() {
  state.connections = await call('connections:list');
  state.connected = new Set(state.connections.filter((c) => c.connected).map((c) => c.id));
  renderTree();
  updateStatus();
}

async function ensureConnected(connId) {
  if (state.connected.has(connId)) return;
  const conn = connById(connId);
  setStatus(`Conectando a ${conn.name}…`);
  try {
    const info = await call('db:connect', connId);
    const version = info.version;
    state.caps[connId] = info.caps;
    state.connected.add(connId);
    setStatus(`Conectado a ${conn.name}${version ? ' · ' + String(version).split(/ on |,/)[0] : ''}${conn.mode && MODE_LABEL[conn.mode] ? ' · ' + MODE_LABEL[conn.mode] : ''}`);
    for (const t of state.tabs) if (t.connId === connId && t.applyCaps) { t.applyCaps(); if (t.loadSchemas) t.loadSchemas(); }
    refreshConnBadges();
    loadCompletion(connId);
  } catch (e) {
    setStatus(`Error al conectar con ${conn.name}`);
    throw e;
  }
}

async function disconnect(connId) {
  if (state.tx[connId]) {
    if (!(await confirmDialog('Transacción abierta', `Hay una transacción sin confirmar en «${connById(connId).name}». Al desconectar se revertirá (ROLLBACK).\n¿Desconectar igualmente?`, { okLabel: 'Desconectar', danger: true }))) return;
  }
  await call('db:disconnect', connId).catch(() => {});
  setTxState(connId, false);
  state.connected.delete(connId);
  delete state.completion[connId];
  const el = connNodeEl(connId);
  if (el) { el._loaded = false; collapse(el); $('.tkids', el).innerHTML = ''; }
  refreshConnBadges();
  setStatus(`Desconectado de ${connById(connId)?.name || ''}`);
}

async function loadCompletion(connId) {
  try { state.completion[connId] = await call('db:completion', connId); } catch { /* sin autocompletado */ }
}

function connLabel(c) {
  if (c.engine === 'sqlite') return (c.file || '').split(/[\\/]/).pop();
  if (c.uri) return c.uri.replace(/\/\/[^@/]*@/, '//').replace(/^mongodb(\+srv)?:\/\//, '');
  return `${c.user ? c.user + '@' : ''}${c.host || 'localhost'}${c.port ? ':' + c.port : ''}${c.database ? '/' + c.database : ''}`;
}

function openConnDialog(existing, { duplicate = false } = {}) {
  const c = existing
    ? { ...existing, ssh: { ...(existing.ssh || {}) }, ...(duplicate ? { id: undefined, name: existing.name + ' (copia)' } : {}) }
    : { engine: 'postgres', name: '', host: 'localhost', port: 5432, user: 'postgres', password: '', database: 'postgres', ssl: false, color: '', file: '', mode: '', uri: '', ssh: {} };
  c.ssh = { enabled: false, host: '', port: 22, user: '', auth: 'password', password: '', keyFile: '', passphrase: '', ...c.ssh };
  const body = h(`<div class="conn-dialog">
    <div class="engines">${Object.entries(ENGINES).map(([k, e]) => `<div class="engine-opt" data-engine="${k}">${badge(k)}<span>${e.label}</span></div>`).join('')}</div>
    <div>
      <div class="dtabs"><span class="dtab active" data-t="general">General</span><span class="dtab srv" data-t="ssh">Túnel SSH</span><span class="dtab" data-t="security">Protección</span></div>
      <div class="form dpage" data-p="general">
        <div class="field"><label>Nombre</label><input type="text" name="name" placeholder="Mi base de datos"></div>
        <div class="field"><label>Grupo (opcional)</label><input type="text" name="group" list="conn-groups" placeholder="Producción, Desarrollo…"><datalist id="conn-groups">${[...new Set(state.connections.map((x) => x.group).filter(Boolean))].map((g) => `<option value="${esc(g)}">`).join('')}</datalist></div>
        <div class="field full engine-note hidden"></div>
        <div class="field mgo full"><label>URI de conexión (opcional: si la escribes, reemplaza los campos de abajo)</label><input type="text" name="uri" placeholder="mongodb+srv://usuario:clave@cluster.ejemplo.net/basedatos"></div>
        <div class="field srv"><label>Servidor</label><input type="text" name="host" placeholder="localhost"></div>
        <div class="field srv"><label>Puerto</label><input type="number" name="port"></div>
        <div class="field srv"><label>Usuario</label><input type="text" name="user" autocomplete="off"></div>
        <div class="field srv"><label>Contraseña</label><input type="password" name="password" autocomplete="new-password"></div>
        <div class="field srv full"><label class="dblabel">Base de datos</label><input type="text" name="database" placeholder="(opcional)"></div>
        <div class="field srv full"><label class="chk"><input type="checkbox" name="ssl"> Usar SSL / TLS (acepta certificados autofirmados)</label></div>
        <div class="field lite full"><label>Archivo</label><div class="row"><input type="text" name="file" placeholder="/ruta/a/base.db"><button class="btn" data-f="open">Abrir…</button><button class="btn" data-f="new">Nuevo…</button></div></div>
        <div class="field full"><label>Color</label><div class="swatches">${COLORS.map((col) => `<span class="swatch${col ? '' : ' none'}" data-color="${col}" style="${col ? 'background:' + col : ''}" title="${col ? col : 'Sin color'}"></span>`).join('')}</div></div>
        <div class="field full"><div class="url-preview"></div></div>
      </div>
      <div class="form dpage hidden" data-p="ssh">
        <div class="field full"><label class="chk"><input type="checkbox" name="ssh_enabled"> Conectar a través de un túnel SSH</label></div>
        <div class="field full hint">Útil cuando la base de datos solo es accesible desde un servidor intermedio. «Servidor» y «Puerto» de la pestaña General se resuelven desde ese servidor (normalmente <code>localhost</code>).</div>
        <div class="field sshf"><label>Servidor SSH</label><input type="text" name="ssh_host" placeholder="bastion.miempresa.com"></div>
        <div class="field sshf"><label>Puerto SSH</label><input type="number" name="ssh_port"></div>
        <div class="field sshf"><label>Usuario SSH</label><input type="text" name="ssh_user" autocomplete="off"></div>
        <div class="field sshf"><label>Autenticación</label><select name="ssh_auth"><option value="password">Contraseña</option><option value="key">Clave privada</option></select></div>
        <div class="field sshf sshpw full"><label>Contraseña SSH</label><input type="password" name="ssh_password" autocomplete="new-password"></div>
        <div class="field sshf sshkey full"><label>Archivo de clave privada</label><div class="row"><input type="text" name="ssh_keyFile" placeholder="C:\\Users\\yo\\.ssh\\id_rsa"><button class="btn" data-f="key">Buscar…</button></div></div>
        <div class="field sshf sshkey full"><label>Frase de paso (si la clave tiene)</label><input type="password" name="ssh_passphrase" autocomplete="new-password"></div>
      </div>
      <div class="form dpage hidden" data-p="security">
        <div class="field full"><label>Modo de protección</label>
          <div class="radio-list">
            <label><input type="radio" name="mode" value=""> <b>Normal</b> — se ejecuta todo sin preguntar.</label>
            <label><input type="radio" name="mode" value="confirm"> <b>Confirmar cambios</b> — pide confirmación antes de ejecutar INSERT, UPDATE, DELETE, DROP, ALTER…</label>
            <label><input type="radio" name="mode" value="readonly"> <b>Solo lectura</b> — bloquea cualquier modificación (recomendado para producción). En PostgreSQL, MySQL, Oracle, ClickHouse y SQLite el servidor también lo impone.</label>
          </div></div>
        <div class="field full"><label>Auditoría</label>
          <select name="audit"><option value="">Automática: registrar si la conexión tiene modo de protección</option><option value="on">Registrar siempre todo lo que se ejecute</option><option value="off">No registrar</option></select></div>
      </div>
    </div></div>`);
  const f = (n) => $(`[name="${n}"]`, body);
  const fill = () => {
    const e = ENGINES[c.engine];
    for (const k of ['name', 'group', 'host', 'port', 'user', 'password', 'database', 'file', 'uri']) f(k).value = c[k] ?? '';
    for (const k of ['host', 'port', 'user', 'password', 'keyFile', 'passphrase']) f('ssh_' + k).value = c.ssh[k] ?? '';
    f('ssh_auth').value = c.ssh.auth || 'password';
    f('ssh_enabled').checked = !!c.ssh.enabled;
    f('ssl').checked = !!c.ssl;
    $$('[name="mode"]', body).forEach((r) => { r.checked = r.value === (c.mode || ''); });
    f('audit').value = c.audit === true ? 'on' : c.audit === false ? 'off' : '';
    $$('.engine-opt', body).forEach((el) => el.classList.toggle('active', el.dataset.engine === c.engine));
    $$('.srv', body).forEach((el) => el.classList.toggle('hidden', c.engine === 'sqlite'));
    $$('.lite', body).forEach((el) => el.classList.toggle('hidden', c.engine !== 'sqlite'));
    $$('.mgo', body).forEach((el) => el.classList.toggle('hidden', !e.uri));
    $$('.sshf', body).forEach((el) => el.classList.toggle('dim', !c.ssh.enabled));
    $$('.sshpw', body).forEach((el) => el.classList.toggle('hidden', c.ssh.auth === 'key'));
    $$('.sshkey', body).forEach((el) => el.classList.toggle('hidden', c.ssh.auth !== 'key'));
    $$('.swatch', body).forEach((el) => el.classList.toggle('active', el.dataset.color === (c.color || '')));
    $('.dblabel', body).textContent = e.dbLabel || 'Base de datos';
    const note = $('.engine-note', body);
    note.textContent = e.note || '';
    note.classList.toggle('hidden', !e.note);
    f('host').placeholder = c.engine === 'mssql' ? 'localhost o servidor\\INSTANCIA' : 'localhost';
    if (c.engine === 'sqlite' && $('.dtab.active', body).dataset.t === 'ssh') showPage('general');
    preview();
  };
  const read = () => {
    for (const k of ['name', 'group', 'host', 'user', 'database', 'file', 'uri']) c[k] = f(k).value.trim();
    c.password = f('password').value;
    c.port = f('port').value ? Number(f('port').value) : '';
    c.ssl = f('ssl').checked;
    c.mode = ($('[name="mode"]:checked', body) || {}).value || '';
    c.audit = f('audit').value === 'on' ? true : f('audit').value === 'off' ? false : undefined;
    c.ssh = {
      enabled: f('ssh_enabled').checked, host: f('ssh_host').value.trim(), port: Number(f('ssh_port').value) || 22,
      user: f('ssh_user').value.trim(), auth: f('ssh_auth').value, password: f('ssh_password').value,
      keyFile: f('ssh_keyFile').value.trim(), passphrase: f('ssh_passphrase').value,
    };
  };
  const preview = () => {
    read();
    const e = ENGINES[c.engine];
    let url = c.engine === 'sqlite'
      ? `sqlite:${c.file || '…'}`
      : c.uri && e.uri ? c.uri.replace(/\/\/([^:@/]+):[^@]*@/, '//$1:•••@')
        : `${e.scheme}://${c.user ? c.user + '@' : ''}${c.host || 'localhost'}:${c.port || e.port}${c.database ? '/' + c.database : ''}`;
    if (c.ssh.enabled && c.engine !== 'sqlite') url += `   ⟶ vía SSH ${c.ssh.user ? c.ssh.user + '@' : ''}${c.ssh.host || '…'}:${c.ssh.port || 22}`;
    if (c.mode) url += `   🔒 ${MODE_LABEL[c.mode]}`;
    $('.url-preview', body).textContent = url;
  };
  const showPage = (t) => {
    $$('.dtab', body).forEach((x) => x.classList.toggle('active', x.dataset.t === t));
    $$('.dpage', body).forEach((x) => x.classList.toggle('hidden', x.dataset.p !== t));
  };
  $$('.dtab', body).forEach((el) => el.addEventListener('click', () => showPage(el.dataset.t)));
  $$('.engine-opt', body).forEach((el) => el.addEventListener('click', () => {
    read();
    const prev = ENGINES[c.engine];
    const next = ENGINES[el.dataset.engine];
    if (!c.port || c.port === prev.port) c.port = next.port || '';
    if (!c.user || c.user === prev.user) c.user = next.user || '';
    if (!c.database || c.database === prev.db) c.database = next.db || '';
    c.engine = el.dataset.engine;
    fill();
  }));
  $$('.swatch', body).forEach((el) => el.addEventListener('click', () => { c.color = el.dataset.color; fill(); }));
  $$('input, select', body).forEach((el) => el.addEventListener('input', preview));
  f('ssh_enabled').addEventListener('change', () => { read(); fill(); });
  f('ssh_auth').addEventListener('change', () => { read(); fill(); });
  $$('[name="mode"]', body).forEach((r) => r.addEventListener('change', preview));
  $$('[data-f]', body).forEach((b) => b.addEventListener('click', async () => {
    if (b.dataset.f === 'key') {
      const p = await call('dialog:openFile', 'Clave privada SSH');
      if (p) { f('ssh_keyFile').value = p; preview(); }
      return;
    }
    const p = await call('dialog:sqliteFile', b.dataset.f);
    if (p) { f('file').value = p; if (!f('name').value) f('name').value = p.split(/[\\/]/).pop(); preview(); }
  }));

  const result = h('<span class="test-result"></span>');
  const testBtn = h('<button class="btn">Probar conexión</button>');
  const cancel = h('<button class="btn">Cancelar</button>');
  const save = h('<button class="btn primary">Guardar</button>');
  const m = openModal({ title: existing && !duplicate ? 'Editar conexión' : 'Nueva conexión', body, foot: [testBtn, result, cancel, save], cls: 'wide' });
  fill();
  setTimeout(() => f('name').focus(), 0);

  testBtn.addEventListener('click', async () => {
    read();
    result.className = 'test-result';
    result.innerHTML = '<span class="spinner" style="display:inline-block;vertical-align:-2px"></span> Probando…';
    try {
      const v = await call('db:test', { ...c, id: 'test' });
      result.className = 'test-result ok';
      result.textContent = '✓ ' + String(v).split('\n')[0];
      result.title = v;
    } catch (e) {
      result.className = 'test-result er';
      result.textContent = '✗ ' + e.message;
    }
  });
  cancel.addEventListener('click', m.close);
  save.addEventListener('click', async () => {
    read();
    if (!c.name) c.name = c.engine === 'sqlite' ? (c.file.split(/[\\/]/).pop() || 'SQLite') : `${ENGINES[c.engine].label} · ${c.host || 'localhost'}`;
    if (c.engine === 'sqlite' && !c.file) { result.className = 'test-result er'; result.textContent = 'Selecciona un archivo.'; return; }
    if (c.ssh.enabled && (!c.ssh.host || !c.ssh.user)) { showPage('ssh'); result.className = 'test-result er'; result.textContent = 'Completa el servidor y el usuario SSH.'; return; }
    try {
      const saved = await call('connections:save', c);
      state.connected.delete(saved.id);
      delete state.caps[saved.id];
      m.close();
      await loadConnections();
      const el = connNodeEl(saved.id);
      if (el) selectTreeRow($('.trow', el));
      toast(`Conexión «${saved.name}» guardada`, 'ok');
    } catch (e) { toast(e.message, 'er'); }
  });
  body.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.tagName === 'INPUT') save.click(); });
}

async function deleteConnection(connId) {
  const c = connById(connId);
  if (!(await confirmDialog('Eliminar conexión', `¿Eliminar la conexión «${c.name}»?\nTambién se borrará su historial. La base de datos no se modifica.`, { okLabel: 'Eliminar', danger: true }))) return;
  for (const t of state.tabs.filter((x) => x.connId === connId)) closeTab(t.id, true);
  await call('connections:delete', connId);
  delete state.completion[connId];
  await loadConnections();
}

/* =====================================================================
 * Árbol de objetos
 * ===================================================================== */
const ICON_FOR = {
  schema: '<span class="i i-schema ico-schema"></span>',
  'folder-tables': '<span class="i i-folder ico-folder"></span>',
  'folder-views': '<span class="i i-folder ico-folder"></span>',
  'folder-routines': '<span class="i i-folder ico-folder"></span>',
  'folder-columns': '<span class="i i-folder ico-folder"></span>',
  'folder-indexes': '<span class="i i-folder ico-folder"></span>',
  'folder-fks': '<span class="i i-folder ico-folder"></span>',
  table: '<span class="i i-table ico-table"></span>',
  view: '<span class="i i-view ico-view"></span>',
  routine: '<span class="i i-fn ico-fn"></span>',
  column: '<span class="i i-column ico-column"></span>',
  pk: '<span class="i i-key ico-pk"></span>',
  index: '<span class="i i-index ico-index"></span>',
  fk: '<span class="i i-link ico-fk"></span>',
};

/** Pantalla de inicio: conexiones guardadas (las conectadas primero) y motores compatibles. */
function renderWelcome() {
  const box = $('.wl-conns');
  if (!box) return;
  const list = [...state.connections].sort((a, b) => (state.connected.has(b.id) - state.connected.has(a.id))).slice(0, 6);
  $('.wl-recent').classList.toggle('hidden', !list.length);
  $('#welcome-console').classList.toggle('hidden', !list.length);
  box.innerHTML = '';
  for (const c of list) {
    const where = c.engine === 'sqlite' ? (c.file || '').split(/[\\/]/).pop() : [c.host || 'localhost', c.database].filter(Boolean).join(' / ');
    const el = h(`<button class="wl-conn">${badge(c.engine, state.connected.has(c.id))}<span class="wl-name">${esc(c.name)}</span><span class="wl-where">${esc(where)}</span></button>`);
    el.addEventListener('click', async () => {
      try { await ensureConnected(c.id); openConsole(c.id); } catch (e) { toast(e.message, 'er'); }
    });
    box.appendChild(el);
  }
  const eng = $('.wl-engines');
  if (eng && !eng.children.length) eng.innerHTML = Object.keys(ENGINES).map((k) => `<span class="wl-engine">${badge(k)}${esc(ENGINES[k].label)}</span>`).join('');
}

function renderTree() {
  renderWelcome();
  const root = $('#tree');
  root.innerHTML = '';
  if (!state.connections.length) {
    root.appendChild(h('<div class="empty-tree">Todavía no hay conexiones.<br><a id="tree-empty-new">Crear una conexión</a></div>'));
    $('#tree-empty-new').addEventListener('click', () => openConnDialog());
    return;
  }
  const groups = [...new Set(state.connections.map(groupOf).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  for (const g of groups) {
    const members = state.connections.filter((c) => groupOf(c) === g);
    const gel = h(`<div class="tnode tgroup${collapsedGroups.has(g) ? '' : ' open'}"><div class="trow" style="padding-left:6px"><span class="caret">${collapsedGroups.has(g) ? '▸' : '▾'}</span><span class="i i-folder ico-group"></span><span class="tlabel">${esc(g)}</span><span class="tdetail">${members.length}</span></div><div class="tkids"></div></div>`);
    gel._node = { kind: 'group', label: g, hasChildren: true };
    $('.trow', gel).addEventListener('click', () => {
      const open = gel.classList.toggle('open');
      $('.caret', gel).textContent = open ? '▾' : '▸';
      if (open) collapsedGroups.delete(g); else collapsedGroups.add(g);
    });
    for (const c of members) $('.tkids', gel).appendChild(makeNode({ kind: 'connection', connId: c.id, label: c.name, detail: connLabel(c), hasChildren: true }, 1));
    root.appendChild(gel);
  }
  for (const c of state.connections.filter((x) => !groupOf(x))) {
    root.appendChild(makeNode({ kind: 'connection', connId: c.id, label: c.name, detail: connLabel(c), hasChildren: true }, 0));
  }
}

function makeNode(node, level) {
  const el = document.createElement('div');
  el.className = 'tnode';
  el._node = node;
  el._level = level;
  el.dataset.kind = node.kind;
  if (node.kind === 'connection') el.dataset.conn = node.connId;
  const row = document.createElement('div');
  row.className = 'trow';
  row.style.paddingLeft = 6 + level * 14 + 'px';
  let icon;
  if (node.kind === 'connection') {
    const c = connById(node.connId);
    icon = (c.color ? `<span class="conn-color" style="background:${c.color}"></span>` : '') + badge(c.engine, state.connected.has(c.id));
    node.labelSuffix = modeBadge(c);
  } else if (node.kind === 'column' && node.pk) icon = ICON_FOR.pk;
  else icon = ICON_FOR[node.kind] || '';
  row.innerHTML = `<span class="caret">${node.hasChildren ? '▸' : ''}</span>${icon}<span class="tlabel">${esc(node.label)}</span>${node.labelSuffix || ''}${node.detail ? `<span class="tdetail">${esc(node.detail)}</span>` : ''}`;
  if (node.kind === 'note') row.classList.add('tnote');
  const kids = document.createElement('div');
  kids.className = 'tkids';
  el.append(row, kids);
  row.addEventListener('mousedown', (e) => {
    selectTreeRow(row);
    if (e.target.classList.contains('caret')) toggle(el);
  });
  row.addEventListener('dblclick', (e) => { if (!e.target.classList.contains('caret')) activateNode(el); });
  row.addEventListener('contextmenu', (e) => { e.preventDefault(); selectTreeRow(row); nodeMenu(e, el); });
  return el;
}

function selectTreeRow(row) {
  $$('#tree .trow.selected').forEach((r) => r.classList.remove('selected'));
  row.classList.add('selected');
  const el = row.parentElement;
  state.lastConnId = el._node.connId;
  updateStatus();
}

const selectedNodeEl = () => $('#tree .trow.selected')?.parentElement || null;
const connNodeEl = (connId) => $(`#tree .tnode[data-conn="${connId}"]`);

function collapse(el) {
  el.classList.remove('open');
  const caret = $('.caret', el);
  if (el._node.hasChildren) caret.textContent = '▸';
}

function toggle(el) { if (el.classList.contains('open')) collapse(el); else expand(el); }

async function expand(el, { auto = true } = {}) {
  const node = el._node;
  if (!node.hasChildren) return;
  el.classList.add('open');
  $('.caret', el).textContent = '▾';
  if (el._loaded) return;
  if (el._loading) return el._loading;
  const kids = $('.tkids', el);
  kids.innerHTML = `<div class="tloading" style="padding-left:${26 + el._level * 14}px">cargando…</div>`;
  el._loading = (async () => {
    try {
      if (node.kind === 'connection') await ensureConnected(node.connId);
      const plain = node.kind === 'connection' ? null : { kind: node.kind, schema: node.schema, table: node.table, label: node.label };
      const children = await call('db:tree', node.connId, plain);
      kids.innerHTML = '';
      if (!children.length) kids.appendChild(h(`<div class="tempty" style="padding-left:${26 + el._level * 14}px">vacío</div>`));
      for (const ch of children) { ch.connId = node.connId; kids.appendChild(makeNode(ch, el._level + 1)); }
      if (node.kind.startsWith('folder-')) $('.tlabel', el).innerHTML = `${esc(node.label)} <span class="tcount">${children.length}</span>`;
      el._loaded = true;
      applyTreeFilter();
      if (auto && node.kind === 'connection') {
        const nodes = [...kids.children].filter((k) => k._node);
        const def = nodes.find((k) => k._node.isDefault) || (nodes.length === 1 ? nodes[0] : null);
        if (def) { await expand(def); const tables = [...$('.tkids', def).children].find((k) => k._node?.kind === 'folder-tables'); if (tables) await expand(tables); }
      }
    } catch (e) {
      kids.innerHTML = '';
      kids.appendChild(h(`<div class="terror" style="padding-left:${26 + el._level * 14}px">${esc(e.message)}</div>`));
      el._loaded = false;
      refreshConnBadges();
    } finally {
      el._loading = null;
    }
  })();
  return el._loading;
}

function activateNode(el) {
  const n = el._node;
  if (n.kind === 'table' || n.kind === 'view') openTableTab(n.connId, n.schema, n.table, n.kind);
  else if (['routine', 'column', 'index', 'fk', 'note'].includes(n.kind)) { /* hojas */ }
  else toggle(el);
}

async function refreshNode(el) {
  if (!el) return;
  const n = el._node;
  el._loaded = false;
  if (n.kind === 'connection') loadCompletion(n.connId);
  await expand(el, { auto: false });
}

function refreshConnBadges() {
  for (const el of $$('#tree .tnode[data-conn]')) {
    const b = $('.engine-badge', el);
    if (b) b.classList.toggle('on', state.connected.has(el.dataset.conn));
  }
  updateStatus();
  renderTabbar();
}

function nodeMenu(e, el) {
  const n = el._node;
  const connId = n.connId;
  const engine = dialectOf(connId);
  const caps = capsOf(connId);
  const items = [];
  if (n.kind === 'connection') {
    const on = state.connected.has(connId);
    items.push(
      { label: 'Nueva consola', kb: 'Ctrl+T', action: () => openConsole(connId) },
      { sep: true },
      on ? { label: 'Desconectar', action: () => disconnect(connId) } : { label: 'Conectar', action: () => expand(el) },
      { label: 'Refrescar', action: () => refreshNode(el), disabled: !on },
      { sep: true },
      { label: 'Editar conexión…', action: () => openConnDialog(connById(connId)) },
      { label: 'Duplicar conexión…', action: () => openConnDialog(connById(connId), { duplicate: true }) },
      { label: 'Ver historial', action: () => showSidePanel('history', true) },
      { sep: true },
      dialectOf(connId) !== 'sqlite' ? { label: 'Monitor de sesiones', action: () => openSessionsTab(connId) } : null,
      dialectOf(connId) !== 'sqlite' ? { label: 'Usuarios y permisos', action: () => openUsersTab(connId) } : null,
      { label: 'Respaldar…', action: () => openBackupDialog(connId, state.completion[connId]?.defaultSchema || connById(connId).database || 'main') },
      { label: 'Restaurar respaldo…', action: () => openRestoreDialog(connId, state.completion[connId]?.defaultSchema || connById(connId).database || 'main') },
      { sep: true },
      { label: 'Eliminar conexión', danger: true, action: () => deleteConnection(connId) },
    );
  } else if (n.kind === 'schema') {
    items.push(
      { label: caps.setSchema ? `Nueva consola en «${n.schema}»` : 'Nueva consola', action: () => openConsole(connId, '', { schema: caps.setSchema ? n.schema : null }) },
      caps.alter ? { label: 'Nueva tabla…', action: () => openTableDesigner(connId, n.schema, null) } : null,
      caps.import ? { label: 'Importar CSV / Excel…', action: () => openImportDialog(connId, n.schema, null) } : null,
      { sep: true },
      caps.er ? { label: 'Diagrama entidad-relación', action: () => openErDiagram(connId, n.schema) } : null,
      caps.compare ? { label: 'Comparar con otro esquema…', action: () => openCompareDialog(connId, n.schema) } : null,
      { label: 'Comparar datos de una tabla…', action: () => openDataCompareDialog({ connId, schema: n.schema }) },
      { sep: true },
      { label: 'Tamaño de tablas e índices', action: () => openSizesTab(connId, n.schema) },
      { label: 'Respaldar…', action: () => openBackupDialog(connId, n.schema) },
      { label: 'Restaurar respaldo…', action: () => openRestoreDialog(connId, n.schema) },
      { sep: true },
      { label: 'Refrescar', action: () => refreshNode(el) },
    );
  } else if (n.kind === 'table' || n.kind === 'view') {
    const name = qualified(connId, n.schema, n.table);
    const sqlish = isSqlConn(connId);
    items.push(
      { label: 'Abrir datos', kb: 'Doble clic', action: () => openTableTab(connId, n.schema, n.table, n.kind) },
      sqlish ? { label: 'Nueva consola con SELECT', action: () => openConsole(connId, selectSql(engine, name)) } : null,
      engine === 'mongo' ? { label: 'Nueva consola con find()', action: () => openConsole(connId, `db.getCollection(${JSON.stringify(n.table)}).find({}).limit(100)\n`) } : null,
      { sep: true },
      caps.ddl ? { label: n.kind === 'view' ? 'Ver definición (DDL)' : 'Ver DDL', action: () => showDdl(connId, { kind: n.kind, schema: n.schema, name: n.table }) } : null,
      n.kind === 'table' && caps.alter ? { label: 'Modificar tabla…', action: () => openTableDesigner(connId, n.schema, n.table) } : null,
      n.kind === 'table' && caps.import ? { label: 'Importar CSV / Excel…', action: () => openImportDialog(connId, n.schema, n.table) } : null,
      n.kind === 'table' && caps.import ? { label: 'Generar datos de prueba…', action: () => openGenerateDialog({ connId, schema: n.schema, table: n.table }) } : null,
      n.kind === 'table' && dialectOf(connId) !== 'redis' ? { label: 'Comparar datos con otra tabla…', action: () => openDataCompareDialog({ connId, schema: n.schema, table: n.table }) } : null,
      n.kind === 'table' && dialectOf(connId) !== 'redis' ? { label: 'Copiar a otra conexión…', action: () => openCopyTableDialog({ connId, schema: n.schema, table: n.table }) } : null,
      { sep: true },
      { label: 'Copiar nombre', action: () => copyText(sqlish ? name : n.table) },
      sqlish ? { label: 'Generar SELECT', action: () => insertIntoConsole(connId, selectSql(engine, name)) } : null,
      sqlish && n.kind === 'table' ? { label: 'Generar INSERT', action: () => genInsert(connId, n.schema, n.table) } : null,
      { sep: true },
      n.hasChildren ? { label: 'Refrescar', action: () => refreshNode(el) } : null,
    );
  } else if (n.kind === 'column') {
    items.push({ label: 'Copiar nombre', action: () => copyText(n.label) });
  } else if (n.kind === 'routine') {
    items.push(
      caps.ddl ? { label: 'Ver definición (DDL)', action: () => showDdl(connId, { kind: 'routine', schema: n.schema, name: n.label, routine: n.routine }) } : null,
      { label: 'Copiar nombre', action: () => copyText(n.label) },
    );
  } else if (n.kind === 'folder-tables') {
    items.push(
      caps.alter ? { label: 'Nueva tabla…', action: () => openTableDesigner(connId, n.schema, null) } : null,
      caps.import ? { label: 'Importar CSV / Excel…', action: () => openImportDialog(connId, n.schema, null) } : null,
      caps.er ? { label: 'Diagrama entidad-relación', action: () => openErDiagram(connId, n.schema) } : null,
      { sep: true },
      { label: 'Refrescar', action: () => refreshNode(el) },
    );
  } else if (n.kind !== 'note') {
    items.push(
      { label: 'Refrescar', action: () => refreshNode(el) },
      { label: 'Nueva consola', action: () => openConsole(connId, '', { schema: n.schema && caps.setSchema ? n.schema : null }) },
    );
  }
  const clean = items.filter(Boolean).filter((it, i, arr) => !(it.sep && (i === 0 || arr[i - 1].sep || i === arr.length - 1)));
  if (clean.length) showMenu(e.clientX, e.clientY, clean);
}

/** Muestra el DDL de un objeto en una consola nueva. */
async function showDdl(connId, args) {
  try {
    await ensureConnected(connId);
    const ddl = await call('db:ddl', connId, args);
    openConsole(connId, ddl, { title: `DDL · ${args.name}` });
  } catch (e) { toast(e.message, 'er'); }
}

function selectSql(engine, name) {
  if (engine === 'mssql') return `SELECT TOP 100 *\nFROM ${name};\n`;
  if (engine === 'oracle') return `SELECT *\nFROM ${name}\nFETCH FIRST 100 ROWS ONLY;\n`;
  return `SELECT *\nFROM ${name}\nLIMIT 100;\n`;
}

async function genInsert(connId, schema, table) {
  const t = (state.completion[connId]?.tables || []).find((x) => x.schema === schema && x.name === table);
  const engine = dialectOf(connId);
  const cols = t ? t.columns : [];
  const sql = cols.length
    ? `INSERT INTO ${qualified(connId, schema, table)} (${cols.map((c) => quoteIdent(engine, c)).join(', ')})\nVALUES (${cols.map(() => '?').join(', ')});\n`
    : `INSERT INTO ${qualified(connId, schema, table)} ()\nVALUES ();\n`;
  insertIntoConsole(connId, sql);
}

function applyTreeFilter() {
  const q = $('#tree-filter').value.trim().toLowerCase();
  const nodes = $$('#tree .tnode');
  if (!q) { nodes.forEach((n) => n.classList.remove('tree-hide')); return; }
  // Un nodo es visible si coincide él, algún descendiente cargado, o es una conexión.
  const visit = (el) => {
    const kids = [...$('.tkids', el).children].filter((k) => k._node);
    let any = false;
    for (const k of kids) any = visit(k) || any;
    const leafKinds = ['table', 'view', 'routine', 'column', 'index', 'fk'];
    const self = leafKinds.includes(el._node.kind) && el._node.label.toLowerCase().includes(q);
    const show = self || any || el._node.kind === 'connection' || el._node.kind === 'group';
    el.classList.toggle('tree-hide', !show);
    return self || any;
  };
  [...$('#tree').children].filter((k) => k._node).forEach(visit);
}

$('#tree-filter').addEventListener('input', applyTreeFilter);
$('#tree-add').addEventListener('click', () => openConnDialog());
$('#tree-refresh').addEventListener('click', () => refreshNode(selectedNodeEl()));
$('#tree-collapse').addEventListener('click', () => $$('#tree .tnode.open').forEach(collapse));
$('#tree').addEventListener('keydown', (e) => {
  const el = selectedNodeEl();
  if (!el) return;
  const rows = $$('#tree .trow').filter((r) => r.offsetParent !== null);
  const i = rows.indexOf($('.trow', el));
  if (e.key === 'ArrowDown' && rows[i + 1]) { selectTreeRow(rows[i + 1]); rows[i + 1].scrollIntoView({ block: 'nearest' }); }
  else if (e.key === 'ArrowUp' && rows[i - 1]) { selectTreeRow(rows[i - 1]); rows[i - 1].scrollIntoView({ block: 'nearest' }); }
  else if (e.key === 'ArrowRight') expand(el);
  else if (e.key === 'ArrowLeft') { if (el.classList.contains('open')) collapse(el); else { const p = el.parentElement.closest('.tnode'); if (p) selectTreeRow($('.trow', p)); } }
  else if (e.key === 'Enter') activateNode(el);
  else if (e.key === 'F5') refreshNode(el);
  else return;
  e.preventDefault();
});

/* =====================================================================
 * Pestañas
 * ===================================================================== */
function renderTabbar() {
  const bar = $('#tabbar');
  bar.innerHTML = '';
  for (const t of state.tabs) {
    const c = connById(t.connId);
    const dirty = (t.type === 'table' && t.pending) || (t.type === 'console' && t.dirty) ? '<span class="dirty">● </span>' : '';
    const ico = { console: t.file ? 'i-file' : 'i-console', table: 'i-table', er: 'i-er', compare: 'i-compare', datacompare: 'i-compare', sessions: 'i-pulse', sizes: 'i-chart', users: 'i-users', audit: 'i-lock' }[t.type] || 'i-table';
    const icoColor = { console: '#a8adb5', table: '#6c9fe8', er: '#a59bd6', compare: '#67b7a4', datacompare: '#e0a84c', sessions: '#5fb865', sizes: '#e0a84c', users: '#c77dbb', audit: '#e57373' }[t.type] || '#6c9fe8';
    const el = h(`<div class="tab${t.id === state.active ? ' active' : ''}" title="${esc(t.tooltip || t.title)}">
      ${c?.color ? `<span class="tab-dot" style="background:${c.color}"></span>` : ''}
      <span class="i ${ico}" style="color:${icoColor}"></span>
      <span class="tab-title">${t.savedId ? '<span class="i i-star saved-star"></span>' : ''}${dirty}${esc(t.title)}</span>
      <span class="tab-close"><span class="i i-close"></span></span></div>`);
    el.addEventListener('mousedown', (e) => {
      if (e.button === 1) { e.preventDefault(); closeTab(t.id); return; }
      if (!e.target.closest('.tab-close')) activateTab(t.id);
    });
    $('.tab-close', el).addEventListener('click', () => closeTab(t.id));
    el.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      showMenu(e.clientX, e.clientY, [
        { label: 'Cerrar', kb: 'Ctrl+W', action: () => closeTab(t.id) },
        { label: 'Cerrar las demás', action: () => state.tabs.filter((x) => x.id !== t.id).forEach((x) => closeTab(x.id)) },
        { label: 'Cerrar todas', action: () => [...state.tabs].forEach((x) => closeTab(x.id)) },
      ]);
    });
    bar.appendChild(el);
  }
}

function addTab(tab) {
  state.tabs.push(tab);
  $('#tabcontent').appendChild(tab.el);
  activateTab(tab.id);
}

function activateTab(id) {
  state.active = id;
  if (window.syncAiPanel) setTimeout(() => window.syncAiPanel(), 0);
  for (const t of state.tabs) t.el.classList.toggle('hidden', t.id !== id);
  $('#welcome').classList.toggle('hidden', state.tabs.length > 0);
  const t = activeTab();
  if (t) { state.lastConnId = t.connId; if (t.onShow) t.onShow(); }
  renderTabbar();
  updateStatus();
  if ($('#hist-only-conn').checked) renderSidePanel();
  const el = $('#tabbar .tab.active');
  if (el) el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

async function closeTab(id, force = false) {
  const t = state.tabs.find((x) => x.id === id);
  if (!t) return;
  if (!force && t.type === 'console' && state.tx[t.connId] && state.tabs.filter((x) => x.type === 'console' && x.connId === t.connId).length === 1) {
    if (!(await confirmDialog('Transacción abierta', `Hay una transacción sin confirmar en «${connById(t.connId).name}». Cerrar esta consola no la cierra.\n¿Confirmar los cambios (COMMIT) antes de cerrar?`, { okLabel: 'Commit y cerrar' }))) return;
    await commitTx(t.connId);
  }
  if (!force && t.type === 'console' && t.pendingResult) {
    if (!(await confirmDialog('Cambios sin enviar', `El resultado editado en «${t.title}» tiene cambios sin enviar. ¿Descartarlos?`, { okLabel: 'Descartar', danger: true }))) return;
  }
  if (!force && t.type === 'table' && t.grid.hasChanges()) {
    if (!(await confirmDialog('Cambios sin enviar', `La pestaña «${t.title}» tiene cambios pendientes. ¿Descartarlos y cerrar?`, { okLabel: 'Descartar', danger: true }))) return;
  }
  const idx = state.tabs.indexOf(t);
  if (t.dispose) t.dispose();
  t.el.remove();
  state.tabs.splice(idx, 1);
  if (state.active === id) {
    const next = state.tabs[idx] || state.tabs[idx - 1];
    if (next) activateTab(next.id);
    else { state.active = null; $('#welcome').classList.remove('hidden'); renderTabbar(); updateStatus(); if (window.syncAiPanel) window.syncAiPanel(null); }
  } else renderTabbar();
  saveSession();
}

/* =====================================================================
 * Monaco
 * ===================================================================== */
let monacoReady = null;
const monacoTheme = () => (state.settings.theme === 'light' ? 'dbstudio-light' : 'dbstudio');
function whenMonaco() {
  if (monacoReady) return monacoReady;
  monacoReady = new Promise((resolve) => {
    const vsBase = new URL('../node_modules/monaco-editor/min/vs', window.location.href).href;
    window.MonacoEnvironment = { getWorkerUrl: () => `${vsBase}/base/worker/workerMain.js` };
    window.require.config({ paths: { vs: vsBase } });
    window.require(['vs/editor/editor.main'], () => {
      monaco.editor.defineTheme('dbstudio', {
        base: 'vs-dark', inherit: true,
        // Paleta Revex: palabras clave en lavanda, cadenas en ámbar, números en menta
        rules: [
          { token: 'keyword', foreground: 'b9a4ff' },
          { token: 'operator.sql', foreground: 'b9a4ff' },
          { token: 'string', foreground: 'f2c57c' },
          { token: 'number', foreground: '5ed6b4' },
          { token: 'comment', foreground: '6e6780', fontStyle: 'italic' },
          { token: 'predefined', foreground: '7fb4ff' },
          { token: 'identifier.quote', foreground: 'ff9ac1' },
          { token: 'delimiter', foreground: 'a9a2b8' },
        ],
        colors: {
          'editor.background': '#131119',
          'editor.foreground': '#ebe7f2',
          'editor.lineHighlightBackground': '#1c1926',
          'editor.lineHighlightBorder': '#1c1926',
          'editorLineNumber.foreground': '#4a4459',
          'editorLineNumber.activeForeground': '#a9a2b8',
          'editorGutter.background': '#131119',
          'editorCursor.foreground': '#8c7bff',
          'editor.selectionBackground': '#3a317066',
          'editor.inactiveSelectionBackground': '#2a244a66',
          'editorIndentGuide.background1': '#221e2c',
          'editorWidget.background': '#1e1a29',
          'editorSuggestWidget.background': '#1e1a29',
          'editorSuggestWidget.border': '#3a3448',
          'editorSuggestWidget.selectedBackground': '#2f2858',
          'editorSuggestWidget.highlightForeground': '#b9a4ff',
          'scrollbarSlider.background': '#3a344866',
        },
      });
      monaco.editor.defineTheme('dbstudio-light', {
        base: 'vs', inherit: true,
        rules: [
          { token: 'keyword', foreground: '6b3fd4' },
          { token: 'operator.sql', foreground: '6b3fd4' },
          { token: 'string', foreground: 'a2650a' },
          { token: 'number', foreground: '0f8f73' },
          { token: 'comment', foreground: '8b8599', fontStyle: 'italic' },
          { token: 'predefined', foreground: '2563c9' },
          { token: 'identifier.quote', foreground: 'c2185b' },
        ],
        colors: { 'editor.background': '#fdfcff', 'editor.lineHighlightBackground': '#f3f0fa', 'editorCursor.foreground': '#6b5ce7', 'editorGutter.background': '#fdfcff' },
      });
      if (monaco.languages.typescript) {
        monaco.languages.typescript.javascriptDefaults.setDiagnosticsOptions({ noSemanticValidation: true, noSyntaxValidation: true });
        monaco.languages.typescript.javascriptDefaults.setCompilerOptions({ noLib: true, allowNonTsExtensions: true });
      }
      registerCompletion();
      resolve();
      window.dispatchEvent(new Event('monaco-ready'));
    });
  });
  return monacoReady;
}

const SQL_KEYWORDS = ('SELECT FROM WHERE AND OR NOT IN IS NULL LIKE ILIKE BETWEEN EXISTS JOIN INNER LEFT RIGHT FULL OUTER CROSS ON USING AS ' +
  'GROUP BY ORDER ASC DESC HAVING LIMIT OFFSET TOP DISTINCT UNION ALL INTERSECT EXCEPT INSERT INTO VALUES UPDATE SET DELETE ' +
  'CREATE TABLE VIEW INDEX UNIQUE PRIMARY KEY FOREIGN REFERENCES DEFAULT CHECK CONSTRAINT ALTER ADD DROP COLUMN RENAME TO TRUNCATE ' +
  'BEGIN COMMIT ROLLBACK TRANSACTION CASE WHEN THEN ELSE END WITH RECURSIVE RETURNING IF CASCADE EXPLAIN ANALYZE ' +
  'SCHEMA DATABASE GRANT REVOKE NULLS FIRST LAST OVER PARTITION WINDOW FETCH NEXT ROWS ONLY').split(' ');
const SQL_FUNCTIONS = ('COUNT SUM AVG MIN MAX COALESCE NULLIF CAST CONVERT LOWER UPPER TRIM LENGTH SUBSTRING REPLACE CONCAT ROUND ABS ' +
  'NOW CURRENT_DATE CURRENT_TIMESTAMP DATE_TRUNC EXTRACT ROW_NUMBER RANK DENSE_RANK LAG LEAD STRING_AGG GROUP_CONCAT JSON_EXTRACT').split(' ');

function parseAliases(text) {
  const map = {};
  const re = /\b(?:FROM|JOIN|UPDATE|INTO)\s+((?:[\w$"`[\]]+\.)?[\w$"`[\]]+)(?:\s+(?:AS\s+)?([A-Za-z_][\w$]*))?/gi;
  const stop = new Set(['where', 'on', 'join', 'left', 'right', 'inner', 'outer', 'full', 'cross', 'group', 'order', 'limit', 'set', 'values', 'using', 'having', 'union', 'natural', 'select', 'as']);
  let m;
  while ((m = re.exec(text))) {
    const name = m[1].replace(/["`[\]]/g, '');
    const short = name.split('.').pop().toLowerCase();
    map[short] = name;
    if (m[2] && !stop.has(m[2].toLowerCase())) map[m[2].toLowerCase()] = name;
  }
  return map;
}

/** Busca una tabla por nombre; sin esquema, prefiere el de la consola y luego el de la conexión. */
function findTable(comp, name, preferSchema) {
  if (!comp) return null;
  const parts = name.toLowerCase().split('.');
  const t = parts.pop();
  const s = parts.pop();
  const cands = comp.tables.filter((x) => x.name.toLowerCase() === t && (!s || x.schema.toLowerCase() === s));
  if (!s && cands.length > 1) {
    const pref = String(preferSchema || comp.defaultSchema || '').toLowerCase();
    return cands.find((x) => x.schema.toLowerCase() === pref) || cands.find((x) => x.schema === comp.defaultSchema) || cands[0];
  }
  return cands[0] || null;
}

function registerCompletion() {
  monaco.languages.registerCompletionItemProvider('sql', {
    triggerCharacters: ['.'],
    provideCompletionItems(model, position) {
      const tab = state.tabs.find((t) => t.editor && t.editor.getModel() === model);
      const comp = tab ? state.completion[tab.connId] : null;
      const engine = tab ? dialectOf(tab.connId) : 'generic';
      const word = model.getWordUntilPosition(position);
      const range = { startLineNumber: position.lineNumber, endLineNumber: position.lineNumber, startColumn: word.startColumn, endColumn: word.endColumn };
      const before = model.getValueInRange({ startLineNumber: position.lineNumber, startColumn: 1, endLineNumber: position.lineNumber, endColumn: word.startColumn });
      const K = monaco.languages.CompletionItemKind;
      const ident = (n) => quoteIdent(engine, n);
      const dot = /([\w$"`[\]]+)\.$/.exec(before);
      const full = model.getValue();
      const aliases = parseAliases(full);
      const suggestions = [];

      if (dot && comp) {
        const q = dot[1].replace(/["`[\]]/g, '');
        const target = aliases[q.toLowerCase()] || q;
        const t = findTable(comp, target, tab && tab.schema);
        if (t) {
          t.columns.forEach((c, i) => suggestions.push({ label: c, kind: K.Field, insertText: ident(c), detail: `${t.schema}.${t.name}`, range, sortText: String(i).padStart(4, '0') }));
          return { suggestions };
        }
        const inSchema = comp.tables.filter((x) => x.schema.toLowerCase() === q.toLowerCase());
        inSchema.forEach((x) => suggestions.push({ label: x.name, kind: K.Struct, insertText: ident(x.name), detail: `tabla · ${x.schema}`, range }));
        return { suggestions };
      }

      const seen = new Set();
      if (comp) {
        const referenced = new Set(Object.values(aliases).map((n) => n.toLowerCase()));
        for (const t of comp.tables) {
          const label = t.schema === ((tab && tab.schema) || comp.defaultSchema) || (engine === 'sqlite' && t.schema === 'main') ? t.name : `${t.schema}.${t.name}`;
          suggestions.push({ label, kind: K.Struct, insertText: label.split('.').map(ident).join('.'), detail: `tabla · ${t.schema}`, range, sortText: '1' + label });
          const isRef = referenced.has(t.name.toLowerCase()) || referenced.has(`${t.schema}.${t.name}`.toLowerCase());
          if (isRef) {
            for (const c of t.columns) {
              if (seen.has(c)) continue;
              seen.add(c);
              suggestions.push({ label: c, kind: K.Field, insertText: ident(c), detail: `columna · ${t.name}`, range, sortText: '0' + c });
            }
          }
        }
      }
      if (comp && comp.routines) {
        for (const r of comp.routines.slice(0, 2000)) {
          const label = r.schema === ((tab && tab.schema) || comp.defaultSchema) ? r.name : `${r.schema}.${r.name}`;
          suggestions.push({ label, kind: K.Method, insertText: label, detail: `rutina · ${r.schema}`, range, sortText: '15' + label });
        }
      }
      for (const kw of SQL_KEYWORDS) suggestions.push({ label: kw, kind: K.Keyword, insertText: kw, range, sortText: '2' + kw });
      for (const fn of SQL_FUNCTIONS) suggestions.push({ label: fn, kind: K.Function, insertText: fn + '($0)', insertTextRules: monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet, range, sortText: '3' + fn });
      return { suggestions };
    },
  });
}

/* =====================================================================
 * Consola SQL
 * ===================================================================== */
const consoleCount = {};

function connOptions(selected) {
  return state.connections.map((c) => `<option value="${c.id}"${c.id === selected ? ' selected' : ''}>${esc(c.name)}</option>`).join('');
}

const FORMAT_LANG = { postgres: 'postgresql', mysql: 'mysql', mssql: 'transactsql', sqlite: 'sqlite', oracle: 'plsql', clickhouse: 'sql', generic: 'sql' };

function openConsole(connId, initialSql = '', { title, restore = false, savedId = null, schema = null } = {}) {
  connId = connId || state.lastConnId || state.connections[0]?.id;
  if (!connId) { openConnDialog(); return null; }
  const conn = connById(connId);
  consoleCount[connId] = (consoleCount[connId] || 0) + 1;
  const n = consoleCount[connId];
  const tab = {
    id: uid(), type: 'console', connId, savedId,
    title: title || `${conn.name}${n > 1 ? ` [${n}]` : ''}`,
    results: [], activeResult: 0, log: [], autoCommit: true, schema: schema || null,
  };
  tab.renderTx = () => renderConsoleTx(tab);
  tab.logTx = (what) => logLine(tab, `<span class="ok">✓</span> ${what}`);
  tab.el = h(`<div class="tabpane console-pane">
    <div class="pane-toolbar ctb">
      <div class="ctb-run">
        <button class="btn run" data-a="run" title="Ejecutar sentencia o selección (Ctrl+Enter)"><span class="i i-play"></span>Ejecutar</button>
        <button class="btn ghost stop" data-a="cancel" title="Cancelar la consulta en curso" disabled><span class="i i-stop"></span>Detener</button>
        <button class="btn ghost" data-a="runall" title="Ejecutar script completo (Ctrl+Shift+Enter)"><span class="i i-playall"></span>Script</button>
        <button class="btn ghost" data-a="loop" title="Ejecutar en bucle con un máximo de repeticiones"><span class="i i-loop"></span>Bucle</button>
      </div>
      <div class="ctb-tools">
        <button class="ibtn" data-a="explain" title="Plan de ejecución (Ctrl+Shift+E)"><span class="i i-plan"></span></button>
        <button class="ibtn" data-a="format" title="Formatear SQL (Ctrl+Alt+L)"><span class="i i-format"></span></button>
        <button class="ibtn" data-a="save" title="Guardar consulta (Ctrl+S)"><span class="i i-star"></span></button>
      </div>
      <span class="flex"></span>
      <span class="mode-chip"></span>
      <div class="ctb-ctx" title="Dónde se ejecuta esta consola">
        <span class="i i-schema"></span>
        <select class="conn-select" title="Conexión de esta consola">${connOptions(connId)}</select>
        <span class="ctx-sep hidden">/</span>
        <select class="schema-select hidden" title="Base o esquema de esta consola: las tablas que escribas sin prefijo se buscan aquí"></select>
      </div>
      <span class="tx-ctl"></span>
      <label class="ctb-limit" title="Máximo de filas que se traen por resultado"><span>Límite</span><input type="number" class="maxrows" value="${state.settings.maxRows}" min="1" step="100"></label>
    </div>
    <div class="editor-host"></div>
    <div class="hresizer"></div>
    <div class="results"><div class="rhead"><div class="rtabs"></div><span class="run-state"></span></div><div class="rbody"></div></div>
  </div>`);
  const host = $('.editor-host', tab.el);
  dragResize($('.hresizer', tab.el), {
    axis: 'y',
    onMove: (d, h0) => { if (d === null) return host.offsetHeight; const total = tab.el.offsetHeight - 90; host.style.flexBasis = Math.max(60, Math.min(total, h0 + d)) + 'px'; },
  });
  const act = {
    run: () => runConsole(tab, false),
    runall: () => runConsole(tab, true),
    loop: () => openLoopDialog(tab),
    cancel: () => cancelConsole(tab),
    explain: () => explainConsole(tab),
    format: () => formatConsole(tab),
    save: () => saveConsoleQuery(tab),
    ai: () => toggleAiPanel(tab),
  };
  $$('[data-a]', $('.pane-toolbar', tab.el)).forEach((b) => b.addEventListener('click', () => act[b.dataset.a]()));
  // Esquema por defecto de la consola
  const schemaSel = $('.schema-select', tab.el);
  const ctxSep = $('.ctx-sep', tab.el);
  tab.loadSchemas = async () => {
    // Las capacidades reales se conocen al conectar: primero conectar, luego decidir si se muestra
    try { await ensureConnected(tab.connId); } catch { /* se reintenta al conectar */ }
    if (!capsOf(tab.connId).setSchema) { schemaSel.classList.add('hidden'); ctxSep.classList.add('hidden'); return; }
    try {
      const nodes = await call('db:tree', tab.connId, null);
      const list = nodes.filter((n) => n.kind === 'schema').map((n) => n.schema);
      const def = (nodes.find((n) => n.kind === 'schema' && n.isDefault) || {}).schema || state.completion[tab.connId]?.defaultSchema || '';
      const word = ['mysql', 'clickhouse', 'mongo'].includes(dialectOf(tab.connId)) ? 'Base' : 'Esquema';
      if (tab.schema && !list.includes(tab.schema)) list.unshift(tab.schema);
      schemaSel.innerHTML = `<option value="">${def ? esc(def) : `(sin ${word.toLowerCase()} — escribe base.tabla)`}</option>` + list.filter((s) => s !== def).map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join('');
      schemaSel.title = `${word} de esta consola: las tablas que escribas sin prefijo se buscan aquí`;
      schemaSel.value = tab.schema && tab.schema !== def ? tab.schema : '';
      schemaSel.classList.remove('hidden'); ctxSep.classList.remove('hidden');
    } catch { schemaSel.classList.add('hidden'); ctxSep.classList.add('hidden'); }
  };
  schemaSel.addEventListener('change', () => {
    tab.schema = schemaSel.value || null;
    logLine(tab, `<span class="ok">✓</span> Las tablas sin esquema se buscarán en <b>${esc(schemaSel.selectedOptions[0].textContent)}</b>`);
    saveSession(); updateStatus();
  });
  $('.conn-select', tab.el).addEventListener('change', async (e) => {
    tab.connId = e.target.value;
    tab.schema = null;
    if (!tab.savedId && !title) tab.title = connById(tab.connId).name;
    state.lastConnId = tab.connId;
    renderTabbar(); updateStatus(); saveSession();
    tab.applyCaps();
    try { await ensureConnected(tab.connId); } catch (err) { logLine(tab, `<span class="er">No se pudo conectar: ${esc(err.message)}</span>`); }
    if (state.connected.has(tab.connId) && !state.completion[tab.connId]) loadCompletion(tab.connId);
    tab.loadSchemas();
  });
  tab.applyCaps = () => {
    const caps = capsOf(tab.connId);
    const c = connById(tab.connId);
    $('[data-a="explain"]', tab.el).disabled = !caps.explain;
    $('[data-a="format"]', tab.el).disabled = caps.kind !== 'sql';
    $('.mode-chip', tab.el).innerHTML = c && c.mode ? `<span class="chip ${c.mode}"><span class="i i-lock"></span>${MODE_LABEL[c.mode]}</span>` : '';
    if (tab.editor) monaco.editor.setModelLanguage(tab.editor.getModel(), caps.language || 'sql');
    if (!tab.running) $('[data-a="cancel"]', tab.el).disabled = true;
    renderConsoleTx(tab);
  };
  addTab(tab);
  renderResults(tab);
  tab.loadSchemas();

  whenMonaco().then(() => {
    tab.editor = monaco.editor.create(host, {
      value: initialSql, language: capsOf(connId).language || 'sql', theme: monacoTheme(), automaticLayout: true,
      minimap: { enabled: false }, fontSize: state.settings.editorFont, lineHeight: Math.round(state.settings.editorFont * 1.55),
      fontFamily: '"JetBrains Mono Variable", "JetBrains Mono", "Cascadia Code", Consolas, "SF Mono", Menlo, monospace',
      scrollBeyondLastLine: false, renderLineHighlight: 'all', tabSize: 2, wordBasedSuggestions: 'off',
      quickSuggestions: { other: true, comments: false, strings: false }, suggestOnTriggerCharacters: true,
      padding: { top: 8 }, fixedOverflowWidgets: true, smoothScrolling: true, tabCompletion: 'on', snippetSuggestions: 'top',
    });
    setupGoToDefinition(tab);
    const K = monaco.KeyMod;
    const C = monaco.KeyCode;
    // addAction (y no addCommand): los atajos quedan ligados a ESTE editor aunque haya varias consolas abiertas
    const act = (id, label, kb, run) => tab.editor.addAction({ id: `revex.${id}`, label, keybindings: [kb], run: () => run() });
    act('run', 'Ejecutar sentencia', K.CtrlCmd | C.Enter, () => runConsole(tab, false));
    act('runAll', 'Ejecutar script', K.CtrlCmd | K.Shift | C.Enter, () => runConsole(tab, true));
    act('format', 'Formatear SQL', K.CtrlCmd | K.Alt | C.KeyL, () => formatConsole(tab));
    act('explain', 'Plan de ejecución', K.CtrlCmd | K.Shift | C.KeyE, () => explainConsole(tab));
    act('save', 'Guardar', K.CtrlCmd | C.KeyS, () => saveConsoleQuery(tab));
    tab.editor.onDidChangeModelContent(() => { saveSessionSoon(); if (tab.savedId || tab.file) markDirty(tab, true); });
    const pos = tab.editor.getModel().getPositionAt(initialSql.length);
    tab.editor.setPosition(pos);
    tab.applyCaps();
    if (state.active === tab.id) tab.editor.focus();
  });
  tab.onShow = () => { if (tab.editor) setTimeout(() => tab.editor.focus(), 0); };
  tab.dispose = () => { if (tab.editor) { tab.editor.getModel().dispose(); tab.editor.dispose(); } };
  if (!restore) ensureConnected(connId).catch((e) => logLine(tab, `<span class="er">No se pudo conectar: ${esc(e.message)}</span>`));
  else if (state.connected.has(connId)) loadCompletion(connId);
  if (!restore) saveSession();
  tab.applyCaps();
  return tab;
}

function markDirty(tab, dirty) {
  if (!!tab.dirty === dirty) return;
  tab.dirty = dirty;
  renderTabbar();
}

function insertIntoConsole(connId, sql) {
  let tab = activeTab();
  if (!tab || tab.type !== 'console' || tab.connId !== connId) {
    tab = state.tabs.find((t) => t.type === 'console' && t.connId === connId);
    if (!tab) { openConsole(connId, sql); return; }
    activateTab(tab.id);
  }
  whenMonaco().then(() => {
    const ed = tab.editor;
    if (!ed) return;
    const model = ed.getModel();
    const sel = ed.getSelection();
    const prefix = model.getValue().trim() && sel.isEmpty() && sel.startColumn > 1 ? '\n' : '';
    ed.executeEdits('insert', [{ range: sel, text: prefix + sql, forceMoveMarkers: true }]);
    ed.focus();
  });
}

/** Sentencias con su posición, según el motor (Redis: una por línea; Mongo: separadas por ; o línea en blanco). */
function statementsWithOffsets(text, engine) {
  if (engine === 'redis') {
    const out = [];
    let pos = 0;
    for (const line of text.split('\n')) {
      const t = line.trim();
      if (t && !t.startsWith('#') && !t.startsWith('//')) {
        const lead = line.length - line.trimStart().length;
        out.push({ sql: t, start: pos + lead, end: pos + lead + t.length });
      }
      pos += line.length + 1;
    }
    return out;
  }
  if (engine === 'mongo') {
    const out = [];
    const re = /\n[ \t]*\n/g;
    let last = 0;
    let m;
    const chunks = [];
    while ((m = re.exec(text))) { chunks.push([last, m.index]); last = m.index + m[0].length; }
    chunks.push([last, text.length]);
    for (const [a, b] of chunks) for (const s of splitSql(text.slice(a, b), {})) out.push({ sql: s.sql, start: a + s.start, end: a + s.end });
    return out;
  }
  return splitSql(text, { dialect: engine });
}

function statementAtCursor(tab) {
  const ed = tab.editor;
  const model = ed.getModel();
  const sel = ed.getSelection();
  if (sel && !sel.isEmpty()) return { text: model.getValueInRange(sel), offset: model.getOffsetAt(sel.getStartPosition()) };
  const full = model.getValue();
  const pos = model.getOffsetAt(ed.getPosition());
  const stmts = statementsWithOffsets(full, dialectOf(tab.connId));
  if (!stmts.length) return null;
  let s = stmts.find((x) => pos >= x.start && pos <= x.end + 1);
  if (!s) s = [...stmts].reverse().find((x) => x.end < pos) || stmts[0];
  return { text: s.sql, offset: s.start };
}

function flashRange(tab, offset, length) {
  const model = tab.editor.getModel();
  const a = model.getPositionAt(offset);
  const b = model.getPositionAt(offset + length);
  const ids = tab.editor.deltaDecorations([], [{ range: new monaco.Range(a.lineNumber, a.column, b.lineNumber, b.column), options: { className: 'exec-highlight', isWholeLine: false } }]);
  setTimeout(() => tab.editor.deltaDecorations(ids, []), 700);
}

const now = () => new Date().toLocaleTimeString();
function logLine(tab, html) {
  tab.log.push(`<span class="ts">[${now()}]</span> ${html}`);
  if (tab.log.length > 500) tab.log.splice(0, tab.log.length - 500);
  const logEl = $('.log', tab.el);
  if (logEl) { logEl.innerHTML = tab.log.join('\n'); logEl.scrollTop = logEl.scrollHeight; }
}

/* ---------- Parámetros :nombre ---------- */
const paramMemory = {};

/** Busca :nombre fuera de cadenas y comentarios (ignora los casts :: de PostgreSQL). */
function findParams(text, engine) {
  const clean = stripSql(text, engine);
  const names = [];
  const re = /(^|[^:\w]):([A-Za-z_][\w]*)\b/g;
  let m;
  while ((m = re.exec(clean))) if (!names.includes(m[2])) names.push(m[2]);
  return names;
}

function substituteParams(text, engine, values) {
  // Recorre el texto original respetando cadenas y comentarios
  let out = '';
  let i = 0;
  const n = text.length;
  const skipTo = (j) => { out += text.slice(i, j); i = j; };
  while (i < n) {
    const c = text[i];
    const c2 = text[i + 1];
    if (c === '-' && c2 === '-') { const j = text.indexOf('\n', i); skipTo(j < 0 ? n : j); continue; }
    if (c === '/' && c2 === '*') { const j = text.indexOf('*/', i + 2); skipTo(j < 0 ? n : j + 2); continue; }
    if (c === "'" || c === '"' || c === '`') {
      let j = i + 1;
      while (j < n) { if (text[j] === c) { if (text[j + 1] === c) { j += 2; continue; } j++; break; } if (text[j] === '\\' && engine === 'mysql') j++; j++; }
      skipTo(j); continue;
    }
    if (c === ':' && text[i + 1] === ':') { out += '::'; i += 2; continue; }
    if (c === ':' && /[A-Za-z_]/.test(text[i + 1] || '') && !/[\w]/.test(text[i - 1] || '')) {
      const m = /^[A-Za-z_]\w*/.exec(text.slice(i + 1));
      const name = m[0];
      if (name in values) { out += values[name]; i += 1 + name.length; continue; }
    }
    out += c;
    i++;
  }
  return out;
}

function askParams(names) {
  return new Promise((resolve) => {
    const body = h(`<div class="param-form">
      <div class="hint">Escribe el valor de cada parámetro. Los textos se ponen entre comillas automáticamente; marca «SQL» para insertar el valor tal cual (números, NULL, funciones…).</div>
      ${names.map((n) => `<div class="param-row"><label>:${esc(n)}</label><input type="text" data-p="${esc(n)}" spellcheck="false"><label class="chk"><input type="checkbox" data-raw="${esc(n)}"> SQL</label></div>`).join('')}
    </div>`);
    for (const n of names) {
      const mem = paramMemory[n];
      if (mem) { $(`[data-p="${n}"]`, body).value = mem.value; $(`[data-raw="${n}"]`, body).checked = mem.raw; }
    }
    const ok = h('<button class="btn primary">Ejecutar</button>');
    const cancel = h('<button class="btn">Cancelar</button>');
    const m = openModal({ title: 'Parámetros de la consulta', cls: 'small', body, foot: [h('<span class="flex"></span>'), cancel, ok] });
    let done = false;
    const finish = (v) => { if (done) return; done = true; m.close(); resolve(v); };
    ok.addEventListener('click', () => {
      const values = {};
      for (const n of names) {
        const v = $(`[data-p="${n}"]`, body).value;
        const raw = $(`[data-raw="${n}"]`, body).checked;
        paramMemory[n] = { value: v, raw };
        const auto = /^-?\d+(\.\d+)?$/.test(v.trim()) || /^null$/i.test(v.trim());
        values[n] = raw || auto ? (v.trim() || 'NULL') : quoteLiteral(v);
      }
      finish(values);
    });
    cancel.addEventListener('click', () => finish(null));
    body.addEventListener('keydown', (e) => { if (e.key === 'Enter') ok.click(); });
    new MutationObserver((_x, obs) => { if (!m.el.isConnected) { obs.disconnect(); finish(null); } }).observe($('#modal-root'), { childList: true });
    setTimeout(() => $('input[data-p]', body).focus(), 0);
  });
}

/* ---------- Ejecución ---------- */
async function runConsole(tab, all) {
  if (!tab.editor || tab.running) return;
  let text;
  let offset = 0;
  if (all) {
    const sel = tab.editor.getSelection();
    text = sel && !sel.isEmpty() ? tab.editor.getModel().getValueInRange(sel) : tab.editor.getValue();
    offset = sel && !sel.isEmpty() ? tab.editor.getModel().getOffsetAt(sel.getStartPosition()) : 0;
  } else {
    const s = statementAtCursor(tab);
    if (!s) return;
    text = s.text; offset = s.offset;
  }
  if (!text.trim()) return;
  const engine = dialectOf(tab.connId);
  if (isSqlConn(tab.connId)) {
    const params = findParams(text, engine);
    if (params.length) {
      const values = await askParams(params);
      if (!values) return;
      text = substituteParams(text, engine, values);
    }
  }
  flashRange(tab, offset, text.length);
  tab.lastRun = { offset };
  await executeInConsole(tab, text);
}

async function executeInConsole(tab, text, { confirmed = false } = {}) {
  const maxRows = Math.max(1, Number($('.maxrows', tab.el).value) || state.settings.maxRows);
  const stateEl = $('.run-state', tab.el);
  tab.running = true;
  stateEl.innerHTML = '<span class="spinner"></span> Ejecutando…';
  $$('.pane-toolbar .btn:not(.stop), .pane-toolbar .ibtn', tab.el).forEach((b) => { b.disabled = true; });
  const t0 = performance.now();
  let pendingConfirm = null;
  clearErrorMarkers(tab);
  try {
    await ensureConnected(tab.connId);
    $('[data-a="cancel"]', tab.el).disabled = !capsOf(tab.connId).cancel;
    const res = await call('db:query', tab.connId, text, { maxRows, confirmed, autoCommit: tab.autoCommit !== false, schema: tab.schema || null });
    if ('txActive' in res) setTxState(tab.connId, res.txActive);
    if (res.needsConfirm) pendingConfirm = res.statements;
    const items = res.items || [];
    if (!pendingConfirm) {
    const results = [];
    let ddl = false;
    for (const it of items) {
      const short = esc(it.sql.replace(/\s+/g, ' ').slice(0, 140));
      if (it.error) {
        logLine(tab, `<span class="sq">${short}</span>\n<span class="er">${it.cancelled ? '■ Cancelada: ' : '✗ '}${esc(it.error)}</span>`);
        continue;
      }
      if (/^\s*(create|alter|drop|rename|truncate)\b/i.test(it.sql) || /\.(drop|create\w*|rename)\s*\(/.test(it.sql)) ddl = true;
      if (it.rows) {
        results.push(it);
        logLine(tab, `<span class="sq">${short}</span>\n<span class="ok">✓</span> ${it.total} fila${it.total === 1 ? '' : 's'} en ${it.ms} ms${it.truncated ? ` <span class="muted">(se muestran ${it.rows.length})</span>` : ''}${it.message ? ` <span class="muted">· ${esc(it.message)}</span>` : ''}`);
      } else {
        logLine(tab, `<span class="sq">${short}</span>\n<span class="ok">✓</span> ${it.message ? esc(it.message) : it.affected != null ? `${it.affected} fila${it.affected === 1 ? '' : 's'} afectada${it.affected === 1 ? '' : 's'}` : 'completado'} en ${it.ms} ms`);
      }
    }
    const failed = items.find((x) => x.error);
    const pinned = tab.results.filter((x) => x.pinned);
    tab.results = [...pinned, ...results];
    tab.activeResult = results.length && !failed ? pinned.length + 1 : 0;
    if (failed && !failed.cancelled) markError(tab, failed);
    renderResults(tab);
    const total = Math.round(performance.now() - t0);
    stateEl.textContent = failed ? '' : `${items.length} sentencia${items.length === 1 ? '' : 's'} · ${total} ms`;
    setStatus(failed ? 'La ejecución terminó con errores' : `Ejecutado en ${total} ms`);
    if (failed) {
      stateEl.innerHTML = `<span style="color:var(--err)">${failed.cancelled ? 'Cancelada' : 'Error'}</span>`;
      if (!failed.cancelled) toast(failed.error, 'er');
    }
    if (ddl) loadCompletion(tab.connId);
    }
  } catch (e) {
    logLine(tab, `<span class="er">✗ ${esc(e.message)}</span>`);
    tab.activeResult = 0;
    renderResults(tab);
    stateEl.innerHTML = '<span style="color:var(--err)">Error</span>';
    toast(e.message, 'er');
  } finally {
    tab.running = false;
    $$('.pane-toolbar .btn, .pane-toolbar .ibtn', tab.el).forEach((b) => { b.disabled = false; });
    $('[data-a="cancel"]', tab.el).disabled = true;
    tab.applyCaps();
    if (state.active === tab.id && tab.editor && !document.querySelector('.backdrop')) tab.editor.focus();
    if (pendingConfirm) stateEl.textContent = '';
    if (!$('#history').classList.contains('hidden')) renderSidePanel();
  }
  if (pendingConfirm) {
    const c = connById(tab.connId);
    const list = pendingConfirm.map((x) => '• ' + x.replace(/\s+/g, ' ').slice(0, 200)).join('\n');
    const ok = await confirmDialog(`Confirmar cambios en «${c.name}»`, `Esta conexión pide confirmación antes de modificar datos o estructura.\nSe van a ejecutar ${pendingConfirm.length} sentencia${pendingConfirm.length === 1 ? '' : 's'} que modifica${pendingConfirm.length === 1 ? '' : 'n'}:\n\n${list}`, { okLabel: 'Ejecutar', danger: true });
    if (ok) await executeInConsole(tab, text, { confirmed: true });
    else logLine(tab, '<span class="muted">Ejecución cancelada por el usuario.</span>');
  }
}

async function cancelConsole(tab) {
  if (!tab.running) return;
  if (stopLoop(tab)) return;
  try {
    const ok = await call('db:cancel', tab.connId);
    if (!ok) toast('Este motor no permite cancelar la consulta en curso.', 'er');
    else if (tab.running) $('.run-state', tab.el).innerHTML = '<span class="spinner"></span> Cancelando…';
  } catch (e) { toast(e.message, 'er'); }
}

async function formatConsole(tab) {
  if (!tab.editor || !isSqlConn(tab.connId)) return;
  try { await loadSqlFormatter(); } catch (e) { toast('El formateador no está disponible.', 'er'); return; }
  const ed = tab.editor;
  const model = ed.getModel();
  const sel = ed.getSelection();
  const range = sel && !sel.isEmpty() ? sel : model.getFullModelRange();
  const src = model.getValueInRange(range);
  const opts = { language: FORMAT_LANG[dialectOf(tab.connId)] || 'sql', keywordCase: 'upper', tabWidth: 2, linesBetweenQueries: 1, paramTypes: { named: [':'] } };
  let out;
  try {
    out = window.sqlFormatter.format(src, opts);
  } catch {
    try { out = window.sqlFormatter.format(src, { ...opts, language: 'sql' }); } catch (e) { toast('No se pudo formatear: ' + e.message, 'er'); return; }
  }
  ed.pushUndoStop();
  ed.executeEdits('format', [{ range, text: out + (range === sel ? '' : '\n') }]);
  ed.pushUndoStop();
}

async function explainConsole(tab) {
  if (!tab.editor || !capsOf(tab.connId).explain) return;
  const s = statementAtCursor(tab);
  if (!s || !s.text.trim()) return;
  if (isSqlConn(tab.connId)) {
    const params = findParams(s.text, dialectOf(tab.connId));
    if (params.length) {
      const values = await askParams(params);
      if (!values) return;
      s.text = substituteParams(s.text, dialectOf(tab.connId), values);
    }
  }
  const stateEl = $('.run-state', tab.el);
  stateEl.innerHTML = '<span class="spinner"></span> Obteniendo plan…';
  try {
    await ensureConnected(tab.connId);
    const plan = await call('db:explain', tab.connId, s.text, { analyze: false, schema: tab.schema || null });
    const pinned = tab.results.filter((x) => x.pinned);
    tab.results = [...pinned, { kind: 'plan', plan, sql: s.text, connId: tab.connId }];
    tab.activeResult = pinned.length + 1;
    renderResults(tab);
    stateEl.textContent = 'Plan de ejecución';
    if (state.active === tab.id) tab.editor.focus();
  } catch (e) {
    stateEl.innerHTML = '<span style="color:var(--err)">Error</span>';
    logLine(tab, `<span class="sq">EXPLAIN</span>\n<span class="er">✗ ${esc(e.message)}</span>`);
    toast(e.message, 'er');
  }
}

function renderResults(tab) {
  const rtabs = $('.rtabs', tab.el);
  const rbody = $('.rbody', tab.el);
  const labels = ['Salida', ...tab.results.map((r, i) => {
    if (r.kind === 'plan') return 'Plan de ejecución';
    if (r.label) return r.label;
    if (r.pinned) return `${(/\bfrom\s+([\w$."`[\]]+)/i.exec(r.sql) || [0, 'Resultado'])[1].replace(/["`[\]]/g, '')} · ${r.pinLabel || ''}`;
    const m = /\bfrom\s+([\w$."`[\]]+)/i.exec(r.sql) || /db\.(?:getCollection\(["']([^"']+)["']\)|([\w$]+))\./.exec(r.sql);
    const name = m ? (m[2] || m[1]).replace(/["`[\]]/g, '') : 'Resultado';
    return `${name}${tab.results.length > 1 ? ` ${i + 1}` : ''}`;
  })];
  rtabs.innerHTML = labels.map((l, i) => {
    const ico = i === 0 ? 'i-console' : tab.results[i - 1].kind === 'plan' ? 'i-plan' : 'i-table';
    const r = i ? tab.results[i - 1] : null;
    const pin = r && r.kind !== 'plan' ? `<span class="rpin${r.pinned ? ' on' : ''}" title="${r.pinned ? 'Desfijar (se quitará en la próxima ejecución)' : 'Fijar: conservar este resultado al volver a ejecutar'}"><span class="i i-pin"></span></span>` : '';
    return `<div class="rtab${i === tab.activeResult ? ' active' : ''}${r && r.pinned ? ' pinned' : ''}" data-i="${i}"><span class="i ${ico}" style="width:14px;height:14px${i ? ';color:#6c9fe8' : ''}"></span>${esc(l)}${pin}</div>`;
  }).join('');
  $$('.rtab', rtabs).forEach((el) => el.addEventListener('click', (e) => {
    const i = Number(el.dataset.i);
    if (e.target.closest('.rpin')) { const r = tab.results[i - 1]; r.pinned = !r.pinned; if (r.pinned) r.pinLabel = new Date().toLocaleTimeString(); renderResults(tab); return; }
    tab.activeResult = i; renderResults(tab);
  }));
  rbody.innerHTML = '';
  if (tab.activeResult === 0) {
    const pane = h('<div class="rpane"><div class="log"></div></div>');
    rbody.appendChild(pane);
    const logEl = $('.log', pane);
    const hint = isSqlConn(tab.connId)
      ? 'Escribe una consulta y pulsa Ctrl+Enter para ejecutarla. Usa :nombre para parámetros.'
      : dialectOf(tab.connId) === 'mongo' ? 'Ejemplos: db.clientes.find({ edad: { $gt: 30 } }).limit(20)   ·   show collections   ·   use otra_base'
        : 'Un comando por línea, por ejemplo: GET clave · HGETALL usuario:1 · SCAN 0 MATCH sesion:* COUNT 100';
    logEl.innerHTML = tab.log.length ? tab.log.join('\n') : `<span class="muted">${esc(hint)}</span>`;
    logEl.scrollTop = logEl.scrollHeight;
    return;
  }
  const r = tab.results[tab.activeResult - 1];
  if (r.kind === 'plan') {
    const pane = h('<div class="rpane plan-pane"></div>');
    rbody.appendChild(pane);
    renderPlan(pane, r.plan, {
      onAnalyze: capsOf(tab.connId).kind === 'sql' && ['postgres', 'mysql'].includes(dialectOf(tab.connId)) ? async () => {
        const c = connById(tab.connId);
        if (!isReadOnlySql(r.sql, dialectOf(tab.connId)) && !(await confirmDialog('EXPLAIN ANALYZE', 'EXPLAIN ANALYZE ejecuta la sentencia de verdad. Como esta sentencia modifica datos, los cambios se aplicarán.\n¿Continuar?', { okLabel: 'Ejecutar', danger: true }))) return;
        if (c.mode === 'readonly' && !isReadOnlySql(r.sql, dialectOf(tab.connId))) { toast('La conexión es de solo lectura.', 'er'); return; }
        try {
          const plan = await call('db:explain', tab.connId, r.sql, { analyze: true, schema: tab.schema || null });
          tab.results = [{ ...r, plan, analyzed: true }];
          renderResults(tab);
        } catch (e) { toast(e.message, 'er'); }
      } : null,
      analyzed: r.analyzed,
    });
    return;
  }
  const pane = h(`<div class="rpane"><div class="grid-host"></div>
    <div class="pane-footer"><span>${r.total} fila${r.total === 1 ? '' : 's'}${r.truncated ? ` <span class="warn">· se muestran ${r.rows.length} (sube el límite para ver más)</span>` : ''} · ${r.ms} ms</span>
    <span class="flex"></span><span class="cellinfo"></span>
    <button class="btn ghost" data-a="chart"><span class="i i-chart"></span>Gráfica</button>
    <button class="btn ghost" data-a="export"><span class="i i-export"></span>Exportar</button></div></div>`);
  rbody.appendChild(pane);
  const editValue = () => openValueEditor(grid.columns[grid.sel.c], grid.currentValue(), {
    editable: grid.editable, onSave: (v) => grid.setCurrent(v),
  });
  const grid = new DataGrid($('.grid-host', pane), {
    onCopy: copyText,
    readClipboard: () => call('clipboard:read'),
    onEditValue: editValue,
    onCopyAs: () => copyText(formatSelection('tsv', grid.selectionData())),
    onContextMenu: (e, ctx) => showMenu(e.clientX, e.clientY, [
      { label: 'Copiar', kb: 'Ctrl+C', action: () => grid.copy() },
      ...copyAsItems(grid, { connId: tab.connId, table: 'tabla' }),
      { sep: true },
      { label: grid.editable ? 'Editar valor en ventana…' : 'Ver valor completo…', kb: 'Shift+Enter', action: editValue },
      grid.editable ? { label: 'Establecer NULL', action: () => grid.setCurrent(null) } : null,
      grid.editable ? { label: 'Pegar', kb: 'Ctrl+V', action: () => call('clipboard:read').then((t) => grid.paste(t)) } : null,
      { label: 'Buscar en el resultado…', kb: 'Ctrl+F', action: () => grid.openFind() },
      { label: 'Ver fila como formulario…', action: () => openFormView(grid, { title: labels[tab.activeResult] }) },
      { sep: true },
      { label: 'Crear gráfica…', action: () => openChartDialog({ columns: r.columns, rows: grid.exportRows(), name: labels[tab.activeResult] }) },
      { label: 'Exportar resultado…', action: () => openExportDialog({ connId: tab.connId, columns: r.columns, rows: grid.exportRows(), name: labels[tab.activeResult], query: r.sql, querySchema: tab.schema || null, truncated: r.truncated, total: r.total }) },
    ].filter(Boolean)),
    onView: viewValue,
  });
  grid.setData({ columns: r.columns, rows: r.rows, emptyText: 'La consulta no devolvió filas' });
  $('[data-a="export"]', pane).addEventListener('click', () => openExportDialog({ connId: tab.connId, columns: r.columns, rows: grid.exportRows(), name: labels[tab.activeResult], query: r.sql, querySchema: tab.schema || null, truncated: r.truncated, total: r.total }));
  enableResultEditing(tab, r, grid, pane);
  $('[data-a="chart"]', pane).addEventListener('click', () => openChartDialog({ columns: r.columns, rows: grid.exportRows(), name: labels[tab.activeResult] }));
}

function rowsAsInsert(connId, table, columns, rows) {
  const engine = dialectOf(connId);
  const cols = columns.map((c) => quoteIdent(engine, c)).join(', ');
  return rows.map((r) => `INSERT INTO ${table} (${cols}) VALUES (${r.map((v) => quoteLiteral(v === undefined ? null : v)).join(', ')});`).join('\n');
}

function viewValue(column, value) {
  const text = value === null || value === undefined ? 'NULL' : String(value);
  let pretty = text;
  if (/^\s*[[{]/.test(text)) { try { pretty = JSON.stringify(JSON.parse(text), null, 2); } catch { /* no es JSON */ } }
  const body = h(`<textarea readonly spellcheck="false" style="width:100%;height:340px;background:var(--bg);border:1px solid var(--line2);border-radius:6px;padding:10px;font:12px/1.5 var(--mono);resize:vertical;outline:none"></textarea>`);
  body.value = pretty;
  const copy = h('<button class="btn">Copiar</button>');
  const close = h('<button class="btn primary">Cerrar</button>');
  const m = openModal({ title: column || 'Valor', body, foot: [h(`<span class="flex" style="color:var(--fg3);font-size:12px">${text.length} caracteres</span>`), copy, close] });
  copy.addEventListener('click', () => copyText(text));
  close.addEventListener('click', m.close);
}

/* =====================================================================
 * Pestaña de datos de tabla (editable)
 * ===================================================================== */
function openTableTab(connId, schema, table, kind = 'table', { where, restore = false } = {}) {
  const existing = state.tabs.find((t) => t.type === 'table' && t.connId === connId && t.schema === schema && t.table === table);
  if (existing) {
    activateTab(existing.id);
    if (where !== undefined) { $('.where', existing.el).value = where; existing.where = where; existing.page = 0; loadTable(existing); }
    return existing;
  }
  const engine = dialectOf(connId);
  const tab = {
    id: uid(), type: 'table', connId, schema, table, kind,
    title: table, tooltip: `${connById(connId).name} · ${schema ? schema + '.' : ''}${table}`,
    page: 0, pageSize: state.settings.pageSize || 500, where: where || '', orderBy: '', sort: null, total: 0, pk: [], pending: 0, fks: [],
  };
  tab.el = h(`<div class="tabpane table-pane">
    <div class="pane-toolbar">
      <button class="ibtn" data-a="reload" title="Recargar (F5)"><span class="i i-refresh"></span></button>
      <span class="sep"></span>
      <button class="ibtn" data-a="first" title="Primera página"><span class="i i-first"></span></button>
      <button class="ibtn" data-a="prev" title="Página anterior"><span class="i i-prev"></span></button>
      <span class="pageinfo">…</span>
      <button class="ibtn" data-a="next" title="Página siguiente"><span class="i i-next"></span></button>
      <button class="ibtn" data-a="last" title="Última página"><span class="i i-last"></span></button>
      <select class="pagesize" title="Filas por página">${[100, 500, 1000, 5000].map((n) => `<option${n === tab.pageSize ? ' selected' : ''}>${n}</option>`).join('')}</select>
      <span class="sep"></span>
      <button class="ibtn" data-a="add" title="Añadir fila"><span class="i i-plus"></span></button>
      <button class="ibtn" data-a="del" title="Marcar filas para eliminar (Supr)"><span class="i i-minus"></span></button>
      <button class="ibtn" data-a="revert" title="Revertir cambios"><span class="i i-undo"></span></button>
      <button class="btn primary" data-a="submit" title="Enviar cambios a la base de datos (Ctrl+S)"><span class="i i-check"></span>Enviar</button>
      <span class="pending"></span>
      <span class="flex"></span>
      <span class="mode-chip"></span>
      <button class="ibtn" data-a="form" title="Ver la fila seleccionada como formulario"><span class="i i-form"></span></button>
      <button class="ibtn" data-a="ddl" title="Ver DDL"><span class="i i-code"></span></button>
      <button class="ibtn" data-a="design" title="Modificar estructura de la tabla"><span class="i i-design"></span></button>
      <button class="ibtn" data-a="import" title="Importar CSV / Excel en esta tabla"><span class="i i-import"></span></button>
      <button class="ibtn" data-a="console" title="Abrir consola para esta conexión"><span class="i i-console"></span></button>
      <button class="ibtn" data-a="chart" title="Crear gráfica"><span class="i i-chart"></span></button>
      <button class="ibtn" data-a="export" title="Exportar"><span class="i i-export"></span></button>
    </div>
    <div class="filterbar">
      <span class="kw kw1">WHERE</span><input class="where" spellcheck="false">
      <span class="kw kw2">ORDER BY</span><input class="orderby" spellcheck="false" style="flex:.6">
    </div>
    <div class="grid-host"></div>
    <div class="pane-footer"><span class="info"></span><span class="flex"></span><span class="sqlinfo"></span></div>
  </div>`);
  const $t = (s2) => $(s2, tab.el);
  $t('.where').value = tab.where;
  tab.grid = new DataGrid($t('.grid-host'), {
    onCopy: copyText,
    onChange: (n) => updateTableButtons(tab, n),
    onSort: (sort) => {
      tab.sort = sort;
      if (engine === 'mongo') tab.orderBy = sort ? `{ ${JSON.stringify(sort.col)}: ${sort.dir === 'desc' ? -1 : 1} }` : '';
      else tab.orderBy = sort ? `${quoteIdent(engine, sort.col)} ${sort.dir.toUpperCase()}` : '';
      $t('.orderby').value = tab.orderBy;
      tab.page = 0;
      loadTable(tab);
    },
    onContextMenu: (e, ctx) => tableCellMenu(e, tab, ctx),
    onView: viewValue,
    onFollow: (col, value) => { const fk = fkFor(tab, col); if (fk) followFk(tab, fk, value); },
    readClipboard: () => call('clipboard:read'),
    onEditValue: () => openValueEditor(tab.grid.columns[tab.grid.sel.c], tab.grid.currentValue(), { editable: tab.grid.editable, onSave: (v) => tab.grid.setCurrent(v) }),
    onCopyAs: () => copyText(formatSelection('tsv', tab.grid.selectionData())),
  });
  const act = {
    reload: () => loadTable(tab),
    first: () => { tab.page = 0; loadTable(tab); },
    prev: () => { if (tab.page > 0) { tab.page--; loadTable(tab); } },
    next: () => { if ((tab.page + 1) * tab.pageSize < tab.total) { tab.page++; loadTable(tab); } },
    last: () => { tab.page = Math.max(0, Math.ceil(tab.total / tab.pageSize) - 1); loadTable(tab); },
    add: () => tab.grid.addRow(),
    del: () => tab.grid.toggleDelete(),
    revert: () => tab.grid.revert(),
    submit: () => submitTable(tab),
    ddl: () => showDdl(connId, { kind, schema, name: table }),
    form: () => openFormView(tab.grid, { title: table }),
    design: () => openTableDesigner(connId, schema, table),
    import: () => openImportDialog(connId, schema, table, () => loadTable(tab, true)),
    console: () => openConsole(connId, isSqlConn(connId) ? selectSql(engine, qualified(connId, schema, table))
      : engine === 'mongo' ? `db.getCollection(${JSON.stringify(table)}).find({}).limit(100)\n` : `TYPE ${table}\n`),
    chart: () => openChartDialog({ columns: tab.grid.columns, rows: tab.grid.exportRows(), name: table }),
    export: () => openExportDialog({ connId, columns: tab.grid.columns, rows: tab.grid.exportRows(), name: table, table: tab }),
  };
  $$('[data-a]', tab.el).forEach((b) => b.addEventListener('click', () => act[b.dataset.a]()));
  $t('.pagesize').addEventListener('change', (e) => { tab.pageSize = Number(e.target.value); tab.page = 0; loadTable(tab); });
  const applyFilter = () => { tab.where = $t('.where').value; tab.orderBy = $t('.orderby').value; tab.sort = null; tab.page = 0; loadTable(tab); };
  $t('.where').addEventListener('keydown', (e) => { if (e.key === 'Enter') applyFilter(); });
  $t('.orderby').addEventListener('keydown', (e) => { if (e.key === 'Enter') applyFilter(); });
  tab.el.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); submitTable(tab); }
    else if (e.key === 'F5') { e.preventDefault(); loadTable(tab); }
  });
  tab.applyCaps = () => {
    const caps = capsOf(connId);
    const c = connById(connId);
    const ro = c && c.mode === 'readonly';
    const e2 = dialectOf(connId);
    $t('.kw1').textContent = e2 === 'mongo' ? 'FILTRO' : 'WHERE';
    $t('.kw2').textContent = e2 === 'mongo' ? 'ORDEN' : 'ORDER BY';
    $t('.where').placeholder = e2 === 'mongo' ? '{ estado: "activo", edad: { $gte: 18 } }' : "ej. id > 10 AND estado = 'activo'";
    $t('.orderby').placeholder = e2 === 'mongo' ? '{ creado: -1 }' : 'ej. creado DESC';
    $t('.filterbar').classList.toggle('hidden', e2 === 'redis');
    $t('[data-a="ddl"]').classList.toggle('hidden', !caps.ddl);
    $t('[data-a="design"]').classList.toggle('hidden', !caps.alter || kind !== 'table' || ro);
    $t('[data-a="import"]').classList.toggle('hidden', !caps.import || kind !== 'table' || ro);
    $t('.mode-chip').innerHTML = c && c.mode ? `<span class="chip ${c.mode}"><span class="i i-lock"></span>${MODE_LABEL[c.mode]}</span>` : '';
  };
  tab.onShow = () => tab.grid.host.focus({ preventScroll: true });
  addTab(tab);
  tab.applyCaps();
  updateTableButtons(tab, 0);
  if (restore) {
    // Al restaurar la sesión, los datos se cargan cuando se abre la pestaña
    $t('.info').textContent = 'Pulsa la pestaña para cargar los datos';
    const show = tab.onShow;
    tab.onShow = () => { if (!tab.loadedOnce) { tab.loadedOnce = true; loadTable(tab, true); } show(); };
  } else { tab.loadedOnce = true; loadTable(tab, true); }
  saveSession();
  return tab;
}

/**
 * Relaciones deducidas por el nombre, para bases sin FOREIGN KEY declaradas:
 * customer_id / customerId / id_customer → tabla customer, customers, customeres o customeries por su columna id.
 * Las declaradas mandan; solo se añaden columnas que no tengan ya una.
 */
async function withInferredFks(connId, schema, table, columns, declared) {
  const fks = (declared || []).filter((f) => !String(f.column).includes(','));
  if (!isSqlConn(connId)) return fks;
  if (!state.completion[connId]) await loadCompletion(connId);
  const comp = state.completion[connId];
  if (!comp || !comp.tables) return fks;
  const have = new Set(fks.map((f) => String(f.column)));
  const lc = (x) => String(x || '').toLowerCase();
  const byName = new Map();
  for (const t of comp.tables) { const k = lc(t.name); if (!byName.has(k)) byName.set(k, []); byName.get(k).push(t); }
  const out = [...fks];
  for (const col of columns) {
    if (have.has(col) || lc(col) === 'id') continue;
    const m = /^(.+?)_id$/i.exec(col) || /^([a-z][a-z0-9]*?)Id$/.exec(col) || /^id_(.+)$/i.exec(col);
    if (!m) continue;
    const base = lc(m[1]).replace(/^fk_/, '');
    const cands = [base, base + 's', base + 'es', base.replace(/y$/, 'ies'), base.replace(/s$/, ''), base.replace(/_/g, '')];
    let hit = null;
    for (const name of cands) {
      const list = byName.get(name);
      if (!list) continue;
      hit = list.find((t) => lc(t.schema) === lc(schema)) || list.find((t) => t.schema === comp.defaultSchema) || list[0];
      if (hit) break;
    }
    if (!hit) continue;
    if (lc(hit.name) === lc(table) && lc(hit.schema) === lc(schema)) continue;
    const refColumn = (hit.columns || []).find((c) => lc(c) === 'id') || (hit.columns || []).find((c) => lc(c) === lc(col));
    if (!refColumn) continue;
    out.push({ column: col, refSchema: hit.schema, refName: hit.name, refColumn, inferred: true });
  }
  return out;
}

/** Clave foránea de una sola columna que sale de esta columna (para navegar). */
function fkFor(tab, column) {
  return (tab.fks || []).find((f) => String(f.column) === column);
}

function followFk(tab, fk, value) {
  if (value === null || value === undefined) { toast('La celda es NULL: no hay fila relacionada.', ''); return; }
  const engine = dialectOf(tab.connId);
  const where = `${quoteIdent(engine, String(fk.refColumn))} = ${quoteLiteral(value)}`;
  openTableTab(tab.connId, fk.refSchema || tab.schema, fk.refName, 'table', { where });
}

function updateTableButtons(tab, pending) {
  tab.pending = pending;
  const editable = tab.grid.editable;
  const $t = (s2) => $(s2, tab.el);
  $t('[data-a="add"]').disabled = !editable;
  $t('[data-a="del"]').disabled = !editable;
  $t('[data-a="revert"]').disabled = !pending;
  $t('[data-a="submit"]').disabled = !pending;
  $t('.pending').textContent = pending ? `${pending} cambio${pending === 1 ? '' : 's'} pendiente${pending === 1 ? '' : 's'}` : '';
  renderTabbar();
}

async function loadTable(tab, first = false) {
  if (!first && tab.grid.hasChanges()) {
    if (!(await confirmDialog('Cambios sin enviar', 'Hay cambios pendientes. ¿Descartarlos y recargar?', { okLabel: 'Descartar', danger: true }))) return;
  }
  const $t = (s2) => $(s2, tab.el);
  $t('.info').innerHTML = '<span class="spinner" style="display:inline-block;vertical-align:-2px"></span> Cargando…';
  try {
    await ensureConnected(tab.connId);
    tab.applyCaps();
    const d = await call('db:tableData', tab.connId, {
      schema: tab.schema, table: tab.table, where: tab.where, orderBy: tab.orderBy,
      limit: tab.pageSize, offset: tab.page * tab.pageSize,
    });
    tab.total = d.total;
    tab.pk = d.pk;
    tab.fks = await withInferredFks(tab.connId, tab.schema, tab.table, d.columns, d.fks);
    tab.refs = [];
    if (isSqlConn(tab.connId) && tab.kind === 'table') call('db:refs', tab.connId, tab.schema, tab.table).then((r) => { tab.refs = r.filter((x) => !String(x.column).includes(',')); }).catch(() => {});
    const c = connById(tab.connId);
    const caps = capsOf(tab.connId);
    const readOnlyConn = c && c.mode === 'readonly';
    // Sin clave primaria también se puede editar: la fila se identifica por todos sus valores
    const colTypes = Object.fromEntries((d.colsMeta || []).map((m) => [m.name, m.type]));
    const rk = isSqlConn(tab.connId) || d.pk.length ? rowKey(d.pk, d.columns, colTypes) : null;
    const editable = !!(caps.edit && !readOnlyConn && tab.kind === 'table' && rk);
    tab.exactKey = !!(rk && rk.exact);
    const fkCols = new Set(tab.fks.map((f) => d.columns.indexOf(String(f.column))).filter((i) => i >= 0));
    tab.grid.fkTitle = (c) => { const f = fkFor(tab, d.columns[c]); return f ? `Ver el registro en ${f.refName} (${f.refColumn} = valor)` : 'Ver el registro relacionado'; };
    tab.grid.setData({
      columns: d.columns, rows: d.rows, editable, rowOffset: tab.page * tab.pageSize, sort: tab.sort, pk: rk ? rk.key : d.pk, colsMeta: d.colsMeta, fkCols,
      emptyText: tab.where ? 'Ningún registro coincide con el filtro' : 'La tabla está vacía',
    });
    const from = d.total ? tab.page * tab.pageSize + 1 : 0;
    const to = tab.page * tab.pageSize + d.rows.length;
    $t('.pageinfo').textContent = `${from.toLocaleString()}–${to.toLocaleString()} de ${d.total.toLocaleString()}`;
    $t('[data-a="prev"]').disabled = $t('[data-a="first"]').disabled = tab.page === 0;
    $t('[data-a="next"]').disabled = $t('[data-a="last"]').disabled = to >= d.total;
    let info;
    if (editable && tab.exactKey) info = '<span class="i i-key" style="color:#e0b84c;width:12px;height:12px;vertical-align:-2px"></span> Editable · <span class="muted" title="Cada fila se identifica por todos sus valores. Si hay filas idénticas, el cambio se rechaza sin guardar nada.">sin clave primaria</span>';
    else if (editable) info = `<span class="i i-key" style="color:#e0b84c;width:12px;height:12px;vertical-align:-2px"></span> Editable · clave: ${esc(d.pk.join(', '))}`;
    else if (readOnlyConn) info = '<span class="warn">Solo lectura — la conexión está protegida</span>';
    else if (!caps.edit) info = `<span class="warn">Solo lectura — ${esc(ENGINES[dialectOf(tab.connId)].label)} no admite edición por fila</span>`;
    else info = `<span class="warn">Solo lectura${tab.kind === 'view' ? ' (vista)' : ' — no hay columnas con las que identificar cada fila'}</span>`;
    if (fkCols.size) info += ` · <span class="muted"><span class="fkgo-hint">→</span> abre el registro relacionado</span>`;
    $t('.info').innerHTML = info;
    $t('.sqlinfo').textContent = d.sql;
    $t('.sqlinfo').title = d.sql;
    updateTableButtons(tab, 0);
  } catch (e) {
    $t('.info').innerHTML = `<span class="err">✗ ${esc(e.message)}</span>`;
    toast(e.message, 'er');
  }
}

async function submitTable(tab) {
  if (!tab.grid.hasChanges()) return;
  const c = connById(tab.connId);
  const changes = tab.grid.getChanges();
  if (c && c.mode === 'confirm') {
    const n = changes.updates.length + changes.inserts.length + changes.deletes.length;
    const msg = `Se van a aplicar ${n} cambio${n === 1 ? '' : 's'} en «${tab.table}»:\n• ${changes.updates.length} modificación(es)\n• ${changes.inserts.length} fila(s) nueva(s)\n• ${changes.deletes.length} eliminación(es)`;
    if (!(await confirmDialog(`Confirmar cambios en «${c.name}»`, msg, { okLabel: 'Aplicar', danger: true }))) return;
  }
  const btn = $('[data-a="submit"]', tab.el);
  btn.disabled = true;
  try {
    const r = await call('db:applyChanges', tab.connId, { schema: tab.schema, table: tab.table, ...changes, exact: !!tab.exactKey });
    toast(`Cambios guardados: ${r.affected} fila${r.affected === 1 ? '' : 's'} afectada${r.affected === 1 ? '' : 's'}`, 'ok');
    tab.grid.mod.clear(); tab.grid.newRows.clear(); tab.grid.delRows.clear();
    await loadTable(tab, true);
  } catch (e) {
    toast('No se guardó ningún cambio' + (isSqlConn(tab.connId) ? ' (transacción revertida)' : '') + ':\n' + e.message, 'er');
    btn.disabled = false;
  }
}

function tableCellMenu(e, tab, ctx) {
  const g = tab.grid;
  const engine = dialectOf(tab.connId);
  const col = ctx.column;
  const v = ctx.value;
  const fk = fkFor(tab, col);
  const filterExpr = (op) => {
    if (engine === 'mongo') {
      const val = v === null || v === undefined ? 'null' : typeof v === 'number' ? String(v) : col === '_id' && /^[0-9a-f]{24}$/i.test(v) ? `ObjectId(${JSON.stringify(v)})` : JSON.stringify(v);
      return op === '=' ? `${JSON.stringify(col)}: ${val}` : `${JSON.stringify(col)}: { $ne: ${val} }`;
    }
    const c = quoteIdent(engine, col);
    if (v === null || v === undefined) return `${c} IS ${op === '=' ? '' : 'NOT '}NULL`;
    return `${c} ${op} ${quoteLiteral(v)}`;
  };
  const addFilter = (expr) => {
    const cur = $('.where', tab.el).value.trim();
    let next;
    if (engine === 'mongo') next = cur && cur !== '{}' ? cur.replace(/\}\s*$/, `, ${expr} }`) : `{ ${expr} }`;
    else next = cur ? `${cur} AND ${expr}` : expr;
    $('.where', tab.el).value = next;
    tab.where = next;
    tab.page = 0;
    loadTable(tab);
  };
  const sqlish = isSqlConn(tab.connId);
  // Filas de otras tablas que apuntan a esta fila
  const refItems = [];
  const row = g.rows[ctx.rows[0]] || [];
  for (const ref of tab.refs || []) {
    const ci = g.columns.indexOf(String(ref.refColumn));
    if (ci < 0 || row[ci] === null || row[ci] === undefined) continue;
    const where = `${quoteIdent(engine, String(ref.column))} = ${quoteLiteral(row[ci])}`;
    refItems.push({ label: `← ${ref.table} que referencian esta fila (${ref.column})`, action: () => openTableTab(tab.connId, ref.schema || tab.schema, ref.table, 'table', { where }) });
  }
  showMenu(e.clientX, e.clientY, [
    fk ? { label: `→ Abrir fila relacionada en ${fk.refName}`, kb: 'Ctrl+clic', action: () => followFk(tab, fk, v) } : null,
    ...refItems,
    fk || refItems.length ? { sep: true } : null,
    { label: 'Copiar', kb: 'Ctrl+C', action: () => g.copy() },
    ...copyAsItems(g, { connId: tab.connId, table: qualified(tab.connId, tab.schema, tab.table) }),
    { sep: true },
    { label: g.editable ? 'Editar valor en ventana…' : 'Ver valor completo…', kb: 'Shift+Enter', action: () => openValueEditor(col, v, { editable: g.editable, onSave: (x) => g.setCurrent(x) }) },
    g.editable ? { label: 'Pegar', kb: 'Ctrl+V', action: () => call('clipboard:read').then((t) => g.paste(t)) } : null,
    { label: 'Buscar en los datos…', kb: 'Ctrl+F', action: () => g.openFind() },
    { label: 'Ver fila como formulario…', action: () => openFormView(g, { title: tab.table }) },
    engine !== 'redis' ? { sep: true } : null,
    engine !== 'redis' ? { label: `Filtrar: ${col} = este valor`, action: () => addFilter(filterExpr('=')) } : null,
    engine !== 'redis' ? { label: `Filtrar: ${col} ≠ este valor`, action: () => addFilter(filterExpr('<>')) } : null,
    tab.where ? { label: 'Quitar filtro', action: () => { $('.where', tab.el).value = ''; tab.where = ''; tab.page = 0; loadTable(tab); } } : null,
    { sep: true },
    { label: 'Editar celda', kb: 'Enter', disabled: !g.editable, action: () => g.startEdit() },
    { label: engine === 'mongo' ? 'Quitar campo (NULL)' : 'Establecer NULL', disabled: !g.editable, action: () => g.setCurrent(null) },
    sqlish ? { label: 'Establecer DEFAULT', disabled: !g.editable || !ctx.rows.every((r) => g.newRows.has(r)), action: () => g.setCurrent(undefined) } : null,
    { label: 'Duplicar fila', disabled: !g.editable, action: () => g.duplicateRows() },
    { label: 'Añadir fila', disabled: !g.editable, action: () => g.addRow() },
    { label: 'Eliminar / restaurar fila', kb: 'Supr', danger: true, disabled: !g.editable, action: () => g.toggleDelete() },
  ].filter(Boolean));
}

/* =====================================================================
 * Exportar
 * ===================================================================== */
function openExportDialog({ connId, columns, rows, name, table, query, querySchema, truncated, total }) {
  const body = h(`<div style="display:flex;flex-direction:column;gap:16px">
    <div class="field"><label>Formato</label>
      <div class="radio-group">
        <label><input type="radio" name="fmt" value="csv" checked>CSV</label>
        <label><input type="radio" name="fmt" value="tsv">TSV</label>
        <label><input type="radio" name="fmt" value="json">JSON</label>
        <label><input type="radio" name="fmt" value="sql">SQL INSERT</label>
        <label><input type="radio" name="fmt" value="markdown">Markdown</label>
      </div></div>
    <div class="field sqlname hidden"><label>Nombre de la tabla en las sentencias INSERT</label><input type="text" name="tname"></div>
    ${table ? `<div class="field"><label>Alcance</label><div class="radio-list">
      <label><input type="radio" name="scope" value="page" checked> Página actual (${rows.length.toLocaleString()} filas)</label>
      <label><input type="radio" name="scope" value="all"> Toda la tabla${table.where ? ' (con el filtro actual)' : ''} — ${table.total.toLocaleString()} filas</label>
    </div></div>` : query && isReadOnlySql(query, dialectOf(connId)) ? `<div class="field"><label>Alcance</label><div class="radio-list">
      <label><input type="radio" name="scope" value="page" checked> Filas cargadas (${rows.length.toLocaleString()})</label>
      <label><input type="radio" name="scope" value="query"> Resultado completo — vuelve a ejecutar la consulta sin límite${truncated ? ` (hay más de ${rows.length.toLocaleString()} filas)` : ''}</label>
    </div></div>` : `<div style="color:var(--fg2);font-size:12px">${rows.length.toLocaleString()} filas · ${columns.length} columnas</div>`}
  </div>`);
  $('[name="tname"]', body).value = table ? (table.schema && dialectOf(connId) !== 'sqlite' ? `${table.schema}.${table.table}` : table.table) : name;
  $$('[name="fmt"]', body).forEach((r) => r.addEventListener('change', () => $('.sqlname', body).classList.toggle('hidden', $('[name="fmt"]:checked', body).value !== 'sql')));
  const cancel = h('<button class="btn">Cancelar</button>');
  const ok = h('<button class="btn primary">Exportar…</button>');
  const m = openModal({ title: 'Exportar datos', cls: 'small', body, foot: [h('<span class="flex"></span>'), cancel, ok] });
  cancel.addEventListener('click', m.close);
  ok.addEventListener('click', async () => {
    const format = $('[name="fmt"]:checked', body).value;
    const scope = ($('[name="scope"]:checked', body) || {}).value || 'page';
    const opts = { format, tableName: $('[name="tname"]', body).value, engine: dialectOf(connId), defaultName: name };
    if (scope === 'all') opts.source = { connId, schema: table.schema, table: table.table, where: table.where, orderBy: table.orderBy };
    else if (scope === 'query') opts.query = { connId, sql: query, schema: querySchema || null };
    else { opts.columns = columns; opts.rows = rows; }
    ok.disabled = true;
    ok.textContent = 'Exportando…';
    try {
      const r = await call('export:save', opts);
      m.close();
      if (r) toast(`Exportadas ${r.rows.toLocaleString()} filas a\n${r.path}`, 'ok', { action: { label: 'Mostrar en carpeta', run: () => call('shell:showItem', r.path) } });
    } catch (e) {
      toast(e.message, 'er');
      ok.disabled = false;
      ok.textContent = 'Exportar…';
    }
  });
}

/* =====================================================================
 * Barra de estado y sesión
 * ===================================================================== */
let statusMsg = '';
function setStatus(msg) { statusMsg = msg; $('#st-right').textContent = msg; }

function updateStatus() {
  const c = connById(activeTab()?.connId || state.lastConnId);
  const html = c ? `${badge(c.engine, state.connected.has(c.id))}<span>${esc(c.name)}</span><span style="color:var(--fg3)">${esc(connLabel(c))}</span>` : '<span style="color:var(--fg3)">Sin conexión seleccionada</span>';
  $('#st-left').innerHTML = html;
  $('#tb-conn').innerHTML = c ? `${badge(c.engine, state.connected.has(c.id))}<span>${esc(c.name)}</span>` : '';
  $('#st-right').textContent = statusMsg;
}

let sessionTimer = null;
function saveSessionSoon() { clearTimeout(sessionTimer); sessionTimer = setTimeout(saveSession, 800); }
function saveSession() {
  const tabs = state.tabs.map((t) => {
    if (t.type === 'console') return { type: 'console', connId: t.connId, sql: t.editor ? t.editor.getValue() : (t.restoreSql || ''), title: t.savedId ? t.title : undefined, savedId: t.savedId || undefined, schema: t.schema || undefined };
    if (t.type === 'table') return { type: 'table', connId: t.connId, schema: t.schema, table: t.table, kind: t.kind, where: t.where || '' };
    if (t.type === 'er') return { type: 'er', connId: t.connId, schema: t.schema };
    return null;
  }).filter(Boolean);
  const active = state.tabs.findIndex((t) => t.id === state.active);
  call('state:patch', { tabs, activeTab: active }).catch(() => {});
}

/* =====================================================================
 * Acciones globales
 * ===================================================================== */
function newConsoleForSelection() {
  const el = selectedNodeEl();
  const n = el?._node;
  // Si está seleccionado un esquema (o algo dentro de él), la consola nueva ya trabaja en ese esquema
  openConsole(n?.connId || activeTab()?.connId || state.lastConnId, '', { schema: n && n.schema && capsOf(n.connId).setSchema ? n.schema : null });
}

$('#btn-new-conn').addEventListener('click', () => openConnDialog());
$('#welcome-new').addEventListener('click', () => openConnDialog());
$('#welcome-console').addEventListener('click', () => openConsole(state.lastConnId && connById(state.lastConnId) ? state.lastConnId : state.connections[0]?.id));
$('#btn-ai').addEventListener('click', () => runCommand('ai'));
$('#btn-new-console').addEventListener('click', newConsoleForSelection);

function currentSchemaContext() {
  const el = selectedNodeEl();
  let n = el && el._node;
  while (el && n && !n.schema && n.kind !== 'connection') n = null;
  const connId = (n && n.connId) || activeTab()?.connId || state.lastConnId;
  const schema = (n && n.schema) || activeTab()?.schema || state.completion[connId]?.defaultSchema || null;
  return { connId, schema };
}

let lastCmd = { cmd: '', t: 0 };
window.api.onMenu((cmd) => runCommand(cmd));

/* Atajos globales también desde la página (por si el menú nativo no recibe la tecla) */
const SHORTCUTS = [
  [(e) => e.key.toLowerCase() === 'l' && !e.shiftKey && !e.altKey, 'lock'],
  [(e) => e.key.toLowerCase() === 'i' && !e.shiftKey && !e.altKey, 'ai'],
  [(e) => e.key.toLowerCase() === 'p' && !e.shiftKey && !e.altKey, 'search'],
  [(e) => e.key.toLowerCase() === 'e' && !e.shiftKey && !e.altKey, 'history'],
  [(e) => e.key.toLowerCase() === 's' && e.shiftKey, 'saved'],
  [(e) => e.key.toLowerCase() === 't' && !e.shiftKey, 'new-console'],
  [(e) => e.key.toLowerCase() === 'n' && e.shiftKey, 'new-connection'],
  [(e) => e.key === ',', 'settings'],
  [(e) => e.key.toLowerCase() === 'w' && !e.shiftKey, 'close-tab'],
];
window.addEventListener('keydown', (e) => {
  if (!(e.ctrlKey || e.metaKey)) return;
  if (document.querySelector('.backdrop') && e.key.toLowerCase() !== 'p') return;
  for (const [test, cmd] of SHORTCUTS) {
    if (test(e)) { e.preventDefault(); runCommand(cmd); return; }
  }
  // Atajos de consola cuando el foco no está en el editor
  const tab = activeTab();
  if (tab && tab.type === 'console' && !e.target.closest('.monaco-editor')) {
    if (e.key === 'Enter') { e.preventDefault(); runCommand(e.shiftKey ? 'run-all' : 'run'); }
    else if (e.shiftKey && e.key.toLowerCase() === 'e') { e.preventDefault(); runCommand('explain'); }
  }
}, true);

function runCommand(cmd) {
  if (isLocked()) return;
  // Evita ejecutar dos veces si llegan a la vez el menú nativo y el atajo de la página
  const t = Date.now();
  if (lastCmd.cmd === cmd && t - lastCmd.t < 250) return;
  lastCmd = { cmd, t };
  const tab = activeTab();
  const ctx = currentSchemaContext();
  switch (cmd) {
    case 'new-connection': openConnDialog(); break;
    case 'new-console': newConsoleForSelection(); break;
    case 'close-tab': if (tab) closeTab(tab.id); break;
    case 'run': if (tab?.type === 'console') runConsole(tab, false); break;
    case 'run-all': if (tab?.type === 'console') runConsole(tab, true); break;
    case 'loop': if (tab?.type === 'console') openLoopDialog(tab); break;
    case 'format': if (tab?.type === 'console') formatConsole(tab); break;
    case 'explain': if (tab?.type === 'console') explainConsole(tab); break;
    case 'cancel': if (tab?.type === 'console') cancelConsole(tab); break;
    case 'save-query': if (tab?.type === 'console') saveConsoleQuery(tab); else if (tab?.type === 'table') submitTable(tab); break;
    case 'history': showSidePanel('history'); break;
    case 'saved': showSidePanel('saved'); break;
    case 'search': openSearchPalette(); break;
    case 'settings': openSettings(); break;
    case 'check-updates': checkUpdates(true); break;
    case 'er': if (ctx.connId) openErDiagram(ctx.connId, ctx.schema); break;
    case 'compare': if (ctx.connId) openCompareDialog(ctx.connId, ctx.schema); break;
    case 'import': if (ctx.connId) openImportDialog(ctx.connId, ctx.schema, tab?.type === 'table' ? tab.table : null); break;
    case 'data-compare': openDataCompareDialog({ connId: ctx.connId, schema: ctx.schema, table: tab?.type === 'table' ? tab.table : undefined }); break;
    case 'copy-table': case 'generate': {
      const t2 = tab?.type === 'table' ? tab : null;
      const n2 = selectedNodeEl()?._node;
      const target = t2 ? { connId: t2.connId, schema: t2.schema, table: t2.table } : n2 && n2.kind === 'table' ? { connId: n2.connId, schema: n2.schema, table: n2.table } : null;
      if (!target) { toast('Abre una tabla o selecciónala en el árbol.', ''); break; }
      if (cmd === 'copy-table') openCopyTableDialog(target); else openGenerateDialog(target);
      break;
    }
    case 'sessions': if (ctx.connId) openSessionsTab(ctx.connId); break;
    case 'sizes': if (ctx.connId) ensureConnected(ctx.connId).then(() => openSizesTab(ctx.connId, ctx.schema || state.completion[ctx.connId]?.defaultSchema)); break;
    case 'users': if (ctx.connId) openUsersTab(ctx.connId); break;
    case 'backup': if (ctx.connId) ensureConnected(ctx.connId).then(() => openBackupDialog(ctx.connId, ctx.schema || state.completion[ctx.connId]?.defaultSchema)); break;
    case 'restore': if (ctx.connId) ensureConnected(ctx.connId).then(() => openRestoreDialog(ctx.connId, ctx.schema || state.completion[ctx.connId]?.defaultSchema)); break;
    case 'ai': toggleAiPanel(tab); break;
    case 'project': if (state.settings.projectDir) showSidePanel('project', true); else openProjectFolder(); break;
    case 'audit': openAuditTab(); break;
    case 'conns-export': exportConnections(); break;
    case 'conns-import': importConnections(); break;
    case 'lock': if (state.hasPin) lockNow(); else toast('Configura primero un PIN en Ajustes → Seguridad.', ''); break;
    default: break;
  }
}

window.addEventListener('beforeunload', saveSession);

/* =====================================================================
 * Inicio
 * ===================================================================== */
window.addEventListener('DOMContentLoaded', async function init() {
  try { const st = await call('state:get'); Object.assign(state.settings, st.settings || {}); } catch { /* valores por defecto */ }
  applySettings();
  await initLock();
  await loadConnections();
  window.addEventListener('connections-changed', loadConnections);
  // El editor (lo más pesado) se precarga cuando la ventana ya está a la vista y libre;
  // si se abre una consola antes, se carga en ese momento.
  const idle = window.requestIdleCallback || ((fn) => setTimeout(fn, 1200));
  idle(() => whenMonaco(), { timeout: 2500 });
  try {
    const st = await call('state:get');
    const list = st.tabs || (st.consoles || []).map((c) => ({ type: 'console', ...c }));
    for (const t of list) {
      if (!connById(t.connId)) continue;
      if (t.type === 'console' && t.sql && t.sql.trim()) openConsole(t.connId, t.sql, { restore: true, title: t.title, savedId: t.savedId, schema: t.schema });
      else if (t.type === 'table') openTableTab(t.connId, t.schema, t.table, t.kind || 'table', { where: t.where || undefined, restore: true });
      else if (t.type === 'er') openErDiagram(t.connId, t.schema);
    }
    if (st.activeTab >= 0 && state.tabs[st.activeTab]) activateTab(state.tabs[st.activeTab].id);
  } catch { /* sin sesión previa */ }
  if (state.connections.length && !state.lastConnId) state.lastConnId = state.connections[0].id;
  updateStatus();
});
