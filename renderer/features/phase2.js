/* global window, document, state, call, $, $$, h, esc, toast, openModal, connById, dialectOf, capsOf, isSqlConn, quoteIdent,
   quoteLiteral, copyText, confirmDialog, qualified, executeInConsole, renderTabbar, updateStatus, stripSql */
'use strict';

/* =====================================================================
 * Transacciones manuales
 * ===================================================================== */
state.tx = state.tx || {};

function setTxState(connId, active) {
  state.tx[connId] = !!active;
  for (const t of state.tabs) if (t.connId === connId && t.renderTx) t.renderTx();
  renderTxStatus();
}

function renderTxStatus() {
  const box = $('#st-tx');
  const open = Object.entries(state.tx).filter(([id, on]) => on && connById(id));
  if (!open.length) { box.classList.add('hidden'); box.innerHTML = ''; return; }
  box.classList.remove('hidden');
  box.innerHTML = open.map(([id]) => `<span class="tx-pill"><span class="tx-dot"></span>Transacción abierta en <b>${esc(connById(id).name)}</b>
    <a data-a="commit" data-id="${id}">Commit</a><a data-a="rollback" data-id="${id}">Rollback</a></span>`).join('');
  $$('a', box).forEach((a) => a.addEventListener('click', () => (a.dataset.a === 'commit' ? commitTx(a.dataset.id) : rollbackTx(a.dataset.id))));
}

async function commitTx(connId) {
  try {
    const r = await call('db:commit', connId);
    setTxState(connId, r.txActive);
    toast('Transacción confirmada (COMMIT)', 'ok', { timeout: 2000 });
    for (const t of state.tabs) if (t.connId === connId && t.type === 'console') t.logTx && t.logTx('COMMIT');
  } catch (e) { toast(e.message, 'er'); }
}

async function rollbackTx(connId) {
  try {
    const r = await call('db:rollback', connId);
    setTxState(connId, r.txActive);
    toast('Transacción revertida (ROLLBACK)', 'ok', { timeout: 2000 });
    for (const t of state.tabs) if (t.connId === connId && t.type === 'console') t.logTx && t.logTx('ROLLBACK');
  } catch (e) { toast(e.message, 'er'); }
}

/** Controles de transacción en la barra de una consola. */
function renderConsoleTx(tab) {
  const box = $('.tx-ctl', tab.el);
  if (!box) return;
  const caps = capsOf(tab.connId);
  if (!caps.transactions) { box.innerHTML = ''; return; }
  const manual = tab.autoCommit === false;
  const open = !!state.tx[tab.connId];
  box.innerHTML = `<label class="chk" title="Con el auto-commit desactivado, los cambios quedan en una transacción hasta que pulses Commit o Rollback">
      <input type="checkbox" class="ac"${manual ? '' : ' checked'}> Auto-commit</label>
    ${manual || open ? `<button class="btn ghost tx-commit" title="Confirmar la transacción"${open ? '' : ' disabled'}>Commit</button>
      <button class="btn ghost tx-rollback" title="Deshacer la transacción"${open ? '' : ' disabled'}>Rollback</button>` : ''}
    ${open ? '<span class="chip tx"><span class="tx-dot"></span>Transacción abierta</span>' : ''}`;
  $('.ac', box).addEventListener('change', async (e) => {
    if (e.target.checked && state.tx[tab.connId]) {
      const ok = await confirmDialog('Transacción abierta', 'Hay una transacción abierta en esta conexión. ¿Confirmarla (COMMIT) antes de volver al auto-commit?\nSi eliges Cancelar, la transacción sigue abierta.', { okLabel: 'Commit' });
      if (!ok) { e.target.checked = false; return; }
      await commitTx(tab.connId);
    }
    tab.autoCommit = e.target.checked;
    renderConsoleTx(tab);
  });
  const c = $('.tx-commit', box);
  const r = $('.tx-rollback', box);
  if (c) c.addEventListener('click', () => commitTx(tab.connId));
  if (r) r.addEventListener('click', () => rollbackTx(tab.connId));
}

/* =====================================================================
 * Copiar como CSV / JSON / Markdown / INSERT
 * ===================================================================== */
function formatSelection(fmt, data, { connId, table } = {}) {
  const { columns, rows } = data;
  const s = (v) => (v === null || v === undefined ? '' : String(v));
  switch (fmt) {
    case 'tsv': return [columns.join('\t'), ...rows.map((r) => r.map(s).join('\t'))].join('\n');
    case 'csv': {
      const cell = (v) => { const x = s(v); return /[",\r\n]/.test(x) ? '"' + x.replace(/"/g, '""') + '"' : x; };
      return [columns.map(cell).join(','), ...rows.map((r) => r.map(cell).join(','))].join('\n');
    }
    case 'json': return JSON.stringify(rows.map((r) => Object.fromEntries(columns.map((c, i) => [c, r[i] === undefined ? null : r[i]]))), null, 2);
    case 'markdown': {
      const m = (v) => (v === null || v === undefined ? 'NULL' : String(v).replace(/\|/g, '\\|').replace(/\r?\n/g, ' '));
      return [`| ${columns.map(m).join(' | ')} |`, `| ${columns.map(() => '---').join(' | ')} |`, ...rows.map((r) => `| ${r.map(m).join(' | ')} |`)].join('\n');
    }
    case 'insert': {
      const engine = dialectOf(connId);
      const cols = columns.map((c) => quoteIdent(engine, c)).join(', ');
      return rows.map((r) => `INSERT INTO ${table || 'tabla'} (${cols}) VALUES (${r.map((v) => quoteLiteral(v === undefined ? null : v)).join(', ')});`).join('\n');
    }
    case 'in': return `(${rows.map((r) => quoteLiteral(r[0])).join(', ')})`;
    default: return '';
  }
}

function copyAsItems(grid, ctx) {
  const d = () => grid.selectionData();
  const items = [
    { label: 'Copiar como CSV', action: () => copyText(formatSelection('csv', d())) },
    { label: 'Copiar como JSON', action: () => copyText(formatSelection('json', d())) },
    { label: 'Copiar como Markdown', action: () => copyText(formatSelection('markdown', d())) },
    { label: 'Copiar con encabezados (TSV)', kb: 'Ctrl+Shift+C', action: () => copyText(formatSelection('tsv', d())) },
  ];
  if (ctx && ctx.connId && isSqlConn(ctx.connId)) {
    items.push({ label: 'Copiar como INSERT', action: () => copyText(formatSelection('insert', d(), ctx)) });
    items.push({ label: 'Copiar como lista IN (…)', action: () => { const x = d(); copyText(formatSelection('in', { columns: x.columns, rows: x.rows.map((r) => [r[0]]) })); } });
  }
  return items;
}

/* =====================================================================
 * Editor de valores (textos largos y JSON)
 * ===================================================================== */
function openValueEditor(column, value, { editable = false, onSave } = {}) {
  const isNull = value === null || value === undefined;
  let text = isNull ? '' : String(value);
  let json = false;
  if (/^\s*[[{]/.test(text)) { try { text = JSON.stringify(JSON.parse(text), null, 2); json = true; } catch { /* no es JSON */ } }
  const body = h(`<div class="value-editor">
    <div class="ve-bar">
      <button class="btn ghost" data-a="fmt" title="Formatear como JSON">{ } Formatear JSON</button>
      <button class="btn ghost" data-a="min" title="Compactar JSON">Compactar</button>
      <span class="ve-status"></span><span class="flex"></span>
      <label class="chk"><input type="checkbox" class="ve-wrap" checked> Ajustar líneas</label>
    </div>
    <textarea class="ve-text" spellcheck="false"${editable ? '' : ' readonly'}></textarea>
    <div class="ve-foot"><span class="ve-len"></span></div>
  </div>`);
  const ta = $('.ve-text', body);
  ta.value = text;
  ta.placeholder = isNull ? 'NULL' : '';
  const status = $('.ve-status', body);
  const upd = () => {
    $('.ve-len', body).textContent = `${ta.value.length.toLocaleString()} caracteres · ${ta.value.split('\n').length} líneas`;
    if (/^\s*[[{]/.test(ta.value)) {
      try { JSON.parse(ta.value); status.className = 've-status ok'; status.textContent = '✓ JSON válido'; } catch (e) { status.className = 've-status er'; status.textContent = '✗ JSON no válido: ' + e.message.replace(/^JSON\.parse: /, ''); }
    } else { status.textContent = ''; }
  };
  ta.addEventListener('input', upd);
  $('.ve-wrap', body).addEventListener('change', (e) => { ta.style.whiteSpace = e.target.checked ? 'pre-wrap' : 'pre'; });
  $('[data-a="fmt"]', body).addEventListener('click', () => { try { ta.value = JSON.stringify(JSON.parse(ta.value), null, 2); upd(); } catch (e) { toast('No es JSON válido: ' + e.message, 'er'); } });
  $('[data-a="min"]', body).addEventListener('click', () => { try { ta.value = JSON.stringify(JSON.parse(ta.value)); upd(); } catch (e) { toast('No es JSON válido: ' + e.message, 'er'); } });
  const foot = [];
  const copy = h('<button class="btn">Copiar</button>');
  foot.push(copy);
  foot.push(h('<span class="flex"></span>'));
  let setNull;
  let save;
  if (editable) {
    setNull = h('<button class="btn">Establecer NULL</button>');
    save = h('<button class="btn primary">Aplicar</button>');
    foot.push(setNull);
  }
  const close = h(`<button class="btn${editable ? '' : ' primary'}">${editable ? 'Cancelar' : 'Cerrar'}</button>`);
  foot.push(close);
  if (save) foot.push(save);
  const m = openModal({ title: `${column || 'Valor'}${editable ? ' · editar' : ''}`, body, foot, cls: 'wide' });
  copy.addEventListener('click', () => copyText(ta.value));
  close.addEventListener('click', m.close);
  if (save) {
    save.addEventListener('click', () => {
      let v = ta.value;
      // Si el original era JSON compacto, guardar compacto para no cambiar el formato sin querer
      if (json && !/\n/.test(String(value)) && /^\s*[[{]/.test(v)) { try { v = JSON.stringify(JSON.parse(v)); } catch { /* guardar tal cual */ } }
      onSave(v);
      m.close();
    });
    setNull.addEventListener('click', () => { onSave(null); m.close(); });
    ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); save.click(); } });
  }
  upd();
  setTimeout(() => ta.focus(), 0);
}

/* =====================================================================
 * Editar resultados de consultas de una sola tabla
 * ===================================================================== */
/** Si la consulta es un SELECT simple sobre una tabla, devuelve {schema, table}. */
/**
 * Cómo identificar cada fila al guardar cambios.
 * Con clave primaria: sus columnas. Sin ella: todas las columnas comparables (no JSON, XML ni binarias);
 * en ese caso `exact` hace que el servidor exija que cada cambio afecte a una sola fila.
 */
const NOT_COMPARABLE = /^(json|xml|bytea|blob|longblob|mediumblob|tinyblob|binary|varbinary|image|geometry|geography|clob|nclob|text\[\]|sql_variant|hierarchyid)\b|\[\]$|^(n?text|ntext)$/i;
function rowKey(pk, columns, types) {
  if (pk && pk.length) return pk.every((k) => columns.includes(k)) ? { key: pk, exact: false } : null;
  const key = columns.filter((c) => !NOT_COMPARABLE.test(String(types[c] || '').trim()));
  return key.length ? { key, exact: true } : null;
}

function simpleSelectTarget(connId, sql, schemaHint) {
  if (!isSqlConn(connId)) return null;
  const engine = dialectOf(connId);
  const clean = stripSql(sql, engine, true).replace(/\s+/g, ' ').trim().replace(/;$/, '');
  if (!/^select\b/i.test(clean)) return null;
  if (/\b(join|union|intersect|except|group\s+by|having|distinct|over|with)\b/i.test(clean)) return null;
  const m = /\bfrom\s+((?:[\w$"`[\]]+\.)?[\w$"`[\]]+)(?:\s+(?:as\s+)?([A-Za-z_]\w*))?\s*(?:where\b|order\b|limit\b|offset\b|fetch\b|for\b|$)/i.exec(clean);
  if (!m) return null;
  const fromIdx = clean.toLowerCase().indexOf(' from ');
  if (/\bselect\b/i.test(clean.slice(fromIdx))) return null; // subconsultas
  const parts = m[1].replace(/["`[\]]/g, '').split('.');
  const table = parts.pop();
  let schema = parts.pop();
  const comp = state.completion[connId];
  if (comp) {
    const cands = comp.tables.filter((t) => t.name.toLowerCase() === table.toLowerCase() && (!schema || t.schema.toLowerCase() === schema.toLowerCase()));
    const pick = (schemaHint && cands.find((t) => t.schema.toLowerCase() === String(schemaHint).toLowerCase())) || cands.find((t) => t.schema === comp.defaultSchema) || cands[0];
    if (!pick) return null;
    return { schema: pick.schema, table: pick.name };
  }
  if (!schema) schema = schemaHint || (comp ? comp.defaultSchema : null);
  return schema ? { schema, table } : null;
}

/** Muestra en el pie del resultado por qué no se puede editar (y cómo arreglarlo si se puede). */
function resultReadOnlyNote(pane, text, action) {
  const footer = $('.pane-footer', pane);
  if (!footer) return;
  const el = h(`<span class="ro-note" title="${esc(text)}"><span class="i i-lock" style="width:11px;height:11px;vertical-align:-1px"></span> Solo lectura: ${esc(text)}${action ? ` · <a>${esc(action.label)}</a>` : ''}</span>`);
  if (action) $('a', el).addEventListener('click', action.run);
  footer.insertBefore(el, footer.children[1] || null);
}

async function enableResultEditing(tab, r, grid, pane) {
  if (!isSqlConn(tab.connId) || !/^\s*(\/\*[\s\S]*?\*\/\s*|--[^\n]*\n\s*)*select\b/i.test(r.sql)) return; // solo SELECT
  const c = connById(tab.connId);
  if (!capsOf(tab.connId).edit) return;
  const readOnlyConn = !!(c && c.mode === 'readonly');
  const target = simpleSelectTarget(tab.connId, r.sql, tab.schema);
  if (!target) {
    resultReadOnlyNote(pane, 'para editar, la consulta debe leer de una sola tabla (sin JOIN, GROUP BY, UNION ni subconsultas)');
    return;
  }
  let meta;
  try { meta = await call('db:tableMeta', tab.connId, target.schema, target.table); } catch { return; }
  const tableCols = new Set(meta.columns.map((x) => x.name));
  const types = Object.fromEntries(meta.columns.map((x) => [x.name, x.type]));
  if (!pane.isConnected) return;
  // Relaciones: las columnas del resultado que son clave foránea muestran una flecha al registro destino
  const fkByCol = {};
  const allFks = await withInferredFks(tab.connId, target.schema, target.table, meta.columns.map((x) => x.name), meta.fks);
  if (!pane.isConnected) return;
  for (const f of allFks) {
    const col = String(f.column);
    if (!col.includes(',') && r.columns.includes(col) && tableCols.has(col)) fkByCol[col] = f;
  }
  if (Object.keys(fkByCol).length) {
    grid.fkCols = new Set(Object.keys(fkByCol).map((col) => r.columns.indexOf(col)));
    grid.fkTitle = (ci) => { const f = fkByCol[grid.columns[ci]]; return f ? `Ver el registro en ${f.refName} (${f.refColumn} = valor)${f.inferred ? ' · relación deducida por el nombre' : ''}` : ''; };
    grid.opts.onFollow = (col, value) => { const f = fkByCol[col]; if (f) followFk({ connId: tab.connId, schema: target.schema }, f, value); };
    grid.computeWidths();
    grid.renderHead();
    grid.renderBody();
  }
  if (readOnlyConn) { resultReadOnlyNote(pane, 'la conexión está protegida'); return; }
  if (new Set(r.columns).size !== r.columns.length) { resultReadOnlyNote(pane, 'hay columnas con el mismo nombre'); return; }
  const foreign = r.columns.filter((x) => !tableCols.has(x));
  if (foreign.length) { resultReadOnlyNote(pane, `${foreign.slice(0, 3).join(', ')} no ${foreign.length === 1 ? 'es una columna' : 'son columnas'} de «${target.table}» (cálculos o alias)`); return; }
  if (meta.pk.length && !meta.pk.every((k) => r.columns.includes(k))) {
    const missing = meta.pk.filter((k) => !r.columns.includes(k));
    // Se puede volver editable añadiendo la clave primaria al SELECT
    resultReadOnlyNote(pane, `falta la clave primaria (${missing.join(', ')}) en el SELECT`, {
      label: 'Incluirla y volver a ejecutar',
      run: () => {
        const sql = r.sql.replace(/^(\s*(?:\/\*[\s\S]*?\*\/\s*|--[^\n]*\n\s*)*select\s+(?:top\s*\(?\s*\d+\s*\)?\s+)?)/i, (m) => `${m}${missing.map((k) => quoteIdent(dialectOf(tab.connId), k)).join(', ')}, `);
        executeInConsole(tab, sql);
      },
    });
    return;
  }
  const rk = rowKey(meta.pk, r.columns, types);
  if (!rk) { resultReadOnlyNote(pane, 'la tabla no tiene clave primaria ni columnas con las que identificar cada fila'); return; }
  if (rk.exact && r.columns.length < meta.columns.length) {
    resultReadOnlyNote(pane, `«${target.table}» no tiene clave primaria: para editar, selecciona todas sus columnas (SELECT *)`);
    return;
  }
  grid.editable = true;
  grid.pk = rk.key;
  grid.exactKey = rk.exact;
  grid.types = types;
  grid.computeWidths();
  grid.renderHead();
  grid.renderBody();
  const footer = $('.pane-footer', pane);
  const bar = h(`<span class="edit-bar" title="${rk.exact ? 'Sin clave primaria: cada fila se identifica por todos sus valores' : `Clave: ${esc(rk.key.join(', '))}`}"><span class="i i-key" style="color:#e0b84c;width:12px;height:12px;vertical-align:-2px"></span>
    Editable: ${esc(target.table)}${rk.exact ? ' <span class="muted">(sin clave primaria)</span>' : ''} <span class="pending"></span>
    <button class="ibtn" data-a="add" title="Añadir fila"><span class="i i-plus"></span></button>
    <button class="ibtn" data-a="del" title="Eliminar filas"><span class="i i-minus"></span></button>
    <button class="ibtn" data-a="revert" title="Revertir" disabled><span class="i i-undo"></span></button>
    <button class="btn primary" data-a="submit" disabled><span class="i i-check"></span>Enviar</button></span>`);
  footer.insertBefore(bar, footer.children[1]);
  grid.opts.onChange = (n) => {
    $('.pending', bar).textContent = n ? `${n} cambio${n === 1 ? '' : 's'}` : '';
    $('[data-a="submit"]', bar).disabled = !n;
    $('[data-a="revert"]', bar).disabled = !n;
    tab.pendingResult = n;
  };
  $('[data-a="add"]', bar).addEventListener('click', () => grid.addRow());
  $('[data-a="del"]', bar).addEventListener('click', () => grid.toggleDelete());
  $('[data-a="revert"]', bar).addEventListener('click', () => grid.revert());
  const submit = async () => {
    if (!grid.hasChanges()) return;
    const changes = grid.getChanges();
    if (c && c.mode === 'confirm') {
      const n = changes.updates.length + changes.inserts.length + changes.deletes.length;
      if (!(await confirmDialog(`Confirmar cambios en «${c.name}»`, `Se van a aplicar ${n} cambio(s) en «${target.table}».`, { okLabel: 'Aplicar', danger: true }))) return;
    }
    try {
      const res = await call('db:applyChanges', tab.connId, { schema: target.schema, table: target.table, ...changes, exact: rk.exact });
      toast(`Cambios guardados: ${res.affected} fila(s)`, 'ok');
      tab.pendingResult = 0;
      await executeInConsole(tab, r.sql);
    } catch (e) { toast('No se guardó ningún cambio:\n' + e.message, 'er'); }
  };
  $('[data-a="submit"]', bar).addEventListener('click', submit);
  pane.addEventListener('keydown', (e) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's' && grid.hasChanges()) { e.preventDefault(); e.stopPropagation(); submit(); } }, true);
}

/* =====================================================================
 * Grupos de conexiones en el árbol
 * ===================================================================== */
const collapsedGroups = new Set();

function groupOf(c) { return (c.group || '').trim(); }

window.setTxState = setTxState;
window.renderConsoleTx = renderConsoleTx;
window.commitTx = commitTx;
window.rollbackTx = rollbackTx;
window.formatSelection = formatSelection;
window.copyAsItems = copyAsItems;
window.openValueEditor = openValueEditor;
window.enableResultEditing = enableResultEditing;
window.groupOf = groupOf;
window.collapsedGroups = collapsedGroups;
