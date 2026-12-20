'use strict';
/**
 * Phone end-to-end check: a phone-sized host and a phone-sized guest, real browsers.
 *
 *   node test/mobile.e2e.cjs
 *
 * Runs twice:
 *   1. the normal path (video.captureStream, what Android Chrome uses),
 *   2. ?force=canvas (the fallback for browsers without captureStream, e.g. iOS Safari).
 * Checks that the guest gets video AND audio, that the film fills the phone screen, that the
 * controls are inside the viewport, and that nothing scrolls sideways. Screenshots in
 * /tmp/mobile-shots/.
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const puppeteer = require('puppeteer-core');

const ROOT = path.join(__dirname, '..');
const SHOTS = '/tmp/mobile-shots';
const PORT = 8150;
const CHROME = process.env.CHROME_PATH || '/usr/bin/google-chrome';
const VIDEO = process.env.TEST_VIDEO || '/tmp/test-film.mp4';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ANDROID_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';

const results = {};
const problems = [];

async function waitFor(fn, timeout = 30000, label = 'condition') {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    try {
      if (await fn()) return true;
    } catch {
      /* keep waiting */
    }
    await sleep(250);
  }
  throw new Error('timeout waiting for ' + label);
}

function guestState(page) {
  return page.evaluate(() => {
    const v = document.querySelector('#remote');
    const stream = v && v.srcObject;
    const rect = v ? v.getBoundingClientRect() : null;
    const fsBtn = document.querySelector('#fs');
    const fsRect = fsBtn ? fsBtn.getBoundingClientRect() : null;
    return {
      hasStream: Boolean(stream),
      videoTracks: stream ? stream.getVideoTracks().length : 0,
      audioTracks: stream ? stream.getAudioTracks().length : 0,
      w: v ? v.videoWidth : 0,
      h: v ? v.videoHeight : 0,
      t: v ? Number(v.currentTime.toFixed(2)) : 0,
      cinema: document.body.classList.contains('cinema'),
      videoBox: rect ? { w: Math.round(rect.width), h: Math.round(rect.height), top: Math.round(rect.top) } : null,
      controlsInView: fsRect ? fsRect.top >= 0 && fsRect.bottom <= window.innerHeight + 1 : false,
      viewport: { w: window.innerWidth, h: window.innerHeight },
      sidewaysScroll: document.documentElement.scrollWidth - window.innerWidth,
      volumeSlider: (() => {
        const row = document.querySelector('#volRow');
        return row ? !row.hidden : null;
      })(),
      status: (document.querySelector('#status') || {}).textContent || '',
    };
  });
}

async function makePhone(browser, { ua, width, height, name }) {
  const page = await browser.newPage();
  await page.setUserAgent(ua);
  await page.setViewport({ width, height, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  page.on('pageerror', (e) => problems.push(name + ' pageerror: ' + e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') problems.push(name + ' console: ' + m.text());
  });
  return page;
}

async function run(base, browser, mode) {
  const hostQuery = mode === 'canvas' ? '/host?force=canvas' : '/host';
  const host = await makePhone(browser, { ua: ANDROID_UA, width: 412, height: 900, name: mode + ' host' });
  await host.goto(base + hostQuery, { waitUntil: 'domcontentloaded' });
  await host.waitForSelector('#open', { visible: true });

  const ui = await host.evaluate(() => ({
    shareHidden: document.querySelector('#shareScreen').hidden,
    fileMobileShown: !document.querySelector('#pickFileMobile').hidden,
    mobileNote: !document.querySelector('#mobileNote').hidden,
  }));

  await host.select('#capacity', '1');
  await host.click('#open');
  await waitFor(() => host.$eval('#code', (e) => /^[A-Z2-9]{4}$/.test(e.textContent)), 15000, 'room code');
  const code = await host.$eval('#code', (e) => e.textContent.trim());
  const link = await host.$eval('#link', (e) => e.value);
  if (/127\.0\.0\.1|localhost/.test(link)) problems.push('localhost link handed to the host: ' + link);
  const port = link ? new URL(link).port : String(PORT);

  const guest = await makePhone(browser, { ua: IPHONE_UA, width: 390, height: 844, name: mode + ' guest' });
  await guest.goto(`http://127.0.0.1:${port}/guest.html`, { waitUntil: 'domcontentloaded' });
  await guest.evaluate((c) => {
    document.querySelector('#codeInput').value = c;
    document.querySelector('#nameInput').value = 'ضيف موبايل';
  }, code);
  await guest.click('#join');
  await waitFor(() => guest.$eval('#waitCard', (e) => !e.hidden), 25000, 'guest waiting for the stream');

  // the phone host picks a film from storage
  // a hidden tab defers loading the film: the host tab has to be the visible one
  await host.bringToFront();
  const input = await host.$('#file');
  await input.uploadFile(VIDEO);
  await sleep(1500);
  const afterPick = await host.evaluate(() => {
    const p = document.querySelector('#preview');
    return {
      status: document.querySelector('#status').textContent,
      log: document.querySelector('#log').textContent.split('\n').slice(0, 6),
      preview: { src: Boolean(p.src), paused: p.paused, muted: p.muted, w: p.videoWidth, h: p.videoHeight, t: Number(p.currentTime.toFixed(2)), err: p.error && p.error.code },
    };
  });
  console.log('after pick:', JSON.stringify(afterPick, null, 1));

  await waitFor(async () => {
    const g = await guestState(guest);
    return g.videoTracks > 0;
  }, 30000, mode + ': film to reach the guest');

  // the guest has to be the visible tab for its playback and audio to run
  await guest.bringToFront();
  await waitFor(async () => {
    const g = await guestState(guest);
    return g.t > 0.5 && g.w > 0;
  }, 30000, mode + ': guest playback to advance');

  const t1 = await guestState(guest);
  await sleep(2500);
  const t2 = await guestState(guest);

  // sound actually arriving (Web Audio on the received stream)
  const probe = await guest.evaluate(() => {
    const v = document.querySelector('#remote');
    if (!v || !v.srcObject) return { ok: false };
    try {
      const ac = new (window.AudioContext || window.webkitAudioContext)();
      const src = ac.createMediaStreamSource(v.srcObject);
      const an = ac.createAnalyser();
      an.fftSize = 2048;
      src.connect(an);
      window.__rms = () => {
        const d = new Float32Array(an.fftSize);
        an.getFloatTimeDomainData(d);
        let s = 0;
        for (const x of d) s += x * x;
        return Math.sqrt(s / d.length);
      };
      return { ok: true };
    } catch (err) {
      return { ok: false, err: err.message };
    }
  });
  let peak = 0;
  for (let i = 0; i < 10; i++) {
    const r = await guest.evaluate(() => (window.__rms ? window.__rms() : -1));
    peak = Math.max(peak, r);
    await sleep(200);
  }

  fs.mkdirSync(SHOTS, { recursive: true });
  await host.screenshot({ path: path.join(SHOTS, mode + '-host.png') });
  await guest.screenshot({ path: path.join(SHOTS, mode + '-guest.png') });

  const out = {
    hostUI: ui,
    guest: t2,
    playbackAdvanced: t2.t > t1.t,
    audioProbe: { installed: probe.ok, peakRms: Number(peak.toFixed(4)), err: probe.err },
    hostStatus: await host.$eval('#status', (e) => e.textContent),
    hostSourceInfo: await host.$eval('#sourceInfo', (e) => e.textContent),
  };
  await host.close();
  await guest.close();
  return out;
}

async function main() {
  const server = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), BIND: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stderr.on('data', (d) => process.stderr.write('[server] ' + d));
  const base = `http://127.0.0.1:${PORT}`;
  let browser;
  try {
    for (let i = 0; i < 60; i++) {
      try {
        if ((await fetch(base + '/api/info')).ok) break;
      } catch {
        await sleep(100);
      }
    }
    browser = await puppeteer.launch({
      executablePath: CHROME,
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--autoplay-policy=no-user-gesture-required',
        '--allow-loopback-in-peer-connection',
        '--disable-features=WebRtcHideLocalIpsWithMdns',
      ],
    });

    results.normal = await run(base, browser, 'normal');
    results.canvas = await run(base, browser, 'canvas');
    results.problems = problems;
    console.log(JSON.stringify(results, null, 2));

    const ok =
      results.normal.guest.videoTracks > 0 &&
      results.normal.guest.audioTracks > 0 &&
      results.normal.playbackAdvanced &&
      results.normal.audioProbe.peakRms > 0.01 &&
      results.normal.guest.cinema &&
      results.normal.guest.controlsInView &&
      results.normal.guest.sidewaysScroll <= 1 &&
      results.canvas.guest.videoTracks > 0 &&
      results.canvas.guest.audioTracks > 0 &&
      results.canvas.playbackAdvanced &&
      problems.length === 0;
    console.log(ok ? 'MOBILE PASS' : 'MOBILE FAIL');
    if (!ok) process.exitCode = 1;
  } catch (err) {
    console.error('FAILED: ' + err.message);
    console.error(JSON.stringify({ problems }, null, 2));
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
    server.kill('SIGKILL');
  }
}

main();
