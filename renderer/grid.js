/* global window, document, ResizeObserver */
'use strict';

/**
 * Grilla de datos virtualizada con edición en línea.
 * - Solo dibuja las filas visibles (miles de filas sin problema).
 * - Edición: doble clic / Enter / F2 / escribir. Enter confirma, Esc cancela, Tab avanza.
 * - Cambios pendientes: celdas modificadas, filas nuevas y filas eliminadas.
 */
(function () {
  const RH = 24;       // alto de fila
  const HEAD = 28;     // alto de cabecera
  const RN_W = 52;     // ancho de la columna de números de fila
  const UNSET = undefined;

  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  function display(v) {
    if (v === null) return 'NULL';
    if (v === UNSET) return '‹default›';
    let s = typeof v === 'string' ? v : String(v);
    if (s.length > 400) s = s.slice(0, 400) + '…';
    return esc(s.replace(/\r?\n/g, ' ↵ '));
  }

  /** Interpreta texto tabulado (Excel / Google Sheets), con celdas entre comillas. Celdas vacías = NULL. */
  function parseTsv(text) {
    const rows = [];
    let row = [];
    let cell = '';
    let i = 0;
    let quoted = false;
    const t = text.replace(/\r\n/g, '\n').replace(/\n$/, '');
    while (i < t.length) {
      const ch = t[i];
      if (quoted) {
        if (ch === '"' && t[i + 1] === '"') { cell += '"'; i += 2; continue; }
        if (ch === '"') { quoted = false; i++; continue; }
        cell += ch; i++; continue;
      }
      if (ch === '"' && cell === '') { quoted = true; i++; continue; }
      if (ch === '\t') { row.push(cell); cell = ''; i++; continue; }
      if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; i++; continue; }
      cell += ch; i++;
    }
    row.push(cell);
    rows.push(row);
    return rows.map((r) => r.map((v) => (v === '' ? null : v)));
  }

  function cmp(a, b) {
    if (a === b) return 0;
    if (a === null || a === UNSET) return -1;
    if (b === null || b === UNSET) return 1;
    if (typeof a === 'number' && typeof b === 'number') return a - b;
    const na = Number(a), nb = Number(b);
    if (a !== '' && b !== '' && !isNaN(na) && !isNaN(nb)) return na - nb;
    return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
  }

  class DataGrid {
    constructor(host, opts = {}) {
      this.host = host;
      this.opts = opts;
      host.classList.add('grid-wrap');
      host.tabIndex = 0;
      host.innerHTML = '<table class="grid"><colgroup></colgroup><thead></thead><tbody></tbody></table><div class="grid-empty hidden"></div>';
      this.table = host.querySelector('table');
      this.colgroup = host.querySelector('colgroup');
      this.thead = host.querySelector('thead');
      this.tbody = host.querySelector('tbody');
      this.emptyEl = host.querySelector('.grid-empty');
      this.columns = [];
      this.rows = [];
      this.orig = [];
      this.view = [];
      this.mod = new Map();
      this.newRows = new Set();
      this.delRows = new Set();
      this.rowSel = new Set();
      this.sel = { vi: -1, c: -1 };
      this.widths = [];
      this.editable = false;
      this.sort = null;
      this.rowOffset = 0;
      this.pk = [];
      this.types = {};
      this._raf = 0;

      host.addEventListener('scroll', () => this.schedule());
      new ResizeObserver(() => this.schedule()).observe(host);
      this.tbody.addEventListener('mousedown', (e) => this.onMouseDown(e));
      this.tbody.addEventListener('dblclick', (e) => this.onDblClick(e));
      this.tbody.addEventListener('contextmenu', (e) => this.onContext(e));
      this.thead.addEventListener('click', (e) => this.onHeadClick(e));
      this.thead.addEventListener('mousedown', (e) => this.onResizeStart(e));
      host.addEventListener('keydown', (e) => this.onKey(e));
    }

    /* ---------------- Datos ---------------- */
    setData({ columns, rows, editable = false, rowOffset = 0, sort = null, pk = [], colsMeta = [], emptyText, fkCols = new Set() }) {
      this.fkCols = fkCols;
      this.cancelEdit();
      this.columns = columns || [];
      this.orig = rows || [];
      this.rows = this.orig.map((r) => r.slice());
      this.view = this.rows.map((_, i) => i);
      this.mod.clear(); this.newRows.clear(); this.delRows.clear(); this.rowSel.clear();
      this.range = null; this.hits = null; this.hitList = [];
      if (this.findBar) this.findBar.classList.add('hidden');
      this.editable = editable;
      this.rowOffset = rowOffset;
      this.sort = sort;
      this.pk = pk;
      this.types = Object.fromEntries((colsMeta || []).map((m) => [m.name, m.type]));
      this.sel = { vi: this.rows.length ? 0 : -1, c: this.columns.length ? 0 : -1 };
      this.computeWidths();
      this.renderHead();
      this.host.scrollTop = 0;
      this.host.scrollLeft = 0;
      this.emptyEl.textContent = emptyText || 'Sin filas';
      this.renderBody();
      this.changed();
    }

    computeWidths() {
      const sample = this.rows.slice(0, 200);
      this.widths = this.columns.map((name, c) => {
        let w = String(name).length * 7.6 + 34;
        const ty = this.types[name];
        if (ty) w += Math.min(ty.length, 18) * 6.4;
        for (const r of sample) {
          const v = r[c];
          const len = v === null ? 4 : String(v).length;
          w = Math.max(w, Math.min(len, 60) * 7.3 + 20);
        }
        if (this.fkCols && this.fkCols.has(c)) w += 20; // espacio para la flecha de la relación
        return Math.max(64, Math.min(Math.round(w), 440));
      });
    }

    renderHead() {
      this.colgroup.innerHTML = `<col style="width:${RN_W}px">` + this.widths.map((w) => `<col style="width:${w}px">`).join('');
      this.table.style.width = RN_W + this.widths.reduce((a, b) => a + b, 0) + 'px';
      const keyIco = '<span class="i i-key pk"></span>';
      this.thead.innerHTML = '<tr><th class="rn"></th>' + this.columns.map((name, c) => {
        const so = this.sort && this.sort.col === name ? `<span class="so">${this.sort.dir === 'desc' ? '▼' : '▲'}</span>` : '';
        const ty = this.types[name] ? `<span class="ty">${esc(this.types[name])}</span>` : '';
        const pk = this.pk.includes(name) ? keyIco : this.fkCols && this.fkCols.has(c) ? '<span class="i i-link fkico"></span>' : '';
        return `<th data-c="${c}" title="${esc(name)}${this.types[name] ? ' · ' + esc(this.types[name]) : ''}">${pk}${esc(name)}${ty}${so}<span class="rz" data-c="${c}"></span></th>`;
      }).join('') + '</tr>';
    }

    schedule() {
      if (this._raf) return;
      this._raf = window.requestAnimationFrame(() => { this._raf = 0; this.renderBody(); });
    }

    renderBody() {
      const total = this.view.length;
      this.emptyEl.classList.toggle('hidden', total > 0 || !this.columns.length);
      const st = this.host.scrollTop;
      const vh = Math.max(0, this.host.clientHeight - HEAD);
      const first = Math.max(0, Math.floor(st / RH) - 10);
      const last = Math.min(total, Math.ceil((st + vh) / RH) + 10);
      const n = this.columns.length;
      const parts = [`<tr class="spacer"><td colspan="${n + 1}" style="height:${first * RH}px"></td></tr>`];
      const rb = this.rangeBounds();
      for (let vi = first; vi < last; vi++) {
        const r = this.view[vi];
        const row = this.rows[r];
        const isNew = this.newRows.has(r);
        const cls = [isNew ? 'new' : '', this.delRows.has(r) ? 'del' : '', this.rowSel.has(r) ? 'rsel' : ''].join(' ').trim();
        const ms = this.mod.get(r);
        let h = `<tr data-vi="${vi}"${cls ? ` class="${cls}"` : ''}><td class="rn">${isNew ? '+' : this.rowOffset + r + 1}</td>`;
        for (let c = 0; c < n; c++) {
          const v = row[c];
          let k = v === null ? 'null' : v === UNSET ? 'dflt' : typeof v === 'number' ? 'num' : '';
          if (ms && ms.has(c)) k += ' mod';
          if (this.fkCols && this.fkCols.has(c) && v !== null && v !== UNSET) k += ' fk';
          if (this.sel.vi === vi && this.sel.c === c) k += ' sel';
          if (rb && vi >= rb.r0 && vi <= rb.r1 && c >= rb.c0 && c <= rb.c1) k += ' rng';
          if (this.hits && this.hits.has(vi * 100000 + c)) k += this.hitCur === vi * 100000 + c ? ' hitcur' : ' hit';
          // Relación: flecha para abrir el registro en la tabla destino
          const go = this.fkCols && this.fkCols.has(c) && v !== null && v !== UNSET && this.opts.onFollow
            ? `<span class="fkgo" title="${esc(this.fkTitle ? this.fkTitle(c) : 'Ver el registro relacionado')}">→</span>` : '';
          h += `<td data-c="${c}"${k ? ` class="${k.trim()}"` : ''}>${display(v)}${go}</td>`;
        }
        parts.push(h + '</tr>');
      }
      parts.push(`<tr class="spacer"><td colspan="${n + 1}" style="height:${(total - last) * RH}px"></td></tr>`);
      this.tbody.innerHTML = parts.join('');
      if (this.editor) this.positionEditor();
    }

    /* ---------------- Selección ---------------- */
    cellEl(vi, c) {
      return this.tbody.querySelector(`tr[data-vi="${vi}"] td[data-c="${c}"]`);
    }

    select(vi, c, { keepRows = false, extend = false } = {}) {
      if (!this.view.length || !this.columns.length) return;
      if (extend) {
        vi = Math.max(0, Math.min(this.view.length - 1, vi));
        c = Math.max(0, Math.min(this.columns.length - 1, c));
        if (!this.range) this.range = { a: { ...this.sel } };
        this.range.b = { vi, c };
        this.sel = { vi, c };
        this.rowSel.clear();
        this.ensureVisible(vi, c);
        this.renderBody();
        return;
      }
      if (this.range) { this.range = null; this.sel = { vi: -2, c: -2 }; this.renderBody(); }
      vi = Math.max(0, Math.min(this.view.length - 1, vi));
      c = Math.max(0, Math.min(this.columns.length - 1, c));
      const prev = this.sel;
      this.sel = { vi, c };
      const hadRows = this.rowSel.size > 0;
      if (!keepRows) this.rowSel.clear();
      this.ensureVisible(vi, c);
      const oldTd = this.cellEl(prev.vi, prev.c);
      const newTd = this.cellEl(vi, c);
      // Actualización mínima del DOM para no romper el doble clic
      if (newTd && !(hadRows && !keepRows)) {
        if (oldTd) oldTd.classList.remove('sel');
        newTd.classList.add('sel');
      } else {
        this.renderBody();
      }
      if (this.opts.onSelect) this.opts.onSelect(this.currentValue());
    }

    ensureVisible(vi, c) {
      const top = vi * RH;
      const vh = this.host.clientHeight - HEAD;
      if (top < this.host.scrollTop) this.host.scrollTop = top;
      else if (top + RH > this.host.scrollTop + vh) this.host.scrollTop = top + RH - vh;
      let left = RN_W;
      for (let i = 0; i < c; i++) left += this.widths[i];
      const w = this.widths[c] || 0;
      if (left - RN_W < this.host.scrollLeft) this.host.scrollLeft = left - RN_W;
      else if (left + w > this.host.scrollLeft + this.host.clientWidth) this.host.scrollLeft = left + w - this.host.clientWidth;
    }

    currentValue() {
      const { vi, c } = this.sel;
      if (vi < 0 || c < 0 || vi >= this.view.length) return undefined;
      return this.rows[this.view[vi]][c];
    }

    selectedDataRows() {
      if (this.rowSel.size) return [...this.rowSel];
      if (this.sel.vi >= 0 && this.sel.vi < this.view.length) return [this.view[this.sel.vi]];
      return [];
    }

    onMouseDown(e) {
      const td = e.target.closest('td');
      const tr = e.target.closest('tr');
      if (!td || !tr || tr.classList.contains('spacer')) return;
      const vi = Number(tr.dataset.vi);
      // El foco se gestiona a mano: si la fila se vuelve a dibujar durante el clic, el navegador lo mandaría al body
      if (e.button === 0) e.preventDefault();
      if (td.classList.contains('rn')) {
        const r = this.view[vi];
        if (e.shiftKey && this._anchor != null) {
          const [a, b] = [Math.min(this._anchor, vi), Math.max(this._anchor, vi)];
          if (!(e.ctrlKey || e.metaKey)) this.rowSel.clear();
          for (let i = a; i <= b; i++) this.rowSel.add(this.view[i]);
        } else if (e.ctrlKey || e.metaKey) {
          if (this.rowSel.has(r)) this.rowSel.delete(r); else this.rowSel.add(r);
          this._anchor = vi;
        } else {
          if (!(e.button === 2 && this.rowSel.has(r))) { this.rowSel.clear(); this.rowSel.add(r); }
          this._anchor = vi;
        }
        this.sel = { vi, c: Math.max(0, this.sel.c) };
        this.renderBody();
        this.host.focus();
        return;
      }
      const c = Number(td.dataset.c);
      // Clic en la flecha (o Ctrl/⌘+clic en la celda): abrir el registro relacionado
      const onArrow = e.button === 0 && e.target.closest && e.target.closest('.fkgo');
      if ((onArrow || ((e.ctrlKey || e.metaKey) && e.button === 0)) && this.fkCols && this.fkCols.has(c) && this.opts.onFollow) {
        e.preventDefault();
        this.opts.onFollow(this.columns[c], this.rows[this.view[vi]][c]);
        return;
      }
      if (e.button === 2 && this.rowSel.has(this.view[vi])) { this.sel = { vi, c }; this.renderBody(); return; }
      const rb = this.rangeBounds();
      if (e.button === 2 && rb && vi >= rb.r0 && vi <= rb.r1 && c >= rb.c0 && c <= rb.c1) return;
      this.commitEdit();
      if (e.shiftKey && this.sel.vi >= 0) { this.select(vi, c, { extend: true }); this.host.focus(); return; }
      this.select(vi, c);
      this._anchor = vi;
      this.host.focus();
      if (e.button !== 0) return;
      // Arrastrar para seleccionar un rango
      const start = { vi, c };
      const move = (ev) => {
        const t = document.elementFromPoint(ev.clientX, ev.clientY);
        const td2 = t && t.closest && t.closest('td[data-c]');
        const tr2 = td2 && td2.closest('tr[data-vi]');
        if (!td2 || !tr2 || !this.tbody.contains(td2)) return;
        const v2 = Number(tr2.dataset.vi);
        const c2 = Number(td2.dataset.c);
        if (this.range && this.range.b && this.range.b.vi === v2 && this.range.b.c === c2) return;
        if (v2 === start.vi && c2 === start.c && !this.range) return;
        this.range = { a: start, b: { vi: v2, c: c2 } };
        this.sel = { vi: v2, c: c2 };
        this.renderBody();
      };
      const up = () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); };
      window.addEventListener('mousemove', move);
      window.addEventListener('mouseup', up);
    }

    onDblClick(e) {
      const td = e.target.closest('td');
      if (td && td.classList.contains('rn')) return;
      if (this.sel.vi < 0) return;
      if (this.editable) this.startEdit();
      else if (this.opts.onView) this.opts.onView(this.columns[this.sel.c], this.currentValue());
    }

    onContext(e) {
      const td = e.target.closest('td');
      if (!td || !this.opts.onContextMenu) return;
      e.preventDefault();
      this.opts.onContextMenu(e, {
        column: this.columns[this.sel.c],
        value: this.currentValue(),
        rows: this.selectedDataRows(),
      });
    }

    onHeadClick(e) {
      if (e.target.classList.contains('rz') || this._justResized) return;
      const th = e.target.closest('th');
      if (!th || th.classList.contains('rn')) return;
      const c = Number(th.dataset.c);
      const name = this.columns[c];
      const dir = this.sort && this.sort.col === name ? (this.sort.dir === 'asc' ? 'desc' : this.sort.dir === 'desc' ? null : 'asc') : 'asc';
      this.sort = dir ? { col: name, dir } : null;
      if (this.opts.onSort) { this.opts.onSort(this.sort); return; }
      if (this.hasChanges()) return;
      this.view = this.rows.map((_, i) => i);
      if (this.sort) {
        const m = dir === 'desc' ? -1 : 1;
        this.view.sort((a, b) => cmp(this.rows[a][c], this.rows[b][c]) * m);
      }
      this.renderHead();
      this.renderBody();
    }

    onResizeStart(e) {
      if (!e.target.classList.contains('rz')) return;
      e.preventDefault();
      e.stopPropagation();
      const c = Number(e.target.dataset.c);
      const x0 = e.clientX;
      const w0 = this.widths[c];
      const col = this.colgroup.children[c + 1];
      const move = (ev) => {
        this.widths[c] = Math.max(40, w0 + ev.clientX - x0);
        col.style.width = this.widths[c] + 'px';
        this.table.style.width = RN_W + this.widths.reduce((a, b) => a + b, 0) + 'px';
      };
      const up = () => {
        window.removeEventListener('mousemove', move);
        window.removeEventListener('mouseup', up);
        this._justResized = true;
        setTimeout(() => { this._justResized = false; }, 50);
      };
      window.addEventListener('mousemove', move);
      window.addEventListener('mouseup', up);
    }

    onKey(e) {
      if (this.editor) return;
      const { vi, c } = this.sel;
      const ctrl = e.ctrlKey || e.metaKey;
      const page = Math.max(1, Math.floor((this.host.clientHeight - HEAD) / RH) - 1);
      const ext = e.shiftKey;
      switch (e.key) {
        case 'ArrowDown': this.select(vi + 1, c, { extend: ext }); break;
        case 'ArrowUp': this.select(vi - 1, c, { extend: ext }); break;
        case 'ArrowLeft': this.select(vi, c - 1, { extend: ext }); break;
        case 'ArrowRight': this.select(vi, c + 1, { extend: ext }); break;
        case 'PageDown': this.select(vi + page, c); break;
        case 'PageUp': this.select(vi - page, c); break;
        case 'Home': this.select(ctrl ? 0 : vi, 0); break;
        case 'End': this.select(ctrl ? this.view.length - 1 : vi, this.columns.length - 1); break;
        case 'Tab': this.select(vi, c + (e.shiftKey ? -1 : 1)); break;
        case 'Enter': case 'F2':
          if (e.shiftKey && this.opts.onEditValue) { this.opts.onEditValue(); break; }
          if (this.editable) this.startEdit(); else return;
          break;
        case 'Delete':
          if (!this.editable) return;
          if (this.rowSel.size) this.toggleDelete();
          else this.setCurrent(null);
          break;
        case 'Escape': this.rowSel.clear(); this.range = null; this.renderBody(); break;
        default:
          if (ctrl && (e.key === 'c' || e.key === 'C')) { if (e.shiftKey && this.opts.onCopyAs) this.opts.onCopyAs(); else this.copy(); break; }
          if (ctrl && (e.key === 'f' || e.key === 'F')) { this.openFind(); break; }
          if (ctrl && (e.key === 'v' || e.key === 'V')) { if (this.editable && this.opts.readClipboard) this.opts.readClipboard().then((t) => this.paste(t)); else return; break; }
          if (ctrl && (e.key === 'a' || e.key === 'A')) { this.view.forEach((r) => this.rowSel.add(r)); this.renderBody(); break; }
          if (this.editable && !ctrl && !e.altKey && e.key.length === 1) { this.startEdit(e.key); e.preventDefault(); }
          return;
      }
      e.preventDefault();
    }

    rangeBounds() {
      if (!this.range || !this.range.b) return null;
      const { a, b } = this.range;
      if (a.vi === b.vi && a.c === b.c) return null;
      return { r0: Math.min(a.vi, b.vi), r1: Math.max(a.vi, b.vi), c0: Math.min(a.c, b.c), c1: Math.max(a.c, b.c) };
    }

    /** Datos seleccionados: filas completas, un rango de celdas o la celda actual. */
    selectionData() {
      const rb = this.rangeBounds();
      if (this.rowSel.size) {
        const rows = [...this.rowSel].sort((x, y) => this.view.indexOf(x) - this.view.indexOf(y));
        return { columns: this.columns.slice(), rows: rows.map((r) => this.rows[r].map((v) => (v === UNSET ? null : v))), dataRows: rows };
      }
      if (rb) {
        const cols = this.columns.slice(rb.c0, rb.c1 + 1);
        const rows = [];
        const dataRows = [];
        for (let vi = rb.r0; vi <= rb.r1; vi++) { dataRows.push(this.view[vi]); rows.push(this.rows[this.view[vi]].slice(rb.c0, rb.c1 + 1).map((v) => (v === UNSET ? null : v))); }
        return { columns: cols, rows, dataRows };
      }
      if (this.sel.vi < 0 || this.sel.c < 0) return { columns: [], rows: [], dataRows: [] };
      const r = this.view[this.sel.vi];
      return { columns: [this.columns[this.sel.c]], rows: [[this.currentValue() === UNSET ? null : this.currentValue()]], dataRows: [r], single: true };
    }

    /** Pega texto tabulado (por ejemplo, copiado de Excel) a partir de la celda actual. */
    paste(text) {
      if (!this.editable || !text) return 0;
      const rows = parseTsv(text);
      if (!rows.length) return 0;
      const rb = this.rangeBounds();
      let startVi = rb ? rb.r0 : Math.max(0, this.sel.vi);
      const startC = rb ? rb.c0 : Math.max(0, this.sel.c);
      if (!this.view.length) startVi = 0;
      let n = 0;
      // Un solo valor pegado sobre un rango: se repite en todas sus celdas
      if (rb && rows.length === 1 && rows[0].length === 1) {
        for (let vi = rb.r0; vi <= rb.r1; vi++) for (let c = rb.c0; c <= rb.c1; c++) {
          const r = this.view[vi];
          if (!this.delRows.has(r)) { this.setCell(r, c, rows[0][0], { silent: true }); n++; }
        }
      } else {
        rows.forEach((vals, i) => {
          const vi = startVi + i;
          if (vi >= this.view.length) {
            const r = this.rows.length;
            this.rows.push(new Array(this.columns.length).fill(UNSET));
            this.orig.push(null);
            this.newRows.add(r);
            this.view.push(r);
          }
          const r = this.view[vi];
          if (this.delRows.has(r)) return;
          vals.forEach((v, j) => { const c = startC + j; if (c < this.columns.length) { this.setCell(r, c, v, { silent: true }); n++; } });
        });
      }
      this.renderBody();
      this.changed();
      return n;
    }

    /* ---------------- Buscar (Ctrl+F) ---------------- */
    openFind() {
      const parent = this.host.parentElement;
      if (!this.findBar) {
        const bar = document.createElement('div');
        bar.className = 'grid-find';
        bar.innerHTML = '<input type="text" placeholder="Buscar en los datos…" spellcheck="false"><span class="gf-count"></span><button title="Anterior (Shift+Enter)">↑</button><button title="Siguiente (Enter)">↓</button><button title="Cerrar (Esc)">✕</button>';
        parent.appendChild(bar);
        const [inp] = bar.getElementsByTagName('input');
        const [prev, next, close] = bar.getElementsByTagName('button');
        inp.addEventListener('input', () => this.find(inp.value));
        inp.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') { e.preventDefault(); this.findStep(e.shiftKey ? -1 : 1); }
          else if (e.key === 'Escape') { e.preventDefault(); this.closeFind(); }
          e.stopPropagation();
        });
        prev.addEventListener('click', () => this.findStep(-1));
        next.addEventListener('click', () => this.findStep(1));
        close.addEventListener('click', () => this.closeFind());
        this.findBar = bar;
      }
      this.findBar.classList.remove('hidden');
      this.findBar.style.top = `${this.host.offsetTop + 34}px`;
      const inp = this.findBar.querySelector('input');
      inp.focus();
      inp.select();
      if (inp.value) this.find(inp.value);
    }

    closeFind() {
      if (this.findBar) this.findBar.classList.add('hidden');
      this.hits = null;
      this.hitList = [];
      this.renderBody();
      this.host.focus();
    }

    find(q) {
      const needle = String(q || '').toLowerCase();
      this.hits = new Set();
      this.hitList = [];
      if (needle) {
        this.view.forEach((r, vi) => {
          const row = this.rows[r];
          for (let c = 0; c < row.length; c++) {
            const v = row[c];
            const txt = v === null ? 'null' : v === UNSET ? '' : String(v);
            if (txt.toLowerCase().includes(needle)) { this.hits.add(vi * 100000 + c); this.hitList.push([vi, c]); }
          }
        });
      }
      this.hitIdx = -1;
      this.findStep(1);
      if (!this.hitList.length) this.renderBody();
    }

    findStep(dir) {
      const cnt = this.findBar && this.findBar.querySelector('.gf-count');
      if (!this.hitList || !this.hitList.length) { if (cnt) cnt.textContent = this.findBar.querySelector('input').value ? '0 de 0' : ''; this.hitCur = null; return; }
      this.hitIdx = (this.hitIdx + dir + this.hitList.length) % this.hitList.length;
      const [vi, c] = this.hitList[this.hitIdx];
      this.hitCur = vi * 100000 + c;
      this.sel = { vi, c };
      this.range = null;
      this.ensureVisible(vi, c);
      this.renderBody();
      if (cnt) cnt.textContent = `${this.hitIdx + 1} de ${this.hitList.length}`;
    }

    copy() {
      const rb = this.rangeBounds();
      if (rb && !this.rowSel.size) {
        const d = this.selectionData();
        const text = d.rows.map((r) => r.map((v) => (v === null ? '' : String(v))).join('\t')).join('\n');
        if (this.opts.onCopy) this.opts.onCopy(text);
        return;
      }
      let text;
      if (this.rowSel.size) {
        const rows = [...this.rowSel].sort((a, b) => a - b);
        text = [this.columns.join('\t'), ...rows.map((r) => this.rows[r].map((v) => (v === null || v === UNSET ? '' : String(v))).join('\t'))].join('\n');
      } else {
        const v = this.currentValue();
        text = v === null || v === UNSET ? '' : String(v);
      }
      if (this.opts.onCopy) this.opts.onCopy(text);
    }

    /* ---------------- Edición ---------------- */
    startEdit(initial) {
      if (!this.editable || this.editor) return;
      const { vi, c } = this.sel;
      if (vi < 0 || c < 0) return;
      const r = this.view[vi];
      if (this.delRows.has(r)) return;
      this.ensureVisible(vi, c);
      this.renderBody();
      const v = this.rows[r][c];
      const ta = document.createElement('textarea');
      ta.className = 'cell-editor';
      ta.spellcheck = false;
      ta.value = initial !== undefined ? initial : v === null || v === UNSET ? '' : String(v);
      this.editor = { ta, r, c, vi };
      this.host.appendChild(ta);
      this.positionEditor();
      ta.focus();
      if (initial === undefined) ta.select(); else ta.setSelectionRange(ta.value.length, ta.value.length);
      ta.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') { e.preventDefault(); this.cancelEdit(); this.host.focus(); }
        else if (e.key === 'Enter' && !e.shiftKey && !e.altKey) { e.preventDefault(); this.commitEdit(); this.select(vi + 1, c); this.host.focus(); }
        else if (e.key === 'Tab') { e.preventDefault(); this.commitEdit(); this.select(vi, c + (e.shiftKey ? -1 : 1)); this.host.focus(); }
        e.stopPropagation();
      });
      ta.addEventListener('blur', () => this.commitEdit());
    }

    positionEditor() {
      const ed = this.editor;
      const td = this.cellEl(ed.vi, ed.c);
      if (!td) { ed.ta.style.display = 'none'; return; }
      ed.ta.style.display = '';
      const hr = this.host.getBoundingClientRect();
      const tr = td.getBoundingClientRect();
      ed.ta.style.left = tr.left - hr.left + this.host.scrollLeft + 'px';
      ed.ta.style.top = tr.top - hr.top + this.host.scrollTop + 'px';
      ed.ta.style.width = Math.max(tr.width, 160) + 'px';
      const lines = Math.min(8, (ed.ta.value.match(/\n/g) || []).length + 1);
      ed.ta.style.height = Math.max(tr.height, lines * 16 + 8) + 'px';
    }

    commitEdit() {
      const ed = this.editor;
      if (!ed) return;
      this.editor = null;
      const val = ed.ta.value;
      ed.ta.remove();
      const cur = this.rows[ed.r][ed.c];
      const curStr = cur === null || cur === UNSET ? null : String(cur);
      if (curStr === val || (curStr === null && val === '')) { this.renderBody(); return; }
      this.setCell(ed.r, ed.c, val);
    }

    cancelEdit() {
      if (!this.editor) return;
      const ed = this.editor;
      this.editor = null;
      ed.ta.remove();
      this.renderBody();
    }

    setCell(r, c, val, { silent = false } = {}) {
      this.rows[r][c] = val;
      if (!this.newRows.has(r)) {
        const o = this.orig[r][c];
        const same = o === null ? val === null : val !== null && val !== UNSET && String(o) === String(val);
        let s = this.mod.get(r);
        if (same) { if (s) { s.delete(c); if (!s.size) this.mod.delete(r); } }
        else { if (!s) this.mod.set(r, (s = new Set())); s.add(c); }
      }
      if (silent) return;
      this.renderBody();
      this.changed();
    }

    setCurrent(val) {
      if (!this.editable) return;
      const rb = this.rangeBounds();
      if (rb && !this.rowSel.size) {
        for (let vi = rb.r0; vi <= rb.r1; vi++) for (let c = rb.c0; c <= rb.c1; c++) {
          const r = this.view[vi];
          if (!this.delRows.has(r)) this.setCell(r, c, val, { silent: true });
        }
        this.renderBody();
        this.changed();
        return;
      }
      const rows = this.rowSel.size ? [...this.rowSel] : [this.view[this.sel.vi]];
      for (const r of rows) if (r !== undefined && !this.delRows.has(r)) this.setCell(r, this.sel.c, val);
    }

    addRow() {
      if (!this.editable) return;
      this.commitEdit();
      const r = this.rows.length;
      this.rows.push(new Array(this.columns.length).fill(UNSET));
      this.orig.push(null);
      this.newRows.add(r);
      this.view.push(r);
      const firstEditable = this.columns.findIndex((n) => !this.pk.includes(n));
      this.select(this.view.length - 1, firstEditable >= 0 ? firstEditable : 0);
      this.changed();
      this.host.focus();
    }

    toggleDelete() {
      if (!this.editable) return;
      const rows = this.selectedDataRows();
      if (!rows.length) return;
      const allDel = rows.every((r) => this.delRows.has(r));
      for (const r of rows) { if (allDel) this.delRows.delete(r); else this.delRows.add(r); }
      this.renderBody();
      this.changed();
    }

    duplicateRows() {
      if (!this.editable) return;
      const src = this.selectedDataRows();
      for (const s of src) {
        const r = this.rows.length;
        const copy = this.rows[s].map((v, c) => (this.pk.includes(this.columns[c]) ? UNSET : v));
        this.rows.push(copy);
        this.orig.push(null);
        this.newRows.add(r);
        this.view.push(r);
      }
      this.select(this.view.length - 1, 0);
      this.changed();
    }

    pendingCount() {
      let n = 0;
      for (const r of this.newRows) if (!this.delRows.has(r)) n++;
      for (const r of this.delRows) if (!this.newRows.has(r)) n++;
      for (const r of this.mod.keys()) if (!this.delRows.has(r)) n++;
      return n;
    }

    hasChanges() { return this.pendingCount() > 0; }

    getChanges() {
      this.commitEdit();
      const pkIdx = this.pk.map((n) => this.columns.indexOf(n));
      const where = (r) => Object.fromEntries(this.pk.map((n, i) => [n, this.orig[r][pkIdx[i]]]));
      const updates = [];
      const inserts = [];
      const deletes = [];
      for (const [r, set] of this.mod) {
        if (this.delRows.has(r) || this.newRows.has(r)) continue;
        updates.push({ set: Object.fromEntries([...set].map((c) => [this.columns[c], this.rows[r][c]])), where: where(r) });
      }
      for (const r of this.newRows) {
        if (this.delRows.has(r)) continue;
        const obj = {};
        this.columns.forEach((name, c) => { if (this.rows[r][c] !== UNSET) obj[name] = this.rows[r][c]; });
        inserts.push(obj);
      }
      for (const r of this.delRows) if (!this.newRows.has(r)) deletes.push(where(r));
      return { updates, inserts, deletes };
    }

    revert() {
      this.cancelEdit();
      const n = this.orig.findIndex((x) => x === null);
      const orig = n >= 0 ? this.orig.slice(0, n) : this.orig;
      const st = this.host.scrollTop;
      this.orig = orig;
      this.rows = orig.map((r) => r.slice());
      this.view = this.rows.map((_, i) => i);
      this.mod.clear(); this.newRows.clear(); this.delRows.clear(); this.rowSel.clear();
      this.sel = { vi: Math.min(this.sel.vi, this.view.length - 1), c: this.sel.c };
      this.renderBody();
      this.host.scrollTop = st;
      this.changed();
    }

    changed() { if (this.opts.onChange) this.opts.onChange(this.pendingCount()); }

    /** Filas visibles en el orden actual, para exportar. */
    exportRows() { return this.view.filter((r) => !this.delRows.has(r)).map((r) => this.rows[r].map((v) => (v === UNSET ? null : v))); }
  }

  window.DataGrid = DataGrid;
  window.parseTsv = parseTsv;
})();
