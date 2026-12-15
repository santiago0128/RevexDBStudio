/* global state, call, $, $$, h, esc, toast, connById, capsOf, dialectOf, isSqlConn, statementAtCursor, ensureConnected,
   loadCompletion, activeTab, openConsole, openSettings, runConsole, copyText, ENGINES, badge, monaco, IS_MAC */
'use strict';

/* =====================================================================
 * Asistente de IA en panel lateral
 * Una conversación por consola. Escribe SQL a partir de una petición, explica la consulta bajo el cursor
 * o propone cómo optimizarla. Solo se envía la estructura de las tablas, nunca sus datos.
 * ===================================================================== */
const AI_MODES = {
  sql: { label: 'Escribir SQL', placeholder: 'Describe la consulta que necesitas' },
  explain: { label: 'Explicar', placeholder: 'Pregunta algo concreto (opcional)' },
  optimize: { label: 'Optimizar', placeholder: 'Indicaciones (opcional)' },
};

const panel = $('#ai-panel');
let aiTab = null;       // consola a la que está ligado el panel
let aiBusy = false;
let aiWidth = Number((state.settings && state.settings.aiWidth) || 400);

panel.innerHTML = `
  <div class="aip-resizer" title="Arrastra para cambiar el ancho"></div>
  <header class="aip-head">
    <span class="ai-spark big"></span>
    <div class="aip-title"><b>Asistente</b><div class="aip-ctx"></div></div>
    <button class="ibtn" data-a="reset" title="Nueva conversación"><span class="i i-refresh"></span></button>
    <button class="ibtn" data-a="close" title="Cerrar (Esc)"><span class="i i-close"></span></button>
  </header>
  <div class="aip-modes" role="tablist">${Object.entries(AI_MODES).map(([k, m]) => `<button role="tab" data-mode="${k}">${m.label}</button>`).join('')}</div>
  <div class="aip-thread"></div>
  <div class="aip-composer">
    <div class="aip-quote hidden"></div>
    <div class="aip-input"><textarea rows="1" spellcheck="true"></textarea><button class="aip-send" title="Enviar (${IS_MAC ? '⌘' : 'Ctrl'}+Enter)"><span class="i i-send"></span></button></div>
    <div class="aip-foot">Solo se envía la estructura de las tablas, nunca sus datos.</div>
  </div>`;

const $p = (s) => $(s, panel);
const thread = $p('.aip-thread');
const input = $p('textarea');

/* ---------- Abrir, cerrar y ligar a la consola activa ---------- */
function isAiOpen() { return !panel.classList.contains('hidden'); }

function openAiPanel(tab) {
  const t = tab && tab.type === 'console' ? tab : activeTab();
  panel.classList.remove('hidden');
  panel.style.width = `${aiWidth}px`;
  syncAiPanel(t);
  setTimeout(() => input.focus(), 30);
}

function closeAiPanel() {
  panel.classList.add('hidden');
  if (aiTab && aiTab.editor && state.active === aiTab.id) aiTab.editor.focus();
}

function toggleAiPanel(tab) { if (isAiOpen()) closeAiPanel(); else openAiPanel(tab); }

/** Liga el panel a la consola activa (cada consola tiene su propia conversación). */
function syncAiPanel(t = activeTab()) {
  if (!isAiOpen()) return;
  if (!t || t.type !== 'console') {
    aiTab = null;
    renderContext();
    thread.innerHTML = `<div class="aip-empty"><div class="aip-orb"></div><h3>Abre una consola</h3>
      <p>El asistente trabaja sobre la consola activa y su conexión.</p>
      ${state.connections.length ? '<button class="btn primary" data-a="console"><span class="i i-console"></span>Abrir consola</button>' : ''}</div>`;
    const b = $('[data-a="console"]', thread);
    if (b) b.addEventListener('click', () => { const c = openConsole(state.lastConnId || state.connections[0].id); if (c) setTimeout(() => syncAiPanel(c), 50); });
    setComposerEnabled(false);
    return;
  }
  aiTab = t;
  if (!t.ai) t.ai = { mode: 'sql', messages: [] };
  setComposerEnabled(true);
  renderContext();
  renderModes();
  renderThread();
  // El esquema se carga en segundo plano para el contexto y las sugerencias
  if (!state.completion[t.connId]) ensureConnected(t.connId).then(() => loadCompletion(t.connId)).then(() => { if (aiTab === t) { renderContext(); if (!t.ai.messages.length) renderThread(); } }).catch(() => {});
}

function setComposerEnabled(on) {
  input.disabled = !on;
  $p('.aip-send').disabled = !on || aiBusy;
  $p('.aip-modes').classList.toggle('hidden', !on);
}

function renderContext() {
  const box = $p('.aip-ctx');
  if (!aiTab) { box.innerHTML = '<span class="muted">Sin consola</span>'; return; }
  const c = connById(aiTab.connId);
  const comp = state.completion[aiTab.connId];
  const schema = aiTab.schema || (comp && comp.defaultSchema) || c.database || '';
  const n = comp ? comp.tables.filter((x) => !schema || x.schema === schema).length : null;
  box.innerHTML = `${badge(c.engine)}<span class="aip-chip" title="Conexión">${esc(c.name)}</span>${schema ? `<span class="aip-chip" title="Esquema">${esc(schema)}</span>` : ''}${n !== null ? `<span class="aip-chip soft">${n} tablas</span>` : ''}`;
}

function renderModes() {
  const mode = aiTab ? aiTab.ai.mode : 'sql';
  $$('.aip-modes button', panel).forEach((b) => { b.classList.toggle('on', b.dataset.mode === mode); b.setAttribute('aria-selected', b.dataset.mode === mode); });
  input.placeholder = AI_MODES[mode].placeholder;
  renderQuote();
}

/** En Explicar y Optimizar se muestra la consulta que se va a enviar (la sentencia bajo el cursor). */
function currentStatement() {
  if (!aiTab || !aiTab.editor) return '';
  const s = statementAtCursor(aiTab);
  return s ? s.text.trim() : '';
}

function renderQuote() {
  const q = $p('.aip-quote');
  const mode = aiTab ? aiTab.ai.mode : 'sql';
  if (mode === 'sql' || !aiTab) { q.classList.add('hidden'); return; }
  const sql = currentStatement();
  q.classList.remove('hidden');
  q.innerHTML = sql
    ? `<span class="aip-quote-label">Consulta bajo el cursor</span><code>${esc(sql.length > 220 ? sql.slice(0, 220) + '…' : sql)}</code>`
    : '<span class="aip-quote-label">Pon el cursor sobre una consulta en la consola.</span>';
}

/* ---------- Conversación ---------- */
function suggestionsFor(t) {
  const comp = state.completion[t.connId];
  const schema = t.schema || (comp && comp.defaultSchema);
  // Solo tablas (las vistas suelen empezar por v_ o vw_ y no aportan como ejemplo)
  const tables = comp ? comp.tables.filter((x) => (!schema || x.schema === schema) && x.kind !== 'view' && !/^(v|vw|view)_/i.test(x.name)) : [];
  // Tablas con más columnas primero: suelen ser las de negocio
  const top = [...tables].sort((a, b) => (b.columns || []).length - (a.columns || []).length).slice(0, 3).map((x) => x.name);
  const out = [];
  if (top[0]) out.push(`Los 20 registros más recientes de ${top[0]}`);
  if (top[1]) out.push(`Cuántos registros hay en ${top[1]} agrupados por estado`);
  if (top[0] && top[1]) out.push(`Une ${top[0]} con ${top[1]} y muestra las columnas principales`);
  out.push('Busca registros duplicados en una tabla');
  return out.slice(0, 4);
}

function renderThread() {
  const t = aiTab;
  thread.innerHTML = '';
  if (!t.ai.messages.length) {
    const c = connById(t.connId);
    const target = t.schema || state.completion[t.connId]?.defaultSchema || c.name;
    const intro = {
      sql: `Describe lo que necesitas y te escribo la consulta para <b>${esc(target)}</b>.`,
      explain: 'Pon el cursor sobre una consulta de la consola y te explico qué hace, paso a paso.',
      optimize: 'Pon el cursor sobre una consulta lenta y te propongo cómo mejorarla, con su plan de ejecución.',
    }[t.ai.mode];
    const empty = h(`<div class="aip-empty"><div class="aip-orb"></div><h3>${t.ai.mode === 'sql' ? '¿Qué quieres consultar?' : AI_MODES[t.ai.mode].label}</h3><p>${intro}</p><div class="aip-sugs"></div></div>`);
    if (t.ai.mode === 'sql') {
      for (const s of suggestionsFor(t)) {
        const b = h(`<button class="aip-sug">${esc(s)}</button>`);
        b.addEventListener('click', () => { input.value = s; autosize(); send(); });
        $('.aip-sugs', empty).appendChild(b);
      }
    } else {
      const b = h(`<button class="btn primary">${t.ai.mode === 'explain' ? 'Explicar la consulta' : 'Optimizar la consulta'}</button>`);
      b.addEventListener('click', () => send());
      $('.aip-sugs', empty).appendChild(b);
    }
    thread.appendChild(empty);
    return;
  }
  for (const m of t.ai.messages) thread.appendChild(renderMessage(m));
  thread.scrollTop = thread.scrollHeight;
}

function renderMessage(m) {
  if (m.role === 'user') {
    return h(`<div class="aip-msg user">${m.sql ? `<div class="aip-msg-sql">${esc(m.sql.length > 300 ? m.sql.slice(0, 300) + '…' : m.sql)}</div>` : ''}${m.text ? `<div>${esc(m.text)}</div>` : ''}<span class="aip-mode-tag">${AI_MODES[m.mode].label}</span></div>`);
  }
  if (m.role === 'pending') {
    return h('<div class="aip-msg ai pending"><div class="aip-think"><span></span><span></span><span></span></div><span class="muted">Pensando…</span></div>');
  }
  if (m.role === 'error') {
    const el = h(`<div class="aip-msg ai error"><b>No se pudo responder.</b><div>${esc(m.text)}</div></div>`);
    if (/clave|api key|key|401|403|sesión|Terminal|No se encontró/i.test(m.text)) {
      const b = h('<button class="btn">Configurar el asistente</button>');
      b.addEventListener('click', () => openSettings());
      el.appendChild(b);
    }
    return el;
  }
  const el = h('<div class="aip-msg ai"></div>');
  // Texto con bloques de código: cada bloque SQL lleva sus acciones
  const parts = String(m.text).split(/```(\w*)\n?([\s\S]*?)```/g);
  for (let i = 0; i < parts.length; i += 3) {
    const prose = parts[i].trim();
    if (prose) {
      el.appendChild(h(`<div class="aip-prose">${esc(prose).replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>').replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\n{2,}/g, '</p><p>').replace(/\n/g, '<br>').replace(/^/, '<p>').replace(/$/, '</p>')}</div>`));
    }
    if (parts[i + 2] !== undefined) el.appendChild(codeBlock(parts[i + 2].trim(), parts[i + 1]));
  }
  return el;
}

function codeBlock(code, lang) {
  const isSql = !lang || /sql/i.test(lang) || (aiTab && dialectOf(aiTab.connId) === 'mongo' && /js|javascript/i.test(lang));
  const box = h(`<div class="aip-code"><pre>${esc(code)}</pre><div class="aip-code-actions"></div></div>`);
  if (window.monaco) {
    const language = aiTab && dialectOf(aiTab.connId) === 'mongo' ? 'javascript' : 'sql';
    monaco.editor.colorize(code, isSql ? language : 'plaintext', { tabSize: 2 }).then((html) => { $('pre', box).innerHTML = html; }).catch(() => {});
  }
  const actions = $('.aip-code-actions', box);
  const add = (label, icon, fn, primary) => {
    const b = h(`<button class="aip-act${primary ? ' primary' : ''}"><span class="i ${icon}"></span>${label}</button>`);
    b.addEventListener('click', fn);
    actions.appendChild(b);
  };
  if (isSql && aiTab) {
    add('Insertar', 'i-plus', () => insertSql(code, false), true);
    add('Ejecutar', 'i-play', () => insertSql(code, true));
  }
  add('Copiar', 'i-copy', () => { copyText(code); toast('Copiado', 'ok', { timeout: 1000 }); });
  return box;
}

/** Inserta el SQL al final de la consola, lo selecciona y (opcional) lo ejecuta. */
function insertSql(code, run) {
  const t = aiTab;
  if (!t || !t.editor) return;
  const ed = t.editor;
  const model = ed.getModel();
  const text = code.trim() + (/[;\s]$/.test(code.trim()) || dialectOf(t.connId) === 'mongo' ? '' : ';');
  const last = model.getLineCount();
  const lastText = model.getLineContent(last);
  const prefix = lastText.trim() ? '\n\n' : (last > 1 && model.getLineContent(last - 1).trim() ? '\n' : '');
  const startLine = last + (prefix.match(/\n/g) || []).length;
  ed.executeEdits('asistente', [{ range: { startLineNumber: last, startColumn: lastText.length + 1, endLineNumber: last, endColumn: lastText.length + 1 }, text: prefix + text }]);
  const end = model.getLineCount();
  const sel = { startLineNumber: startLine, startColumn: 1, endLineNumber: end, endColumn: model.getLineMaxColumn(end) };
  ed.setSelection(sel);
  ed.revealRangeInCenter(sel);
  ed.focus();
  if (run) runConsole(t, false);
}

/* ---------- Enviar ---------- */
async function send() {
  const t = aiTab;
  if (!t || aiBusy) return;
  const mode = t.ai.mode;
  const prompt = input.value.trim();
  const sql = mode === 'sql' ? '' : currentStatement();
  if (mode === 'sql' && !prompt) { input.focus(); return; }
  if (mode !== 'sql' && !sql) { toast('Pon el cursor sobre una consulta en la consola.', ''); return; }
  t.ai.messages.push({ role: 'user', mode, text: prompt, sql });
  t.ai.messages.push({ role: 'pending' });
  input.value = '';
  autosize();
  aiBusy = true;
  setComposerEnabled(true);
  renderThread();
  try {
    if (!state.completion[t.connId]) { await ensureConnected(t.connId); await loadCompletion(t.connId); }
    let plan = null;
    if (mode === 'optimize' && capsOf(t.connId).explain) {
      try { const p = await call('db:explain', t.connId, sql, { analyze: false, schema: t.schema || null }); plan = typeof p.data === 'string' ? p.data : JSON.stringify(p.data).slice(0, 12000); } catch { /* sin plan */ }
    }
    // Las últimas respuestas dan contexto a las preguntas de seguimiento
    const history = t.ai.messages.filter((x) => x.role === 'user' || x.role === 'ai').slice(-7, -1)
      .map((x) => (x.role === 'user' ? `Usuario: ${x.text || ''}${x.sql ? `\n${x.sql}` : ''}` : `Asistente: ${x.text}`)).join('\n\n');
    const r = await call('ai:ask', {
      mode, prompt: history && mode === 'sql' ? `${history}\n\nNueva petición: ${prompt}` : prompt, sql, plan,
      engine: dialectOf(t.connId), schema: state.completion[t.connId],
    });
    t.ai.messages = t.ai.messages.filter((x) => x.role !== 'pending');
    t.ai.messages.push({ role: 'ai', mode, text: r.text, sql: r.sql });
  } catch (e) {
    t.ai.messages = t.ai.messages.filter((x) => x.role !== 'pending');
    t.ai.messages.push({ role: 'error', text: e.message });
  }
  aiBusy = false;
  if (aiTab === t) { setComposerEnabled(true); renderThread(); input.focus(); }
}

/* ---------- Eventos ---------- */
function autosize() { input.style.height = 'auto'; input.style.height = `${Math.min(input.scrollHeight, 160)}px`; }
input.addEventListener('input', autosize);
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey || !e.shiftKey)) { e.preventDefault(); send(); }
  if (e.key === 'Escape') { e.preventDefault(); closeAiPanel(); }
});
$p('.aip-send').addEventListener('click', send);
$p('[data-a="close"]').addEventListener('click', closeAiPanel);
$p('[data-a="reset"]').addEventListener('click', () => { if (aiTab) { aiTab.ai.messages = []; renderThread(); input.focus(); } });
$$('.aip-modes button', panel).forEach((b) => b.addEventListener('click', () => {
  if (!aiTab) return;
  aiTab.ai.mode = b.dataset.mode;
  renderModes();
  if (!aiTab.ai.messages.length) renderThread();
  input.focus();
}));
panel.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeAiPanel(); });
// La cita de la consulta sigue al cursor de la consola
setInterval(() => { if (isAiOpen() && aiTab && aiTab.ai.mode !== 'sql') renderQuote(); }, 800);

// Ancho ajustable arrastrando el borde izquierdo
$p('.aip-resizer').addEventListener('mousedown', (e) => {
  e.preventDefault();
  const x0 = e.clientX; const w0 = panel.offsetWidth;
  const move = (ev) => { aiWidth = Math.max(320, Math.min(720, w0 + (x0 - ev.clientX))); panel.style.width = `${aiWidth}px`; };
  const up = () => {
    document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up);
    state.settings.aiWidth = aiWidth; call('state:patch', { settings: state.settings }).catch(() => {});
  };
  document.addEventListener('mousemove', move); document.addEventListener('mouseup', up);
});

Object.assign(window, { openAiPanel, closeAiPanel, toggleAiPanel, syncAiPanel, isAiOpen });
