/* global window, document, DOMParser, h, esc, $ */
'use strict';

/* =====================================================================
 * Plan de ejecución visual
 * Normaliza los planes de cada motor a un árbol común:
 * { op, target, detail, cost, rows, actualRows, time, loops, warn, children }
 * ===================================================================== */
const FULL_SCAN = /seq scan|table scan|full scan|clustered index scan|^scan\b|collscan|\ball\b/i;

function fromPostgres(data) {
  const conv = (p) => {
    const target = p['Relation Name'] ? `${p.Schema ? p.Schema + '.' : ''}${p['Relation Name']}${p.Alias && p.Alias !== p['Relation Name'] ? ' ' + p.Alias : ''}` : (p['CTE Name'] || p['Function Name'] || '');
    const detail = [];
    if (p['Index Name']) detail.push(`índice ${p['Index Name']}`);
    for (const k of ['Index Cond', 'Recheck Cond', 'Hash Cond', 'Merge Cond', 'Join Filter', 'Filter']) if (p[k]) detail.push(`${k}: ${p[k]}`);
    if (p['Sort Key']) detail.push(`orden: ${p['Sort Key'].join(', ')}`);
    if (p['Group Key']) detail.push(`agrupa: ${p['Group Key'].join(', ')}`);
    if (p['Rows Removed by Filter']) detail.push(`filas descartadas por el filtro: ${p['Rows Removed by Filter']}`);
    const loops = p['Actual Loops'] || 1;
    return {
      op: `${p['Join Type'] ? p['Join Type'] + ' ' : ''}${p['Node Type']}`,
      target, detail,
      cost: p['Total Cost'], rows: p['Plan Rows'],
      actualRows: p['Actual Rows'] != null ? p['Actual Rows'] * loops : null,
      time: p['Actual Total Time'] != null ? p['Actual Total Time'] * loops : null,
      loops: p['Actual Loops'],
      children: (p.Plans || []).map(conv),
    };
  };
  const root = conv(data.Plan);
  const summary = [];
  if (data['Planning Time'] != null) summary.push(`Planificación: ${data['Planning Time'].toFixed(2)} ms`);
  if (data['Execution Time'] != null) summary.push(`Ejecución: ${data['Execution Time'].toFixed(2)} ms`);
  return { root, summary };
}

function fromMysql(data) {
  const STRUCT = ['query_block', 'nested_loop', 'ordering_operation', 'grouping_operation', 'duplicates_removal', 'table', 'materialized_from_subquery', 'attached_subqueries', 'union_result', 'query_specifications', 'subqueries', 'buffer_result', 'filesort', 'read_sorted_file', 'temporary_table'];
  const node = (key, obj) => {
    if (key === 'table' || (obj && obj.table_name && !obj.query_block)) {
      const t = obj.table || obj;
      const ci = t.cost_info || {};
      const detail = [];
      if (t.key) detail.push(`índice ${t.key}${t.used_key_parts ? ' (' + t.used_key_parts.join(', ') + ')' : ''}`);
      if (t.possible_keys) detail.push(`posibles: ${t.possible_keys.join(', ')}`);
      if (t.attached_condition) detail.push(`condición: ${t.attached_condition}`);
      if (t.filtered) detail.push(`filtrado: ${t.filtered}%`);
      const children = t.materialized_from_subquery ? [node('materialized_from_subquery', t.materialized_from_subquery)] : [];
      return {
        op: `${t.access_type || 'acceso'}`.toUpperCase() === 'ALL' ? 'Recorrido completo (ALL)' : `Acceso ${t.access_type || ''}`.trim(),
        target: t.table_name, detail,
        cost: Number(ci.prefix_cost || ci.read_cost || ci.query_cost || 0) || null,
        rows: t.rows_examined_per_scan ?? t.rows ?? null,
        actualRows: t.r_rows != null ? t.r_rows : null,
        time: t.r_total_time_ms != null ? t.r_total_time_ms : null,
        children,
      };
    }
    const children = [];
    const kids = (v, k) => {
      if (Array.isArray(v)) v.forEach((x) => kids(x, k));
      else if (v && typeof v === 'object') {
        if (v.table) children.push(node('table', v.table));
        else if (v.query_block) children.push(node('query_block', v.query_block));
        else children.push(node(k, v));
      }
    };
    for (const [k, v] of Object.entries(obj || {})) if (STRUCT.includes(k) || Array.isArray(v) || (v && typeof v === 'object' && (v.table || v.query_block || v.nested_loop))) { if (k !== 'cost_info') kids(v, k); }
    const ci = (obj && obj.cost_info) || {};
    const label = { query_block: 'Bloque de consulta', nested_loop: 'Nested loop', ordering_operation: 'Ordenación', grouping_operation: 'Agrupación', duplicates_removal: 'Quitar duplicados', materialized_from_subquery: 'Subconsulta materializada', union_result: 'Unión', filesort: 'Filesort', read_sorted_file: 'Lectura ordenada', temporary_table: 'Tabla temporal' }[key] || key;
    const detail = [];
    if (obj && obj.using_filesort) detail.push('usa filesort');
    if (obj && obj.using_temporary_table) detail.push('usa tabla temporal');
    if (obj && obj.select_id) detail.push(`select #${obj.select_id}`);
    return { op: label, target: '', detail, cost: Number(ci.query_cost || ci.sort_cost || 0) || null, rows: null, time: obj && obj.r_total_time_ms != null ? obj.r_total_time_ms : null, children };
  };
  const qb = data.query_block || data;
  return { root: node('query_block', qb), summary: qb.r_total_time_ms != null ? [`Tiempo total: ${qb.r_total_time_ms} ms`] : [] };
}

function fromSqlite(rows) {
  const byId = new Map();
  const root = { op: 'Consulta', target: '', detail: [], children: [] };
  for (const r of rows) byId.set(r.id, { op: r.detail.split(/\s+/).slice(0, 1)[0], target: '', detail: [r.detail], children: [] });
  for (const r of rows) {
    const n = byId.get(r.id);
    const m = /^(SCAN|SEARCH)\s+(\S+)(.*)$/i.exec(r.detail);
    if (m) { n.op = m[1].toUpperCase() === 'SCAN' ? 'SCAN (recorrido completo)' : 'SEARCH'; n.target = m[2]; n.detail = m[3].trim() ? [m[3].trim()] : []; }
    else { n.op = r.detail; n.detail = []; }
    (byId.get(r.parent) || root).children.push(n);
  }
  return { root, summary: [] };
}

function fromMssql(xml) {
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  const conv = (el) => {
    const obj = el.querySelector(':scope > * > Object, :scope > Object');
    const kids = [...el.querySelectorAll(':scope > * > RelOp, :scope > RelOp')];
    const detail = [];
    if (obj && obj.getAttribute('Index')) detail.push(`índice ${obj.getAttribute('Index').replace(/[[\]]/g, '')}`);
    const pred = el.querySelector(':scope > * > Predicate ScalarOperator, :scope > * > SeekPredicates ScalarOperator');
    if (pred && pred.getAttribute('ScalarString')) detail.push(pred.getAttribute('ScalarString'));
    if (el.getAttribute('LogicalOp') !== el.getAttribute('PhysicalOp')) detail.push(`lógico: ${el.getAttribute('LogicalOp')}`);
    return {
      op: el.getAttribute('PhysicalOp'),
      target: obj ? `${(obj.getAttribute('Schema') || '').replace(/[[\]]/g, '')}${obj.getAttribute('Schema') ? '.' : ''}${(obj.getAttribute('Table') || '').replace(/[[\]]/g, '')}` : '',
      detail,
      cost: Number(el.getAttribute('EstimatedTotalSubtreeCost')) || null,
      rows: Number(el.getAttribute('EstimateRows')) || null,
      children: kids.map(conv),
    };
  };
  const stmts = [...doc.querySelectorAll('StmtSimple')];
  const roots = stmts.map((s) => {
    const rel = s.querySelector('QueryPlan > RelOp');
    return rel ? conv(rel) : { op: s.getAttribute('StatementType') || 'Sentencia', target: '', detail: [], children: [] };
  });
  const root = roots.length === 1 ? roots[0] : { op: 'Lote', target: '', detail: [], children: roots };
  const missing = [...doc.querySelectorAll('MissingIndexGroup')].map((g) => `Índice sugerido por SQL Server (impacto ${Math.round(Number(g.getAttribute('Impact')))}%)`);
  return { root, summary: missing };
}

function fromMongo(data) {
  const qp = data.queryPlanner || {};
  const es = data.executionStats || {};
  const conv = (s) => {
    if (!s) return null;
    const detail = [];
    if (s.indexName) detail.push(`índice ${s.indexName}`);
    if (s.keyPattern) detail.push(`clave ${JSON.stringify(s.keyPattern)}`);
    if (s.filter) detail.push(`filtro ${JSON.stringify(s.filter)}`);
    if (s.sortPattern) detail.push(`orden ${JSON.stringify(s.sortPattern)}`);
    const kids = [s.inputStage, ...(s.inputStages || [])].filter(Boolean).map(conv);
    return {
      op: s.stage, target: '', detail,
      rows: null, actualRows: s.nReturned != null ? s.nReturned : null,
      time: s.executionTimeMillisEstimate != null ? s.executionTimeMillisEstimate : null,
      docsExamined: s.docsExamined, children: kids,
    };
  };
  const root = conv(es.executionStages || qp.winningPlan || (qp.winningPlan && qp.winningPlan.queryPlan)) || { op: 'Plan', target: '', detail: [], children: [] };
  const summary = [];
  if (es.executionTimeMillis != null) summary.push(`Tiempo: ${es.executionTimeMillis} ms`);
  if (es.nReturned != null) summary.push(`Devueltos: ${es.nReturned}`);
  if (es.totalDocsExamined != null) summary.push(`Documentos examinados: ${es.totalDocsExamined}`);
  if (es.totalKeysExamined != null) summary.push(`Claves de índice examinadas: ${es.totalKeysExamined}`);
  if (qp.namespace) summary.push(qp.namespace);
  return { root, summary };
}

function normalizePlan(plan) {
  switch (plan.format) {
    case 'postgres': return fromPostgres(plan.data);
    case 'mysql': return fromMysql(plan.data);
    case 'sqlite': return fromSqlite(plan.data);
    case 'mssql': return fromMssql(plan.data);
    case 'json': return fromMongo(plan.data);
    default: return null;
  }
}

const fmtNum = (n) => (n == null ? '' : Number(n) >= 1000 ? Math.round(Number(n)).toLocaleString() : String(Math.round(Number(n) * 100) / 100));

function renderPlan(container, plan, { onAnalyze, analyzed } = {}) {
  container.innerHTML = '';
  if (plan.format === 'text') {
    container.appendChild(h(`<div class="plan-wrap"><pre class="plan-text">${esc(plan.data)}</pre></div>`));
    return;
  }
  if (plan.format === 'table') {
    const rows = plan.rows.map((r) => `<tr>${r.map((v) => `<td>${esc(v ?? 'NULL')}</td>`).join('')}</tr>`).join('');
    container.appendChild(h(`<div class="plan-wrap"><table class="plan-table"><thead><tr>${plan.columns.map((c) => `<th>${esc(c)}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table></div>`));
    return;
  }
  const norm = normalizePlan(plan);
  if (!norm) { container.appendChild(h('<div class="empty-result">Formato de plan no reconocido</div>')); return; }
  const useTime = norm.root.time != null && norm.root.time > 0;
  const total = useTime ? norm.root.time : (norm.root.cost || 0);
  const self = (n) => {
    const v = useTime ? n.time : n.cost;
    if (v == null) return null;
    const kids = n.children.reduce((a, c) => a + ((useTime ? c.time : c.cost) || 0), 0);
    return Math.max(0, v - kids);
  };
  const wrap = h(`<div class="plan-wrap">
    <div class="plan-head">
      <span class="plan-title">${analyzed ? 'Plan real (ANALYZE)' : 'Plan estimado'}</span>
      ${norm.summary.map((x) => `<span class="plan-sum">${esc(x)}</span>`).join('')}
      <span class="flex"></span>
      <span class="plan-legend">La barra muestra el ${useTime ? 'tiempo propio' : 'costo propio'} de cada paso respecto al total</span>
      ${onAnalyze && !analyzed ? '<button class="btn" data-a="analyze" title="Ejecuta la consulta y mide tiempos reales">Ejecutar con ANALYZE</button>' : ''}
    </div>
    <div class="plan-tree"></div></div>`);
  const tree = $('.plan-tree', wrap);
  const add = (n, depth) => {
    const sv = self(n);
    const pct = total && sv != null ? Math.min(100, (sv / total) * 100) : 0;
    const full = FULL_SCAN.test(n.op);
    const estOff = n.actualRows != null && n.rows ? Math.max(n.actualRows / n.rows, n.rows / Math.max(1, n.actualRows)) : 1;
    const metrics = [];
    if (n.cost != null) metrics.push(`<span title="Costo acumulado estimado">costo ${fmtNum(n.cost)}</span>`);
    if (n.rows != null) metrics.push(`<span title="Filas estimadas">≈ ${fmtNum(n.rows)} filas</span>`);
    if (n.actualRows != null) metrics.push(`<span title="Filas reales"${estOff > 10 ? ' class="bad"' : ''}>${fmtNum(n.actualRows)} reales</span>`);
    if (n.time != null) metrics.push(`<span title="Tiempo acumulado">${fmtNum(n.time)} ms</span>`);
    if (n.docsExamined != null) metrics.push(`<span>${fmtNum(n.docsExamined)} docs examinados</span>`);
    const row = h(`<div class="pnode${pct >= 30 ? ' hot' : ''}" style="--d:${depth}">
      <div class="pmain">
        <span class="pcaret">${n.children.length ? '▾' : ''}</span>
        <span class="pop">${esc(n.op)}</span>${n.target ? `<span class="ptarget">${esc(n.target)}</span>` : ''}
        ${full ? '<span class="ptag warn" title="Lee toda la tabla o colección: si filtra pocos registros, quizá falte un índice">recorrido completo</span>' : ''}
        ${estOff > 10 ? '<span class="ptag bad" title="Las filas reales difieren mucho de las estimadas: estadísticas desactualizadas">estimación desviada</span>' : ''}
        <span class="flex"></span><span class="pmetrics">${metrics.join('')}</span>
        <span class="pbar"><span style="width:${pct.toFixed(1)}%"></span></span><span class="ppct">${pct >= 0.5 ? pct.toFixed(0) + '%' : ''}</span>
      </div>
      ${n.detail.length ? `<div class="pdetail">${n.detail.map(esc).join('<br>')}</div>` : ''}
    </div>`);
    tree.appendChild(row);
    const start = tree.children.length;
    n.children.forEach((c) => add(c, depth + 1));
    const end = tree.children.length;
    if (n.children.length) {
      $('.pcaret', row).addEventListener('click', () => {
        const collapsed = row.classList.toggle('collapsed');
        $('.pcaret', row).textContent = collapsed ? '▸' : '▾';
        for (let i = start; i < end; i++) tree.children[i].classList.toggle('hidden-by-parent', collapsed);
      });
    }
  };
  add(norm.root, 0);
  container.appendChild(wrap);
  const btn = $('[data-a="analyze"]', wrap);
  if (btn) btn.addEventListener('click', onAnalyze);
}

window.renderPlan = renderPlan;
