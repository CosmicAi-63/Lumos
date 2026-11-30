// Shared by every window. The UI never touches devices or files: each action is one engine tool.
(() => {
  const T = window.__TAURI__;
  const invoke = (cmd, args) => T.core.invoke(cmd, args || {});

  window.lumos = {
    // Call an engine tool by name, e.g. lumos.call('recording.start', { ... }). Rejects with { code, message }.
    call: (method, params) => invoke('call', { method, params: params || {} }),
    invoke,
    // Engine events: { type, ts, data }.
    onEvent: (fn) => T.event.listen('engine-event', (e) => fn(e.payload)),
    emit: (name, payload) => T.event.emit(name, payload),
    on: (name, fn) => T.event.listen(name, (e) => fn(e.payload)),
    fileUrl: (path) => T.core.convertFileSrc(path),
    fmtClock(us) {
      const s = Math.max(0, Math.floor((us || 0) / 1e6));
      const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
      const mm = String(m).padStart(2, '0'), rr = String(r).padStart(2, '0');
      return h ? `${h}:${mm}:${rr}` : `${mm}:${rr}`;
    },
    fmtBytes(n) {
      if (n < 1e6) return `${Math.max(1, Math.round(n / 1e3))} KB`;
      if (n < 1e9) return `${(n / 1e6).toFixed(1)} MB`;
      return `${(n / 1e9).toFixed(2)} GB`;
    },
    // "just now", "a minute ago", "5 minutes ago", "an hour ago", "1 day ago", "3 days ago",
    // "a week ago", "a month ago", "a year ago". Future times (clock skew) read "just now".
    fmtAgo(iso, now = Date.now()) {
      const s = Math.floor((now - new Date(iso).getTime()) / 1000);
      if (!(s >= 60)) return 'just now';
      const units = [['year', 31536000], ['month', 2592000], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60]];
      for (const [unit, size] of units) {
        const n = Math.floor(s / size);
        if (n > 1) return `${n} ${unit}s ago`;
        if (n === 1) return unit === 'day' ? '1 day ago' : `${unit === 'hour' ? 'an' : 'a'} ${unit} ago`;
      }
      return 'just now';
    },
    // "Nov 25, 2026 at 3:04 PM": the exact time, for tooltips and the menu header.
    fmtDate: (iso) => new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }),
    esc: (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    errText: (e) => (e && e.message) || String(e),
    basename: (p) => String(p || '').split('/').pop(),
  };
})();
