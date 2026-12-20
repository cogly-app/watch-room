'use strict';
/**
 * Two rooms at once on the public broker: two hosts, two guests, each guest must get its own
 * host's film and nothing may cross over. Also checks the peer id namespace and what happens
 * when a code is already taken on the broker.
 *
 *   node test/rooms.e2e.cjs
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const puppeteer = require('puppeteer-core');

const ROOT = path.join(__dirname, '..');
const SHOTS = '/downloads/shots/rooms';
const PORT = 8165;
const CHROME = process.env.CHROME_PATH || '/usr/bin/google-chrome';
const FILM_A = '/tmp/room-a.mp4'; // 640x360
const FILM_B = '/tmp/room-b.mp4'; // 480x270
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
    };
  });
}

async function openHost(browser, base, film) {
  const page = await browser.newPage();
  await page.setViewport({ width: 1180, height: 900 });
  page.on('pageerror', (e) => problems.push('host pageerror: ' + e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') problems.push('host console: ' + m.text());
  });
  await page.goto(base + '/host.html', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#open', { visible: true, timeout: 20000 });
  await page.select('#capacity', '1');
  await page.click('#open');
  await waitFor(() => page.$eval('#code', (e) => /^[A-Z2-9]{4}$/.test(e.textContent)), 25000, 'room code');
  const code = await page.$eval('#code', (e) => e.textContent.trim());
  const link = await page.$eval('#link', (e) => e.value).catch(() => '');
  if (/127\.0\.0\.1|localhost/.test(link)) problems.push('localhost link handed to a host: ' + link);
  const input = await page.$('#file');
  await input.uploadFile(film);
  return { page, code, link };
}

async function openGuest(browser, base, code, name) {
  const page = await browser.newPage();
  await page.setViewport({ width: 1000, height: 760 });
  page.on('pageerror', (e) => problems.push('guest pageerror: ' + e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') problems.push('guest console: ' + m.text());
  });
  await page.goto(base + '/guest.html', { waitUntil: 'domcontentloaded' });
  await page.evaluate(
    (c, n) => {
      document.querySelector('#nameInput').value = n;
      document.querySelector('#codeInput').value = c;
    },
    code,
    name,
  );
  await page.click('#join');
  return page;
}

/** open a second room with a code that is already in use and watch what the broker does */
async function probeCollision(browser, base, takenCode) {
  const page = await browser.newPage();
  await page.goto(base + '/host.html', { waitUntil: 'domcontentloaded' });
  const out = await page.evaluate(
    (code) =>
      new Promise((resolve) => {
        const seen = { changed: null, ready: null };
        const timer = setTimeout(() => resolve(Object.assign({}, seen, { timedOut: true })), 25000);
        const room = window.Broker.host({
          code,
          onCodeChange: (fresh) => {
            seen.changed = fresh;
          },
          onReady: (live) => {
            seen.ready = live;
            if (seen.changed) {
              clearTimeout(timer);
              room.close();
              resolve(seen);
            }
          },
          onError: (err) => {
            seen.error = (err && err.type) || String(err);
          },
        });
      }),
    takenCode,
  );
  await page.close();
  return out;
}

async function main() {
  fs.mkdirSync(SHOTS, { recursive: true });
  const server = spawn('node', ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), BIND: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stderr.on('data', (d) => process.stderr.write('[server] ' + d));
  const base = `http://127.0.0.1:${PORT}`;
  let browser;
  try {
    for (let i = 0; i < 80; i++) {
      try {
        if ((await fetch(base + '/host.html')).ok) break;
      } catch {
        await sleep(150);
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

    // the peer id must carry the app namespace, not the bare code
    const probe = await browser.newPage();
    await probe.goto(base + '/host.html', { waitUntil: 'domcontentloaded' });
    results.namespace = await probe.evaluate(() => ({
      prefix: window.Broker.PREFIX,
      peerId: window.Broker.peerId('ABCD'),
    }));
    if (!/^turtlescinema-/.test(results.namespace.prefix)) problems.push('peer id is not namespaced: ' + results.namespace.prefix);
    if (results.namespace.peerId !== results.namespace.prefix + 'ABCD')
      problems.push('peer id does not use the prefix: ' + results.namespace.peerId);
    await probe.close();

    // two rooms, two films, at the same time
    const a = await openHost(browser, base, FILM_A);
    const b = await openHost(browser, base, FILM_B);
    results.rooms = { a: { code: a.code, link: a.link }, b: { code: b.code, link: b.link } };
    if (a.code === b.code) problems.push('both hosts got the same code: ' + a.code);

    const guestA = await openGuest(browser, base, a.code, 'ضيف أوضة A');
    const guestB = await openGuest(browser, base, b.code, 'ضيف أوضة B');

    await waitFor(
      async () => {
        const ga = await guestState(guestA);
        const gb = await guestState(guestB);
        return ga.video > 0 && gb.video > 0;
      },
      60000,
      'both guests to receive a stream',
    );

    await waitFor(
      async () => {
        const ga = await guestState(guestA);
        const gb = await guestState(guestB);
        return ga.t > 0.5 && gb.t > 0.5 && ga.w > 0 && gb.w > 0;
      },
      60000,
      'both guests to play',
    );

    const t1 = { a: await guestState(guestA), b: await guestState(guestB) };
    await sleep(2500);
    const t2 = { a: await guestState(guestA), b: await guestState(guestB) };

    results.guestA = Object.assign({}, t2.a, { playbackAdvanced: t2.a.t > t1.a.t });
    results.guestB = Object.assign({}, t2.b, { playbackAdvanced: t2.b.t > t1.b.t });
    results.hosts = {
      a: await a.page.$$eval('#guests li', (els) => els.map((e) => e.textContent)),
      b: await b.page.$$eval('#guests li', (els) => els.map((e) => e.textContent)),
    };

    // each guest must be watching its own host's film: the two films differ in size
    if (t2.a.w !== 640 || t2.a.h !== 360) problems.push('guest A is not on its own film: ' + t2.a.w + 'x' + t2.a.h);
    if (t2.b.w !== 480 || t2.b.h !== 270) problems.push('guest B is not on its own film: ' + t2.b.w + 'x' + t2.b.h);
    if (!results.guestA.playbackAdvanced || !results.guestB.playbackAdvanced)
      problems.push('playback did not advance in both rooms');
    if (results.hosts.a.length !== 1) problems.push('host A lists ' + results.hosts.a.length + ' guests, expected 1');
    if (results.hosts.b.length !== 1) problems.push('host B lists ' + results.hosts.b.length + ' guests, expected 1');
    if (results.hosts.a.join(' ').indexOf('أوضة B') !== -1) problems.push('host A lists guest B');
    if (results.hosts.b.join(' ').indexOf('أوضة A') !== -1) problems.push('host B lists guest A');

    results.shots = {};
    const pages = [
      ['host-a', a.page],
      ['host-b', b.page],
      ['guest-a', guestA],
      ['guest-b', guestB],
    ];
    for (const pair of pages) {
      results.shots[pair[0]] = path.join(SHOTS, pair[0] + '.png');
      await pair[1].screenshot({ path: results.shots[pair[0]] });
    }

    // a code that is already open on the broker: the room must move to a new code and say so
    const collision = await probeCollision(browser, base, a.code);
    results.collision = collision;
    if (!collision.changed) problems.push('a taken code was not replaced: ' + JSON.stringify(collision));
    if (collision.changed === a.code) problems.push('the replacement code is the same as the taken one');

    // the host's own screen when its code is taken: it must move to a new code and say so
    const occupant = await browser.newPage();
    await occupant.goto(base + '/host.html', { waitUntil: 'domcontentloaded' });
    const held = await occupant.evaluate(
      () =>
        new Promise((resolve) => {
          const room = window.Broker.host({
            code: 'FIXD',
            onReady: () => resolve(true),
            onError: () => resolve(false),
          });
          setTimeout(() => resolve(false), 20000);
        }),
    );
    const uiPage = await browser.newPage();
    await uiPage.goto(base + '/host.html', { waitUntil: 'domcontentloaded' });
    await uiPage.waitForSelector('#open', { visible: true });
    // pin the first code the host picks to the one already open on the broker
    await uiPage.evaluate(() => {
      window.Broker.newCode = () => 'FIXD';
    });
    await uiPage.select('#capacity', '1');
    await uiPage.click('#open');
    await waitFor(
      () => uiPage.$eval('#code', (e) => /^[A-Z2-9]{4}$/.test(e.textContent.trim()) && e.textContent.trim() !== 'FIXD'),
      30000,
      'host screen to move to a new code',
    );
    results.uiCollision = {
      occupantHeldCode: held,
      code: await uiPage.$eval('#code', (e) => e.textContent.trim()),
      status: await uiPage.$eval('#status', (e) => e.textContent.trim()),
      link: await uiPage.$eval('#link', (e) => e.value).catch(() => ''),
    };
    if (!held) problems.push('could not hold the code to force a collision');
    if (results.uiCollision.code === 'FIXD') problems.push('host screen kept the taken code');
    if (!/محجوز/.test(results.uiCollision.status)) problems.push('host was not told the code changed: ' + results.uiCollision.status);
    if (results.uiCollision.link && results.uiCollision.link.indexOf(results.uiCollision.code) === -1)
      problems.push('share link still points at the old code: ' + results.uiCollision.link);
    results.shots.uiCollision = path.join(SHOTS, 'host-code-changed.png');
    await uiPage.screenshot({ path: results.shots.uiCollision });
    await uiPage.close();
    await occupant.close();

    // and a guest who types a code nobody hosts gets a plain "no room" answer
    const staleGuest = await openGuest(browser, base, 'ZZZZ', 'ضيف كود غلط');
    await waitFor(
      () => staleGuest.$eval('#joinError', (e) => /مفيش أوضة/.test(e.textContent)).catch(() => false),
      25000,
      'wrong-code message',
    );
    results.wrongCodeStatus = await staleGuest.$eval('#joinError', (e) => e.textContent.trim());
    results.wrongCodeStatusLine = await staleGuest.$eval('#status', (e) => e.textContent.trim());

    results.problems = problems;
    console.log(JSON.stringify(results, null, 2));
    const ok = problems.length === 0;
    console.log(ok ? 'ROOMS PASS' : 'ROOMS FAIL');
    if (!ok) process.exitCode = 1;
  } catch (err) {
    console.error('FAILED: ' + err.message);
    console.error(JSON.stringify({ problems, results }, null, 2));
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
    server.kill('SIGKILL');
  }
}

main();
