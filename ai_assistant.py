"""
ai_assistant.py — Hybrid AI Layer (Probabilistic Drafting + Deterministic Guardrails)

Menangani:
1. Natural Language Order Drafting (Human-in-the-Loop sebelum checkout_flow.checkout)
2. Read-Only Owner Sales Insight (Text-to-SQL aman khusus OWNER_ID)
"""
from __future__ import annotations

import json
import logging
import os
import re
import sqlite3
from pathlib import Path

import aiohttp

import config
import db
from geo import ADDRESS_MIN_ORDER, DEFAULT_ADDRESS_MIN_ORDER, get_min_order_by_address

log = logging.getLogger(__name__)

GEMINI_API_KEY = os.getenv("GEMINI_API_KEY", "")
GEMINI_MODEL = os.getenv("GEMINI_MODEL", "gemini-2.5-flash")

# Hanya izinkan query baca untuk fitur analitik owner
_FORBIDDEN_SQL_RE = re.compile(
    r"\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|TRUNCATE|ATTACH|DETACH|PRAGMA|VACUUM|REINDEX|LOAD_EXTENSION)\b",
    re.IGNORECASE,
)
_KNOWN_ADDRESSES = ["KD", "Hp Tower", "WON", "The Rich", "Hp Avenue", "TM"]
_ADDRESS_CANONICAL_MAP = {addr.lower(): addr for addr in _KNOWN_ADDRESSES}
for _addr in ADDRESS_MIN_ORDER:
    _ADDRESS_CANONICAL_MAP[_addr.lower()] = _addr


def _get_api_key() -> str:
    return GEMINI_API_KEY or os.getenv("GEMINI_API_KEY", "")


def _get_model() -> str:
    return GEMINI_MODEL or os.getenv("GEMINI_MODEL", "gemini-2.5-flash")


def _normalize_address(raw_address: str) -> str:
    cleaned = (raw_address or "").strip()
    if not cleaned:
        return ""
    return _ADDRESS_CANONICAL_MAP.get(cleaned.lower(), cleaned)


def _strip_json_fences(raw_text: str) -> str:
    text = raw_text.strip()
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*", "", text)
        text = re.sub(r"\s*```$", "", text)
    return text.strip()


def _get_live_menu_context() -> tuple[list[dict], dict[int, dict]]:
    """Ambil menu yang tersedia dari SQLite sebagai konteks grounding LLM."""
    with db.get_conn() as conn:
        rows = conn.execute(
            "SELECT id, name, category, price FROM menu_items WHERE available = 1"
        ).fetchall()
        req_modifier_rows = conn.execute(
            "SELECT DISTINCT product_id FROM modifier_groups WHERE is_required = 1"
        ).fetchall()

    required_modifier_ids = {r["product_id"] for r in req_modifier_rows}
    menu_list = []
    for r in rows:
        item = dict(r)
        item["requires_modifiers"] = item["id"] in required_modifier_ids
        menu_list.append(item)
    menu_map = {item["id"]: item for item in menu_list}
    return menu_list, menu_map


async def _call_gemini_json(
    system_prompt: str, user_text: str, timeout_sec: int = 8
) -> dict | None:
    """Panggil Gemini REST API dengan timeout ketat & structured JSON output."""
    api_key = _get_api_key()
    if not api_key:
        return None

    endpoint = (
        f"https://generativelanguage.googleapis.com/v1beta/models/"
        f"{_get_model()}:generateContent"
    )
    payload = {
        "system_instruction": {"parts": [{"text": system_prompt}]},
        "contents": [{"role": "user", "parts": [{"text": user_text}]}],
        "generationConfig": {
            "temperature": 0.1,
            "responseMimeType": "application/json",
        },
    }

    try:
        timeout = aiohttp.ClientTimeout(total=timeout_sec)
        async with aiohttp.ClientSession(timeout=timeout) as session:
            async with session.post(
                endpoint,
                headers={"x-goog-api-key": api_key},
                json=payload,
            ) as resp:
                if resp.status != 200:
                    log.warning("Gemini API non-200 status: %s", resp.status)
                    return None
                data = await resp.json()
                raw_text = data["candidates"][0]["content"]["parts"][0]["text"]
                parsed = json.loads(_strip_json_fences(raw_text))
                return parsed if isinstance(parsed, dict) else None
    except Exception:
        # Graceful fallback: jika API down / rate limit / timeout, kembalikan None
        log.warning("Gemini API call failed; falling back gracefully", exc_info=True)
        return None


async def parse_order_draft(user_message: str) -> dict:
    """
    Ubah pesan bebas menjadi draf order tervalidasi.
    TIDAK menulis ke database — hasil wajib dikonfirmasi user via tombol inline.
    """
    if not (user_message or "").strip():
        return {"ok": False, "fallback": True, "api_error": False, "reason": "Pesan kosong"}

    if not _get_api_key():
        return {"ok": False, "fallback": True, "api_error": True, "reason": "GEMINI_API_KEY belum diisi"}

    menu_list, menu_map = _get_live_menu_context()
    if not menu_list:
        return {"ok": False, "fallback": True, "api_error": False, "reason": "Menu kosong"}

    compact_menu = "\n".join(
        f"- ID:{m['id']} | {m['name']} ({m['category']}) | {m['price']} Riel"
        for m in menu_list
    )
    address_tiers = ", ".join(
        f"{addr} (min {min_amt:,} Riel)" for addr, min_amt in ADDRESS_MIN_ORDER.items()
    )

    system_prompt = f"""Kamu adalah parser pesanan kasir. Ekstrak pesanan dari teks pelanggan ke JSON.
Gunakan HANYA item_id dari daftar menu aktif berikut:
{compact_menu}

Daftar alamat dikenal: {', '.join(_KNOWN_ADDRESSES)} (atau tulis nama tempat lain jika disebutkan).
Aturan minimal order alamat: {address_tiers}; alamat lain default {DEFAULT_ADDRESS_MIN_ORDER:,} Riel.
Metode bayar valid: CASH atau ABA (default CASH jika tidak disebut).

Kembalikan JSON dengan skema persis:
{{
  "is_order_intent": boolean,
  "items": [{{"item_id": int, "qty": int, "note": string}}],
  "address": string,
  "payment_method": "CASH" | "ABA",
  "confidence_notes": string,
  "unmatched_text": string
}}"""

    parsed = await _call_gemini_json(system_prompt, user_message)
    if parsed is None:
        return {"ok": False, "fallback": True, "api_error": True, "reason": "API timeout atau error"}
    if not parsed.get("is_order_intent"):
        return {"ok": False, "fallback": True, "api_error": False, "reason": "Bukan intent order"}

    # ── Validasi Deterministik (Matematika & Aturan Bisnis Dikunci Python) ──
    validated_items = []
    subtotal = 0
    requires_mini_app = False

    raw_items = parsed.get("items")
    if not isinstance(raw_items, list):
        return {"ok": False, "fallback": True, "api_error": False, "reason": "Format item AI tidak valid"}

    for entry in raw_items:
        if not isinstance(entry, dict):
            continue
        raw_id = entry.get("item_id")
        raw_qty = entry.get("qty", 0)
        if isinstance(raw_id, bool) or isinstance(raw_qty, bool):
            continue
        try:
            item_id = int(raw_id)
            qty = int(raw_qty)
        except (TypeError, ValueError):
            continue

        if item_id in menu_map and 0 < qty <= 50:
            m = menu_map[item_id]
            if m.get("requires_modifiers"):
                requires_mini_app = True
            line_total = m["price"] * qty
            subtotal += line_total
            validated_items.append(
                {
                    "item_id": item_id,
                    "name": m["name"],
                    "qty": qty,
                    "unit_price": m["price"],
                    "line_total": line_total,
                    "note": str(entry.get("note") or "").strip(),
                }
            )

    if not validated_items:
        return {"ok": False, "fallback": True, "api_error": False, "reason": "Tidak ada item valid yang cocok"}

    address = _normalize_address(str(parsed.get("address") or ""))
    payment_method = parsed.get("payment_method") if parsed.get("payment_method") in ("CASH", "ABA") else "CASH"
    min_order = get_min_order_by_address(address) if address else 0
    shortfall = max(0, min_order - subtotal)

    return {
        "ok": True,
        "items": validated_items,
        "subtotal": subtotal,
        "address": address,
        "payment_method": payment_method,
        "min_order": min_order,
        "shortfall": shortfall,
        "requires_mini_app": requires_mini_app,
        "confidence_notes": str(parsed.get("confidence_notes") or "").strip(),
        "unmatched_text": str(parsed.get("unmatched_text") or "").strip(),
    }


def validate_readonly_sql(sql_query: str) -> tuple[bool, str]:
    """Validasi ketat agar hanya 1 statement SELECT read-only yang lolos."""
    cleaned = _strip_json_fences(sql_query or "").strip()
    cleaned = cleaned.rstrip(";").strip()
    if not cleaned:
        return False, ""
    if ";" in cleaned:
        return False, ""
    if not cleaned.upper().startswith("SELECT"):
        return False, ""
    if _FORBIDDEN_SQL_RE.search(cleaned):
        return False, ""
    return True, cleaned


def _open_readonly_conn() -> sqlite3.Connection:
    db_uri = f"{Path(db.DB_PATH).resolve().as_uri()}?mode=ro"
    conn = sqlite3.connect(db_uri, uri=True)
    conn.row_factory = sqlite3.Row
    return conn


async def ask_sales_insight(user_id: int, question: str) -> str:
    """
    Fitur analitik khusus Owner: ubah pertanyaan bisnis menjadi query SQL SELECT read-only,
    eksekusi pada koneksi SQLite read-only, lalu rangkum hasilnya.
    """
    if user_id != config.OWNER_ID:
        return "Fitur ini hanya tersedia untuk Owner."

    if not (question or "").strip():
        return "Cara pakai: /insight <pertanyaan bisnis>\nContoh: /insight total omzet ABA vs Cash 7 hari terakhir"

    schema_summary = """
    Tables (SQLite):
    - orders(id, user_id, username, full_name, status, payment_status, payment_method, subtotal, total, address, delivery_type, note, cancel_reason, created_at, paid_at)
      * status values: 'Diterima', 'Diproses', 'Siap', 'Selesai', 'Dibatalkan'
      * payment_status values: 'UNPAID', 'PAID'
      * payment_method values: 'CASH', 'ABA'
      * timestamps are UTC ISO strings (YYYY-MM-DD HH:MM:SS)
    - order_items(id, order_id, item_id, item_name, qty, unit_price, line_total, item_note)
    - menu_items(id, name, category, price, available)
    """

    sql_prompt = f"""Kamu adalah SQLite Data Analyst. Buat 1 query SELECT valid untuk menjawab pertanyaan owner.
Skema database:
{schema_summary}
Aturan wajib:
1. HANYA boleh 1 query SELECT. Dilarang mengubah data atau memakai titik koma ganda.
2. Kembalikan JSON: {{"sql": "SELECT ...", "explanation": "..."}}"""

    sql_plan = await _call_gemini_json(sql_prompt, question)
    if not sql_plan or not isinstance(sql_plan.get("sql"), str):
        return "Asisten AI sedang tidak tersedia. Gunakan command /omzet untuk laporan standar."

    is_safe, sql_query = validate_readonly_sql(sql_plan["sql"])
    if not is_safe:
        return "Query ditolak oleh guardrail keamanan (hanya operasi baca SELECT yang diizinkan)."

    # Eksekusi di koneksi SQLite Read-Only (URI mode=ro)
    ro_conn = None
    try:
        ro_conn = _open_readonly_conn()
        rows = [dict(r) for r in ro_conn.execute(sql_query).fetchall()[:30]]
    except Exception as e:
        return f"Gagal menjalankan query analitik: {e}"
    finally:
        if ro_conn is not None:
            ro_conn.close()

    summary_prompt = (
        "Rangkum hasil query database warung ini menjadi 3-4 poin analisis singkat, jelas, "
        "dan mudah dibaca di layar HP dalam bahasa Indonesia. Mata uang dalam Riel (៛). "
        'Kembalikan JSON: {"answer": "..."}'
    )
    final_res = await _call_gemini_json(
        summary_prompt,
        json.dumps({"question": question, "data": rows}, ensure_ascii=False),
    )
    if final_res and isinstance(final_res.get("answer"), str) and final_res["answer"].strip():
        return final_res["answer"].strip()

    if not rows:
        return "Tidak ada data yang cocok untuk pertanyaan tersebut."
    return f"Data ditemukan ({len(rows)} baris): {json.dumps(rows[:5], ensure_ascii=False)}"
