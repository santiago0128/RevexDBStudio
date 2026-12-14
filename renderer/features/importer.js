/* global window, document, ddlgen, state, call, $, $$, h, esc, toast, openModal, connById, dialectOf, ensureConnected,
   loadCompletion, refreshAfterDdl */
'use strict';

/* =====================================================================
 * Importar CSV / TSV / Excel / ODS a una tabla existente o nueva
 * ===================================================================== */
const normName = (s) => String(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');

async function openImportDialog(connId, schema, table, onDone) {
  const engine = dialectOf(connId);
  const isDoc = engine === 'mongo';
  try { await ensureConnected(connId); } catch (e) { toast(e.message, 'er'); return; }
  if (!state.completion[connId]) await loadCompletion(connId);
  const comp = state.completion[connId];
  const tables = comp ? comp.tables.filter((t) => !schema || t.schema === schema).map((t) => t.name).sort() : [];
  const st = { file: null, mode: table ? 'existing' : (tables.length ? 'existing' : 'new'), table: table || tables[0] || '', newName: '', targetCols: [], mapping: [], newCols: [], decimalComma: false };

  const body = h(`<div class="importer">
    <div class="imp-file"><button class="btn primary" data-a="pick"><span class="i i-import"></span>Elegir archivo…</button>
      <span class="imp-fname muted">CSV, TSV, Excel (.xlsx, .xls) u OpenDocument (.ods). La primera fila debe tener los nombres de las columnas.</span>
      <span class="flex"></span><select class="imp-sheet hidden" title="Hoja"></select></div>
    <div class="imp-body hidden">
      <div class="imp-preview"></div>
      <div class="form">
        <div class="field"><label>Destino</label>
          <div class="radio-group"><label><input type="radio" name="mode" value="existing">${isDoc ? 'Colección existente' : 'Tabla existente'}</label><label><input type="radio" name="mode" value="new">${isDoc ? 'Colección nueva' : 'Tabla nueva'}</label></div></div>
        <div class="field imp-existing"><label>${isDoc ? 'Colección' : 'Tabla'} en ${esc(schema || '')}</label><select class="imp-table">${tables.map((t) => `<option>${esc(t)}</option>`).join('')}</select></div>
        <div class="field imp-new"><label>Nombre de la ${isDoc ? 'colección' : 'tabla'} nueva</label><input type="text" class="imp-newname" spellcheck="false"></div>
      </div>
      <div class="dsec"><div class="dsec-head">Correspondencia de columnas<span class="flex"></span><label class="chk"><input type="checkbox" class="imp-comma"> Convertir coma decimal (3,5 → 3.5)</label></div>
        <div class="imp-map"></div></div>
    </div>
  </div>`);
  const go = h('<button class="btn primary" disabled>Importar</button>');
  const cancel = h('<button class="btn">Cancelar</button>');
  const status = h('<span class="test-result"></span>');
  const m = openModal({ title: `Importar datos · ${connById(connId).name}`, body, foot: [status, h('<span class="flex"></span>'), cancel, go], cls: 'xwide' });
  cancel.addEventListener('click', m.close);
  $$('[name="mode"]', body).forEach((r) => { r.checked = r.value === st.mode; });

  const showFile = (f) => {
    st.file = f;
    $('.imp-fname', body).innerHTML = `<b>${esc(f.fileName)}</b> · ${f.total.toLocaleString()} filas · ${f.columns.length} columnas`;
    $('.imp-fname', body).classList.remove('muted');
    const sheet = $('.imp-sheet', body);
    sheet.classList.toggle('hidden', f.sheets.length < 2);
    sheet.innerHTML = f.sheets.map((s) => `<option${s === f.sheet ? ' selected' : ''}>${esc(s)}</option>`).join('');
    $('.imp-body', body).classList.remove('hidden');
    const prev = f.preview.slice(0, 8);
    $('.imp-preview', body).innerHTML = `<table class="ptable"><thead><tr>${f.columns.map((c, i) => `<th>${esc(c)}<span class="ty">${esc(f.types[i].type)}</span></th>`).join('')}</tr></thead>
      <tbody>${prev.map((r) => `<tr>${r.map((v) => `<td${v === null ? ' class="null"' : ''}>${esc(v === null ? 'NULL' : String(v).slice(0, 80))}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
    st.decimalComma = f.preview.some((r) => r.some((v) => typeof v === 'string' && /^-?\d+,\d+$/.test(v)));
    $('.imp-comma', body).checked = st.decimalComma;
    if (!st.newName) {
      st.newName = normName(f.fileName.replace(/\.[^.]+$/, '')) || 'importado';
      $('.imp-newname', body).value = st.newName;
    }
    st.newCols = f.columns.map((c, i) => ({ include: true, source: i, name: normName(c) || `col_${i + 1}`, type: isDoc ? '' : ddlgen.typeFor(engine, f.types[i].type, f.types[i].maxLen) }));
    buildMapping();
  };

  const buildMapping = async () => {
    const box = $('.imp-map', body);
    $$('.imp-existing', body).forEach((x) => x.classList.toggle('hidden', st.mode !== 'existing'));
    $$('.imp-new', body).forEach((x) => x.classList.toggle('hidden', st.mode !== 'new'));
    if (!st.file) return;
    if (st.mode === 'new' || isDoc) {
      box.innerHTML = `<table class="dtable"><thead><tr><th>Importar</th><th>Columna del archivo</th><th>${isDoc ? 'Campo' : 'Columna destino'}</th>${isDoc ? '' : '<th>Tipo</th>'}</tr></thead><tbody></tbody></table>
        ${isDoc ? '' : `<datalist id="imp-types">${ddlgen.TYPES[engine].map((t) => `<option value="${esc(t)}">`).join('')}</datalist>`}`;
      const tb = $('tbody', box);
      st.newCols.forEach((c) => {
        const tr = h(`<tr><td class="c"><input type="checkbox" data-k="include"></td><td>${esc(st.file.columns[c.source])}</td>
          <td><input type="text" data-k="name" spellcheck="false"></td>${isDoc ? '' : '<td><input type="text" data-k="type" list="imp-types" spellcheck="false"></td>'}</tr>`);
        for (const inp of $$('input', tr)) {
          if (inp.type === 'checkbox') inp.checked = c.include; else inp.value = c[inp.dataset.k];
          inp.addEventListener('input', () => { c[inp.dataset.k] = inp.type === 'checkbox' ? inp.checked : inp.value.trim(); validate(); });
        }
        tb.appendChild(tr);
      });
      validate();
      return;
    }
    // Tabla existente: elegir qué columna del archivo va en cada columna de la tabla
    box.innerHTML = '<div class="muted">Leyendo columnas…</div>';
    try {
      const meta = await call('db:tableMeta', connId, schema, st.table);
      st.targetCols = meta.columns;
      const byNorm = new Map(st.file.columns.map((c, i) => [normName(c), i]));
      st.mapping = meta.columns.map((c) => ({ target: c.name, source: byNorm.has(normName(c.name)) ? byNorm.get(normName(c.name)) : -1, type: c.type, auto: /nextval|identity|auto_increment/i.test(`${c.default || ''} ${c.type || ''}`) }));
      box.innerHTML = `<table class="dtable"><thead><tr><th>Columna de la tabla</th><th>Tipo</th><th>Tomar de la columna del archivo</th></tr></thead><tbody></tbody></table>`;
      const tb = $('tbody', box);
      st.mapping.forEach((mp) => {
        const tr = h(`<tr><td>${esc(mp.target)}${mp.auto ? ' <span class="muted">(automática)</span>' : ''}</td><td class="muted">${esc(mp.type || '')}</td>
          <td><select><option value="-1">— no importar (valor por defecto) —</option>${st.file.columns.map((c, i) => `<option value="${i}">${esc(c)}</option>`).join('')}</select></td></tr>`);
        const sel = $('select', tr);
        sel.value = String(mp.source);
        sel.addEventListener('change', () => { mp.source = Number(sel.value); validate(); });
        tb.appendChild(tr);
      });
      validate();
    } catch (e) { box.innerHTML = `<div class="err">✗ ${esc(e.message)}</div>`; }
  };

  const validate = () => {
    let ok = !!st.file;
    let msg = '';
    if (ok && (st.mode === 'new' || isDoc)) {
      const inc = st.newCols.filter((c) => c.include);
      const names = inc.map((c) => c.name);
      if (st.mode === 'new' && !st.newName.trim()) { ok = false; msg = 'Escribe el nombre de la tabla nueva.'; }
      else if (!inc.length) { ok = false; msg = 'Selecciona al menos una columna.'; }
      else if (names.some((n) => !n)) { ok = false; msg = 'Todas las columnas necesitan nombre.'; }
      else if (new Set(names).size !== names.length) { ok = false; msg = 'Hay nombres de columna repetidos.'; }
    } else if (ok) {
      const used = st.mapping.filter((mp) => mp.source >= 0);
      if (!used.length) { ok = false; msg = 'Asigna al menos una columna del archivo.'; }
      else msg = `${used.length} de ${st.mapping.length} columnas se llenarán desde el archivo.`;
    }
    go.disabled = !ok;
    status.className = `test-result${ok ? '' : ' er'}`;
    status.textContent = msg;
  };

  $('[data-a="pick"]', body).addEventListener('click', async () => {
    try { const f = await call('import:open'); if (f) showFile(f); } catch (e) { toast('No se pudo leer el archivo: ' + e.message, 'er'); }
  });
  $('.imp-sheet', body).addEventListener('change', async (e) => { try { showFile(await call('import:sheet', st.file.token, e.target.value)); } catch (err) { toast(err.message, 'er'); } });
  $$('[name="mode"]', body).forEach((r) => r.addEventListener('change', () => { st.mode = r.value; buildMapping(); }));
  $('.imp-table', body).value = st.table;
  $('.imp-table', body).addEventListener('change', (e) => { st.table = e.target.value; buildMapping(); });
  $('.imp-newname', body).addEventListener('input', (e) => { st.newName = e.target.value.trim(); validate(); });
  $('.imp-comma', body).addEventListener('change', (e) => { st.decimalComma = e.target.checked; });

  go.addEventListener('click', async () => {
    let target = st.table;
    let mapping;
    let createSql = null;
    if (st.mode === 'new' || isDoc) {
      const inc = st.newCols.filter((c) => c.include);
      mapping = inc.map((c) => ({ source: c.source, target: c.name, decimalComma: st.decimalComma }));
      if (st.mode === 'new') {
        target = st.newName;
        if (!isDoc) createSql = ddlgen.createTable(engine, { schema, name: target, columns: inc.map((c) => ({ name: c.name, type: c.type || 'TEXT', nullable: true })) });
      }
    } else {
      mapping = st.mapping.filter((mp) => mp.source >= 0).map((mp) => ({ source: mp.source, target: mp.target, decimalComma: st.decimalComma }));
    }
    go.disabled = true;
    status.className = 'test-result';
    status.innerHTML = `<span class="spinner" style="display:inline-block;vertical-align:-2px"></span> Importando ${st.file.total.toLocaleString()} filas…`;
    try {
      const r = await call('import:run', connId, { token: st.file.token, schema, table: target, mapping, createSql });
      m.close();
      toast(`Importadas ${r.inserted.toLocaleString()} filas en «${target}»`, 'ok');
      refreshAfterDdl(connId, schema, target);
      if (onDone) onDone();
    } catch (e) {
      status.className = 'test-result er';
      status.textContent = '✗ ' + e.message + (engine !== 'mongo' && engine !== 'clickhouse' ? ' (no se importó nada: se revirtió la transacción)' : '');
      go.disabled = false;
    }
  });
  buildMapping();
}

window.openImportDialog = openImportDialog;
