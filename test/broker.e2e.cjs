'use strict';
/**
 * Two-sided run through the public broker, with two separate browsers (as close to two devices
 * as this machine gets):
 *
 *   1. the host opens a room, the guest joins with the 4-letter code: the film must arrive with
 *      its sound, and the host must list the guest;
 *   2. the guest joins by pasting the whole link instead of the code;
 *   3. a wrong code must produce a plain human message, never a raw fetch error;
 *   4. when the guest closes, the host must drop it from the list.
 *
 *   node test/broker.e2e.cjs
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const puppeteer = require('puppeteer-core');

const ROOT = path.join(__dirname, '..');
const SHOTS = '/tmp/broker-shots';
const PORT = 8170;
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
    await sleep(250);
  }
  throw new Error('timeout waiting for ' + label);
}

function guestState(page) {
  return page.evaluate(() => {
    const v = document.querySelector('#remote');
    const s = v && v.srcObject;
    return {
      hasStream: Boolean(s),
      video: s ? s.getVideoTracks().length : 0,
      audio: s ? s.getAudioTracks().length : 0,
      w: v ? v.videoWidth : 0,
      h: v ? v.videoHeight : 0,
      t: v ? Number(v.currentTime.toFixed(2)) : 0,
      status: (document.querySelector('#status') || {}).textContent || '',
      error: (document.querySelector('#joinError') || {}).textContent || '',
      stageVisible: document.querySelector('#stageCard') ? !document.querySelector('#stageCard').hidden : false,
    };
  });
}

async function launch() {
  return puppeteer.launch({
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
}

async function main() {
  const server = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), BIND: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stderr.on('data', (d) => process.stderr.write('[server] ' + d));
  const base = `http://127.0.0.1:${PORT}`;

  let hostBrowser;
  let guestBrowser;
  try {
    for (let i = 0; i < 60; i++) {
      try {
        if ((await fetch(base + '/api/info')).ok) break;
      } catch {
        await sleep(100);
      }
    }

    /* ---------------- the host, on its own browser ---------------- */
    hostBrowser = await launch();
    const host = await hostBrowser.newPage();
    await host.setViewport({ width: 1180, height: 900 });
    host.on('pageerror', (e) => problems.push('host pageerror: ' + e.message));
    host.on('console', (m) => {
      if (m.type() === 'error' && !m.text().includes('404')) problems.push('host console: ' + m.text());
    });
    await host.goto(base + '/host.html', { waitUntil: 'domcontentloaded' });
    await host.waitForSelector('#open', { visible: true });
    await host.select('#capacity', '2');
    await host.evaluate(() => document.querySelector('#open').click());

    await waitFor(() => host.$eval('#code', (e) => /^[A-Z2-9]{4}$/.test(e.textContent)), 30000, 'room code');
    const code = await host.$eval('#code', (e) => e.textContent.trim());
    const link = await host.$eval('#link', (e) => e.value).catch(() => '');
    const linkLabel = await host.$eval('#linkLabel', (e) => e.textContent).catch(() => '');
    results.room = { code, link, linkLabel };
    if (link.includes('127.0.0.1') || link.includes('localhost')) {
      problems.push('the host is handing out a localhost link: ' + link);
    }

    /* ---------------- guest 1: the plain code, own browser ---------------- */
    guestBrowser = await launch();
    const guest = await guestBrowser.newPage();
    await guest.setViewport({ width: 1180, height: 900 });
    guest.on('pageerror', (e) => problems.push('guest pageerror: ' + e.message));
    guest.on('console', (m) => {
      if (m.type() === 'error' && !m.text().includes('404')) problems.push('guest console: ' + m.text());
    });
    await guest.goto(base + '/guest.html', { waitUntil: 'domcontentloaded' });
    await guest.evaluate((c) => {
      document.querySelector('#codeInput').value = c;
      document.querySelector('#nameInput').value = 'ضيف بالكود';
    }, code);
    await guest.evaluate(() => document.querySelector('#join').click());

    await waitFor(async () => {
      const names = await host.$$eval('#guests li b', (els) => els.map((e) => e.textContent));
      return names.length >= 1;
    }, 40000, 'host to see the guest arrive');

    // before anything is shared the guest must see the waiting card, never an empty player
    results.waiting = await guest.evaluate(() => {
      const stage = document.querySelector('#stageCard');
      const wait = document.querySelector('#waitCard');
      const video = document.querySelector('#remote');
      const rect = video ? video.getBoundingClientRect() : null;
      return {
        stageHidden: stage.hidden,
        waitVisible: !wait.hidden,
        waitCode: document.querySelector('#waitCode').textContent.trim(),
        waitText: document.querySelector('#waitText').textContent.trim(),
        cinema: document.body.classList.contains('cinema'),
        videoOnScreen: rect ? rect.width > 0 && rect.height > 0 : false,
      };
    });
    await guest.bringToFront();
    await guest.screenshot({ path: path.join(SHOTS, 'guest-waiting.png') });
    await host.bringToFront();

    const input = await host.$('#file');
    await input.uploadFile(VIDEO);

    await waitFor(async () => {
      const g = await guestState(guest);
      return g.video > 0;
    }, 45000, 'film to reach the guest');

    await guest.bringToFront();
    await waitFor(async () => {
      const g = await guestState(guest);
      return g.t > 0.5 && g.w > 0;
    }, 40000, 'guest playback to advance');

    const t1 = await guestState(guest);
    await sleep(2500);
    const t2 = await guestState(guest);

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
      peak = Math.max(peak, await guest.evaluate(() => (window.__rms ? window.__rms() : -1)));
      await sleep(200);
    }

    fs.mkdirSync(SHOTS, { recursive: true });
    await host.screenshot({ path: path.join(SHOTS, 'host.png') });
    await guest.screenshot({ path: path.join(SHOTS, 'guest-code.png') });

    results.byCode = {
      guest: t2,
      playbackAdvanced: t2.t > t1.t,
      audioPeak: Number(peak.toFixed(4)),
      hostList: await host.$$eval('#guests li', (els) => els.map((e) => e.textContent)),
      hostStats: await host.$eval('#stats', (e) => e.textContent),
    };

    /* ---------------- guest 2: pastes the whole link ---------------- */
    const guest2 = await guestBrowser.newPage();
    await guest2.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
    guest2.on('pageerror', (e) => problems.push('guest2 pageerror: ' + e.message));
    await guest2.goto(base + '/guest.html', { waitUntil: 'domcontentloaded' });
    // a link that has been passed around: different host, extra params, still the same room
    const pasted = 'https://example.github.io/watch-room/guest.html?code=' + code + '&utm_source=whatsapp';
    await guest2.evaluate((pastedLink) => {
      document.querySelector('#codeInput').value = pastedLink;
      document.querySelector('#nameInput').value = 'ضيف باللينك';
    }, pasted);
    await guest2.evaluate(() => document.querySelector('#join').click());

    await waitFor(async () => {
      const g = await guestState(guest2);
      return g.video > 0;
    }, 45000, 'film to reach the guest who pasted the link');
    await sleep(1200);
    results.byLink = { pasted, guest: await guestState(guest2) };
    results.byLink.hostList = await host.$$eval('#guests li', (els) => els.map((e) => e.textContent));
    await guest2.bringToFront();
    await guest2.screenshot({ path: path.join(SHOTS, 'guest-link.png') });

    /* ---------------- a wrong code ---------------- */
    const guest3 = await guestBrowser.newPage();
    await guest3.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
    await guest3.goto(base + '/guest.html', { waitUntil: 'domcontentloaded' });
    await guest3.evaluate(() => {
      document.querySelector('#codeInput').value = 'ZZZZ';
    });
    await guest3.evaluate(() => document.querySelector('#join').click());
    await waitFor(async () => {
      const g = await guestState(guest3);
      return g.error && g.error.length > 0;
    }, 30000, 'an answer for the wrong code');
    results.wrongCode = await guestState(guest3);
    await guest3.screenshot({ path: path.join(SHOTS, 'guest-wrong-code.png') });

    /* ---------------- the guest leaves, the host notices ---------------- */
    await guest.close();
    await waitFor(async () => {
      const names = await host.$$eval('#guests li b', (els) => els.map((e) => e.textContent));
      return !names.includes('ضيف بالكود');
    }, 30000, 'host to drop the guest that left');
    results.afterLeave = await host.$$eval('#guests li', (els) => els.map((e) => e.textContent));

    results.problems = problems;
    console.log(JSON.stringify(results, null, 2));

    const ok =
      results.byCode.guest.video > 0 &&
      results.byCode.guest.audio > 0 &&
      results.byCode.playbackAdvanced &&
      results.byCode.audioPeak > 0.01 &&
      results.byCode.hostList.length >= 1 &&
      results.waiting.stageHidden === true &&
      results.waiting.waitVisible === true &&
      results.waiting.videoOnScreen === false &&
      results.waiting.cinema === false &&
      results.waiting.waitCode === code &&
      results.byLink.guest.video > 0 &&
      results.wrongCode.error.includes('مفيش أوضة') &&
      !results.wrongCode.error.includes('fetch') &&
      results.afterLeave.length < results.byLink.hostList.length &&
      problems.length === 0;
    console.log(ok ? 'BROKER PASS' : 'BROKER FAIL');
    if (!ok) process.exitCode = 1;
  } catch (err) {
    console.error('FAILED: ' + err.message);
    console.error(JSON.stringify({ problems }, null, 2));
    process.exitCode = 1;
  } finally {
    if (guestBrowser) await guestBrowser.close().catch(() => {});
    if (hostBrowser) await hostBrowser.close().catch(() => {});
    server.kill('SIGKILL');
  }
}

main();
