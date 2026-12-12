/* ── Shared antara index.html (app.js) dan admin.html (admin.js) ─────── */
const tg = window.Telegram?.WebApp;
tg?.ready();

let INIT_DATA = tg?.initData || "";
let _devInitPromise = null;
const _isLocalBrowser = !INIT_DATA && (location.hostname === "127.0.0.1" || location.hostname === "localhost");

if (_isLocalBrowser && tg) {
  tg.showAlert = msg => window.alert(msg);
}

async function ensureDevInitData() {
  if (INIT_DATA || !_isLocalBrowser) return;
  if (!_devInitPromise) {
    const role = location.pathname.startsWith("/admin") ? "owner" : "customer";
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 2000);
    _devInitPromise = fetch(`/dev/initdata?role=${role}`, { signal: ctrl.signal })
      .then(r => (r.ok ? r.json() : null))
      .then(d => {
        if (d?.initData) INIT_DATA = d.initData;
      })
      .catch(() => {
        _devInitPromise = null;
      })
      .finally(() => clearTimeout(timer));
  }
  await _devInitPromise;
}

async function api(path, opts = {}) {
  await ensureDevInitData();
  const headers = { "Content-Type": "application/json", "X-Init-Data": INIT_DATA, ...(opts.headers || {}) };
  const res = await fetch(path, { ...opts, headers });
  return res.json();
}

const riel = n => `${Number(n).toLocaleString("km-KH")}៛`;
const escapeHtml = s => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/* Badge Express diturunkan dari delivery_type + timestamp, BUKAN kolom status baru
   (kitchen state machine di server tidak disentuh). Dipakai app.js (customer) & admin.js (kanban). */
function expressBadgeInfo(o) {
  if (o.delivery_type !== "express") return null;
  return o.location_received_at
    ? { cls: "waiting-courier",  text: "🚀 Express · Menunggu Booking Kurir" }
    : { cls: "waiting-location", text: "🚀 Express · Menunggu Lokasi" };
}
