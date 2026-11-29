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
  const startParams = () => {
    const params = pref('lastStart', {}) || {};
    delete params.systemAudio;
    params.camera = { enabled: camOn(), deviceId: camOn() ? pref('camId', null) : null };
    const micOn = pref('micOn', true) !== false;
    params.mic = { enabled: micOn, deviceId: micOn ? pref('micId', null) : null };
    return params;
  };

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
        html += sep + ibtn('unpin', icon.x, 'Hide toolbar');
      }
    } else if (s === 'preparing') {
      html += `<span class="spin" aria-hidden="true"></span><span class="status" data-tauri-drag-region>Getting ready…</span>` + ibtn('cancel', icon.x, 'Cancel');
    } else if (s === 'countdown') {
      html += `<span class="count" id="count" data-tauri-drag-region>…</span>` + ibtn('cancel', icon.x, 'Cancel');
    } else if (s === 'recording' || s === 'paused') {
      const paused = s === 'paused';
      html += ibtn('stop', icon.stop, 'Stop and save', 'stop');
      html += `<span class="time ${paused ? 'paused' : ''}" id="time" data-tauri-drag-region>${lumos.fmtClock(st.elapsedUs)}</span>`;
      if (confirming) {
        const yes = confirming === 'discard' ? 'Discard' : 'Restart';
        html += `<span class="status" data-tauri-drag-region>${yes} this recording?</span>`;
        html += btn('confirm-yes', yes, 'text danger') + btn('confirm-no', 'Keep', 'text');
      } else {
        html += paused ? ibtn('resume', icon.play, 'Resume') : ibtn('pause', icon.pause, 'Pause');
        html += ibtn('restart', icon.restart, 'Restart recording');
        html += ibtn('discard', icon.trash, 'Delete recording');
        // Window recordings capture only that window, so drawings would not show up in them.
        if (st.source?.source?.kind !== 'window') {
          html += sep;
          html += btn('draw', icon.pen, `draw${drawing ? ' on' : ''}`, `aria-pressed="${drawing}" aria-label="Draw on screen" title="${drawing ? 'Stop drawing and clear (Esc)' : 'Draw on screen'}"`);
        }
      }
      html += msg();
    } else {
      html += `<span class="spin" aria-hidden="true"></span><span class="status" data-tauri-drag-region>${s === 'discarding' ? 'Discarding…' : 'Working…'}</span>`;
    }
    // Only touch the buttons when something visible changed.
    if (html !== lastHtml) { pill.innerHTML = html; lastHtml = html; }
    if (s === 'countdown') tickCountdown();

    // The toolbar and face bubble exist only while they have something to show.
    const busy = !idle || saving || !!saved || !!note;
    setVisible('toolbar', busy || (pinned && !wins.mainFocused));
    // Idle, the bubble previews the camera while the toolbar is up, so its shape can be changed.
    setVisible('bubble', camOn() && (!idle || (pinned && !wins.mainFocused)));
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

  const actions = {
    draw: () => setDraw(!drawing),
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
      await lumos.call('recording.cancel', { confirm: true });
      // Start again with the same source, camera and mic the menu last used.
      if (what === 'restart') await lumos.call('recording.start', startParams());
    },
    dismiss() { saved = null; note = null; render(); },
    // Same source, camera and mic the popover last used; with none yet, the Settings defaults.
    async record() {
      await lumos.invoke('hide_window', { label: 'menu' });
      await lumos.call('recording.start', startParams());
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
        if (ev.data.state === 'preparing') { saved = null; note = null; }
        st = ev.data; render(); break;
      case 'recorder.tick': {
        st.elapsedUs = ev.data.elapsedUs;
        const t = document.getElementById('time');
        if (t) t.textContent = lumos.fmtClock(st.elapsedUs);
        break;
      }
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
  // Turning the camera on or off in the popover shows or hides the bubble right away.
  addEventListener('storage', (e) => { if (e.key === 'camOn') render(); });
  lumos.on('windows-changed', (w) => {
    if ((w.menu && !wins.menu) || (w.notes && !wins.notes)) pinned = true;
    // Trust the real window state over our cache, so a bubble hidden from elsewhere comes back.
    if (typeof w.bubble === 'boolean') shown.bubble = w.bubble;
    if (typeof w.toolbar === 'boolean') shown.toolbar = w.toolbar;
    wins = w;
    render();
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
    lumos.invoke('set_window_size', { label: 'toolbar', width: Math.ceil(r.width) + 16, height: Math.ceil(r.height) + 16 }).catch(() => {});
  }).observe(pill);

  render();
  refreshStatus();
})();
