// First-run onboarding: welcome → permissions → finish. Progress is saved by the app (onboarding.json),
// so quitting and reopening for Screen Recording comes back to the permissions step.
//
// Camera and microphone: "Allow" shows macOS's own dialog (engine tool permissions.request).
// Accessibility and Screen Recording have no dialog that grants them: "Open Settings" opens the right
// System Settings list and floats a helper over it to drag Lumos in (dragtip.html).
(() => {
  const { lumos } = window;
  const STEPS = ['welcome', 'permissions', 'finish'];
  const $ = (id) => document.getElementById(id);
  const esc = lumos.esc;

  const svg = (d) => `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
  const ROWS = [
    { k: 'camera', name: 'Camera', why: 'Shows you in the face bubble.', req: false,
      icon: svg('<path d="M15 10l5-3v10l-5-3"/><rect x="3" y="6" width="12" height="12" rx="2.5"/>') },
    { k: 'microphone', name: 'Microphone', why: 'Records your voice.', req: false,
      icon: svg('<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0"/><path d="M12 17.5V21"/>') },
    { k: 'accessibility', name: 'Accessibility', why: 'Lets Lumos follow your clicks and keys while you record.', req: true,
      icon: svg('<circle cx="12" cy="4.5" r="1.6"/><path d="M5 8.5l7 1.5 7-1.5"/><path d="M12 10v4.5l-3 6"/><path d="M12 14.5l3 6"/>') },
    { k: 'screen', name: 'Screen & System Audio Recording', why: 'Records your screen and the sound your Mac plays. Lumos quits and reopens once after you switch it on.', req: true,
      icon: svg('<rect x="3" y="4" width="18" height="12.5" rx="2"/><path d="M8.5 20h7"/><path d="M12 16.5V20"/>') },
  ];
  const CHECK = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';

  let step = null;
  let perms = {};
  const opened = { screen: false, accessibility: false };   // "Open Settings" was clicked
  const asking = {};                                         // a macOS dialog is up for this one
  let pollTimer = null;
  let err = '';
  let reopened = false;   // just came back from Quit & Reopen

  // ---------- ambient sound: a soft generated pad, no audio files ----------
  // Ambient pad loudness and timing, in seconds: swell in, stay a while, fade out for good.
  const PEAK = 0.045, HOLD = 18, FADE = 10;
  const sound = {
    on: localStorage.getItem('ob.sound') !== 'off',
    ctx: null, master: null,
    start() {
      try { this.play(); } catch (e) { console.warn('ambient sound unavailable', e); }
    },
    play() {
      // Plays once: a quiet swell that fades away on its own after about half a minute.
      if (!this.on || this.ctx || this.played) return;
      this.played = true;
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      const ctx = new AC();
      const master = ctx.createGain();
      master.gain.value = 0;
      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass'; filter.frequency.value = 900; filter.Q.value = 0.6;
      // A slow sweep of the filter makes the pad breathe.
      const lfo = ctx.createOscillator(), lfoGain = ctx.createGain();
      lfo.frequency.value = 0.06; lfoGain.gain.value = 380;
      lfo.connect(lfoGain).connect(filter.frequency);
      // A little echo for space.
      const delay = ctx.createDelay(1), fb = ctx.createGain(), wet = ctx.createGain();
      delay.delayTime.value = 0.38; fb.gain.value = 0.32; wet.gain.value = 0.35;
      filter.connect(master); filter.connect(delay); delay.connect(fb).connect(delay); delay.connect(wet).connect(master);
      master.connect(ctx.destination);
      // A major, open voicing. Each note is two slightly detuned oscillators with its own slow swell.
      [110, 164.81, 220, 277.18, 329.63, 440].forEach((f, i) => {
        const g = ctx.createGain();
        g.gain.value = i === 5 ? 0.05 : 0.11;
        const swell = ctx.createOscillator(), swellGain = ctx.createGain();
        swell.frequency.value = 0.045 + i * 0.017; swellGain.gain.value = g.gain.value * 0.6;
        swell.connect(swellGain).connect(g.gain);
        for (const [type, cents] of [['sine', -5], ['triangle', 5]]) {
          const o = ctx.createOscillator();
          o.type = type; o.frequency.value = f; o.detune.value = cents;
          o.connect(g); o.start();
        }
        g.connect(filter); swell.start();
      });
      lfo.start();
      const now = ctx.currentTime;
      master.gain.setValueAtTime(0, now);
      master.gain.linearRampToValueAtTime(PEAK, now + 4);
      master.gain.setValueAtTime(PEAK, now + HOLD);
      master.gain.linearRampToValueAtTime(0, now + HOLD + FADE);
      this.ctx = ctx; this.master = master;
      // The audio clock waits while WebKit holds the sound, so check it rather than wall time.
      const done = setInterval(() => {
        if (this.ctx !== ctx) clearInterval(done);
        else if (ctx.currentTime > now + HOLD + FADE) { clearInterval(done); this.stop(0.1); }
      }, 1000);
      // WebKit may hold audio until the first click: resume then.
      if (ctx.state === 'suspended') {
        const wake = () => { ctx.resume(); removeEventListener('pointerdown', wake, true); };
        addEventListener('pointerdown', wake, true);
      }
    },
    stop(seconds = 1.5) {
      const { ctx, master } = this;
      if (!ctx) return;
      this.ctx = null; this.master = null;
      const now = ctx.currentTime;
      master.gain.cancelScheduledValues(now);
      master.gain.setValueAtTime(master.gain.value, now);
      master.gain.linearRampToValueAtTime(0, now + seconds);
      setTimeout(() => ctx.close().catch(() => {}), seconds * 1000 + 100);
    },
    toggle() {
      this.on = !this.on;
      this.played = false;
      localStorage.setItem('ob.sound', this.on ? 'on' : 'off');
      $('sound').setAttribute('aria-pressed', String(this.on));
      if (this.on && step !== 'finish') this.start(); else this.stop(0.6);
    },
  };

  // ---------- steps ----------
  function go(name) {
    step = name;
    const at = STEPS.indexOf(name);
    document.body.dataset.step = name;
    document.querySelectorAll('.step').forEach((el) => {
      const i = STEPS.indexOf(el.dataset.step);
      el.classList.toggle('active', i === at);
      el.classList.toggle('before', i < at);
      el.inert = i !== at;
    });
    document.querySelectorAll('.dots i').forEach((d, i) => d.classList.toggle('on', i === at));
    if (name !== 'finish') lumos.invoke('onboarding_save', { step: name }).catch(() => {});
    if (name === 'permissions') {
      renderPerms(true);
      poll();
      clearInterval(pollTimer);
      pollTimer = setInterval(poll, 1500);
    } else {
      clearInterval(pollTimer);
      pollTimer = null;
      lumos.invoke('hide_drag_tip').catch(() => {});
    }
    if (name === 'finish') setTimeout(() => sound.stop(4), 2200);
    // Move keyboard focus to the step's main button once it has slid in.
    setTimeout(() => {
      if (name === 'welcome') return;
      const target = { permissions: document.querySelector('.perm .row-btn') || $('continue'), finish: $('record') }[name];
      target?.focus({ preventScroll: true });
    }, 650);
  }

  // ---------- permissions ----------
  const granted = (k) => perms[k] === 'granted';
  const requiredDone = () => granted('screen') && granted('accessibility');

  function control(r) {
    if (granted(r.k)) return `<span class="allowed">${CHECK}Allowed</span>`;
    if (r.k === 'camera' || r.k === 'microphone') {
      if (asking[r.k]) return '<button class="row-btn plain" type="button" disabled>Waiting…</button>';
      if (perms[r.k] === 'notRequested' || !perms[r.k]) return `<button class="row-btn primary" type="button" data-act="ask" data-k="${r.k}">Allow</button>`;
      return `<button class="row-btn plain" type="button" data-act="settings" data-k="${r.k}">Open Settings</button>`;
    }
    if (r.k === 'screen' && opened.screen) {
      return `<button class="row-btn plain" type="button" data-act="settings" data-k="screen">Settings</button>
        <button class="row-btn primary" type="button" data-act="relaunch">Quit &amp; Reopen</button>`;
    }
    return `<button class="row-btn ${opened[r.k] ? 'plain' : 'primary'}" type="button" data-act="settings" data-k="${r.k}">Open Settings</button>`;
  }

  // Rebuilds only the parts that changed, so the rows don't re-animate on every poll.
  function renderPerms(full) {
    const list = $('perms');
    if (full || !list.children.length) {
      list.innerHTML = ROWS.map((r) => `
        <li class="perm" data-k="${r.k}">
          <span class="ic">${r.icon}</span>
          <div>
            <div class="name">${esc(r.name)} <span class="pill ${r.req ? 'req' : 'opt'}">${r.req ? 'Required' : 'Optional'}</span></div>
            <div class="why">${esc(r.why)}</div>
          </div>
          <div class="ctl"></div>
        </li>`).join('');
    }
    const next = ROWS.find((r) => !granted(r.k) && (r.req || perms[r.k] === 'notRequested'));
    for (const r of ROWS) {
      const li = list.querySelector(`[data-k="${r.k}"]`);
      li.classList.toggle('granted', granted(r.k));
      li.classList.toggle('next', next === r);
      const html = control(r);
      const ctl = li.querySelector('.ctl');
      if (ctl.dataset.html !== html) {
        const hadFocus = ctl.contains(document.activeElement);
        ctl.innerHTML = html;
        ctl.dataset.html = html;
        if (hadFocus) ctl.querySelector('button')?.focus({ preventScroll: true });
      }
    }
    $('continue').disabled = !requiredDone();
    let note = '';
    if (err) note = esc(err);
    else if (requiredDone()) note = granted('camera') && granted('microphone') ? 'Everything is on.' : 'Camera and microphone are optional. You can allow them later from the menu.';
    else if (reopened && granted('screen')) note = '<b>Welcome back.</b> Lumos reopened and Screen Recording is on.';
    else if (opened.screen && !granted('screen')) note = '<b>Switched on Screen Recording?</b> Click Quit &amp; Reopen. Lumos closes for a moment and this guide comes back where you left off. If macOS offers to Quit &amp; Reopen instead, that works too.';
    else if (opened.accessibility && !granted('accessibility')) note = 'Drag Lumos into the Accessibility list, or switch it on if it\'s already there.';
    else note = 'Accessibility and Screen Recording are switched on in System Settings. Lumos shows you where. After Screen Recording, Lumos quits and reopens once. That\'s expected.';
    $('p-note').innerHTML = note;
  }

  async function poll() {
    let p;
    try { p = await lumos.call('permissions.status'); } catch (_) { return; }
    const before = { ...perms };
    perms = p;
    // Just switched on in System Settings: put the helper away and come back here.
    const flipped = ['accessibility', 'screen'].some((k) => p[k] === 'granted' && before[k] && before[k] !== 'granted');
    if (flipped) {
      lumos.invoke('hide_drag_tip').catch(() => {});
      lumos.invoke('show_window', { label: 'onboarding' }).catch(() => {});
    }
    if (step === 'permissions') renderPerms(false);
  }

  async function act(btn) {
    const { act: what, k } = btn.dataset;
    err = '';
    if (what === 'ask') {
      asking[k] = true;
      renderPerms(false);
      try { await lumos.call('permissions.request', { permission: k }); } catch (e) { err = lumos.errText(e); }
      asking[k] = false;
      await poll();
      renderPerms(false);
    } else if (what === 'settings') {
      if (k in opened) opened[k] = true;
      try { await lumos.invoke('show_drag_tip', { kind: k }); } catch (e) { err = lumos.errText(e); }
      renderPerms(false);
    } else if (what === 'relaunch') {
      btn.disabled = true;
      btn.textContent = 'Reopening…';
      sound.stop(0.8);
      $('p-note').innerHTML = '<b>Lumos is reopening.</b> It closes for a moment and comes back here in a few seconds.';
      localStorage.setItem('ob.reopened', '1');
      try {
        await lumos.invoke('onboarding_save', { step: 'permissions' });
        await lumos.invoke('relaunch');
      } catch (e) {
        localStorage.removeItem('ob.reopened');
        err = lumos.errText(e);
        renderPerms(false);
      }
    }
  }

  // ---------- wiring ----------
  $('sound').setAttribute('aria-pressed', String(sound.on));
  $('sound').addEventListener('click', () => sound.toggle());
  $('start').addEventListener('click', () => { go('permissions'); sound.start(); });
  $('perms').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-act]');
    if (btn && !btn.disabled) act(btn);
  });
  $('continue').addEventListener('click', () => { if (requiredDone()) go('finish'); });
  $('record').addEventListener('click', () => { sound.stop(0.5); lumos.invoke('onboarding_finish', { openMenu: true }); });
  $('done').addEventListener('click', () => { sound.stop(0.5); lumos.invoke('onboarding_finish', { openMenu: false }); });
  addEventListener('focus', () => { if (step === 'permissions') poll(); });
  addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && document.activeElement === document.body) {
      if (step === 'welcome') $('start').click();
      else if (step === 'permissions') $('continue').click();
      else if (step === 'finish') $('record').click();
    }
  });

  (async () => {
    let saved = {};
    try { saved = await lumos.invoke('onboarding_state'); } catch (_) {}
    // Reopened for Screen Recording (or closed half-way): continue where it was.
    reopened = localStorage.getItem('ob.reopened') === '1';
    localStorage.removeItem('ob.reopened');
    const resume = !saved.done && STEPS.includes(saved.step) && saved.step !== 'welcome' ? saved.step : 'welcome';
    if (resume === 'permissions') {
      try { perms = await lumos.call('permissions.status'); } catch (_) {}
    }
    go(resume === 'finish' ? 'permissions' : resume);
    sound.start();
  })();
})();
