// Recording toolbar. While recording it is always up. While idle it comes up once you open the
// popover or the speaker notes, and steps aside only while the library / settings window is in
// front (or after its × button). State is a projection of engine events; every button is one
// engine tool or window command.
(() => {
  const { lumos } = window;
  const pill = document.getElementById('pill');

  let st = { state: 'idle', elapsedUs: 0, pendingFinalize: [] };
  let saved = null;          // { id, name, path } after a recording is saved
  let note = null;           // { text, err } transient message
  let confirming = null;     // 'discard' | 'restart' while asking to confirm
  let drawing = false;       // the drawing overlay is open
  let countdownEnd = 0;
  let timers = {};
  let shown = { toolbar: null, bubble: null };
  // Camera and microphone access as macOS reports it. The face bubble and the mic check only run once
  // access is granted, so opening Lumos never shows a permission prompt; the onboarding asks.
  let allowed = { camera: false, microphone: false };
  let permTries = 0;
  async function refreshAllowed() {
    let p = null;
    try { p = await lumos.call('permissions.status'); } catch (_) {}
    if (p) {
      const next = { camera: p.camera === 'granted', microphone: p.microphone === 'granted' };
      const changed = next.camera !== allowed.camera || next.microphone !== allowed.microphone;
      allowed = next;
      if (changed) render();
    }
    clearTimeout(timers.perm);
    if (!allowed.camera || !allowed.microphone) timers.perm = setTimeout(refreshAllowed, ++permTries < 120 ? 5000 : 30000);
  }
  let restarting = false;    // Restart discards then starts again: keep the notes up through it
  let pinned = false;        // idle toolbar requested by opening the popover or the notes
  let wins = { menu: false, notes: false, mainFocused: false };

  const btn = (act, label, cls = '', extra = '') => `<button class="tb ${cls}" data-act="${act}" ${extra}>${label}</button>`;
  const ibtn = (act, svg, label, cls = '') => btn(act, svg, cls, `aria-label="${label}" title="${label}"`);
  const sep = '<span class="sep" data-tauri-drag-region></span>';
  const svg = (body, fill = false) => `<svg width="20" height="20" viewBox="0 0 20 20" fill="${fill ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
  const icon = {
    stop: '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><rect x="1" y="1" width="14" height="14" rx="3.5" fill="currentColor"/></svg>',
    pause: svg('<rect x="5" y="3.5" width="3" height="13" rx="1.2" stroke="none"/><rect x="12" y="3.5" width="3" height="13" rx="1.2" stroke="none"/>', true),
    play: svg('<path d="M6.5 4.2v11.6a.8.8 0 0 0 1.2.7l9-5.8a.8.8 0 0 0 0-1.4l-9-5.8a.8.8 0 0 0-1.2.7z" stroke="none"/>', true),
    restart: svg('<path d="M3.8 9.5a6.4 6.4 0 1 0 2-4.6"/><path d="M5.6 2.2v3.2h3.2"/>'),
    trash: svg('<path d="M3.5 5.5h13"/><path d="M8 5.5V4a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.5"/><path d="M5 5.5l.8 10.3a1.5 1.5 0 0 0 1.5 1.4h5.4a1.5 1.5 0 0 0 1.5-1.4L15 5.5"/><path d="M8.5 8.8v5M11.5 8.8v5"/>'),
    pen: svg('<path d="M11.8 3.6l2.6 2.6"/><path d="M4 14.4l.6-3.2L12.9 3a1.3 1.3 0 0 1 1.8 0l.8.8a1.3 1.3 0 0 1 0 1.8L7.2 13.8z"/><path d="M11 16.8h6"/>'),
    x: svg('<path d="M5.5 5.5l9 9M14.5 5.5l-9 9"/>'),
    folder: svg('<path d="M2.8 6V14.5a1.5 1.5 0 0 0 1.5 1.5h11.4a1.5 1.5 0 0 0 1.5-1.5V8a1.5 1.5 0 0 0-1.5-1.5H10L8.4 4.5H4.3A1.5 1.5 0 0 0 2.8 6z"/>'),
    record: '<svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><circle cx="9" cy="9" r="6.5" fill="currentColor"/></svg>',
    notes: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12.38 3L6.5 3A1.5 1.5 0 0 0 5 4.5L5 19.5A1.5 1.5 0 0 0 6.5 21L17.5 21A1.5 1.5 0 0 0 19 19.5L19 9.62A1.5 1.5 0 0 0 18.56 8.56L13.44 3.44A1.5 1.5 0 0 0 12.38 3ZM13 4L13 8A1 1 0 0 0 14 9L18 9M9 13L15 13M9 17L15 17"/></svg>',
    library: svg('<rect x="3" y="3" width="6" height="6" rx="1.3"/><rect x="11" y="3" width="6" height="6" rx="1.3"/><rect x="3" y="11" width="6" height="6" rx="1.3"/><rect x="11" y="11" width="6" height="6" rx="1.3"/>'),
  };
  const pref = (k, d) => { try { return JSON.parse(localStorage.getItem(k) ?? JSON.stringify(d)); } catch (_) { return d; } };
  // The camera is on unless it was turned off in the popover.
  const camOn = () => pref('camOn', true) !== false;
  // The popover's current choices (it keeps 'lastStart' up to date). Camera and mic are read fresh,
  // and system audio is left to Settings, so a recording started here matches the popover exactly.
  // The chosen camera only: if it isn't connected, the camera is off for this recording.
  const startParams = async () => {
    const params = pref('lastStart', {}) || {};
    delete params.systemAudio;
    const camId = camOn() ? pref('camId', null) : null;
    let camThere = true;
    if (camId) try { camThere = (await lumos.call('sources.cameras')).some((c) => c.id === camId); } catch (_) {}
    params.camera = { enabled: camOn() && camThere, deviceId: camId };
    const micOn = pref('micOn', true) !== false;
    params.mic = { enabled: micOn, deviceId: micOn ? pref('micId', null) : null };
    return params;
  };
  // Mic button, built once and moved into each render so the icon morph and the waveform keep
  // running across re-renders. Before recording it turns the mic on or off for the next recording
  // (the popover's choice) and shows a live level line as a mic check. While recording it mutes,
  // without the line.
  const mic = document.createElement('button');
  mic.className = 'tb mic';
  mic.dataset.act = 'mic';
  mic.innerHTML = `<svg class="mic-icon" width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <defs><mask id="mic-cut" maskUnits="userSpaceOnUse" x="0" y="0" width="20" height="20">
        <rect width="20" height="20" fill="#fff" stroke="none"/><path class="cut" d="M3.5 2.5l13 13" stroke="#000" stroke-width="4.8"/>
      </mask></defs>
      <g mask="url(#mic-cut)"><rect x="7.25" y="2.5" width="5.5" height="9" rx="2.75"/><path d="M4.5 9.5a5.5 5.5 0 0 0 11 0"/><path d="M10 15v2.5"/></g>
      <path class="slash" d="M3.5 2.5l13 13"/>
    </svg><canvas class="wave" aria-hidden="true"></canvas>`;
  const wave = mic.querySelector('canvas');
  let micMuted = false;        // recording: muted
  let checking = false;        // idle: the mic check is the mic button's mode
  const nextMicOn = () => pref('micOn', true) !== false;
  const micOff = () => (checking ? !nextMicOn() : micMuted);

  function syncMic() {
    const off = micOff();
    const label = checking ? (off ? 'Microphone off for the next recording. Turn on' : 'Turn microphone off for the next recording')
      : (off ? 'Unmute microphone' : 'Mute microphone');
    mic.classList.toggle('check', checking);
    const prev = mic.getAttribute('aria-pressed');
    if (prev !== String(off)) {
      mic.setAttribute('aria-pressed', String(off));
      // A small press on the icon as the slash draws in or out (replayed on every toggle).
      if (prev !== null) { mic.classList.remove('pop'); void mic.offsetWidth; mic.classList.add('pop'); }
    }
    mic.setAttribute('aria-label', label);
    mic.title = label;
  }

  // Liquid waveform: two slow sine waves of different lengths drift past each other, and their sum is
  // drawn as one line, pinned to the middle at both ends. The voice only changes how tall the swell is,
  // through a heavily smoothed level, so the line rises and settles like liquid instead of spiking.
  const W = { level: 0, target: 0, t: 0, last: 0, raf: 0 };
  function feedLevels(vals) {
    if (micOff() || !Array.isArray(vals) || !vals.length) return;
    W.target = vals.reduce((a, v) => a + v, 0) / vals.length;
  }
  function drawWave(now) {
    W.raf = requestAnimationFrame(drawWave);
    if (!mic.isConnected) return;
    const dt = W.last ? Math.min(0.1, (now - W.last) / 1000) : 0;
    W.last = now;
    const live = checking && !micOff();
    const goal = live ? W.target : 0;
    // Rise over ~150 ms, settle over ~400 ms; a level that stops arriving drains away.
    W.level += (goal - W.level) * (1 - Math.exp(-dt * (goal > W.level ? 7 : 2.5)));
    W.target *= Math.exp(-dt * 1.5);
    // The flow speeds up a little with your voice.
    W.t += dt * (1.1 + W.level * 2.2);
    const dpr = devicePixelRatio || 1;
    const cw = wave.clientWidth, ch = wave.clientHeight;
    if (wave.width !== Math.round(cw * dpr)) { wave.width = Math.round(cw * dpr); wave.height = Math.round(ch * dpr); }
    const g = wave.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, cw, ch);
    const mid = ch / 2;
    // A faint swell even in silence while the mic is live, so it reads as listening.
    const amp = (live ? 0.6 : 0) + Math.pow(W.level, 0.75) * (mid - 2.5);
    g.beginPath();
    for (let x = 0; x <= cw; x += 0.5) {
      const u = x / cw;
      const env = Math.pow(Math.sin(Math.PI * u), 2);
      const y = 0.65 * Math.sin(2 * Math.PI * 1.15 * u + W.t * 2.2) + 0.35 * Math.sin(2 * Math.PI * 1.9 * u - W.t * 1.5);
      if (x === 0) g.moveTo(x, mid); else g.lineTo(x, mid + amp * env * y);
    }
    g.strokeStyle = micOff() ? 'rgba(255,138,142,.85)' : 'rgba(230,230,234,.85)';
    g.lineWidth = 1.6; g.lineCap = 'round'; g.lineJoin = 'round';
    g.stroke();
  }
  function runWave(on) {
    if (on && !W.raf) { W.last = 0; W.raf = requestAnimationFrame(drawWave); }
    else if (!on && W.raf) { cancelAnimationFrame(W.raf); W.raf = 0; W.level = W.target = 0; }
  }


  function flash(text, err, ms = 6000) {
    note = { text, err };
    clearTimeout(timers.note);
    timers.note = setTimeout(() => { note = null; render(); }, ms);
    render();
  }

  // Re-read the recorder. Saving is a background job, so its end is not a recorder state change.
  async function refreshStatus() {
    try { st = await lumos.call('recording.status'); } catch (_) { /* keep the last state */ }
    render();
  }

  function setVisible(label, on) {
    if (shown[label] === on) return;
    shown[label] = on;
    lumos.invoke(on ? 'show_window' : 'hide_window', { label }).catch(() => { shown[label] = null; });
  }

  // A press on the toolbar takes focus from the popover, which closes it and re-renders this pill
  // before the button is released. Rebuilding the buttons mid-press swallowed that first click, so
  // while a button is held, hold off on rebuilding until it is released.
  let pressing = false;
  let renderPending = false;
  let lastHtml = null;
  pill.addEventListener('pointerdown', () => { pressing = true; });
  addEventListener('pointerup', () => {
    pressing = false;
    if (renderPending) { renderPending = false; setTimeout(render, 0); }
  });
  addEventListener('blur', () => { pressing = false; if (renderPending) { renderPending = false; render(); } });

  function render() {
    if (pressing) { renderPending = true; return; }
    const s = st.state;
    const saving = (st.pendingFinalize || []).length > 0;
    const idle = s === 'idle' || s === 'failed';
    let html = '';
    const msg = () => note ? `<span class="status ${note.err ? 'err' : ''}" data-tauri-drag-region>${lumos.esc(note.text)}</span>` : '';
    if (idle) {
      if (saving) html += `<span class="spin" aria-hidden="true"></span><span class="status" data-tauri-drag-region>Saving…</span>`;
      else if (saved) html += `<span class="status saved" data-tauri-drag-region>✓ Saved</span>${ibtn('reveal', icon.folder, 'Show in Finder')}${ibtn('library', icon.library, 'Open library')}${ibtn('dismiss', icon.x, 'Dismiss')}`;
      if (note) html += msg() + (saved ? '' : ibtn('dismiss', icon.x, 'Dismiss'));
      if (!saving && !saved && !note) {
        html += ibtn('record', icon.record, 'Start recording', 'rec');
        html += btn('notes', icon.notes, `notes${wins.notes ? ' on' : ''}`, `aria-pressed="${wins.notes}" aria-label="Speaker notes" title="${wins.notes ? 'Hide speaker notes' : 'Speaker notes (never recorded)'}"`);
        html += '<span id="mic-slot"></span>';
        html += sep + ibtn('unpin', icon.x, 'Hide toolbar');
      }
    } else if (s === 'preparing') {
      html += `<span class="spin" aria-hidden="true"></span><span class="status" data-tauri-drag-region>Getting ready…</span>` + ibtn('cancel', icon.x, 'Cancel');
    } else if (s === 'countdown') {
      html += `<span class="count" id="count" data-tauri-drag-region>…</span>` + ibtn('cancel', icon.x, 'Cancel');
    } else if (s === 'recording' || s === 'paused') {
      const paused = s === 'paused';
      html += ibtn('stop', icon.stop, 'Stop and save', 'stop');
      html += `<span class="time ${paused ? 'paused' : ''}" id="time" data-tauri-drag-region></span>`;
      if (confirming) {
        const yes = confirming === 'discard' ? 'Discard' : 'Restart';
        html += `<span class="status" data-tauri-drag-region>${yes} this recording?</span>`;
        html += btn('confirm-yes', yes, 'text danger') + btn('confirm-no', 'Keep', 'text');
      } else {
        html += paused ? ibtn('resume', icon.play, 'Resume') : ibtn('pause', icon.pause, 'Pause');
        html += ibtn('restart', icon.restart, 'Restart recording');
        html += ibtn('discard', icon.trash, 'Delete recording');
        // Window recordings capture only that window, so drawings would not show up in them.
        const canDraw = st.source?.source?.kind !== 'window';
        if (st.micEnabled || canDraw) html += sep;
        if (st.micEnabled) html += '<span id="mic-slot"></span>';
        if (canDraw) {
          html += btn('draw', icon.pen, `draw${drawing ? ' on' : ''}`, `aria-pressed="${drawing}" aria-label="Draw on screen" title="${drawing ? 'Stop drawing and clear (Esc)' : 'Draw on screen'}"`);
        }
      }
      html += msg();
    } else {
      html += `<span class="spin" aria-hidden="true"></span><span class="status" data-tauri-drag-region>${s === 'discarding' ? 'Discarding…' : 'Working…'}</span>`;
    }
    // Only rebuild when the layout changed, so running transitions (the mic morph) aren't cut off.
    if (html !== lastHtml) {
      pill.innerHTML = html;
      lastHtml = html;
      pill.querySelector('#mic-slot')?.replaceWith(mic);
    }
    const t = document.getElementById('time');
    if (t) t.textContent = lumos.fmtClock(st.elapsedUs);
    if (!optimisticMute) micMuted = !!st.micMuted;
    checking = idle;
    syncMic();
    runWave(checking && mic.isConnected);
    if (s === 'countdown') tickCountdown();

    // The toolbar and face bubble exist only while they have something to show.
    const busy = !idle || saving || !!saved || !!note;
    setVisible('toolbar', busy || (pinned && !wins.mainFocused));
    // The camera bubble stays up on every desktop until the camera is turned off or Lumos quits.
    // It only steps aside while the library or settings window is open (never while recording).
    // A recording whose camera is off (its chosen camera wasn't connected) hides it, so it isn't recorded.
    setVisible('bubble', allowed.camera && camOn() && (idle ? !wins.mainVisible : st.cameraEnabled !== false));
    syncMicCheck(allowed.microphone && shown.toolbar && checking && mic.isConnected && nextMicOn());
    // Keep checking while a save runs, in case an event was missed.
    clearTimeout(timers.poll);
    if (saving) timers.poll = setTimeout(refreshStatus, 2000);
  }

  // Turning drawing off closes the overlay, which also clears every stroke.
  async function setDraw(on) {
    if (drawing === on) return;
    drawing = on;
    render();
    try { await lumos.invoke('set_draw_mode', { on }); } catch (e) { drawing = false; flash(lumos.errText(e), true); }
  }

  function tickCountdown() {
    clearInterval(timers.count);
    const update = () => {
      const el = document.getElementById('count');
      if (!el) return clearInterval(timers.count);
      el.textContent = Math.max(1, Math.ceil((countdownEnd - Date.now()) / 1000));
    };
    update();
    timers.count = setInterval(update, 150);
  }

  // The engine stops a mic check 6 s after the last renewal, so a hidden or closed toolbar never
  // leaves the mic on. Renew while it is wanted; stop at once when it isn't.
  let checkOn = false;
  function syncMicCheck(want) {
    if (want === checkOn) return;
    checkOn = want;
    clearInterval(timers.check);
    const call = (on) => lumos.call('audio.monitor', on ? { on, deviceId: pref('micId', null) || undefined } : { on }).catch(() => {});
    if (want) { call(true); timers.check = setInterval(() => call(true), 3000); } else call(false);
  }

  let optimisticMute = false;   // a mute call is in flight; its own result settles the state
  const actions = {
    draw: () => setDraw(!drawing),
    async mic() {
      if (checking) {
        // Same switch as the popover's microphone row; the popover hears it through `storage`.
        localStorage.setItem('micOn', JSON.stringify(!nextMicOn()));
        render();
        return;
      }
      const next = !micMuted;
      micMuted = next; optimisticMute = true; syncMic();
      try { st = await lumos.call('recording.setMicMuted', { muted: next }); }
      catch (e) { micMuted = !next; throw e; }
      finally { optimisticMute = false; render(); }
    },
    pause: () => lumos.call('recording.pause'),
    resume: () => lumos.call('recording.resume'),
    async stop() { try { await lumos.call('recording.stop', { wait: false }); } catch (e) { flash(lumos.errText(e), true); } },
    cancel: () => lumos.call('recording.cancel', { confirm: true }),
    discard() { confirming = 'discard'; render(); },
    restart() { confirming = 'restart'; render(); },
    'confirm-no'() { confirming = null; render(); },
    async 'confirm-yes'() {
      const what = confirming;
      confirming = null;
      // A restart keeps the speaker notes up; a plain discard ends the recording and hides them.
      restarting = what === 'restart';
      try {
        await lumos.call('recording.cancel', { confirm: true });
        // Start again with the same source, camera and mic the menu last used.
        if (what === 'restart') await lumos.call('recording.start', await startParams());
      } catch (e) { restarting = false; throw e; }
    },
    dismiss() { saved = null; note = null; render(); },
    // Same source, camera and mic the popover last used; with none yet, the Settings defaults.
    async record() {
      syncMicCheck(false);
      await lumos.invoke('hide_window', { label: 'menu' });
      await lumos.call('recording.start', await startParams());
    },
    notes: () => lumos.invoke(wins.notes ? 'hide_window' : 'show_window', { label: 'notes' }),
    unpin() { pinned = false; render(); },
    async library() { await lumos.invoke('show_window', { label: 'main' }); lumos.emit('show-tab', 'library'); },
    async reveal() { if (saved) await lumos.call('library.reveal', { id: saved.id }); },
  };

  pill.addEventListener('click', async (ev) => {
    const b = ev.target.closest('[data-act]');
    if (!b) return;
    try { await actions[b.dataset.act](); } catch (e) { flash(lumos.errText(e), true); }
  });

  lumos.onEvent((ev) => {
    switch (ev.type) {
      case 'recorder.stateChanged':
        // Never leave the full-screen overlay up once there is no toolbar button to close it.
        if (ev.data.state !== 'recording' && ev.data.state !== 'paused') { confirming = null; setDraw(false); }
        if (ev.data.state === 'countdown') {
          lumos.call('settings.get', { path: 'recording.countdownSeconds' }).then((secs) => { countdownEnd = Date.now() + (Number(secs) || 0) * 1000; tickCountdown(); }).catch(() => {});
        }
        if (ev.data.state === 'preparing') { saved = null; note = null; restarting = false; }
        // The speaker notes stay up through every Space and full-screen app until the recording is
        // done (stopped, discarded or failed) or you close them yourself.
        if ((st.state === 'recording' || st.state === 'paused') && ['stopping', 'discarding', 'failed'].includes(ev.data.state)
            && !(ev.data.state === 'discarding' && restarting) && wins.notes) {
          lumos.invoke('hide_window', { label: 'notes' }).catch(() => {});
        }
        st = ev.data; render(); break;
      case 'recorder.tick': {
        st.elapsedUs = ev.data.elapsedUs;
        const t = document.getElementById('time');
        if (t) t.textContent = lumos.fmtClock(st.elapsedUs);
        break;
      }
      case 'audio.level': feedLevels(ev.data.mic); break;
      case 'recorder.warning': flash(ev.data.message || 'Warning', true, 8000); break;
      case 'recording.ready':
        saved = { id: ev.data.recordingId, name: lumos.basename(ev.data.outputPath), path: ev.data.outputPath };
        clearTimeout(timers.saved); timers.saved = setTimeout(() => { saved = null; render(); }, 15000);
        refreshStatus();
        afterStop();
        break;
      case 'recording.failed':
        flash(`Couldn't save: ${(ev.data.error && ev.data.error.message) || 'unknown error'}`, true, 12000);
        refreshStatus(); break;
    }
  });

  // Settings → Saving → "When a recording finishes". `notify` keeps the "Saved" pill with its buttons.
  async function afterStop() {
    const what = await lumos.call('settings.get', { path: 'output.afterStop' }).catch(() => 'notify');
    if (what === 'notify') return;
    try {
      if (what === 'reveal') await actions.reveal();
      else if (what === 'openLibrary') await actions.library();
    } catch (e) { flash(lumos.errText(e), true); return; }
    actions.dismiss();
  }

  lumos.on('draw-exit', () => setDraw(false));
  // The popover tour's last step points at the toolbar.
  lumos.on('tour-toolbar', (on) => pill.classList.toggle('tour-glow', !!on));
  // The popover changed the camera or mic: show or hide the bubble, follow the mic switch, and
  // restart the mic check on a newly picked mic.
  addEventListener('storage', (e) => {
    if (e.key !== 'camOn' && e.key !== 'micOn' && e.key !== 'micId') return;
    if (e.key === 'micId') syncMicCheck(false);
    render();
  });
  lumos.on('windows-changed', (w) => {
    if ((w.menu && !wins.menu) || (w.notes && !wins.notes)) pinned = true;
    // Trust the real window state over our cache, so a bubble hidden from elsewhere comes back.
    if (typeof w.bubble === 'boolean') shown.bubble = w.bubble;
    if (typeof w.toolbar === 'boolean') shown.toolbar = w.toolbar;
    wins = w;
    render();
    if (!allowed.camera || !allowed.microphone) refreshAllowed();
  });
  // After clicking a toolbar button the toolbar has focus, so Cmd+Z lands here: pass it to the overlay.
  addEventListener('keydown', (e) => {
    if (!drawing) return;
    if (e.metaKey && !e.shiftKey && e.key.toLowerCase() === 'z') { e.preventDefault(); lumos.emit('draw-undo'); }
    else if (e.key === 'Escape') setDraw(false);
  });

  // Keep the transparent window as small as the pill so it never blocks clicks beneath it.
  new ResizeObserver(() => {
    const r = pill.getBoundingClientRect();
    lumos.invoke('set_window_size', { label: 'toolbar', width: Math.ceil(r.width) + 56, height: Math.ceil(r.height) + 56 })
      .then(() => lumos.invoke('set_glass', { label: 'toolbar', glass: [r.left, r.top, r.width, r.height, 22, 1] }))
      .catch(() => {});
  }).observe(pill);

  // The popover's camera toggle lives in another window; follow it.
  addEventListener('storage', (e) => { if (e.key === 'camOn' || e.key === null) render(); });

  render();
  refreshStatus();
  refreshAllowed();
})();
