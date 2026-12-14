/* global window, document, getComputedStyle, Chart, call, $, $$, h, esc, toast, openModal */
'use strict';

/* =====================================================================
 * Gráficas rápidas a partir de un resultado
 * ===================================================================== */
const CHART_COLORS = ['#4c8df6', '#f0a14a', '#56b881', '#e2606d', '#a47de8', '#3fb6c6', '#d4b84a', '#e47fb8', '#8a96a8', '#6fcf6a'];

const toNum = (v) => {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return v;
  const s = String(v).trim();
  if (!/^-?\d+([.,]\d+)?([eE][+-]?\d+)?$/.test(s) || /^-?0\d/.test(s)) return null;
  return Number(s.replace(',', '.'));
};

function numericColumns(columns, rows) {
  return columns.map((_c, i) => {
    let n = 0; let nn = 0;
    for (const r of rows.slice(0, 500)) { if (r[i] === null || r[i] === undefined) continue; nn++; if (toNum(r[i]) !== null) n++; }
    return nn > 0 && n / nn >= 0.8;
  });
}

async function openChartDialog({ columns, rows, name }) {
  if (!rows.length) { toast('No hay filas para graficar.', ''); return; }
  try { await loadChartJs(); } catch { toast('La biblioteca de gráficas no está disponible.', 'er'); return; }
  const numeric = numericColumns(columns, rows);
  const xDefault = numeric.findIndex((x) => !x);
  const yDefault = numeric.map((x, i) => (x && i !== xDefault ? i : -1)).filter((i) => i >= 0).slice(0, 3);
  const st = { type: 'bar', x: xDefault >= 0 ? xDefault : 0, ys: yDefault.length ? yDefault : [numeric.findIndex((x) => x)].filter((i) => i >= 0), agg: 'none', sort: 'none', top: 50 };
  if (!st.ys.length) { toast('El resultado no tiene columnas numéricas para graficar.', 'er'); return; }
  const body = h(`<div class="chart-dlg">
    <div class="chart-side">
      <div class="field"><label>Tipo</label><select class="c-type">
        <option value="bar">Barras</option><option value="hbar">Barras horizontales</option><option value="stacked">Barras apiladas</option>
        <option value="line">Líneas</option><option value="area">Área</option><option value="pie">Torta</option><option value="doughnut">Dona</option><option value="scatter">Dispersión</option></select></div>
      <div class="field"><label>Eje X / categorías</label><select class="c-x">${columns.map((c, i) => `<option value="${i}">${esc(c)}</option>`).join('')}</select></div>
      <div class="field"><label>Valores (eje Y)</label><div class="c-ys">${columns.map((c, i) => (numeric[i] ? `<label class="chk"><input type="checkbox" value="${i}"> ${esc(c)}</label>` : '')).join('')}</div></div>
      <div class="field"><label>Agrupar categorías repetidas</label><select class="c-agg"><option value="none">No agrupar</option><option value="sum">Suma</option><option value="avg">Promedio</option><option value="count">Contar filas</option><option value="max">Máximo</option><option value="min">Mínimo</option></select></div>
      <div class="field"><label>Orden</label><select class="c-sort"><option value="none">Como vienen</option><option value="desc">Mayor a menor</option><option value="asc">Menor a mayor</option><option value="label">Por categoría</option></select></div>
      <div class="field"><label>Máximo de categorías</label><input type="number" class="c-top" min="2" max="2000" value="50"></div>
    </div>
    <div class="chart-main"><canvas></canvas></div>
  </div>`);
  $('.c-x', body).value = String(st.x);
  $$('.c-ys input', body).forEach((c) => { c.checked = st.ys.includes(Number(c.value)); });
  const save = h('<button class="btn"><span class="i i-export"></span>Guardar PNG</button>');
  const close = h('<button class="btn primary">Cerrar</button>');
  const m = openModal({ title: `Gráfica · ${name || 'resultado'}`, body, foot: [save, h(`<span class="flex muted" style="font-size:12px">${rows.length.toLocaleString()} filas</span>`), close], cls: 'xwide' });
  let chart = null;

  const build = () => {
    const cs = getComputedStyle(document.documentElement);
    const fg = cs.getPropertyValue('--fg2').trim();
    const grid = cs.getPropertyValue('--line').trim();
    let data;
    if (st.type === 'scatter') {
      data = { datasets: st.ys.map((y, k) => ({ label: columns[y], data: rows.map((r) => ({ x: toNum(r[st.x]), y: toNum(r[y]) })).filter((p) => p.x !== null && p.y !== null), backgroundColor: CHART_COLORS[k % 10] })) };
    } else {
      let labels; let series;
      if (st.agg !== 'none') {
        const groups = new Map();
        for (const r of rows) {
          const key = r[st.x] === null ? 'NULL' : String(r[st.x]);
          if (!groups.has(key)) groups.set(key, st.ys.map(() => []));
          st.ys.forEach((y, k) => { const v = toNum(r[y]); if (v !== null || st.agg === 'count') groups.get(key)[k].push(v); });
        }
        labels = [...groups.keys()];
        const f = { sum: (a) => a.reduce((s, v) => s + v, 0), avg: (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : 0), count: (a) => a.length, max: (a) => Math.max(...a), min: (a) => Math.min(...a) }[st.agg];
        series = st.ys.map((_y, k) => labels.map((l) => f(groups.get(l)[k])));
      } else {
        labels = rows.map((r) => (r[st.x] === null ? 'NULL' : String(r[st.x])));
        series = st.ys.map((y) => rows.map((r) => toNum(r[y])));
      }
      let idx = labels.map((_l, i) => i);
      if (st.sort === 'desc') idx.sort((a, b) => (series[0][b] ?? -Infinity) - (series[0][a] ?? -Infinity));
      else if (st.sort === 'asc') idx.sort((a, b) => (series[0][a] ?? Infinity) - (series[0][b] ?? Infinity));
      else if (st.sort === 'label') idx.sort((a, b) => labels[a].localeCompare(labels[b], undefined, { numeric: true }));
      idx = idx.slice(0, Math.max(2, st.top));
      labels = idx.map((i) => labels[i]);
      series = series.map((s) => idx.map((i) => s[i]));
      const pie = st.type === 'pie' || st.type === 'doughnut';
      data = {
        labels,
        datasets: st.ys.map((y, k) => ({
          label: columns[y], data: series[k],
          backgroundColor: pie ? labels.map((_l, i) => CHART_COLORS[i % 10]) : CHART_COLORS[k % 10] + (st.type === 'area' ? '55' : ''),
          borderColor: pie ? cs.getPropertyValue('--bg2').trim() : CHART_COLORS[k % 10],
          borderWidth: pie ? 2 : st.type === 'line' || st.type === 'area' ? 2 : 0,
          fill: st.type === 'area', tension: 0.25, pointRadius: labels.length > 60 ? 0 : 3, borderRadius: 3,
        })),
      };
    }
    const type = { hbar: 'bar', stacked: 'bar', area: 'line' }[st.type] || st.type;
    const pie = type === 'pie' || type === 'doughnut';
    if (chart) chart.destroy();
    chart = new Chart($('canvas', body), {
      type, data,
      options: {
        responsive: true, maintainAspectRatio: false, animation: { duration: 250 },
        indexAxis: st.type === 'hbar' ? 'y' : 'x',
        plugins: { legend: { display: pie || st.ys.length > 1, labels: { color: fg } }, tooltip: { mode: pie ? 'point' : 'index', intersect: false } },
        scales: pie ? {} : {
          x: { stacked: st.type === 'stacked', ticks: { color: fg, maxRotation: 60, autoSkip: true }, grid: { color: grid } },
          y: { stacked: st.type === 'stacked', ticks: { color: fg }, grid: { color: grid }, beginAtZero: st.type !== 'scatter' },
        },
      },
    });
  };
  const read = () => {
    st.type = $('.c-type', body).value;
    st.x = Number($('.c-x', body).value);
    st.ys = $$('.c-ys input:checked', body).map((c) => Number(c.value));
    st.agg = $('.c-agg', body).value;
    st.sort = $('.c-sort', body).value;
    st.top = Number($('.c-top', body).value) || 50;
    if (!st.ys.length) return;
    if ((st.type === 'pie' || st.type === 'doughnut') && st.ys.length > 1) st.ys = st.ys.slice(0, 1);
    build();
  };
  body.addEventListener('change', read);
  close.addEventListener('click', () => { if (chart) chart.destroy(); m.close(); });
  save.addEventListener('click', async () => {
    const cv = $('canvas', body);
    const out = document.createElement('canvas');
    out.width = cv.width; out.height = cv.height;
    const ctx = out.getContext('2d');
    ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--bg2').trim();
    ctx.fillRect(0, 0, out.width, out.height);
    ctx.drawImage(cv, 0, 0);
    const p = await call('file:save', { defaultName: `grafica-${(name || 'resultado').replace(/[^\w-]+/g, '_')}.png`, dataUrl: out.toDataURL('image/png'), filters: [{ name: 'PNG', extensions: ['png'] }] });
    if (p) toast(`Gráfica guardada en\n${p}`, 'ok');
  });
  setTimeout(build, 30);
}

window.openChartDialog = openChartDialog;
