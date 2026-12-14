/* global window, document, ddlgen, state, call, $, $$, h, esc, toast, openModal, connById, dialectOf, ensureConnected,
   openConsole, loadCompletion, refreshNode, connNodeEl, loadTable, confirmDialog */
'use strict';

/* =====================================================================
 * Diseñador de tablas: crear y modificar estructura sin escribir SQL
 * ===================================================================== */
function renameTableSql(engine, schema, from, to) {
  const t = ddlgen.qualified(engine, schema, from);
  if (engine === 'mysql') return `RENAME TABLE ${t} TO ${ddlgen.qualified(engine, schema, to)};`;
  if (engine === 'mssql') return `EXEC sp_rename '${schema ? schema + '.' : ''}${from}', '${to}';`;
  return `ALTER TABLE ${t} RENAME TO ${ddlgen.quote(engine, to)};`;
}

/** Refresca en el árbol las carpetas de tablas de un esquema y los datos abiertos de la tabla. */
function refreshAfterDdl(connId, schema, table) {
  loadCompletion(connId);
  const conn = connNodeEl(connId);
  if (conn) {
    for (const el of conn.querySelectorAll('.tnode')) {
      const n = el._node;
      if (n && n.schema === schema && (n.kind === 'folder-tables' || (table && n.kind === 'table' && n.table === table)) && el._loaded) refreshNode(el);
    }
  }
  for (const t of state.tabs) if (t.type === 'table' && t.connId === connId && t.schema === schema && t.table === table) loadTable(t, true);
}

async function openTableDesigner(connId, schema, table) {
  const engine = dialectOf(connId);
  const isNew = !table;
  let meta = { columns: [], pk: [], indexes: [], fks: [] };
  try {
    await ensureConnected(connId);
    if (!isNew) meta = await call('db:tableMeta', connId, schema, table);
  } catch (e) { toast(e.message, 'er'); return; }

  const cols = isNew
    ? [{ name: 'id', type: ddlgen.TYPES[engine][0], nullable: false, default: '', pk: true, autoInc: engine !== 'clickhouse' }]
    : meta.columns.map((c) => ({ orig: c.name, name: c.name, type: c.type, nullable: c.nullable !== false, default: c.default ?? '', pk: meta.pk.includes(c.name) }));
  const idx = isNew ? [] : meta.indexes.filter((i) => !i.primary).map((i) => ({ orig: i.name, name: i.name, columns: i.columns, unique: !!i.unique }));
  const fks = [];
  const comp = state.completion[connId];
  const tableNames = comp ? comp.tables.filter((t) => t.schema === schema).map((t) => t.name) : [];
  let tname = table || '';

  const body = h(`<div class="designer">
    <div class="form">
      <div class="field"><label>Nombre de la tabla</label><input type="text" class="d-name" spellcheck="false" placeholder="nueva_tabla"></div>
      <div class="field"><label>Esquema / base de datos</label><input type="text" value="${esc(schema || '')}" disabled></div>
    </div>
    <div class="dsec"><div class="dsec-head">Columnas <span class="flex"></span><button class="btn ghost" data-a="addcol"><span class="i i-plus"></span>Columna</button></div>
      <table class="dtable"><thead><tr><th>Nombre</th><th>Tipo</th><th title="Admite NULL">Nulo</th><th>Valor por defecto</th><th title="Clave primaria">PK</th>${isNew ? '<th title="Autoincremental">Auto</th>' : ''}<th></th></tr></thead><tbody class="d-cols"></tbody></table>
      <datalist id="dtypes-${connId}">${ddlgen.TYPES[engine].map((t) => `<option value="${esc(t)}">`).join('')}</datalist>
      <div class="hint">El valor por defecto se escribe como en SQL: <code>0</code>, <code>'texto'</code>, <code>CURRENT_TIMESTAMP</code>…${isNew ? '' : ' La clave primaria de una tabla existente no se cambia desde aquí.'}</div>
    </div>
    <div class="dsec"><div class="dsec-head">Índices <span class="flex"></span><button class="btn ghost" data-a="addidx"><span class="i i-plus"></span>Índice</button></div>
      <table class="dtable"><thead><tr><th>Nombre</th><th>Columnas (separadas por coma)</th><th>Único</th><th></th></tr></thead><tbody class="d-idx"></tbody></table>
    </div>
    ${isNew ? `<div class="dsec"><div class="dsec-head">Claves foráneas <span class="flex"></span><button class="btn ghost" data-a="addfk"><span class="i i-plus"></span>Clave foránea</button></div>
      <table class="dtable"><thead><tr><th>Columna</th><th>Tabla referenciada</th><th>Columna referenciada</th><th></th></tr></thead><tbody class="d-fks"></tbody></table>
      <datalist id="dtables-${connId}">${tableNames.map((t) => `<option value="${esc(t)}">`).join('')}</datalist></div>` : ''}
    <div class="dsec"><div class="dsec-head">SQL que se ejecutará</div><pre class="d-sql"></pre><div class="d-warn"></div></div>
  </div>`);
  $('.d-name', body).value = tname;

  const sqlOut = () => {
    tname = $('.d-name', body).value.trim();
    const warnings = [];
    let sql = '';
    if (isNew) {
      if (!tname) return { sql: '-- Escribe el nombre de la tabla', warnings, empty: true };
      sql = ddlgen.createTable(engine, {
        schema, name: tname,
        columns: cols.filter((c) => c.name.trim()),
        indexes: idx.filter((i) => i.name && i.columns),
        fks: fks.filter((f) => f.column && f.refName && f.refColumn).map((f) => ({ columns: [f.column], refName: f.refName, refColumns: [f.refColumn] })),
      });
    } else {
      const r = ddlgen.alterTable(engine, {
        schema, name: table, original: meta.columns, columns: cols.filter((c) => c.name.trim()),
        origIndexes: meta.indexes, indexes: idx.filter((i) => i.name && i.columns), origFks: meta.fks,
      });
      sql = r.statements.join('\n');
      warnings.push(...r.warnings);
      if (tname && tname !== table) sql += (sql ? '\n' : '') + renameTableSql(engine, schema, table, tname);
      if (!sql) return { sql: '-- Sin cambios', warnings, empty: true };
    }
    return { sql, warnings };
  };

  const refresh = () => {
    const r = sqlOut();
    $('.d-sql', body).textContent = r.sql;
    $('.d-warn', body).innerHTML = r.warnings.map((w) => `<div class="warnline">⚠ ${esc(w)}</div>`).join('');
    run.disabled = !!r.empty;
    toConsole.disabled = !!r.empty;
  };

  const renderCols = () => {
    const tb = $('.d-cols', body);
    tb.innerHTML = '';
    cols.forEach((c, i) => {
      const tr = h(`<tr>
        <td><input type="text" data-k="name" spellcheck="false"></td>
        <td><input type="text" data-k="type" list="dtypes-${connId}" spellcheck="false"></td>
        <td class="c"><input type="checkbox" data-k="nullable"></td>
        <td><input type="text" data-k="default" spellcheck="false"></td>
        <td class="c"><input type="checkbox" data-k="pk"${isNew ? '' : ' disabled'}></td>
        ${isNew ? '<td class="c"><input type="checkbox" data-k="autoInc"></td>' : ''}
        <td class="acts">${isNew ? '<button class="mini" data-m="up" title="Subir">↑</button><button class="mini" data-m="down" title="Bajar">↓</button>' : ''}<button class="mini danger" data-m="del" title="Eliminar columna">✕</button></td>
      </tr>`);
      if (c.orig && c.name !== c.orig) tr.classList.add('changed');
      if (!c.orig && !isNew) tr.classList.add('added');
      for (const inp of $$('input', tr)) {
        const k = inp.dataset.k;
        if (inp.type === 'checkbox') inp.checked = !!c[k]; else inp.value = c[k] ?? '';
        inp.addEventListener('input', () => {
          c[k] = inp.type === 'checkbox' ? inp.checked : inp.value;
          if (k === 'pk' && inp.checked) { c.nullable = false; $('[data-k="nullable"]', tr).checked = false; }
          if (k === 'autoInc' && inp.checked) { c.pk = true; c.nullable = false; renderCols(); }
          refresh();
        });
      }
      $$('[data-m]', tr).forEach((b) => b.addEventListener('click', () => {
        if (b.dataset.m === 'del') cols.splice(i, 1);
        else if (b.dataset.m === 'up' && i > 0) [cols[i - 1], cols[i]] = [cols[i], cols[i - 1]];
        else if (b.dataset.m === 'down' && i < cols.length - 1) [cols[i + 1], cols[i]] = [cols[i], cols[i + 1]];
        renderCols();
        refresh();
      }));
      tb.appendChild(tr);
    });
  };
  const renderIdx = () => {
    const tb = $('.d-idx', body);
    tb.innerHTML = idx.length ? '' : '<tr><td colspan="4" class="muted">Sin índices adicionales</td></tr>';
    idx.forEach((ix, i) => {
      const tr = h(`<tr><td><input type="text" data-k="name" spellcheck="false"></td><td><input type="text" data-k="columns" spellcheck="false"></td>
        <td class="c"><input type="checkbox" data-k="unique"></td><td class="acts"><button class="mini danger" title="Eliminar índice">✕</button></td></tr>`);
      for (const inp of $$('input', tr)) {
        const k = inp.dataset.k;
        if (inp.type === 'checkbox') inp.checked = !!ix[k]; else inp.value = ix[k] ?? '';
        inp.addEventListener('input', () => { ix[k] = inp.type === 'checkbox' ? inp.checked : inp.value; refresh(); });
      }
      $('button', tr).addEventListener('click', () => { idx.splice(i, 1); renderIdx(); refresh(); });
      tb.appendChild(tr);
    });
  };
  const renderFks = () => {
    const tb = $('.d-fks', body);
    if (!tb) return;
    tb.innerHTML = fks.length ? '' : '<tr><td colspan="4" class="muted">Sin claves foráneas</td></tr>';
    fks.forEach((f, i) => {
      const tr = h(`<tr><td><input type="text" data-k="column" spellcheck="false"></td><td><input type="text" data-k="refName" list="dtables-${connId}" spellcheck="false"></td>
        <td><input type="text" data-k="refColumn" spellcheck="false" placeholder="id"></td><td class="acts"><button class="mini danger">✕</button></td></tr>`);
      for (const inp of $$('input', tr)) {
        inp.value = f[inp.dataset.k] || '';
        inp.addEventListener('input', () => { f[inp.dataset.k] = inp.value.trim(); refresh(); });
      }
      $('button', tr).addEventListener('click', () => { fks.splice(i, 1); renderFks(); refresh(); });
      tb.appendChild(tr);
    });
  };

  $('[data-a="addcol"]', body).addEventListener('click', () => {
    cols.push({ name: `columna_${cols.length + 1}`, type: ddlgen.TYPES[engine][engine === 'sqlite' ? 3 : 0], nullable: true, default: '' });
    renderCols(); refresh();
    const last = $$('.d-cols tr', body).pop();
    if (last) { const i = $('input', last); i.focus(); i.select(); }
  });
  $('[data-a="addidx"]', body).addEventListener('click', () => { idx.push({ name: `ix_${tname || 'tabla'}_${idx.length + 1}`, columns: '', unique: false }); renderIdx(); refresh(); });
  const addFk = $('[data-a="addfk"]', body);
  if (addFk) addFk.addEventListener('click', () => { fks.push({ column: '', refName: '', refColumn: 'id' }); renderFks(); refresh(); });
  $('.d-name', body).addEventListener('input', refresh);

  const toConsole = h('<button class="btn">Abrir en consola</button>');
  const cancel = h('<button class="btn">Cancelar</button>');
  const run = h(`<button class="btn primary">${isNew ? 'Crear tabla' : 'Aplicar cambios'}</button>`);
  const m = openModal({ title: isNew ? `Nueva tabla en ${schema || connById(connId).name}` : `Modificar tabla ${table}`, body, foot: [toConsole, h('<span class="flex"></span>'), cancel, run], cls: 'xwide' });
  renderCols(); renderIdx(); renderFks(); refresh();
  setTimeout(() => (isNew ? $('.d-name', body) : $('.d-cols input', body)).focus(), 0);

  cancel.addEventListener('click', m.close);
  toConsole.addEventListener('click', () => { const r = sqlOut(); m.close(); openConsole(connId, r.sql + '\n'); });
  run.addEventListener('click', async () => {
    const r = sqlOut();
    if (r.empty) return;
    if (!isNew && /DROP COLUMN/i.test(r.sql) && !(await confirmDialog('Borrar columnas', 'Los cambios incluyen borrar columnas: sus datos se perderán.\n¿Continuar?', { okLabel: 'Aplicar', danger: true }))) return;
    run.disabled = true;
    run.textContent = 'Ejecutando…';
    try {
      const res = await call('db:query', connId, r.sql, { confirmed: true });
      const err = res.items.find((x) => x.error);
      if (err) throw new Error(err.error + (res.items.length > 1 ? `\n(en: ${err.sql.slice(0, 120)})` : ''));
      m.close();
      toast(isNew ? `Tabla «${tname}» creada` : `Tabla «${tname || table}» modificada`, 'ok');
      refreshAfterDdl(connId, schema, tname || table);
    } catch (e) {
      toast(e.message, 'er');
      run.disabled = false;
      run.textContent = isNew ? 'Crear tabla' : 'Aplicar cambios';
    }
  });
}

window.openTableDesigner = openTableDesigner;
window.refreshAfterDdl = refreshAfterDdl;
