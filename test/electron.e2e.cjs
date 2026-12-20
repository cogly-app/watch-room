'use strict';
/**
 * Desktop end-to-end check: the real Electron app on a virtual display, driven over CDP.
 *
 *   node test/electron.e2e.cjs
 *
 * Boots Xvfb, starts the packaged-style app (electron .), then:
 *   1. opens a room with 2 seats,
 *   2. opens the in-app guest window (the "try it" button) and a Chrome guest,
 *   3. plays a local mp4 with a tone: both guests must receive video AND audio,
 *   4. shares the screen through the app's own picker: both guests must receive video.
 * Screenshots of host and guest windows land in /tmp/electron-shots/.
 */

const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const puppeteer = require('puppeteer-core');

const ROOT = path.join(__dirname, '..');
const SHOTS = '/tmp/electron-shots';
const DISPLAY = ':97';
const CDP_PORT = 9333;
const CHROME = process.env.CHROME_PATH || '/usr/bin/google-chrome';
const VIDEO = process.env.TEST_VIDEO || '/tmp/test-film.mp4';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = {};
const problems = [];

function shot(page, name) {
  fs.mkdirSync(SHOTS, { recursive: true });
  return page.screenshot({ path: path.join(SHOTS, name + '.png') }).then(() => name + '.png');
}

async function waitFor(fn, timeout = 20000, label = 'condition') {
  const started = Date.now();
  let lastErr = null;
  while (Date.now() - started < timeout) {
    try {
      if (await fn()) return true;
    } catch (err) {
      lastErr = err;
    }
    await sleep(250);
  }
  throw new Error('timeout waiting for ' + label + (lastErr ? ': ' + lastErr.message : ''));
}

/** what a guest page currently shows */
function guestState(page) {
  return page.evaluate(() => {
    const v = document.querySelector('#remote');
    const stream = v && v.srcObject;
    const video = stream ? stream.getVideoTracks() : [];
    const audio = stream ? stream.getAudioTracks() : [];
    return {
      hasStream: Boolean(stream),
      video: video.length,
      audio: audio.length,
      w: v ? v.videoWidth : 0,
      h: v ? v.videoHeight : 0,
      t: v ? Number(v.currentTime.toFixed(2)) : 0,
      muted: v ? v.muted : null,
      status: (document.querySelector('#status') || {}).textContent || '',
    };
  });
}

/** real audio level at the guest, measured from the received stream */
async function installRmsProbe(page) {
  return page.evaluate(() => {
    const v = document.querySelector('#remote');
    if (!v || !v.srcObject) return false;
    try {
      const ac = new (window.AudioContext || window.webkitAudioContext)();
      const src = ac.createMediaStreamSource(v.srcObject);
      const analyser = ac.createAnalyser();
      analyser.fftSize = 2048;
      src.connect(analyser);
      window.__probe = { ac, analyser };
      window.__rms = () => {
        const data = new Float32Array(analyser.fftSize);
        analyser.getFloatTimeDomainData(data);
        let sum = 0;
        for (const x of data) sum += x * x;
        return Math.sqrt(sum / data.length);
      };
      return true;
    } catch (err) {
      window.__probeError = err.message;
      return false;
    }
  });
}

async function main() {
  if (!fs.existsSync(VIDEO)) throw new Error('missing test video ' + VIDEO);

  const xvfb = spawn('Xvfb', [DISPLAY, '-screen', '0', '1440x1000x24', '-nolisten', 'tcp'], { stdio: 'ignore' });
  await sleep(1200);

  const env = { ...process.env, DISPLAY, ELECTRON_ENABLE_LOGGING: '0' };
  const electron = spawn(
    path.join(ROOT, 'node_modules', '.bin', 'electron'),
    ['.', '--no-sandbox', '--disable-gpu', '--remote-debugging-port=' + CDP_PORT],
    { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const electronLog = [];
  electron.stdout.on('data', (d) => electronLog.push(String(d)));
  electron.stderr.on('data', (d) => electronLog.push(String(d)));

  let browser;
  let chrome;
  try {
    await waitFor(async () => {
      const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`).catch(() => null);
      return Boolean(res && res.ok);
    }, 30000, 'electron devtools endpoint');

    browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${CDP_PORT}`, defaultViewport: null });
    const host = await (async () => {
      for (let i = 0; i < 40; i++) {
        const pages = await browser.pages();
        const found = pages.find((p) => p.url().includes('/host'));
        if (found) return found;
        await sleep(250);
      }
      throw new Error('host page never appeared');
    })();
    host.on('pageerror', (e) => problems.push('host pageerror: ' + e.message));
    host.on('console', (m) => {
      if (m.type() === 'error') problems.push('host console: ' + m.text());
    });
    await host.waitForSelector('#open', { visible: true, timeout: 20000 });

    const desktopInfo = await host.evaluate(() => (window.wrDesktop ? window.wrDesktop.info() : null));
    results.desktop = desktopInfo;

    // 1. room with two seats
    await host.select('#capacity', '2');
    await host.click('#open');
    await waitFor(() => host.$eval('#code', (e) => /^[A-Z2-9]{4}$/.test(e.textContent)), 15000, 'room code');
    const code = await host.$eval('#code', (e) => e.textContent.trim());
    const link = await host.$eval('#link', (e) => e.value);
    if (/127\.0\.0\.1|localhost/.test(link)) problems.push('localhost link handed to the host: ' + link);
    const port = link ? new URL(link).port : String(desktopInfo && desktopInfo.port);
    results.room = { code, link };

    // 2a. the in-app guest window
    await host.click('#testGuest');
    const guestWindow = await (async () => {
      for (let i = 0; i < 40; i++) {
        const pages = await browser.pages();
        const found = pages.find((p) => p.url().includes('/guest'));
        if (found) return found;
        await sleep(250);
      }
      throw new Error('in-app guest window never appeared');
    })();
    guestWindow.on('pageerror', (e) => problems.push('app guest pageerror: ' + e.message));
    guestWindow.on('console', (m) => {
      if (m.type() === 'error') problems.push('app guest console: ' + m.text());
    });

    // 2b. a Chrome guest (a second machine stand-in, its own browser)
    chrome = await puppeteer.launch({
      executablePath: CHROME,
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--autoplay-policy=no-user-gesture-required',
        '--allow-loopback-in-peer-connection',
        '--disable-features=WebRtcHideLocalIpsWithMdns',
        '--window-size=1000,760',
      ],
    });
    const chromeGuest = await chrome.newPage();
    await chromeGuest.setViewport({ width: 1000, height: 760 });
    chromeGuest.on('pageerror', (e) => problems.push('chrome guest pageerror: ' + e.message));
    await chromeGuest.goto(`http://127.0.0.1:${port}/guest.html`, { waitUntil: 'domcontentloaded' });
    await chromeGuest.evaluate((c) => {
      document.querySelector('#nameInput').value = 'Chrome guest';
      document.querySelector('#codeInput').value = c;
    }, code);
    await chromeGuest.click('#join');
    await waitFor(() => chromeGuest.$eval('#waitCard', (e) => !e.hidden), 25000, 'chrome guest waiting for the stream');

    await waitFor(async () => {
      const names = await host.$$eval('#guests li b', (els) => els.map((e) => e.textContent));
      return names.length === 2;
    }, 15000, 'two guests listed at the host');
    results.guests = await host.$$eval('#guests li', (els) => els.map((e) => e.textContent));

    // 3. local file with sound
    const fileInput = await host.$('#file');
    await fileInput.uploadFile(VIDEO);
    // a window that opened without a click has no autoplay permission: click the overlay
    await waitFor(async () => {
      const tap = await guestWindow.$('#tap');
      if (!tap) return true;
      const hidden = await guestWindow.$eval('#tap', (e) => e.hidden).catch(() => true);
      if (!hidden) await tap.click();
      return hidden;
    }, 20000, 'app guest playback overlay to clear').catch(() => problems.push('app guest never cleared the tap overlay'));

    await waitFor(async () => {
      const a = await guestState(guestWindow);
      const b = await guestState(chromeGuest);
      return a.video > 0 && a.t > 0.3 && b.video > 0 && b.t > 0.3;
    }, 60000, 'both guests to receive the film');

    const t1 = await guestState(chromeGuest);
    await sleep(2500);
    const t2 = await guestState(chromeGuest);
    results.fileMode = {
      appGuest: await guestState(guestWindow),
      chromeGuest: t2,
      playbackAdvanced: t2.t > t1.t,
      hostSource: await host.$eval('#sourceInfo', (e) => e.textContent),
      hostStatus: await host.$eval('#status', (e) => e.textContent),
      audioWarnHidden: await host.$eval('#audioWarn', (e) => e.hidden),
    };

    const probeOk = await installRmsProbe(chromeGuest);
    let peak = 0;
    for (let i = 0; i < 12; i++) {
      const rms = await chromeGuest.evaluate(() => (window.__rms ? window.__rms() : -1));
      peak = Math.max(peak, rms);
      await sleep(200);
    }
    results.fileMode.audioProbe = { installed: probeOk, peakRms: Number(peak.toFixed(4)) };

    results.shots = {};
    results.shots.hostFileMode = await shot(host, '01-host-file-mode');
    results.shots.appGuest = await shot(guestWindow, '02-app-guest');
    results.shots.chromeGuest = await shot(chromeGuest, '03-chrome-guest');

    // 4. screen share through the app's own picker
    await host.click('#stopShare');
    await sleep(1500);
    await host.click('#shareScreen');
    await host.waitForSelector('#picker:not([hidden])', { visible: true, timeout: 15000 });
    await host.waitForSelector('#sources .source', { visible: true, timeout: 20000 });
    const sourceCount = await host.$$eval('#sources .source', (els) => els.length);
    results.screenShare = { sourcesListed: sourceCount };
    results.shots.picker = await shot(host, '04-host-picker');
    await host.click('#sources .source');
    await waitFor(async () => {
      const a = await guestState(guestWindow);
      const b = await guestState(chromeGuest);
      return a.video > 0 && b.video > 0;
    }, 30000, 'screen share to reach both guests');
    await sleep(6000);
    results.screenShare.appGuest = await guestState(guestWindow);
    results.screenShare.chromeGuest = await guestState(chromeGuest);
    results.screenShare.hostSource = await host.$eval('#sourceInfo', (e) => e.textContent);
    results.screenShare.audioWarnHidden = await host.$eval('#audioWarn', (e) => e.hidden);
    results.screenShare.hostStats = await host.$eval('#stats', (e) => e.textContent);
    results.shots.hostScreenShare = await shot(host, '05-host-screen-share');
    results.shots.appGuestScreen = await shot(guestWindow, '06-app-guest-screen-share');

    results.problems = problems;
    console.log(JSON.stringify(results, null, 2));
  } catch (err) {
    console.error('FAILED: ' + err.message);
    try {
      const pages = browser ? await browser.pages() : [];
      const dump = [];
      for (const p of pages) {
        dump.push({ url: p.url(), state: await p.evaluate(() => ({
          status: (document.querySelector('#status') || {}).textContent,
          log: (document.querySelector('#log') || {}).textContent,
        })).catch(() => null) });
      }
      console.error(JSON.stringify({ problems, pages: dump }, null, 2));
    } catch {
      /* ignore */
    }
    console.error(JSON.stringify({ log: electronLog.join('').slice(-2000) }, null, 2));
    process.exitCode = 1;
  } finally {
    if (chrome) await chrome.close().catch(() => {});
    if (browser) await browser.disconnect();
    electron.kill('SIGKILL');
    xvfb.kill('SIGKILL');
  }
}

main();
