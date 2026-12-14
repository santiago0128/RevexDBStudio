/* global window, document, monaco, ddlgen, state, call, $, $$, h, esc, uid, toast, openModal, connById, dialectOf, capsOf,
   ensureConnected, addTab, openConsole, whenMonaco, monacoTheme, badge */
'use strict';

/* =====================================================================
 * Comparar dos esquemas y generar el script de diferencias
 * ===================================================================== */
async function schemasOf(connId) {
  await ensureConnected(connId);
  const nodes = await call('db:tree', connId, null);
  return nodes.filter((n) => n.kind === 'schema').map((n) => n.schema);
}

async function openCompareDialog(connId, schema) {
  const conns = state.connections.filter((c) => capsOf(c.id).compare !== false && !['mongo', 'redis'].includes(c.engine));
  const body = h(`<div class="compare-dlg">
    <div class="cmp-col"><div class="stitle">Origen (el modelo)</div>
      <div class="field"><label>Conexión</label><select class="s-conn">${conns.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('')}</select></div>
      <div class="field"><label>Esquema</label><select class="s-schema"></select></div></div>
    <div class="cmp-arrow">→</div>
    <div class="cmp-col"><div class="stitle">Destino (lo que se modificará)</div>
      <div class="field"><label>Conexión</label><select class="d-conn">${conns.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('')}</select></div>
      <div class="field"><label>Esquema</label><select class="d-schema"></select></div></div>
    <div class="hint full">Se genera un script para que el destino quede igual que el origen (por ejemplo, desarrollo → producción). No se ejecuta nada hasta que tú lo decidas.</div>
  </div>`);
  const fillSchemas = async (sel, cid, preferred) => {
    sel.innerHTML = '<option>cargando…</option>';
    try {
      const list = await schemasOf(cid);
      sel.innerHTML = list.map((s) => `<option${s === preferred ? ' selected' : ''}>${esc(s)}</option>`).join('');
    } catch (e) { sel.innerHTML = ''; toast(e.message, 'er'); }
  };
  $('.s-conn', body).value = connId;
  const other = conns.find((c) => c.id !== connId && c.engine === dialectOf(connId)) || conns.find((c) => c.id !== connId) || conns[0];
  $('.d-conn', body).value = other ? other.id : connId;
  fillSchemas($('.s-schema', body), connId, schema);
  fillSchemas($('.d-schema', body), $('.d-conn', body).value, schema);
  $('.s-conn', body).addEventListener('change', (e) => fillSchemas($('.s-schema', body), e.target.value));
  $('.d-conn', body).addEventListener('change', (e) => fillSchemas($('.d-schema', body), e.target.value));
  const ok = h('<button class="btn primary">Comparar</button>');
  const cancel = h('<button class="btn">Cancelar</button>');
  const m = openModal({ title: 'Comparar esquemas', body, foot: [h('<span class="flex"></span>'), cancel, ok] });
  cancel.addEventListener('click', m.close);
  ok.addEventListener('click', () => {
    const src = { connId: $('.s-conn', body).value, schema: $('.s-schema', body).value };
    const dst = { connId: $('.d-conn', body).value, schema: $('.d-schema', body).value };
    if (!src.schema || !dst.schema) return;
    if (src.connId === dst.connId && src.schema === dst.schema) { toast('Elige dos esquemas distintos.', 'er'); return; }
    m.close();
    openCompareTab(src, dst);
  });
}

function openCompareTab(src, dst) {
  const sc = connById(src.connId);
  const dc = connById(dst.connId);
  const tab = { id: uid(), type: 'compare', connId: dst.connId, title: `Comparar · ${src.schema} → ${dst.schema}`, src, dst };
  tab.el = h(`<div class="tabpane compare-pane">
    <div class="pane-toolbar">
      <button class="ibtn" data-a="reload" title="Volver a comparar"><span class="i i-refresh"></span></button>
      <button class="btn ghost" data-a="swap" title="Intercambiar origen y destino">⇄ Intercambiar</button>
      <span class="sep"></span>
      <span class="cmp-title">${badge(sc.engine)} <b>${esc(sc.name)}</b> · ${esc(src.schema)} <span class="muted">→</span> ${badge(dc.engine)} <b>${esc(dc.name)}</b> · ${esc(dst.schema)}</span>
      <span class="flex"></span>
      <button class="btn ghost" data-a="save"><span class="i i-export"></span>Guardar script</button>
      <button class="btn primary" data-a="console"><span class="i i-console"></span>Abrir en consola del destino</button>
    </div>
    <div class="cmp-body">
      <div class="cmp-list"><div class="er-loading"><span class="spinner"></span> Comparando…</div></div>
      <div class="vresizer cmp-resizer"></div>
      <div class="cmp-script"></div>
    </div>
  </div>`);
  addTab(tab);
  const $t = (s) => $(s, tab.el);

  const run = async () => {
    $t('.cmp-list').innerHTML = '<div class="er-loading"><span class="spinner"></span> Leyendo los dos esquemas…</div>';
    try {
      await ensureConnected(tab.src.connId);
      await ensureConnected(tab.dst.connId);
      const a = await call('db:schemaModel', tab.src.connId, tab.src.schema);
      const b = await call('db:schemaModel', tab.dst.connId, tab.dst.schema);
      const diff = ddlgen.diffSchemas(a, b, dialectOf(tab.dst.connId));
      tab.script = diff.script;
      const counts = { added: 0, removed: 0, changed: 0 };
      diff.items.forEach((i) => { counts[i.status]++; });
      const byTable = new Map();
      for (const it of diff.items) { if (!byTable.has(it.table)) byTable.set(it.table, []); byTable.get(it.table).push(it); }
      const label = { added: 'falta en destino', removed: 'sobra en destino', changed: 'diferente' };
      $t('.cmp-list').innerHTML = `<div class="cmp-summary">
          <span class="cs added">+ ${counts.added} por crear</span><span class="cs changed">~ ${counts.changed} por cambiar</span><span class="cs removed">− ${counts.removed} sobrantes</span>
          <span class="muted">· ${a.tables.length} tablas en origen, ${b.tables.length} en destino</span></div>
        ${diff.items.length ? [...byTable].map(([t, items]) => `<div class="cmp-table"><div class="cmp-tname"><span class="i i-table ico-table"></span>${esc(t)}</div>
          ${items.map((i) => `<div class="cmp-item ${i.status}"><span class="cmp-mark">${i.status === 'added' ? '+' : i.status === 'removed' ? '−' : '~'}</span>
            <span>${esc(i.kind)}${i.column ? ` <b>${esc(i.column)}</b>` : ''}</span><span class="muted">${esc(i.detail || '')}</span><span class="flex"></span><span class="cmp-st">${label[i.status]}</span></div>`).join('')}</div>`).join('')
        : '<div class="er-loading ok">✓ Los esquemas son iguales</div>'}`;
      await whenMonaco();
      if (!tab.editor) {
        tab.editor = monaco.editor.create($t('.cmp-script'), { value: diff.script, language: 'sql', theme: monacoTheme(), automaticLayout: true, minimap: { enabled: false }, fontSize: state.settings.editorFont, scrollBeyondLastLine: false });
      } else tab.editor.setValue(diff.script);
    } catch (e) {
      $t('.cmp-list').innerHTML = `<div class="er-loading err">✗ ${esc(e.message)}</div>`;
    }
  };
  const act = {
    reload: run,
    swap: () => {
      [tab.src, tab.dst] = [tab.dst, tab.src];
      tab.connId = tab.dst.connId;
      const s2 = connById(tab.src.connId);
      const d2 = connById(tab.dst.connId);
      tab.title = `Comparar · ${tab.src.schema} → ${tab.dst.schema}`;
      $t('.cmp-title').innerHTML = `${badge(s2.engine)} <b>${esc(s2.name)}</b> · ${esc(tab.src.schema)} <span class="muted">→</span> ${badge(d2.engine)} <b>${esc(d2.name)}</b> · ${esc(tab.dst.schema)}`;
      run();
    },
    save: async () => {
      const p = await call('file:save', { defaultName: `diferencias-${tab.src.schema}-a-${tab.dst.schema}.sql`, content: tab.editor ? tab.editor.getValue() : tab.script, filters: [{ name: 'SQL', extensions: ['sql'] }] });
      if (p) toast(`Script guardado en\n${p}`, 'ok');
    },
    console: () => openConsole(tab.dst.connId, tab.editor ? tab.editor.getValue() : tab.script, { title: `Migración → ${tab.dst.schema}` }),
  };
  $$('[data-a]', tab.el).forEach((b) => b.addEventListener('click', () => act[b.dataset.a]()));
  tab.dispose = () => { if (tab.editor) tab.editor.dispose(); };
  run();
}

window.openCompareDialog = openCompareDialog;
