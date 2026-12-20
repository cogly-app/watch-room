'use strict';
/**
 * Broker mode: host and guest find each other through a public signaling server (PeerJS cloud)
 * instead of the little Node server, so nothing has to run on the host's machine and the two
 * sides can be on different networks.
 *
 *   host:  const room = Broker.host({ code, onGuest, onGuestLeft, onReady, onError })
 *          room.setStream(mediaStream) / room.setBitrate(bps) / room.stats() / room.close()
 *
 *   guest: const link = Broker.guest({ code, name, onStream, onError, onEnd })
 *          link.close()
 *
 * The film itself never touches the broker: it goes host -> guest directly over WebRTC.
 */
window.Broker = (function () {
  // The public PeerJS server is shared with every app that uses the library, so the peer id is
  // namespaced: a bare 4-letter code could collide with an unrelated app's id. The code the
  // host reads out is only the user-facing half; the id on the broker is PREFIX + code.
  const PREFIX = 'turtlescinema-v1-';
  const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I, O, 0, 1

  function newCode() {
    let code = '';
    const bytes = new Uint8Array(4);
    crypto.getRandomValues(bytes);
    for (let i = 0; i < 4; i++) code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
    return code;
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function sample(pc, last) {
    if (!pc) return { kbps: 0, width: 0, height: 0, fps: 0 };
    try {
      const report = await pc.getStats();
      let bytes = 0;
      let width = 0;
      let height = 0;
      let fps = 0;
      report.forEach((r) => {
        if (r.type !== 'outbound-rtp') return;
        const kind = r.kind || r.mediaType;
        if (kind === 'video') {
          bytes += r.bytesSent || 0;
          width = r.frameWidth || width;
          height = r.frameHeight || height;
          fps = r.framesPerSecond || fps;
        } else if (kind === 'audio') {
          bytes += r.bytesSent || 0;
        }
      });
      const now = Date.now();
      const kbps = last && now > last.ts ? Math.round(((bytes - last.bytes) * 8) / (now - last.ts)) : 0;
      return { bytes, ts: now, kbps, width, height, fps };
    } catch {
      return { kbps: 0, width: 0, height: 0, fps: 0 };
    }
  }

  /* -------------------------------------------------------------------- host -- */

  function host(opts) {
    const { onGuest, onGuestLeft, onReady, onError, onPeerState, onCodeChange } = opts;
    let code = String(opts.code || '').toUpperCase();
    let peer = null;
    let codeAttempts = 0;
    const conns = new Map(); // guestId -> DataConnection
    const calls = new Map(); // guestId -> MediaConnection
    const last = new Map(); // guestId -> last outbound sample
    let stream = null;
    let maxVideoBitrate = 3_000_000;
    let closed = false;

    // A room code is only a name on the broker, and the broker refuses a name that is already
    // open. If that happens the room takes another code and says so, instead of leaving the
    // host waiting on a room nobody can reach.
    function openPeer() {
      peer = new Peer(PREFIX + code, { debug: 0 });
      peer.on('open', () => onReady && onReady(code));
      peer.on('error', (err) => {
        const type = (err && err.type) || 'error';
        if (type === 'unavailable-id' && !closed && codeAttempts < 5) {
          codeAttempts++;
          const dead = peer;
          peer = null;
          try {
            dead.destroy();
          } catch {
            /* already gone */
          }
          let next = newCode();
          while (next === code) next = newCode();
          code = next;
          if (onCodeChange) onCodeChange(code);
          openPeer();
          return;
        }
        onError && onError(err);
      });

      peer.on('connection', (conn) => {
      conn.on('data', (msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'hello') {
          conns.set(conn.peer, conn);
          onGuest && onGuest(conn.peer, msg.name || 'ضيف');
          if (stream) callGuest(conn.peer);
        } else if (msg.type === 'bye') {
          conns.delete(conn.peer);
          endCall(conn.peer);
          last.delete(conn.peer);
          onGuestLeft && onGuestLeft(conn.peer);
        }
      });
      const gone = () => {
        if (!conns.delete(conn.peer)) return;
        endCall(conn.peer);
        last.delete(conn.peer);
        onGuestLeft && onGuestLeft(conn.peer);
      };
      conn.on('close', gone);
      conn.on('error', gone);
      });
    }

    openPeer();

    function endCall(id) {
      const call = calls.get(id);
      if (!call) return;
      calls.delete(id);
      try {
        call.close();
      } catch {
        /* already gone */
      }
    }

    async function tune(call) {
      try {
        const pc = call.peerConnection;
        if (!pc) return;
        const sender = pc.getSenders().find((s) => s.track && s.track.kind === 'video');
        if (!sender) return;
        const params = sender.getParameters();
        if (!params.encodings || !params.encodings.length) params.encodings = [{}];
        params.encodings[0].maxBitrate = maxVideoBitrate;
        await sender.setParameters(params);
      } catch {
        /* the browser will pick its own number */
      }
    }

    function callGuest(id) {
      endCall(id);
      if (!stream || closed) return;
      let call;
      try {
        call = peer.call(id, stream);
      } catch {
        return;
      }
      if (!call) return;
      calls.set(id, call);
      const pc = call.peerConnection;
      if (pc && onPeerState) {
        pc.addEventListener('connectionstatechange', () => onPeerState(id, pc.connectionState));
      }
      call.on('close', () => {
        if (calls.get(id) === call) calls.delete(id);
        if (onPeerState) onPeerState(id, 'closed');
      });
      call.on('error', () => {});
      // the video sender exists once the call has negotiated
      setTimeout(() => {
        if (calls.get(id) === call) tune(call);
      }, 500);
    }

    return {
      code,
      async setStream(next) {
        stream = next;
        if (!next) {
          for (const id of [...calls.keys()]) endCall(id);
          return;
        }
        for (const id of [...conns.keys()]) callGuest(id);
      },
      setBitrate(bps) {
        maxVideoBitrate = bps;
        for (const call of calls.values()) tune(call);
      },
      async stats() {
        const rows = [];
        for (const [id, call] of calls) {
          const s = await sample(call.peerConnection, last.get(id));
          last.set(id, s);
          rows.push({ id, kbps: s.kbps, width: s.width, height: s.height, fps: s.fps });
        }
        return rows;
      },
      guestCount() {
        return conns.size;
      },
      close() {
        closed = true;
        for (const id of [...calls.keys()]) endCall(id);
        for (const conn of conns.values()) {
          try {
            conn.close();
          } catch {
            /* ignore */
          }
        }
        try {
          peer.destroy();
        } catch {
          /* ignore */
        }
      },
    };
  }

  /* ------------------------------------------------------------------- guest -- */

  function guest(opts) {
    const { code, name, onStream, onError, onEnd, onState } = opts;
    const peer = new Peer({ debug: 0 });
    let conn = null;
    let call = null;
    let closed = false;

    peer.on('open', () => {
      if (closed) return;
      conn = peer.connect(PREFIX + code, { reliable: true });
      conn.on('open', () => {
        try {
          conn.send({ type: 'hello', name: name || 'ضيف' });
        } catch {
          /* ignore */
        }
      });
      conn.on('close', () => onState && onState('disconnected'));
      conn.on('error', () => {});
    });

    peer.on('call', (incoming) => {
      call = incoming;
      incoming.answer();
      incoming.on('stream', (s) => onStream && onStream(s));
      incoming.on('close', () => onEnd && onEnd('bye'));
      incoming.on('error', () => {});
    });

    // leaving the page must tell the host, not wait for a socket timeout
    const sayBye = () => {
      try {
        if (conn && conn.open) conn.send({ type: 'bye' });
      } catch {
        /* the socket is already gone */
      }
      try {
        peer.destroy();
      } catch {
        /* ignore */
      }
    };
    window.addEventListener('pagehide', sayBye);
    window.addEventListener('beforeunload', sayBye);

    peer.on('error', (err) => {
      const type = (err && err.type) || 'error';
      if (type === 'peer-unavailable') onError && onError('room-not-found');
      else if (type === 'network' || type === 'server-error' || type === 'socket-error') onError && onError('broker-down');
      else onError && onError(type);
    });

    return {
      close() {
        closed = true;
        try {
          if (call) call.close();
        } catch {
          /* ignore */
        }
        try {
          if (conn) conn.close();
        } catch {
          /* ignore */
        }
        try {
          peer.destroy();
        } catch {
          /* ignore */
        }
      },
    };
  }

  return { host, guest, newCode, sleep, PREFIX, peerId: (code) => PREFIX + String(code || '').toUpperCase() };
})();
