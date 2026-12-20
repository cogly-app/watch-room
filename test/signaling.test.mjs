'use strict';
/**
 * Signaling smoke test. No dependencies, no browser:
 *   node test/signaling.test.mjs
 *
 * It boots the server on a spare port and drives the real HTTP/SSE API: create a room with
 * a capacity, join guests, relay an offer to one guest only, get the answer back tagged with
 * that guest, and check the room refuses the guest over capacity and closes when the host leaves.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const PORT = Number(process.env.TEST_PORT || 8091);
const base = `http://127.0.0.1:${PORT}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function post(pathname, body) {
  const res = await fetch(base + pathname, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

function openStream(pathname) {
  const controller = new AbortController();
  const queue = [];
  const waiters = [];

  const ready = (async () => {
    const res = await fetch(base + pathname, { signal: controller.signal, headers: { accept: 'text/event-stream' } });
    if (!res.ok) throw new Error('stream failed: ' + res.status);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let idx;
          while ((idx = buf.indexOf('\n\n')) >= 0) {
            const chunk = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const dataLines = chunk
              .split('\n')
              .filter((line) => line.startsWith('data:'))
              .map((line) => line.slice(5).trim());
            if (!dataLines.length) continue;
            let msg;
            try {
              msg = JSON.parse(dataLines.join('\n'));
            } catch {
              continue;
            }
            if (waiters.length) waiters.shift()(msg);
            else queue.push(msg);
          }
        }
      } catch {
        /* aborted */
      }
      while (waiters.length) waiters.shift()(null);
    })();
  })();

  function take(ms) {
    return new Promise((resolve, reject) => {
      const waiter = (msg) => {
        clearTimeout(timer);
        resolve(msg);
      };
      const timer = setTimeout(() => {
        const i = waiters.indexOf(waiter);
        if (i >= 0) waiters.splice(i, 1); // a timed-out waiter must not eat the next message
        reject(new Error('timeout'));
      }, ms);
      waiters.push(waiter);
    });
  }

  return {
    ready,
    async next(type, ms = 3000) {
      const deadline = Date.now() + ms;
      for (;;) {
        if (queue.length) {
          const msg = queue.shift();
          if (msg.type === type) return msg;
          continue;
        }
        const remaining = Math.max(1, deadline - Date.now());
        const msg = await take(remaining).catch(() => {
          throw new Error('timeout waiting for "' + type + '"');
        });
        if (msg === null) throw new Error('stream closed while waiting for "' + type + '"');
        if (msg.type === type) return msg;
      }
    },
    async expectNothing(type, ms = 700) {
      try {
        const msg = await this.next(type, ms);
        throw new Error('unexpected "' + type + '": ' + JSON.stringify(msg.data));
      } catch (err) {
        if (err.message.startsWith('unexpected')) throw err;
        return true; // timed out: good
      }
    },
    close() {
      controller.abort();
    },
  };
}

const child = spawn(process.execPath, ['server.js'], {
  cwd: root,
  env: { ...process.env, PORT: String(PORT), BIND: '127.0.0.1' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
child.stdout.on('data', () => {});
child.stderr.on('data', (d) => process.stderr.write('[server] ' + d));

let failed = false;

try {
  let up = false;
  for (let i = 0; i < 50 && !up; i++) {
    try {
      const res = await fetch(base + '/api/info');
      up = res.ok;
    } catch {
      await sleep(100);
    }
  }
  assert.ok(up, 'server did not start');

  const pages = await Promise.all(
    ['/', '/host', '/guest', '/style.css', '/rtc.js', '/transport.js', '/sfu.js'].map((p) => fetch(base + p)),
  );
  assert.deepEqual(
    pages.map((r) => r.status),
    [200, 200, 200, 200, 200, 200, 200],
    'static pages',
  );
  console.log('ok  static pages served');

  const room = await post('/api/room', { capacity: 2 });
  assert.equal(room.status, 200);
  assert.match(room.data.code, /^[A-Z2-9]{4}$/);
  assert.equal(room.data.capacity, 2);
  console.log('ok  room created:', room.data.code, 'capacity', room.data.capacity);

  const hostStream = openStream('/api/events?code=' + room.data.code + '&token=' + room.data.token);
  await hostStream.ready;
  const hostHello = await hostStream.next('hello');
  assert.deepEqual(hostHello.data.guests, []);
  console.log('ok  host stream open');

  const g1 = await post('/api/join', { code: room.data.code, name: 'first' });
  assert.equal(g1.status, 200);
  const joined1 = await hostStream.next('guest-joined');
  assert.equal(joined1.data.guestId, g1.data.guestId);
  console.log('ok  guest 1 joined, host notified');

  const s1 = openStream('/api/events?code=' + room.data.code + '&token=' + g1.data.token);
  await s1.ready;
  await s1.next('hello');

  const g2 = await post('/api/join', { code: room.data.code, name: 'second' });
  assert.equal(g2.status, 200);
  const joined2 = await hostStream.next('guest-joined');
  assert.equal(joined2.data.guestId, g2.data.guestId);
  const s2 = openStream('/api/events?code=' + room.data.code + '&token=' + g2.data.token);
  await s2.ready;
  await s2.next('hello');
  console.log('ok  guest 2 joined (capacity 2)');

  const third = await post('/api/join', { code: room.data.code, name: 'third' });
  assert.equal(third.status, 409, 'third guest refused');
  const missing = await post('/api/join', { code: 'ZZZZ', name: 'nobody' });
  assert.equal(missing.status, 404);
  console.log('ok  capacity enforced, unknown code refused');

  const offerSdp = { type: 'offer', sdp: 'v=0 fake-offer' };
  await post('/api/send', { code: room.data.code, token: room.data.token, type: 'offer', to: g1.data.guestId, data: { sdp: offerSdp } });
  const gotOffer = await s1.next('offer');
  assert.deepEqual(gotOffer.data.sdp, offerSdp);
  assert.equal(gotOffer.data.from, 'host');
  await s2.expectNothing('offer');
  console.log('ok  offer reached guest 1 only, tagged from host');

  const answerSdp = { type: 'answer', sdp: 'v=0 fake-answer' };
  await post('/api/send', { code: room.data.code, token: g1.data.token, type: 'answer', data: { sdp: answerSdp } });
  const gotAnswer = await hostStream.next('answer');
  assert.deepEqual(gotAnswer.data.sdp, answerSdp);
  assert.equal(gotAnswer.data.from, g1.data.guestId);
  console.log('ok  answer came back tagged with guest 1');

  const candidate = { candidate: 'candidate:1 1 udp 1 127.0.0.1 5000 typ host', sdpMid: '0', sdpMLineIndex: 0 };
  await post('/api/send', { code: room.data.code, token: g2.data.token, type: 'ice', data: candidate });
  const gotIce = await hostStream.next('ice');
  assert.deepEqual(gotIce.data.candidate, candidate.candidate);
  assert.equal(gotIce.data.from, g2.data.guestId);
  console.log('ok  ice from guest 2 tagged correctly');

  const badToken = await post('/api/send', { code: room.data.code, token: 'nope', type: 'offer', data: {} });
  assert.equal(badToken.status, 404);
  const badType = await post('/api/send', { code: room.data.code, token: room.data.token, type: 'evil', data: {} });
  assert.equal(badType.status, 400);
  const goneTarget = await post('/api/send', { code: room.data.code, token: room.data.token, type: 'offer', to: 'nobody', data: {} });
  assert.equal(goneTarget.status, 410);
  console.log('ok  guards: bad token, bad signal type, unknown guest');

  const info = await fetch(base + '/api/room?code=' + room.data.code).then((r) => r.json());
  assert.equal(info.guestCount, 2);
  assert.equal(info.capacity, 2);

  s1.close();
  const left = await hostStream.next('guest-left');
  assert.equal(left.data.guestId, g1.data.guestId);
  console.log('ok  guest 1 leaving is reported to the host');

  hostStream.close();
  await s2.next('host-left');
  const gone = await fetch(base + '/api/room?code=' + room.data.code).then((r) => r.json());
  assert.equal(gone.exists, false);
  console.log('ok  host leaving closes the room for the remaining guest');

  s2.close();
  console.log('\nall signaling tests passed');
} catch (err) {
  failed = true;
  console.error('\nFAILED:', err.message);
  console.error(err.stack);
} finally {
  try {
    child.kill('SIGKILL');
  } catch {
    /* ignore */
  }
  await sleep(150);
  process.exit(failed ? 1 : 0);
}
