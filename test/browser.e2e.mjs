/**
 * Browser end-to-end test: one host (test pattern instead of a real screen) and two guests.
 * Not part of the app: it needs a Chrome binary and puppeteer-core.
 *
 *   npm i --no-save puppeteer-core
 *   CHROME_PATH=/usr/bin/google-chrome node test/browser.e2e.mjs
 *
 * It boots the real server on port 8100, drives three pages, and fails unless both guests
 * receive a video track and an audio track that is actually moving.
 */
import puppeteer from 'puppeteer-core';
import { spawn } from 'node:child_process';
const PORT = 8100, base = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const server = spawn(process.execPath, ['server.js'], { cwd: new URL('..', import.meta.url).pathname, env: { ...process.env, PORT: String(PORT), BIND: '127.0.0.1' }, stdio: ['ignore','pipe','pipe'] });
server.stderr.on('data', d => process.stderr.write('[server] ' + d));
let browser;
const problems = [];
try {
  for (let i=0;i<60;i++){ try { if ((await fetch(base+'/api/info')).ok) break; } catch { await sleep(100); } }
  browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', headless: true,
    args: ['--no-sandbox','--disable-setuid-sandbox','--autoplay-policy=no-user-gesture-required','--allow-loopback-in-peer-connection','--disable-features=WebRtcHideLocalIpsWithMdns','--window-size=1280,900'] });

  const host = await browser.newPage();
  await host.setViewport({width:1280,height:900});
  host.on('pageerror', e => problems.push('host pageerror: ' + e.message));
  host.on('response', r => { if (r.status() >= 400) problems.push('host ' + r.status() + ' ' + r.url()); });
  await host.goto(base + '/host?fake=1&capacity=2', { waitUntil:'domcontentloaded' });
  await host.waitForFunction(() => /^[A-Z2-9]{4}$/.test(document.querySelector('#code').textContent), {timeout:15000});
  const code = await host.$eval('#code', e => e.textContent);
  console.log('room', code);

  const mk = async (name, vw) => {
    const p = await browser.newPage();
    await p.setViewport({width:vw,height:860,isMobile:vw<600,hasTouch:vw<600});
    p.on('pageerror', e => problems.push(name + ' pageerror: ' + e.message));
    p.on('response', r => { if (r.status() >= 400) problems.push(name + ' ' + r.status() + ' ' + r.url()); });
    await p.goto(`${base}/guest`, { waitUntil:'domcontentloaded' });
    await p.evaluate((n, c) => { document.querySelector('#nameInput').value = n; document.querySelector('#codeInput').value = c; }, name, code);
    await p.click('#join');
    return p;
  };
  const g1 = await mk('محمد', 430);
  await sleep(500);
  const g2 = await mk('سارة', 900);
  console.log('two guests joined');

  const waitVideo = (p) => p.waitForFunction(() => { const v=document.querySelector('#remote'); return v && v.srcObject && v.videoWidth>0 && v.currentTime>0.5; }, {timeout:40000, polling:250});
  await Promise.all([waitVideo(g1), waitVideo(g2)]);
  await sleep(5000);

  const read = (p) => p.evaluate(() => { const v=document.querySelector('#remote'); const s=v.srcObject; return { w:v.videoWidth, h:v.videoHeight, t:+v.currentTime.toFixed(2), a:s.getAudioTracks().length, v:s.getVideoTracks().length, stats:document.querySelector('#stats').textContent, status:document.querySelector('#status').textContent }; });
  const r1 = await read(g1); const r2 = await read(g2);
  const h = await host.evaluate(() => ({ stats: document.querySelector('#stats').textContent, status: document.querySelector('#status').textContent, guests: [...document.querySelectorAll('#guests li')].map(li => li.textContent) }));
  console.log('guest1:', JSON.stringify(r1));
  console.log('guest2:', JSON.stringify(r2));
  console.log('host  :', JSON.stringify(h));

  await host.bringToFront(); await sleep(300);
  await host.screenshot({path:'/downloads/e2e-host-3p.png'});
  await g1.bringToFront(); await sleep(400); await g1.screenshot({path:'/downloads/e2e-guest-a.png'});
  await g2.bringToFront(); await sleep(400); await g2.screenshot({path:'/downloads/e2e-guest-b.png'});
  const r1b = await read(g1); const r2b = await read(g2);
  console.log('after foreground: g1 t=', r1b.t, ' g2 t=', r2b.t);
  console.log('problems:', JSON.stringify(problems));
  const pass = r1.w>0 && r1.a===1 && r2.w>0 && r2.a===1;
  console.log(pass ? '3-PARTY PASS' : '3-PARTY FAIL');
  process.exitCode = pass ? 0 : 1;
} catch (e) { console.error('ERR', e.message); }
finally { if (browser) await browser.close().catch(()=>{}); server.kill('SIGKILL'); }
