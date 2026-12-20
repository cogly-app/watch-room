'use strict';
/**
 * Transport layer: everything that knows how media actually moves.
 *
 * The app (host.js / guest.js) only ever talks to this interface, so the day the room
 * outgrows peer-to-peer, an SFU implementation (LiveKit) drops in here and the UI does
 * not change. See sfu.js for the shape that has to be filled in.
 *
 *   host:  Transport.hostMesh({ send, iceServers, onPeerState, onStats })
 *   guest: Transport.guestMesh({ send, iceServers, onState, onStats, onStream, onEnd })
 */
window.Transport = (function () {
  // 1 host + 4 guests is where mesh stops being sane: every extra guest is another
  // full encode and another copy of the film going up your line.
  const MAX_MESH_PEERS = 4;

  const DEG = new URLSearchParams(location.search).get('deg');
  // the cap the host picks in the UI; also the number that decides how many guests fit
  let maxVideoBitrate = 3_000_000;

  async function tuneVideoSender(sender, track) {
    track.contentHint = 'motion';
    if (DEG === 'skip') return;
    try {
      const params = sender.getParameters();
      if (!params.encodings || !params.encodings.length) params.encodings = [{}];
      params.encodings[0].maxBitrate = maxVideoBitrate;
      if (DEG === 'none') delete params.degradationPreference;
      else
        // default: keep the picture sharp. Under a weak link the frame rate dips before the
        // resolution does, which reads far better on a film than a 320x180 blur.
        params.degradationPreference =
          DEG === 'bal' ? 'balanced' : DEG === 'mf' ? 'maintain-framerate' : 'maintain-resolution';
      await sender.setParameters(params);
    } catch {
      /* browser refused the hint, defaults are fine */
    }
  }

  async function outboundSample(pc) {
    const report = await pc.getStats();
    let bytes = 0;
    let width = 0;
    let height = 0;
    let fps = 0;
    report.forEach((r) => {
      const kind = r.kind || r.mediaType;
      if (r.type !== 'outbound-rtp') return;
      if (kind === 'video') {
        bytes += r.bytesSent || 0;
        width = r.frameWidth || width;
        height = r.frameHeight || height;
        fps = r.framesPerSecond || fps;
      } else if (kind === 'audio') {
        bytes += r.bytesSent || 0;
      }
    });
    return { bytes, width, height, fps, ts: Date.now() };
  }

  async function inboundSample(pc) {
    const report = await pc.getStats();
    let bytes = 0;
    let width = 0;
    let height = 0;
    let fps = 0;
    report.forEach((r) => {
      const kind = r.kind || r.mediaType;
      if (r.type !== 'inbound-rtp') return;
      if (kind === 'video') {
        bytes += r.bytesReceived || 0;
        width = r.frameWidth || width;
        height = r.frameHeight || height;
        fps = r.framesPerSecond || fps;
      } else if (kind === 'audio') {
        bytes += r.bytesReceived || 0;
      }
    });
    return { bytes, width, height, fps, ts: Date.now() };
  }

  function kbpsBetween(prev, next) {
    if (!prev || next.ts <= prev.ts) return 0;
    return Math.round(((next.bytes - prev.bytes) * 8) / (next.ts - prev.ts));
  }

  /* ------------------------------------------------------------------ host -- */

  function hostMesh(opts) {
    const { send, iceServers, onPeerState, onStats } = opts;
    const peers = new Map(); // guestId -> { pc, pending, last }
    const known = new Set(); // every guest in the room, sharing or not
    let stream = null;

    function closePeer(id) {
      const peer = peers.get(id);
      if (!peer) return;
      peers.delete(id);
      try {
        peer.pc.close();
      } catch {
        /* ignore */
      }
    }

    async function offerTo(id) {
      closePeer(id);
      if (!stream) return;

      const pc = new RTCPeerConnection({ iceServers });
      const peer = { pc, pending: [], last: null };
      peers.set(id, peer);

      pc.onicecandidate = (ev) => {
        if (ev.candidate) send({ type: 'ice', to: id, data: ev.candidate.toJSON() });
      };
      pc.onconnectionstatechange = () => {
        if (peers.get(id) === peer) onPeerState(id, pc.connectionState);
      };

      for (const track of stream.getTracks()) {
        const sender = pc.addTrack(track, stream);
        if (track.kind === 'video') {
          peer.videoSender = sender;
          await tuneVideoSender(sender, track);
        }
      }
      if (window.WR) WR.preferH264(pc);

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      send({ type: 'offer', to: id, data: { sdp: pc.localDescription.toJSON() } });
    }

    const timer = setInterval(async () => {
      if (!peers.size) return;
      const rows = [];
      for (const [id, peer] of peers) {
        try {
          const sample = await outboundSample(peer.pc);
          const kbps = kbpsBetween(peer.last, sample);
          peer.last = sample;
          rows.push({ id, state: peer.pc.connectionState, kbps, width: sample.width, height: sample.height, fps: sample.fps });
        } catch {
          /* ignore a peer that is tearing down */
        }
      }
      onStats(rows);
    }, 2000);

    return {
      maxPeers: MAX_MESH_PEERS,
      /** start (or restart) the stream toward every current guest */
      async setStream(next) {
        stream = next;
        if (!next) {
          // nothing to send any more: tell the guests and tear the connections down
          for (const id of [...known]) send({ type: 'bye', to: id, data: {} });
          for (const id of [...peers.keys()]) closePeer(id);
          return;
        }
        // a guest who joined before the host started sharing still has to get the stream
        for (const id of [...new Set([...known, ...peers.keys()])]) await offerTo(id);
      },
      async addPeer(id) {
        known.add(id);
        await offerTo(id);
      },
      removePeer(id) {
        known.delete(id);
        closePeer(id);
        onPeerState(id, 'closed');
      },
      async signal(from, type, data) {
        const peer = peers.get(from);
        if (!peer) return;
        if (type === 'answer') {
          await peer.pc.setRemoteDescription(data.sdp).catch(() => {});
          for (const cand of peer.pending.splice(0)) await peer.pc.addIceCandidate(cand).catch(() => {});
        } else if (type === 'ice') {
          if (!peer.pc.remoteDescription) peer.pending.push(data);
          else await peer.pc.addIceCandidate(data).catch(() => {});
        }
      },
      /** change the video cap for every current guest (and every future one) */
      async setBitrate(bps) {
        maxVideoBitrate = bps;
        for (const peer of peers.values()) {
          if (!peer.videoSender) continue;
          try {
            const params = peer.videoSender.getParameters();
            if (!params.encodings || !params.encodings.length) params.encodings = [{}];
            params.encodings[0].maxBitrate = bps;
            await peer.videoSender.setParameters(params);
          } catch {
            /* the next renegotiation will pick it up */
          }
        }
      },
      peerIds() {
        return [...peers.keys()];
      },
      close() {
        clearInterval(timer);
        for (const id of [...peers.keys()]) closePeer(id);
      },
    };
  }

  /* ----------------------------------------------------------------- guest -- */

  function guestMesh(opts) {
    const { send, iceServers, onState, onStats, onStream, onEnd } = opts;
    let pc = null;
    let pending = [];
    let last = null;

    function close() {
      if (pc) {
        try {
          pc.close();
        } catch {
          /* ignore */
        }
      }
      pc = null;
      pending = [];
      last = null;
    }

    const timer = setInterval(async () => {
      if (!pc) return;
      try {
        const sample = await inboundSample(pc);
        const kbps = kbpsBetween(last, sample);
        last = sample;
        onStats({ kbps, width: sample.width, height: sample.height, fps: sample.fps });
      } catch {
        /* ignore */
      }
    }, 2000);

    return {
      async offer(sdp) {
        close();
        pc = new RTCPeerConnection({ iceServers });
        const self = pc;
        self.onicecandidate = (ev) => {
          if (ev.candidate) send({ type: 'ice', data: ev.candidate.toJSON() });
        };
        self.ontrack = (ev) => {
          const stream = ev.streams && ev.streams[0] ? ev.streams[0] : new MediaStream([ev.track]);
          onStream(stream);
        };
        self.onconnectionstatechange = () => {
          if (pc === self) onState(self.connectionState);
        };
        await self.setRemoteDescription(sdp);
        for (const cand of pending.splice(0)) await self.addIceCandidate(cand).catch(() => {});
        const answer = await self.createAnswer();
        await self.setLocalDescription(answer);
        send({ type: 'answer', data: { sdp: self.localDescription.toJSON() } });
      },
      async ice(candidate) {
        if (!pc || !pc.remoteDescription) {
          pending.push(candidate);
          return;
        }
        await pc.addIceCandidate(candidate).catch(() => {});
      },
      bye() {
        close();
        onEnd('bye');
      },
      close() {
        clearInterval(timer);
        close();
      },
    };
  }

  return { hostMesh, guestMesh, MAX_MESH_PEERS };
})();
