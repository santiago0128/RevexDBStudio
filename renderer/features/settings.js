/* global window, document, monaco, state, call, $, h, esc, openModal, toast */
'use strict';

/* =====================================================================
 * Ajustes: tema, tamaños de letra, límites y actualizaciones
 * ===================================================================== */
function applySettings() {
  const s = state.settings;
  document.documentElement.dataset.theme = s.theme === 'light' ? 'light' : 'dark';
  document.documentElement.style.setProperty('--grid-font', `${s.gridFont || 12}px`);
  if (window.monaco && monaco.editor) {
    monaco.editor.setTheme(s.theme === 'light' ? 'dbstudio-light' : 'dbstudio');
    for (const t of state.tabs) {
      if (t.editor) t.editor.updateOptions({ fontSize: s.editorFont, lineHeight: Math.round(s.editorFont * 1.55) });
    }
  }
  for (const t of state.tabs) if (t.onThemeChange) t.onThemeChange();
}

async function openSettings() {
  const s = { ...state.settings };
  let info = {};
  try { info = await call('app:info'); } catch { /* sin datos */ }
  const body = h(`<div class="settings">
    <div class="sgroup"><div class="stitle">Apariencia</div>
      <div class="field"><label>Tema</label>
        <div class="radio-group"><label><input type="radio" name="theme" value="dark">Oscuro</label><label><input type="radio" name="theme" value="light">Claro</label></div></div>
      <div class="form">
        <div class="field"><label>Letra del editor SQL (px)</label><input type="number" name="editorFont" min="10" max="24"></div>
        <div class="field"><label>Letra de la grilla de datos (px)</label><input type="number" name="gridFont" min="10" max="15"></div>
      </div>
    </div>
    <div class="sgroup"><div class="stitle">Datos</div>
      <div class="form">
        <div class="field"><label>Límite de filas por consulta (consolas nuevas)</label><input type="number" name="maxRows" min="1" step="100"></div>
        <div class="field"><label>Filas por página al abrir una tabla</label><select name="pageSize"><option>100</option><option>500</option><option>1000</option><option>5000</option></select></div>
      </div>
    </div>
    <div class="sgroup"><div class="stitle">Actualizaciones automáticas</div>
      <div class="field"><label>URL donde publicas las versiones nuevas</label><input type="text" name="updateUrl" placeholder="Vacío = GitHub (santiago0128/RevexDBStudio · Releases)" spellcheck="false"></div>
      <div class="hint">En esa carpeta web deben estar el instalador nuevo y el archivo <code>latest.yml</code> que se genera al compilar (carpeta <code>dist</code>). La app la revisa al abrirse, descarga la versión nueva en segundo plano y la instala al cerrar. Solo funciona con la versión instalada, no con la portable.</div>
      <div class="row-btns"><button class="btn" data-a="check">Buscar actualizaciones ahora</button><span class="upd-result"></span></div>
    </div>
    ${pinSettingsHtml()}
    ${aiSettingsHtml()}
    <div class="sgroup"><div class="stitle">Editor y conexiones</div>
      <div class="row-btns"><button class="btn" data-a="snippets">Plantillas de código…</button><button class="btn" data-a="cexp">Exportar conexiones…</button><button class="btn" data-a="cimp">Importar conexiones…</button></div>
      <div class="hint">Las conexiones se exportan sin contraseñas, para compartirlas con tu equipo.</div></div>
    <div class="sgroup"><div class="stitle">Acerca de</div>
      <div class="hint">RevexDBStudio ${esc(info.version || '')} · ${info.packaged ? (info.portable ? 'versión portable' : 'versión instalada') : 'modo desarrollo'} · ${esc(info.platform || '')}</div>
    </div>
  </div>`);
  const f = (n) => body.querySelector(`[name="${n}"]`);
  body.querySelectorAll('[name="theme"]').forEach((r) => { r.checked = r.value === (s.theme || 'dark'); });
  for (const k of ['editorFont', 'gridFont', 'maxRows', 'updateUrl']) f(k).value = s[k] ?? '';
  f('pageSize').value = String(s.pageSize || 500);
  f('lockMinutes').value = String(s.lockMinutes || 0);
  fillAiSettings(body);
  body.querySelector('[data-a="snippets"]').addEventListener('click', editSnippets);
  body.querySelector('[data-a="cexp"]').addEventListener('click', exportConnections);
  body.querySelector('[data-a="cimp"]').addEventListener('click', importConnections);
  const read = () => {
    s.theme = body.querySelector('[name="theme"]:checked').value;
    s.editorFont = Math.max(10, Math.min(24, Number(f('editorFont').value) || 13));
    s.gridFont = Math.max(10, Math.min(15, Number(f('gridFont').value) || 12));
    s.maxRows = Math.max(1, Number(f('maxRows').value) || 1000);
    s.pageSize = Number(f('pageSize').value) || 500;
    s.updateUrl = f('updateUrl').value.trim();
  };
  // Vista previa en vivo del tema y tamaños
  body.addEventListener('input', () => { read(); Object.assign(state.settings, s); applySettings(); });
  const original = { ...state.settings };
  const save = h('<button class="btn primary">Guardar</button>');
  const cancel = h('<button class="btn">Cancelar</button>');
  const m = openModal({ title: 'Ajustes', body, foot: [h('<span class="flex"></span>'), cancel, save] });
  cancel.addEventListener('click', () => { Object.assign(state.settings, original); applySettings(); m.close(); });
  save.addEventListener('click', async () => {
    read();
    if (!(await savePinSettings(body))) return;
    await saveAiSettings(body);
    s.lockMinutes = state.settings.lockMinutes;
    s.ai = state.settings.ai;
    Object.assign(state.settings, s);
    applySettings();
    await call('state:patch', { settings: state.settings });
    m.close();
    toast('Ajustes guardados', 'ok', { timeout: 1500 });
  });
  body.querySelector('[data-a="check"]').addEventListener('click', async () => {
    read();
    await call('state:patch', { settings: { ...state.settings, updateUrl: s.updateUrl } });
    const out = body.querySelector('.upd-result');
    out.textContent = 'Buscando…';
    try {
      const r = await call('update:check');
      out.textContent = r.latest && r.latest !== r.current ? `Hay una versión nueva: ${r.latest}. Se está descargando.` : `Tienes la última versión (${r.current}).`;
    } catch (e) { out.textContent = e.message; }
  });
}

async function checkUpdates(manual) {
  try {
    const r = await call('update:check');
    if (manual) toast(r.latest && r.latest !== r.current ? (r.manual ? `Hay una versión nueva (${r.latest}).` : `Descargando la versión ${r.latest}…`) : `Tienes la última versión (${r.current}).`, 'ok', r.manual && r.latest && r.latest !== r.current ? { action: { label: 'Descargar', run: () => call('update:download') } } : undefined);
  } catch (e) { if (manual) toast(e.message, 'er'); }
}

window.api.onUpdate((u) => {
  const el = $('#tb-update');
  const show = (html, cls = '') => { el.className = `tb-update ${cls}`; el.innerHTML = html; };
  switch (u.status) {
    case 'available':
      if (u.manual) {
        show(`Versión ${esc(u.version)} disponible · <a>Descargar</a>`, 'ready');
        el.querySelector('a').addEventListener('click', () => call('update:download').catch((e) => toast(e.message, 'er')));
      } else show(`<span class="spinner"></span> Descargando versión ${esc(u.version)}…`);
      break;
    case 'progress': show(`<span class="spinner"></span> Descargando actualización ${u.percent}%`); break;
    case 'downloaded':
      show(`Versión ${esc(u.version)} lista · <a>Reiniciar e instalar</a>`, 'ready');
      el.querySelector('a').addEventListener('click', () => call('update:install'));
      toast(`La versión ${u.version} está lista. Se instalará al cerrar la aplicación.`, 'ok', { action: { label: 'Reiniciar ahora', run: () => call('update:install') } });
      break;
    case 'error': el.className = 'tb-update hidden'; break;
    default: el.className = 'tb-update hidden';
  }
});

$('#btn-settings').addEventListener('click', openSettings);

window.applySettings = applySettings;
window.openSettings = openSettings;
window.checkUpdates = checkUpdates;
