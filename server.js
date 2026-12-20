'use strict';
/**
 * سينما السلاحف — signaling + static server.
 * Zero dependencies (node:http only). Run: node server.js
 *
 * The server never touches the film: it only introduces the machines to each other.
 * Media flows peer-to-peer (WebRTC). Rooms live in memory and die with the host.
 */

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT || 8080);
const BIND = process.env.BIND || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const ROOM_TTL_MS = 6 * 60 * 60 * 1000;
const HEARTBEAT_MS = 15_000;
const MAX_BODY = 256 * 1024;
const MAX_GUESTS = 5; // hard cap on the room; the UI warns long before this
const SIGNAL_TYPES = new Set(['offer', 'answer', 'ice', 'bye']);

/** @type {Map<string, Room>} */
const rooms = new Map();

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I, O, 0, 1

function newCode() {
  for (let attempt = 0; attempt < 100; attempt++) {
    const bytes = crypto.randomBytes(4);
    let code = '';
    for (let i = 0; i < 4; i++) code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
    if (!rooms.has(code)) return code;
  }
  throw new Error('could not allocate a room code');
}

const newToken = () => crypto.randomBytes(16).toString('hex');
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

/* ------------------------------------------------------------------ SSE ---- */

function openStream(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 2000\n\n');
  const timer = setInterval(() => {
    if (!res.writableEnded) res.write(': ping\n\n');
  }, HEARTBEAT_MS);
  res.on('close', () => clearInterval(timer));
}

function emit(res, type, data) {
  if (!res || res.writableEnded) return false;
  res.write(`data: ${JSON.stringify({ type, data: data === undefined ? null : data })}\n\n`);
  return true;
}

/** deliver now, or hold until that side's event stream attaches */
function emitTo(side, type, data) {
  if (!side) return false;
  if (side.res && !side.res.writableEnded) return emit(side.res, type, data);
  side.queue = side.queue || [];
  if (side.queue.length < 500) side.queue.push({ type, data });
  return true;
}

/* ---------------------------------------------------------------- utils ---- */

function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
  });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('body-too-large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('bad-json'));
      }
    });
    req.on('error', reject);
  });
}

function whoAmI(room, token) {
  if (!room || !token) return null;
  if (room.host && room.host.token === token) return { side: 'host', me: room.host };
  for (const guest of room.guests.values()) {
    if (guest.token === token) return { side: 'guest', me: guest };
  }
  return null;
}

function dropRoom(code) {
  const room = rooms.get(code);
  if (!room) return;
  for (const guest of room.guests.values()) emitTo(guest, 'host-left', {});
  rooms.delete(code);
}

/* --------------------------------------------------------------- static ---- */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

const PAGES = { '/': 'index.html', '/host': 'host.html', '/guest': 'guest.html' };

function serveStatic(req, res, pathname) {
  const rel = PAGES[pathname] || pathname.replace(/^\/+/, '');
  const file = path.join(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403).end('forbidden');
    return;
  }
  fs.readFile(file, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': buf.length,
      'Cache-Control': 'no-store',
    });
    res.end(buf);
  });
}

/* --------------------------------------------------------------- routes ---- */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;

  try {
    /* --- create a room (host) --- */
    if (pathname === '/api/room' && req.method === 'POST') {
      const body = await readBody(req);
      const code = newCode();
      const capacity = clamp(Number(body.capacity) || 1, 1, MAX_GUESTS);
      const room = {
        code,
        capacity,
        createdAt: Date.now(),
        host: { token: newToken(), res: null, queue: [] },
        guests: new Map(),
      };
      rooms.set(code, room);
      return json(res, 200, { code, token: room.host.token, capacity });
    }

    /* --- join a room (guest) --- */
    if (pathname === '/api/join' && req.method === 'POST') {
      const body = await readBody(req);
      const code = String(body.code || '').trim().toUpperCase();
      const room = rooms.get(code);
      if (!room) return json(res, 404, { error: 'room-not-found' });
      if (room.guests.size >= room.capacity) return json(res, 409, { error: 'room-full' });

      const name = String(body.name || '').slice(0, 40).trim() || 'ضيف';
      const guest = { token: newToken(), id: crypto.randomBytes(4).toString('hex'), name, res: null, queue: [] };
      room.guests.set(guest.id, guest);
      emitTo(room.host, 'guest-joined', { guestId: guest.id, name });
      return json(res, 200, {
        token: guest.token,
        guestId: guest.id,
        name,
        capacity: room.capacity,
        guestCount: room.guests.size,
      });
    }

    /* --- live event stream (host and guests) --- */
    if (pathname === '/api/events' && req.method === 'GET') {
      const code = String(url.searchParams.get('code') || '').toUpperCase();
      const room = rooms.get(code);
      const who = whoAmI(room, url.searchParams.get('token') || '');
      if (!room || !who) return json(res, 404, { error: 'room-not-found' });

      openStream(res);
      who.me.res = res; // a reconnect replaces the stale stream

      if (who.side === 'host') {
        emit(res, 'hello', {
          host: true,
          capacity: room.capacity,
          guests: [...room.guests.values()].map((g) => ({ guestId: g.id, name: g.name })),
        });
      } else {
        emit(res, 'hello', {
          guestId: who.me.id,
          hostPresent: Boolean(room.host.res),
          capacity: room.capacity,
          guestCount: room.guests.size,
        });
      }

      // anything the other side sent while this stream was down
      if (who.me.queue && who.me.queue.length) {
        for (const msg of who.me.queue.splice(0)) emit(res, msg.type, msg.data);
      }

      res.on('close', () => {
        const current = rooms.get(code);
        if (!current) return;
        if (current[who.side === 'host' ? 'host' : 'guests'] === undefined) return;

        if (who.side === 'host') {
          if (current.host.res !== res) return; // stale stream of a reconnected host
          dropRoom(code);
          return;
        }
        const guest = current.guests.get(who.me.id);
        if (!guest || guest.res !== res) return; // stale stream of a reconnected guest
        current.guests.delete(who.me.id);
        emitTo(current.host, 'guest-left', { guestId: who.me.id });
      });
      return;
    }

    /* --- relay one signal --- */
    if (pathname === '/api/send' && req.method === 'POST') {
      const body = await readBody(req);
      const code = String(body.code || '').toUpperCase();
      const room = rooms.get(code);
      const who = whoAmI(room, body.token);
      if (!room || !who) return json(res, 404, { error: 'room-not-found' });
      if (!SIGNAL_TYPES.has(body.type)) return json(res, 400, { error: 'bad-type' });

      if (who.side === 'host') {
        const target = room.guests.get(String(body.to || ''));
        if (!target) return json(res, 410, { error: 'peer-gone' });
        emitTo(target, body.type, { ...body.data, from: 'host' });
      } else {
        emitTo(room.host, body.type, { ...body.data, from: who.me.id });
      }
      return json(res, 200, { ok: true });
    }

    /* --- host closes the room --- */
    if (pathname === '/api/close' && req.method === 'POST') {
      const body = await readBody(req);
      const code = String(body.code || '').toUpperCase();
      const room = rooms.get(code);
      if (!room) return json(res, 200, { ok: true });
      if (whoAmI(room, body.token)?.side !== 'host') return json(res, 403, { error: 'not-host' });
      for (const guest of room.guests.values()) emitTo(guest, 'room-closed', {});
      if (room.host.res && !room.host.res.writableEnded) room.host.res.end();
      rooms.delete(code);
      return json(res, 200, { ok: true });
    }

    /* --- does this room exist? --- */
    if (pathname === '/api/room' && req.method === 'GET') {
      const code = String(url.searchParams.get('code') || '').toUpperCase();
      const room = rooms.get(code);
      return json(res, 200, {
        exists: Boolean(room),
        hostOnline: Boolean(room && room.host.res),
        capacity: room ? room.capacity : 0,
        guestCount: room ? room.guests.size : 0,
      });
    }

    /* --- what address should I hand to a guest on the same Wi-Fi? --- */
    if (pathname === '/api/info' && req.method === 'GET') {
      // the real port, not the default: the desktop app asks for port 0 and gets a free one
      const actual = (server.address() && server.address().port) || PORT;
      return json(res, 200, { port: actual, lanIps: lanIps(), maxGuests: MAX_GUESTS });
    }

    /* --- TURN credentials, if the operator added any --- */
    if (pathname === '/turn.json' && req.method === 'GET') {
      try {
        const text = fs.readFileSync(path.join(__dirname, 'turn.json'), 'utf8');
        JSON.parse(text);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(text);
      } catch {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end('[]');
      }
    }

    if (req.method === 'GET') return serveStatic(req, res, pathname);

    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' }).end('method not allowed');
  } catch (err) {
    if (err && (err.message === 'bad-json' || err.message === 'body-too-large')) {
      return json(res, 400, { error: err.message });
    }
    console.error(err);
    json(res, 500, { error: 'server-error' });
  }
});

function lanIps() {
  const ips = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const net of list || []) if (net.family === 'IPv4' && !net.internal) ips.push(net.address);
  }
  return ips;
}

/* rooms whose host vanished long ago, and rooms older than the TTL */
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    const hostGone = !room.host.res || room.host.res.writableEnded;
    if (now - room.createdAt > ROOM_TTL_MS || (hostGone && now - room.createdAt > 10 * 60 * 1000)) {
      dropRoom(code);
    }
  }
}, 60_000).unref();

/* ------------------------------------------------------------------ boot ---- */

/** open the default browser on this machine (used by the one-click launcher) */
function openBrowser(url) {
  const { spawn } = require('node:child_process');
  try {
    if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
    else if (process.platform === 'darwin') spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    else spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
  } catch {
    /* no browser to open: the URL is printed anyway */
  }
}

/**
 * Start listening. Used by the CLI (`node server.js`) and by the desktop app,
 * which asks for port 0 and gets a free port back.
 * @returns {Promise<{port:number, close:() => Promise<void>}>}
 */
function start({ port = PORT, bind = BIND, open = false, quiet = false } = {}) {
  return new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    server.once('error', onError);
    server.listen(port, bind, () => {
      server.removeListener('error', onError);
      const actual = server.address().port;
      if (!quiet) {
        console.log('');
        console.log('  سينما السلاحف شغالة');
        console.log(`  الهوست (نفس الجهاز):   http://localhost:${actual}/`);
        for (const ip of lanIps()) console.log(`  الضيف (نفس الشبكة):    http://${ip}:${actual}/`);
        console.log('');
      }
      if (open) openBrowser(`http://localhost:${actual}/host`);
      resolve({ port: actual, close: () => new Promise((done) => server.close(() => done())) });
    });
  });
}

if (require.main === module) {
  start({ open: process.env.OPEN === '1' }).catch((err) => {
    if (err.code === 'EADDRINUSE') {
      console.error('');
      console.error(`  البورت ${PORT} مشغول على الجهاز. جرّب بورت تاني:`);
      console.error(`  PORT=${PORT + 1} node server.js`);
      console.error('');
      process.exit(1);
    }
    throw err;
  });
}

module.exports = { server, start, lanIps };
