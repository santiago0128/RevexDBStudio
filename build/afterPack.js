'use strict';
/*
 * Tras empaquetar para Windows: pone el icono y la información de versión en RevexDBStudio.exe
 * usando resedit (JavaScript puro, no necesita Wine), para poder compilar también desde Linux/macOS.
 */
const fs = require('fs');
const path = require('path');

// electron-builder Arch: 1 = x64, 3 = arm64
const archName = (a) => (a === 3 ? 'arm64' : 'x64');

/** Deja solo los binarios nativos del sistema y la arquitectura de destino (better-sqlite3 y oracledb traen los de todos). */
function pruneNative(context, platform, resourcesDir) {
  const keep = `${platform}-${archName(context.arch)}`;
  const unpacked = path.join(resourcesDir, 'app.asar.unpacked', 'node_modules');
  const dirs = [path.join(unpacked, 'better-sqlite3', 'prebuilds'), path.join(unpacked, 'oracledb', 'build', 'Release')];
  let removed = 0;
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir)) if (f.endsWith('.node') && !f.includes(keep)) { fs.unlinkSync(path.join(dir, f)); removed++; }
  }
  if (!fs.existsSync(path.join(unpacked, 'better-sqlite3', 'prebuilds', `${keep}.node`))) throw new Error(`Falta el binario de better-sqlite3 para ${keep}`);
  console.log(`  • afterPack: binarios nativos para ${keep} (quitados ${removed} de otros sistemas)`);
}

exports.default = async function afterPack(context) {
  if (context.electronPlatformName === 'darwin') {
    const { productFilename } = context.packager.appInfo;
    pruneNative(context, 'darwin', path.join(context.appOutDir, `${productFilename}.app`, 'Contents', 'Resources'));
    // Electron trae ~400 carpetas de idioma dentro del framework: solo se necesitan español e inglés
    const fwRes = path.join(context.appOutDir, `${productFilename}.app`, 'Contents', 'Frameworks', 'Electron Framework.framework', 'Versions', 'A', 'Resources');
    if (process.env.KEEP_LPROJ !== '1' && fs.existsSync(fwRes)) {
      let n = 0;
      for (const d of fs.readdirSync(fwRes)) {
        if (d.endsWith('.lproj') && !/^(en|es)(_|\.)/.test(d)) { fs.rmSync(path.join(fwRes, d), { recursive: true, force: true }); n++; }
      }
      console.log(`  • afterPack: quitados ${n} idiomas de Electron (se dejan español e inglés)`);
    }
    return;
  }
  if (context.electronPlatformName === 'linux') { pruneNative(context, 'linux', path.join(context.appOutDir, 'resources')); return; }
  if (context.electronPlatformName !== 'win32') return;

  // Si se compila desde Linux/macOS, el módulo nativo de SQLite queda compilado para ese sistema:
  // se reemplaza por el binario precompilado para Windows guardado en build/native/win32-x64.
  pruneNative(context, 'win32', path.join(context.appOutDir, 'resources'));
  const ResEdit = await import('resedit');
  const PE = await import('pe-library');
  const { productFilename } = context.packager.appInfo;
  const exePath = path.join(context.appOutDir, `${productFilename}.exe`);
  const version = context.packager.appInfo.version;
  const [maj, min, pat] = version.split('.').map((n) => parseInt(n, 10) || 0);

  const exe = PE.NtExecutable.from(fs.readFileSync(exePath), { ignoreCert: true });
  const res = PE.NtExecutableResource.from(exe);

  const ico = ResEdit.Data.IconFile.from(fs.readFileSync(path.join(__dirname, 'icon.ico')));
  const groups = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries);
  const groupId = groups.length ? groups[0].id : 1;
  const lang = groups.length ? groups[0].lang : 1033;
  ResEdit.Resource.IconGroupEntry.replaceIconsForResource(res.entries, groupId, lang, ico.icons.map((i) => i.data));

  const vi = ResEdit.Resource.VersionInfo.fromEntries(res.entries)[0] || ResEdit.Resource.VersionInfo.createEmpty();
  vi.setFileVersion(maj, min, pat, 0, 1033);
  vi.setProductVersion(maj, min, pat, 0, 1033);
  vi.setStringValues({ lang: 1033, codepage: 1200 }, {
    FileDescription: 'RevexDBStudio',
    ProductName: 'RevexDBStudio',
    CompanyName: 'Revex',
    InternalName: 'RevexDBStudio',
    OriginalFilename: `${productFilename}.exe`,
    LegalCopyright: `Copyright © ${new Date().getFullYear()} Revex`,
    FileVersion: version,
    ProductVersion: version,
  });
  vi.outputToResourceEntries(res.entries);

  res.outputResource(exe);
  fs.writeFileSync(exePath, Buffer.from(exe.generate()));
  console.log('  • afterPack: icono y versión aplicados a', path.basename(exePath));
};
