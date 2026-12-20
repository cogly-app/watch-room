'use strict';
/* سينما السلاحف — guest side. Any modern mobile or desktop browser: it only receives. */
(function () {
  const $ = (sel) => document.querySelector(sel);
  const logEl = $('#log');

  const state = { code: null, token: null, es: null, transport: null, broker: null };
  // broker mode: the two sides meet through a public signaling server, no local server needed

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

  /** nothing to watch yet: the room code and a plain "waiting" message, never an empty player */
  function showWaiting(text) {
    leaveCinema();
    const video = $('#remote');
    video.srcObject = null;
    $('#stageCard').hidden = true;
    $('#waitCard').hidden = false;
    $('#waitCode').textContent = state.code || '····';
    $('#waitText').textContent = text || 'مستني الهوست يبدأ الفيلم...';
  }

  function showStream(stream) {
    const video = $('#remote');
    if (video.srcObject !== stream) video.srcObject = stream;
    $('#waitCard').hidden = true;
    $('#stageCard').hidden = false;
    enterCinema();
    video.play().then(hideTap).catch(showTap);
  }

  function joinFailed(message) {
    joining = false;
    leaveCinema();
    $('#joinCard').hidden = false;
    $('#waitCard').hidden = true;
    $('#stageCard').hidden = true;
    $('#joinError').textContent = message;
    setStatus('مش دخلت', 'bad');
  }

  /* the guest may paste the code, or the whole link the host sent */
  function parseCode(raw) {
    const text = String(raw || '').trim();
    if (!text) return '';
    const fromQuery = text.match(/[?&]code=([A-Za-z0-9]{4,8})/);
    if (fromQuery) return fromQuery[1].toUpperCase();
    const plain = text.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
    if (plain.length === 4) return plain;
    const tail = text.match(/([A-Za-z0-9]{4})\s*$/);
    return tail ? tail[1].toUpperCase() : plain.slice(0, 4);
  }

  /* ------------------------------------------------------------------ join --- */

  let joining = false;

  function join() {
    if (joining) return; // a double tap must not open two connections
    const code = parseCode($('#codeInput').value);
    if (code.length !== 4) {
      $('#joinError').textContent = 'الكود ٤ حروف — أو الصق اللينك اللي الهوست بعتهولك.';
      return;
    }
    joining = true;
    $('#joinError').textContent = '';
    setStatus('بدخل...', 'work');
    log('join ' + code);
    joinRoom(code, ($('#nameInput').value || '').trim());
  }

  function joinRoom(code, name) {
    $('#joinCard').hidden = true;
    $('#stageCard').hidden = true;
    state.code = code;
    showWaiting('مستني الهوست يبدأ الفيلم...');

    let settled = false;
    let timer = null;
    const done = () => {
      settled = true;
      if (timer) clearTimeout(timer);
    };

    state.broker = Broker.guest({
      code,
      name,
      onStream: (stream) => {
        done();
        setStatus('شغال.', 'ok');
        showStream(stream);
      },
      onState: (connState) => log('peer: ' + connState),
      onEnd: () => {
        setStatus('الهوست قطع المشاركة.', 'wait');
        showWaiting('الهوست قطع المشاركة. لو رجع يشارك هتظهر الصورة لوحدها.');
      },
      onError: (type) => {
        done();
        if (type === 'room-not-found') joinFailed('مفيش أوضة بالكود ده. اتأكد من الكود أو اللينك.');
        else if (type === 'broker-down') joinFailed('سيرفر التوصيل مش رادّ دلوقتي. جرّب تاني بعد شوية.');
        else joinFailed('مش قادر أدخل الأوضة (' + type + ').');
      },
    });

    // the broker answers in seconds: if nothing happens at all, say so instead of spinning
    timer = setTimeout(() => {
      if (settled) return;
      joinFailed('مفيش رد من الأوضة. اتأكد إن الهوست فاتح الأوضة والنت شغال.');
    }, 15000);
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

  function boot() {

    if (isIOS()) {
      $('#volRow').hidden = true;
      $('#volNote').hidden = false;
    }
    $('#exitCinema').addEventListener('click', leaveCinema);

    const pre = new URLSearchParams(location.search).get('code') || '';
    if (pre) $('#codeInput').value = pre;

    $('#join').addEventListener('click', join);
    $('#codeInput').addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') join();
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

    if (pre && parseCode(pre).length === 4) join();
  }

  boot();
})();
