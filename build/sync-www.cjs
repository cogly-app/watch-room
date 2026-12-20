'use strict';
/**
 * Copies the web pages into the Android app assets, so the apk carries exactly the
 * pages in public/. The assets folder is generated, never edited by hand.
 *
 *   node build/sync-www.cjs
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'public');
const DEST = path.join(ROOT, 'android', 'app', 'src', 'main', 'assets', 'www');

fs.rmSync(DEST, { recursive: true, force: true });
fs.cpSync(SRC, DEST, { recursive: true });
const count = (function walk(dir) {
  let n = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    n += e.isDirectory() ? walk(path.join(dir, e.name)) : 1;
  }
  return n;
})(DEST);
console.log('synced ' + count + ' files into ' + path.relative(ROOT, DEST));
