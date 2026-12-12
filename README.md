# Bento x Jago Masak — Telegram Mini App POS & Kitchen Order System

A full-stack Point-of-Sale (POS) and digital ordering platform built as a **Telegram Mini App (TMA)** paired with a **Telegram Bot**, a **real-time WebSocket Admin Kanban**, and a **local thermal receipt print agent**. Designed to replace manual chat-based order taking for a food & beverage business with zero external app installation for customers or staff.

---

## Architecture

```
┌───────────────────────────┐        ┌────────────────────────────────────┐
│  Customer (Telegram App)  │        │    Owner / Kitchen (Telegram)      │
│  Mini App Webview         │        │  • Bot Chat Console (Inline UI)    │
│  • Menu, Modifiers, Cart  │        │  • /admin Kanban (Real-Time WS)    │
└─────────────┬─────────────┘        └──────────────┬─────────────────────┘
              │ HTTPS (HMAC initData)               │ Bot API / WSS (/ws/admin)
              ▼                                     ▼
┌─────────────────────────────────────────────────────────────────────────┐
│             Backend Server — Single-Process Python (main.py)            │
│  ┌──────────────────────┐              ┌─────────────────────────────┐  │
│  │  aiohttp Web & WS    │◄────────────►│  python-telegram-bot (v21)  │  │
│  │  • REST API (/api/*) │              │  • Order cards & callbacks  │  │
│  │  • /ws/admin         │              │  • Shift revenue (/omzet)   │  │
│  │  • /ws/printer       │              │  • Express GPS reminder     │  │
│  └──────────┬───────────┘              └──────────────┬──────────────┘  │
│             └──────────────────┬──────────────────────┘                 │
│                                ▼                                        │
│                    SQLite (WAL + Foreign Keys)                          │
│        menu_items • orders • order_items • order_edits • print_jobs     │
└────────────────────────────────┬────────────────────────────────────────┘
                                 │ Outbound WSS (/ws/printer + Token Auth)
                                 ▼
┌─────────────────────────────────────────────────────────────────────────┐
│              Local Thermal Print Agent (Cashier PC)                     │
│  • print_agent.py (USB ESC/POS via python-escpos + libusb)              │
│  • print_agent_wifi.py (Experimental TCP/9100 WiFi ESC/POS)             │
└─────────────────────────────────────────────────────────────────────────┘
```

---

## Key Features

### Customer Experience (Telegram Mini App)
- **Catalog & Modifiers:** ~75+ menu items across 8 categories with scroll-spy category tabs, product images, and customizable composite items (`modifier_groups` & `modifier_options`).
- **Smart Cart & Server Validation:** Client-side cart persisted locally; order rows are created atomically at checkout with live server-side price/stock resolution (out-of-stock items are gracefully skipped while available items proceed).
- **Address-Tier Minimum Orders:** Server-validated minimum order thresholds based on selected delivery zone (`address`), with support for internal courier or opt-in Express courier (including automated Telegram GPS share-location reminders).
- **Self-Service Order Management:** Customers can edit active orders (`Diterima` / `Diproses`), switch payment methods (`CASH` ↔ `ABA`) while `UNPAID`, upload transfer proofs via bot chat, and cancel orders before preparation starts.

### Store Operations (Dual-Path Control)
- **Real-Time Kanban Board (`/admin`):** 5-column board (`Diterima → Diproses → Siap → Selesai → Dibatalkan`) synchronized via WebSocket (`/ws/admin`), featuring dwell-time alerts (>15 min), payment status badges, new-order visual/haptic alerts, and direct customer messaging via bot.
- **Telegram Bot Fallback Console:** Every operational action (status transitions, mark paid, force-cancel with mandatory reason, stock toggling, store open/close, shift revenue reports) is mirrored in bot inline buttons so operations continue seamlessly even if the WebApp UI is unavailable.

### Hybrid AI Assistant (Guardrailed LLM Layer)
- **Natural Language Order Drafter (Human-in-the-Loop):** Free-text orders in Telegram chat are parsed into structured JSON grounded against live `menu_items` and `geo.py` address tiers (`ai_assistant.py`), deterministically re-priced in Python, and presented with `[✅ Konfirmasi & Buat Order]` and `[📱 Buka & Edit di Mini App]` buttons before touching the database. Falls back seamlessly to regex location prompts and the Mini App button if `GEMINI_API_KEY` is unset or the API times out.
- **Read-Only Sales Analyst (`/insight`):** Owner-only (`OWNER_ID`) natural-language analytics via guarded Text-to-SQL (`SELECT`-only regex validation + SQLite `?mode=ro` URI connection) summarized into concise mobile-friendly insights.
### Automated Receipt Printing
- **NAT-Friendly Outbound WebSocket:** The local print agent (`print_agent.py`) initiates an outbound WebSocket connection to `/ws/printer` with static token authentication and auto-reconnect, eliminating router port-forwarding requirements.
- **Persistent Print Queue (`print_jobs`):** New orders enqueue a receipt snapshot in SQLite. Offline jobs queue automatically and flush upon agent reconnection, retrying only `pending` or `failed` jobs to avoid duplicate prints on ambiguous disconnects.

---

## Engineering Highlights

- **Telegram `initData` Security & Anti-Replay:** Every Mini App API and WebSocket request validates Telegram's `HMAC-SHA256` signature derived from `BOT_TOKEN` and enforces `auth_date` expiration (`checkout_flow.py`). Admin endpoints additionally enforce `OWNER_ID`.
- **Zero Price Drift with SQLite Generated Columns:** `order_items.line_total` and `orders.total` are defined as `GENERATED ALWAYS AS (...) STORED` in `schema.sql`, ensuring totals are always mathematically consistent with database snapshots.
- **Partial Order Editing with Audit Trail:** `order_edit.py` mirrors checkout validation against live DB pricing/modifiers and records pre-edit line-item snapshots into `order_edits` for full dispute traceability.
- **Decoupled Kitchen & Payment State Machines:** Kitchen preparation (`state_machine.py`) never blocks on payment status (`UNPAID` / `PAID`), reflecting real-world cash/QR workflows while keeping revenue reporting strictly tied to `PAID` timestamps.
- **UTC-Aligned Shift Reporting:** Revenue reports (`/omzet`) align daily resets to `07:00` local time (`00:00 UTC`), preventing late-night shift orders from splitting across calendar days.

---

## Tech Stack

| Layer | Technology |
|---|---|
| **Backend & Real-Time** | Python 3.12, `aiohttp` (HTTP REST + WebSockets) |
| **Bot Framework** | `python-telegram-bot` v21 |
| **Database** | SQLite (`WAL` mode, foreign keys, `GENERATED` columns) |
| **Frontend** | Vanilla JavaScript, HTML5, CSS3, Telegram WebApp SDK |
| **Hardware Integration** | `python-escpos`, `pyusb`, `libusb` (Thermal ESC/POS) |
| **Testing** | `pytest`, `pytest-asyncio`, `aiohttp.test_utils` |

---

## Project Structure

```text
bot_bentoTM-main/
├── main.py                         # Entry point: HTTP/WS server, Telegram bot polling & reminder loop
├── server.py                       # aiohttp REST routes, /admin Kanban & /ws/admin + /ws/printer
├── owner_console.py                # Telegram bot commands & inline callback handlers
├── ai_assistant.py                 # Hybrid AI layer: HITL order drafter & read-only /insight analyst
├── checkout_flow.py                # Telegram initData HMAC verification & checkout logic
├── state_machine.py                # Order status transitions, payment state & express tracking
├── order_edit.py                   # Partial order editing + order_edits audit snapshots
├── geo.py                          # Address-tier minimum order rules & Haversine helper
├── printing.py                     # SQLite print_jobs queue & receipt payload builder
├── print_agent.py                  # Local USB ESC/POS thermal print agent
├── print_agent_wifi.py             # Experimental WiFi (TCP/9100) ESC/POS print agent
├── db.py / schema.sql              # SQLite connection helper, schema & lightweight migrations
├── seed_menu.py                    # Idempotent menu & modifier seeder
├── config.py                       # Environment configuration loader
├── dev_server.py                   # Local HTTP dev server (without Telegram bot polling)
├── get_initdata.py                 # Helper to generate signed Telegram initData for local testing
├── test_checkout.py                # Checkout, auth, order edit, Kanban WS & API tests
├── test_ai_assistant.py            # AI order drafter, graceful fallback & read-only SQL guardrail tests
├── test_printing.py                # Print job queue & /ws/printer protocol tests
├── test_geo.py                     # Address-tier & distance calculation tests
├── requirements.txt                # Server dependencies
├── requirements-print-agent.txt    # Local print-agent dependencies
└── webapp/
    ├── index.html, app.js, style.css   # Customer Telegram Mini App
    ├── admin.html, admin.js, admin.css # Owner real-time Kanban board
    ├── common.js                       # Shared frontend utilities
    └── img/                            # Product & QR assets
```

---

## Local Setup

### 1. Server Setup

```bash
python -m venv .venv
# Linux/macOS: source .venv/bin/activate
# Windows PowerShell: .venv\Scripts\Activate.ps1

pip install -r requirements.txt
```

Create a `.env` file in the project root: 

```env
BOT_TOKEN=your_telegram_bot_token
OWNER_ID=your_telegram_numeric_user_id
BOT_USERNAME=your_bot_username
WEBAPP_URL=https://your-domain.example.com
PORT=8080
DB_PATH=bento.db
PRINTER_AGENT_TOKEN=long_random_secret_token
GEMINI_API_KEY=optional_gemini_api_key
GEMINI_MODEL=gemini-2.5-flash
CAFE_LAT=0.0
CAFE_LON=0.0
EXPRESS_DELIVERY_FEE_ESTIMATE=Contact admin
```

Run the full server (HTTP/WebSocket + Telegram Bot):

```bash
python main.py
```

Or run the HTTP server standalone for local frontend/API testing (without bot polling):

```bash
python dev_server.py
```

### 2. Local Thermal Print Agent Setup (Optional)

On the cashier PC connected to the USB ESC/POS printer:

```bash
pip install -r requirements-print-agent.txt
cp print_agent.env.example .env.printagent
# Fill in PRINT_SERVER_WS_URL and PRINT_AGENT_TOKEN
python print_agent.py
```

---

## Running Tests

Set dummy test environment variables and run `pytest`:

```bash
# Linux/macOS
BOT_TOKEN=123456:TEST OWNER_ID=999999 pytest -q

# Windows PowerShell
$env:BOT_TOKEN="123456:TEST"; $env:OWNER_ID="999999"; pytest -q
```

Test coverage includes HMAC `initData` verification, anti-replay checks, stock-aware checkout, partial order editing, kitchen & payment state transitions, address minimum-order validation, Admin WebSocket broadcasts, and print-agent WebSocket job delivery/retry semantics.

---

## Bot Commands (Owner)

| Command | Description |
|---|---|
| `/start` | Initialize bot & open Mini App link |
| `/admin` | Launch the real-time Kanban board Mini App |
| `/insight <question>` | Ask the AI sales analyst (owner-only, read-only SQL) |
| `/pending` | List active orders awaiting action |
| `/order <id>` | View and manage a specific order card |
| `/omzet` | View daily/monthly shift revenue summary |
| `/stok` | Toggle menu item availability |
| `/menu` | View menu catalog status |
| `/buka` / `/tutup` | Open or close the store for incoming orders |
| `/push` | Re-push active order cards to admin chat |
