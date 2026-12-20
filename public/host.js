'use strict';
/* سينما السلاحف — host side. Desktop Chromium only: it is the side that shares. */
(function () {
  const $ = (sel) => document.querySelector(sel);
  const logEl = $('#log');

  // the desktop shell (Electron) exposes window.wrDesktop; a plain browser does not
  const DESKTOP = Boolean(window.wrDesktop && window.wrDesktop.desktop);
  // a phone can only host by playing a file it has: it cannot capture its own screen with sound
  const MOBILE =
    !DESKTOP &&
    (/Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
      (navigator.maxTouchPoints > 1 && Math.min(screen.width, screen.height) < 820));
  // broker mode: the room lives on a public signaling server, so no local server is needed
  // (this is the mode the phone and the packaged app use)
  let BROKER =
    new URLSearchParams(location.search).get('broker') === '1' ||
    !/^https?:$/.test(location.protocol);

  // if no local server answers, the page is being served from somewhere static (GitHub Pages,
  // the app bundle): the broker is the only way to find a guest, so switch to it on its own
  async function detectMode() {
    if (BROKER) return;
    try {
      const res = await fetch('api/info', { cache: 'no-store' });
      if (!res.ok) BROKER = true;
    } catch {
      BROKER = true;
    }
    if (BROKER) log('no local server here: broker mode');
  }
  let desktopAudio = false; // system audio can be captured with the screen (Windows only)

  const state = {
    code: null,
    token: null,
    capacity: 1,
    es: null,
    stream: null,
    mode: null,
    transport: null,
    selfPlaying: false, // the visible preview element is the film itself (phone file mode)
    wakeLock: null,
    guests: new Map(), // guestId -> { name, state, kbps, width, height }
  };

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
    return WR.post('/api/send', {
      code: state.code,
      token: state.token,
      type: msg.type,
      to: msg.to,
      data: msg.data,
    }).catch((err) => log('send ' + msg.type + ' failed: ' + err.message));
  }

  /* --------------------------------------------------------------- guests --- */

  function stateLabel(s) {
    if (s === 'connected') return 'شغال';
    if (s === 'connecting' || s === 'new') return 'بيوصل...';
    if (s === 'disconnected') return 'الاتصال اتقطع';
    if (s === 'failed') return 'فشل';
    if (s === 'closed') return 'خرج';
    return s;
  }

  function toneFor(s) {
    if (s === 'connected') return 'ok';
    if (s === 'connecting' || s === 'new') return 'work';
    if (s === 'disconnected' || s === 'failed' || s === 'closed') return 'bad';
    return 'idle';
  }

  function renderGuests() {
    const ul = $('#guests');
    ul.textContent = '';
    if (!state.guests.size) {
      const li = document.createElement('li');
      li.className = 'muted';
      li.textContent = 'مفيش حد دخل لسه. ابعت الكود أو الرابط.';
      ul.appendChild(li);
      return;
    }
    for (const [id, guest] of state.guests) {
      const li = document.createElement('li');
      const dot = document.createElement('span');
      dot.className = 'dot';
      dot.dataset.tone = toneFor(guest.state);
      const name = document.createElement('b');
      name.textContent = guest.name;
      const info = document.createElement('span');
      info.className = 'mono muted';
      if (guest.state === 'connected' && guest.kbps) {
        info.textContent = (guest.kbps / 1000).toFixed(1) + ' Mbps · ' + guest.width + '×' + guest.height;
      } else {
        info.textContent = stateLabel(guest.state);
      }
      li.append(dot, name, info);
      ul.appendChild(li);
    }
  }

  function addGuest(id, name) {
    if (state.guests.has(id)) return;
    state.guests.set(id, { name: name || 'ضيف', state: 'new', kbps: 0, width: 0, height: 0 });
    renderGuests();
    if (state.transport) state.transport.addPeer(id).catch((err) => log('addPeer failed: ' + err.message));
  }

  function removeGuest(id) {
    if (!state.guests.has(id)) return;
    state.guests.delete(id);
    if (state.transport) state.transport.removePeer(id);
    renderGuests();
  }

  function applyStats(rows) {
    let total = 0;
    let w = 0;
    let h = 0;
    for (const row of rows) {
      total += row.kbps;
      if (row.width) {
        w = row.width;
        h = row.height;
      }
      const guest = state.guests.get(row.id);
      if (guest) {
        guest.kbps = row.kbps;
        guest.width = row.width;
        guest.height = row.height;
      }
    }
    renderGuests();
    $('#stats').textContent = rows.length
      ? 'الرفع الكلي: ' + (total / 1000).toFixed(1) + ' Mbps' + (w ? ' · ' + w + '×' + h : '')
      : '';
  }

  /* ------------------------------------------------------------------ room --- */

  async function openRoom() {
    const capacity = Number($('#capacity').value) || 1;
    if (BROKER) return openBrokerRoom(capacity);
    const room = await WR.post('/api/room', { capacity });
    state.code = room.code;
    state.token = room.token;
    state.capacity = room.capacity;

    $('#setupCard').hidden = true;
    $('#roomUI').hidden = false;
    $('#code').textContent = room.code;
    if (DESKTOP) $('#testGuest').disabled = false;

    // works on a local server, on GitHub Pages under a subpath, and inside the app
    const guestPage = new URL('guest.html', location.href).href;
    $('#link').value = guestPage + '?code=' + room.code;
    try {
      const info = await fetch('/api/info').then((r) => r.json());
      const lan = (info.lanIps || [])[0];
      if (lan) {
        const url = 'http://' + lan + ':' + info.port + '/guest.html?code=' + room.code;
        $('#lanLink').textContent = url;
        $('#lanLink').href = url;
      } else {
        $('#lanRow').hidden = true;
      }
    } catch {
      $('#lanRow').hidden = true;
    }

    state.transport = Transport.hostMesh({
      send: sendMsg,
      iceServers: WR.iceServers,
      onPeerState(id, connState) {
        const guest = state.guests.get(id);
        if (!guest) return;
        guest.state = connState;
        renderGuests();
        log('peer ' + id + ': ' + connState);
        if (connState === 'connected') setStatus('شغال. الصورة واصلة.', 'ok');
        if (connState === 'failed') setStatus('واحد من الضيوف فشل اتصاله. جرّب تشارك تاني، أو حط TURN.', 'bad');
      },
      onStats: applyStats,
    });

    openEvents();
    renderGuests();
    state.transport.setBitrate(Number($('#quality').value) || 3_000_000).catch(() => {});
    setStatus('الأوضة مفتوحة. مستني الضيوف.', 'wait');
    log('room ' + room.code + ' created, capacity ' + room.capacity);
  }

  /** broker mode: pick a code, open the peer, hand out the same links */
  async function openBrokerRoom(capacity) {
    const code = Broker.newCode();
    state.code = code;
    state.capacity = capacity;

    $('#setupCard').hidden = true;
    $('#roomUI').hidden = false;
    $('#code').textContent = code;
    if (DESKTOP) $('#testGuest').disabled = false;

    const guestPage = new URL('guest.html', location.href).href;
    const query = '?broker=1&code=' + code;
    $('#link').value = guestPage + query;
    try {
      const info = await fetch('/api/info').then((r) => r.json());
      const lan = (info.lanIps || [])[0];
      if (lan) {
        const url = 'http://' + lan + ':' + info.port + query;
        $('#lanLink').textContent = url;
        $('#lanLink').href = url;
      } else {
        $('#lanRow').hidden = true;
      }
    } catch {
      $('#lanRow').hidden = true;
    }

    state.broker = Broker.host({
      code,
      onReady: () => {
        setStatus('الأوضة مفتوحة. مستني الضيوف.', 'wait');
        log('broker room ' + code + ' ready');
      },
      onError: (err) => {
        const type = (err && err.type) || 'error';
        log('broker error: ' + type + ' ' + ((err && err.message) || ''));
        if (type === 'unavailable-id') setStatus('الكود ده محجوز. اقفل وافتح أوضة تانية.', 'bad');
        else if (type === 'network' || type === 'server-error') setStatus('البروكر مش رادّ. جرّب تاني بعد شوية.', 'bad');
      },
      onGuest: (id, name) => {
        log('guest ' + id + ' joined (broker)');
        addGuest(id, name);
        setStatus('حد دخل الأوضة.', 'work');
      },
      onGuestLeft: (id) => {
        removeGuest(id);
        setStatus('ضيف خرج.', 'wait');
      },
    });

    if (state.statsTimer) clearInterval(state.statsTimer);
    state.statsTimer = setInterval(async () => {
      if (!state.broker) return;
      try {
        applyStats(await state.broker.stats());
      } catch {
        /* ignore a stats hiccup */
      }
    }, 2000);

    renderGuests();
    setStatus('بفتح الأوضة على البروكر...', 'work');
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
      try {
        onEvent(msg.type, msg.data);
      } catch (err) {
        log('event ' + msg.type + ' failed: ' + err.message);
      }
    };
    es.onerror = () => {
      if (state.es === es) setStatus('الاتصال بالسيرفر اتقطع. بحاول أرجع...', 'bad');
    };
  }

  function onEvent(type, data) {
    if (type !== 'ice') log('← ' + type + (data && data.from ? ' (' + data.from + ')' : ''));

    if (type === 'hello') {
      // a reconnect: re-attach every guest the server still holds
      for (const guest of data.guests || []) addGuest(guest.guestId, guest.name);
      return;
    }
    if (type === 'guest-joined') {
      log('guest ' + data.guestId + ' joined');
      addGuest(data.guestId, data.name);
      setStatus('حد دخل الأوضة.', 'work');
      return;
    }
    if (type === 'guest-left') {
      removeGuest(data.guestId);
      setStatus('ضيف خرج.', 'wait');
      return;
    }
    if (type === 'answer' || type === 'ice') {
      if (state.transport) state.transport.signal(data.from, type, data).catch(() => {});
      return;
    }
  }

  /* ------------------------------------------------------- desktop picker --- */

  let pickerResolve = null;

  /** ask the shell for screens and windows, and let the host pick one */
  function pickSource() {
    return new Promise((resolve) => {
      const box = $('#picker');
      const list = $('#sources');
      list.textContent = '';
      $('#pickerNote').textContent = desktopAudio
        ? 'صوت الجهاز كله هيتبعت مع اللي تختاره، فسيّب صوت الفيلم طالع عادي.'
        : 'الصورة بس هتتبعت. الصوت من الشاشة مش مدعوم على النظام ده — استخدم «شغّل فيلم من جهازي» لو محتاج صوت.';
      box.hidden = false;
      pickerResolve = (value) => {
        box.hidden = true;
        pickerResolve = null;
        resolve(value);
      };

      window.wrDesktop
        .listSources()
        .then((sources) => {
          if (!sources.length) {
            $('#pickerNote').textContent = 'مفيش شاشة ولا نافذة تتشارك.';
            return;
          }
          for (const src of sources) {
            const button = document.createElement('button');
            button.className = 'source';
            button.type = 'button';
            if (src.thumbnail) {
              const img = document.createElement('img');
              img.src = src.thumbnail;
              img.alt = '';
              button.appendChild(img);
            }
            const name = document.createElement('span');
            name.textContent = src.name;
            const kind = document.createElement('span');
            kind.className = 'kind';
            kind.textContent = src.kind === 'screen' ? 'الشاشة كلها' : 'نافذة';
            button.append(name, kind);
            button.addEventListener('click', () => pickerResolve && pickerResolve(src));
            list.appendChild(button);
          }
        })
        .catch((err) => {
          $('#pickerNote').textContent = 'مش قادر أجيب قائمة الشاشات: ' + err.message;
        });
    });
  }

  /* ---------------------------------------------------------------- sources */

  function useStream(stream, mode) {
    stopCurrentStream();
    state.stream = stream;
    state.mode = mode;

    const preview = $('#preview');
    if (!state.selfPlaying) {
      preview.srcObject = stream;
      preview.play().catch(() => {});
    }

    const hasAudio = stream.getAudioTracks().length > 0;
    $('#audioWarn').hidden = hasAudio;
    if (!hasAudio) {
      $('#audioWarn').textContent = DESKTOP
        ? desktopAudio
          ? 'الصوت مش جاي مع المشاركة دي. اقفل المشاركة وشارك تاني، ولو فضل من غير صوت استخدم «شغّل فيلم من جهازي».'
          : 'الصوت من الشاشة مش مدعوم على النظام ده. عشان الصوت، استخدم «شغّل فيلم من جهازي».'
        : 'المشاركة دي من غير صوت. اقفلها وشارك تاني وعلّم على مربع الصوت.';
    }
    const track = stream.getVideoTracks()[0];
    const settings = track && track.getSettings ? track.getSettings() : {};
    $('#sourceInfo').textContent = settings.width ? settings.width + '×' + settings.height : '';

    for (const t of stream.getTracks()) {
      t.addEventListener('ended', () => {
        log('track ended: ' + t.kind);
        if (t.kind === 'video') onShareEnded();
      });
    }

    $('#stopShare').disabled = false;
    if (DESKTOP) window.wrDesktop.keepAwake(true).catch(() => {});
    requestWakeLock();
    if (state.broker) state.broker.setStream(stream).catch((err) => log('setStream failed: ' + err.message));
    else if (state.transport) state.transport.setStream(stream).catch((err) => log('setStream failed: ' + err.message));

    if (!state.guests.size) {
      setStatus(hasAudio ? 'المشاركة جاهزة. مستني حد يدخل.' : 'المشاركة جاهزة بس من غير صوت.', hasAudio ? 'wait' : 'bad');
    } else {
      setStatus('بوصّل الصورة للضيوف...', 'work');
    }
  }

  function stopCurrentStream() {
    if (!state.stream) return;
    for (const track of state.stream.getTracks()) {
      try {
        track.stop();
      } catch {
        /* ignore */
      }
    }
    state.stream = null;
  }

  function onShareEnded() {
    stopCurrentStream();
    releaseFilePlayer();
    if (DESKTOP) window.wrDesktop.keepAwake(false).catch(() => {});
    releaseWakeLock();
    if (state.broker) state.broker.setStream(null).catch(() => {});
    else if (state.transport) state.transport.setStream(null).catch(() => {});
    $('#preview').srcObject = null;
    $('#stopShare').disabled = true;
    $('#sourceInfo').textContent = '';
    $('#stats').textContent = '';
    setStatus('المشاركة خلصت. اختار حاجة تانية لو عايز تكمل.', 'wait');
    log('share ended');
  }

  async function shareScreen() {
    try {
      let stream;
      if (DESKTOP) {
        const source = await pickSource();
        if (!source) {
          setStatus('مشاركة الشاشة اتلغت.', 'wait');
          return;
        }
        const ok = await window.wrDesktop.chooseSource(source.id);
        if (!ok) {
          setStatus('مش لاقي المصدر ده. جرّب تاني.', 'bad');
          return;
        }
        try {
          stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: true });
        } catch (err) {
          if (err.name === 'NotAllowedError') throw err;
          log('display media with audio refused (' + err.name + '), retrying video only');
          stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: false });
        }
      } else {
        stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: true });
      }
      useStream(stream, 'screen');
    } catch (err) {
      log('getDisplayMedia failed: ' + err.name + ' ' + err.message);
      if (err.name === 'NotAllowedError') setStatus('مشاركة الشاشة اتلغت.', 'wait');
      else setStatus('مش قادر أشارك الشاشة: ' + err.name, 'bad');
    }
  }

  function once(target, event, ms) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout waiting for ' + event)), ms);
      target.addEventListener(
        event,
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    });
  }

  function releaseFilePlayer() {
    for (const video of [$('#filePlayer'), $('#preview')]) {
      if (!video) continue;
      video.onended = null;
      try {
        video.pause();
      } catch {
        /* ignore */
      }
      if (video.src) {
        URL.revokeObjectURL(video.src);
        video.removeAttribute('src');
        video.load();
      }
    }
    state.selfPlaying = false;
  }

  /* ------------------------------------------------------ keep the screen on -- */

  async function requestWakeLock() {
    try {
      if (!('wakeLock' in navigator)) return;
      state.wakeLock = await navigator.wakeLock.request('screen');
      state.wakeLock.addEventListener('release', () => {
        state.wakeLock = null;
      });
    } catch {
      /* not allowed, not supported, or the tab is hidden */
    }
  }

  function releaseWakeLock() {
    if (state.wakeLock) {
      try {
        state.wakeLock.release();
      } catch {
        /* ignore */
      }
      state.wakeLock = null;
    }
  }

  /* --------------------------------------------- phones: canvas capture path -- */

  /**
   * Some browsers (iOS Safari among them) do not implement video.captureStream.
   * There the film is drawn onto a canvas and the sound is taken through Web Audio,
   * which every browser can turn into a MediaStream.
   */
  function canvasCapture(video) {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    const fit = () => {
      canvas.width = video.videoWidth || 640;
      canvas.height = video.videoHeight || 360;
    };
    fit();
    const stream = canvas.captureStream(30);
    let stopped = false;
    const pump = () => {
      if (stopped) return;
      if (!video.paused && !video.ended) {
        if (video.videoWidth && (canvas.width !== video.videoWidth || canvas.height !== video.videoHeight)) fit();
        try {
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        } catch {
          /* a frame we could not read: keep going */
        }
      }
      requestAnimationFrame(pump);
    };
    requestAnimationFrame(pump);
    stream.getVideoTracks()[0].addEventListener('ended', () => {
      stopped = true;
    });

    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      const ac = new AC();
      const source = ac.createMediaElementSource(video);
      const dest = ac.createMediaStreamDestination();
      source.connect(dest);
      source.connect(ac.destination); // keep hearing it on this device
      ac.resume().catch(() => {});
      for (const track of dest.stream.getAudioTracks()) stream.addTrack(track);
      state.audioContext = ac;
      log('canvas capture: audio through Web Audio');
    } catch (err) {
      log('canvas capture: no audio (' + err.message + ')');
    }
    return stream;
  }

  async function shareFile(file) {
    log('file mode: picked ' + file.name + ' (' + Math.round(file.size / 1048576) + ' MB)');
    releaseFilePlayer();
    // one player for every device: the hidden element holds the real playback (with its sound),
    // and what the host sees on screen is the captured stream, so both always show the same thing
    const video = $('#filePlayer');
    state.selfPlaying = false;
    video.src = URL.createObjectURL(file);
    video.muted = false;
    video.volume = 1;
    video.preload = 'auto';
    video.load();

    // wait until the file is readable: capturing before metadata exists gives an empty stream
    try {
      if (video.readyState < 1) await once(video, 'loadedmetadata', 10000);
    } catch (err) {
      log('file metadata failed: ' + err.message);
      setStatus('المتصفح مش قادر يقرا الفايل ده. جرّب mp4 أو webm.', 'bad');
      return;
    }

    video.onended = () => onShareEnded();
    const started = video.play();
    if (started && started.catch) started.catch((err) => log('file play blocked: ' + err.message));

    const forceCanvas = new URLSearchParams(location.search).get('force') === 'canvas';
    let stream = forceCanvas ? null : video.captureStream ? video.captureStream(30) : video.mozCaptureStream ? video.mozCaptureStream() : null;
    if (!stream && typeof document.createElement('canvas').captureStream === 'function') {
      stream = canvasCapture(video);
      log('file mode: canvas capture path');
    }
    if (!stream) {
      setStatus('المتصفح ده مش بيدعم تشغيل فيلم من الجهاز. استخدم متصفح تاني (Chrome أو Safari جديد).', 'bad');
      return;
    }
    useStream(stream, 'file');
    log('file mode: ' + file.name + ' (' + Math.round(file.size / 1048576) + ' MB, ' + video.videoWidth + 'x' + video.videoHeight + ')');
  }

  /* test pattern: proves the whole pipeline works before touching a real screen */
  function fakeStream() {
    const canvas = document.createElement('canvas');
    canvas.width = 960;
    canvas.height = 540;
    const ctx = canvas.getContext('2d');
    let t = 0;
    setInterval(() => {
      t += 1 / 30;
      ctx.fillStyle = '#0b1017';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = '#ffd166';
      ctx.font = 'bold 58px sans-serif';
      ctx.fillText('TEST PATTERN', 60, 170);
      ctx.fillStyle = '#8ecae6';
      ctx.font = '38px monospace';
      ctx.fillText('t = ' + t.toFixed(1) + 's', 60, 260);
      ctx.fillStyle = '#4ade80';
      ctx.fillRect((t * 160) % (canvas.width - 90), 400, 90, 90);
    }, 33);
    const videoTracks = canvas.captureStream(30).getVideoTracks();
    let audioTracks = [];
    try {
      const ac = new (window.AudioContext || window.webkitAudioContext)();
      ac.resume().catch(() => {});
      const osc = ac.createOscillator();
      osc.frequency.value = 220;
      const gain = ac.createGain();
      gain.gain.value = 0.04;
      const dest = ac.createMediaStreamDestination();
      osc.connect(gain).connect(dest);
      osc.start();
      audioTracks = dest.stream.getAudioTracks();
    } catch (err) {
      log('test audio unavailable: ' + err.message);
    }
    return new MediaStream([...videoTracks, ...audioTracks]);
  }

  /* ------------------------------------------------------------------- boot */

  async function boot() {
    await detectMode();
    await WR.loadTurn();

    if (DESKTOP) {
      $('#shareHint').hidden = true;
      $('#desktopHint').hidden = false;
      $('#desktopRow').hidden = false;
      $('#testGuest').disabled = true;
      $('#testGuest').addEventListener('click', () => {
        if (state.code) window.wrDesktop.openGuestWindow(state.code);
      });
      $('#pickerCancel').addEventListener('click', () => pickerResolve && pickerResolve(null));
      window.wrDesktop
        .info()
        .then((info) => {
          desktopAudio = Boolean(info.screenAudio);
          log('desktop ' + info.version + ' · screen audio ' + (desktopAudio ? 'on' : 'off') + ' · port ' + info.port);
        })
        .catch(() => {});
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
      $('#browserWarn').hidden = false;
      $('#browserWarn').textContent =
        'المتصفح ده مش بيدعم مشاركة الشاشة. افتح الصفحة دي على كمبيوتر بـ Chrome أو Edge. التليفون (iOS أو أندرويد) مش بيشارك شاشة من المتصفح.';
      $('#shareScreen').disabled = true;
    }

    if (MOBILE) {
      // a phone cannot capture its screen with sound: the file path is the only way in
      $('#shareScreen').hidden = true;
      $('#pickFile').hidden = true;
      $('#pickFileMobile').hidden = false;
      $('#mobileNote').hidden = false;
      $('#desktopHint').hidden = true;
      $('#shareHint').hidden = true;
      $('#desktopRow').hidden = true;
      $('#pickFileMobile').addEventListener('click', () => $('#file').click());
    }

    $('#open').addEventListener('click', () => {
      $('#open').disabled = true;
      openRoom().catch((err) => {
        $('#open').disabled = false;
        setStatus('مش قادر أفتح أوضة: ' + err.message, 'bad');
      });
    });

    $('#quality').addEventListener('change', (ev) => {
      const bps = Number(ev.target.value);
      log('video cap -> ' + bps / 1e6 + ' Mbps');
      if (state.broker) state.broker.setBitrate(bps);
      else if (state.transport) state.transport.setBitrate(bps).catch(() => {});
    });

    $('#shareScreen').addEventListener('click', shareScreen);
    $('#stopShare').addEventListener('click', onShareEnded);

    $('#pickFile').addEventListener('click', () => $('#file').click());
    $('#file').addEventListener('change', (ev) => {
      const file = ev.target.files && ev.target.files[0];
      if (file) shareFile(file);
    });

    $('#copyLink').addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText($('#link').value);
        $('#copyLink').textContent = 'اتنسخ';
        setTimeout(() => ($('#copyLink').textContent = 'انسخ'), 1500);
      } catch {
        $('#link').select();
      }
    });

    $('#closeRoom').addEventListener('click', async () => {
      if (!confirm('تقفل الأوضة؟ الضيوف هيخرجوا.')) return;
      onShareEnded();
      if (state.broker) {
        state.broker.close();
        if (state.statsTimer) clearInterval(state.statsTimer);
      } else {
        await WR.post('/api/close', { code: state.code, token: state.token }).catch(() => {});
      }
      if (state.es) state.es.close();
      location.href = 'index.html';
    });

    window.addEventListener('beforeunload', () => {
      if (state.es) state.es.close();
    });

    // a backgrounded tab can pause the preview element; picking the tab back up should resume it
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && state.stream) $('#preview').play().catch(() => {});
    });

    // dev/self-test hook: /host?fake=1 sends a generated test pattern instead of a real screen
    const params = new URLSearchParams(location.search);
    if (params.get('fake') === '1') {
      if (params.get('capacity')) $('#capacity').value = params.get('capacity');
      await openRoom();
      log('fake mode: test pattern instead of a real screen');
      useStream(fakeStream(), 'fake');
    }
  }

  boot().catch((err) => log('boot failed: ' + err.message));
})();
