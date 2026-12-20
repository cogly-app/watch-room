'use strict';
/* shared helpers: signaling calls, ICE config, codec preference */
window.WR = (function () {
  // Public STUN is enough on the same Wi-Fi and on many home networks.
  // turn.json (optional) adds a relay for the cases where it is not.
  const iceServers = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];

  async function post(path, body) {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    let data = {};
    try {
      data = await res.json();
    } catch {
      /* empty body */
    }
    if (!res.ok) {
      const err = new Error(data.error || 'HTTP ' + res.status);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  async function loadTurn() {
    try {
      const res = await fetch('turn.json', { cache: 'no-store' });
      if (!res.ok) return;
      const list = await res.json();
      if (Array.isArray(list) && list.length) iceServers.push(...list);
    } catch {
      /* no relay configured */
    }
  }

  // H.264 first: Safari (iPhone/iPad) decodes it natively, and it costs nothing on desktop.
  function preferH264(pc) {
    try {
      const caps = window.RTCRtpSender && RTCRtpSender.getCapabilities && RTCRtpSender.getCapabilities('video');
      if (!caps) return;
      const rank = (c) => {
        const m = String(c.mimeType || '').toLowerCase();
        if (m.endsWith('h264')) return 0;
        if (m.endsWith('vp8')) return 1;
        if (m.endsWith('vp9')) return 2;
        return 3;
      };
      const sorted = [...caps.codecs].sort((a, b) => rank(a) - rank(b));
      for (const t of pc.getTransceivers()) {
        if (t.sender && t.sender.track && t.sender.track.kind === 'video' && t.setCodecPreferences) {
          t.setCodecPreferences(sorted);
        }
      }
    } catch {
      /* older browser, keep defaults */
    }
  }

  return { iceServers, post, loadTurn, preferH264 };
})();
