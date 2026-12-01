// Library and settings window. Each control is one engine tool (docs/04-tools.md).
(() => {
  const { lumos } = window;
  const { esc } = lumos;
  const view = document.getElementById('view');
  const search = document.getElementById('search');
  let tab = 'library';
  let section = 'Saving';
  let presets = [];

  function toast(text, err = false, ms = 4000) {
    const t = document.getElementById('toast');
    t.textContent = text;
    t.className = 'toast' + (err ? ' err' : '');
    t.hidden = false;
    clearTimeout(toast.t);
    toast.t = setTimeout(() => { t.hidden = true; }, ms);
  }
  const fail = (e) => toast(lumos.errText(e), true, 7000);

  function setTab(name) {
    tab = name;
    document.querySelectorAll('.tab').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === name)));
    search.hidden = name !== 'library';
    document.getElementById('import').hidden = name !== 'library';
    render();
  }

  // ---- library -------------------------------------------------------------

  const svg = (d, size = 16) => `<svg width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
  const ICON = {
    folder: svg('<path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h2.6l1.4 1.5h5A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z"/>'),
    rename: svg('<path d="M10.2 2.8l3 3L5.5 13.5H2.5v-3z"/>'),
    transcript: svg('<path d="M4 2.5h5.5L12.5 5.5v8h-8.5z"/><path d="M6.5 8h4M6.5 10.5h4"/>'),
    export: svg('<path d="M8 10V2.5M5 5.5l3-3 3 3"/><path d="M3 9v3.5A1.5 1.5 0 0 0 4.5 14h7a1.5 1.5 0 0 0 1.5-1.5V9"/>'),
    trash: svg('<path d="M2.5 4.5h11M6 4.5V3h4v1.5M4 4.5l.7 8.6a1 1 0 0 0 1 .9h4.6a1 1 0 0 0 1-.9l.7-8.6"/>'),
    chevron: svg('<path d="M6 4l4 4-4 4"/>', 12),
    more: '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="3.5" cy="8" r="1.35"/><circle cx="8" cy="8" r="1.35"/><circle cx="12.5" cy="8" r="1.35"/></svg>',
    play: '<svg width="18" height="18" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M5.2 3.1v9.8a.6.6 0 0 0 .9.5l7.7-4.9a.6.6 0 0 0 0-1L6.1 2.6a.6.6 0 0 0-.9.5z"/></svg>',
  };

  let items = new Map(); // id -> summary, from the last render
  let renaming = false;
  const cardOf = (id) => view.querySelector(`.card[data-id="${CSS.escape(id)}"]`);

  async function renderLibrary() {
    const query = search.value.trim();
    const [list, health] = await Promise.all([
      lumos.call('library.list', { limit: 200, query: query || undefined }),
      lumos.call('system.health').catch(() => null),
    ]);
    if (!presets.length) presets = await lumos.call('export.presets').catch(() => []);
    items = new Map(list.items.map((r) => [r.id, r]));
    let html = '';
    const pending = health && health.problems.find((p) => p.code === 'RECOVERY_PENDING');
    if (pending) {
      html += `<div class="notice"><span>${esc(pending.message)}: a recording was interrupted.</span><button class="btn small" data-act="recover">Recover</button></div>`;
    }
    if (!list.items.length) {
      html += query
        ? `<div class="empty"><b>No matches</b>Nothing is titled “${esc(query)}”.</div>`
        : `<div class="empty"><b>No recordings yet</b>Press Record in the toolbar, or import an existing video.</div>`;
    } else {
      html += '<div class="grid">' + list.items.map(card).join('') + '</div>';
    }
    view.innerHTML = html;
    if (menu.id && !items.has(menu.id)) closeMenu(false);
    else if (menu.id) { markCard(menu.id, true); menu.back = cardOf(menu.id)?.querySelector('.more') || null; }
  }

  function card(r) {
    const thumb = r.thumbPath ? ` style="background-image:url('${esc(lumos.fileUrl(r.thumbPath))}')"` : '';
    const tags = r.tags.length ? `<div class="tags">${r.tags.map((t) => `<span class="tag">${esc(t)}</span>`).join('')}</div>` : '';
    const imported = r.origin === 'imported' ? ' · Imported' : '';
    return `<article class="card" data-id="${esc(r.id)}">
      <button class="thumb" data-act="play" aria-label="Play ${esc(r.title)}"${thumb}><span class="play">${ICON.play}</span><span class="dur">${lumos.fmtClock(r.durationUs)}</span></button>
      <div class="meta">
        <div class="title-row"><div class="title" title="${esc(r.title)}">${esc(r.title)}</div>
          <button class="more" data-act="menu" aria-label="Actions for ${esc(r.title)}" aria-haspopup="menu" aria-expanded="false">${ICON.more}</button></div>
        <div class="sub"><time data-ago="${esc(r.createdAt)}" datetime="${esc(r.createdAt)}" title="${esc(lumos.fmtDate(r.createdAt))}">${esc(lumos.fmtAgo(r.createdAt))}</time> · ${lumos.fmtBytes(r.bytes)}${imported}</div>${tags}
      </div></article>`;
  }

  function openModal(html) {
    const m = document.getElementById('modal');
    m.className = 'modal';
    m.hidden = false;
    m.innerHTML = html;
    m.onclick = (e) => { if (e.target === m) closeModal(); };
  }
  function closeModal() {
    const m = document.getElementById('modal');
    m.hidden = true; m.innerHTML = '';
  }

  const libraryActions = {
    async play(id) {
      const d = await lumos.call('library.get', { id });
      openModal(`<video controls autoplay src="${esc(lumos.fileUrl(d.summary.outputPath))}"></video>`);
    },
    reveal: (id) => lumos.call('library.reveal', { id }),
    rename(id) {
      const t = cardOf(id)?.querySelector('.title');
      if (!t) return;
      const old = items.get(id)?.title ?? t.textContent;
      const input = document.createElement('input');
      input.type = 'text'; input.value = old; input.className = 'rename-input';
      input.spellcheck = false; input.setAttribute('aria-label', 'Recording name');
      t.replaceWith(input);
      renaming = true;
      input.focus(); input.select();
      let done = false;
      const finish = async (save) => {
        if (done) return; done = true;
        const title = input.value.trim();
        if (save && title && title !== old) {
          try { await lumos.call('library.update', { id, title }); } catch (e) { fail(e); }
        }
        renaming = false;
        render();
      };
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') finish(true);
        if (e.key === 'Escape') { e.stopPropagation(); finish(false); }
      });
      input.addEventListener('blur', () => finish(true));
    },
    async transcript(id) {
      let t;
      try {
        t = await lumos.call('transcript.get', { id });
      } catch (e) {
        if (e.code !== 'NOT_FOUND') throw e;
        toast('Transcribing… this can take a while', false, 120000);
        await lumos.call('transcript.create', { id });
        return;
      }
      openModal(`<pre class="transcript">${esc(t.text.trim())}</pre>`);
    },
    async export(id, preset) {
      toast('Exporting…', false, 60000);
      await lumos.call('export.create', { id, preset });
    },
    async delete(id) {
      await lumos.call('library.delete', { id, confirm: true });
      toast('Moved to the Trash');
    },
    async recover() {
      toast('Recovering…', false, 60000);
      await lumos.call('library.recover', {});
    },
  };

  // ---- right-click menu ------------------------------------------------------
  // One menu for every card, opened by right-click, the ⋯ button or Shift+F10.
  // It holds the recording id, not DOM nodes, so a re-render under it is harmless.

  const ctx = document.getElementById('ctx');
  const sub = document.getElementById('ctx-sub');
  const menu = { id: null, back: null, armT: 0, closed: null };

  const menuItems = (list) => [...list.querySelectorAll('.ctx-item:not([disabled])')];
  const focusItem = (list, i) => menuItems(list)[i]?.focus({ preventScroll: true });

  // Put a menu at (x, y); if it would leave the window, end it at (altX, altY) instead.
  function place(el, x, y, altX = x, altY = y) {
    el.style.left = '0px'; el.style.top = '0px';
    const { width: w, height: h } = el.getBoundingClientRect();
    const m = 8;
    const flipX = x + w > innerWidth - m, flipY = y + h > innerHeight - m;
    const left = flipX ? altX - w : x, top = flipY ? altY - h : y;
    el.style.left = `${Math.max(m, Math.min(left, innerWidth - m - w))}px`;
    el.style.top = `${Math.max(m, Math.min(top, innerHeight - m - h))}px`;
    el.style.transformOrigin = `${flipX ? 'right' : 'left'} ${flipY ? 'bottom' : 'top'}`;
    el.classList.remove('enter'); void el.offsetWidth; el.classList.add('enter');
  }

  function markCard(id, on) {
    const c = cardOf(id);
    if (!c) return;
    c.classList.toggle('menu-open', on);
    c.querySelector('.more')?.setAttribute('aria-expanded', String(on));
  }

  // From the keyboard the first item is lit; from the mouse nothing is until the pointer moves.
  function openMenu(id, x, y, altX, altY, keyboard = false) {
    const r = items.get(id);
    if (!r) return;
    closeMenu(false);
    menu.id = id;
    menu.back = cardOf(id)?.querySelector('.more') || null;
    ctx.setAttribute('aria-label', r.title);
    ctx.innerHTML = `<div class="ctx-head">
        <div class="ctx-title">${esc(r.title)}</div>
        <div class="ctx-when"><span data-ago="${esc(r.createdAt)}">${esc(lumos.fmtAgo(r.createdAt))}</span> · ${esc(lumos.fmtDate(r.createdAt))}</div>
      </div>
      <button class="ctx-item" role="menuitem" data-act="reveal">${ICON.folder}<span>Show in Finder</span></button>
      <button class="ctx-item" role="menuitem" data-act="rename">${ICON.rename}<span>Rename</span></button>
      <div class="ctx-sep" role="separator"></div>
      <button class="ctx-item" role="menuitem" data-act="transcript">${ICON.transcript}<span>${r.hasTranscript ? 'Show Transcript' : 'Transcribe'}</span></button>
      <button class="ctx-item" role="menuitem" data-act="export" aria-haspopup="menu" aria-expanded="false"${presets.length ? '' : ' disabled'}>${ICON.export}<span>Export</span><span class="chev">${ICON.chevron}</span></button>
      <div class="ctx-sep" role="separator"></div>
      <button class="ctx-item danger" role="menuitem" data-act="delete">${ICON.trash}<span>Move to Trash</span></button>`;
    ctx.hidden = false;
    place(ctx, x, y, altX, altY);
    markCard(id, true);
    if (keyboard) focusItem(ctx, 0); else ctx.focus({ preventScroll: true });
  }

  function openFromButton(btn, keyboard) {
    const r = btn.getBoundingClientRect();
    openMenu(btn.closest('.card').dataset.id, r.left, r.bottom + 4, r.right, r.top - 4, keyboard);
  }

  function closeMenu(restoreFocus = true) {
    if (!menu.id) return;
    closeSub();
    clearTimeout(menu.armT);
    ctx.hidden = true; ctx.innerHTML = '';
    markCard(menu.id, false);
    const back = menu.back;
    menu.id = null; menu.back = null;
    if (restoreFocus && back && document.contains(back)) back.focus();
  }

  function openSub(focus) {
    const parent = ctx.querySelector('[data-act="export"]');
    if (!parent || parent.disabled) return;
    if (sub.hidden) {
      sub.innerHTML = presets.map((p) => `<button class="ctx-item" role="menuitem" data-preset="${esc(p.id)}"><span>${esc(p.name)}</span></button>`).join('');
      sub.hidden = false;
      const r = parent.getBoundingClientRect();
      // Line the first preset up with "Export"; open to the left when there is no room on the right.
      place(sub, r.right + 4, r.top - 5, r.left - 4, r.bottom + 5);
      parent.setAttribute('aria-expanded', 'true');
    }
    if (focus) focusItem(sub, 0);
  }
  function closeSub() {
    if (sub.hidden) return;
    sub.hidden = true; sub.innerHTML = '';
    ctx.querySelector('[data-act="export"]')?.setAttribute('aria-expanded', 'false');
  }

  // Move to Trash asks once more in place: the first click arms it, the second one deletes.
  function armed(el) {
    if (el.classList.contains('armed')) return true;
    el.classList.add('armed');
    el.querySelector('span').textContent = 'Click again to confirm';
    clearTimeout(menu.armT);
    menu.armT = setTimeout(() => {
      el.classList.remove('armed');
      el.querySelector('span').textContent = 'Move to Trash';
    }, 3500);
    return false;
  }

  ctx.addEventListener('click', async (e) => {
    const el = e.target.closest('.ctx-item');
    if (!el || el.disabled) return;
    const id = menu.id, act = el.dataset.act;
    if (act === 'export') { openSub(true); return; }
    if (act === 'delete' && !armed(el)) return;
    closeMenu(act !== 'rename');
    try { await libraryActions[act](id); } catch (err) { fail(err); }
  });
  sub.addEventListener('click', async (e) => {
    const el = e.target.closest('[data-preset]');
    if (!el) return;
    const id = menu.id;
    closeMenu(true);
    try { await libraryActions.export(id, el.dataset.preset); } catch (err) { fail(err); }
  });

  // The pointer moves the highlight, so the mouse and the keyboard never show two items lit.
  const hover = (list) => (e) => {
    const el = e.target.closest('.ctx-item');
    if (!el || el.disabled || document.activeElement === el) return;
    el.focus({ preventScroll: true });
    if (list === ctx) { if (el.dataset.act === 'export') openSub(false); else closeSub(); }
  };
  ctx.addEventListener('pointermove', hover(ctx));
  sub.addEventListener('pointermove', hover(sub));

  document.addEventListener('keydown', (e) => {
    if (!menu.id) return;
    const inSub = sub.contains(document.activeElement);
    const list = inSub ? sub : ctx;
    const its = menuItems(list);
    const i = its.indexOf(document.activeElement);
    const exportItem = () => ctx.querySelector('[data-act="export"]');
    switch (e.key) {
      case 'ArrowDown': focusItem(list, (i + 1) % its.length); break;
      case 'ArrowUp': focusItem(list, i <= 0 ? its.length - 1 : i - 1); break;
      case 'Home': focusItem(list, 0); break;
      case 'End': focusItem(list, its.length - 1); break;
      case 'ArrowRight':
        if (inSub || document.activeElement !== exportItem()) return;
        openSub(true); break;
      case 'ArrowLeft':
        if (!inSub) return;
        closeSub(); exportItem()?.focus(); break;
      case 'Escape':
        if (inSub) { closeSub(); exportItem()?.focus(); } else closeMenu(true);
        break;
      case 'Tab': closeMenu(true); break;
      default: return;
    }
    e.preventDefault();
    e.stopImmediatePropagation();
  }, true);

  document.addEventListener('pointerdown', (e) => {
    if (!menu.id || ctx.contains(e.target) || sub.contains(e.target)) return;
    // Pressing the ⋯ that opened this menu closes it; the click that follows must not reopen it.
    const more = e.target.closest('.more');
    menu.closed = more && more === menu.back ? { btn: more, t: Date.now() } : null;
    closeMenu(false);
  }, true);
  view.addEventListener('scroll', () => closeMenu(false), { passive: true });
  window.addEventListener('resize', () => closeMenu(false));
  window.addEventListener('blur', () => closeMenu(false));

  view.addEventListener('contextmenu', (e) => {
    const c = e.target.closest('.card');
    if (!c || tab !== 'library' || e.target.closest('input')) return;
    e.preventDefault();
    openMenu(c.dataset.id, e.clientX, e.clientY);
  });
  view.addEventListener('keydown', (e) => {
    if (e.key !== 'ContextMenu' && !(e.shiftKey && e.key === 'F10')) return;
    const c = e.target.closest('.card');
    if (!c || e.target.closest('input')) return;
    e.preventDefault();
    openFromButton(c.querySelector('.more'), true);
  });

  view.addEventListener('click', async (ev) => {
    const el = ev.target.closest('[data-act]');
    if (!el || tab !== 'library') return;
    if (el.dataset.act === 'menu') {
      const justClosed = menu.closed && menu.closed.btn === el && Date.now() - menu.closed.t < 500;
      menu.closed = null;
      if (!justClosed) openFromButton(el, ev.detail === 0);
      return;
    }
    try { await libraryActions[el.dataset.act](el.closest('.card')?.dataset.id); } catch (e) { fail(e); }
  });

  document.getElementById('import').addEventListener('click', async () => {
    try {
      const paths = await lumos.invoke('pick_files');
      if (!paths.length) return;
      toast(`Importing ${paths.length} file${paths.length > 1 ? 's' : ''}…`, false, 60000);
      await lumos.call('import.create', { paths });
    } catch (e) { fail(e); }
  });
  search.addEventListener('input', () => { clearTimeout(search.t); search.t = setTimeout(render, 200); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(); });

  // Keep "just now" and "5 minutes ago" true while the window stays open.
  const tickAgo = () => document.querySelectorAll('[data-ago]').forEach((el) => { el.textContent = lumos.fmtAgo(el.dataset.ago); });
  setInterval(tickAgo, 30000);
  window.addEventListener('focus', tickAgo);

  // ---- settings ------------------------------------------------------------

  // Each setting is one row: label (and hint) on the left, control on the right.
  // Gray fill = pick or press; white with a border = type into it.
  const fid = (path) => 's-' + path.replace(/\./g, '-');
  const row = (id, label, control, hint = '', cls = '') => `<div class="set-row ${cls}"><div class="set-label"><label for="${id}">${label}</label>${hint ? `<span class="hint">${hint}</span>` : ''}</div><div class="set-control">${control}</div></div>`;
  const text = (path, label, v, hint, { placeholder = '', type = '', extra = '' } = {}) => row(fid(path), label,
    `<input type="text" id="${fid(path)}" data-path="${path}" ${type ? `data-type="${type}"` : ''} placeholder="${esc(placeholder)}" value="${esc(v ?? '')}" spellcheck="false">${extra}`, hint, 'wide');
  const num = (path, label, v, min, max, step = 1, hint = '') => row(fid(path), label,
    `<input type="number" id="${fid(path)}" data-path="${path}" data-type="number" value="${esc(v)}" min="${min}" max="${max}" step="${step}">`, hint);
  const toggle = (path, label, v, hint) => row(fid(path), label,
    `<input type="checkbox" role="switch" class="switch-input" id="${fid(path)}" data-path="${path}" ${v ? 'checked' : ''}>`, hint);
  const select = (path, label, v, options, type = '', hint = '') => row(fid(path), label,
    `<select id="${fid(path)}" data-path="${path}" ${type ? `data-type="${type}"` : ''}>${options.map(([val, name]) => `<option value="${esc(val)}" ${String(val) === String(v ?? '') ? 'selected' : ''}>${esc(name)}</option>`).join('')}</select>`, hint);
  // Stored in kbit/s, shown in Mbit/s. Empty = automatic (null).
  const mbps = (path, label, kbps, min, max, hint) => row(fid(path), label,
    `<div class="unit-field"><input type="number" id="${fid(path)}" data-path="${path}" data-type="mbps" value="${kbps == null ? '' : kbps / 1000}" min="${min}" max="${max}" step="0.5" placeholder="Auto"><span>Mbit/s</span></div>`, hint);
  // Optional whole numbers: empty = null.
  const optNum = (path, label, v, min, max, unit, placeholder, hint) => row(fid(path), label,
    `<div class="unit-field"><input type="number" id="${fid(path)}" data-path="${path}" data-type="optnumber" value="${v ?? ''}" min="${min}" max="${max}" step="1" placeholder="${esc(placeholder)}"><span>${unit}</span></div>`, hint);
  const pane = (name, body) => `<section class="pane" data-name="${esc(name)}"><h2>${esc(name)}</h2>${body}</section>`;
  const group = (...rows) => `<div class="group">${rows.join('')}</div>`;

  // Updates: this version, what GitHub has, and a button to check now. A check that couldn't reach
  // GitHub says so, so it never reads as "up to date".
  function updatesPane(u) {
    let status, action = '';
    if (!u) status = 'Checking for updates…';
    else if (u.error) status = esc(u.error);
    else if (u.available) {
      status = `Lumos ${esc(u.latest)} is available.`;
      action = u.canInstall ? '<button class="btn" data-act="install-update">Update now</button>' : '<button class="btn" data-act="releases">Download</button>';
    } else status = 'You have the latest version.';
    const rows = [`<div class="set-row"><div class="set-label"><span>${u && u.current ? `Lumos ${esc(u.current)}` : 'Lumos'}</span><span class="hint" role="status">${status}</span></div>
      <div class="set-control">${action}<button class="btn" data-act="check-update" ${u ? '' : 'disabled'}>Check for updates</button></div></div>`];
    if (u && u.available && !u.canInstall && u.reason) rows.push(`<div class="set-row"><div class="set-label"><span class="hint">${esc(u.reason)}</span></div></div>`);
    if (u && u.failed) rows.push(`<div class="set-row"><div class="set-label"><span>The last update didn't install</span><span class="hint">${esc(u.failed)}</span></div></div>`);
    return pane('Updates', `${group(...rows)}<p class="hint note-below">Lumos checks GitHub for a new version when it starts and at most every half hour. The check sends nothing about you or your recordings.</p>`);
  }
  // Swap in the Updates pane once a check answers, keeping whether it's the section on screen.
  function fillUpdates(u) {
    const old = view.querySelector('.pane[data-name="Updates"]');
    if (!old) return;
    const hidden = old.hidden;
    old.outerHTML = updatesPane(u);
    view.querySelector('.pane[data-name="Updates"]').hidden = hidden;
  }

  async function renderSettings() {
    const [s, health, cams, mics] = await Promise.all([
      lumos.call('settings.get'),
      lumos.call('system.health'),
      lumos.call('sources.cameras').catch(() => []),
      lumos.call('sources.microphones').catch(() => []),
    ]);
    const dev = (list) => [['', 'System default'], ...list.map((d) => [d.id, d.name])];
    const mcp = JSON.stringify({ mcpServers: { lumos: { command: 'lumos', args: ['mcp'] } } }, null, 2);
    // Accessibility isn't used by any feature yet, so it isn't listed.
    const shownPerms = Object.entries(health.permissions || {}).filter(([k]) => k !== 'accessibility');
    const perms = shownPerms.map(([k, v]) => {
      const fix = v === 'granted' ? '' : `<button class="btn small" data-act="open-pane" data-kind="${esc(k)}">Open settings</button>`;
      return `<div class="set-row"><div class="set-label"><span>${esc(k[0].toUpperCase() + k.slice(1))}</span></div><div class="set-control"><span class="status-pill ${v === 'granted' ? 'ok' : ''}">${esc(v)}</span>${fix}</div></div>`;
    }).join('');
    const paneHint = shownPerms.some(([, v]) => v !== 'granted')
      ? '<p class="hint note-below">Open settings shows Lumos in Finder. Drag it into the list, or press +, and it turns on.</p>' : '';
    const problems = health.problems.length
      ? health.problems.map((p) => `<div class="set-row"><div class="set-label"><span>${esc(p.message)}</span><span class="hint">${esc(p.code)} · Fix: ${esc(p.fix)}</span></div></div>`).join('')
      : '<div class="set-row"><div class="set-label"><span>No problems found</span></div></div>';
    const free = health.saveFolder.freeMB != null ? `${Math.round(health.saveFolder.freeMB / 1024)} GB free` : 'Free space unknown';

    view.innerHTML = `<div class="settings"><nav class="side" aria-label="Settings sections"></nav><div class="panes">
      ${pane('Saving', group(
        text('storage.saveFolder', 'Save recordings to', s.storage.saveFolder, `${free}${health.saveFolder.writable ? '' : ' · this folder is not writable'}`,
          { extra: '<button class="btn" data-act="choose-folder">Choose…</button>' }),
        text('storage.fileNameTemplate', 'File name', s.storage.fileNameTemplate, 'Use {title} and {date:%Y-%m-%d %H.%M}.'),
        select('storage.keepSourceTracks', 'Keep source tracks', s.storage.keepSourceTracks, [['never', 'Never (MP4 only, half the space)'], ['always', 'Always (lets you re-edit later)']]),
        select('output.afterStop', 'When a recording finishes', s.output.afterStop, [['notify', 'Show “Saved” in the toolbar'], ['reveal', 'Show it in Finder'], ['openLibrary', 'Open the Library'], ['nothing', 'Do nothing']]),
      ))}
      ${pane('Recording', `${group(
        select('capture.maxResolution', 'Quality', s.capture.maxResolution, [['native', 'Native'], ['4k', '4K (2160p)'], ['1440p', '1440p'], ['1080p', '1080p'], ['720p', '720p']], '', 'Lower sizes make smaller files. Never upscales.'),
        select('capture.fps', 'Frame rate', s.capture.fps, [[24, '24 fps'], [30, '30 fps'], [60, '60 fps']], 'number'),
        num('recording.countdownSeconds', 'Countdown', s.recording.countdownSeconds, 0, 10, 1, 'Seconds before recording starts.'),
        optNum('recording.maxDurationMinutes', 'Time limit', s.recording.maxDurationMinutes, 1, 1440, 'min', 'None', 'Stops and saves the recording after this long. Leave empty for no limit.'),
      )}
        <h3>Cursor</h3>${group(
        toggle('capture.showCursor', 'Show the cursor', s.capture.showCursor),
        toggle('capture.highlightClicks', 'Highlight clicks', s.capture.highlightClicks, 'Shows a ring where you click so viewers can follow along. Needs macOS 15 or later.'),
      )}
        <h3>Clean up the screen</h3>${group(
        toggle('capture.hideDesktopIcons', 'Hide desktop icons', s.capture.hideDesktopIcons, 'Your wallpaper shows instead.'),
        toggle('capture.hideMenuBar', 'Hide the menu bar', s.capture.hideMenuBar, 'Leaves out the bar at the top of the screen. Needs macOS 14.2 or later.'),
        toggle('capture.hideDock', 'Hide the Dock', s.capture.hideDock),
        toggle('capture.hideNotifications', 'Hide notifications', s.capture.hideNotifications, 'Banners and alerts that pop up while you record stay out of the video.'),
      )}<p class="hint note-below">These only change the video, not your screen. Window recordings never include them.</p>`)}
      ${pane('Camera', group(
        toggle('camera.enabled', 'Record with the camera', s.camera.enabled),
        select('camera.deviceId', 'Camera', s.camera.deviceId, dev(cams), 'nullable'),
        select('camera.shape', 'Bubble shape', s.camera.shape, [['circle', 'Circle'], ['squircle', 'Squircle'], ['square', 'Square'], ['rect', 'Rectangle']]),
        select('camera.size', 'Bubble size', s.camera.size, [['xs', 'Tiny'], ['s', 'Small'], ['m', 'Medium'], ['l', 'Large'], ['xl', 'Huge']]),
        toggle('camera.mirror', 'Mirror the preview', s.camera.mirror),
      ))}
      ${pane('Audio', group(
        toggle('audio.micEnabled', 'Record the microphone', s.audio.micEnabled),
        select('audio.micDeviceId', 'Microphone', s.audio.micDeviceId, dev(mics), 'nullable'),
        toggle('audio.systemAudio', 'Record system audio', s.audio.systemAudio, 'Sound from apps on this Mac, such as a video or a call.'),
        num('audio.micGainDb', 'Microphone volume', s.audio.micGainDb, -30, 6, 0.5, 'In dB. 0 keeps the level as recorded; −6 is half as loud.'),
        num('audio.systemGainDb', 'System audio volume', s.audio.systemGainDb, -30, 6, 0.5, 'In dB. You can also change both volumes from the menu bar.'),
        num('audio.syncOffsetMs', 'Audio sync adjustment', s.audio.syncOffsetMs, -500, 500, 10, 'In ms. If sound arrives before the picture, raise this (try 100); if after, lower it. Applies to new recordings.'),
      ))}
      ${pane('Transcripts', group(
        text('advanced.whisperModelPath', 'Whisper model file', s.advanced.whisperModelPath, 'A whisper.cpp <code>ggml-*.bin</code> model. Needed for the Transcribe button. Transcription runs on this Mac.',
          { placeholder: '/path/to/ggml-medium.bin', type: 'nullable' }),
      ))}
      ${pane('AI agents and automation', group(
        toggle('automation.agentMayStartRecording', 'Let AI agents start recordings', s.automation.agentMayStartRecording, 'A visible indicator always shows while recording, and agents get a countdown of at least 3 seconds.'),
        toggle('automation.agentMayDelete', 'Let AI agents delete recordings', s.automation.agentMayDelete, 'Deleted recordings go to the Trash.'),
        toggle('automation.cliIsTrusted', 'Treat the command line as you', s.automation.cliIsTrusted, 'Off: a program running <code>lumos</code> gets the same limits as an AI agent.'),
        `<div class="set-block"><div class="set-label"><span>Connect an MCP client</span><span class="hint">Add this to Claude, Cursor or any MCP client.</span></div>
          <pre class="code" id="mcp">${esc(mcp)}</pre><div><button class="btn" data-act="copy-mcp">Copy</button></div></div>`,
      ))}
      ${updatesPane(null)}
      ${pane('Status', `${group(perms)}${paneHint}
        <h3>Problems</h3>${group(problems)}
        <p class="hint note-below">Capture engine: ${esc(health.backend)} · ${esc(health.ffmpeg || 'ffmpeg not found')}</p>`)}
      ${pane('Advanced', `<p class="hint pane-intro">How video is compressed and when recording stops on its own. Most people never need to change these. Changes apply to new recordings.</p>${group(
        select('advanced.encoder', 'Encoder', s.advanced.encoder, [['hardware', 'Hardware'], ['software', 'Software']], '',
          'The part of the Mac that compresses the video. Hardware uses the built-in video engine: fast, cool and easy on the battery. Software uses the CPU instead; only try it if recordings come out glitchy.'),
        mbps('advanced.screenBitrateKbps', 'Screen bitrate', s.advanced.screenBitrateKbps, 1, 100,
          'How much data each second of screen video gets. Higher keeps fast motion and small text sharper but makes bigger files. It is a ceiling: a still screen uses less. Empty is automatic, picked from Quality and frame rate (about 4.5 Mbit/s at 1440p, 30 fps).'),
        mbps('advanced.cameraBitrateKbps', 'Camera bitrate', s.advanced.cameraBitrateKbps, 0.5, 50,
          'The same for the camera track. Empty is automatic (1.5 Mbit/s), which suits a 720p face video.'),
        row(fid('recording.minFreeDiskMB'), 'Low-disk safety stop',
          `<div class="unit-field"><input type="number" id="${fid('recording.minFreeDiskMB')}" data-path="recording.minFreeDiskMB" data-type="gb" value="${Math.round(s.recording.minFreeDiskMB / 1024 * 10) / 10}" min="0" max="976" step="0.5"><span>GB</span></div>`,
          'Lumos won\'t start, and stops and saves, when the save folder\'s disk has less free space than this. It keeps a long recording from filling your disk.'),
      )}`)}
    </div></div>`;
    buildSideNav();
    lumos.invoke('check_update', { force: false })
      .then(fillUpdates, () => fillUpdates({ error: 'Couldn\'t check for updates. Try again.' }));
  }

  // One section at a time; the sidebar lists them by title.
  function buildSideNav() {
    const panes = [...view.querySelectorAll('.pane')];
    const names = panes.map((p) => p.dataset.name);
    if (!names.includes(section)) section = names[0];
    view.querySelector('.side').innerHTML = names
      .map((n) => `<button class="side-item" data-section="${esc(n)}" ${n === section ? 'aria-current="page"' : ''}>${esc(n)}</button>`).join('');
    panes.forEach((p, i) => { p.hidden = names[i] !== section; });
  }

  view.addEventListener('change', async (ev) => {
    const el = ev.target.closest('[data-path]');
    if (!el || tab !== 'settings') return;
    let v = el.type === 'checkbox' ? el.checked : el.value;
    if (el.dataset.type === 'number' || el.type === 'number') v = Number(v);
    if (el.dataset.type === 'nullable' && v === '') v = null;
    if (el.dataset.type === 'optnumber') v = el.value.trim() === '' ? null : Math.round(Number(el.value));
    if (el.dataset.type === 'gb') v = Math.round(Number(el.value) * 1024);
    if (el.dataset.type === 'mbps') v = el.value.trim() === '' ? null : Math.round(Number(el.value) * 1000);
    try {
      await lumos.call('settings.set', { patch: { [el.dataset.path]: v } });
      toast('Saved');
    } catch (e) { fail(e); renderSettings(); }
  });
  view.addEventListener('click', async (ev) => {
    const item = ev.target.closest('.side-item');
    if (item && tab === 'settings') {
      section = item.dataset.section;
      buildSideNav();
      view.scrollTop = 0;
      return;
    }
    const el = ev.target.closest('[data-act]');
    if (!el || tab !== 'settings') return;
    try {
      if (el.dataset.act === 'choose-folder') {
        const dir = await lumos.invoke('pick_folder');
        if (!dir) return;
        await lumos.call('settings.set', { patch: { 'storage.saveFolder': dir } });
        toast('Saved'); renderSettings();
      } else if (el.dataset.act === 'open-pane') {
        await lumos.invoke('open_privacy_pane', { kind: el.dataset.kind });
      } else if (el.dataset.act === 'copy-mcp') {
        await navigator.clipboard.writeText(document.getElementById('mcp').textContent);
        toast('Copied');
      } else if (el.dataset.act === 'check-update') {
        el.disabled = true;
        el.textContent = 'Checking…';
        fillUpdates(await lumos.invoke('check_update', { force: true }).catch(() => ({ error: 'Couldn\'t check for updates. Try again.' })));
      } else if (el.dataset.act === 'install-update') {
        el.disabled = true;
        el.textContent = 'Updating…';
        // Lumos quits once the download checks out; the installer reopens the new version.
        try { await lumos.invoke('install_update'); } catch (e) { el.disabled = false; el.textContent = 'Update now'; throw e; }
      } else if (el.dataset.act === 'releases') {
        await lumos.invoke('open_link', { kind: 'releases' });
      }
    } catch (e) { fail(e); }
  });

  // ---- wiring --------------------------------------------------------------

  // A render asked for mid-render, or while a title is being renamed, runs once afterwards.
  let rendering = false, renderAgain = false;
  async function render() {
    if (rendering || (renaming && tab === 'library')) { renderAgain = true; return; }
    rendering = true;
    try { await (tab === 'library' ? renderLibrary() : renderSettings()); }
    catch (e) { view.innerHTML = `<div class="notice err">${esc(lumos.errText(e))}</div>`; }
    finally {
      rendering = false;
      if (renderAgain && !renaming) { renderAgain = false; render(); }
    }
  }

  document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.tab)));
  lumos.on('show-tab', (name) => setTab(name === 'settings' ? 'settings' : 'library'));
  lumos.onEvent((ev) => {
    if (ev.type === 'job.finished' && ev.data.status === 'failed') {
      toast(`${ev.data.kind} failed: ${(ev.data.error && ev.data.error.message) || ''}`, true, 8000);
    }
    if (tab !== 'library') return;
    if (['recording.ready', 'library.deleted', 'library.imported', 'library.changed'].includes(ev.type)) render();
    if (ev.type === 'transcribe.finished') { toast('Transcript ready'); render(); }
    if (ev.type === 'export.finished') { toast(`Exported ${lumos.basename(ev.data.path)}`); render(); }
    if (ev.type === 'job.finished' && ev.data.kind === 'recover') { toast('Recovery finished'); render(); }
  });

  setTab('library');
})();
