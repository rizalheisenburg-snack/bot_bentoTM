"""Dev server — jalankan untuk test localhost tanpa bot Telegram."""
import asyncio
from aiohttp import web
from config import BOT_TOKEN, OWNER_ID, PORT
from db import get_conn, init_db
from get_initdata import generate_init_data
from seed_menu import add_missing_menu_items, backfill_menu_images, seed_menu, seed_nasi_campur_modifiers
from server import AccessLogger, routes


async def _dev_initdata(request: web.Request) -> web.Response:
    role = request.query.get("role", "customer")
    if role == "owner":
        uid, first_name, username = OWNER_ID, "Local Owner", "local_owner"
    else:
        uid, first_name, username = 111, "Local Customer", "local_customer"
    init_data = generate_init_data(BOT_TOKEN, uid, first_name=first_name, username=username)
    return web.json_response({"ok": True, "initData": init_data, "role": role, "user_id": uid})


@web.middleware
async def _no_cache_middleware(request: web.Request, handler):
    resp = await handler(request)
    if request.path == "/" or request.path.endswith((".html", ".js", ".css")):
        resp.headers["Cache-Control"] = "no-store"
    return resp


async def main():
    init_db()
    with get_conn() as conn:
        if conn.execute("SELECT COUNT(*) FROM menu_items").fetchone()[0] == 0:
            seed_menu(conn)
        seed_nasi_campur_modifiers(conn)
        add_missing_menu_items(conn)
        backfill_menu_images(conn)
    app = web.Application(middlewares=[_no_cache_middleware])
    app["bot"] = None
    app.router.add_get("/dev/initdata", _dev_initdata)
    app.add_routes(routes)
    runner = web.AppRunner(app, access_log_class=AccessLogger)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", PORT)
    await site.start()
    print(f"Server jalan di http://127.0.0.1:{PORT}")
    await asyncio.Event().wait()

if __name__ == "__main__":
    asyncio.run(main())
