/* global window, document, state, call, $, $$, h, esc, badge, connById, activeTab, toast, copyText, confirmDialog, openModal,
   openConsole, insertIntoConsole, runConsole, activateTab, renderTabbar, markDirty, openTableTab, ensureConnected, loadCompletion,
   dialectOf, ENGINES, showMenu */
'use strict';

/* =====================================================================
 * Panel lateral: historial y consultas guardadas
 * ===================================================================== */
let sidePanel = 'history';

function showSidePanel(which, force) {
  const panel = $('#history');
  const hidden = panel.classList.contains('hidden');
  let show;
  if (force !== undefined) show = force;
  else show = hidden || which !== sidePanel;
  if (which) sidePanel = which;
  panel.classList.toggle('hidden', !show);
  $('#history-resizer').classList.toggle('hidden', !show);
  $('#btn-history').classList.toggle('on', show && sidePanel === 'history');
  $('#btn-saved').classList.toggle('on', show && sidePanel === 'saved');
  $$('#history .ptab').forEach((t) => t.classList.toggle('active', t.dataset.p === sidePanel));
  $('#hist-clear').title = sidePanel === 'history' ? 'Borrar historial mostrado' : '';
  $('#hist-clear').classList.toggle('hidden', sidePanel !== 'history');
  $('#hist-only-conn').parentElement.classList.toggle('hidden', sidePanel === 'project');
  if (show) { renderSidePanel(); $('#hist-search').focus(); }
}

function renderSidePanel() {
  if ($('#history').classList.contains('hidden')) return;
  if (sidePanel === 'saved') renderSaved(); else if (sidePanel === 'project') renderProject(); else renderHistory();
}

async function renderHistory() {
  const only = $('#hist-only-conn').checked;
  const connId = only ? state.lastConnId : null;
  let list = [];
  try { list = await call('history:list', connId); } catch { /* vacío */ }
  const q = $('#hist-search').value.trim().toLowerCase();
  const items = (q ? list.filter((x) => x.sql.toLowerCase().includes(q)) : list).slice(0, 300);
  const box = $('#hist-list');
  if (!items.length) { box.innerHTML = `<div class="hist-empty">${q ? 'Sin coincidencias' : 'Aún no hay consultas en el historial'}</div>`; return; }
  box.innerHTML = '';
  for (const it of items) {
    const c = connById(it.connId);
    const d = new Date(it.ts);
    const when = d.toDateString() === new Date().toDateString() ? d.toLocaleTimeString() : d.toLocaleString();
    const el = h(`<div class="hitem" title="Clic: insertar en la consola · Doble clic: ejecutar">
      <pre>${esc(it.sql)}</pre>
      <div class="hmeta">${c && !only ? badge(c.engine) + `<span>${esc(c.name)}</span>` : ''}
        <span class="${it.ok ? 'ok' : 'er'}">${it.ok ? '✓' : '✗'}</span><span>${when}</span><span>${it.ms} ms</span>
        <span class="flex"></span><button class="mini" data-a="save">Guardar</button><button class="mini" data-a="copy">Copiar</button><button class="mini" data-a="new">Nueva consola</button></div></div>`);
    if (!it.ok && it.error) el.title = it.error;
    const withSemi = (s) => (/;\s*$/.test(s) || ['mongo', 'redis'].includes(dialectOf(it.connId)) ? s : s + ';');
    el.addEventListener('click', (e) => {
      const a = e.target.dataset.a;
      if (a === 'copy') { copyText(it.sql); return; }
      if (a === 'save') { openSaveDialog({ sql: it.sql, connId: it.connId }); return; }
      if (!connById(it.connId)) return;
      if (a === 'new') { openConsole(it.connId, withSemi(it.sql) + '\n'); return; }
      insertIntoConsole(it.connId, withSemi(it.sql));
    });
    el.addEventListener('dblclick', (e) => {
      if (e.target.dataset.a || !connById(it.connId)) return;
      const tab = activeTab();
      if (tab && tab.type === 'console' && tab.editor) runConsole(tab, false);
    });
    box.appendChild(el);
  }
}

async function renderSaved() {
  let list = [];
  try { list = await call('saved:list'); } catch { /* vacío */ }
  const only = $('#hist-only-conn').checked;
  if (only && state.lastConnId) list = list.filter((x) => !x.connId || x.connId === state.lastConnId);
  const q = $('#hist-search').value.trim().toLowerCase();
  if (q) list = list.filter((x) => `${x.name} ${x.folder || ''} ${x.sql}`.toLowerCase().includes(q));
  const box = $('#hist-list');
  if (!list.length) {
    box.innerHTML = `<div class="hist-empty">${q ? 'Sin coincidencias' : 'No hay consultas guardadas.<br>En una consola pulsa <kbd>Ctrl</kbd>+<kbd>S</kbd> para guardar la consulta.'}</div>`;
    return;
  }
  const folders = new Map();
  for (const x of list.sort((a, b) => (a.folder || '').localeCompare(b.folder || '') || a.name.localeCompare(b.name))) {
    const f = x.folder || 'Sin carpeta';
    if (!folders.has(f)) folders.set(f, []);
    folders.get(f).push(x);
  }
  box.innerHTML = '';
  for (const [folder, items] of folders) {
    const fe = h(`<div class="sfolder"><div class="sfolder-head"><span class="caret">▾</span><span class="i i-folder ico-folder"></span>${esc(folder)} <span class="tcount">${items.length}</span></div><div class="sfolder-items"></div></div>`);
    $('.sfolder-head', fe).addEventListener('click', () => {
      fe.classList.toggle('closed');
      $('.caret', fe).textContent = fe.classList.contains('closed') ? '▸' : '▾';
    });
    for (const it of items) {
      const c = connById(it.connId);
      const el = h(`<div class="hitem saved" title="Clic: abrir en una consola">
        <div class="sname"><span class="i i-star saved-star"></span>${esc(it.name)}</div>
        <pre>${esc(it.sql)}</pre>
        <div class="hmeta">${c ? badge(c.engine) + `<span>${esc(c.name)}</span>` : '<span>Cualquier conexión</span>'}
          <span class="flex"></span><button class="mini" data-a="insert">Insertar</button><button class="mini" data-a="more">⋯</button></div></div>`);
      el.addEventListener('click', (e) => {
        const a = e.target.dataset.a;
        const connId = it.connId && connById(it.connId) ? it.connId : (activeTab()?.connId || state.lastConnId);
        if (a === 'more') {
          const r = e.target.getBoundingClientRect();
          showMenu(r.left, r.bottom, [
            { label: 'Abrir', action: () => openSavedQuery(it) },
            { label: 'Insertar en la consola actual', action: () => insertIntoConsole(connId, it.sql) },
            { label: 'Renombrar / mover…', action: () => openSaveDialog({ ...it }) },
            { label: 'Copiar SQL', action: () => copyText(it.sql) },
            { sep: true },
            { label: 'Eliminar', danger: true, action: async () => {
              if (!(await confirmDialog('Eliminar consulta guardada', `¿Eliminar «${it.name}»?`, { okLabel: 'Eliminar', danger: true }))) return;
              await call('saved:delete', it.id); renderSidePanel();
            } },
          ]);
          return;
        }
        if (!connId) { toast('Crea primero una conexión.', 'er'); return; }
        if (a === 'insert') { insertIntoConsole(connId, it.sql); return; }
        openSavedQuery(it);
      });
      $('.sfolder-items', fe).appendChild(el);
    }
    box.appendChild(fe);
  }
}

function openSavedQuery(it) {
  const existing = state.tabs.find((t) => t.savedId === it.id);
  if (existing) { activateTab(existing.id); return; }
  const connId = it.connId && connById(it.connId) ? it.connId : (activeTab()?.connId || state.lastConnId);
  if (!connId) { toast('Crea primero una conexión.', 'er'); return; }
  openConsole(connId, it.sql, { title: it.name, savedId: it.id });
}

/** Diálogo para guardar (o renombrar) una consulta. */
async function openSaveDialog(q, onSaved) {
  let list = [];
  try { list = await call('saved:list'); } catch { /* vacío */ }
  const folders = [...new Set(list.map((x) => x.folder).filter(Boolean))].sort();
  const firstLine = (q.sql || '').trim().split('\n')[0].replace(/\s+/g, ' ').slice(0, 60);
  const body = h(`<div class="form">
    <div class="field full"><label>Nombre</label><input type="text" name="name" spellcheck="false"></div>
    <div class="field full"><label>Carpeta (opcional)</label><input type="text" name="folder" list="saved-folders" placeholder="Reportes, Mantenimiento…" spellcheck="false">
      <datalist id="saved-folders">${folders.map((f) => `<option value="${esc(f)}">`).join('')}</datalist></div>
    <div class="field full"><label>Conexión</label><select name="conn"><option value="">Cualquier conexión</option>${state.connections.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('')}</select></div>
  </div>`);
  $('[name="name"]', body).value = q.name || firstLine;
  $('[name="folder"]', body).value = q.folder || '';
  $('[name="conn"]', body).value = q.connId || '';
  const ok = h('<button class="btn primary">Guardar</button>');
  const cancel = h('<button class="btn">Cancelar</button>');
  const m = openModal({ title: q.id ? 'Consulta guardada' : 'Guardar consulta', cls: 'small', body, foot: [h('<span class="flex"></span>'), cancel, ok] });
  cancel.addEventListener('click', m.close);
  ok.addEventListener('click', async () => {
    const name = $('[name="name"]', body).value.trim();
    if (!name) { $('[name="name"]', body).focus(); return; }
    const saved = await call('saved:save', { ...q, name, folder: $('[name="folder"]', body).value.trim(), connId: $('[name="conn"]', body).value || null });
    m.close();
    toast(`Consulta «${name}» guardada`, 'ok');
    if (onSaved) onSaved(saved);
    renderSidePanel();
  });
  body.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.tagName === 'INPUT') ok.click(); });
  setTimeout(() => { const i = $('[name="name"]', body); i.focus(); i.select(); }, 0);
}

/** Ctrl+S en una consola: actualiza la consulta guardada o pide nombre. */
async function saveConsoleQuery(tab) {
  if (!tab.editor) return;
  if (tab.file) { try { await saveProjectFile(tab); } catch (e) { toast(e.message, 'er'); } return; }
  const sql = tab.editor.getValue();
  if (!sql.trim()) { toast('La consola está vacía.', ''); return; }
  if (tab.savedId) {
    const list = await call('saved:list');
    const it = list.find((x) => x.id === tab.savedId);
    if (it) {
      await call('saved:save', { ...it, sql });
      markDirty(tab, false);
      toast(`«${it.name}» actualizada`, 'ok', { timeout: 1500 });
      renderSidePanel();
      return;
    }
  }
  openSaveDialog({ sql, connId: tab.connId }, (saved) => {
    tab.savedId = saved.id;
    tab.title = saved.name;
    markDirty(tab, false);
    renderTabbar();
  });
}

$$('#history .ptab').forEach((t) => t.addEventListener('click', () => showSidePanel(t.dataset.p, true)));
$('#btn-history').addEventListener('click', () => showSidePanel('history'));
$('#btn-saved').addEventListener('click', () => showSidePanel('saved'));
$('#hist-close').addEventListener('click', () => showSidePanel(null, false));
$('#hist-search').addEventListener('input', renderSidePanel);
$('#hist-only-conn').addEventListener('change', renderSidePanel);
$('#hist-clear').addEventListener('click', async () => {
  const only = $('#hist-only-conn').checked;
  const c = only ? connById(state.lastConnId) : null;
  if (!(await confirmDialog('Borrar historial', c ? `¿Borrar el historial de «${c.name}»?` : '¿Borrar todo el historial?', { okLabel: 'Borrar', danger: true }))) return;
  await call('history:clear', c ? c.id : null);
  renderSidePanel();
});

/* =====================================================================
 * Buscador global (Ctrl+P)
 * ===================================================================== */
async function openSearchPalette() {
  if ($('.palette')) return;
  const bd = h(`<div class="backdrop palette-bd"><div class="palette">
    <input class="pal-input" placeholder="Buscar tablas, vistas, columnas y rutinas en las conexiones abiertas…" spellcheck="false">
    <div class="pal-info"></div><div class="pal-list"></div></div></div>`);
  $('#modal-root').appendChild(bd);
  const input = $('.pal-input', bd);
  const list = $('.pal-list', bd);
  const info = $('.pal-info', bd);
  const close = () => bd.remove();
  bd.addEventListener('mousedown', (e) => { if (e.target === bd) close(); });

  const connected = state.connections.filter((c) => state.connected.has(c.id));
  const missing = connected.filter((c) => !state.completion[c.id]);
  if (missing.length) {
    info.textContent = 'Cargando metadatos…';
    await Promise.all(missing.map((c) => loadCompletion(c.id)));
  }
  const entries = [];
  for (const c of connected) {
    const comp = state.completion[c.id];
    if (!comp) continue;
    for (const t of comp.tables) {
      entries.push({ type: 'tabla', name: t.name, ctx: t.schema, conn: c, schema: t.schema, table: t.name });
      for (const col of t.columns) entries.push({ type: 'columna', name: col, ctx: `${t.schema}.${t.name}`, conn: c, schema: t.schema, table: t.name });
    }
    for (const r of comp.routines || []) entries.push({ type: 'rutina', name: r.name, ctx: r.schema, conn: c, schema: r.schema });
  }
  const notConnected = state.connections.length - connected.length;
  info.textContent = `${entries.length.toLocaleString()} objetos en ${connected.length} conexión(es) abierta(s)${notConnected ? ` · ${notConnected} sin conectar (conéctalas para incluirlas)` : ''}`;

  let results = [];
  let sel = 0;
  const score = (e, q) => {
    const n = e.name.toLowerCase();
    if (n === q) return 0;
    if (n.startsWith(q)) return 1;
    if (n.includes(q)) return 2;
    let i = 0;
    for (const ch of n) if (ch === q[i]) i++;
    return i === q.length ? 3 : 99;
  };
  const render = () => {
    const q = input.value.trim().toLowerCase();
    if (!q) { results = []; list.innerHTML = '<div class="pal-empty">Escribe para buscar. Enter abre la tabla; en columnas, abre su tabla.</div>'; return; }
    results = entries.map((e) => [score(e, q), e]).filter(([s]) => s < 99)
      .sort((a, b) => a[0] - b[0] || ({ tabla: 0, rutina: 1, columna: 2 }[a[1].type] - { tabla: 0, rutina: 1, columna: 2 }[b[1].type]) || a[1].name.length - b[1].name.length)
      .slice(0, 80).map(([, e]) => e);
    sel = Math.min(sel, Math.max(0, results.length - 1));
    list.innerHTML = results.length ? results.map((e, i) => `<div class="pal-item${i === sel ? ' sel' : ''}" data-i="${i}">
      <span class="i ${e.type === 'tabla' ? 'i-table ico-table' : e.type === 'columna' ? 'i-column ico-column' : 'i-fn ico-fn'}"></span>
      <span class="pal-name">${esc(e.name)}</span><span class="pal-ctx">${esc(e.type)} · ${esc(e.ctx)}</span>
      <span class="flex"></span>${badge(e.conn.engine)}<span class="pal-conn">${esc(e.conn.name)}</span></div>`).join('')
      : '<div class="pal-empty">Sin resultados</div>';
    const cur = $('.pal-item.sel', list);
    if (cur) cur.scrollIntoView({ block: 'nearest' });
  };
  const choose = (e) => {
    if (!e) return;
    close();
    if (e.type === 'rutina') { insertIntoConsole(e.conn.id, e.name); return; }
    openTableTab(e.conn.id, e.schema, e.table, 'table');
  };
  input.addEventListener('input', () => { sel = 0; render(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { sel = Math.min(results.length - 1, sel + 1); render(); e.preventDefault(); }
    else if (e.key === 'ArrowUp') { sel = Math.max(0, sel - 1); render(); e.preventDefault(); }
    else if (e.key === 'Enter') choose(results[sel]);
    else if (e.key === 'Escape') close();
  });
  list.addEventListener('click', (e) => { const it = e.target.closest('.pal-item'); if (it) choose(results[Number(it.dataset.i)]); });
  render();
  input.focus();
}

$('#btn-search').addEventListener('click', openSearchPalette);

window.showSidePanel = showSidePanel;
window.renderSidePanel = renderSidePanel;
window.saveConsoleQuery = saveConsoleQuery;
window.openSearchPalette = openSearchPalette;
