'use strict';
/**
 * Broker end-to-end check: host and guest meet through the public PeerJS broker, not through
 * this machine's server. The pages are still served locally (that is only how a browser gets
 * an html file), but every signal travels over the internet.
 *
 *   node test/broker.e2e.cjs
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const puppeteer = require('puppeteer-core');

const ROOT = path.join(__dirname, '..');
const SHOTS = '/tmp/static-shots';
const PORT = 8180;
const CHROME = process.env.CHROME_PATH || '/usr/bin/google-chrome';
const VIDEO = process.env.TEST_VIDEO || '/tmp/test-film.mp4';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const problems = [];
const results = {};

async function waitFor(fn, timeout = 40000, label = 'condition') {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    try {
      if (await fn()) return true;
    } catch {
      /* keep waiting */
    }
    await sleep(300);
  }
  throw new Error('timeout waiting for ' + label);
}

function state(page) {
  return page.evaluate(() => {
    const v = document.querySelector('#remote');
    const s = v && v.srcObject;
    return {
      hasStream: Boolean(s),
      videoTracks: s ? s.getVideoTracks().length : 0,
      audioTracks: s ? s.getAudioTracks().length : 0,
      w: v ? v.videoWidth : 0,
      h: v ? v.videoHeight : 0,
      t: v ? Number(v.currentTime.toFixed(2)) : 0,
      status: (document.querySelector('#status') || {}).textContent || '',
    };
  });
}

async function main() {
  const server = spawn('python3', ['-m', 'http.server', String(PORT), '--bind', '127.0.0.1'], { cwd: path.join(ROOT, 'public'),
    cwd: path.join(ROOT, 'public'),
    
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stderr.on('data', (d) => process.stderr.write('[server] ' + d));
  const base = `http://127.0.0.1:${PORT}`;
  let browser;
  try {
    for (let i = 0; i < 60; i++) {
      try {
        if ((await fetch(base + '/host.html')).ok) break;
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

    const host = await browser.newPage();
    await host.setViewport({ width: 1180, height: 900 });
    host.on('pageerror', (e) => problems.push('host pageerror: ' + e.message));
    host.on('console', (m) => {
      // the 404s here are the point: the page probes for a local server, finds none, uses the broker
      if (m.type() === 'error' && !m.text().includes('404')) problems.push('host console: ' + m.text());
    });
    await host.goto(base + '/host.html', { waitUntil: 'domcontentloaded' });
    await host.waitForSelector('#open', { visible: true });
    await host.select('#capacity', '1');
    await host.evaluate(() => document.querySelector('#open').click());

    await waitFor(() => host.$eval('#code', (e) => /^[A-Z2-9]{4}$/.test(e.textContent)), 30000, 'broker room code');
    const code = await host.$eval('#code', (e) => e.textContent.trim());
    const link = await host.$eval('#link', (e) => e.value);
    const linkRowHidden = await host.$eval('#linkRow', (e) => e.hidden);
    const noLinkShown = await host.$eval('#noLinkNote', (e) => !e.hidden);
    results.room = { code, link, linkRowHidden, noLinkShown };
    if (/127\.0\.0\.1|localhost/.test(link)) problems.push('localhost link handed to the host: ' + link);
    // no local server and no public base here, so the host must lead with the code
    if (!linkRowHidden || !noLinkShown) problems.push('host should lead with the code when there is no shareable base');

    const guest = await browser.newPage();
    await guest.setViewport({ width: 1180, height: 900 });
    guest.on('pageerror', (e) => problems.push('guest pageerror: ' + e.message));
    guest.on('console', (m) => {
      if (m.type() === 'error' && !m.text().includes('404')) problems.push('guest console: ' + m.text());
    });
    await guest.goto(base + '/guest.html?code=' + code, { waitUntil: 'domcontentloaded' });
    await guest.evaluate(() => {
      document.querySelector('#nameInput').value = 'ضيف بروكر';
    });
    await guest.evaluate(() => document.querySelector('#join').click());

    await waitFor(async () => {
      const names = await host.$$eval('#guests li b', (els) => els.map((e) => e.textContent));
      return names.length >= 1;
    }, 40000, 'guest to reach the host over the broker');
    results.hostGuests = await host.$$eval('#guests li', (els) => els.map((e) => e.textContent));

    await host.bringToFront();
    const input = await host.$('#file');
    await input.uploadFile(VIDEO);

    await waitFor(async () => {
      const g = await state(guest);
      return g.videoTracks > 0;
    }, 45000, 'film to reach the guest');

    await guest.bringToFront();
    await waitFor(async () => {
      const g = await state(guest);
      return g.t > 0.5 && g.w > 0;
    }, 40000, 'guest playback to advance');

    const t1 = await state(guest);
    await sleep(2500);
    const t2 = await state(guest);

    const probe = await guest.evaluate(() => {
      const v = document.querySelector('#remote');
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
        return true;
      } catch {
        return false;
      }
    });
    let peak = 0;
    for (let i = 0; i < 10; i++) {
      const r = await guest.evaluate(() => (window.__rms ? window.__rms() : -1));
      peak = Math.max(peak, r);
      await sleep(200);
    }

    fs.mkdirSync(SHOTS, { recursive: true });
    await host.screenshot({ path: path.join(SHOTS, 'broker-host.png') });
    await guest.screenshot({ path: path.join(SHOTS, 'broker-guest.png') });

    results.guest = t2;
    results.playbackAdvanced = t2.t > t1.t;
    results.audio = { installed: probe, peakRms: Number(peak.toFixed(4)) };
    results.hostStats = await host.$eval('#stats', (e) => e.textContent);
    results.problems = problems;
    console.log(JSON.stringify(results, null, 2));

    const ok =
      results.guest.videoTracks > 0 &&
      results.guest.audioTracks > 0 &&
      results.playbackAdvanced &&
      results.audio.peakRms > 0.01 &&
      problems.length === 0;
    console.log(ok ? 'STATIC PASS' : 'STATIC FAIL');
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
