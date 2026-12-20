'use strict';
/**
 * Builds the browser version for Windows: the same web app, with a Node runtime inside the
 * folder, so it runs by double-clicking one file and nothing gets installed.
 *
 *   node build/make-web.mjs
 *
 * Produces dist/WatchRoom-web-win-x64.zip:
 *   START-WATCH-ROOM.bat   double-click this
 *   node.exe               the runtime the .bat starts
 *   server.js, public/     the app
 */

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const CACHE = path.join(ROOT, 'build', 'cache');
const BUNDLE = path.join(ROOT, 'web-bundle', 'WatchRoom-web');
const NODE_VERSION = 'v16.20.2'; // the newest runtime whose zip still fits a 25 MiB upload cap
const NODE_URL = `https://nodejs.org/dist/${NODE_VERSION}/win-x64/node.exe`;

const BAT = [
  '@echo off',
  'title Watch Room - Odet El Farga',
  'chcp 65001 >nul',
  'cd /d "%~dp0"',
  'echo.',
  'echo   Watch Room is starting. The browser opens by itself.',
  'echo   Keep this window open while the room is running.',
  'echo   Close it (or press Ctrl+C) to close the room.',
  'echo.',
  'set OPEN=1',
  'node.exe server.js',
  'if errorlevel 1 (',
  '  echo.',
  '  echo   The server stopped. Press any key to close.',
  '  pause >nul',
  ')',
  '',
].join('\r\n');

function sh(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { stdio: 'inherit', ...opts });
  if (res.status !== 0) throw new Error(cmd + ' failed with ' + res.status);
}

async function ensureNodeExe() {
  const target = path.join(CACHE, 'node.exe');
  if (fs.existsSync(target) && fs.statSync(target).size > 20 * 1024 * 1024) return target;
  fs.mkdirSync(CACHE, { recursive: true });
  console.log('downloading ' + NODE_URL);
  const res = await fetch(NODE_URL);
  if (!res.ok) throw new Error('download failed: HTTP ' + res.status);
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(target, buf);
  console.log('node.exe: ' + (buf.length / 1048576).toFixed(1) + ' MB');
  return target;
}

async function main() {
  const nodeExe = await ensureNodeExe();

  fs.rmSync(BUNDLE, { recursive: true, force: true });
  fs.mkdirSync(BUNDLE, { recursive: true });

  fs.copyFileSync(path.join(ROOT, 'server.js'), path.join(BUNDLE, 'server.js'));
  fs.cpSync(path.join(ROOT, 'public'), path.join(BUNDLE, 'public'), { recursive: true });
  fs.copyFileSync(nodeExe, path.join(BUNDLE, 'node.exe'));
  fs.writeFileSync(path.join(BUNDLE, 'START-WATCH-ROOM.bat'), BAT, 'utf8');
  fs.copyFileSync(path.join(ROOT, 'build', 'web-readme.txt'), path.join(BUNDLE, 'READ-ME-FIRST.txt'));

  fs.mkdirSync(DIST, { recursive: true });
  const zipName = 'WatchRoom-web-win-x64.zip';
  const zipPath = path.join(DIST, zipName);
  fs.rmSync(zipPath, { force: true });
  sh('zip', ['-r', '-q', '-9', zipPath, 'WatchRoom-web'], { cwd: path.join(ROOT, 'web-bundle') });

  const zip = fs.statSync(zipPath).size;
  console.log('');
  console.log('bundle: ' + BUNDLE);
  console.log('zip:    ' + zipPath + '  (' + (zip / 1048576).toFixed(1) + ' MB)');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
