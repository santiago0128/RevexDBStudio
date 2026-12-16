'use strict';
const { app, BrowserWindow, ipcMain, dialog, clipboard, Menu, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const store = require('./src/store');
const db = require('./src/db');
const exporter = require('./src/export');
const importer = require('./src/importer');
const admin = require('./src/admin');
const datatools = require('./src/datatools');
const ai = require('./src/ai');

let win;

// Icono de la ventana al ejecutar desde el código (npm start). En la app instalada lo pone el ejecutable.
const DEV_ICON = path.join(__dirname, 'build', process.platform === 'win32' ? 'icon.ico' : 'icon.png');
const hasDevIcon = !app.isPackaged && fs.existsSync(DEV_ICON);
// Sin esto, Windows agrupa la ventana bajo electron.exe y muestra su icono en la barra de tareas
if (process.platform === 'win32') app.setAppUserModelId('com.revex.dbstudio');

function createWindow() {
  const st = store.getState().window || {};
  win = new BrowserWindow({
    width: st.width || 1440,
    height: st.height || 900,
    x: st.x, y: st.y,
    minWidth: 900,
    minHeight: 560,
    ...(hasDevIcon && process.platform !== 'darwin' ? { icon: DEV_ICON } : {}),
    backgroundColor: '#1e1f22',
    title: 'RevexDBStudio',
    show: false, // se muestra cuando ya está pintada: sin destello en blanco
    // Mac: barra de título integrada en la barra de herramientas, con los botones de ventana
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 14, y: 15 } } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false, // el corrector ortográfico no sirve para SQL y consume memoria
      backgroundThrottling: true,
    },
  });
  win.once('ready-to-show', () => { if (st.maximized) win.maximize(); win.show(); });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
  win.on('close', () => {
    const s = store.getState();
    s.window = { ...win.getNormalBounds(), maximized: win.isMaximized() };
    store.setState(s);
  });
}

function buildMenu() {
  const isMac = process.platform === 'darwin';
  const send = (cmd) => () => win && win.webContents.send('menu', cmd);
  const template = [
    ...(isMac ? [{
      label: app.name,
      submenu: [
        { role: 'about', label: `Acerca de ${app.name}` },
        { type: 'separator' },
        { label: 'Ajustes…', accelerator: 'Cmd+,', click: send('settings') },
        { type: 'separator' },
        { role: 'services', label: 'Servicios' },
        { type: 'separator' },
        { role: 'hide', label: `Ocultar ${app.name}` },
        { role: 'hideOthers', label: 'Ocultar otros' },
        { role: 'unhide', label: 'Mostrar todo' },
        { type: 'separator' },
        { role: 'quit', label: `Salir de ${app.name}` },
      ],
    }] : []),
    {
      label: 'Archivo',
      submenu: [
        { label: 'Nueva conexión…', accelerator: 'CmdOrCtrl+Shift+N', click: send('new-connection') },
        { label: 'Nueva consola', accelerator: 'CmdOrCtrl+T', click: send('new-console') },
        { label: 'Cerrar pestaña', accelerator: 'CmdOrCtrl+W', click: send('close-tab') },
        { type: 'separator' },
        isMac ? { role: 'close', label: 'Cerrar ventana' } : { role: 'quit', label: 'Salir' },
      ],
    },
    { label: 'Editar', submenu: [
      { role: 'undo', label: 'Deshacer' }, { role: 'redo', label: 'Rehacer' }, { type: 'separator' },
      { role: 'cut', label: 'Cortar' }, { role: 'copy', label: 'Copiar' }, { role: 'paste', label: 'Pegar' },
      { role: 'selectAll', label: 'Seleccionar todo' },
    ] },
    { label: 'Consulta', submenu: [
      { label: 'Ejecutar sentencia', accelerator: 'CmdOrCtrl+Enter', click: send('run'), registerAccelerator: false },
      { label: 'Ejecutar script completo', accelerator: 'CmdOrCtrl+Shift+Enter', click: send('run-all'), registerAccelerator: false },
      { label: 'Ejecutar en bucle…', click: send('loop') },
      { type: 'separator' },
      { label: 'Formatear SQL', accelerator: 'CmdOrCtrl+Alt+L', click: send('format'), registerAccelerator: false },
      { label: 'Plan de ejecución (EXPLAIN)', accelerator: 'CmdOrCtrl+Shift+E', click: send('explain') },
      { label: 'Cancelar consulta', click: send('cancel') },
      { label: 'Guardar consulta…', accelerator: 'CmdOrCtrl+S', click: send('save-query'), registerAccelerator: false },
      { type: 'separator' },
      { label: 'Historial', accelerator: 'CmdOrCtrl+E', click: send('history') },
      { label: 'Consultas guardadas', accelerator: 'CmdOrCtrl+Shift+S', click: send('saved') },
    ] },
    { label: 'Herramientas', submenu: [
      { label: 'Buscar en todas las conexiones…', accelerator: 'CmdOrCtrl+P', click: send('search') },
      { label: 'Diagrama entidad-relación', click: send('er') },
      { label: 'Comparar esquemas…', click: send('compare') },
      { label: 'Importar CSV / Excel…', click: send('import') },
      { label: 'Comparar datos de dos tablas…', click: send('data-compare') },
      { label: 'Copiar tabla a otra conexión…', click: send('copy-table') },
      { label: 'Generar datos de prueba…', click: send('generate') },
      { type: 'separator' },
      { label: 'Monitor de sesiones', click: send('sessions') },
      { label: 'Tamaño de tablas e índices', click: send('sizes') },
      { label: 'Usuarios y permisos', click: send('users') },
      { label: 'Respaldar…', click: send('backup') },
      { label: 'Restaurar respaldo…', click: send('restore') },
      { type: 'separator' },
      { label: 'Asistente de IA', accelerator: 'CmdOrCtrl+I', click: send('ai') },
      { label: 'Abrir carpeta de proyecto…', click: send('project') },
      { label: 'Registro de auditoría', click: send('audit') },
      { label: 'Exportar conexiones…', click: send('conns-export') },
      { label: 'Importar conexiones…', click: send('conns-import') },
      { label: 'Bloquear ahora', accelerator: 'CmdOrCtrl+L', click: send('lock') },
      { type: 'separator' },
      ...(isMac ? [] : [{ label: 'Ajustes…', accelerator: 'CmdOrCtrl+,', click: send('settings') }]),
      { label: 'Buscar actualizaciones', click: send('check-updates') },
    ] },
    { label: 'Ver', submenu: [
      { role: 'reload', label: 'Recargar' }, { role: 'toggleDevTools', label: 'Herramientas de desarrollo' }, { type: 'separator' },
      { role: 'resetZoom', label: 'Zoom normal' }, { role: 'zoomIn', label: 'Acercar' }, { role: 'zoomOut', label: 'Alejar' },
      { type: 'separator' }, { role: 'togglefullscreen', label: 'Pantalla completa' },
    ] },
    ...(isMac ? [{ role: 'windowMenu', label: 'Ventana', submenu: [
      { role: 'minimize', label: 'Minimizar' }, { role: 'zoom', label: 'Zoom' },
      { type: 'separator' }, { role: 'front', label: 'Traer todo al frente' },
    ] }] : []),
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/** Registra un manejador IPC que devuelve {ok, data} o {ok:false, error}. */
function handle(channel, fn) {
  ipcMain.handle(channel, async (_e, ...args) => {
    try { return { ok: true, data: await fn(...args) }; } catch (e) { return { ok: false, error: db.errMsg(e) }; }
  });
}

/* ---------- Conexiones ---------- */
handle('connections:list', () => store.listConnections().map((c) => ({ ...c, connected: db.isConnected(c.id) })));
handle('connections:save', async (conn) => {
  if (conn.id && db.isConnected(conn.id)) await db.disconnect(conn.id);
  return store.saveConnection(conn);
});
handle('connections:delete', async (id) => { await db.disconnect(id); store.deleteConnection(id); return true; });

/* ---------- Base de datos ---------- */
const cfgOf = (id) => store.getConnection(id);
handle('db:test', (cfg) => db.test(cfg));
handle('db:connect', async (id) => {
  const d = await db.get(cfgOf(id));
  const version = await d.serverVersion().catch(() => '');
  return { version, caps: d.capabilities, dialect: d.dialect };
});
handle('db:disconnect', (id) => db.disconnect(id));
handle('db:cancel', (id) => db.cancel(id));
handle('db:tree', async (id, node) => (await db.get(cfgOf(id))).tree(node));
handle('db:completion', async (id) => (await db.get(cfgOf(id))).completion());
handle('db:tableData', (id, args) => db.tableData(cfgOf(id), args));
handle('db:applyChanges', async (id, changes) => {
  try {
    const r = await db.applyChanges(cfgOf(id), changes);
    audit(id, { action: 'edición en grilla', sql: (r.statements || []).join(';\n') || `${changes.table}: ${changes.updates.length} cambios, ${changes.inserts.length} nuevas, ${changes.deletes.length} borradas`, ok: true, rows: r.affected });
    return r;
  } catch (e) { audit(id, { action: 'edición en grilla', sql: changes.table, ok: false, error: e.message }); throw e; }
});
handle('db:ddl', async (id, args) => (await db.get(cfgOf(id))).ddl(args));
handle('db:tableMeta', async (id, schema, table) => {
  const d = await db.get(cfgOf(id));
  const columns = await d.listColumns(schema, table);
  const pk = await d.primaryKey(schema, table).catch(() => []);
  const indexes = await d.listIndexes(schema, table).catch(() => []);
  const fks = await d.listForeignKeys(schema, table).catch(() => []);
  return { columns, pk, indexes, fks };
});
handle('db:schemaModel', async (id, schema) => (await db.get(cfgOf(id))).schemaModel(schema));
handle('db:explain', (id, sql, opts) => db.explain(cfgOf(id), sql, opts));
handle('db:commit', (id) => db.txAction(id, 'commit'));
handle('db:rollback', (id) => db.txAction(id, 'rollback'));
handle('db:txState', (id) => db.txState(id));
handle('db:refs', async (id, schema, table) => (await db.get(cfgOf(id))).listReferencingKeys(schema, table));
handle('db:query', (id, text, opts = {}) => db.query(cfgOf(id), text, {
  maxRows: opts.maxRows,
  confirmed: !!opts.confirmed,
  autoCommit: opts.autoCommit !== false,
  schema: opts.schema || null,
  // En un bucle solo la primera repetición va al historial (la auditoría sí registra todas)
  onStatement: (s) => { if (!opts.quiet) store.addHistory({ connId: id, ...s }); audit(id, { action: 'consulta', sql: s.sql, ok: s.ok, ms: s.ms, rows: s.rows, error: s.error }); },
}));

/* ---------- Importación ---------- */
handle('import:open', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Importar datos', properties: ['openFile'],
    filters: [{ name: 'Datos', extensions: ['csv', 'tsv', 'txt', 'xlsx', 'xls', 'xlsm', 'ods'] }, { name: 'Todos', extensions: ['*'] }],
  });
  if (r.canceled) return null;
  return importer.open(r.filePaths[0]);
});
handle('import:sheet', (token, sheet) => importer.selectSheet(token, sheet));
handle('import:run', async (id, { token, schema, table, mapping, createSql }) => {
  const cfg = cfgOf(id);
  db.assertWritable(cfg);
  if (createSql) {
    const r = await db.query(cfg, createSql, { confirmed: true });
    const err = r.items.find((x) => x.error);
    if (err) throw new Error('No se pudo crear la tabla: ' + err.error);
  }
  const data = importer.mappedRows(token, mapping);
  const res = await db.insertRows(cfg, { schema, table, columns: data.columns, rows: data.rows });
  importer.release(token);
  audit(id, { action: 'importar archivo', sql: `${schema}.${table}`, ok: true, rows: res.inserted });
  return res;
});


/* ---------- Auditoría ---------- */
/** Se auditan las conexiones con «Registrar auditoría» activado o con un modo de protección. */
function audit(connId, entry) {
  try {
    const c = store.getConnection(connId);
    if (c.audit === false || (!c.audit && !c.mode)) return;
    store.addAudit({ connId, connName: c.name, engine: c.engine, ...entry, sql: String(entry.sql || '').slice(0, 20000) });
  } catch { /* conexión eliminada */ }
}
handle('audit:list', (filter) => store.listAudit(filter || {}));
handle('audit:export', async (filter) => {
  const list = store.listAudit({ ...(filter || {}), limit: 1e9 });
  const r = await dialog.showSaveDialog(win, { title: 'Exportar auditoría', defaultPath: 'auditoria-revexdbstudio.csv', filters: [{ name: 'CSV', extensions: ['csv'] }] });
  if (r.canceled) return null;
  const cols = ['fecha', 'usuario_sistema', 'equipo', 'conexion', 'motor', 'accion', 'ok', 'ms', 'filas', 'error', 'sql'];
  const rows = list.map((e) => [new Date(e.ts).toISOString(), e.osUser, e.host, e.connName, e.engine, e.action, e.ok ? 'sí' : 'no', e.ms, e.rows, e.error, e.sql]);
  fs.writeFileSync(r.filePath, exporter.format({ format: 'csv', columns: cols, rows }), 'utf8');
  return { path: r.filePath, rows: rows.length };
});

/* ---------- Progreso de tareas largas ---------- */
const progress = (task) => (p) => { if (win) win.webContents.send('progress', { task, ...p }); };

/* ---------- Administración ---------- */
handle('admin:sessions', async (id) => admin.sessions(await db.get(cfgOf(id))));
handle('admin:kill', async (id, sessionId, action) => {
  const r = await admin.killSession(await db.get(cfgOf(id)), sessionId, action);
  audit(id, { action: action === 'cancel' ? 'cancelar consulta de otra sesión' : 'terminar sesión', sql: `sesión ${sessionId}`, ok: true });
  return r;
});
handle('admin:sizes', async (id, schema) => admin.sizes(await db.get(cfgOf(id)), schema));
handle('admin:users', async (id) => admin.users(await db.get(cfgOf(id))));
handle('admin:grants', async (id, user, host) => admin.grants(await db.get(cfgOf(id)), user, host));

/* ---------- Herramientas de datos ---------- */
const side = async (x) => ({ d: await db.get(cfgOf(x.connId)), schema: x.schema, table: x.table });
handle('data:compare', async ({ src, dst, keyColumns }) => datatools.compareData(await side(src), await side(dst), { keyColumns }));
handle('data:apply', async (id, statements) => {
  const cfg = cfgOf(id);
  db.assertWritable(cfg);
  const d = await db.get(cfg);
  let done = 0;
  const useTx = d.capabilities.transactions && !d.inTx;
  if (useTx) await d.beginTx();
  try {
    for (const s of statements) { await d.run(s); done++; if (done % 200 === 0) progress('data-apply')({ done, total: statements.length }); }
    if (useTx) await d.commitTx();
  } catch (e) {
    if (useTx) await d.rollbackTx().catch(() => {});
    throw new Error(`No se aplicó ningún cambio (sentencia ${done + 1}): ${e.message}`);
  }
  audit(id, { action: 'sincronizar datos', sql: statements.slice(0, 50).join('\n') + (statements.length > 50 ? `\n… (${statements.length} sentencias)` : ''), ok: true, rows: done });
  return { executed: done };
});
handle('data:copyTable', async ({ src, dst, mode }) => {
  const dcfg = cfgOf(dst.connId);
  db.assertWritable(dcfg);
  const r = await datatools.copyTable(await side(src), await side(dst), { mode, onProgress: progress('copy') });
  audit(dst.connId, { action: 'copiar tabla', sql: `${src.schema}.${src.table} → ${dst.schema}.${r.table} (${mode})`, ok: true, rows: r.copied });
  return r;
});
handle('data:generate', async (id, schema, table, count) => {
  const cfg = cfgOf(id);
  db.assertWritable(cfg);
  const r = await datatools.generateTestData(await db.get(cfg), schema, table, Math.min(1000000, Number(count) || 100), { onProgress: progress('generate') });
  audit(id, { action: 'generar datos de prueba', sql: `${schema}.${table}`, ok: true, rows: r.inserted });
  return r;
});

/* ---------- Respaldos ---------- */
handle('backup:tools', (id) => datatools.backupTools(cfgOf(id)));
handle('backup:run', async (id, schema, opts = {}) => {
  const cfg = cfgOf(id);
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  const ext = cfg.engine === 'sqlite' ? 'db' : cfg.engine === 'mongo' ? 'json' : 'sql';
  const r = await dialog.showSaveDialog(win, { title: 'Guardar respaldo', defaultPath: `respaldo-${(schema || cfg.name).replace(/[^\w.-]+/g, '_')}-${stamp}.${ext}`, filters: [{ name: ext.toUpperCase(), extensions: [ext] }] });
  if (r.canceled) return null;
  const native = opts.native ? (await datatools.backupTools(cfg)).native : null;
  const res = await datatools.backup(await db.get(cfg), schema, r.filePath, { useNative: native, onProgress: progress('backup') });
  audit(id, { action: 'respaldo', sql: `${schema} → ${r.filePath}`, ok: true, rows: res.rows });
  return res;
});
handle('backup:restore', async (id, schema, opts = {}) => {
  const cfg = cfgOf(id);
  db.assertWritable(cfg);
  const r = await dialog.showOpenDialog(win, { title: 'Restaurar respaldo', properties: ['openFile'], filters: [{ name: 'Respaldos', extensions: ['sql', 'json', 'txt'] }, { name: 'Todos', extensions: ['*'] }] });
  if (r.canceled) return null;
  try {
    const res = await datatools.restore(await db.get(cfg), r.filePaths[0], { schema, continueOnError: !!opts.continueOnError, onProgress: progress('restore') });
    audit(id, { action: 'restaurar respaldo', sql: r.filePaths[0], ok: !res.errors.length, rows: res.executed, error: res.errors.length ? `${res.errors.length} errores` : undefined });
    return { ...res, file: r.filePaths[0] };
  } catch (e) {
    audit(id, { action: 'restaurar respaldo', sql: r.filePaths[0], ok: false, error: e.message });
    throw e;
  }
});

/* ---------- Proyectos (carpetas con scripts .sql) ---------- */
function inside(root, rel) {
  const full = path.resolve(root, rel || '.');
  if (full !== path.resolve(root) && !full.startsWith(path.resolve(root) + path.sep)) throw new Error('Ruta fuera del proyecto.');
  return full;
}
handle('project:open', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Abrir carpeta de proyecto', properties: ['openDirectory', 'createDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});
handle('project:list', (root) => {
  const out = [];
  const walk = (dir, depth) => {
    if (depth > 6 || out.length > 3000) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries.sort((a, b) => (b.isDirectory() - a.isDirectory()) || a.name.localeCompare(b.name))) {
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      const full = path.join(dir, e.name);
      const rel = path.relative(root, full);
      if (e.isDirectory()) { out.push({ rel, dir: true, depth }); walk(full, depth + 1); }
      else if (/\.(sql|txt|js|redis|mongo)$/i.test(e.name)) out.push({ rel, dir: false, depth, size: fs.statSync(full).size });
    }
  };
  walk(root, 0);
  return out;
});
handle('project:read', (root, rel) => fs.readFileSync(inside(root, rel), 'utf8'));
handle('project:write', (root, rel, content) => { fs.writeFileSync(inside(root, rel), content, 'utf8'); return true; });
handle('project:create', (root, relDir, name, isDir) => {
  const clean = String(name).replace(/[\\/:*?"<>|]+/g, '_').trim();
  if (!clean) throw new Error('Nombre no válido');
  const target = inside(root, path.join(relDir || '', isDir ? clean : (/\.\w+$/.test(clean) ? clean : clean + '.sql')));
  if (fs.existsSync(target)) throw new Error('Ya existe un archivo o carpeta con ese nombre.');
  if (isDir) fs.mkdirSync(target, { recursive: true }); else fs.writeFileSync(target, '', 'utf8');
  return path.relative(root, target);
});
handle('project:reveal', (root, rel) => { shell.showItemInFolder(inside(root, rel)); return true; });

/* ---------- Exportar / importar conexiones ---------- */
handle('conns:export', async () => {
  const list = store.exportConnections();
  const r = await dialog.showSaveDialog(win, { title: 'Exportar conexiones', defaultPath: 'conexiones-revexdbstudio.json', filters: [{ name: 'JSON', extensions: ['json'] }] });
  if (r.canceled) return null;
  fs.writeFileSync(r.filePath, JSON.stringify({ format: 'revexdbstudio-connections', version: 1, connections: list }, null, 2));
  return { path: r.filePath, count: list.length };
});
handle('conns:import', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Importar conexiones', properties: ['openFile'], filters: [{ name: 'JSON', extensions: ['json'] }] });
  if (r.canceled) return null;
  const data = JSON.parse(fs.readFileSync(r.filePaths[0], 'utf8'));
  const list = Array.isArray(data) ? data : data.connections;
  if (!Array.isArray(list)) throw new Error('El archivo no contiene conexiones.');
  return { count: store.importConnections(list) };
});

/* ---------- Bloqueo con PIN ---------- */
handle('lock:has', () => store.hasPin());
handle('lock:set', (pin) => store.setPin(pin));
handle('lock:check', (pin) => store.checkPin(pin));

/* ---------- Asistente de IA ---------- */
handle('ai:setKey', (key) => { store.setSecret('aiKey', key || ''); return true; });
handle('ai:hasKey', () => !!store.getSecret('aiKey'));
handle('ai:checkCli', (provider, cliPath) => require('./src/aicli').check(provider, cliPath || ''));
handle('ai:ask', (args) => {
  const s = (store.getState().settings || {}).ai || {};
  return ai.ask({ ...s, apiKey: store.getSecret('aiKey') }, args);
});

/* ---------- Historial, consultas guardadas y estado ---------- */
handle('history:list', (connId) => store.listHistory(connId));
handle('history:clear', (connId) => store.clearHistory(connId));
handle('saved:list', () => store.listSaved());
handle('saved:save', (q) => store.saveQuery(q));
handle('saved:delete', (id) => { store.deleteSaved(id); return true; });
handle('state:get', () => store.getState());
handle('state:patch', (patch) => {
  store.setState({ ...store.getState(), ...patch });
  if (patch.settings) configureUpdater();
  return true;
});

/* ---------- Utilidades ---------- */
handle('clipboard:write', (text) => { clipboard.writeText(String(text)); return true; });
handle('clipboard:read', () => clipboard.readText());

handle('dialog:sqliteFile', async (mode) => {
  const filters = [{ name: 'SQLite', extensions: ['db', 'sqlite', 'sqlite3', 'db3'] }, { name: 'Todos', extensions: ['*'] }];
  if (mode === 'new') {
    const r = await dialog.showSaveDialog(win, { title: 'Nueva base de datos SQLite', defaultPath: 'nueva.db', filters });
    return r.canceled ? null : r.filePath;
  }
  const r = await dialog.showOpenDialog(win, { title: 'Abrir base de datos SQLite', properties: ['openFile'], filters });
  return r.canceled ? null : r.filePaths[0];
});

handle('dialog:openFile', async (title) => {
  const r = await dialog.showOpenDialog(win, { title: title || 'Seleccionar archivo', properties: ['openFile', 'showHiddenFiles'] });
  return r.canceled ? null : r.filePaths[0];
});

handle('export:save', async (opts) => {
  let { columns, rows } = opts;
  if (opts.query) {
    const r = await db.queryAll(cfgOf(opts.query.connId), opts.query.sql, opts.query.schema || null);
    columns = r.columns; rows = r.rows;
  } else if (opts.source) {
    const s = opts.source;
    const res = await db.tableData(cfgOf(s.connId), {
      schema: s.schema, table: s.table, where: s.where, orderBy: s.orderBy, limit: 0, offset: 0, withCount: false,
    });
    columns = res.columns; rows = res.rows;
  }
  const ext = exporter.EXT[opts.format];
  const r = await dialog.showSaveDialog(win, {
    title: 'Exportar datos',
    defaultPath: `${(opts.defaultName || 'resultado').replace(/[^\w.-]+/g, '_')}.${ext}`,
    filters: [{ name: opts.format.toUpperCase(), extensions: [ext] }],
  });
  if (r.canceled) return null;
  fs.writeFileSync(r.filePath, exporter.format({ ...opts, columns, rows }), 'utf8');
  return { path: r.filePath, rows: rows.length };
});

/** Guarda texto o una imagen (data URL) elegida por el usuario: diagramas, gráficas, scripts. */
handle('file:save', async ({ defaultName, content, dataUrl, filters }) => {
  const r = await dialog.showSaveDialog(win, { title: 'Guardar', defaultPath: defaultName, filters });
  if (r.canceled) return null;
  if (dataUrl) fs.writeFileSync(r.filePath, Buffer.from(dataUrl.split(',')[1], 'base64'));
  else fs.writeFileSync(r.filePath, content, 'utf8');
  return r.filePath;
});

handle('shell:showItem', (p) => { shell.showItemInFolder(p); return true; });
handle('app:info', () => ({
  version: app.getVersion(), packaged: app.isPackaged, platform: process.platform,
  portable: !!process.env.PORTABLE_EXECUTABLE_FILE,
}));

/* ---------- Actualizaciones automáticas ---------- */
let updater = null;
const MANUAL_UPDATES = process.platform === 'darwin';
// Por defecto las versiones se publican en GitHub Releases; en Ajustes se puede poner otra URL
const DEFAULT_UPDATE_URL = 'https://github.com/santiago0128/RevexDBStudio/releases/latest/download/';
const updateUrl = () => ((store.getState().settings || {}).updateUrl || '').trim() || DEFAULT_UPDATE_URL;
function sendUpdate(status, extra = {}) { if (win) win.webContents.send('update', { status, ...extra }); }

function configureUpdater() {
  const url = updateUrl();
  if (!app.isPackaged || !url || process.env.PORTABLE_EXECUTABLE_FILE) return null;
  if (!updater) {
    updater = require('electron-updater').autoUpdater;
    // En macOS sin firma de Apple (Developer ID) el sistema no deja que la app se reemplace sola:
    // allí solo se avisa y se abre la página de descarga.
    updater.autoDownload = !MANUAL_UPDATES;
    updater.autoInstallOnAppQuit = !MANUAL_UPDATES;
    updater.on('checking-for-update', () => sendUpdate('checking'));
    updater.on('update-available', (i) => sendUpdate('available', { version: i.version, manual: MANUAL_UPDATES }));
    updater.on('update-not-available', () => sendUpdate('none'));
    updater.on('download-progress', (p) => sendUpdate('progress', { percent: Math.round(p.percent) }));
    updater.on('update-downloaded', (i) => sendUpdate('downloaded', { version: i.version }));
    updater.on('error', (e) => sendUpdate('error', { message: e.message }));
  }
  updater.setFeedURL({ provider: 'generic', url: url.endsWith('/') ? url : url + '/' });
  return updater;
}

handle('update:check', async () => {
  const info = { packaged: app.isPackaged, portable: !!process.env.PORTABLE_EXECUTABLE_FILE };
  if (!app.isPackaged) throw new Error('Las actualizaciones solo funcionan en la versión instalada (no en modo desarrollo).');
  if (info.portable) throw new Error('La versión portable no se actualiza sola: descarga la nueva versión manualmente o usa el instalador.');
  const u = configureUpdater();
  if (!u) throw new Error('Configura primero la URL de actualizaciones en Ajustes.');
  const r = await u.checkForUpdates();
  return { current: app.getVersion(), latest: r && r.updateInfo ? r.updateInfo.version : null, manual: MANUAL_UPDATES };
});
handle('update:download', () => {
  let url = updateUrl();
  if (!/^https?:\/\//i.test(url)) throw new Error('Configura la URL de actualizaciones en Ajustes.');
  // En GitHub se abre la página de la versión, no la carpeta de descarga directa
  const gh = /^(https:\/\/github\.com\/[^/]+\/[^/]+)\/releases\/(?:latest\/)?download\/?/i.exec(url);
  if (gh) url = `${gh[1]}/releases/latest`;
  shell.openExternal(url);
  return true;
});
handle('update:install', () => { if (updater) updater.quitAndInstall(); return true; });

/* ---------- Ciclo de vida ---------- */
app.whenReady().then(() => {
  if (hasDevIcon && process.platform === 'darwin' && app.dock) app.dock.setIcon(path.join(__dirname, 'build', 'icon.png'));
  buildMenu();
  createWindow();
  // Buscar actualizaciones unos segundos después de abrir (si hay URL configurada)
  setTimeout(() => { const u = configureUpdater(); if (u) u.checkForUpdates().catch(() => {}); }, 8000);
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });

/*
 * Cierre: se guardan los datos y se cierran las conexiones con un tiempo máximo, y luego se sale
 * con app.exit(). Volver a llamar a app.quit() desde aquí dejaba el proceso vivo en macOS
 * (la ventana se cerraba pero la app seguía abierta en el Dock).
 */
let cleanedUp = false;
app.on('will-quit', (e) => {
  if (cleanedUp) return;
  e.preventDefault();
  cleanedUp = true;
  try { store.flush(); } catch { /* nada que guardar */ }
  const limit = new Promise((resolve) => setTimeout(resolve, 1500));
  Promise.race([db.disconnectAll().catch(() => {}), limit]).finally(() => app.exit(0));
});
