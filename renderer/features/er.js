/* global window, document, getComputedStyle, Image, XMLSerializer, state, call, $, $$, h, esc, uid, toast, connById,
   ensureConnected, addTab, openTableTab, activateTab */
'use strict';

/* =====================================================================
 * Diagrama entidad-relación
 * ===================================================================== */
const ER = { headH: 30, rowH: 22, padX: 12, charW: 7.2, gapX: 110, gapY: 34 };

function erSize(t, keysOnly) {
  const cols = erCols(t, keysOnly);
  const textW = Math.max(t.name.length * 8 + 30, ...cols.map((c) => (c.name.length + Math.min(22, (c.type || '').length)) * ER.charW + 54));
  return { w: Math.min(380, Math.max(170, textW)), h: ER.headH + Math.max(1, cols.length) * ER.rowH + 6 };
}

function erCols(t, keysOnly) {
  const fkCols = new Set(t.fks.flatMap((f) => String(f.column).split(/,\s*/)));
  const cols = t.columns.map((c) => ({ ...c, pk: t.pk.includes(c.name), fk: fkCols.has(c.name) }));
  return keysOnly ? cols.filter((c) => c.pk || c.fk) : cols;
}

/** Disposición por capas: las tablas referenciadas a la izquierda, las que las referencian a la derecha. */
function erLayout(model, keysOnly) {
  const tables = model.tables;
  const byName = new Map(tables.map((t) => [t.name, t]));
  const refs = new Map(tables.map((t) => [t.name, [...new Set(t.fks.filter((f) => (f.refSchema || model.schema) === model.schema && byName.has(f.refName) && f.refName !== t.name).map((f) => f.refName))]]));
  const referenced = new Set([...refs.values()].flat());
  const connected = tables.filter((t) => refs.get(t.name).length || referenced.has(t.name));
  const isolated = tables.filter((t) => !refs.get(t.name).length && !referenced.has(t.name));
  const level = new Map();
  const visiting = new Set();
  const lvl = (name) => {
    if (level.has(name)) return level.get(name);
    if (visiting.has(name)) return 0;
    visiting.add(name);
    const r = refs.get(name);
    const v = r.length ? 1 + Math.max(...r.map(lvl)) : 0;
    visiting.delete(name);
    level.set(name, v);
    return v;
  };
  connected.forEach((t) => lvl(t.name));
  const layers = [];
  for (const t of connected) (layers[level.get(t.name)] = layers[level.get(t.name)] || []).push(t);
  const pos = new Map();
  let x = 40;
  let maxY = 40;
  layers.forEach((layer, li) => {
    if (!layer) return;
    // Ordenar por baricentro de las tablas referenciadas (menos cruces)
    if (li > 0) {
      layer.sort((a, b) => {
        const bc = (t) => { const ys = refs.get(t.name).map((n) => pos.get(n)).filter(Boolean).map((p) => p.y + p.h / 2); return ys.length ? ys.reduce((s, v) => s + v, 0) / ys.length : 1e9; };
        return bc(a) - bc(b);
      });
    } else {
      const deg = (t) => tables.filter((o) => refs.get(o.name).includes(t.name)).length;
      layer.sort((a, b) => deg(b) - deg(a));
    }
    let y = 40;
    let w = 0;
    for (const t of layer) {
      const s = erSize(t, keysOnly);
      pos.set(t.name, { x, y, ...s });
      y += s.h + ER.gapY;
      w = Math.max(w, s.w);
    }
    maxY = Math.max(maxY, y);
    x += w + ER.gapX;
  });
  // Tablas sin relaciones: cuadrícula debajo
  if (isolated.length) {
    let ix = 40;
    let iy = connected.length ? maxY + 40 : 40;
    let rowH = 0;
    const maxW = Math.max(1100, x);
    for (const t of isolated.sort((a, b) => a.name.localeCompare(b.name))) {
      const s = erSize(t, keysOnly);
      if (ix + s.w > maxW && ix > 40) { ix = 40; iy += rowH + ER.gapY; rowH = 0; }
      pos.set(t.name, { x: ix, y: iy, ...s });
      ix += s.w + 40;
      rowH = Math.max(rowH, s.h);
    }
  }
  return pos;
}

function erPalette() {
  const cs = getComputedStyle(document.documentElement);
  const v = (n) => cs.getPropertyValue(n).trim();
  return { bg: v('--bg'), box: v('--bg2'), head: v('--bg3'), line: v('--line2'), fg: v('--fg'), fg2: v('--fg2'), fg3: v('--fg3'), accent: v('--accent'), pk: '#e0b84c', fk: '#d08a5b' };
}

async function openErDiagram(connId, schema) {
  const existing = state.tabs.find((t) => t.type === 'er' && t.connId === connId && t.schema === schema);
  if (existing) { activateTab(existing.id); return; }
  const c = connById(connId);
  const tab = { id: uid(), type: 'er', connId, schema, title: `ER · ${schema || c.name}`, tooltip: `Diagrama entidad-relación · ${c.name} · ${schema}`, zoom: 1, keysOnly: false };
  tab.el = h(`<div class="tabpane er-pane">
    <div class="pane-toolbar">
      <button class="ibtn" data-a="reload" title="Recargar"><span class="i i-refresh"></span></button>
      <span class="sep"></span>
      <button class="ibtn" data-a="zout" title="Alejar"><span class="i i-minus"></span></button>
      <span class="zoominfo">100%</span>
      <button class="ibtn" data-a="zin" title="Acercar"><span class="i i-plus"></span></button>
      <button class="btn ghost" data-a="fit" title="Ajustar a la ventana">Ajustar</button>
      <button class="btn ghost" data-a="relayout" title="Reorganizar automáticamente">Reorganizar</button>
      <label class="chk"><input type="checkbox" class="keys-only"> Solo claves</label>
      <span class="sep"></span>
      <input class="er-search" placeholder="Buscar tabla…" spellcheck="false">
      <span class="flex"></span>
      <span class="er-info"></span>
      <button class="btn ghost" data-a="svg"><span class="i i-export"></span>SVG</button>
      <button class="btn ghost" data-a="png"><span class="i i-export"></span>PNG</button>
    </div>
    <div class="er-canvas"><div class="er-loading"><span class="spinner"></span> Leyendo el esquema…</div></div>
    <div class="pane-footer"><span>Arrastra las tablas para moverlas · arrastra el fondo para desplazarte · Ctrl+rueda para zoom · doble clic en una tabla para abrir sus datos</span></div>
  </div>`);
  addTab(tab);
  const canvas = $('.er-canvas', tab.el);
  const $t = (s) => $(s, tab.el);

  const load = async () => {
    canvas.innerHTML = '<div class="er-loading"><span class="spinner"></span> Leyendo el esquema…</div>';
    try {
      await ensureConnected(connId);
      tab.model = await call('db:schemaModel', connId, schema);
      tab.pos = erLayout(tab.model, tab.keysOnly);
      draw();
      fit();
      const rels = tab.model.tables.reduce((a, t) => a + t.fks.length, 0);
      $t('.er-info').textContent = `${tab.model.tables.length} tablas · ${rels} relaciones${tab.model.truncated ? ' · (limitado a 300 tablas)' : ''}`;
    } catch (e) {
      canvas.innerHTML = `<div class="er-loading err">✗ ${esc(e.message)}</div>`;
    }
  };

  const draw = () => {
    const P = erPalette();
    tab.palette = P;
    const model = tab.model;
    let W = 0;
    let H = 0;
    for (const p of tab.pos.values()) { W = Math.max(W, p.x + p.w + 60); H = Math.max(H, p.y + p.h + 60); }
    tab.W = W; tab.H = H;
    const parts = [];
    parts.push(`<svg xmlns="http://www.w3.org/2000/svg" class="er-svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="Inter, Segoe UI, system-ui, sans-serif">`);
    parts.push(`<defs>
      <marker id="many-${tab.id}" viewBox="0 0 12 12" refX="0" refY="6" markerWidth="12" markerHeight="12" orient="auto" markerUnits="userSpaceOnUse"><path d="M0,1 L11,6 M0,6 L11,6 M0,11 L11,6" stroke="${P.fg2}" stroke-width="1.4" fill="none"/></marker>
      <marker id="one-${tab.id}" viewBox="0 0 12 12" refX="12" refY="6" markerWidth="12" markerHeight="12" orient="auto" markerUnits="userSpaceOnUse"><path d="M8,1 L8,11 M4,1 L4,11" stroke="${P.fg2}" stroke-width="1.4"/></marker>
    </defs>`);
    parts.push(`<rect width="${W}" height="${H}" fill="${P.bg}"/>`);
    parts.push('<g class="er-edges">');
    for (const t of model.tables) {
      const a = tab.pos.get(t.name);
      for (const f of t.fks) {
        const b = tab.pos.get(f.refName);
        if (!a || !b || (f.refSchema && f.refSchema !== model.schema)) continue;
        parts.push(`<path class="er-edge" data-from="${esc(t.name)}" data-to="${esc(f.refName)}" data-col="${esc(String(f.column).split(/,\s*/)[0])}" data-refcol="${esc(String(f.refColumn).split(/,\s*/)[0])}" stroke="${P.fg3}" stroke-width="1.4" fill="none" marker-start="url(#many-${tab.id})" marker-end="url(#one-${tab.id})"><title>${esc(`${t.name}.${f.column} → ${f.refName}.${f.refColumn}`)}</title></path>`);
      }
    }
    parts.push('</g><g class="er-tables">');
    for (const t of model.tables) {
      const p = tab.pos.get(t.name);
      const cols = erCols(t, tab.keysOnly);
      parts.push(`<g class="er-table" data-t="${esc(t.name)}" transform="translate(${p.x},${p.y})">
        <rect class="er-box" width="${p.w}" height="${p.h}" rx="7" fill="${P.box}" stroke="${P.line}"/>
        <path d="M0,7 a7,7 0 0 1 7,-7 h${p.w - 14} a7,7 0 0 1 7,7 v${ER.headH - 7} h-${p.w} z" fill="${P.head}"/>
        <rect width="${p.w}" height="3" rx="1.5" fill="${P.accent}"/>
        <text x="${ER.padX}" y="20" fill="${P.fg}" font-size="13" font-weight="600">${esc(t.name)}</text>
        <line x1="0" y1="${ER.headH}" x2="${p.w}" y2="${ER.headH}" stroke="${P.line}"/>`);
      cols.forEach((c, i) => {
        const y = ER.headH + 4 + i * ER.rowH;
        const icon = c.pk ? `<text x="${ER.padX}" y="${y + 15}" fill="${P.pk}" font-size="11">🔑</text>` : c.fk ? `<text x="${ER.padX}" y="${y + 15}" fill="${P.fk}" font-size="12" font-weight="700">↗</text>` : '';
        const type = (c.type || '').length > 22 ? c.type.slice(0, 21) + '…' : (c.type || '');
        parts.push(`${icon}<text x="${ER.padX + 18}" y="${y + 15}" fill="${c.pk ? P.fg : P.fg2}" font-size="12"${c.pk ? ' font-weight="600"' : ''}>${esc(c.name)}${c.nullable === false && !c.pk ? '' : ''}</text>
          <text x="${p.w - ER.padX}" y="${y + 15}" fill="${P.fg3}" font-size="11" text-anchor="end" font-family="JetBrains Mono, Consolas, monospace">${esc(type)}</text>`);
      });
      if (!cols.length) parts.push(`<text x="${ER.padX}" y="${ER.headH + 18}" fill="${P.fg3}" font-size="11" font-style="italic">(sin columnas clave)</text>`);
      parts.push('</g>');
    }
    parts.push('</g></svg>');
    canvas.innerHTML = `<div class="er-stage">${parts.join('')}</div>`;
    tab.svg = $('svg', canvas);
    tab.stage = $('.er-stage', canvas);
    updateEdges();
    applyZoom();
    bindTables();
  };

  const colY = (tname, col, keysOnly) => {
    const t = tab.model.tables.find((x) => x.name === tname);
    const p = tab.pos.get(tname);
    const cols = erCols(t, keysOnly);
    const i = cols.findIndex((c) => c.name === col);
    return p.y + (i >= 0 ? ER.headH + 4 + i * ER.rowH + ER.rowH / 2 : ER.headH / 2);
  };

  const updateEdges = () => {
    for (const e of $$('.er-edge', tab.svg)) {
      const a = tab.pos.get(e.dataset.from);
      const b = tab.pos.get(e.dataset.to);
      const y1 = colY(e.dataset.from, e.dataset.col, tab.keysOnly);
      const y2 = colY(e.dataset.to, e.dataset.refcol, tab.keysOnly);
      let x1; let x2; let c1; let c2;
      if (a.x >= b.x + b.w) { x1 = a.x; x2 = b.x + b.w; c1 = x1 - 50; c2 = x2 + 50; }
      else if (a.x + a.w <= b.x) { x1 = a.x + a.w; x2 = b.x; c1 = x1 + 50; c2 = x2 - 50; }
      else { x1 = a.x + a.w; x2 = b.x + b.w; c1 = Math.max(x1, x2) + 60; c2 = c1; }
      e.setAttribute('d', `M${x1},${y1} C${c1},${y1} ${c2},${y2} ${x2},${y2}`);
    }
  };

  const applyZoom = () => {
    if (!tab.svg) return;
    tab.svg.style.width = `${tab.W * tab.zoom}px`;
    tab.svg.style.height = `${tab.H * tab.zoom}px`;
    $t('.zoominfo').textContent = `${Math.round(tab.zoom * 100)}%`;
  };
  const fit = () => {
    if (!tab.W) return;
    const z = Math.min(1.2, Math.max(0.15, Math.min((canvas.clientWidth - 20) / tab.W, (canvas.clientHeight - 20) / tab.H)));
    tab.zoom = z;
    applyZoom();
  };
  const zoomBy = (f, cx, cy) => {
    const old = tab.zoom;
    tab.zoom = Math.min(3, Math.max(0.1, tab.zoom * f));
    const rect = canvas.getBoundingClientRect();
    const px = (cx ?? rect.width / 2) + canvas.scrollLeft;
    const py = (cy ?? rect.height / 2) + canvas.scrollTop;
    applyZoom();
    canvas.scrollLeft = (px * tab.zoom) / old - (cx ?? rect.width / 2);
    canvas.scrollTop = (py * tab.zoom) / old - (cy ?? rect.height / 2);
  };

  const bindTables = () => {
    for (const g of $$('.er-table', tab.svg)) {
      const name = g.dataset.t;
      g.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        e.stopPropagation();
        const p = tab.pos.get(name);
        const sx = e.clientX; const sy = e.clientY; const ox = p.x; const oy = p.y;
        g.parentNode.appendChild(g);
        const move = (ev) => {
          p.x = Math.max(0, ox + (ev.clientX - sx) / tab.zoom);
          p.y = Math.max(0, oy + (ev.clientY - sy) / tab.zoom);
          g.setAttribute('transform', `translate(${p.x},${p.y})`);
          updateEdges();
        };
        const up = () => {
          window.removeEventListener('mousemove', move);
          window.removeEventListener('mouseup', up);
          let W = 0; let H = 0;
          for (const q of tab.pos.values()) { W = Math.max(W, q.x + q.w + 60); H = Math.max(H, q.y + q.h + 60); }
          if (W > tab.W || H > tab.H) { tab.W = Math.max(W, tab.W); tab.H = Math.max(H, tab.H); tab.svg.setAttribute('viewBox', `0 0 ${tab.W} ${tab.H}`); tab.svg.setAttribute('width', tab.W); tab.svg.setAttribute('height', tab.H); $('rect', tab.svg).setAttribute('width', tab.W); $('rect', tab.svg).setAttribute('height', tab.H); applyZoom(); }
        };
        window.addEventListener('mousemove', move);
        window.addEventListener('mouseup', up);
      });
      g.addEventListener('mouseenter', () => highlight(name));
      g.addEventListener('mouseleave', () => highlight(null));
      g.addEventListener('dblclick', () => openTableTab(connId, schema, name, 'table'));
    }
  };
  const highlight = (name) => {
    for (const e of $$('.er-edge', tab.svg)) {
      const on = name && (e.dataset.from === name || e.dataset.to === name);
      e.setAttribute('stroke', on ? tab.palette.accent : tab.palette.fg3);
      e.setAttribute('stroke-width', on ? '2.4' : '1.4');
      e.style.opacity = name && !on ? '0.25' : '1';
    }
  };

  // Desplazar arrastrando el fondo y zoom con Ctrl+rueda
  canvas.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || e.target.closest('.er-table')) return;
    const sx = e.clientX; const sy = e.clientY; const ox = canvas.scrollLeft; const oy = canvas.scrollTop;
    canvas.classList.add('panning');
    const move = (ev) => { canvas.scrollLeft = ox - (ev.clientX - sx); canvas.scrollTop = oy - (ev.clientY - sy); };
    const up = () => { canvas.classList.remove('panning'); window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  });
  canvas.addEventListener('wheel', (e) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    const r = canvas.getBoundingClientRect();
    zoomBy(e.deltaY < 0 ? 1.12 : 1 / 1.12, e.clientX - r.left, e.clientY - r.top);
  }, { passive: false });

  const exportSvg = () => new XMLSerializer().serializeToString(tab.svg).replace(/ style="[^"]*"/, '');
  const act = {
    reload: load,
    zin: () => zoomBy(1.2),
    zout: () => zoomBy(1 / 1.2),
    fit,
    relayout: () => { tab.pos = erLayout(tab.model, tab.keysOnly); draw(); fit(); },
    svg: async () => {
      const p = await call('file:save', { defaultName: `ER-${schema || 'esquema'}.svg`, content: exportSvg(), filters: [{ name: 'SVG', extensions: ['svg'] }] });
      if (p) toast(`Diagrama guardado en\n${p}`, 'ok');
    },
    png: () => {
      const img = new Image();
      img.onload = async () => {
        const scale = 2;
        const cv = document.createElement('canvas');
        cv.width = tab.W * scale; cv.height = tab.H * scale;
        const ctx = cv.getContext('2d');
        ctx.scale(scale, scale);
        ctx.drawImage(img, 0, 0);
        const p = await call('file:save', { defaultName: `ER-${schema || 'esquema'}.png`, dataUrl: cv.toDataURL('image/png'), filters: [{ name: 'PNG', extensions: ['png'] }] });
        if (p) toast(`Imagen guardada en\n${p}`, 'ok');
      };
      img.onerror = () => toast('No se pudo generar la imagen.', 'er');
      img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(exportSvg());
    },
  };
  $$('[data-a]', tab.el).forEach((b) => b.addEventListener('click', () => act[b.dataset.a] && act[b.dataset.a]()));
  $t('.keys-only').addEventListener('change', (e) => {
    tab.keysOnly = e.target.checked;
    for (const t of tab.model.tables) { const p = tab.pos.get(t.name); Object.assign(p, erSize(t, tab.keysOnly)); }
    draw();
  });
  $t('.er-search').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const q = e.target.value.trim().toLowerCase();
    const t = tab.model && tab.model.tables.find((x) => x.name.toLowerCase().includes(q));
    if (!t) { toast('No se encontró la tabla', ''); return; }
    const p = tab.pos.get(t.name);
    canvas.scrollLeft = p.x * tab.zoom - canvas.clientWidth / 2 + (p.w * tab.zoom) / 2;
    canvas.scrollTop = p.y * tab.zoom - canvas.clientHeight / 2 + (p.h * tab.zoom) / 2;
    const g = $(`.er-table[data-t="${CSS.escape(t.name)}"] .er-box`, tab.svg);
    if (g) { g.setAttribute('stroke', tab.palette.accent); g.setAttribute('stroke-width', '3'); setTimeout(() => { g.setAttribute('stroke', tab.palette.line); g.setAttribute('stroke-width', '1'); }, 1500); }
    highlight(t.name);
  });
  tab.onThemeChange = () => { if (tab.model) draw(); };
  load();
}

window.openErDiagram = openErDiagram;
