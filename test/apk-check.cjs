'use strict';
/**
 * Proof that the Android app can actually load its pages from inside the APK.
 *
 *   node test/apk-check.cjs android/app/build/outputs/apk/debug/app-debug.apk
 *
 * There is no emulator in this environment, so this checks the exact chain the WebView uses,
 * against the real APK:
 *
 *   1. the start URL the app loads (read from MainActivity.java) is under the host the
 *      WebViewAssetLoader answers for, and its path starts with the prefix the loader registers;
 *   2. every URL the pages can navigate to (href, src, location.href, new URL(..., location))
 *      resolves to a path the loader can serve;
 *   3. that path exists as a real file inside the APK's assets/ — which is exactly what
 *      AssetsPathHandler opens (it strips the registered prefix and calls AssetManager.open);
 *   4. nothing is an absolute path like "/host": those leave the app's own directory, hit the
 *      network, and fail with ERR_NAME_NOT_RESOLVED — the bug this file exists to catch.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const APK = process.argv[2] || path.join(__dirname, '..', 'android/app/build/outputs/apk/debug/app-debug.apk');
const MAIN = path.join(__dirname, '..', 'android/app/src/main/java/com/abdelfattah/watchroom/MainActivity.java');
const ORIGIN = 'https://appassets.androidplatform.net';

const problems = [];
const checked = [];

function unzipList(apk) {
  return execFileSync('unzip', ['-Z1', apk], { encoding: 'utf8' }).split('\n').filter(Boolean);
}

function unzipFile(apk, entry) {
  return execFileSync('unzip', ['-p', apk, entry], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
}

function main() {
  if (!fs.existsSync(APK)) throw new Error('apk not found: ' + APK);
  const entries = unzipList(APK);

  /* ---- 1. the start URL and the loader prefix, from the real source ---- */
  const java = fs.readFileSync(MAIN, 'utf8');
  const startUrl = (java.match(/START_URL\s*=\s*"([^"]+)"/) || [])[1];
  const prefix = (java.match(/addPathHandler\(\s*"([^"]+)"/) || [])[1];
  if (!startUrl) problems.push('could not read START_URL from MainActivity.java');
  if (!prefix) problems.push('could not read the registered path prefix from MainActivity.java');
  if (startUrl && !startUrl.startsWith(ORIGIN + prefix)) {
    problems.push(`start url ${startUrl} is not under ${ORIGIN}${prefix} — the loader would not answer it`);
  }
  console.log('start url :', startUrl);
  console.log('prefix    :', prefix);

  /* the loader must be installed before the first load, or the first page goes to the network */
  const setClientAt = java.indexOf('setWebViewClient');
  const loadAt = java.indexOf('loadUrl');
  if (setClientAt < 0 || loadAt < 0 || setClientAt > loadAt) {
    problems.push('setWebViewClient is not called before loadUrl');
  }

  /* ---- 2. every URL the pages can reach ---- */
  const pages = entries.filter((e) => /^assets\/www\/.*\.(html|js|css|webmanifest)$/.test(e));
  if (!pages.length) problems.push('no web pages inside the APK assets');
  const assetSet = new Set(entries);

  const targets = new Map(); // url -> where it came from
  const add = (raw, from) => {
    if (!raw) return;
    const value = raw.trim();
    if (!value || value.startsWith('#') || value.startsWith('data:') || value.startsWith('mailto:')) return;
    if (/^https?:\/\//i.test(value) && !value.startsWith(ORIGIN)) return; // a real outside link
    let resolved;
    try {
      resolved = new URL(value, startUrl).href;
    } catch {
      problems.push(`unparseable url "${value}" in ${from}`);
      return;
    }
    if (!targets.has(resolved)) targets.set(resolved, from);
  };

  for (const page of pages) {
    const text = unzipFile(APK, page);
    const name = page.replace('assets/www/', '');
    for (const m of text.matchAll(/(?:href|src)\s*=\s*"([^"]+)"/g)) add(m[1], name);
    for (const m of text.matchAll(/location\.href\s*=\s*([^;]+);/g)) {
      const expr = m[1];
      const literal = expr.match(/'([^']+)'/);
      const urlCall = expr.match(/new URL\(\s*'([^']+)'\s*,\s*location\.href\s*\)/);
      if (urlCall) add(urlCall[1], name + ' (new URL)');
      else if (literal && !literal[1].includes('+')) add(literal[1], name + ' (location.href)');
    }
    for (const m of text.matchAll(/new URL\(\s*'([^']+)'\s*,\s*location\.href\s*\)/g)) add(m[1], name + ' (new URL)');
  }

  /* ---- 3. resolve each one the way AssetsPathHandler does ---- */
  for (const [url, from] of targets) {
    const parsed = new URL(url);
    if (parsed.origin !== ORIGIN) {
      problems.push(`${url} (from ${from}) is not on ${ORIGIN} — the WebView would go to the network`);
      continue;
    }
    if (!parsed.pathname.startsWith(prefix)) {
      problems.push(`${url} (from ${from}) is outside the loader prefix ${prefix} — ERR_NAME_NOT_RESOLVED`);
      continue;
    }
    const assetPath = 'assets/' + parsed.pathname.slice(prefix.length);
    const exists = assetSet.has(assetPath);
    checked.push({ url: parsed.pathname, asset: assetPath, exists, from });
    if (!exists) problems.push(`${url} (from ${from}) has no file ${assetPath} in the apk`);
  }

  /* ---- 4. absolute paths are the classic way to break this ---- */
  for (const page of pages) {
    const text = unzipFile(APK, page);
    for (const m of text.matchAll(/(?:href|src)\s*=\s*"\/(?!\/)([^"]*)"/g)) {
      problems.push(`${page}: absolute path "/${m[1]}" — it leaves the app directory`);
    }
    for (const m of text.matchAll(/location\.href\s*=\s*'\/(?!\/)([^']*)'/g)) {
      problems.push(`${page}: absolute location.href "/${m[1]}"`);
    }
    // a link built in javascript: link.href = '/host' + ... — this is how the app broke
    for (const m of text.matchAll(/\.href\s*=\s*['"]\/(?!\/)([^'"]*)['"]/g)) {
      problems.push(`${page}: absolute .href "/${m[1]}" — it leaves the app directory`);
    }
    for (const m of text.matchAll(/location\.(?:replace|assign)\(\s*['"]\/(?!\/)([^'"]*)['"]/g)) {
      problems.push(`${page}: absolute navigation "/${m[1]}"`);
    }
  }

  console.log('');
  console.log('url -> asset inside the apk');
  for (const row of checked) {
    console.log(`  ${row.exists ? 'ok  ' : 'MISS'} ${row.url}  ->  ${row.asset}`);
  }

  console.log('');
  if (problems.length) {
    console.log('PROBLEMS:');
    for (const p of problems) console.log('  - ' + p);
    console.log('APK CHECK FAIL');
    process.exit(1);
  }
  console.log(`APK CHECK PASS — ${checked.length} urls, all served from assets/www`);
}

main();
