/* global window, document, monaco, state, call, $, $$, h, esc, uid, toast, openModal, connById, dialectOf, capsOf, isSqlConn,
   quoteIdent, quoteLiteral, copyText, confirmDialog, ensureConnected, addTab, activateTab, openConsole, openTableTab, showMenu,
   DataGrid, ENGINES, badge, renderTabbar, findTable, parseAliases, whenMonaco, monacoTheme, refreshAfterDdl, insertIntoConsole,
   statementAtCursor, loadCompletion, MODE_LABEL, renderSidePanel, showSidePanel, markDirty, saveSession, ddlgen */
'use strict';

/* =====================================================================
 * Utilidades comunes
 * ===================================================================== */
const p3Bytes = (n) => {
  if (n === null || n === undefined || isNaN(n)) return '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0; let v = Number(n);
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${u[i]}`;
};
const p3Num = (n) => (n === null || n === undefined || n === '' ? '—' : Number(n).toLocaleString());
const p3Ms = (ms) => {
  if (ms === null || ms === undefined || ms === '') return '';
  const s = Number(ms) / 1000;
  if (s < 1) return `${Math.round(ms)} ms`;
  if (s < 60) return `${s.toFixed(1)} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`;
  return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
};

/** Progreso de tareas largas (copiar, respaldar, restaurar…). */
const progressHandlers = {};
window.api.onProgress((p) => { const fn = progressHandlers[p.task]; if (fn) fn(p); });

/** Selector encadenado conexión → esquema → tabla. */
function pickerHtml(prefix, label) {
  return `<div class="cmp-col"><div class="stitle">${esc(label)}</div>
    <div class="field"><label>Conexión</label><select class="${prefix}-conn">${state.connections.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('')}</select></div>
    <div class="field"><label>Esquema / base</label><select class="${prefix}-schema"></select></div>
    <div class="field"><label>Tabla</label><select class="${prefix}-table"></select></div></div>`;
}

async function bindPicker(body, prefix, { connId, schema, table, allowNewTable = false } = {}) {
  const cs = $(`.${prefix}-conn`, body);
  const ss = $(`.${prefix}-schema`, body);
  const ts = $(`.${prefix}-table`, body);
  const loadTables = async (pref) => {
    ts.innerHTML = '<option>cargando…</option>';
    try {
      const nodes = await call('db:tree', cs.value, { kind: 'folder-tables', schema: ss.value });
      const names = nodes.filter((n) => n.kind === 'table').map((n) => n.table);
      ts.innerHTML = (allowNewTable ? '<option value="__new__">(tabla nueva con el mismo nombre)</option>' : '') + names.map((n) => `<option${n === pref ? ' selected' : ''}>${esc(n)}</option>`).join('');
    } catch (e) { ts.innerHTML = ''; toast(e.message, 'er'); }
  };
  const loadSchemas = async (prefSchema, prefTable) => {
    ss.innerHTML = '<option>cargando…</option>';
    try {
      await ensureConnected(cs.value);
      const nodes = await call('db:tree', cs.value, null);
      const list = nodes.filter((n) => n.kind === 'schema');
      const def = list.find((n) => n.isDefault);
      ss.innerHTML = list.map((n) => `<option${n.schema === (prefSchema || (def && def.schema)) ? ' selected' : ''}>${esc(n.schema)}</option>`).join('');
      await loadTables(prefTable);
    } catch (e) { ss.innerHTML = ''; ts.innerHTML = ''; toast(e.message, 'er'); }
  };
  if (connId) cs.value = connId;
  cs.addEventListener('change', () => loadSchemas());
  ss.addEventListener('change', () => loadTables());
  await loadSchemas(schema, table);
  return () => ({ connId: cs.value, schema: ss.value, table: ts.value });
}

/* =====================================================================
 * 1. Plantillas de código (live templates)
 * ===================================================================== */
const SQL_SNIPPETS = [
  { prefix: 'sel', desc: 'SELECT … FROM … WHERE', body: 'SELECT ${1:*}\nFROM ${2:tabla}\nWHERE ${3:condicion};' },
  { prefix: 'selc', desc: 'Contar filas', body: 'SELECT COUNT(*)\nFROM ${1:tabla};' },
  { prefix: 'ins', desc: 'INSERT INTO … VALUES', body: 'INSERT INTO ${1:tabla} (${2:columnas})\nVALUES (${3:valores});' },
  { prefix: 'upd', desc: 'UPDATE … SET … WHERE', body: 'UPDATE ${1:tabla}\nSET ${2:columna} = ${3:valor}\nWHERE ${4:condicion};' },
  { prefix: 'del', desc: 'DELETE … WHERE', body: 'DELETE FROM ${1:tabla}\nWHERE ${2:condicion};' },
  { prefix: 'join', desc: 'INNER JOIN', body: 'JOIN ${1:tabla} ${2:t} ON ${2:t}.${3:id} = ${4:otra}.${5:columna}' },
  { prefix: 'lj', desc: 'LEFT JOIN', body: 'LEFT JOIN ${1:tabla} ${2:t} ON ${2:t}.${3:id} = ${4:otra}.${5:columna}' },
  { prefix: 'gb', desc: 'GROUP BY con conteo', body: 'SELECT ${1:columna}, COUNT(*) AS total\nFROM ${2:tabla}\nGROUP BY ${1:columna}\nORDER BY total DESC;' },
  { prefix: 'dup', desc: 'Buscar duplicados', body: 'SELECT ${1:columna}, COUNT(*)\nFROM ${2:tabla}\nGROUP BY ${1:columna}\nHAVING COUNT(*) > 1;' },
  { prefix: 'cte', desc: 'WITH … AS (CTE)', body: 'WITH ${1:datos} AS (\n  ${2:SELECT 1}\n)\nSELECT *\nFROM ${1:datos};' },
  { prefix: 'case', desc: 'CASE WHEN', body: 'CASE WHEN ${1:condicion} THEN ${2:valor} ELSE ${3:otro} END' },
  { prefix: 'ct', desc: 'CREATE TABLE', body: 'CREATE TABLE ${1:nombre} (\n  id ${2:INTEGER} PRIMARY KEY,\n  ${3:columna} ${4:VARCHAR(100)} NOT NULL\n);' },
  { prefix: 'ci', desc: 'CREATE INDEX', body: 'CREATE INDEX ${1:ix_tabla_columna} ON ${2:tabla} (${3:columna});' },
  { prefix: 'tx', desc: 'Transacción', body: 'BEGIN;\n\n$0\n\nCOMMIT;' },
];
const MONGO_SNIPPETS = [
  { prefix: 'find', desc: 'find con filtro', body: 'db.${1:coleccion}.find({ ${2:campo}: ${3:valor} }).limit(${4:20})' },
  { prefix: 'agg', desc: 'aggregate agrupando', body: 'db.${1:coleccion}.aggregate([\n  { \\$match: { ${2} } },\n  { \\$group: { _id: "\\$${3:campo}", total: { \\$sum: 1 } } },\n  { \\$sort: { total: -1 } }\n])' },
  { prefix: 'upd', desc: 'updateMany', body: 'db.${1:coleccion}.updateMany({ ${2:filtro} }, { \\$set: { ${3:campo}: ${4:valor} } })' },
];

function registerSnippets() {
  const provider = (lang) => ({
    provideCompletionItems(model, position) {
      const word = model.getWordUntilPosition(position);
      const range = { startLineNumber: position.lineNumber, endLineNumber: position.lineNumber, startColumn: word.startColumn, endColumn: word.endColumn };
      const custom = (state.settings.snippets || []).filter((x) => x.prefix && x.body && (x.lang || 'sql') === lang);
      const list = [...custom, ...(lang === 'sql' ? SQL_SNIPPETS : MONGO_SNIPPETS)];
      return {
        suggestions: list.map((s) => ({
          label: s.prefix, kind: monaco.languages.CompletionItemKind.Snippet, detail: s.desc || 'plantilla',
          documentation: s.body.replace(/\$\{\d+:?([^}]*)\}/g, '$1').replace(/\$\d/g, ''),
          insertText: s.body, insertTextRules: monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet,
          range, sortText: '00' + s.prefix,
        })),
      };
    },
  });
  monaco.languages.registerCompletionItemProvider('sql', provider('sql'));
  monaco.languages.registerCompletionItemProvider('javascript', provider('javascript'));
}
// Las plantillas se registran cuando el editor esté cargado (sin forzar su carga)
if (window.monaco) registerSnippets(); else window.addEventListener('monaco-ready', registerSnippets, { once: true });

function editSnippets() {
  const list = (state.settings.snippets || []).map((x) => ({ ...x }));
  const body = h(`<div class="snip">
    <div class="hint">Escribe el prefijo en la consola y pulsa <kbd>Tab</kbd>. En el cuerpo puedes usar <code>\${1:texto}</code> para los saltos con Tab y <code>$0</code> para la posición final del cursor. Incluidas: ${SQL_SNIPPETS.map((s) => `<code>${s.prefix}</code>`).join(' ')}</div>
    <div class="snip-list"></div>
    <button class="btn ghost" data-a="add"><span class="i i-plus"></span>Nueva plantilla</button></div>`);
  const render = () => {
    const box = $('.snip-list', body);
    box.innerHTML = list.length ? '' : '<div class="muted" style="padding:8px">Aún no tienes plantillas propias.</div>';
    list.forEach((s, i) => {
      const el = h(`<div class="snip-item"><div class="row"><input type="text" data-k="prefix" placeholder="prefijo" spellcheck="false"><input type="text" data-k="desc" placeholder="descripción"><select data-k="lang"><option value="sql">SQL</option><option value="javascript">MongoDB</option></select><button class="mini danger">✕</button></div>
        <textarea data-k="body" spellcheck="false" placeholder="SELECT …"></textarea></div>`);
      for (const inp of $$('[data-k]', el)) { inp.value = s[inp.dataset.k] || (inp.dataset.k === 'lang' ? 'sql' : ''); inp.addEventListener('input', () => { s[inp.dataset.k] = inp.value; }); }
      $('button', el).addEventListener('click', () => { list.splice(i, 1); render(); });
      box.appendChild(el);
    });
  };
  $('[data-a="add"]', body).addEventListener('click', () => { list.push({ prefix: '', desc: '', body: '', lang: 'sql' }); render(); });
  render();
  const save = h('<button class="btn primary">Guardar</button>');
  const cancel = h('<button class="btn">Cancelar</button>');
  const m = openModal({ title: 'Plantillas de código', body, foot: [h('<span class="flex"></span>'), cancel, save], cls: 'wide' });
  cancel.addEventListener('click', m.close);
  save.addEventListener('click', async () => {
    state.settings.snippets = list.filter((x) => x.prefix && x.body);
    await call('state:patch', { settings: state.settings });
    m.close();
    toast('Plantillas guardadas', 'ok', { timeout: 1500 });
  });
}

/* =====================================================================
 * 2. Errores marcados en el editor
 * ===================================================================== */
function clearErrorMarkers(tab) {
  if (tab.editor && window.monaco) monaco.editor.setModelMarkers(tab.editor.getModel(), 'revex', []);
}

function markError(tab, item) {
  if (!tab.editor || !tab.lastRun) return;
  const model = tab.editor.getModel();
  const full = model.getValue();
  let start = full.indexOf(item.sql, tab.lastRun.offset);
  if (start < 0) start = full.indexOf(item.sql);
  if (start < 0) start = tab.lastRun.offset;
  let a; let b;
  if (item.position && Number(item.position) > 0) {
    // PostgreSQL indica la posición exacta del error dentro de la sentencia
    const p = start + Number(item.position) - 1;
    const w = model.getWordAtPosition(model.getPositionAt(p + 1));
    a = model.getPositionAt(p);
    b = w ? { lineNumber: a.lineNumber, column: w.endColumn } : model.getPositionAt(p + 1);
  } else {
    const m = /at line (\d+)/i.exec(item.error) || /line (\d+)/i.exec(item.error);
    const base = model.getPositionAt(start);
    if (m) {
      const line = base.lineNumber + Number(m[1]) - 1;
      a = { lineNumber: line, column: 1 };
      b = { lineNumber: line, column: model.getLineMaxColumn(Math.min(line, model.getLineCount())) };
    } else {
      a = base;
      b = model.getPositionAt(start + item.sql.length);
    }
  }
  monaco.editor.setModelMarkers(model, 'revex', [{
    severity: monaco.MarkerSeverity.Error, message: item.error,
    startLineNumber: a.lineNumber, startColumn: a.column, endLineNumber: b.lineNumber, endColumn: Math.max(b.column, a.column + 1),
  }]);
  tab.editor.revealLineInCenterIfOutsideViewport(a.lineNumber);
}

/* =====================================================================
 * 3. Ir a la definición (Ctrl+clic / F4 / Ctrl+B sobre un nombre de tabla)
 * ===================================================================== */
function tableUnderCursor(tab, position) {
  const model = tab.editor.getModel();
  const w = model.getWordAtPosition(position);
  if (!w) return null;
  const line = model.getLineContent(position.lineNumber);
  let name = w.word;
  const before = line.slice(0, w.startColumn - 1);
  const m = /([\w$"`[\]]+)\.\s*$/.exec(before);
  const after = line.slice(w.endColumn - 1);
  const m2 = /^\.\s*([\w$"`[\]]+)/.exec(after);
  const comp = state.completion[tab.connId];
  if (!comp) return null;
  const aliases = parseAliases(model.getValue());
  if (m2) name = `${name}.${m2[1]}`; // esquema.tabla con el cursor en el esquema
  else if (m) {
    const q = m[1].replace(/["`[\]]/g, '');
    if (aliases[q.toLowerCase()]) return findTable(comp, aliases[q.toLowerCase()], tab.schema); // alias.columna → tabla del alias
    name = `${q}.${name}`;
  }
  const clean = name.replace(/["`[\]]/g, '');
  return findTable(comp, aliases[clean.toLowerCase()] || clean, tab.schema);
}

function setupGoToDefinition(tab) {
  const go = (pos) => {
    const t = tableUnderCursor(tab, pos);
    if (!t) { toast('No hay ninguna tabla con ese nombre en el esquema cargado.', '', { timeout: 2000 }); return; }
    openTableTab(tab.connId, t.schema, t.name, 'table');
  };
  tab.editor.onMouseDown((e) => {
    if ((e.event.ctrlKey || e.event.metaKey) && e.target && e.target.position && isSqlConn(tab.connId)) {
      const t = tableUnderCursor(tab, e.target.position);
      if (t) { e.event.preventDefault(); openTableTab(tab.connId, t.schema, t.name, 'table'); }
    }
  });
  tab.editor.addAction({
    id: 'revex.goto', label: 'Ir a la tabla bajo el cursor', keybindings: [monaco.KeyCode.F4, monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyB],
    contextMenuGroupId: 'navigation', run: (ed) => go(ed.getPosition()),
  });
  tab.editor.addAction({ id: 'revex.ai', label: 'Asistente de IA…', keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyI], contextMenuGroupId: 'navigation', run: () => openAiPanel(tab) });
  tab.editor.onDidChangeModelContent(() => clearErrorMarkers(tab));
}

/* =====================================================================
 * 8. Vista de formulario (una fila en vertical)
 * ===================================================================== */
function openFormView(grid, { title, types = {} } = {}) {
  if (grid.sel.vi < 0 || !grid.view.length) { toast('Selecciona una fila.', ''); return; }
  const editable = grid.editable;
  const body = h('<div class="formview"><div class="fv-head"><button class="btn ghost" data-a="prev">‹ Anterior</button><span class="fv-pos"></span><button class="btn ghost" data-a="next">Siguiente ›</button><span class="flex"></span><input class="fv-filter" placeholder="Filtrar campos…" spellcheck="false"></div><div class="fv-fields"></div></div>');
  let vi = grid.sel.vi;
  let pending = {};
  const render = () => {
    pending = {};
    const r = grid.view[vi];
    const row = grid.rows[r];
    $('.fv-pos', body).textContent = `Fila ${vi + 1} de ${grid.view.length}${grid.newRows.has(r) ? ' (nueva)' : ''}${grid.delRows.has(r) ? ' (marcada para eliminar)' : ''}`;
    const box = $('.fv-fields', body);
    box.innerHTML = '';
    grid.columns.forEach((c, i) => {
      const v = row[i];
      const isNull = v === null || v === undefined;
      const s = isNull ? '' : String(v);
      const long = s.length > 80 || /\n/.test(s);
      const el = h(`<div class="fv-row" data-name="${esc(c.toLowerCase())}"><label>${grid.pk.includes(c) ? '<span class="i i-key" style="width:11px;height:11px;color:#e0b84c;vertical-align:-1px"></span> ' : ''}${esc(c)}<span class="ty">${esc(grid.types[c] || types[c] || '')}</span></label>
        <div class="fv-val">${long ? '<textarea spellcheck="false"></textarea>' : '<input type="text" spellcheck="false">'}${editable ? '<label class="chk"><input type="checkbox" class="fv-null"> NULL</label>' : ''}</div></div>`);
      const inp = $('textarea, input[type=text]', el);
      inp.value = s;
      inp.placeholder = isNull ? 'NULL' : '';
      inp.readOnly = !editable || grid.delRows.has(r);
      if (long) inp.rows = Math.min(10, s.split('\n').length + 1);
      const nul = $('.fv-null', el);
      if (nul) {
        nul.checked = isNull && v !== undefined;
        nul.addEventListener('change', () => { pending[i] = nul.checked ? null : inp.value; inp.disabled = nul.checked; });
        inp.disabled = nul.checked;
      }
      inp.addEventListener('input', () => { pending[i] = inp.value; if (nul) nul.checked = false; el.classList.add('changed'); });
      box.appendChild(el);
    });
    filter();
  };
  const filter = () => {
    const q = $('.fv-filter', body).value.trim().toLowerCase();
    $$('.fv-row', body).forEach((el) => el.classList.toggle('hidden', !!q && !el.dataset.name.includes(q)));
  };
  const apply = () => {
    const r = grid.view[vi];
    for (const [i, v] of Object.entries(pending)) grid.setCell(r, Number(i), v, { silent: true });
    if (Object.keys(pending).length) { grid.renderBody(); grid.changed(); }
    pending = {};
  };
  const move = (d) => { apply(); vi = Math.max(0, Math.min(grid.view.length - 1, vi + d)); grid.select(vi, Math.max(0, grid.sel.c)); render(); };
  $('[data-a="prev"]', body).addEventListener('click', () => move(-1));
  $('[data-a="next"]', body).addEventListener('click', () => move(1));
  $('.fv-filter', body).addEventListener('input', filter);
  const onKey = (e) => {
    if (!body.isConnected) { window.removeEventListener('keydown', onKey, true); return; }
    if (e.altKey && e.key === 'ArrowLeft') { e.preventDefault(); e.stopPropagation(); move(-1); }
    if (e.altKey && e.key === 'ArrowRight') { e.preventDefault(); e.stopPropagation(); move(1); }
  };
  window.addEventListener('keydown', onKey, true);
  setTimeout(() => $('.fv-filter', body).focus(), 0);
  const foot = [h('<span class="muted" style="font-size:12px">Alt+← / Alt+→ para cambiar de fila</span>'), h('<span class="flex"></span>')];
  const close = h(`<button class="btn${editable ? '' : ' primary'}">${editable ? 'Cancelar' : 'Cerrar'}</button>`);
  foot.push(close);
  let ok;
  if (editable) { ok = h('<button class="btn primary">Aplicar a la grilla</button>'); foot.push(ok); }
  const m = openModal({ title: `Formulario · ${title || ''}`, body, foot, cls: 'wide' });
  close.addEventListener('click', m.close);
  if (ok) ok.addEventListener('click', () => { apply(); m.close(); toast('Cambios aplicados a la grilla: pulsa Enviar para guardarlos.', 'ok', { timeout: 2500 }); });
  render();
}

/* =====================================================================
 * 9. Monitor de sesiones
 * ===================================================================== */
function openSessionsTab(connId) {
  const c = connById(connId);
  const existing = state.tabs.find((t) => t.type === 'sessions' && t.connId === connId);
  if (existing) { activateTab(existing.id); return; }
  const tab = { id: uid(), type: 'sessions', connId, title: `Sesiones · ${c.name}` };
  tab.el = h(`<div class="tabpane"><div class="pane-toolbar">
      <button class="ibtn" data-a="reload" title="Actualizar"><span class="i i-refresh"></span></button>
      <label class="chk"><input type="checkbox" class="auto" checked> Actualizar cada 3 s</label>
      <label class="chk"><input type="checkbox" class="active-only"> Solo activas</label>
      <span class="sep"></span>
      <button class="btn ghost" data-a="cancel" disabled>Cancelar consulta</button>
      <button class="btn ghost danger" data-a="kill" disabled>Terminar sesión</button>
      <span class="flex"></span><span class="ses-info muted"></span></div>
    <div class="grid-host"></div>
    <div class="pane-footer"><span>Selecciona una sesión para cancelar su consulta o terminarla. Doble clic para ver la consulta completa.</span></div></div>`);
  addTab(tab);
  const $t = (s) => $(s, tab.el);
  tab.grid = new DataGrid($t('.grid-host'), {
    onCopy: copyText,
    onView: (col, v) => window.openValueEditor(col, v, {}),
    onSelect: () => updateBtns(),
    onContextMenu: (e) => showMenu(e.clientX, e.clientY, [
      tab.data && tab.data.actions.includes('cancel') ? { label: 'Cancelar su consulta', action: () => act('cancel') } : null,
      { label: 'Terminar sesión', danger: true, action: () => act('kill') },
      { sep: true },
      { label: 'Copiar consulta', action: () => { const r = tab.grid.rows[tab.grid.view[tab.grid.sel.vi]]; copyText(r[r.length - 1] || ''); } },
      { label: 'Abrir consulta en una consola', action: () => { const r = tab.grid.rows[tab.grid.view[tab.grid.sel.vi]]; openConsole(connId, (r[r.length - 1] || '') + '\n'); } },
    ].filter(Boolean)),
  });
  const updateBtns = () => {
    const has = tab.grid.sel.vi >= 0 && tab.grid.view.length > 0;
    $t('[data-a="cancel"]').disabled = !has || !(tab.data && tab.data.actions.includes('cancel'));
    $t('[data-a="kill"]').disabled = !has;
  };
  const load = async () => {
    try {
      await ensureConnected(connId);
      const d = await call('admin:sessions', connId);
      tab.data = d;
      let rows = d.rows;
      if ($t('.active-only').checked) {
        const si = d.columns.indexOf('estado');
        if (si >= 0) rows = rows.filter((r) => /active|activa|running|runnable|suspended/i.test(String(r[si])) || (d.columns.includes('comando') && !/sleep/i.test(String(r[d.columns.indexOf('comando')]))));
      }
      const ms = d.columns.findIndex((x) => /^ms/.test(x));
      const shown = rows.map((r) => r.map((v, i) => (i === ms && v !== null ? p3Ms(v) : v)));
      const prevSel = tab.grid.sel.vi >= 0 && tab.grid.view.length ? tab.grid.rows[tab.grid.view[tab.grid.sel.vi]][d.idIndex] : null;
      const st = tab.grid.host.scrollTop;
      tab.grid.setData({ columns: d.columns.map((x) => (x === 'ms' ? 'duración' : x)), rows: shown, emptyText: 'No hay otras sesiones' });
      tab.grid.host.scrollTop = st;
      const keep = prevSel !== null ? tab.grid.view.findIndex((r) => tab.grid.rows[r][d.idIndex] === prevSel) : -1;
      if (keep >= 0) tab.grid.select(keep, 0); else tab.grid.sel = { vi: -1, c: -1 };
      $t('.ses-info').textContent = `${d.rows.length} sesiones · ${new Date().toLocaleTimeString()}`;
      updateBtns();
    } catch (e) {
      $t('.ses-info').innerHTML = `<span class="err">✗ ${esc(e.message)}</span>`;
      $t('.auto').checked = false;
    }
  };
  const act = async (action) => {
    if (tab.grid.sel.vi < 0) return;
    const row = tab.grid.rows[tab.grid.view[tab.grid.sel.vi]];
    const id = row[tab.data.idIndex];
    const what = action === 'cancel' ? 'cancelar la consulta en curso de' : 'terminar (desconectar)';
    if (!(await confirmDialog(action === 'cancel' ? 'Cancelar consulta' : 'Terminar sesión', `¿Seguro que quieres ${what} la sesión ${id}${row[1] ? ` del usuario ${row[1]}` : ''}?`, { okLabel: action === 'cancel' ? 'Cancelar consulta' : 'Terminar', danger: true }))) return;
    try { await call('admin:kill', connId, id, action); toast('Hecho', 'ok', { timeout: 1500 }); load(); } catch (e) { toast(e.message, 'er'); }
  };
  $t('[data-a="reload"]').addEventListener('click', load);
  $t('[data-a="cancel"]').addEventListener('click', () => act('cancel'));
  $t('[data-a="kill"]').addEventListener('click', () => act('kill'));
  $t('.active-only').addEventListener('change', load);
  tab.timer = setInterval(() => { if ($t('.auto').checked && state.active === tab.id && !document.querySelector('.backdrop')) load(); }, 3000);
  tab.dispose = () => clearInterval(tab.timer);
  load();
}

/* =====================================================================
 * 10. Tamaño de tablas e índices
 * ===================================================================== */
async function openSizesTab(connId, schema) {
  const c = connById(connId);
  const tab = { id: uid(), type: 'sizes', connId, schema, title: `Tamaños · ${schema || c.name}` };
  tab.el = h(`<div class="tabpane"><div class="pane-toolbar"><button class="ibtn" data-a="reload" title="Actualizar"><span class="i i-refresh"></span></button>
    <span class="cmp-title">${badge(c.engine)} <b>${esc(c.name)}</b> · ${esc(schema || '')}</span><span class="flex"></span><span class="sz-sum muted"></span></div>
    <div class="sizes-body"><div class="er-loading"><span class="spinner"></span> Calculando…</div></div></div>`);
  addTab(tab);
  const load = async () => {
    const box = $('.sizes-body', tab.el);
    box.innerHTML = '<div class="er-loading"><span class="spinner"></span> Calculando…</div>';
    try {
      await ensureConnected(connId);
      const d = await call('admin:sizes', connId, schema);
      const max = Math.max(1, ...d.tables.map((t) => t[4] || 0));
      const total = d.tables.reduce((a, t) => a + (t[4] || 0), 0);
      $('.sz-sum', tab.el).textContent = `${d.tables.length} tablas · ${p3Bytes(total)} en total`;
      const unused = d.indexes.filter((i) => i[2] === 0 && !i[4]);
      box.innerHTML = `<div class="sz-sec"><div class="stitle">Tablas (de mayor a menor)</div>
        <table class="sz-table"><thead><tr><th>Tabla</th><th class="r">Filas</th><th class="r">Datos</th><th class="r">Índices</th><th class="r">Total</th><th></th></tr></thead><tbody>
        ${d.tables.map((t) => `<tr data-t="${esc(t[0])}"><td><span class="i i-table ico-table" style="width:13px;height:13px;vertical-align:-2px"></span> ${esc(t[0])}</td><td class="r">${p3Num(t[1])}</td><td class="r">${p3Bytes(t[2])}</td><td class="r">${p3Bytes(t[3])}</td><td class="r"><b>${p3Bytes(t[4])}</b></td>
          <td class="bar"><span class="b1" style="width:${((t[2] || 0) / max) * 100}%"></span><span class="b2" style="width:${((t[3] || 0) / max) * 100}%"></span></td></tr>`).join('')}
        </tbody></table><div class="sz-legend"><span class="b1"></span> datos <span class="b2"></span> índices</div></div>
        ${d.indexes.length ? `<div class="sz-sec"><div class="stitle">Índices ${unused.length ? `<span class="chip readonly">${unused.length} sin uso</span>` : ''}</div>
          <div class="hint">${esc(d.note || '')} Un índice que nunca se usa ocupa espacio y hace más lentas las escrituras: es candidato a eliminarse (compruébalo antes en producción).</div>
          <table class="sz-table"><thead><tr><th>Índice</th><th>Tabla</th><th class="r">Usos</th><th class="r">Tamaño</th><th>Tipo</th><th></th></tr></thead><tbody>
          ${d.indexes.map((i) => `<tr><td>${esc(i[0])}</td><td>${esc(i[1])}</td><td class="r">${i[2] === null ? '—' : p3Num(i[2])}</td><td class="r">${p3Bytes(i[3])}</td><td>${esc(i[4] || '')}</td>
            <td>${i[2] === 0 && !i[4] ? '<span class="ptag warn">sin uso</span>' : ''}</td></tr>`).join('')}</tbody></table></div>`
        : d.note ? `<div class="sz-sec hint">${esc(d.note)}</div>` : ''}`;
      $$('tr[data-t]', box).forEach((tr) => tr.addEventListener('dblclick', () => openTableTab(connId, schema, tr.dataset.t, 'table')));
    } catch (e) { box.innerHTML = `<div class="er-loading err">✗ ${esc(e.message)}</div>`; }
  };
  $('[data-a="reload"]', tab.el).addEventListener('click', load);
  load();
}

/* =====================================================================
 * 11. Usuarios y permisos
 * ===================================================================== */
const PRIVS = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'];

function userTemplate(engine) {
  switch (engine) {
    case 'postgres': return "CREATE ROLE nuevo_usuario LOGIN PASSWORD '<contraseña>';\n";
    case 'mysql': return "CREATE USER 'nuevo_usuario'@'%' IDENTIFIED BY '<contraseña>';\n";
    case 'mssql': return "CREATE LOGIN [nuevo_usuario] WITH PASSWORD = '<contraseña>';\nCREATE USER [nuevo_usuario] FOR LOGIN [nuevo_usuario];\n";
    case 'oracle': return 'CREATE USER nuevo_usuario IDENTIFIED BY "<contraseña>";\nGRANT CREATE SESSION TO nuevo_usuario;\n';
    case 'clickhouse': return "CREATE USER nuevo_usuario IDENTIFIED BY '<contraseña>';\n";
    case 'mongo': return "db.runCommand({ createUser: 'nuevo_usuario', pwd: '<contraseña>', roles: [{ role: 'readWrite', db: 'test' }] })\n";
    case 'redis': return 'ACL SETUSER nuevo_usuario on ><contraseña> ~* +@read\n';
    default: return '';
  }
}

function grantSql(engine, { user, host, privs, schema, table, revoke }) {
  const p = privs.includes('ALL') ? 'ALL PRIVILEGES' : privs.join(', ');
  const verb = revoke ? 'REVOKE' : 'GRANT';
  const prep = revoke ? 'FROM' : 'TO';
  const all = !table || table === '*';
  switch (engine) {
    case 'postgres': return `${verb} ${p} ON ${all ? `ALL TABLES IN SCHEMA ${quoteIdent(engine, schema)}` : `TABLE ${quoteIdent(engine, schema)}.${quoteIdent(engine, table)}`} ${prep} ${quoteIdent(engine, user)};`;
    case 'mysql': return `${verb} ${p} ON ${quoteIdent(engine, schema)}.${all ? '*' : quoteIdent(engine, table)} ${prep} '${user}'@'${host || '%'}';`;
    case 'mssql': return `${verb} ${p} ON ${all ? `SCHEMA::${quoteIdent(engine, schema)}` : `${quoteIdent(engine, schema)}.${quoteIdent(engine, table)}`} ${prep} ${quoteIdent(engine, user)};`;
    case 'oracle': return `${verb} ${p} ON ${schema}.${all ? '<tabla>' : table} ${prep} ${user};`;
    case 'clickhouse': return `${verb} ${p} ON ${schema}.${all ? '*' : table} ${prep} ${user};`;
    default: return '';
  }
}

async function openUsersTab(connId) {
  const c = connById(connId);
  const engine = dialectOf(connId);
  const existing = state.tabs.find((t) => t.type === 'users' && t.connId === connId);
  if (existing) { activateTab(existing.id); return; }
  const tab = { id: uid(), type: 'users', connId, title: `Usuarios · ${c.name}` };
  tab.el = h(`<div class="tabpane"><div class="pane-toolbar"><button class="ibtn" data-a="reload" title="Actualizar"><span class="i i-refresh"></span></button>
      <button class="btn ghost" data-a="new"><span class="i i-plus"></span>Nuevo usuario…</button>
      <button class="btn ghost" data-a="grant" disabled>Otorgar permisos…</button>
      <button class="btn ghost" data-a="revoke" disabled>Quitar permisos…</button>
      <span class="flex"></span><span class="muted us-info"></span></div>
    <div class="users-body"><div class="users-list grid-host"></div><div class="vresizer"></div><div class="users-detail"><div class="er-loading muted">Selecciona un usuario para ver sus permisos</div></div></div></div>`);
  addTab(tab);
  const $t = (s) => $(s, tab.el);
  const selUser = () => {
    if (tab.grid.sel.vi < 0 || !tab.grid.view.length) return null;
    const r = tab.grid.rows[tab.grid.view[tab.grid.sel.vi]];
    return { name: r[0], host: engine === 'mysql' ? r[1] : null };
  };
  const showGrants = async () => {
    const u = selUser();
    $t('[data-a="grant"]').disabled = !u || ['mongo', 'redis'].includes(engine);
    $t('[data-a="revoke"]').disabled = !u || ['mongo', 'redis'].includes(engine);
    if (!u) return;
    const box = $t('.users-detail');
    box.innerHTML = '<div class="er-loading"><span class="spinner"></span></div>';
    try {
      const g = await call('admin:grants', connId, u.name, u.host);
      box.innerHTML = `<div class="stitle" style="padding:10px 12px 0">Permisos de ${esc(u.name)}${u.host ? '@' + esc(u.host) : ''}</div>
        ${g.rows.length ? `<table class="sz-table"><thead><tr>${g.columns.map((x) => `<th>${esc(x)}</th>`).join('')}</tr></thead><tbody>${g.rows.map((r) => `<tr>${r.map((v) => `<td>${esc(v ?? '')}</td>`).join('')}</tr>`).join('')}</tbody></table>`
    : '<div class="er-loading muted">Sin permisos explícitos sobre objetos (puede heredarlos de un rol).</div>'}`;
    } catch (e) { box.innerHTML = `<div class="er-loading err">✗ ${esc(e.message)}</div>`; }
  };
  tab.grid = new DataGrid($t('.users-list'), { onCopy: copyText, onSelect: () => { clearTimeout(tab.t); tab.t = setTimeout(showGrants, 150); } });
  const load = async () => {
    try {
      await ensureConnected(connId);
      const d = await call('admin:users', connId);
      tab.grid.setData({ columns: d.columns, rows: d.rows, emptyText: 'Sin usuarios visibles' });
      $t('.us-info').textContent = `${d.rows.length} usuarios / roles`;
      showGrants();
    } catch (e) { $t('.us-info').innerHTML = `<span class="err">✗ ${esc(e.message)}</span>`; }
  };
  const grantDialog = async (revoke) => {
    const u = selUser();
    if (!u) return;
    const comp = state.completion[connId] || (await loadCompletion(connId), state.completion[connId]);
    const schemas = [...new Set((comp ? comp.tables : []).map((t) => t.schema))];
    const body = h(`<div class="form">
      <div class="field full"><label>Usuario</label><input type="text" value="${esc(u.name)}${u.host ? '@' + esc(u.host) : ''}" disabled></div>
      <div class="field"><label>Esquema / base</label><select class="g-schema">${schemas.map((s) => `<option${s === (comp && comp.defaultSchema) ? ' selected' : ''}>${esc(s)}</option>`).join('')}</select></div>
      <div class="field"><label>Tabla</label><select class="g-table"></select></div>
      <div class="field full"><label>Permisos</label><div class="radio-group privs">${[...PRIVS, 'ALL'].map((p) => `<label class="chk"><input type="checkbox" value="${p}"${p === 'SELECT' ? ' checked' : ''}> ${p === 'ALL' ? 'Todos' : p}</label>`).join('')}</div></div>
      <div class="field full"><label>SQL</label><pre class="d-sql"></pre></div></div>`);
    const fillTables = () => {
      const s = $('.g-schema', body).value;
      $('.g-table', body).innerHTML = '<option value="*">(todas las tablas)</option>' + (comp ? comp.tables.filter((t) => t.schema === s).map((t) => `<option>${esc(t.name)}</option>`).join('') : '');
    };
    const sql = () => grantSql(engine, { user: u.name, host: u.host, privs: $$('.privs input:checked', body).map((x) => x.value), schema: $('.g-schema', body).value, table: $('.g-table', body).value, revoke });
    const upd = () => { $('.d-sql', body).textContent = sql(); };
    fillTables(); upd();
    $('.g-schema', body).addEventListener('change', () => { fillTables(); upd(); });
    body.addEventListener('change', upd);
    const run = h(`<button class="btn primary">${revoke ? 'Quitar' : 'Otorgar'}</button>`);
    const cons = h('<button class="btn">Abrir en consola</button>');
    const cancel = h('<button class="btn">Cancelar</button>');
    const m = openModal({ title: revoke ? 'Quitar permisos' : 'Otorgar permisos', body, foot: [cons, h('<span class="flex"></span>'), cancel, run] });
    cancel.addEventListener('click', m.close);
    cons.addEventListener('click', () => { m.close(); openConsole(connId, sql() + '\n'); });
    run.addEventListener('click', async () => {
      try {
        const r = await call('db:query', connId, sql(), { confirmed: true });
        const err = r.items.find((x) => x.error);
        if (err) throw new Error(err.error);
        m.close(); toast('Permisos actualizados', 'ok'); showGrants();
      } catch (e) { toast(e.message, 'er'); }
    });
  };
  $t('[data-a="reload"]').addEventListener('click', load);
  $t('[data-a="new"]').addEventListener('click', () => openConsole(connId, `-- Cambia el nombre y la contraseña antes de ejecutar\n${userTemplate(engine)}`, { title: 'Nuevo usuario' }));
  $t('[data-a="grant"]').addEventListener('click', () => grantDialog(false));
  $t('[data-a="revoke"]').addEventListener('click', () => grantDialog(true));
  load();
}

/* =====================================================================
 * 5. Comparar datos de dos tablas
 * ===================================================================== */
async function openDataCompareDialog(ctx = {}) {
  const body = h(`<div class="compare-dlg">${pickerHtml('s', 'Origen (datos correctos)')}<div class="cmp-arrow">→</div>${pickerHtml('d', 'Destino (lo que se sincroniza)')}
    <div class="field full"><label>Columnas clave (opcional, separadas por coma; por defecto la clave primaria)</label><input type="text" class="keys" spellcheck="false" placeholder="id"></div>
    <div class="hint full">Se leen hasta 200.000 filas de cada lado. Nada se modifica hasta que pulses «Aplicar en el destino».</div></div>`);
  const ok = h('<button class="btn primary">Comparar</button>');
  const cancel = h('<button class="btn">Cancelar</button>');
  const m = openModal({ title: 'Comparar datos', body, foot: [h('<span class="flex"></span>'), cancel, ok], cls: 'wide' });
  cancel.addEventListener('click', m.close);
  const getS = await bindPicker(body, 's', ctx);
  const other = state.connections.find((c) => c.id !== ctx.connId) || state.connections[0];
  const getD = await bindPicker(body, 'd', { connId: other ? other.id : ctx.connId, table: ctx.table });
  ok.addEventListener('click', () => {
    const src = getS(); const dst = getD();
    if (!src.table || !dst.table) { toast('Elige las dos tablas.', 'er'); return; }
    if (src.connId === dst.connId && src.schema === dst.schema && src.table === dst.table) { toast('Elige dos tablas distintas.', 'er'); return; }
    const keys = $('.keys', body).value.split(',').map((x) => x.trim()).filter(Boolean);
    m.close();
    openDataCompareTab(src, dst, keys);
  });
}

function openDataCompareTab(src, dst, keys) {
  const sc = connById(src.connId); const dc = connById(dst.connId);
  const tab = { id: uid(), type: 'datacompare', connId: dst.connId, title: `Datos · ${src.table} → ${dst.table}` };
  tab.el = h(`<div class="tabpane"><div class="pane-toolbar">
      <button class="ibtn" data-a="reload" title="Comparar de nuevo"><span class="i i-refresh"></span></button>
      <span class="cmp-title">${badge(sc.engine)} <b>${esc(sc.name)}</b> · ${esc(src.schema)}.${esc(src.table)} <span class="muted">→</span> ${badge(dc.engine)} <b>${esc(dc.name)}</b> · ${esc(dst.schema)}.${esc(dst.table)}</span>
      <span class="flex"></span>
      <button class="btn ghost" data-a="save"><span class="i i-export"></span>Guardar script</button>
      <button class="btn ghost" data-a="console"><span class="i i-console"></span>Abrir en consola</button>
      <button class="btn primary" data-a="apply" disabled><span class="i i-check"></span>Aplicar en el destino</button></div>
    <div class="dc-body"><div class="er-loading"><span class="spinner"></span> Leyendo y comparando…</div></div></div>`);
  addTab(tab);
  const $t = (s) => $(s, tab.el);
  const run = async () => {
    const box = $t('.dc-body');
    box.innerHTML = '<div class="er-loading"><span class="spinner"></span> Leyendo y comparando…</div>';
    try {
      await ensureConnected(src.connId); await ensureConnected(dst.connId);
      const r = await call('data:compare', { src, dst, keyColumns: keys });
      tab.result = r;
      const n = r.counts;
      $t('[data-a="apply"]').disabled = !r.statements.length;
      const tbl = (cols, rows) => `<table class="sz-table"><thead><tr>${cols.map((x) => `<th>${esc(x)}</th>`).join('')}</tr></thead><tbody>${rows.map((row) => `<tr>${row.map((v) => `<td${v === null ? ' class="muted"' : ''}>${esc(v === null ? 'NULL' : String(v).slice(0, 120))}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
      box.innerHTML = `<div class="dc-cards">
          <div class="dc-card"><b>${p3Num(n.src)}</b><span>filas en origen</span></div><div class="dc-card"><b>${p3Num(n.dst)}</b><span>filas en destino</span></div>
          <div class="dc-card ok"><b>${p3Num(r.equal)}</b><span>iguales</span></div><div class="dc-card add"><b>${p3Num(n.inserts)}</b><span>faltan en destino</span></div>
          <div class="dc-card chg"><b>${p3Num(n.updates)}</b><span>con diferencias</span></div><div class="dc-card del"><b>${p3Num(n.deletes)}</b><span>sobran en destino</span></div></div>
        ${r.truncated ? '<div class="hint" style="padding:0 14px">⚠ Se alcanzó el límite de 200.000 filas: la comparación es parcial.</div>' : ''}
        <div class="hint" style="padding:0 14px 6px">Clave: ${r.keys.map(esc).join(', ')} · columnas comparadas: ${r.columns.length}${r.statements.length ? ` · el script tiene ${p3Num(r.statements.length)} sentencias` : ''}</div>
        ${n.updates ? `<div class="sz-sec"><div class="stitle">Filas con diferencias${n.updates > 300 ? ' (primeras 300)' : ''}</div>${tbl([...r.keys, 'columna', 'en destino', 'en origen'], r.updates.flatMap((u) => u.cols.map((c, i) => [...u.key, c, u.from[i], u.to[i]])))}</div>` : ''}
        ${n.inserts ? `<div class="sz-sec"><div class="stitle">Faltan en el destino${n.inserts > 300 ? ' (primeras 300)' : ''}</div>${tbl(r.columns, r.inserts)}</div>` : ''}
        ${n.deletes ? `<div class="sz-sec"><div class="stitle">Sobran en el destino${n.deletes > 300 ? ' (primeras 300)' : ''}</div>${tbl(r.columns, r.deletes)}</div>` : ''}
        ${!r.statements.length ? '<div class="er-loading ok">✓ Los datos son iguales</div>' : ''}`;
    } catch (e) { box.innerHTML = `<div class="er-loading err">✗ ${esc(e.message)}</div>`; }
  };
  $t('[data-a="reload"]').addEventListener('click', run);
  $t('[data-a="console"]').addEventListener('click', () => tab.result && openConsole(dst.connId, tab.result.script, { title: `Sincronizar ${dst.table}` }));
  $t('[data-a="save"]').addEventListener('click', async () => {
    if (!tab.result) return;
    const p = await call('file:save', { defaultName: `sincronizar-${dst.table}.sql`, content: tab.result.script, filters: [{ name: 'SQL', extensions: ['sql'] }] });
    if (p) toast(`Script guardado en\n${p}`, 'ok');
  });
  $t('[data-a="apply"]').addEventListener('click', async () => {
    const r = tab.result;
    if (!r || !r.statements.length) return;
    const ok = await confirmDialog('Aplicar en el destino', `Se van a ejecutar ${r.statements.length} sentencias en «${dc.name}» (${dst.schema}.${dst.table}):\n• ${r.counts.inserts} inserciones\n• ${r.counts.updates} actualizaciones\n• ${r.counts.deletes} borrados\n\nSe aplican en una transacción: si una falla, no se guarda nada.`, { okLabel: 'Aplicar', danger: true });
    if (!ok) return;
    const btn = $t('[data-a="apply"]');
    btn.disabled = true;
    progressHandlers['data-apply'] = (p) => { btn.textContent = `Aplicando ${p.done}/${p.total}…`; };
    try {
      const res = await call('data:apply', dst.connId, r.statements);
      toast(`Sincronización aplicada: ${res.executed} sentencias`, 'ok');
      run();
    } catch (e) { toast(e.message, 'er'); }
    btn.innerHTML = '<span class="i i-check"></span>Aplicar en el destino';
  });
  run();
}

/* =====================================================================
 * 6. Copiar tabla a otra conexión
 * ===================================================================== */
async function openCopyTableDialog(ctx) {
  const sc = connById(ctx.connId);
  const body = h(`<div class="form">
    <div class="field full"><label>Origen</label><input type="text" value="${esc(sc.name)} · ${esc(ctx.schema)}.${esc(ctx.table)}" disabled></div>
    <div class="field"><label>Conexión destino</label><select class="d-conn">${state.connections.map((c) => `<option value="${c.id}">${esc(c.name)} (${esc(ENGINES[c.engine].label)})</option>`).join('')}</select></div>
    <div class="field"><label>Esquema / base destino</label><select class="d-schema"></select></div>
    <div class="field"><label>Nombre de la tabla en el destino</label><input type="text" class="d-name" spellcheck="false"></div>
    <div class="field"><label>Si ya existe</label><select class="d-mode"><option value="create">Avisar y no copiar</option><option value="append">Añadir las filas</option><option value="replace">Reemplazarla (borrar y crear)</option></select></div>
    <div class="hint full">Se crea la tabla con su clave primaria, adaptando los tipos al motor de destino, y se copian todos los datos en bloques de 5.000 filas.</div>
    <div class="field full"><div class="copy-progress muted"></div></div></div>`);
  $('.d-name', body).value = ctx.table;
  const other = state.connections.find((c) => c.id !== ctx.connId) || sc;
  $('.d-conn', body).value = other.id;
  const loadSchemas = async () => {
    const ss = $('.d-schema', body);
    ss.innerHTML = '<option>cargando…</option>';
    try {
      await ensureConnected($('.d-conn', body).value);
      const nodes = await call('db:tree', $('.d-conn', body).value, null);
      ss.innerHTML = nodes.filter((n) => n.kind === 'schema').map((n) => `<option${n.isDefault ? ' selected' : ''}>${esc(n.schema)}</option>`).join('');
    } catch (e) { ss.innerHTML = ''; toast(e.message, 'er'); }
  };
  $('.d-conn', body).addEventListener('change', loadSchemas);
  const go = h('<button class="btn primary">Copiar</button>');
  const cancel = h('<button class="btn">Cancelar</button>');
  const m = openModal({ title: 'Copiar tabla a otra conexión', body, foot: [h('<span class="flex"></span>'), cancel, go] });
  cancel.addEventListener('click', m.close);
  await loadSchemas();
  go.addEventListener('click', async () => {
    const dst = { connId: $('.d-conn', body).value, schema: $('.d-schema', body).value, table: $('.d-name', body).value.trim() };
    if (!dst.table) return;
    go.disabled = true;
    const pr = $('.copy-progress', body);
    pr.innerHTML = '<span class="spinner" style="display:inline-block;vertical-align:-2px"></span> Copiando…';
    progressHandlers.copy = (p) => { pr.innerHTML = `<span class="spinner" style="display:inline-block;vertical-align:-2px"></span> ${p3Num(p.copied)} filas copiadas…`; };
    try {
      const r = await call('data:copyTable', { src: ctx, dst, mode: $('.d-mode', body).value });
      m.close();
      toast(`Copiadas ${p3Num(r.copied)} filas a «${r.table}»${r.created ? ' (tabla creada)' : ''}`, 'ok');
      refreshAfterDdl(dst.connId, dst.schema, r.table);
    } catch (e) { pr.innerHTML = `<span class="err">✗ ${esc(e.message)}</span>`; go.disabled = false; }
  });
}

/* =====================================================================
 * 7. Generar datos de prueba
 * ===================================================================== */
async function openGenerateDialog(ctx) {
  let meta;
  try { await ensureConnected(ctx.connId); meta = await call('db:tableMeta', ctx.connId, ctx.schema, ctx.table); } catch (e) { toast(e.message, 'er'); return; }
  const fkCols = new Set(meta.fks.map((f) => f.column));
  const body = h(`<div class="form">
    <div class="field"><label>Tabla</label><input type="text" value="${esc(ctx.schema)}.${esc(ctx.table)}" disabled></div>
    <div class="field"><label>Cantidad de filas</label><input type="number" class="g-count" value="100" min="1" max="1000000" step="100"></div>
    <div class="field full"><label>Columnas</label><div class="gen-cols">${meta.columns.map((c) => `<span class="gen-col"><b>${esc(c.name)}</b> <span class="muted">${esc(c.type || '')}</span>${fkCols.has(c.name) ? ' <span class="ptag warn">valores de la tabla referenciada</span>' : /nextval|identity|auto_increment/i.test(`${c.default || ''} ${c.type || ''}`) || c.identity ? ' <span class="muted">(automática)</span>' : ''}</span>`).join('')}</div></div>
    <div class="hint full">Los valores se eligen según el nombre y el tipo de cada columna: nombres, apellidos, correos, teléfonos, ciudades, fechas, precios, cantidades… Las claves foráneas usan valores que ya existen en la tabla referenciada.</div>
    <div class="field full"><div class="gen-progress muted"></div></div></div>`);
  const go = h('<button class="btn primary">Generar</button>');
  const cancel = h('<button class="btn">Cancelar</button>');
  const m = openModal({ title: 'Generar datos de prueba', body, foot: [h('<span class="flex"></span>'), cancel, go] });
  cancel.addEventListener('click', m.close);
  go.addEventListener('click', async () => {
    const count = Number($('.g-count', body).value) || 100;
    const c = connById(ctx.connId);
    if (c.mode && !(await confirmDialog('Conexión protegida', `«${c.name}» está marcada como ${MODE_LABEL[c.mode] || 'protegida'}. ¿Generar ${count} filas de prueba aquí?`, { okLabel: 'Generar', danger: true }))) return;
    go.disabled = true;
    const pr = $('.gen-progress', body);
    progressHandlers.generate = (p) => { pr.innerHTML = `<span class="spinner" style="display:inline-block;vertical-align:-2px"></span> ${p3Num(p.done)} de ${p3Num(p.count)}…`; };
    pr.innerHTML = '<span class="spinner" style="display:inline-block;vertical-align:-2px"></span> Generando…';
    try {
      const r = await call('data:generate', ctx.connId, ctx.schema, ctx.table, count);
      m.close();
      toast(`Insertadas ${p3Num(r.inserted)} filas de prueba en «${ctx.table}»`, 'ok');
      refreshAfterDdl(ctx.connId, ctx.schema, ctx.table);
    } catch (e) { pr.innerHTML = `<span class="err">✗ ${esc(e.message)}</span>`; go.disabled = false; }
  });
}

/* =====================================================================
 * 12. Respaldos y restauración
 * ===================================================================== */
async function openBackupDialog(connId, schema) {
  const c = connById(connId);
  let tools = {};
  try { tools = await call('backup:tools', connId); } catch { /* sin herramientas */ }
  const kind = c.engine === 'sqlite' ? 'Copia completa del archivo (VACUUM INTO): rápida y consistente.'
    : c.engine === 'mongo' ? 'Archivo JSON con todas las colecciones, sus documentos (EJSON) e índices.'
      : c.engine === 'redis' ? 'Para Redis usa el respaldo del servidor (BGSAVE / archivo RDB).'
        : 'Script SQL con la estructura (tablas, índices, claves, vistas) y todos los datos como INSERT, en el orden correcto de dependencias.';
  const body = h(`<div class="form">
    <div class="field full"><label>Qué se respalda</label><input type="text" value="${esc(c.name)} · ${esc(schema || '')}" disabled></div>
    <div class="field full hint">${esc(kind)}</div>
    ${tools.native ? `<div class="field full"><label class="chk"><input type="checkbox" class="native"> Usar ${esc(tools.native.split(/[\\/]/).pop())} (herramienta oficial encontrada en este equipo)</label></div>` : ''}
    <div class="field full"><div class="bk-progress muted"></div></div></div>`);
  const go = h('<button class="btn primary">Respaldar…</button>');
  const cancel = h('<button class="btn">Cancelar</button>');
  const m = openModal({ title: 'Respaldar', body, foot: [h('<span class="flex"></span>'), cancel, go], cls: 'small' });
  cancel.addEventListener('click', m.close);
  if (c.engine === 'redis') go.disabled = true;
  go.addEventListener('click', async () => {
    go.disabled = true;
    const pr = $('.bk-progress', body);
    progressHandlers.backup = (p) => { pr.innerHTML = `<span class="spinner" style="display:inline-block;vertical-align:-2px"></span> ${esc(p.table || '')} (${p.tableIndex}/${p.tables})${p.rows ? ` · ${p3Num(p.rows)} filas` : ''}`; };
    pr.innerHTML = '<span class="spinner" style="display:inline-block;vertical-align:-2px"></span> Preparando…';
    try {
      await ensureConnected(connId);
      const r = await call('backup:run', connId, schema, { native: !!($('.native', body) || {}).checked });
      if (!r) { go.disabled = false; pr.textContent = ''; return; }
      m.close();
      toast(`Respaldo listo (${r.kind}, ${p3Bytes(r.size)}${r.rows ? `, ${p3Num(r.rows)} filas` : ''})\n${r.file}`, 'ok', { action: { label: 'Mostrar en carpeta', run: () => call('shell:showItem', r.file) } });
    } catch (e) { pr.innerHTML = `<span class="err">✗ ${esc(e.message)}</span>`; go.disabled = false; }
  });
}

async function openRestoreDialog(connId, schema) {
  const c = connById(connId);
  const body = h(`<div class="form">
    <div class="field full"><label>Destino</label><input type="text" value="${esc(c.name)} · ${esc(schema || '')}" disabled></div>
    <div class="field full hint">Se ejecuta el script de respaldo (.sql) sentencia por sentencia${c.engine === 'mongo' ? ' (o se cargan las colecciones del archivo JSON)' : ''}. Si las tablas ya existen, las sentencias CREATE fallarán: restaura sobre una base vacía o marca la opción de abajo.</div>
    <div class="field full"><label class="chk"><input type="checkbox" class="cont"> Continuar aunque alguna sentencia falle</label></div>
    <div class="field full"><div class="rs-progress muted"></div></div></div>`);
  const go = h('<button class="btn danger">Elegir archivo y restaurar…</button>');
  const cancel = h('<button class="btn">Cancelar</button>');
  const m = openModal({ title: 'Restaurar respaldo', body, foot: [h('<span class="flex"></span>'), cancel, go], cls: 'small' });
  cancel.addEventListener('click', m.close);
  go.addEventListener('click', async () => {
    go.disabled = true;
    const pr = $('.rs-progress', body);
    progressHandlers.restore = (p) => { pr.innerHTML = `<span class="spinner" style="display:inline-block;vertical-align:-2px"></span> ${p.total ? `${p3Num(p.done)} de ${p3Num(p.total)} sentencias` : `${p3Num(p.done)} documentos`}…`; };
    try {
      await ensureConnected(connId);
      const r = await call('backup:restore', connId, schema, { continueOnError: $('.cont', body).checked });
      if (!r) { go.disabled = false; return; }
      m.close();
      toast(`Restauración terminada: ${p3Num(r.executed)} ${r.total ? `de ${p3Num(r.total)} sentencias` : 'documentos'}${r.errors && r.errors.length ? ` · ${r.errors.length} con error` : ''}`, r.errors && r.errors.length ? 'er' : 'ok');
      refreshAfterDdl(connId, schema, null);
      loadCompletion(connId);
    } catch (e) { pr.innerHTML = `<span class="err">✗ ${esc(e.message)}</span>`; go.disabled = false; }
  });
}

/* =====================================================================
 * 14. Proyectos: carpetas con scripts .sql
 * ===================================================================== */
const projectOpen = new Set();

async function renderProject() {
  const box = $('#hist-list');
  const root = state.settings.projectDir;
  if (!root) {
    box.innerHTML = '<div class="hist-empty">Abre una carpeta para trabajar con tus scripts <code>.sql</code>: se guardan como archivos normales y puedes versionarlos con Git.<br><br><button class="btn primary" data-a="open">Abrir carpeta…</button></div>';
    $('[data-a="open"]', box).addEventListener('click', openProjectFolder);
    return;
  }
  let list = [];
  try { list = await call('project:list', root); } catch (e) { box.innerHTML = `<div class="hist-empty err">${esc(e.message)}</div>`; return; }
  const q = $('#hist-search').value.trim().toLowerCase();
  box.innerHTML = `<div class="prj-head"><span class="i i-folder ico-folder"></span><span class="prj-name" title="${esc(root)}">${esc(root.split(/[\\/]/).pop())}</span><span class="flex"></span>
    <button class="ibtn" data-a="newfile" title="Nuevo script"><span class="i i-plus"></span></button>
    <button class="ibtn" data-a="newdir" title="Nueva carpeta"><span class="i i-folder"></span></button>
    <button class="ibtn" data-a="refresh" title="Actualizar"><span class="i i-refresh"></span></button>
    <button class="ibtn" data-a="change" title="Abrir otra carpeta"><span class="i i-import"></span></button></div><div class="prj-tree"></div>`;
  const tree = $('.prj-tree', box);
  const hiddenUnder = (rel) => [...projectOpen].length >= 0 && rel.split(/[\\/]/).slice(0, -1).some((_p, i, arr) => !projectOpen.has(arr.slice(0, i + 1).join('/')));
  for (const it of list) {
    const relN = it.rel.replace(/\\/g, '/');
    if (q ? (it.dir || !relN.toLowerCase().includes(q)) : hiddenUnder(relN)) continue;
    const el = h(`<div class="prj-item${it.dir ? ' dir' : ''}" style="padding-left:${10 + (q ? 0 : it.depth) * 14}px" title="${esc(relN)}">
      <span class="caret">${it.dir ? (projectOpen.has(relN) ? '▾' : '▸') : ''}</span><span class="i ${it.dir ? 'i-folder ico-folder' : 'i-console'}"></span><span>${esc(q ? relN : relN.split('/').pop())}</span></div>`);
    el.addEventListener('click', () => {
      if (it.dir) { if (projectOpen.has(relN)) projectOpen.delete(relN); else projectOpen.add(relN); renderProject(); return; }
      openProjectFile(relN);
    });
    el.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      showMenu(e.clientX, e.clientY, [
        !it.dir ? { label: 'Abrir', action: () => openProjectFile(relN) } : null,
        it.dir ? { label: 'Nuevo script aquí…', action: () => newProjectItem(relN, false) } : null,
        { label: 'Mostrar en el explorador', action: () => call('project:reveal', root, relN) },
      ].filter(Boolean));
    });
    tree.appendChild(el);
  }
  if (!tree.children.length) tree.innerHTML = `<div class="hist-empty">${q ? 'Sin coincidencias' : 'La carpeta no tiene scripts. Crea uno con +'}</div>`;
  $('[data-a="newfile"]', box).addEventListener('click', () => newProjectItem('', false));
  $('[data-a="newdir"]', box).addEventListener('click', () => newProjectItem('', true));
  $('[data-a="refresh"]', box).addEventListener('click', renderProject);
  $('[data-a="change"]', box).addEventListener('click', openProjectFolder);
}

async function openProjectFolder() {
  const dir = await call('project:open');
  if (!dir) return;
  state.settings.projectDir = dir;
  await call('state:patch', { settings: state.settings });
  showSidePanel('project', true);
}

async function newProjectItem(relDir, isDir) {
  const body = h(`<div class="form"><div class="field full"><label>${isDir ? 'Nombre de la carpeta' : 'Nombre del script'}</label><input type="text" class="n" spellcheck="false" placeholder="${isDir ? 'reportes' : 'consulta.sql'}"></div></div>`);
  const ok = h('<button class="btn primary">Crear</button>');
  const cancel = h('<button class="btn">Cancelar</button>');
  const m = openModal({ title: isDir ? 'Nueva carpeta' : 'Nuevo script', body, foot: [h('<span class="flex"></span>'), cancel, ok], cls: 'small' });
  cancel.addEventListener('click', m.close);
  const create = async () => {
    try {
      const rel = await call('project:create', state.settings.projectDir, relDir, $('.n', body).value, isDir);
      m.close();
      if (relDir) projectOpen.add(relDir);
      renderProject();
      if (!isDir) openProjectFile(rel.replace(/\\/g, '/'));
    } catch (e) { toast(e.message, 'er'); }
  };
  ok.addEventListener('click', create);
  body.addEventListener('keydown', (e) => { if (e.key === 'Enter') create(); });
  setTimeout(() => $('.n', body).focus(), 0);
}

async function openProjectFile(rel) {
  const root = state.settings.projectDir;
  const existing = state.tabs.find((t) => t.file && t.file.root === root && t.file.rel === rel);
  if (existing) { activateTab(existing.id); return; }
  let content;
  try { content = await call('project:read', root, rel); } catch (e) { toast(e.message, 'er'); return; }
  const map = state.settings.projectConn || {};
  const connId = (map[rel] && connById(map[rel]) ? map[rel] : null) || state.lastConnId || (state.connections[0] && state.connections[0].id);
  if (!connId) { toast('Crea primero una conexión.', 'er'); return; }
  const tab = openConsole(connId, content, { title: rel.split('/').pop() });
  tab.file = { root, rel };
  tab.tooltip = `${root}/${rel}`;
  renderTabbar();
}

async function saveProjectFile(tab) {
  if (!tab.editor || !tab.file) return false;
  await call('project:write', tab.file.root, tab.file.rel, tab.editor.getValue());
  state.settings.projectConn = { ...(state.settings.projectConn || {}), [tab.file.rel]: tab.connId };
  call('state:patch', { settings: state.settings }).catch(() => {});
  markDirty(tab, false);
  toast(`Guardado ${tab.file.rel}`, 'ok', { timeout: 1200 });
  return true;
}

/* =====================================================================
 * 16. Registro de auditoría
 * ===================================================================== */
function openAuditTab() {
  const existing = state.tabs.find((t) => t.type === 'audit');
  if (existing) { activateTab(existing.id); return; }
  const tab = { id: uid(), type: 'audit', connId: state.lastConnId, title: 'Auditoría' };
  tab.el = h(`<div class="tabpane"><div class="pane-toolbar">
      <button class="ibtn" data-a="reload" title="Actualizar"><span class="i i-refresh"></span></button>
      <select class="au-conn"><option value="">Todas las conexiones</option>${state.connections.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('')}</select>
      <input class="er-search au-q" placeholder="Buscar en SQL o acción…" spellcheck="false" style="width:240px">
      <span class="flex"></span><span class="muted au-info"></span>
      <button class="btn ghost" data-a="export"><span class="i i-export"></span>Exportar CSV</button></div>
    <div class="grid-host"></div>
    <div class="pane-footer"><span>Se registran las conexiones con modo de protección o con «Registrar auditoría» activado (en Editar conexión → Protección).</span></div></div>`);
  addTab(tab);
  const $t = (s) => $(s, tab.el);
  tab.grid = new DataGrid($t('.grid-host'), { onCopy: copyText, onView: (col, v) => window.openValueEditor(col, v, {}) });
  const load = async () => {
    const list = await call('audit:list', { connId: $t('.au-conn').value || null, q: $t('.au-q').value.trim() || null });
    tab.grid.setData({
      columns: ['fecha', 'usuario', 'equipo', 'conexión', 'acción', 'resultado', 'ms', 'filas', 'sql'],
      rows: list.map((e) => [new Date(e.ts).toLocaleString(), e.osUser, e.host, e.connName, e.action, e.ok ? 'ok' : `error: ${e.error || ''}`, e.ms ?? null, e.rows ?? null, e.sql]),
      emptyText: 'No hay registros todavía',
    });
    $t('.au-info').textContent = `${list.length.toLocaleString()} registros${list.length >= 2000 ? ' (los 2.000 más recientes)' : ''}`;
  };
  $t('[data-a="reload"]').addEventListener('click', load);
  $t('.au-conn').addEventListener('change', load);
  $t('.au-q').addEventListener('keydown', (e) => { if (e.key === 'Enter') load(); });
  $t('[data-a="export"]').addEventListener('click', async () => {
    const r = await call('audit:export', { connId: $t('.au-conn').value || null, q: $t('.au-q').value.trim() || null });
    if (r) toast(`Exportados ${r.rows} registros a\n${r.path}`, 'ok');
  });
  tab.onShow = load;
  load();
}

/* =====================================================================
 * 13. Exportar / importar conexiones
 * ===================================================================== */
async function exportConnections() {
  try { const r = await call('conns:export'); if (r) toast(`Exportadas ${r.count} conexiones (sin contraseñas) a\n${r.path}`, 'ok'); } catch (e) { toast(e.message, 'er'); }
}
async function importConnections() {
  try {
    const r = await call('conns:import');
    if (!r) return;
    state.connections = await call('connections:list');
    window.dispatchEvent(new CustomEvent('connections-changed'));
    toast(`Importadas ${r.count} conexiones. Escribe sus contraseñas en «Editar conexión».`, 'ok');
  } catch (e) { toast(e.message, 'er'); }
}

/* =====================================================================
 * 15. Bloqueo con PIN
 * ===================================================================== */
let locked = false;
let idleTimer = null;
function isLocked() { return locked; }

function lockNow() {
  if (locked) return;
  locked = true;
  const el = h(`<div class="lockscreen"><div class="lock-box"><svg class="rvx-mark-lock" viewBox="0 0 141 72" aria-hidden="true"><use href="#rvx-mark"/></svg><h2>RevexDBStudio está bloqueado</h2>
    <input type="password" class="lock-pin" placeholder="PIN" autocomplete="off"><div class="lock-err"></div><button class="btn primary">Desbloquear</button></div></div>`);
  document.body.appendChild(el);
  const inp = $('.lock-pin', el);
  const tryUnlock = async () => {
    if (await call('lock:check', inp.value)) { locked = false; el.remove(); resetIdle(); }
    else { $('.lock-err', el).textContent = 'PIN incorrecto'; inp.value = ''; inp.focus(); }
  };
  $('button', el).addEventListener('click', tryUnlock);
  inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') tryUnlock(); e.stopPropagation(); });
  el.addEventListener('keydown', (e) => e.stopPropagation());
  setTimeout(() => inp.focus(), 50);
}

async function resetIdle() {
  clearTimeout(idleTimer);
  const min = Number(state.settings.lockMinutes || 0);
  if (!min || locked || !state.hasPin) return;
  idleTimer = setTimeout(lockNow, min * 60000);
}
['mousemove', 'keydown', 'mousedown', 'wheel'].forEach((ev) => window.addEventListener(ev, () => { if (!locked) resetIdle(); }, { passive: true, capture: true }));

async function initLock() {
  state.hasPin = await call('lock:has').catch(() => false);
  if (state.hasPin) lockNow();
}

function pinSettingsHtml() {
  return `<div class="sgroup"><div class="stitle">Seguridad</div>
    <div class="form">
      <div class="field"><label>PIN de bloqueo ${state.hasPin ? '<span class="chip confirm">activo</span>' : ''}</label><input type="password" name="pin1" placeholder="${state.hasPin ? 'Nuevo PIN (vacío = no cambiar)' : 'Mínimo 4 caracteres'}" autocomplete="new-password"></div>
      <div class="field"><label>Repite el PIN</label><input type="password" name="pin2" autocomplete="new-password"></div>
      <div class="field"><label>Bloquear tras inactividad</label><select name="lockMinutes"><option value="0">Nunca</option><option value="5">5 minutos</option><option value="10">10 minutos</option><option value="15">15 minutos</option><option value="30">30 minutos</option><option value="60">1 hora</option></select></div>
      <div class="field"><label>&nbsp;</label>${state.hasPin ? '<label class="chk"><input type="checkbox" name="pinRemove"> Quitar el PIN</label>' : ''}</div>
    </div><div class="hint">Con PIN, la app pide desbloquearse al abrirla y tras el tiempo de inactividad (Ctrl+L bloquea al instante).</div></div>`;
}

async function savePinSettings(body) {
  const p1 = body.querySelector('[name="pin1"]').value;
  const p2 = body.querySelector('[name="pin2"]').value;
  const rm = body.querySelector('[name="pinRemove"]');
  state.settings.lockMinutes = Number(body.querySelector('[name="lockMinutes"]').value) || 0;
  if (rm && rm.checked) { await call('lock:set', ''); state.hasPin = false; return true; }
  if (p1 || p2) {
    if (p1.length < 4) { toast('El PIN debe tener al menos 4 caracteres.', 'er'); return false; }
    if (p1 !== p2) { toast('Los dos PIN no coinciden.', 'er'); return false; }
    await call('lock:set', p1);
    state.hasPin = true;
  }
  resetIdle();
  return true;
}

/* =====================================================================
 * 17-18. Asistente de IA
 * ===================================================================== */
function mdLite(text) {
  const parts = String(text).split(/```(\w*)\n?([\s\S]*?)```/g);
  let html = '';
  for (let i = 0; i < parts.length; i += 3) {
    html += esc(parts[i]).replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>').replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\n/g, '<br>');
    if (parts[i + 2] !== undefined) html += `<pre class="ai-code">${esc(parts[i + 2].trim())}</pre>`;
  }
  return html;
}

async function openAiPanel(tab) {
  if (!tab || tab.type !== 'console') { toast('Abre una consola para usar el asistente.', ''); return; }
  const hasKey = await call('ai:hasKey').catch(() => false);
  const ai = state.settings.ai || {};
  const stmt = tab.editor ? statementAtCursor(tab) : null;
  const sel = stmt ? stmt.text : '';
  const body = h(`<div class="ai-panel">
    <div class="radio-group ai-mode"><label><input type="radio" name="mode" value="sql" checked>Escribir SQL</label><label><input type="radio" name="mode" value="explain">Explicar consulta</label><label><input type="radio" name="mode" value="optimize">Optimizar consulta</label></div>
    <textarea class="ai-prompt" spellcheck="true" placeholder="Ej.: clientes que compraron más de 3 veces este mes, con el total gastado"></textarea>
    <div class="ai-ctx hint"></div>
    <div class="ai-out hidden"></div>
    ${!hasKey && ai.provider !== 'compatible' && !AI_CLI[ai.provider] ? '<div class="warnline">⚠ Falta configurar la clave de API en Ajustes → Asistente de IA.</div>' : ''}
  </div>`);
  const mode = () => $('[name="mode"]:checked', body).value;
  const setCtx = () => {
    const comp = state.completion[tab.connId];
    $('.ai-ctx', body).textContent = mode() === 'sql'
      ? `Se enviará el esquema (${comp ? comp.tables.length : 0} tablas con sus columnas) y tu petición a ${ai.provider === 'compatible' ? (ai.baseUrl || 'la API configurada') : ai.provider === 'codex-cli' ? 'OpenAI (Codex, con tu cuenta)' : ai.provider === 'claude-cli' ? 'Anthropic (Claude Code, con tu plan)' : 'Anthropic (Claude)'}. No se envían datos de las tablas.`
      : `Se enviará la consulta bajo el cursor${mode() === 'optimize' ? ', su plan de ejecución' : ''} y el esquema. No se envían datos de las tablas.`;
    $('.ai-prompt', body).placeholder = mode() === 'sql' ? 'Ej.: clientes que compraron más de 3 veces este mes, con el total gastado' : 'Indicaciones adicionales (opcional)';
  };
  $$('[name="mode"]', body).forEach((r) => r.addEventListener('change', setCtx));
  setCtx();
  const out = $('.ai-out', body);
  const ask = h('<button class="btn primary">✦ Preguntar</button>');
  const insert = h('<button class="btn hidden">Insertar SQL en la consola</button>');
  const close = h('<button class="btn">Cerrar</button>');
  const m = openModal({ title: '✦ Asistente de IA', body, foot: [insert, h('<span class="flex"></span>'), close, ask], cls: 'wide' });
  close.addEventListener('click', m.close);
  let lastSql = null;
  const go = async () => {
    const md = mode();
    const prompt = $('.ai-prompt', body).value.trim();
    if (md === 'sql' && !prompt) { $('.ai-prompt', body).focus(); return; }
    if (md !== 'sql' && !sel.trim()) { toast('Escribe o selecciona una consulta en la consola.', 'er'); return; }
    ask.disabled = true;
    out.classList.remove('hidden');
    out.innerHTML = '<span class="spinner" style="display:inline-block;vertical-align:-2px"></span> Pensando…';
    try {
      if (!state.completion[tab.connId]) { await ensureConnected(tab.connId); await loadCompletion(tab.connId); }
      let plan = null;
      if (md === 'optimize' && capsOf(tab.connId).explain) {
        try { const p = await call('db:explain', tab.connId, sel, { analyze: false, schema: tab.schema || null }); plan = typeof p.data === 'string' ? p.data : JSON.stringify(p.data).slice(0, 12000); } catch { /* sin plan */ }
      }
      const r = await call('ai:ask', { mode: md, prompt, sql: sel, plan, engine: dialectOf(tab.connId), schema: state.completion[tab.connId] });
      out.innerHTML = mdLite(r.text);
      lastSql = r.sql;
      insert.classList.toggle('hidden', !lastSql);
    } catch (e) { out.innerHTML = `<span class="err">✗ ${esc(e.message)}</span>`; }
    ask.disabled = false;
  };
  ask.addEventListener('click', go);
  $('.ai-prompt', body).addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) go(); });
  insert.addEventListener('click', () => { if (lastSql) { insertIntoConsole(tab.connId, lastSql.endsWith(';') || dialectOf(tab.connId) === 'mongo' ? lastSql : lastSql + ';'); m.close(); } });
  setTimeout(() => $('.ai-prompt', body).focus(), 0);
}

const AI_CLI = { 'claude-cli': 'Claude Code', 'codex-cli': 'Codex' };
const AI_MODEL_PH = { anthropic: 'claude-sonnet-5-5', compatible: 'gpt-4o-mini', 'claude-cli': 'vacío = el de tu plan (o sonnet, opus…)', 'codex-cli': 'vacío = el de tu cuenta' };

function aiSettingsHtml() {
  return `<div class="sgroup"><div class="stitle">Asistente de IA</div>
    <div class="form">
      <div class="field full"><label>Proveedor</label><select name="aiProvider">
        <optgroup label="Con tu suscripción (sin clave de API)">
          <option value="claude-cli">Claude Code · plan Pro, Max, Team o Enterprise</option>
          <option value="codex-cli">Codex · ChatGPT Plus, Business o Enterprise</option>
        </optgroup>
        <optgroup label="Con clave de API">
          <option value="anthropic">Anthropic (Claude)</option>
          <option value="compatible">Compatible con OpenAI (OpenAI, Azure, Ollama…)</option>
        </optgroup></select></div>
      <div class="field"><label>Modelo (opcional)</label><input type="text" name="aiModel" spellcheck="false"></div>
      <div class="field ai-cli-only"><label>Ruta del programa (opcional)</label><input type="text" name="aiCliPath" placeholder="Se busca solo" spellcheck="false"></div>
      <div class="field full aiurl ai-api-only"><label>URL base de la API (solo «compatible»)</label><input type="text" name="aiBaseUrl" placeholder="https://api.openai.com/v1   ·   http://localhost:11434/v1 (Ollama)" spellcheck="false"></div>
      <div class="field full ai-api-only"><label>Clave de API <span class="ai-key-state muted"></span></label><input type="password" name="aiKey" placeholder="Pega aquí tu clave (se guarda cifrada en este equipo)" autocomplete="off"></div>
      <div class="field full ai-cli-only"><div class="ai-cli-box">
        <div class="ai-cli-help"></div>
        <div class="ai-cli-row"><button type="button" class="btn ai-cli-check">Comprobar conexión</button><span class="ai-cli-state muted"></span></div>
      </div></div>
    </div><div class="hint">El asistente recibe la estructura del esquema (nombres de tablas y columnas) y tus consultas, nunca los datos de las tablas. Atajo: Ctrl+I en la consola.</div></div>`;
}

function aiCliHelp(p) {
  if (p === 'claude-cli') {
    return `Usa tu plan de Claude a través de <b>Claude Code</b>, la herramienta oficial de terminal. RevexDBStudio no ve ni guarda tus credenciales.
      <ol><li>Instálalo (una vez) en la Terminal: <code>curl -fsSL https://claude.ai/install.sh | bash</code></li>
      <li>Ejecuta <code>claude</code> y elige iniciar sesión con tu cuenta de Claude.</li>
      <li>Pulsa «Comprobar conexión».</li></ol>
      <span class="muted">Las preguntas cuentan dentro de los límites de uso de tu plan.</span>`;
  }
  return `Usa tu cuenta de ChatGPT a través de <b>Codex</b>, la herramienta oficial de terminal de OpenAI. RevexDBStudio no ve ni guarda tus credenciales.
    <ol><li>Instálalo (una vez) en la Terminal: <code>npm i -g @openai/codex</code> (necesita Node.js)</li>
    <li>Ejecuta <code>codex login</code> y entra con tu cuenta de ChatGPT.</li>
    <li>Pulsa «Comprobar conexión».</li></ol>
    <span class="muted">Las preguntas cuentan dentro de los límites de uso de tu plan.</span>`;
}

async function fillAiSettings(body) {
  const ai = state.settings.ai || {};
  const sel = body.querySelector('[name="aiProvider"]');
  sel.value = ai.provider || 'anthropic';
  body.querySelector('[name="aiModel"]').value = ai.model || '';
  body.querySelector('[name="aiBaseUrl"]').value = ai.baseUrl || '';
  body.querySelector('[name="aiCliPath"]').value = ai.cliPath || '';
  const sync = () => {
    const p = sel.value;
    const cli = !!AI_CLI[p];
    body.querySelectorAll('.ai-cli-only').forEach((x) => x.classList.toggle('hidden', !cli));
    body.querySelectorAll('.ai-api-only').forEach((x) => x.classList.toggle('hidden', cli));
    body.querySelector('.aiurl').classList.toggle('hidden', p !== 'compatible');
    body.querySelector('[name="aiModel"]').placeholder = AI_MODEL_PH[p] || '';
    if (cli) { body.querySelector('.ai-cli-help').innerHTML = aiCliHelp(p); body.querySelector('.ai-cli-state').textContent = ''; body.querySelector('.ai-cli-state').className = 'ai-cli-state muted'; }
  };
  sel.addEventListener('change', sync);
  sync();
  body.querySelector('.ai-cli-check').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const st = body.querySelector('.ai-cli-state');
    btn.disabled = true;
    st.className = 'ai-cli-state muted';
    st.innerHTML = '<span class="spinner" style="display:inline-block;vertical-align:-2px"></span> Comprobando… (puede tardar unos segundos)';
    try {
      const r = await call('ai:checkCli', sel.value, body.querySelector('[name="aiCliPath"]').value.trim());
      st.className = `ai-cli-state ${r.ok ? 'ok' : 'er'}`;
      st.textContent = `${r.ok ? '✓ ' : '✗ '}${r.message}`;
    } catch (err) { st.className = 'ai-cli-state er'; st.textContent = `✗ ${err.message}`; }
    btn.disabled = false;
  });
  const has = await call('ai:hasKey').catch(() => false);
  body.querySelector('.ai-key-state').textContent = has ? '(guardada; escribe otra para cambiarla)' : '(sin configurar)';
}

async function saveAiSettings(body) {
  state.settings.ai = {
    provider: body.querySelector('[name="aiProvider"]').value,
    model: body.querySelector('[name="aiModel"]').value.trim(),
    baseUrl: body.querySelector('[name="aiBaseUrl"]').value.trim(),
    cliPath: body.querySelector('[name="aiCliPath"]').value.trim(),
  };
  const key = body.querySelector('[name="aiKey"]').value.trim();
  if (key) await call('ai:setKey', key);
}

Object.assign(window, {
  editSnippets, clearErrorMarkers, markError, setupGoToDefinition, openFormView, openSessionsTab, openSizesTab, openUsersTab,
  openDataCompareDialog, openCopyTableDialog, openGenerateDialog, openBackupDialog, openRestoreDialog, renderProject, openProjectFolder,
  saveProjectFile, openAuditTab, exportConnections, importConnections, lockNow, isLocked, initLock, pinSettingsHtml, savePinSettings,
  openAiPanel, aiSettingsHtml, fillAiSettings, saveAiSettings,
});
