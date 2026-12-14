/* global state, call, $, $$, h, esc, toast, openModal, connById, capsOf, dialectOf, isSqlConn, statementAtCursor, findParams, askParams,
   substituteParams, ensureConnected, logLine, renderResults, setTxState, setStatus, confirmDialog, flashRange, clearErrorMarkers, markError, loadCompletion */
'use strict';

/* =====================================================================
 * Ejecutar en bucle
 * Repite una consulta hasta un máximo OBLIGATORIO de veces. Se detiene antes si hay un error,
 * si el usuario pulsa Detener o (opcional) cuando la consulta ya no afecta ni devuelve filas,
 * que es lo habitual en borrados o actualizaciones por lotes.
 * ===================================================================== */
const LOOP_MAX = 100000;

function openLoopDialog(tab) {
  if (!tab || tab.type !== 'console' || !tab.editor) return;
  if (tab.running) { toast('Espera a que termine la ejecución en curso.', ''); return; }
  const sel = tab.editor.getSelection();
  const hasSel = sel && !sel.isEmpty();
  const stmt = statementAtCursor(tab);
  const preview = (hasSel ? tab.editor.getModel().getValueInRange(sel) : stmt ? stmt.text : '').trim();
  if (!preview) { toast('Escribe la consulta que quieres repetir.', ''); return; }
  const remembered = tab.loopOpts || {};
  const body = h(`<div class="form loop-form">
    <div class="field full"><label>Qué se repite</label>
      <div class="radio-group">
        <label><input type="radio" name="scope" value="stmt" checked> ${hasSel ? 'La selección' : 'La sentencia bajo el cursor'}</label>
        <label><input type="radio" name="scope" value="script"> Todo el script de la consola</label>
      </div>
      <pre class="d-sql loop-preview"></pre></div>
    <div class="field"><label>Máximo de repeticiones <span class="req">obligatorio</span></label>
      <input type="number" name="max" min="1" max="${LOOP_MAX}" step="1" placeholder="p. ej. 100" required></div>
    <div class="field"><label>Pausa entre repeticiones</label>
      <div class="inline"><input type="number" name="pause" min="0" step="100" value="${Number(remembered.pause) || 0}"> <span class="muted">ms</span></div></div>
    <div class="field full"><label class="chk"><input type="checkbox" name="untilEmpty"${remembered.untilEmpty === false ? '' : ' checked'}> Detener antes cuando ya no afecte ni devuelva ninguna fila</label>
      <div class="hint">Útil para borrar o actualizar por lotes, por ejemplo <code>DELETE … LIMIT 1000</code>. Siempre se detiene si hay un error o si pulsas Detener.</div></div>
    <div class="field full warnline loop-warn hidden"></div>
  </div>`);
  const maxInp = $('[name="max"]', body);
  if (remembered.max) maxInp.value = remembered.max;
  const scopeText = () => ($('[name="scope"]:checked', body).value === 'script' ? tab.editor.getValue() : preview);
  const upd = () => { $('.loop-preview', body).textContent = scopeText().slice(0, 1200); };
  $$('[name="scope"]', body).forEach((r) => r.addEventListener('change', upd));
  upd();
  const go = h('<button class="btn primary">Ejecutar en bucle</button>');
  const cancel = h('<button class="btn">Cancelar</button>');
  const m = openModal({ title: '↻ Ejecutar en bucle', body, foot: [h('<span class="flex"></span>'), cancel, go], cls: 'small' });
  cancel.addEventListener('click', m.close);
  const start = async () => {
    const warn = $('.loop-warn', body);
    const max = Number(maxInp.value);
    if (!maxInp.value.trim() || !Number.isInteger(max) || max < 1 || max > LOOP_MAX) {
      warn.textContent = `Indica el máximo de repeticiones: un número entero entre 1 y ${LOOP_MAX.toLocaleString()}.`;
      warn.classList.remove('hidden');
      maxInp.focus();
      return;
    }
    const pause = Math.max(0, Number($('[name="pause"]', body).value) || 0);
    const untilEmpty = $('[name="untilEmpty"]', body).checked;
    let text = scopeText();
    tab.loopOpts = { max, pause, untilEmpty };
    m.close();
    // Los parámetros :nombre se piden una vez y valen para todas las repeticiones
    if (isSqlConn(tab.connId)) {
      const params = findParams(text, dialectOf(tab.connId));
      if (params.length) {
        const values = await askParams(params);
        if (!values) return;
        text = substituteParams(text, dialectOf(tab.connId), values);
      }
    }
    runLoop(tab, text, { max, pause, untilEmpty });
  };
  go.addEventListener('click', start);
  maxInp.addEventListener('keydown', (e) => { if (e.key === 'Enter') start(); });
  setTimeout(() => maxInp.focus(), 0);
}

async function runLoop(tab, text, { max, pause, untilEmpty }) {
  const c = connById(tab.connId);
  const maxRows = Math.max(1, Number($('.maxrows', tab.el).value) || state.settings.maxRows);
  const stateEl = $('.run-state', tab.el);
  const short = esc(text.replace(/\s+/g, ' ').slice(0, 140));
  const summary = [];
  let lastResults = [];
  let failed = null;
  let reason = `se alcanzó el máximo (${max.toLocaleString()})`;
  let confirmed = false;
  let total = 0;
  const t0 = performance.now();
  tab.running = true;
  tab.loop = { stop: false, wake: null };
  clearErrorMarkers(tab);
  $$('.pane-toolbar .btn:not(.stop), .pane-toolbar .ibtn', tab.el).forEach((b) => { b.disabled = true; });
  $('[data-a="cancel"]', tab.el).disabled = false; // Detener siempre corta el bucle
  logLine(tab, `<span class="sq">${short}</span>\n<span class="muted">↻ Bucle: hasta ${max.toLocaleString()} repeticiones${pause ? `, pausa de ${pause} ms` : ''}${untilEmpty ? ', hasta que no haya filas' : ''}</span>`);
  try {
    await ensureConnected(tab.connId);
    for (let i = 1; i <= max; i++) {
      if (tab.loop.stop) { reason = 'detenido por ti'; break; }
      stateEl.innerHTML = `<span class="spinner"></span> Bucle: repetición ${i.toLocaleString()} de ${max.toLocaleString()} · ${total.toLocaleString()} filas`;
      const it0 = performance.now();
      const res = await call('db:query', tab.connId, text, {
        maxRows, confirmed, autoCommit: tab.autoCommit !== false, schema: tab.schema || null, quiet: i > 1,
      });
      if ('txActive' in res) setTxState(tab.connId, res.txActive);
      if (res.needsConfirm) {
        // Conexión con confirmación: se confirma una sola vez para todo el bucle
        const list = res.statements.map((x) => '• ' + x.replace(/\s+/g, ' ').slice(0, 200)).join('\n');
        const ok = await confirmDialog(`Confirmar bucle en «${c.name}»`, `Esta conexión pide confirmación antes de modificar datos.\nSe va a ejecutar hasta ${max.toLocaleString()} veces:\n\n${list}`, { okLabel: 'Ejecutar en bucle', danger: true });
        if (!ok) { reason = 'cancelado al confirmar'; logLine(tab, '<span class="muted">Bucle cancelado por el usuario.</span>'); break; }
        confirmed = true;
        i--;
        continue;
      }
      const items = res.items || [];
      const ms = Math.round(performance.now() - it0);
      failed = items.find((x) => x.error) || null;
      const rows = items.reduce((a, x) => a + (x.error ? 0 : x.rows ? (x.total || 0) : (Number(x.affected) || 0)), 0);
      total += rows;
      summary.push([i, rows, ms, failed ? (failed.cancelled ? 'cancelada' : `error: ${failed.error}`) : 'ok']);
      const withRows = items.filter((x) => x.rows && !x.error);
      if (withRows.length) lastResults = withRows;
      if (failed) { reason = failed.cancelled ? 'detenido por ti' : 'hubo un error'; break; }
      if (untilEmpty && rows === 0) { reason = i === 1 ? 'la primera repetición no afectó ninguna fila' : 'ya no quedaban filas'; break; }
      if (pause && i < max) {
        await new Promise((resolve) => { const t = setTimeout(resolve, pause); tab.loop.wake = () => { clearTimeout(t); resolve(); }; });
        tab.loop.wake = null;
      }
    }
  } catch (e) {
    failed = { error: e.message };
    reason = 'hubo un error';
  } finally {
    const secs = ((performance.now() - t0) / 1000).toFixed(1);
    const done = summary.length;
    tab.running = false;
    tab.loop = null;
    $$('.pane-toolbar .btn, .pane-toolbar .ibtn', tab.el).forEach((b) => { b.disabled = false; });
    $('[data-a="cancel"]', tab.el).disabled = true;
    tab.applyCaps();
    const pinned = tab.results.filter((x) => x.pinned);
    const loopRes = {
      label: 'Resumen del bucle', sql: text, columns: ['repetición', 'filas', 'ms', 'estado'],
      rows: summary.slice(-5000), total: summary.length, truncated: summary.length > 5000,
    };
    tab.results = [...pinned, loopRes, ...lastResults];
    tab.activeResult = pinned.length + 1;
    renderResults(tab);
    const okLine = `${failed && !failed.cancelled ? '<span class="er">✗</span>' : '<span class="ok">✓</span>'} Bucle terminado: ${done.toLocaleString()} repetici${done === 1 ? 'ón' : 'ones'} · ${total.toLocaleString()} filas · ${secs} s · <span class="muted">motivo: ${esc(reason)}</span>`;
    logLine(tab, failed && !failed.cancelled ? `${okLine}\n<span class="er">${esc(failed.error)}</span>` : okLine);
    stateEl.innerHTML = failed && !failed.cancelled ? '<span style="color:var(--err)">Error en el bucle</span>' : `${done.toLocaleString()} repeticiones · ${secs} s`;
    setStatus(`Bucle: ${done} repeticiones, ${total} filas`);
    if (failed && !failed.cancelled) {
      toast(`El bucle se detuvo en la repetición ${done}:\n${failed.error}`, 'er');
      if (failed.sql) { tab.lastRun = tab.lastRun || { offset: 0 }; markError(tab, failed); }
    }
    if (/^\s*(create|alter|drop|rename|truncate)\b/im.test(text)) loadCompletion(tab.connId);
    if (state.active === tab.id && tab.editor && !document.querySelector('.backdrop')) tab.editor.focus();
  }
}

/** Detener: corta el bucle (y la consulta en curso si el motor lo permite). */
function stopLoop(tab) {
  if (!tab.loop) return false;
  tab.loop.stop = true;
  if (tab.loop.wake) tab.loop.wake();
  $('.run-state', tab.el).innerHTML = '<span class="spinner"></span> Deteniendo el bucle…';
  if (capsOf(tab.connId).cancel) call('db:cancel', tab.connId).catch(() => {});
  return true;
}

Object.assign(window, { openLoopDialog, stopLoop });
