'use strict';
/*
 * Asistente de IA: escribir SQL desde una pregunta en español, explicar y optimizar consultas.
 * Proveedores: Anthropic (Claude) o cualquier API compatible con OpenAI (OpenAI, Azure, Ollama, LM Studio…).
 */

const ENGINE_NAMES = {
  postgres: 'PostgreSQL', mysql: 'MySQL/MariaDB', mssql: 'SQL Server (T-SQL)', oracle: 'Oracle', sqlite: 'SQLite',
  clickhouse: 'ClickHouse', mongo: 'MongoDB (sintaxis de mongosh)', redis: 'Redis (comandos)',
};

function schemaText(schema) {
  if (!schema || !schema.tables || !schema.tables.length) return '(no se pudo leer el esquema)';
  let out = '';
  for (const t of schema.tables) {
    const line = `${t.schema && t.schema !== schema.defaultSchema ? t.schema + '.' : ''}${t.name}(${t.columns.join(', ')})\n`;
    if (out.length + line.length > 24000) { out += '… (esquema recortado)\n'; break; }
    out += line;
  }
  return out;
}

function buildPrompt({ mode, prompt, sql, plan, engine, schema }) {
  const dialect = ENGINE_NAMES[engine] || engine;
  const system = `Eres un experto en bases de datos ${dialect} que ayuda dentro de un gestor de bases de datos de escritorio. `
    + 'Responde siempre en español. Usa exactamente los nombres de tablas y columnas del esquema dado; no inventes objetos que no existan.';
  const ctx = `Motor: ${dialect}\nEsquema por defecto: ${schema && schema.defaultSchema ? schema.defaultSchema : '(ninguno)'}\nTablas y columnas:\n${schemaText(schema)}`;
  let user;
  if (mode === 'sql') {
    user = `${ctx}\n\nEscribe la consulta para esto: ${prompt}\n\nDevuelve la consulta dentro de un único bloque \`\`\`sql y, después, una explicación breve (2-3 líneas). `
      + 'Si la petición modifica datos (UPDATE, DELETE…), incluye un WHERE preciso y avisa del riesgo.';
  } else if (mode === 'explain') {
    user = `${ctx}\n\nExplica de forma clara y breve qué hace esta consulta, paso a paso:\n\`\`\`sql\n${sql}\n\`\`\``;
  } else {
    user = `${ctx}\n\nAnaliza el rendimiento de esta consulta y propón mejoras concretas (índices a crear con su CREATE INDEX, reescrituras, filtros). `
      + `Si propones una consulta reescrita, ponla en un bloque \`\`\`sql.\n\`\`\`sql\n${sql}\n\`\`\``
      + (plan ? `\n\nPlan de ejecución obtenido del servidor:\n${String(plan).slice(0, 12000)}` : '');
  }
  if (prompt && mode !== 'sql') user += `\n\nIndicaciones adicionales: ${prompt}`;
  return { system, user };
}

async function ask(settings, args) {
  const provider = settings.provider || 'anthropic';
  const key = settings.apiKey;
  if (provider === 'claude-cli' || provider === 'codex-cli') {
    const { system, user } = buildPrompt(args);
    const cli = require('./aicli');
    const text = provider === 'claude-cli' ? await cli.askClaude(settings, system, user) : await cli.askCodex(settings, system, user);
    const m = /```(?:sql|javascript|js|redis)?\s*\n([\s\S]*?)```/i.exec(text || '');
    return { text: text || '(sin respuesta)', sql: m ? m[1].trim() : null };
  }
  if (!key && provider !== 'compatible') throw new Error('Configura la clave de API del asistente en Ajustes → Asistente de IA.');
  const { system, user } = buildPrompt(args);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 90000);
  try {
    let text;
    if (provider === 'anthropic') {
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        signal: ctrl.signal,
        headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model: settings.model || 'claude-sonnet-5-5', max_tokens: 2000, system, messages: [{ role: 'user', content: user }] }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`API de Anthropic (${res.status}): ${(j.error && j.error.message) || res.statusText}`);
      text = (j.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    } else {
      const base = (settings.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
      const res = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        signal: ctrl.signal,
        headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
        body: JSON.stringify({ model: settings.model || 'gpt-4o-mini', messages: [{ role: 'system', content: system }, { role: 'user', content: user }], temperature: 0.1 }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`API (${res.status}): ${(j.error && j.error.message) || res.statusText}`);
      text = j.choices && j.choices[0] && j.choices[0].message ? j.choices[0].message.content : '';
    }
    const m = /```(?:sql|javascript|js|redis)?\s*\n([\s\S]*?)```/i.exec(text || '');
    return { text: text || '(sin respuesta)', sql: m ? m[1].trim() : null };
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('El asistente tardó demasiado en responder.');
    if (/fetch failed|ENOTFOUND|ECONNREFUSED/i.test(e.message)) throw new Error('No se pudo conectar con el servicio de IA. Revisa tu conexión a internet o la URL configurada.');
    throw e;
  } finally { clearTimeout(timer); }
}

module.exports = { ask, buildPrompt };
