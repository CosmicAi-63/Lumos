// A short spotlight tour of the popover. It starts after onboarding's "Record your first video" and
// again from "Show Tour" in the menu-bar icon's right-click menu. Everything but one control is
// dimmed, with a card explaining it. It ends on the Start recording button, ready to record.
//
// The overlay is a sibling of the popover card (menu.js rebuilds the card's contents often), and is
// clipped to the card's rounded shape so the transparent window margin never darkens.
(() => {
  const { lumos } = window;
  const card = document.getElementById('card');

  const STEPS = [
    { sel: ['.sources'], title: 'Choose what to record',
      body: 'A whole display, one window, or an area you drag out. The arrow on a tile picks which display or window.' },
    { sel: ['[data-acc="cam"]'], title: 'Your camera',
      body: 'It appears as a round bubble you can drag anywhere on screen. Switch it off here when you don’t want it.' },
    { sel: ['[data-acc="mic"]', '[data-acc="sys"]'], title: 'Sound',
      body: 'Your microphone, and sound from your Mac, like a video or a call. Open a row to pick a device or set the volume.' },
    { sel: ['.notes-btn'], title: 'Speaker notes',
      body: 'A floating card for your script or talking points. It never shows up in the video.' },
    { sel: ['.lib'], title: 'Library',
      body: 'Every recording is saved here. Play it, rename it, export it, or show it in Finder.' },
    { sel: ['.go'], title: 'You’re ready', toolbar: true,
      body: 'Click Start recording. After a short countdown, the toolbar on the left of your screen lets you pause, restart, mute, draw on screen, and stop to save.' },
  ];

  const root = document.createElement('div');
  root.className = 'tour';
  root.hidden = true;
  root.innerHTML = `<div class="tour-hole"></div>
    <div class="tour-tip" role="dialog" aria-modal="true" aria-labelledby="tour-title">
      <div class="tour-top"><span class="tour-count"></span>
        <button class="tour-skip" data-tour="skip">Skip tour</button></div>
      <h2 id="tour-title" class="tour-title"></h2>
      <p class="tour-body"></p>
      <div class="tour-nav"><span class="tour-dots" aria-hidden="true"></span><span class="spacer"></span>
        <button class="tour-back" data-tour="back">Back</button>
        <button class="tour-next" data-tour="next">Next</button></div>
    </div>`;
  document.body.appendChild(root);
  const hole = root.querySelector('.tour-hole');
  const tip = root.querySelector('.tour-tip');

  let step = -1;          // -1: not running
  let frame = 0;

  const targets = (s) => s.sel.map((q) => card.querySelector(q)).filter(Boolean);

  function place() {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      if (step < 0) return;
      const els = targets(STEPS[step]);
      // A recording is under way (the setup controls are gone): leave the tour for later.
      if (!els.length) { stop(false); return; }
      const c = card.getBoundingClientRect();
      Object.assign(root.style, { left: `${c.left}px`, top: `${c.top}px`, width: `${c.width}px`, height: `${c.height}px` });
      const rs = els.map((e) => e.getBoundingClientRect());
      const pad = 5;
      const l = Math.min(...rs.map((r) => r.left)) - c.left - pad;
      const t = Math.min(...rs.map((r) => r.top)) - c.top - pad;
      const r = Math.max(...rs.map((x) => x.right)) - c.left + pad;
      const b = Math.max(...rs.map((x) => x.bottom)) - c.top + pad;
      Object.assign(hole.style, { left: `${l}px`, top: `${t}px`, width: `${r - l}px`, height: `${b - t}px` });
      // The card goes on whichever side of the spotlight has more room.
      const th = tip.offsetHeight;
      const below = c.height - b;
      const y = below >= th + 16 || below >= t ? Math.min(b + 10, c.height - th - 10) : Math.max(10, t - th - 10);
      tip.style.top = `${y}px`;
    });
  }

  function show(i) {
    step = i;
    const s = STEPS[i];
    root.querySelector('.tour-count').textContent = `${i + 1} of ${STEPS.length}`;
    root.querySelector('.tour-title').textContent = s.title;
    root.querySelector('.tour-body').textContent = s.body;
    root.querySelector('.tour-dots').innerHTML = STEPS.map((_, j) => `<i class="${j === i ? 'on' : ''}"></i>`).join('');
    root.querySelector('.tour-back').hidden = i === 0;
    const last = i === STEPS.length - 1;
    root.querySelector('.tour-next').textContent = last ? 'Done' : 'Next';
    root.querySelector('.tour-skip').hidden = last;
    lumos.emit('tour-toolbar', !!s.toolbar);
    tip.classList.remove('in');
    void tip.offsetWidth;
    tip.classList.add('in');
    place();
    root.querySelector('.tour-next').focus({ preventScroll: true });
  }

  function start() {
    if (!card.querySelector('.go')) return;   // recording: nothing to point at
    root.hidden = false;
    show(0);
  }

  function stop(focusRecord = true) {
    if (step < 0) return;
    step = -1;
    root.hidden = true;
    lumos.emit('tour-toolbar', false);
    if (focusRecord) card.querySelector('.go')?.focus({ preventScroll: true });
  }

  root.addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-tour]');
    if (!b) return;
    if (b.dataset.tour === 'skip') stop();
    else if (b.dataset.tour === 'back') show(Math.max(0, step - 1));
    else if (step >= STEPS.length - 1) stop();
    else show(step + 1);
  });
  addEventListener('keydown', (ev) => {
    if (step < 0) return;
    if (ev.key === 'Escape') { ev.preventDefault(); stop(); }
    else if (ev.key === 'ArrowRight') { ev.preventDefault(); if (step < STEPS.length - 1) show(step + 1); }
    else if (ev.key === 'ArrowLeft') { ev.preventDefault(); if (step > 0) show(step - 1); }
  }, true);

  // The popover re-renders and resizes often (devices load, lists open): follow the target.
  new MutationObserver(place).observe(card, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-open', 'class'] });
  new ResizeObserver(place).observe(card);
  addEventListener('resize', place);

  lumos.on('start-tour', () => setTimeout(start, 120));
})();
