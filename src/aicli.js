'use strict';
/*
 * Asistente con la suscripción del usuario: en lugar de llamar a una API con clave,
 * se ejecuta la herramienta oficial de terminal que ya tiene instalada y con sesión iniciada.
 *   - Claude Code  → `claude -p`   (plan Pro, Max, Team o Enterprise de Claude)
 *   - Codex        → `codex exec`  (ChatGPT Plus, Pro, Business, Edu o Enterprise)
 * La app nunca lee ni guarda las credenciales: las gestiona la propia herramienta.
 */
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const IS_WIN = process.platform === 'win32';
const TOOLS = {
  'claude-cli': { bin: 'claude', name: 'Claude Code', login: 'claude', install: 'curl -fsSL https://claude.ai/install.sh | bash' },
  'codex-cli': { bin: 'codex', name: 'Codex', login: 'codex login', install: 'npm i -g @openai/codex' },
};

/* ---------- PATH: las apps abiertas desde el Finder no heredan el PATH de la terminal ---------- */
let shellPathPromise = null;
function loginShellPath() {
  if (IS_WIN) return Promise.resolve('');
  if (!shellPathPromise) {
    shellPathPromise = new Promise((resolve) => {
      const sh = process.env.SHELL || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash');
      execFile(sh, ['-ilc', 'printf "__RVX__%s__RVX__" "$PATH"'], { timeout: 6000, env: { ...process.env, TERM: 'dumb' } }, (err, out) => {
        const m = /__RVX__(.*?)__RVX__/s.exec(String(out || ''));
        resolve(m ? m[1] : '');
      });
    });
  }
  return shellPathPromise;
}

function extraDirs() {
  const home = os.homedir();
  if (IS_WIN) {
    const ad = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    const la = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    return [path.join(ad, 'npm'), path.join(home, '.local', 'bin'), path.join(la, 'Programs', 'claude'), path.join(home, '.claude', 'local')];
  }
  const dirs = [path.join(home, '.local', 'bin'), path.join(home, '.claude', 'local'), '/opt/homebrew/bin', '/usr/local/bin',
    path.join(home, '.npm-global', 'bin'), path.join(home, '.bun', 'bin'), path.join(home, '.volta', 'bin'), '/usr/bin', '/bin'];
  // Node instalado con nvm o fnm: la carpeta de la versión más reciente
  for (const base of [path.join(home, '.nvm', 'versions', 'node'), path.join(home, '.local', 'share', 'fnm', 'node-versions')]) {
    try {
      const vs = fs.readdirSync(base).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      for (const v of vs) dirs.push(path.join(base, v, 'bin'), path.join(base, v, 'installation', 'bin'));
    } catch { /* no existe */ }
  }
  return dirs;
}

async function childEnv() {
  const sep = IS_WIN ? ';' : ':';
  const parts = [...String(await loginShellPath()).split(sep), ...String(process.env.PATH || '').split(sep), ...extraDirs()].filter(Boolean);
  const env = { ...process.env, PATH: [...new Set(parts)].join(sep), NO_COLOR: '1', TERM: 'dumb' };
  // Con esta variable Claude Code cobraría por API en vez de usar la suscripción
  delete env.ANTHROPIC_API_KEY;
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

async function findBinary(provider, custom) {
  if (custom) {
    if (fs.existsSync(custom)) return custom;
    throw new Error(`No existe el programa indicado en Ajustes: ${custom}`);
  }
  const t = TOOLS[provider];
  const env = await childEnv();
  const names = IS_WIN ? [`${t.bin}.cmd`, `${t.bin}.exe`, t.bin] : [t.bin];
  for (const dir of env.PATH.split(IS_WIN ? ';' : ':')) {
    for (const n of names) {
      const p = path.join(dir, n);
      try { if (fs.statSync(p).isFile()) return p; } catch { /* sigue */ }
    }
  }
  return null;
}

/** Ejecuta el programa, le pasa `input` por la entrada estándar y devuelve la salida. */
function run(bin, args, { input = '', timeout = 180000, cwd } = {}) {
  return childEnv().then((env) => new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd: cwd || os.tmpdir(), env, shell: IS_WIN && /\.cmd$/i.test(bin), windowsHide: true });
    let out = '';
    let err = '';
    let killed = false;
    const timer = setTimeout(() => { killed = true; child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 2000); }, timeout);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (killed) reject(new Error('El asistente tardó demasiado en responder (3 minutos).'));
      else resolve({ code, out, err });
    });
    child.stdin.on('error', () => { /* el programa cerró la entrada */ });
    child.stdin.end(input);
  }));
}

function notInstalled(provider) {
  const t = TOOLS[provider];
  return new Error(`No se encontró ${t.name} en este equipo. Instálalo desde la Terminal con:\n${t.install}\nDespués ejecuta «${t.login}» una vez para iniciar sesión con tu cuenta, y vuelve a intentarlo.`);
}

function loginHint(provider, text) {
  const t = TOOLS[provider];
  if (/log ?in|logged|auth|credential|unauthori[sz]ed|401|invalid api key|oauth|token/i.test(text)) {
    return `${t.name} no tiene una sesión iniciada. Abre la Terminal y ejecuta «${t.login}» para entrar con tu cuenta; luego vuelve a preguntar.`;
  }
  if (/usage limit|rate limit|limit reached|quota|429/i.test(text)) {
    return `Alcanzaste el límite de uso de tu plan en ${t.name}. Espera a que se renueve o revisa tu plan.\n${text.trim().slice(0, 300)}`;
  }
  return null;
}

/** Carpeta vacía de trabajo: la herramienta no ve ningún proyecto ni archivo del usuario. */
function scratchDir() {
  const d = path.join(os.tmpdir(), 'revexdbstudio-ai');
  try { fs.mkdirSync(d, { recursive: true }); } catch { /* ya existe */ }
  return d;
}

async function askClaude(settings, system, user) {
  const bin = await findBinary('claude-cli', settings.cliPath);
  if (!bin) throw notInstalled('claude-cli');
  const base = ['-p', '--output-format', 'json', '--append-system-prompt', system];
  if (settings.model) base.push('--model', settings.model);
  // Sin herramientas: solo debe responder con texto. Versiones antiguas no conocen --tools; se reintenta sin él.
  let r = await run(bin, [...base, '--tools', ''], { input: user, cwd: scratchDir() });
  if (r.code !== 0 && /unknown option|unrecognized|--tools/i.test(r.err)) r = await run(bin, base, { input: user, cwd: scratchDir() });
  let j = null;
  try { j = JSON.parse(r.out.trim().split('\n').filter(Boolean).pop()); } catch { /* no es JSON */ }
  const text = j ? String(j.result || '') : r.out;
  if (r.code !== 0 || (j && j.is_error)) {
    const msg = `${text}\n${r.err}`.trim();
    throw new Error(loginHint('claude-cli', msg) || `Claude Code devolvió un error: ${msg.slice(0, 500) || `código ${r.code}`}`);
  }
  return text.trim();
}

async function askCodex(settings, system, user) {
  const bin = await findBinary('codex-cli', settings.cliPath);
  if (!bin) throw notInstalled('codex-cli');
  const outFile = path.join(scratchDir(), `respuesta-${process.pid}-${Date.now()}.txt`);
  const args = ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', '--color', 'never', '--output-last-message', outFile];
  if (settings.model) args.push('--model', settings.model);
  args.push('-');
  const r = await run(bin, args, { input: `${system}\n\n${user}`, cwd: scratchDir() });
  let text = '';
  try { text = fs.readFileSync(outFile, 'utf8'); } catch { /* sin archivo */ }
  try { fs.unlinkSync(outFile); } catch { /* nada */ }
  if (r.code !== 0 || !text.trim()) {
    const msg = `${r.err}\n${r.out}`.trim();
    throw new Error(loginHint('codex-cli', msg) || `Codex devolvió un error: ${msg.slice(-500) || `código ${r.code}`}`);
  }
  return text.trim();
}

/** Comprueba si la herramienta está instalada y con sesión, para la pantalla de Ajustes. */
async function check(provider, custom) {
  const t = TOOLS[provider];
  if (!t) return { ok: false, message: 'Proveedor desconocido.' };
  let bin;
  try { bin = await findBinary(provider, custom); } catch (e) { return { ok: false, message: e.message }; }
  if (!bin) return { ok: false, message: notInstalled(provider).message };
  const v = await run(bin, ['--version'], { timeout: 20000 }).catch((e) => ({ code: 1, out: '', err: e.message }));
  if (v.code !== 0) return { ok: false, path: bin, message: `Se encontró ${bin}, pero no arranca: ${(v.err || v.out).trim().slice(0, 300)}` };
  const version = (v.out || v.err).trim().split('\n')[0];
  if (provider === 'codex-cli') {
    const s = await run(bin, ['login', 'status'], { timeout: 20000 }).catch(() => ({ code: 1, out: '', err: '' }));
    const txt = `${s.out}\n${s.err}`.trim();
    const logged = s.code === 0 && /logged in/i.test(txt);
    return { ok: logged, path: bin, version, message: logged ? `${version} · ${txt.split('\n')[0]}` : `${version} · Sin sesión. Ejecuta «codex login» en la Terminal.` };
  }
  // Claude Code: una pregunta mínima confirma que la sesión funciona
  try {
    await askClaude({ cliPath: custom }, 'Responde solo con la palabra: listo', 'ping');
    return { ok: true, path: bin, version, message: `${version} · Sesión iniciada` };
  } catch (e) {
    return { ok: false, path: bin, version, message: `${version} · ${e.message}` };
  }
}

module.exports = { askClaude, askCodex, check, TOOLS };
