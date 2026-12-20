'use strict';
/**
 * Builds the Windows desktop app (Electron) on a Linux machine.
 *
 *   node build/make-win.mjs
 *
 * Produces dist/OdetElFarga-win32-x64/ (double-click OdetElFarga.exe) and a zip of it.
 * No wine, no installer: electron-packager just lays the Windows Electron runtime next to
 * our own files, which is exactly what a portable app is.
 */

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const OUT_NAME = 'TurtlesCinema';
const KEEP_LOCALES = new Set(['en-US.pak', 'ar.pak']);

function sh(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { stdio: 'inherit', ...opts });
  if (res.status !== 0) throw new Error(cmd + ' failed with ' + res.status);
}

function dirSize(dir) {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += dirSize(full);
    else total += fs.statSync(full).size;
  }
  return total;
}

async function main() {
  const { packager } = await import('@electron/packager');
  fs.mkdirSync(DIST, { recursive: true });

  const [appDir] = await packager({
    dir: ROOT,
    name: OUT_NAME,
    executableName: OUT_NAME,
    platform: 'win32',
    arch: 'x64',
    out: DIST,
    overwrite: true,
    asar: true,
    prune: true,
    icon: path.join(ROOT, 'build', 'icon.ico'),
    appVersion: require(path.join(ROOT, 'package.json')).version,
    appCopyright: 'سينما السلاحف',
    win32metadata: {
      CompanyName: 'Abdelfattah Khaled',
      FileDescription: 'سينما السلاحف — شارك شاشتك أو فيلم من جهازك',
      ProductName: 'سينما السلاحف',
      InternalName: OUT_NAME,
      OriginalFilename: OUT_NAME + '.exe',
    },
    // nothing but the app itself goes in: no build output, no tests, no dev modules
    ignore: (relativePath) => {
      const p = relativePath.replace(/\\/g, '/').replace(/^\.?\//, '');
      if (p === '') return false;
      return (
        p === 'dist' || p === 'test' || p === 'web-bundle' || p === 'node_modules' || p === '.git' ||
        p.startsWith('dist/') || p.startsWith('test/') || p.startsWith('web-bundle/') ||
        p.startsWith('node_modules/') || p.startsWith('.git/') || p.startsWith('build/cache')
      );
    },
  });

  // drop the 50-odd Chromium locales nobody here will ever use
  const locales = path.join(appDir, 'locales');
  if (fs.existsSync(locales)) {
    for (const file of fs.readdirSync(locales)) {
      if (!KEEP_LOCALES.has(file)) fs.rmSync(path.join(locales, file), { force: true });
    }
  }

  // the packager's own readme is about the tool, not about this app
  for (const junk of ['version', 'resources/default_app.asar']) {
    fs.rmSync(path.join(appDir, junk), { force: true, recursive: true });
  }

  const zipName = OUT_NAME + '-win-x64.zip';
  const zipPath = path.join(DIST, zipName);
  fs.rmSync(zipPath, { force: true });
  if (process.platform === 'win32') {
    // no zip.exe on a Windows runner: PowerShell does the same job
    sh('powershell', [
      '-NoProfile',
      '-Command',
      `Compress-Archive -Path '${OUT_NAME}-win32-x64' -DestinationPath '${zipPath}' -Force`,
    ], { cwd: DIST });
  } else {
    sh('zip', ['-r', '-q', '-9', zipName, OUT_NAME + '-win32-x64'], { cwd: DIST });
  }

  const raw = dirSize(appDir);
  const zip = fs.statSync(zipPath).size;
  console.log('');
  console.log('app folder: ' + appDir);
  console.log('unpacked:   ' + (raw / 1048576).toFixed(1) + ' MB');
  console.log('zip:        ' + zipPath + '  (' + (zip / 1048576).toFixed(1) + ' MB)');
  console.log('exe:        ' + path.join(appDir, OUT_NAME + '.exe'));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
