/* ── Telegram WebApp init ─────────────────────────────────────── */
/* tg, INIT_DATA, api(), riel(), escapeHtml() ada di common.js (di-load sebelum file ini) */
tg?.expand();
// Telegram Desktop buka Mini App di window popup kecil secara default —
// requestFullscreen() (Bot API 8.0+) bikin dia langsung full-window. Client
// lama (belum support) otomatis tetap fallback ke expand() biasa di atas.
if (tg?.isVersionAtLeast?.("8.0")) {
  try { tg.requestFullscreen(); } catch { /* fallback diam-diam ke expand() */ }
}
tg?.setHeaderColor?.("#14161D");
tg?.setBackgroundColor?.("#14161D");

// Fullscreen mode numpuk overlay tombol close/judul bawaan Telegram di atas.
// tg.safeAreaInset = notch/status bar device. tg.contentSafeAreaInset = area
// yang ketutup UI Telegram sendiri (close btn dkk) pas fullscreen. Keduanya
// perlu digabung & di-push ke CSS var --tg-safe-area-inset-top biar topbar
// custom kita gak numpuk sama overlay itu. Nilainya baru pasti begitu event
// safeAreaChanged/contentSafeAreaChanged nembak (belum tentu ready pas load).
function syncSafeAreaInsetTop() {
  const root = document.documentElement.style;
  root.setProperty("--tg-safe-area-inset-top", (tg?.safeAreaInset?.top || 0) + "px");
  root.setProperty("--tg-content-safe-area-inset-top", (tg?.contentSafeAreaInset?.top || 0) + "px");
}
syncSafeAreaInsetTop();
tg?.onEvent?.("safeAreaChanged", syncSafeAreaInsetTop);
tg?.onEvent?.("contentSafeAreaChanged", syncSafeAreaInsetTop);

/* ── State ────────────────────────────────────────────────────── */
const cart = {};       // { item_id: { item, qty, note } }
let menu = {};         // { category: [item, ...] }
let addressTiers = { tiers: {}, default: 0 };  // minimal order per alamat, dari /api/address-tiers
let minOrder = 0;      // ambang minimal order (riel) buat alamat yang lagi dipilih
let selectedDeliveryType = "internal";  // 'internal' | 'express'

/* Mode Edit Order: dipakai bareng screen-cart yang sama (bukan screen baru),
   biar reuse renderCart/menu-picker/customize yang sudah ada. Saat non-null,
   `cart` isinya item-item order yang lagi diedit (bukan keranjang belanja baru). */
let editingOrderId = null;
let editingOrderAddress = null;  // address order yang lagi diedit — dipakai buat re-cek minimum order sendiri (bukan minOrder sesi checkout global)
let _cartBackup = null;  // snapshot cart asli sebelum masuk mode edit, dikembalikan pas keluar

/* ── Helpers ──────────────────────────────────────────────────── */
const escapeAttr = s => String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;");

function modifierText(item) {
  if (!item.modifiers_json) return "";
  try {
    return JSON.parse(item.modifiers_json).map(m => m.option_name).join(", ");
  } catch {
    return "";
  }
}

function show(id) {
  document.querySelectorAll(".screen").forEach(s => s.classList.remove("active"));
  document.getElementById(id).classList.add("active");
}

/* ── Menu screen ──────────────────────────────────────────────── */
let searchQuery = "";

function categorySlug(name) {
  return name
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9\-]/g, "");
}

// Warna tint solid per kategori, deterministik dari nama (biar konsisten tiap render).
function categoryColor(name) {
  let hash = 0;
  for (let i = 0; i < name.length; i++) {
    hash = name.charCodeAt(i) + ((hash << 5) - hash);
  }
  const hue = Math.abs(hash) % 360;
  return `hsl(${hue}, 42%, 24%)`;
}

const usd = n => `≈ $${(n / 4000).toFixed(2)}`;

function menuCardHtml(item) {
  const qty = cart[item.id]?.qty || 0;
  const emoji = item.emoji || "🍽️";
  const visual = item.image_url
    ? `<img src="${item.image_url}" alt="${item.name}" loading="lazy"
           onload="this.nextElementSibling.style.display='none'"
           onerror="this.style.display='none'" />
       <div class="menu-visual-fallback">${emoji}</div>`
    : emoji;
  const footControl = item.has_modifiers
    ? `<button class="btn-choose" data-id="${item.id}">Pilih</button>`
    : `<div class="qty-control ${qty ? "" : "empty"}" id="ctrl-${item.id}">
        <button class="qty-btn minus" data-id="${item.id}">−</button>
        <span class="qty-num" id="qty-${item.id}">${qty}</span>
        <button class="qty-btn plus" data-id="${item.id}">+</button>
      </div>`;
  return `
    <div class="menu-card">
      <div class="menu-visual">${visual}</div>
      <div class="menu-info">
        <div class="menu-cat">${item.category || ""}</div>
        <div class="menu-name">${item.name}</div>
        ${item.description ? `<div class="menu-desc">${item.description}</div>` : ""}
      </div>
      <div class="menu-foot">
        <div class="menu-price">${riel(item.price)}<small>${usd(item.price)}</small></div>
        ${footControl}
      </div>
    </div>`;
}

// Search box + tab kategori dibangun sekali aja (menu gak berubah tiap render),
// biar input search nggak kehilangan fokus tiap kali user ngetik satu huruf.
function renderControls() {
  const tabs = document.getElementById("category-tabs");
  if (document.getElementById("menu-search")) return;

  const catTabsHtml = Object.keys(menu).map((cat, i) =>
    `<button class="cat-tab ${i === 0 ? "active" : ""}" data-cat="${cat}">${cat}</button>`
  ).join("");

  tabs.innerHTML = `
    <div class="menu-controls">
      <div class="search-box">
        <span class="search-icon">🔍</span>
        <input id="menu-search" class="menu-search" type="search" placeholder="Cari menu..." value="${searchQuery}" autocomplete="off" />
      </div>
    </div>
    <div class="cat-tabs-row" id="cat-tabs-row">${catTabsHtml}</div>
  `;

  document.getElementById("menu-search").addEventListener("input", e => {
    searchQuery = e.target.value;
    renderList();
  });

  document.getElementById("cat-tabs-row").addEventListener("click", e => {
    const tab = e.target.closest(".cat-tab");
    if (!tab) return;
    if (searchQuery) {
      searchQuery = "";
      document.getElementById("menu-search").value = "";
      renderList();
    }
    scrollToCategory(tab.dataset.cat);
  });

  document.getElementById("menu-list").addEventListener("scroll", updateActiveTabFromScroll, { passive: true });
}

function scrollToCategory(cat) {
  document.getElementById(`section-${categorySlug(cat)}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
}

// Scroll-spy manual: highlight tab kategori sesuai section yang lagi keliatan di atas.
function updateActiveTabFromScroll() {
  if (searchQuery.trim()) return;
  const list = document.getElementById("menu-list");
  const sections = list.querySelectorAll(".menu-section");
  let current = sections[0];
  for (const sec of sections) {
    if (sec.offsetTop - list.scrollTop <= 80) current = sec;
  }
  if (!current) return;
  const cat = current.dataset.cat;
  document.querySelectorAll(".cat-tab").forEach(t => t.classList.toggle("active", t.dataset.cat === cat));
}

function renderList() {
  const list = document.getElementById("menu-list");
  const q = searchQuery.trim().toLowerCase();

  if (q) {
    const results = Object.values(menu).flat().filter(item =>
      item.name.toLowerCase().includes(q)
    );
    list.innerHTML = results.length
      ? `<div class="section-grid">${results.map(menuCardHtml).join("")}</div>`
      : `<p class='empty-hint'>Tidak ada hasil untuk "${searchQuery}"</p>`;
    return;
  }

  list.innerHTML = Object.keys(menu).map(cat => `
    <div class="menu-section" id="section-${categorySlug(cat)}" data-cat="${cat}">
      <h3 class="section-title">${cat}</h3>
      <div class="section-grid">
        ${menu[cat].map(menuCardHtml).join("")}
      </div>
    </div>`
  ).join("");
}

function renderMenu() {
  const tabs = document.getElementById("category-tabs");
  const list = document.getElementById("menu-list");
  if (!Object.keys(menu).length) {
    tabs.innerHTML = "";
    list.innerHTML = "<p class='empty-hint'>Menu kosong</p>";
    return;
  }
  renderControls();
  renderList();
}

const menuList = document.getElementById("menu-list");

menuList.addEventListener("click", e => {
  const choose = e.target.closest(".btn-choose");
  if (choose) {
    openCustomize(parseInt(choose.dataset.id));
    return;
  }
  const plus = e.target.closest(".qty-btn.plus");
  const minus = e.target.closest(".qty-btn.minus");
  if (!plus && !minus) return;
  const id = parseInt((plus || minus).dataset.id);
  const item = Object.values(menu).flat().find(i => i.id === id);
  if (!item) return;
  if (plus) {
    cart[id] = cart[id] || { item, qty: 0 };
    cart[id].qty++;
  } else {
    if (!cart[id]?.qty) return;
    cart[id].qty--;
    if (cart[id].qty === 0) delete cart[id];
  }
  document.getElementById(`qty-${id}`).textContent = cart[id]?.qty || 0;
  document.getElementById(`ctrl-${id}`)?.classList.toggle("empty", !cart[id]?.qty);
  updateCartFab();
});

/* ── Product customize screen ────────────────────────────────────
   Produk dengan modifier group (has_modifiers) buka layar ini, bukan
   qty-stepper langsung -- customer wajib pilih 1 opsi per grup wajib
   sebelum bisa nambah ke keranjang. */
let customizeProduct = null;
let customizeGroups = [];
let customizeSelections = {};  // { group_id: option_id }
let customizeQty = 1;

async function openCustomize(productId) {
  const result = await api(`/api/menu/${productId}`);
  if (!result.ok) {
    tg?.showAlert?.(result.error || "Gagal memuat produk.");
    return;
  }
  customizeProduct = result.product;
  customizeGroups = result.modifier_groups;
  customizeSelections = {};
  customizeQty = 1;
  document.getElementById("customize-title").textContent = customizeProduct.name;
  renderCustomizeBody();
  show("screen-customize");
}

function customizeUnitPrice() {
  let price = customizeProduct.price;
  for (const g of customizeGroups) {
    const opt = g.options.find(o => o.id === customizeSelections[g.id]);
    if (opt) price += opt.price_delta;
  }
  return price;
}

function customizeAllRequiredFilled() {
  return customizeGroups.every(g => !g.is_required || customizeSelections[g.id] != null);
}

function modifierOptionCardHtml(group, opt) {
  const selected = customizeSelections[group.id] === opt.id;
  const visual = opt.image_url
    ? `<img src="${opt.image_url}" alt="${opt.name}" loading="lazy"
           onload="this.nextElementSibling.style.display='none'"
           onerror="this.style.display='none'" />
       <div class="modifier-visual-fallback">🍽️</div>`
    : `<div class="modifier-visual-fallback">🍽️</div>`;
  return `
    <div class="modifier-card ${selected ? "selected" : ""}" data-group-id="${group.id}" data-option-id="${opt.id}">
      <div class="modifier-visual">${visual}</div>
      <div class="modifier-name">${escapeHtml(opt.name)}</div>
      <div class="modifier-delta">${opt.price_delta > 0 ? "+" + riel(opt.price_delta) : "Gratis"}</div>
    </div>`;
}

function modifierGroupHtml(group) {
  return `
    <div class="modifier-group">
      <div class="modifier-group-title">
        ${escapeHtml(group.name)}
        ${group.is_required ? `<span class="required-badge">Wajib pilih 1</span>` : ""}
      </div>
      <div class="modifier-grid" data-group-id="${group.id}">
        ${group.options.map(o => modifierOptionCardHtml(group, o)).join("")}
      </div>
    </div>`;
}

function renderCustomizeBody() {
  const body = document.getElementById("customize-body");
  body.innerHTML = `
    <div class="customize-product-header">
      <div class="customize-product-name">${escapeHtml(customizeProduct.name)}</div>
      ${customizeProduct.description ? `<div class="customize-product-desc">${escapeHtml(customizeProduct.description)}</div>` : ""}
      <div class="customize-product-price">${riel(customizeProduct.price)}</div>
    </div>
    ${customizeGroups.map(modifierGroupHtml).join("")}
    <div class="customize-qty-row">
      <span>Jumlah</span>
      <div class="qty-control">
        <button class="qty-btn minus" id="customize-qty-minus">−</button>
        <span class="qty-num" id="customize-qty-num">${customizeQty}</span>
        <button class="qty-btn plus" id="customize-qty-plus">+</button>
      </div>
    </div>`;
  updateCustomizeSubmit();
}

function updateCustomizeSubmit() {
  const btn = document.getElementById("btn-customize-submit");
  const ready = customizeAllRequiredFilled();
  btn.disabled = !ready;
  btn.textContent = ready
    ? `Tambah • ${riel(customizeUnitPrice() * customizeQty)}`
    : "Pilih dulu semua opsi";
}

document.getElementById("customize-body").addEventListener("click", e => {
  const card = e.target.closest(".modifier-card");
  if (card) {
    const groupId = parseInt(card.dataset.groupId);
    const optionId = parseInt(card.dataset.optionId);
    customizeSelections[groupId] = optionId;
    const group = customizeGroups.find(g => g.id === groupId);
    const grid = document.querySelector(`.modifier-grid[data-group-id="${groupId}"]`);
    if (group && grid) {
      grid.innerHTML = group.options.map(o => modifierOptionCardHtml(group, o)).join("");
    }
    updateCustomizeSubmit();
    return;
  }
  if (e.target.id === "customize-qty-plus") {
    customizeQty++;
    document.getElementById("customize-qty-num").textContent = customizeQty;
    updateCustomizeSubmit();
    return;
  }
  if (e.target.id === "customize-qty-minus") {
    if (customizeQty > 1) customizeQty--;
    document.getElementById("customize-qty-num").textContent = customizeQty;
    updateCustomizeSubmit();
  }
});

document.getElementById("btn-customize-submit").addEventListener("click", () => {
  if (!customizeAllRequiredFilled()) return;
  const modifiers = customizeGroups.map(g => {
    const opt = g.options.find(o => o.id === customizeSelections[g.id]);
    return {
      group_id: g.id, option_id: opt.id,
      group_name: g.name, option_name: opt.name, price_delta: opt.price_delta,
    };
  });
  const key = `${customizeProduct.id}:${modifiers.map(m => m.option_id).sort((a, b) => a - b).join(",")}`;
  if (cart[key]) {
    cart[key].qty += customizeQty;
  } else {
    cart[key] = { item: customizeProduct, qty: customizeQty, modifiers };
  }
  tg?.HapticFeedback?.notificationOccurred("success");
  updateCartFab();
  show("screen-menu");
});

function cartSubtotal() {
  return Object.values(cart).reduce((s, { item, qty, modifiers }) => {
    const delta = (modifiers || []).reduce((d, m) => d + m.price_delta, 0);
    return s + (item.price + delta) * qty;
  }, 0);
}

function updateCartFab() {
  const fab = document.getElementById("btn-cart");
  const count = Object.values(cart).reduce((s, v) => s + v.qty, 0);
  if (!count) { fab.classList.add("hidden"); return; }
  fab.classList.remove("hidden");
  document.getElementById("cart-count").textContent = count;
  document.getElementById("cart-total-fab").textContent = riel(cartSubtotal());
}

/* ── Cart screen ──────────────────────────────────────────────── */
document.getElementById("cart-items").addEventListener("click", e => {
  const plus = e.target.closest(".qty-btn.plus");
  const minus = e.target.closest(".qty-btn.minus");
  if (!plus && !minus) return;
  const key = (plus || minus).dataset.key;
  if (plus) { cart[key].qty++; }
  else {
    cart[key].qty--;
    if (cart[key].qty === 0) delete cart[key];
  }
  renderCart();
  updateCartFab();
});

document.getElementById("cart-items").addEventListener("input", e => {
  const input = e.target.closest(".cart-item-note-input");
  if (!input) return;
  const key = input.dataset.key;
  if (!cart[key]) return;
  cart[key].note = input.value;
});

function cartItemHtml(key, entry) {
  const { item, qty, note, modifiers, carryOverId, modifiersLabel } = entry;
  const delta = (modifiers || []).reduce((d, m) => d + m.price_delta, 0);
  const unitPrice = item.price + delta;
  const modsText = carryOverId ? (modifiersLabel || "") : (modifiers || []).map(m => m.option_name).join(", ");
  const emoji = item.emoji || "☕";
  const visual = item.image_url
    ? `<img src="${item.image_url}" alt="${item.name}" loading="lazy"
           onload="this.nextElementSibling.style.display='none'"
           onerror="this.style.display='none'" />
       <span class="cart-emoji-fallback">${emoji}</span>`
    : emoji;
  // Item carry-over (punya modifier/varian dari order lama): group_id/option_id
  // aslinya TIDAK disimpan lagi setelah checkout (order_items cuma nyimpen nama
  // buat ditampilkan), jadi gak bisa direkonstruksi buat kirim ulang ke backend.
  // Qty tetap boleh diubah/dihapus, tapi note & varian dikunci di sini — kalau
  // mau ganti variannya, hapus baris ini lalu tambah ulang lewat menu.
  const lockedHint = carryOverId
    ? `<div class="cart-item-locked-hint">🧩 Varian terkunci di sini — cuma jumlah yang bisa diubah. Mau ganti varian? Hapus lalu tambah ulang dari menu.</div>`
    : "";
  const noteInput = carryOverId ? "" : `
        <input type="text" class="cart-item-note-input" data-key="${key}"
               placeholder="+ catatan untuk item ini (opsional)"
               value="${escapeAttr(note || "")}" maxlength="200" />`;
  return `
      <div class="cart-item">
        <div class="cart-item-row">
          <span class="cart-emoji">${visual}</span>
          <div class="cart-item-info">
            <div class="cart-item-name">${escapeHtml(item.name)}</div>
            ${modsText ? `<div class="cart-item-mods">${escapeHtml(modsText)}</div>` : ""}
            <div class="cart-item-price">${riel(unitPrice)} × ${qty} = <strong>${riel(unitPrice * qty)}</strong></div>
          </div>
          <div class="qty-control">
            <button class="qty-btn minus" data-key="${key}">−</button>
            <span class="qty-num">${qty}</span>
            <button class="qty-btn plus" data-key="${key}">+</button>
          </div>
        </div>
        ${lockedHint}
        ${noteInput}
      </div>`;
}

function renderCart() {
  const container = document.getElementById("cart-items");
  const entries = Object.entries(cart);

  if (!entries.length) {
    container.innerHTML = `<div class="empty-cart">🛒 Keranjang kosong</div>`;
  } else {
    container.innerHTML = entries.map(([key, entry]) => cartItemHtml(key, entry)).join("");
  }

  updatePriceSummary();

  if (editingOrderId) {
    // Order yang lagi diedit punya address sendiri (bisa beda dari selectedAddr
    // sesi checkout global) — pakai minimum tier address ITU, bukan minOrder
    // global. Kalau order gak punya address (checkout tanpa alamat dulu),
    // skip validasi ini sama seperti checkout (address kosong = gak dicek).
    const editMinOrder = editingOrderAddress
      ? (addressTiers.tiers[editingOrderAddress] ?? addressTiers.default)
      : 0;
    const editBelowMin = editMinOrder > 0 && cartSubtotal() < editMinOrder && entries.length > 0;
    document.getElementById("btn-edit-save").disabled = !entries.length || editBelowMin;
    return;
  }
  const empty = !entries.length;
  const belowMin = minOrder > 0 && cartSubtotal() < minOrder;
  const expressBlocksCash = selectedDeliveryType === "express";
  document.getElementById("btn-pay-cash").disabled = empty || belowMin || expressBlocksCash;
  document.getElementById("btn-pay-aba").disabled = empty || belowMin;
  document.getElementById("delivery-express-cash-warning").classList.toggle("hidden", !expressBlocksCash);
}

function updatePriceSummary() {
  const sub = cartSubtotal();
  document.getElementById("sum-total").textContent = riel(sub);
  const warning = document.getElementById("min-order-warning");

  if (editingOrderId) {
    // Sama seperti di atas: pakai minimum tier address order yang diedit,
    // bukan minOrder global punya sesi checkout baru.
    const editMinOrder = editingOrderAddress
      ? (addressTiers.tiers[editingOrderAddress] ?? addressTiers.default)
      : 0;
    const editBelowMin = editMinOrder > 0 && sub < editMinOrder && sub > 0;
    warning.classList.toggle("hidden", !editBelowMin);
    if (editBelowMin) {
      warning.textContent = `⚠️ Minimal order ${riel(editMinOrder)} agar bisa diantar — tambah ${riel(editMinOrder - sub)} lagi.`;
    }
    return;
  }

  const belowMin = minOrder > 0 && sub < minOrder && sub > 0;
  warning.classList.toggle("hidden", !belowMin);
  if (belowMin) {
    warning.textContent = `⚠️ Minimal order ${riel(minOrder)} untuk lokasimu — kurang ${riel(minOrder - sub)} lagi.`;
  }
  document.getElementById("btn-pay-cash").classList.remove("hidden");
  document.getElementById("btn-pay-aba").classList.remove("hidden");
}

/* ── Address picker ───────────────────────────────────────────── */
let selectedAddr = "KD";

function _updateAddrBtn(label) {
  document.getElementById("btn-addr-pick").textContent = label + " ▾";
}

function _updateMinOrder() {
  minOrder = addressTiers.tiers[selectedAddr] ?? addressTiers.default;
  updatePriceSummary();
}

function _closePicker() {
  document.getElementById("addr-picker").classList.add("hidden");
}

document.getElementById("btn-addr-pick").addEventListener("click", () => {
  document.getElementById("addr-picker").classList.toggle("hidden");
});

document.querySelectorAll(".addr-chip").forEach(chip => {
  chip.addEventListener("click", () => {
    document.querySelectorAll(".addr-chip").forEach(c => c.classList.remove("active"));
    chip.classList.add("active");
    selectedAddr = chip.dataset.addr;
    document.getElementById("addr-custom").value = "";
    _updateAddrBtn(selectedAddr);
    _updateMinOrder();
    _closePicker();
  });
});

document.getElementById("addr-custom").addEventListener("input", e => {
  if (e.target.value.trim()) {
    document.querySelectorAll(".addr-chip").forEach(c => c.classList.remove("active"));
    selectedAddr = e.target.value.trim();
    _updateAddrBtn(selectedAddr);
  } else {
    const first = document.querySelector(".addr-chip");
    first.classList.add("active");
    selectedAddr = first.dataset.addr;
    _updateAddrBtn(selectedAddr);
  }
  _updateMinOrder();
});

/* ── Delivery method picker ───────────────────────────────────── */
document.getElementById("btn-delivery-internal").addEventListener("click", () => _selectDeliveryType("internal"));
document.getElementById("btn-delivery-express").addEventListener("click", () => _selectDeliveryType("express"));

function _selectDeliveryType(type) {
  selectedDeliveryType = type;
  document.getElementById("btn-delivery-internal").classList.toggle("active", type === "internal");
  document.getElementById("btn-delivery-express").classList.toggle("active", type === "express");
  document.getElementById("delivery-express-note").classList.toggle("hidden", type !== "express");
  renderCart();
}

/* ── Checkout ─────────────────────────────────────────────────── */
async function doCheckout(payMethod, onSuccess = showSuccess) {
  const items = Object.values(cart).map(({ item, qty, note, modifiers }) => {
    const entry = { item_id: item.id, qty, note: (note || "").trim() };
    if (modifiers?.length) {
      entry.modifiers = modifiers.map(m => ({ group_id: m.group_id, option_id: m.option_id }));
    }
    return entry;
  });
  const note = document.getElementById("note-input").value.trim();
  const addr = document.getElementById("addr-custom").value.trim() || selectedAddr;

  const result = await api("/api/checkout", {
    method: "POST",
    body: JSON.stringify({ items, note, payment_method: payMethod, address: addr, delivery_type: selectedDeliveryType }),
  });

  if (result.ok) {
    clearCart();
    if (result.unavailable_items?.length) {
      const names = result.unavailable_items.map(i => i.item_name || `#${i.item_id}`).join(", ");
      tg?.showAlert?.(`Item berikut habis dan tidak dimasukkan ke order: ${names}`);
    }
    if (result.mirror_sent === false) {
      const msg = result.bot_deeplink
        ? "Order kamu tetap berhasil ✅, tapi kami tidak bisa mengirim detail order ke chat kamu. Silakan buka chat bot ini dulu dan tekan Start, lalu order kamu akan otomatis dikirim ke chat berikutnya."
        : "Order kamu tetap berhasil ✅, tapi kami tidak bisa mengirim detail order ke chat kamu. Silakan buka chat bot ini dan tekan Start.";
      tg?.showAlert?.(msg);
      if (result.bot_deeplink) {
        tg?.openTelegramLink?.(result.bot_deeplink);
      }
    }
    onSuccess(result);
  } else {
    tg?.showAlert?.(result.error || "Checkout gagal, coba lagi.");
  }
}

document.getElementById("btn-pay-cash").addEventListener("click", async () => {
  const btn = document.getElementById("btn-pay-cash");
  btn.disabled = true; btn.textContent = "Memproses...";
  await doCheckout("CASH");
  btn.disabled = false; btn.textContent = "💵 Cash";
});

document.getElementById("btn-pay-aba").addEventListener("click", async () => {
  const btn = document.getElementById("btn-pay-aba");
  btn.disabled = true; btn.textContent = "Memproses...";
  stopPolling();
  await doCheckout("ABA", showSuccess);
  btn.disabled = false; btn.textContent = "🏦 ABA";
});

function clearCart() {
  Object.keys(cart).forEach(k => delete cart[k]);
  document.getElementById("note-input").value = "";
  document.getElementById("addr-custom").value = "";
  const firstChip = document.querySelector(".addr-chip");
  if (firstChip) {
    document.querySelectorAll(".addr-chip").forEach(c => c.classList.remove("active"));
    firstChip.classList.add("active");
    selectedAddr = firstChip.dataset.addr;
    _updateAddrBtn(selectedAddr);
    _updateMinOrder();
    _closePicker();
  }
  _selectDeliveryType("internal");
  updateCartFab();
}

/* ── Edit Order (partial edit) ────────────────────────────────────
   Reuse screen-cart yang sama persis dipakai buat checkout baru — cuma
   `cart` di-isi dari isi order yang sedang diedit, dan footer diganti dari
   "pilih metode bayar" jadi "Simpan/Batal". Item yang punya modifier/varian
   dibawa sebagai entry "carry-over" (key berawalan "oi:") karena backend
   tidak menyimpan ulang group_id/option_id aslinya — cuma qty yang bisa
   diubah buat entry jenis ini (lihat cartItemHtml). */

function _findLiveMenuItem(itemId) {
  return Object.values(menu).flat().find(m => m.id === itemId);
}

function startEditOrder(order) {
  stopPolling();
  _cartBackup = JSON.parse(JSON.stringify(cart));
  Object.keys(cart).forEach(k => delete cart[k]);
  editingOrderId = order.id;
  editingOrderAddress = order.address || null;

  order.items.forEach(i => {
    if (i.modifiers_json) {
      let modifiersLabel = "";
      try {
        modifiersLabel = JSON.parse(i.modifiers_json).map(m => m.option_name).join(", ");
      } catch { /* biarkan kosong kalau JSON gak valid */ }
      cart[`oi:${i.id}`] = {
        item: { id: i.item_id, name: i.item_name, price: i.unit_price, emoji: "🧩" },
        qty: i.qty,
        carryOverId: i.id,
        modifiersLabel,
      };
    } else {
      // Pakai harga LIVE dari menu kalau produknya masih ada, biar preview harga
      // konsisten dengan yang bakal di-resolve ulang backend pas Simpan. Kalau
      // produk sudah dihapus dari menu, fallback ke snapshot lama (tetap bisa
      // dikurangi/dihapus meski gak bisa "ditambah" lagi qty-nya kalau habis).
      const live = _findLiveMenuItem(i.item_id);
      cart[String(i.item_id)] = {
        item: live || { id: i.item_id, name: i.item_name, price: i.unit_price, emoji: "🍽️", available: 0 },
        qty: i.qty,
        note: i.item_note || "",
      };
    }
  });

  document.getElementById("cart-title").textContent = `Edit Order #${order.id}`;
  document.getElementById("cart-footer-normal").classList.add("hidden");
  document.getElementById("pay-method-row").classList.add("hidden");
  document.getElementById("edit-actions-row").classList.remove("hidden");
  document.getElementById("btn-edit-cancel").disabled = false;
  renderCart();
  show("screen-cart");
}

function exitEditMode() {
  editingOrderId = null;
  editingOrderAddress = null;
  Object.keys(cart).forEach(k => delete cart[k]);
  if (_cartBackup) {
    Object.assign(cart, _cartBackup);
    _cartBackup = null;
  }
  document.getElementById("cart-title").textContent = "Keranjang";
  document.getElementById("cart-footer-normal").classList.remove("hidden");
  document.getElementById("pay-method-row").classList.remove("hidden");
  document.getElementById("edit-actions-row").classList.add("hidden");
  updateCartFab();
}

document.getElementById("btn-edit-cancel").addEventListener("click", () => {
  const oid = editingOrderId;
  exitEditMode();
  loadOrderDetail(oid);
});

document.getElementById("btn-edit-save").addEventListener("click", async () => {
  const btn = document.getElementById("btn-edit-save");
  const cancelBtn = document.getElementById("btn-edit-cancel");
  // Cancel dikunci juga selama Simpan pending — kalau Cancel tetap bisa
  // diklik, exitEditMode() bisa kepanggil 2x (sekali dari Cancel, sekali lagi
  // dari Simpan yang telat resolve) dan _cartBackup yang udah null di
  // panggilan kedua bikin cart customer ke-wipe tanpa direstore.
  btn.disabled = true;
  cancelBtn.disabled = true;
  btn.textContent = "Menyimpan...";

  const items = Object.values(cart).map(({ item, qty, note, modifiers, carryOverId }) => {
    if (carryOverId) return { order_item_id: carryOverId, qty };
    const entry = { item_id: item.id, qty, note: (note || "").trim() };
    if (modifiers?.length) {
      entry.modifiers = modifiers.map(m => ({ group_id: m.group_id, option_id: m.option_id }));
    }
    return entry;
  });

  const oid = editingOrderId;
  const result = await api(`/api/orders/${oid}/edit`, {
    method: "POST",
    body: JSON.stringify({ items }),
  });

  if (result.ok) {
    tg?.HapticFeedback?.notificationOccurred("success");
    exitEditMode();
    loadOrderDetail(oid);
  } else {
    tg?.showAlert?.(result.error || "Gagal menyimpan perubahan.");
    btn.disabled = false;
    cancelBtn.disabled = false;
    btn.textContent = "💾 Simpan Perubahan";
  }
});

/* ── Success screen ───────────────────────────────────────────── */
function showSuccess(result) {
  document.getElementById("success-order-id").textContent = "#" + result.order_id;
  document.getElementById("success-total").textContent = result.total > 0 ? riel(result.total) : "GRATIS 🎉";
  show("screen-success");
  tg?.HapticFeedback?.notificationOccurred("success");
}

/* ── Orders list ──────────────────────────────────────────────── */
function _ordersHtml(orders) {
  return orders.map(o => {
    const payBadge = o.payment_status === "PAID"
      ? `<span class="pay-badge paid">Lunas</span>`
      : `<span class="pay-badge unpaid">Belum Bayar</span>`;
    const badge = expressBadgeInfo(o);
    const expressChip = badge ? `<span class="express-chip ${badge.cls}">${badge.text}</span>` : "";
    return `
      <div class="order-card" data-id="${o.id}">
        <div class="order-card-header">
          <span class="order-id">Order #${o.id}</span>
          <span class="order-status-badge ${o.status.toLowerCase()}">${o.status_label}</span>
        </div>
        <div class="order-card-meta">${o.created_at} ${payBadge} ${expressChip}</div>
        <div class="order-card-total">${riel(o.total)}</div>
      </div>`;
  }).join("");
}

async function loadOrders() {
  const container = document.getElementById("orders-list");
  // Spinner hanya kalau container masih kosong (first load)
  if (!container.innerHTML.trim())
    container.innerHTML = `<div class="empty-orders"><div class="spinner" style="margin:0 auto"></div></div>`;

  const result = await api("/api/orders");
  if (!result.ok || !result.orders?.length) {
    container.innerHTML = `<div class="empty-orders">📋 Belum ada pesanan</div>`;
    return;
  }
  container.innerHTML = _ordersHtml(result.orders);
}

// Listener click cukup sekali, pakai event delegation
document.getElementById("orders-list").addEventListener("click", e => {
  const card = e.target.closest(".order-card");
  if (card) loadOrderDetail(parseInt(card.dataset.id));
});

let _currentDetailOrderId = null;

async function loadOrderDetail(id) {
  _currentDetailOrderId = id;
  document.getElementById("detail-title").textContent = "Order #" + id;
  document.getElementById("order-detail-body").innerHTML = "";
  show("screen-order-detail");
  startPolling(() => _fetchOrderDetail(id));
}

async function _fetchOrderDetail(id) {
  const body = document.getElementById("order-detail-body");
  if (!body.innerHTML.trim())
    body.innerHTML = `<div style="text-align:center;padding:32px"><div class="spinner" style="margin:0 auto"></div></div>`;

  const result = await api(`/api/orders/${id}`);
  if (!result.ok) { body.innerHTML = `<p style="padding:20px;color:var(--red)">Gagal memuat</p>`; return; }
  const o = result.order;

  const itemsHtml = o.items.map(i => `
    <div class="detail-item-block">
      <div class="detail-item-row">
        <span>${escapeHtml(i.item_name)} × ${i.qty}</span>
        <span>${riel(i.unit_price * i.qty)}</span>
      </div>
      ${modifierText(i) ? `<div class="detail-item-note">🧩 ${escapeHtml(modifierText(i))}</div>` : ""}
      ${i.item_note ? `<div class="detail-item-note">📝 ${escapeHtml(i.item_note)}</div>` : ""}
    </div>`
  ).join("");

  const payHtml = o.payment_status === "PAID"
    ? `<div class="detail-row green"><span>Pembayaran</span><span>Lunas (${o.paid_currency || ""})</span></div>`
    : `<div class="detail-row" style="color:var(--red)"><span>Pembayaran</span><span>Belum Bayar</span></div>`;

  const cancelHtml = o.status === "Diterima"
    ? `<button id="btn-cancel-order" class="btn-cancel">🚫 Batalkan Order</button>
       <p class="cancel-hint">Bisa dibatalkan selama belum dikonfirmasi warung</p>`
    : "";

  const changeMethodHtml = o.payment_status === "UNPAID"
    ? `<button id="btn-change-method" class="btn-change-method">🔄 Ganti Metode Bayar (${o.payment_method || "CASH"})</button>`
    : "";

  // `o.editable` dihitung backend (Diterima/Diproses DAN belum PAID) — tombol
  // ini cuma shortcut UI, penolakan yang sesungguhnya tetap dicek ulang di
  // server saat Simpan (lihat order_edit.edit_order), jadi aman walau status
  // order berubah persis di antara render ini dan klik Simpan.
  const editHtml = o.editable
    ? `<button id="btn-edit-order" class="btn-change-method">✏️ Edit Order</button>`
    : "";

  body.innerHTML = `
    <div class="detail-status-big">${o.status_label}</div>
    <div class="detail-items">
      <strong class="section-label">ITEM</strong>
      ${itemsHtml}
    </div>
    <div class="detail-summary">
      ${o.address ? `<div class="detail-row"><span>Alamat</span><span>${escapeHtml(o.address)}</span></div>` : ""}
      ${expressBadgeInfo(o) ? `<div class="detail-row"><span>Kurir</span><span>${expressBadgeInfo(o).text}</span></div>` : ""}
      <div class="detail-row detail-total"><span>Total</span><span>${riel(o.total)}</span></div>
      ${payHtml}
      ${o.note ? `<div class="detail-note">📝 ${escapeHtml(o.note)}</div>` : ""}
    </div>
    ${editHtml}
    ${changeMethodHtml}
    ${cancelHtml}`;

  document.getElementById("btn-edit-order")?.addEventListener("click", () => {
    startEditOrder(o);
  });

  document.getElementById("btn-cancel-order")?.addEventListener("click", () => {
    const doCancel = async () => {
      const r = await api(`/api/orders/${id}/cancel`, { method: "POST" });
      if (r.ok) {
        tg?.HapticFeedback?.notificationOccurred("warning");
        _fetchOrderDetail(id);
      } else {
        tg?.showAlert?.(r.error || "Gagal membatalkan order.");
      }
    };
    if (tg?.showConfirm) {
      tg.showConfirm("Yakin mau batalkan order ini?", ok => { if (ok) doCancel(); });
    } else if (window.confirm("Yakin mau batalkan order ini?")) {
      doCancel();
    }
  });

  document.getElementById("btn-change-method")?.addEventListener("click", () => {
    const target = o.payment_method === "ABA" ? "CASH" : "ABA";
    const label = target === "ABA" ? "🏦 ABA" : "💵 Cash";
    const doChange = async () => {
      const r = await api(`/api/orders/${id}/payment-method`, {
        method: "POST",
        body: JSON.stringify({ payment_method: target }),
      });
      if (r.ok) {
        tg?.HapticFeedback?.notificationOccurred("success");
        if (r.reminder) tg?.showAlert?.(r.reminder);
        _fetchOrderDetail(id);
      } else {
        tg?.showAlert?.(r.error || "Gagal ganti metode bayar.");
      }
    };
    if (tg?.showConfirm) {
      tg.showConfirm(`Ganti metode bayar ke ${label}?`, ok => { if (ok) doChange(); });
    } else if (window.confirm(`Ganti metode bayar ke ${label}?`)) {
      doChange();
    }
  });
}

/* ── Polling ──────────────────────────────────────────────────── */
let _pollTimer = null;

function startPolling(fn, ms = 3000) {
  stopPolling();
  fn(); // langsung fetch sekali
  _pollTimer = setInterval(fn, ms);
}

function stopPolling() {
  if (_pollTimer) { clearInterval(_pollTimer); _pollTimer = null; }
}

/* ── Navigation ───────────────────────────────────────────────── */
document.getElementById("btn-cart").addEventListener("click", () => {
  stopPolling();
  renderCart();
  show("screen-cart");
});

document.getElementById("btn-orders-icon").addEventListener("click", () => {
  document.getElementById("orders-list").innerHTML = "";
  show("screen-orders");
  startPolling(loadOrders);
});

document.getElementById("btn-back-menu").addEventListener("click", () => {
  stopPolling();
  show("screen-menu");
});
document.getElementById("btn-see-orders").addEventListener("click", () => {
  document.getElementById("orders-list").innerHTML = "";
  show("screen-orders");
  startPolling(loadOrders);
});

document.querySelectorAll(".back-btn[data-target]").forEach(btn => {
  btn.addEventListener("click", () => {
    stopPolling();
    if (btn.dataset.target === "screen-orders") {
      document.getElementById("orders-list").innerHTML = "";
      show("screen-orders");
      startPolling(loadOrders);
    } else if (btn.dataset.target === "screen-cart") {
      renderCart();
      show("screen-cart");
    } else if (btn.dataset.target === "screen-order-detail" && _currentDetailOrderId != null) {
      show("screen-order-detail");
      startPolling(() => _fetchOrderDetail(_currentDetailOrderId));
    } else {
      show(btn.dataset.target);
    }
  });
});

/* ── Boot ─────────────────────────────────────────────────────── */
(async () => {
  show("loading");
  try {
    const [menuData, tiersData] = await Promise.all([api("/api/menu"), api("/api/address-tiers")]);
    menu = menuData.categories || {};
    document.getElementById("express-fee-amount").textContent = menuData.express_fee_estimate || "-";
    addressTiers = { tiers: tiersData.tiers || {}, default: tiersData.default || 0 };
    _updateMinOrder();
    document.getElementById("closed-banner")?.classList.toggle("hidden", menuData.open !== false);
    show("screen-menu");
    renderMenu();
  } catch {
    document.querySelector(".loading-text").textContent = "Gagal memuat menu";
    document.querySelector(".spinner").style.display = "none";
  }
})();