import sqlite3
from importlib import reload
from types import SimpleNamespace

import pytest

import ai_assistant
import checkout_flow
import config
import db
import owner_console
import server
import state_machine


@pytest.fixture(autouse=True)
def temp_db(monkeypatch, tmp_path):
    db_path = tmp_path / "test_ai.db"
    monkeypatch.setenv("DB_PATH", str(db_path))
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    reload(config)
    reload(db)
    reload(checkout_flow)
    reload(state_machine)
    reload(server)
    reload(ai_assistant)
    reload(owner_console)

    with open("schema.sql") as f:
        sql = f.read()
    conn = sqlite3.connect(str(db_path))
    conn.row_factory = sqlite3.Row
    conn.executescript(sql)
    conn.commit()
    conn.close()
    yield


@pytest.fixture
def seeded_menu():
    with db.get_conn() as conn:
        conn.executemany(
            "INSERT INTO menu_items (name, description, price, category, emoji, available) VALUES (?,?,?,?,?,?)",
            [
                ("Nasi Ayam Keprabon", "Pedas", 10_000, "Paket Spesial", "🍗", 1),
                ("Es Teh Manis", "Segar", 3_000, "Minuman", "🥤", 1),
                ("Menu Habis", "Kosong", 12_000, "Menu Nasi", "🍽️", 0),
            ],
        )
        conn.commit()


class FakeBot:
    def __init__(self):
        self.sent_messages = []
        self.sent_photos = []

    async def send_message(self, **kwargs):
        self.sent_messages.append(kwargs)
        return SimpleNamespace(message_id=len(self.sent_messages) + 100)

    async def send_photo(self, **kwargs):
        self.sent_photos.append(kwargs)
        return SimpleNamespace(message_id=len(self.sent_photos) + 200)


class FakeMessage:
    def __init__(self, text: str):
        self.text = text
        self.replies = []

    async def reply_text(self, text, **kwargs):
        self.replies.append({"text": text, "kwargs": kwargs})


class FakeCallbackQuery:
    def __init__(self, data: str):
        self.data = data
        self.answered = False
        self.edits = []

    async def answer(self, *args, **kwargs):
        self.answered = True

    async def edit_message_text(self, text, **kwargs):
        self.edits.append({"text": text, "kwargs": kwargs})


def _make_update(user_id: int, text: str = "", callback_data: str | None = None):
    user = SimpleNamespace(
        id=user_id,
        username="cust_test",
        first_name="Budi",
        last_name="Santoso",
    )
    msg = FakeMessage(text) if callback_data is None else None
    query = FakeCallbackQuery(callback_data) if callback_data is not None else None
    return SimpleNamespace(effective_user=user, message=msg, callback_query=query)


def _make_ctx(bot=None):
    return SimpleNamespace(bot=bot or FakeBot(), user_data={}, args=[])


# ── Natural Language Order Drafter ────────────────────────────────────────────


@pytest.mark.asyncio
async def test_parse_order_draft_fallback_when_api_key_missing(seeded_menu, monkeypatch):
    monkeypatch.setattr(ai_assistant, "GEMINI_API_KEY", "")
    res = await ai_assistant.parse_order_draft("pesan nasi ayam keprabon 2 ke The Rich")
    assert res["ok"] is False
    assert res["fallback"] is True
    assert res["api_error"] is True


@pytest.mark.asyncio
async def test_parse_order_draft_fallback_when_llm_fails(seeded_menu, monkeypatch):
    monkeypatch.setattr(ai_assistant, "GEMINI_API_KEY", "test-key")

    async def fake_fail(*args, **kwargs):
        return None

    monkeypatch.setattr(ai_assistant, "_call_gemini_json", fake_fail)
    res = await ai_assistant.parse_order_draft("pesan nasi ayam keprabon 2")
    assert res["ok"] is False
    assert res["fallback"] is True
    assert res["api_error"] is True


@pytest.mark.asyncio
async def test_parse_order_draft_validates_against_live_db(seeded_menu, monkeypatch):
    monkeypatch.setattr(ai_assistant, "GEMINI_API_KEY", "test-key")

    async def fake_llm(system_prompt, user_text, timeout_sec=8):
        return {
            "is_order_intent": True,
            "items": [
                {"item_id": 1, "qty": 2, "note": "pedes banget"},
                {"item_id": 3, "qty": 1, "note": ""},  # unavailable (available=0)
                {"item_id": 999, "qty": 1, "note": ""},  # hallucinated id
                {"item_id": 2, "qty": 0, "note": ""},  # invalid qty
            ],
            "address": "the rich",
            "payment_method": "ABA",
            "confidence_notes": "",
            "unmatched_text": "",
        }

    monkeypatch.setattr(ai_assistant, "_call_gemini_json", fake_llm)
    res = await ai_assistant.parse_order_draft("pesen ayam keprabon 2 pedes ke the rich bayar ABA")
    assert res["ok"] is True
    assert len(res["items"]) == 1
    assert res["items"][0]["item_id"] == 1
    assert res["items"][0]["unit_price"] == 10_000
    assert res["items"][0]["line_total"] == 20_000
    assert res["subtotal"] == 20_000
    assert res["address"] == "The Rich"
    assert res["payment_method"] == "ABA"
    assert res["min_order"] == 20_000
    assert res["shortfall"] == 0


@pytest.mark.asyncio
async def test_parse_order_draft_detects_shortfall_and_required_modifiers(seeded_menu, monkeypatch):
    with db.get_conn() as conn:
        conn.execute(
            "INSERT INTO modifier_groups (product_id, name, min_select, max_select, is_required) VALUES (1, 'Level', 1, 1, 1)"
        )
        conn.commit()

    monkeypatch.setattr(ai_assistant, "GEMINI_API_KEY", "test-key")

    async def fake_llm(*args, **kwargs):
        return {
            "is_order_intent": True,
            "items": [{"item_id": 1, "qty": 1, "note": ""}],
            "address": "kd",
            "payment_method": "INVALID_METHOD",
            "confidence_notes": "",
            "unmatched_text": "",
        }

    monkeypatch.setattr(ai_assistant, "_call_gemini_json", fake_llm)
    res = await ai_assistant.parse_order_draft("ayam keprabon 1 ke kd")
    assert res["ok"] is True
    assert res["address"] == "KD"
    assert res["payment_method"] == "CASH"
    assert res["min_order"] == 40_000
    assert res["shortfall"] == 30_000
    assert res["requires_mini_app"] is True


# ── Owner Console Integration & Graceful Fallback ─────────────────────────────


@pytest.mark.asyncio
async def test_handle_text_fallback_hitl_confirm_creates_order(seeded_menu, monkeypatch):
    monkeypatch.setattr(ai_assistant, "GEMINI_API_KEY", "test-key")

    async def fake_llm(*args, **kwargs):
        return {
            "is_order_intent": True,
            "items": [{"item_id": 1, "qty": 2, "note": "sedang"}],
            "address": "The Rich",
            "payment_method": "CASH",
            "confidence_notes": "",
            "unmatched_text": "",
        }

    monkeypatch.setattr(ai_assistant, "_call_gemini_json", fake_llm)

    bot = FakeBot()
    ctx = _make_ctx(bot=bot)
    update = _make_update(user_id=12345, text="nasi ayam keprabon 2 ke The Rich")

    await owner_console.handle_text_fallback(update, ctx)
    assert len(update.message.replies) == 1
    reply = update.message.replies[0]
    assert "Draf Pesanan (AI)" in reply["text"]
    assert "20,000៛" in reply["text"]
    callbacks = [
        btn.callback_data
        for row in reply["kwargs"]["reply_markup"].inline_keyboard
        for btn in row
        if btn.callback_data
    ]
    assert "ai_draft:confirm" in callbacks
    assert "ai_draft:cancel" in callbacks

    # Pastikan belum menulis ke DB sebelum user menekan tombol Konfirmasi
    with db.get_conn() as conn:
        assert conn.execute("SELECT COUNT(*) FROM orders").fetchone()[0] == 0

    # User klik Konfirmasi
    confirm_update = _make_update(user_id=12345, callback_data="ai_draft:confirm")
    await owner_console.ai_draft_callback_handler(confirm_update, ctx)
    assert confirm_update.callback_query.answered is True
    assert "berhasil dibuat" in confirm_update.callback_query.edits[0]["text"]

    with db.get_conn() as conn:
        order = conn.execute("SELECT * FROM orders").fetchone()
        assert order is not None
        assert order["total"] == 20_000
        assert order["address"] == "The Rich"
        assert order["payment_method"] == "CASH"
    # Owner dinotifikasi
    assert any(m["chat_id"] == config.OWNER_ID for m in bot.sent_messages)


@pytest.mark.asyncio
async def test_handle_text_fallback_graceful_fallback_on_api_error(seeded_menu, monkeypatch):
    monkeypatch.setattr(ai_assistant, "GEMINI_API_KEY", "")
    ctx = _make_ctx()

    # Keyword lokasi tetap ditangani regex bawaan
    loc_update = _make_update(user_id=12345, text="bisa antar ke won?")
    await owner_console.handle_text_fallback(loc_update, ctx)
    assert len(loc_update.message.replies) == 1
    assert "share lokasi" in loc_update.message.replies[0]["text"].lower()

    # Teks non-lokasi diarahkan ke tombol Mini App tanpa error
    other_update = _make_update(user_id=12345, text="pesen ayam 2")
    await owner_console.handle_text_fallback(other_update, ctx)
    assert len(other_update.message.replies) == 1
    assert "Mini App" in other_update.message.replies[0]["text"]


@pytest.mark.asyncio
async def test_handle_text_fallback_cancel_draft(seeded_menu, monkeypatch):
    monkeypatch.setattr(ai_assistant, "GEMINI_API_KEY", "test-key")
    ctx = _make_ctx()
    ctx.user_data["pending_ai_draft"] = {
        "items": [{"item_id": 1, "qty": 2, "note": ""}],
        "address": "The Rich",
        "payment_method": "CASH",
    }

    cancel_update = _make_update(user_id=12345, callback_data="ai_draft:cancel")
    await owner_console.ai_draft_callback_handler(cancel_update, ctx)
    assert "pending_ai_draft" not in ctx.user_data
    assert "dibatalkan" in cancel_update.callback_query.edits[0]["text"].lower()


# ── Read-Only Sales Insight (Text-to-SQL Guardrails) ─────────────────────────


@pytest.mark.parametrize(
    "sql,expected_safe",
    [
        ("SELECT COUNT(*) FROM orders", True),
        ("SELECT status, SUM(total) FROM orders GROUP BY status;", True),
        ("DELETE FROM orders", False),
        ("DROP TABLE orders", False),
        ("UPDATE orders SET total = 0", False),
        ("INSERT INTO menu_items VALUES (1, 'x', '', 0, 'c', '', 1)", False),
        ("PRAGMA table_info(orders)", False),
        ("SELECT 1; DROP TABLE orders", False),
        ("ATTACH DATABASE 'x.db' AS x", False),
    ],
)
def test_validate_readonly_sql_guardrails(sql, expected_safe):
    ok, _ = ai_assistant.validate_readonly_sql(sql)
    assert ok is expected_safe


@pytest.mark.asyncio
async def test_ask_sales_insight_blocks_non_owner():
    res = await ai_assistant.ask_sales_insight(config.OWNER_ID + 1, "total omzet?")
    assert "hanya tersedia untuk Owner" in res


@pytest.mark.asyncio
async def test_ask_sales_insight_rejects_unsafe_sql(monkeypatch):
    monkeypatch.setattr(ai_assistant, "GEMINI_API_KEY", "test-key")

    async def fake_llm(*args, **kwargs):
        return {"sql": "DROP TABLE orders;", "explanation": "bad"}

    monkeypatch.setattr(ai_assistant, "_call_gemini_json", fake_llm)
    res = await ai_assistant.ask_sales_insight(config.OWNER_ID, "hapus semua")
    assert "ditolak" in res.lower()


@pytest.mark.asyncio
async def test_ask_sales_insight_executes_readonly_and_summarizes(seeded_menu, monkeypatch):
    checkout_flow.checkout(
        user={"id": 555, "username": "u", "first_name": "U", "last_name": ""},
        items=[{"item_id": 1, "qty": 2}],
        note="",
        payment_method="ABA",
        address="The Rich",
    )
    monkeypatch.setattr(ai_assistant, "GEMINI_API_KEY", "test-key")

    calls = {"n": 0}

    async def fake_llm(system_prompt, user_text, timeout_sec=8):
        calls["n"] += 1
        if calls["n"] == 1:
            return {
                "sql": "SELECT COUNT(*) AS total_orders, COALESCE(SUM(total), 0) AS gross FROM orders",
                "explanation": "Hitung order",
            }
        return {"answer": "• Total 1 order senilai 20,000៛."}

    monkeypatch.setattr(ai_assistant, "_call_gemini_json", fake_llm)
    res = await ai_assistant.ask_sales_insight(config.OWNER_ID, "berapa total order?")
    assert "20,000៛" in res
    assert calls["n"] == 2
