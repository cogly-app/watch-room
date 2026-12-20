'use strict';
/* سينما السلاحف — guest side. Any modern mobile or desktop browser: it only receives. */
(function () {
  const $ = (sel) => document.querySelector(sel);
  const logEl = $('#log');

  const state = { code: null, token: null, es: null, transport: null, broker: null };
  // broker mode: the two sides meet through a public signaling server, no local server needed
  let BROKER =
    new URLSearchParams(location.search).get('broker') === '1' ||
    !/^https?:$/.test(location.protocol);

  // phones: the film takes the whole screen, no page chrome to scroll past
  const isPhone = () =>
    /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
    (navigator.maxTouchPoints > 1 && Math.min(screen.width, screen.height) < 820);
  // iOS cannot set a media element's volume from the page: the hardware buttons own it
  const isIOS = () => /iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  function enterCinema() {
    if (!isPhone()) return;
    document.body.classList.add('cinema');
    $('#exitCinema').hidden = false;
  }

  function leaveCinema() {
    document.body.classList.remove('cinema');
    $('#exitCinema').hidden = true;
  }

  function log(msg) {
    const line = '[' + new Date().toLocaleTimeString('en-GB') + '] ' + msg;
    logEl.textContent = line + '\n' + logEl.textContent;
    console.log(line);
  }

  function setStatus(text, tone) {
    const el = $('#status');
    el.textContent = text;
    el.dataset.tone = tone || 'idle';
  }

  function sendMsg(msg) {
    return WR.post('/api/send', { code: state.code, token: state.token, type: msg.type, data: msg.data }).catch((err) =>
      log('send ' + msg.type + ' failed: ' + err.message),
    );
  }

  function showStream(stream) {
    const video = $('#remote');
    if (video.srcObject !== stream) video.srcObject = stream;
    enterCinema();
    video.play().then(hideTap).catch(showTap);
  }

  function joinFailed(message) {
    joining = false;
    $('#joinCard').hidden = false;
    $('#stageCard').hidden = true;
    $('#joinError').textContent = message;
    setStatus('مش دخلت', 'bad');
  }

  /** broker mode: no local server, the room is just a peer id on the public broker */
  function joinThroughBroker(code, name) {
    $('#joinCard').hidden = true;
    $('#stageCard').hidden = false;
    if (isPhone()) enterCinema();
    setStatus('بدخل...', 'work');
    state.broker = Broker.guest({
      code,
      name,
      onStream: (stream) => {
        setStatus('شغال.', 'ok');
        showStream(stream);
      },
      onState: (connState) => log('broker peer: ' + connState),
      onEnd: () => setStatus('الهوست قطع المشاركة.', 'wait'),
      onError: (type) => {
        if (type === 'room-not-found') joinFailed('الكود غلط، أو الأوضة اتقفلت.');
        else if (type === 'broker-down') joinFailed('سيرفر التوصيل مش رادّ. جرّب تاني بعد شوية.');
        else joinFailed('حصل خطأ: ' + type);
      },
    });
    log('broker join ' + code);
  }

  /* ------------------------------------------------------------------ join --- */

  let joining = false;

  async function join() {
    if (joining) return; // a double tap must not open two connections
    const code = ($('#codeInput').value || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (code.length < 4) {
      $('#joinError').textContent = 'الكود أربع حروف.';
      return;
    }
    joining = true;
    setStatus('بدخل...', 'work');
    if (BROKER) {
      joinThroughBroker(code, ($('#nameInput').value || '').trim());
      return;
    }
    try {
      const res = await WR.post('/api/join', { code, name: ($('#nameInput').value || '').trim() });
      state.code = code;
      state.token = res.token;

      $('#joinCard').hidden = true;
      $('#stageCard').hidden = false;
      if (isPhone()) enterCinema();

      state.transport = Transport.guestMesh({
        send: sendMsg,
        iceServers: WR.iceServers,
        onState(connState) {
          log('pc: ' + connState);
          if (connState === 'connected') setStatus('شغال.', 'ok');
          if (connState === 'failed') setStatus('الاتصال فشل. استنى الهوست يشارك تاني.', 'bad');
          if (connState === 'disconnected') setStatus('الاتصال اتقطع...', 'bad');
        },
        onStats({ kbps, width, height, fps }) {
          const parts = [];
          if (width) parts.push(width + '×' + height);
          if (fps) parts.push(Math.round(fps) + ' fps');
          if (kbps) parts.push(kbps >= 1000 ? (kbps / 1000).toFixed(1) + ' Mbps' : kbps + ' kbps');
          $('#stats').textContent = parts.join(' · ');
        },
        onStream: showStream,
        onEnd() {
          setStatus('الهوست قطع المشاركة.', 'wait');
        },
      });

      openEvents();
      setStatus('دخلت. مستني الهوست يشارك.', 'wait');
      log('joined ' + code + ' as ' + res.guestId);
    } catch (err) {
      const msg =
        err.message === 'room-not-found'
          ? 'الكود غلط، أو الأوضة اتقفلت.'
          : err.message === 'room-full'
            ? 'الأوضة كاملة.'
            : 'حصل خطأ: ' + err.message;
      $('#joinError').textContent = msg;
      setStatus('مش دخلت', 'bad');
      joining = false;
    }
  }

  function openEvents() {
    if (state.es) state.es.close();
    const es = new EventSource('/api/events?code=' + encodeURIComponent(state.code) + '&token=' + state.token);
    state.es = es;
    es.onmessage = (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      onEvent(msg.type, msg.data);
    };
    es.onerror = () => {
      if (state.es === es) setStatus('الاتصال بالسيرفر اتقطع. بحاول أرجع...', 'bad');
    };
  }

  function onEvent(type, data) {
    if (type !== 'ice') log('← ' + type);

    if (type === 'hello') {
      if (data && data.hostPresent === false) setStatus('دخلت، بس الهوست مش موصول. استنى شوية.', 'bad');
      return;
    }
    if (type === 'offer') {
      setStatus('الهوست بيشارك. بجهز الصورة...', 'work');
      state.transport.offer(data.sdp).catch((err) => log('offer failed: ' + err.message));
      return;
    }
    if (type === 'ice') {
      state.transport.ice(data).catch(() => {});
      return;
    }
    if (type === 'bye') {
      state.transport.bye();
      return;
    }
    if (type === 'host-left') {
      state.transport.close();
      setStatus('الهوست قفل الأوضة.', 'bad');
      return;
    }
    if (type === 'room-closed') {
      state.transport.close();
      setStatus('الأوضة اتقفلت.', 'bad');
      return;
    }
  }

  function showTap() {
    $('#tap').hidden = false;
    setStatus('دوس على الشاشة عشان الصوت يشتغل.', 'wait');
  }

  function hideTap() {
    $('#tap').hidden = true;
  }

  /* ------------------------------------------------------------------- boot -- */

  async function detectMode() {
    if (BROKER) return;
    try {
      const res = await fetch('api/info', { cache: 'no-store' });
      if (!res.ok) BROKER = true;
    } catch {
      BROKER = true;
    }
  }

  function boot() {
    detectMode().then(() => {
      if (BROKER) log('no local server here: broker mode');
    });
    WR.loadTurn().catch(() => {});

    if (isIOS()) {
      $('#volRow').hidden = true;
      $('#volNote').hidden = false;
    }
    $('#exitCinema').addEventListener('click', leaveCinema);

    const pre = (new URLSearchParams(location.search).get('code') || '').toUpperCase();
    if (pre) $('#codeInput').value = pre;

    $('#join').addEventListener('click', join);
    $('#codeInput').addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') join();
    });
    $('#codeInput').addEventListener('input', () => {
      $('#codeInput').value = $('#codeInput').value.toUpperCase();
    });

    $('#tap').addEventListener('click', () => {
      $('#remote').play().then(hideTap).catch(() => {});
    });

    $('#vol').addEventListener('input', (ev) => {
      const v = Number(ev.target.value);
      $('#remote').volume = v;
      $('#remote').muted = v === 0;
    });

    $('#fs').addEventListener('click', () => {
      const video = $('#remote');
      if (document.fullscreenElement) document.exitFullscreen();
      else if (video.requestFullscreen) video.requestFullscreen();
      else if (video.webkitEnterFullscreen) video.webkitEnterFullscreen(); // iOS
    });

    document.addEventListener('visibilitychange', () => {
      const video = $('#remote');
      if (!document.hidden && video.srcObject) video.play().then(hideTap).catch(() => {});
    });

    if (pre.length === 4) join();
  }

  boot();
})();
