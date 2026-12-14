"""Flask API 服务

启动后浏览器打开 http://localhost:5566 即可使用。

【接口分组】
  /api/status      登录态与系统状态
  /api/login       触发 Playwright 登录
  /api/refresh     采集并刷新数据
  /api/inventory   取库存看板数据
  /api/mapping     SKU 映射增删查
  /api/events      预警事件
  /api/trend       在途趋势
"""
from __future__ import annotations

import re
import threading
from datetime import datetime

from flask import Flask, jsonify, request, send_from_directory

from . import analysis, auth, collector, delisted as delisted_mod, mapping, store
from .config import DATA_DIR, DEADLINE_LOOKBACK_DAYS, LOGIN_TARGETS, PORT, ROOT

app = Flask(__name__, static_folder=None)

# 缓存的最近一次采集结果（避免每次打开页面都重新拉全部接口）
_cache_lock = threading.Lock()
_cache: dict = {"rows": [], "summary": {}, "updated_at": None, "error": None}
_collecting = False


# ============ CORS（只给脚本用的小范围放行）============
#
# 【为什么需要】
#   1688 页面上的 Tampermonkey 脚本要改店小秘 SKU 映射，得调用本地这个服务的
#   /api/mapping。脚本运行在 air.1688.com 源下，请求 127.0.0.1:5566 属于跨域，
#   浏览器默认会拦掉（预检失败）。
#
# 【为什么只放行一部分】
#   全站开 CORS 等于让任意网页都能读写本地库存数据，风险太大。
#   这里只对「1688 域的脚本」放行 /api/mapping 与 /api/mapping/batch，
#   其他接口、其他来源一律不加 CORS 头。
_ALLOWED_ORIGIN_SUFFIX = ".1688.com"
_ALLOWED_CORS_PATHS = ("/api/mapping",)


@app.after_request
def _add_cors_for_script(resp):
    path = request.path or ""
    if not any(path == p or path.startswith(p + "/") for p in _ALLOWED_CORS_PATHS):
        return resp
    origin = request.headers.get("Origin") or ""
    # 只认 1688 的域名（含各级子域）
    if origin:
        host = origin.split("://")[-1].split(":")[0]
        if not (host == "1688.com" or host.endswith(_ALLOWED_ORIGIN_SUFFIX)):
            return resp
        resp.headers["Access-Control-Allow-Origin"] = origin
        resp.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
        resp.headers["Access-Control-Allow-Headers"] = "Content-Type"
        resp.headers["Access-Control-Max-Age"] = "600"
        resp.headers["Vary"] = "Origin"

        # ============ Private Network Access（关键，别删）============
        #
        # 【为什么必须加】
        #   1688 页面是公网 https，本服务在 127.0.0.1 —— 这属于
        #   「公网 → 私有网络」的降级访问。Chrome 会先发一个带
        #       Access-Control-Request-Private-Network: true
        #   的预检，并且要求响应里明确回
        #       Access-Control-Allow-Private-Network: true
        #   才肯放行真正的请求。
        #
        # 【不加会怎样】
        #   预检虽然返回 200、CORS 头也齐全，但浏览器仍然判定不允许，
        #   把这个请求直接掐断：开发者工具里是 net::ERR_FAILED，
        #   fetch 抛 TypeError: Failed to fetch。
        #   表现就是「双击能进编辑、能输入、回车也执行了 saveMapping，
        #   但请求根本没发出去，界面上只显示保存失败」，而且服务端日志
        #   里连一条 POST 都看不到 —— 极难排查。
        #
        # 【为什么放在 origin 判定之后】
        #   这个头同样是「给该来源的授权」，只应发给已通过校验的 1688 域，
        #   不能无条件吐给任何来源。
        if request.headers.get("Access-Control-Request-Private-Network"):
            resp.headers["Access-Control-Allow-Private-Network"] = "true"
    return resp



# ============ 页面 ============

@app.get("/")
def index():
    dist = ROOT / "frontend" / "dist"
    if (dist / "index.html").exists():
        return send_from_directory(dist, "index.html")
    return (
        "<h1>前端未构建</h1><p>请先执行 <code>cd frontend && pnpm build</code></p>",
        200,
    )


@app.get("/<path:path>")
def static_files(path: str):
    dist = ROOT / "frontend" / "dist"
    target = dist / path
    if target.exists():
        return send_from_directory(dist, path)
    # SPA 回退
    if (dist / "index.html").exists():
        return send_from_directory(dist, "index.html")
    return ("Not found", 404)


# ============ 状态 ============

@app.get("/api/status")
def api_status():
    # 【必须兜底】这个接口被前端每 30 秒轮询一次，用来判断登录态。
    # 一旦它抛异常，前端会把「请求失败」误判成「未登录」，
    # 于是弹出一堆「登录失效」提示（之前 500 就是这么造成的误报）。
    # 所以这里任何异常都吞掉，降级返回，绝不影响页面本身。
    try:
        login_state = auth.check_login_state()
    except Exception as exc:
        print(f"[warn] 检查登录态失败: {exc}")
        login_state = {
            k: {"name": v["name"], "logged_in": True, "missing": [], "cookie_count": 0}
            for k, v in LOGIN_TARGETS.items()
        }

    return jsonify(
        {
            "ok": True,
            "login": login_state,
            "cache": {
                "updated_at": _cache["updated_at"],
                "error": _cache["error"],
                "rowCount": len(_cache["rows"]),
            },
            "mappingCount": len(mapping.load_map()),
            "collecting": _collecting,
        }
    )


@app.post("/api/login")
def api_login():
    site = (request.json or {}).get("site", "1688")
    try:
        r = auth.login_with_playwright(site)
        return jsonify({"ok": r["ok"], "error": r.get("error"), "site": site})
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)}), 500


# ============ 采集 ============

def _do_collect() -> dict:
    """执行一次完整采集

    顺序很重要：
      1. 先拉 1688 在途 → 得到物流状态
      2. 拉店小秘占用状态 → 显示占用
      3. 拉店小秘已交运 → 自动核减在架库存（幂等，只扣一次）
      4. 合并出库存看板
    """
    from . import stock as stock_mod

    # ① 1688 订单 + 物流：读 Node 抓取的缓存
    #
    # 【为什么不在 Python 里直接调接口】
    #   1688 有风控，requests 直接调必然被拦：
    #     FAIL_SYS_USER_VALIDATE / RGV587（TLS 指纹不像浏览器）
    #   即使是真实浏览器，物流接口的参数格式也和订单接口不同
    #   （订单要 {serviceId,param} 包装，物流直接收 {orderIds}）。
    #
    #   所以 1688 抓取交给 scripts/fetch-ali.mjs：
    #   复用一个已登录的 1688 标签页，在页面内 fetch，结果落成
    #   data/ali-cache.json，后端这里直接读文件，毫秒级。
    #
    # 【失败要容错】1688 拿不到时不能让整页崩掉 —— 在途预警只依赖店小秘，
    # 所以这里把错误记进 warnings，流程继续往下走。
    ali_orders: list[dict] = []
    traces: dict[str, dict] = {}
    ali_error: str | None = None

    cached = collector.load_ali_cache()
    if cached:
        ali_orders, traces = cached
    else:
        # 没有缓存才尝试直连（大概率被风控拦，但留个兜底）
        ali_error = "1688 缓存不存在，尝试直连采集"
        print(f"[warn] {ali_error}")
        try:
            for page in range(1, 11):
                batch = collector.fetch_ali_orders(page=page, page_size=100)
                if not batch:
                    break
                ali_orders.extend(batch)
                if len(batch) < 100:
                    break
        except collector.NotLoggedInError as exc:
            ali_error = f"1688 采集失败：{exc}"
            print(f"[warn] {ali_error}")
        except Exception as exc:
            ali_error = f"1688 采集异常：{exc}"
            print(f"[warn] {ali_error}")

        order_ids = [o["orderId"] for o in ali_orders if o.get("orderId")]
        if order_ids:
            try:
                traces = collector.fetch_ali_traces(order_ids)
            except Exception as exc:
                print(f"[warn] 物流轨迹查询失败: {exc}")

    # 剔除「交易关闭 / 已退款」的订单
    # 【为什么在采集阶段就剔】这类单不该计入库存，且物流接口里可能残留
    # 「已签收」等旧状态，留着会误导。提前剔掉还能省下一批物流查询请求。
    closed_orders = [o for o in ali_orders if analysis.is_closed_order(o)]
    ali_orders = [o for o in ali_orders if not analysis.is_closed_order(o)]

    # ③ 店小秘订单（含签收时限）
    dxm_orders = collector.fetch_dxm_orders(max_orders=400)

    # ④ 店小秘占用状态（待审核/待处理/运单号申请/待打单）
    occupying: dict[str, dict] = {}
    occ_error = None
    try:
        occupying = collector.fetch_dxm_occupying()
    except collector.NotLoggedInError:
        raise
    except Exception as exc:
        occ_error = str(exc)

    # ⑤ 店小秘「发货成功」→ 扣减在架库存
    #    用订单粒度扣减，靠 shipped_deducted 表保证同一订单只扣一次
    #    【为什么用 fetch_dxm_shipped_success 而不是 fetch_dxm_by_state('shipped')】
    #    「已交运」是全集（1989 单），里面含平台回传未成功的包裹；
    #    用户在店小秘看到的「发货成功」才是真正发出去了（1988 单），
    #    看板扣减必须与后台这个口径一致。
    deducted: list[dict] = []
    ship_error = None
    try:
        shipped_orders = collector.fetch_dxm_shipped_success(max_orders=4000)
        deducted = stock_mod.auto_deduct_orders(shipped_orders)
    except collector.NotLoggedInError:
        raise
    except Exception as exc:
        ship_error = str(exc)

    # ⑥ 合并分析（在途 + 签收时限）
    rows = analysis.build_inventory(ali_orders, traces, dxm_orders)
    summary = analysis.summarize(rows)

    # ⑦ 库存台账（在架 + 占用 + 可用）
    stock_map = stock_mod.stock_by_sku()
    excluded = store.load_excluded()
    received_keys = stock_mod.load_received_keys()
    # 已下架 SKU（Temu 后台已删除）：只打标记，是否隐藏由接口层按参数决定
    delisted = delisted_mod.load_set()
    board_stats: dict = {}
    board = analysis.build_stock_board(
        rows, occupying, stock_map, excluded, received_keys,
        delisted_skus=delisted, stats=board_stats,
    )

    # 先整理本次采集的 SKU → OfferId，既写库也用于补全看板
    offer_map: dict[str, dict] = {}
    for o in ali_orders:
        for e in o.get("entries") or []:
            sku = e.get("skuId") or ""
            oid = e.get("offerId") or ""
            if sku and oid:
                offer_map[sku] = {
                    "offerId": oid,
                    "productName": e.get("productName") or "",
                    "imageUrl": e.get("imageUrl") or "",
                }

    _fill_offer_ids(board, extra=offer_map)
    s_summary = analysis.stock_summary(board)

    # ⑧ 退货提醒：1688 已签收、窗口临近、且在架还有货
    return_alerts: list[dict] = []
    return_error = None
    signed_orders: list[dict] = []
    try:
        sign_cache = stock_mod.get_sign_cache()
        signed_orders = collector.fetch_ali_signed_orders(
            max_orders=40, cached_sign_times=sign_cache
        )
        # 把本次新查到的签收时间写回缓存
        stock_mod.save_sign_cache(
            {o["orderId"]: o["signTime"] for o in signed_orders if o.get("signTime")}
        )
        return_alerts = analysis.build_return_alerts(
            signed_orders, stock_map, stock_mod.list_return_dismissed()
        )
    except collector.NotLoggedInError:
        raise
    except Exception as exc:
        return_error = str(exc)

    # ⑨ 落库（含占用快照，供重启后恢复）
    store.save_snapshot(rows, summary)
    store.save_occupying(occupying)

    # 保存 1688 SKU → OfferId（供商品列点击跳转详情页，也供重启后补全）
    store.save_offer_map(offer_map)
    new_events = store.save_events(rows)
    summary["newEvents"] = new_events

    return {
        "rows": rows,
        "summary": summary,
        "board": board,
        "stockSummary": s_summary,
        "returnAlerts": return_alerts,
        # 【必须留着原始签收数据】
        #   退货提醒 = 签收订单 + 当时的映射表 + 在架库存 三者算出来的。
        #   用户改了店小秘 SKU 后，提醒里的 dxmSku / 在架件数都要跟着变，
        #   但重新拉一次签收订单要请求 3 页订单 + 批量查物流（20 秒起）。
        #   把原始数据留在这里，重算时只重跑本地聚合，不碰外部接口。
        "signedOrders": signed_orders,
        "updated_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        # 实时采集完成，不再是快照数据
        "from_snapshot": False,
        "error": None,
        "warnings": [w for w in (occ_error, ship_error, return_error) if w],
        "deducted": deducted,
        "occupying": occupying,
        # 订单级 1688 物流轨迹：{orderId: trace}
        # 预警页要用它挑出「真正在途的那一单」来生成物流详情链接
        # （同一店小秘 SKU 常对应多张 1688 订单，不能随便取第一个）
        "traces": traces,
        "stats": {
            "aliOrders": len(ali_orders),
            "traces": len(traces),
            "dxmOrders": len(dxm_orders),
            "closedOrders": len(closed_orders),
            "occupyingSkus": len(occupying),
            "deductedCount": len(deducted),
        },
    }


def _is_temp_delisted(r: dict) -> bool:
    """是否为「暂时下架」商品（默认不进在架库存）

    【判定条件】缺店小秘 SKU 且 在途为 0

    【业务含义】
      没映射店小秘 SKU，说明这个 1688 商品在店小秘里没有对应记录；
      在途又是 0，说明近期没有新采购 —— 综合起来就是「暂时下架」：
      卖家不卖了，也不需要跟踪到货。

      这类行留在看板上只会制造噪音（用户要一条条去补 SKU），
      而实际上补了也没用，因为商品已经下架。

    【为什么不录入数据】
      它们在架、占用都是 0；待入库数量虽然存在，但商品已下架，
      这批货不会再销售，录进库存只会让库存数字虚高。
    """
    if not r.get("unmapped"):
        return False
    return int(r.get("inTransitQty") or 0) == 0


def _delisted_category(r: dict) -> str | None:
    """已下架 SKU 的处置分类（未下架返回 None）

    【三类处置，来自实际业务】
      pending   —— 还有在途 / 占用 / 待入库
                   货在路上或平台还有未交运订单，后续可能要退货或发货，
                   必须保留在看板上跟踪，不能藏。
      stockOnly —— 只剩在架库存
                   货已经在手上、不需要退货，只是不能再上架卖；
                   保留但打「已下架」标记，让人知道这是死库存。
      zero      —— 在途/占用/在架 全部归零
                   纯历史残留，看它没有任何意义，默认隐藏。
    """
    if not r.get("delisted"):
        return None
    if (
        int(r.get("inTransitQty") or 0) > 0
        or int(r.get("occupiedQty") or 0) > 0
        or int(r.get("signedQty") or 0) > 0
    ):
        return "pending"
    if int(r.get("inStockQty") or 0) > 0:
        return "stockOnly"
    return "zero"


def _apply_delisted_filter(payload: dict, show_delisted: bool) -> dict:
    """按「是否显示已下架」过滤看板，并重算汇总

    【隐藏规则】
      未下架                        → 始终显示
      已下架 + 有在途/占用/待入库    → 显示（后续要退货/发货）
      已下架 + 仅有在架库存          → 显示并标记（不需退货，但库存还在）
      已下架 + 全部归零              → 隐藏（纯历史残留）
      show_delisted=True            → 全部显示，包括已归零的

    【为什么在接口层过滤而不是采集时过滤】
      已下架名单随时可能更新（重新导入 Excel），
      采集要 20~30 秒，为了一次过滤重新采集不划算。
      缓存只保留一份完整看板（带 delisted 标记），
      接口层按查询参数视图化输出。
    """
    board = payload.get("board") or []
    cats: dict[str, int] = {"pending": 0, "stockOnly": 0, "zero": 0}
    shown: list[dict] = []
    # 「暂时下架」被排除的行数：缺店小秘 SKU 且在途为 0
    temp_delisted = 0

    for r in board:
        # 【排除暂时下架商品】
        # 缺店小秘 SKU 且在途为 0 → 商品已下架、不再补货，不录入看板。
        # 这类行在架/占用都是 0（receipts.dxm_sku 是 NOT NULL，未映射不可能有库存），
        # 所以排除它们不会丢掉任何真实库存。
        # 但勾选「显示已下架」时仍返回，方便核对那批「已签收待入库」的货。
        if _is_temp_delisted(r):
            temp_delisted += 1
            if not show_delisted:
                continue
            shown.append({**r, "tempDelisted": True})
            continue

        cat = _delisted_category(r)
        if cat is not None:
            cats[cat] += 1
        if cat == "zero" and not show_delisted:
            continue
        shown.append(r)

    out = dict(payload)
    out["board"] = shown
    s = analysis.stock_summary(shown)
    # 两个键都要覆盖：stockSummary 是内部命名，summary 是前端读取的字段
    out["stockSummary"] = s
    out["summary"] = s
    out["delisted"] = {
        "total": sum(cats.values()),
        # 因「全部归零」被隐藏的数量
        "hidden": 0 if show_delisted else cats["zero"],
        # 已下架但仍在跟踪：在途/占用/待入库
        "keptActive": cats["pending"],
        # 已下架但只剩在架库存：显示并标记，不需退货
        "stockOnly": cats["stockOnly"],
        "zero": cats["zero"],
        "showing": show_delisted,
        # 因「缺店小秘 SKU 且 在途=0」（暂时下架）被排除的行数
        "tempDelisted": temp_delisted,
    }
    return out


@app.post("/api/refresh")
def api_refresh():
    """同步采集（阻塞，适合手动点刷新）

    查询参数 delisted=1 时，已下架 SKU 也一起返回（用于核对）。
    """
    show_delisted = request.args.get("delisted") in ("1", "true", "yes")
    resp, status = _refresh_json()
    return jsonify(_apply_delisted_filter(resp, show_delisted)), status


def _run_ali_fetch() -> tuple[bool, str]:
    """抓取 1688 订单与物流（用独立浏览器 + 已保存的 cookie）

    【为什么要起浏览器】1688 有风控，requests 直连必被拦
      （RGV587 / TLS 指纹不像浏览器），只有页面内 fetch 才通。

    【为什么绝不连接用户的 Chrome】
      反复 connectOverCDP 会干扰用户正在用的页面，还会触发登录检测，
      导致会话级 cookie（店小秘 JSESSIONID）丢失 —— 这就是
      之前「登录频繁失效」的根因。
      现在只用 data/cookies.json 里已保存的凭证，
      起一个独立的 headless 浏览器，对用户浏览器零接触。
    """
    import os
    import subprocess
    from pathlib import Path

    root = Path(__file__).resolve().parent.parent
    script = root / "scripts" / "fetch-ali.mjs"
    if not script.exists():
        return False, f"抓取脚本不存在：{script}"

    # 脚本里 import 'playwright'，需要在有 node_modules 的目录运行
    cwd = root.parent
    try:
        proc = subprocess.run(
            ["node", str(script)],
            cwd=str(cwd),
            env=dict(os.environ),
            capture_output=True,
            text=True,
            timeout=180,
        )
    except FileNotFoundError:
        return False, "未找到 node 命令"
    except subprocess.TimeoutExpired:
        return False, "1688 抓取超时（180 秒）"

    out = (proc.stdout or "").strip()
    err = (proc.stderr or "").strip()
    if proc.returncode != 0:
        return False, (err or out or f"退出码 {proc.returncode}")[:200]
    return True, out[:200]


def _refresh_json() -> tuple[dict, int]:
    """执行采集并返回 (响应体, HTTP 状态码)

    【采集顺序】
      1. 先跑 Node 抓 1688（订单 + 物流），结果落 data/ali-cache.json
      2. 再跑 _do_collect() 读这份缓存 + 拉店小秘，算出看板

    这样「点刷新」= 真正采集两个站点；不点时接口只读缓存，不会发起外部请求。
    """
    global _collecting
    if _collecting:
        return {"ok": False, "error": "正在采集中，请稍候"}, 429
    _collecting = True
    try:
        # ① 抓 1688（失败不阻断：预警仍可用店小秘数据）
        ali_ok, ali_msg = _run_ali_fetch()
        if ali_ok:
            print(f"[info] 1688 抓取完成: {ali_msg}")
        else:
            print(f"[warn] 1688 抓取失败: {ali_msg}")

        r = _do_collect()
        # 把 1688 抓取结果作为警告透出给前端
        if not ali_ok:
            r.setdefault("warnings", [])
            r["warnings"] = list(r["warnings"]) + [f"1688 抓取失败：{ali_msg}"]

        with _cache_lock:
            _cache.update(r)
        return {"ok": True, **_cache}, 200
    except collector.NotLoggedInError as e:
        msg = str(e)
        with _cache_lock:
            _cache["error"] = msg
        return {"ok": False, "error": msg, "needLogin": True}, 401
    except Exception as e:
        msg = str(e)
        with _cache_lock:
            _cache["error"] = msg
        print(f"[error] 采集失败: {msg}")
        return {"ok": False, "error": msg}, 500
    finally:
        _collecting = False


@app.get("/api/inventory")
def api_inventory():
    """取库存数据：只读缓存，不触发采集

    【为什么不自动采集】采集要翻 10 页 1688 订单 + 逐单查物流，几十秒，
    而且 1688 有风控，频繁调用会被拦。
    约定：只有用户点「刷新数据」(`POST /api/refresh`) 时才采集。
    """
    if _cache["rows"]:
        return jsonify(
            {
                "ok": True,
                "rows": _cache["rows"],
                "summary": _cache["summary"],
                "updated_at": _cache["updated_at"],
                "error": _cache["error"],
            }
        )
    # 无缓存（首次启动且没有历史快照）：返回空列表，前端提示去点刷新
    return jsonify(
        {
            "ok": True,
            "rows": [],
            "summary": _cache.get("summary") or {},
            "updated_at": None,
            "error": None,
            "needRefresh": True,
        }
    )


@app.get("/api/pending")
def api_pending():
    """在途预警：店小秘【待审核 / 待处理 / 运单号申请 / 有货 / 缺货】的 SKU

    【五个状态对应接口真实值】
      paid          → 待审核
      approved      → 待处理
      processed     → 运单号申请
      allocated_has → 有货   （库位有货，可正常打单出库）
      allocated_out → 缺货   （库位没货，卡住等补货）

    【为什么「有货/缺货」不是「待打单」】
      「待打单」是店小秘页面上的父级分组标题，
      它下面才是 有货 / 缺货 两个真实状态（接口 state 值不同）。
      之前把 allocated_has 显示成「待打单」，漏了 allocated_out，
      导致缺货订单剩 3 天也不提醒 —— 而缺货最紧急：货没有，时限照走。

    返回：{ ok, items: [...], summary: { skuCount, qtyTotal, byState } }
    """
    show_delisted = request.args.get("delisted") in ("1", "true", "yes")

    # 【只读缓存，绝不主动采集】
    # 采集是重操作（店小秘 5 个分页 + 1688 最多 10 页订单 + 逐单查物流，几十秒），
    # 而且 1688 有风控，频繁调用会被拦。
    # 所以约定：只有用户点「刷新数据」时才采集，其余时候一律展示上次结果。
    pending_data = _cache.get("occupying") or {}
    updated_at = _cache.get("updated_at")
    if not pending_data:
        return (
            jsonify(
                {
                    "ok": True,
                    "items": [],
                    "updated_at": None,
                    "error": None,
                    "summary": {
                        "skuCount": 0,
                        "qtyTotal": 0,
                        "orderTotal": 0,
                        "byState": {},
                        "byStock": {},
                        "byLogistics": {},
                    },
                    "hasLogisticsData": False,
                    # 前端据此提示：点「刷新数据」才会去拉取
                    "needRefresh": True,
                }
            ),
        )

    # 已下架名单：只用来打标记，不做过滤
    #
    # 【为什么预警页不能过滤已下架商品】
    #   商品下架 ≠ 订单作废。已经卖出去的订单还压在待发环节，
    #   签收时限照样在走，超时会被平台处罚。
    #   已下架 + 有待发订单 = 最该盯的情况（不补货了，手上的货必须准时发完）。
    delisted_set = delisted_mod.load_set()
    mapping_ = mapping.load_map()
    ali_by_dxm: dict[str, list[str]] = {}
    for ali, dxm in mapping_.items():
        ali_by_dxm.setdefault(dxm, []).append(ali)

    # 1688 物流明细：{dxmSku: [ {aliSku, offerId, primaryOrderId, traceStatus, mailNo, orderIds}, ... ]}
    #
    # 【为什么要按 1688 SKU 拆开】
    #   一个店小秘 SKU 可能对应多个 1688 SKU（实测 37 个待发 SKU 里有 9 个如此），
    #   每个 1688 SKU 有自己独立的订单和物流。
    #   如果混在一起取一个「代表性」状态，就会出现：
    #     链接指向 A 商品的订单，状态却写着 B 商品的物流 —— 点进去对不上。
    #   所以每个 1688 SKU 各出一条明细，各自配对状态和链接。
    #
    # 【只读实时采集结果】快照没存订单号，从快照恢复的行点不进物流详情，
    #   与其给个打不开的假链接，不如让前端显示「未映射 / 无物流」。
    ali_logistics: dict[str, list[dict]] = {}
    # 排除名单是唯一真相：用户删掉的 1688 SKU 不显示，
    # 加回来的（从排除名单移除）立即恢复显示。
    excluded_now = store.load_excluded()
    for r in _cache.get("rows") or []:
        dxm = r.get("dxmSku") or ""
        if not dxm:
            continue
        details = r.get("aliDetails") or {}
        # aliDetails 保留全部明细（为了「删了再加回来」不丢物流数据），
        # 显示时按排除名单过滤，并按 aliSkus 的顺序输出（用户编辑顺序）。
        active = [a for a in (r.get("aliSkus") or []) if a not in excluded_now]
        bucket = ali_logistics.setdefault(dxm, [])
        if details:
            shown_keys = [a for a in active if a in details]
            # 只补「有明细但 aliSkus 里没有」的、且未被排除的
            shown_keys += [
                k
                for k in details
                if k not in shown_keys and k not in excluded_now
            ]
            for ali_sku in shown_keys:
                d = details.get(ali_sku) or {}
                statuses = d.get("orderStatus") or {}
                oids = d.get("orderIds") or []
                # 该 1688 SKU 内部挑「最未到位」的那一单
                primary = d.get("primaryOrderId") or ""
                if not primary and oids:
                    primary = sorted(
                        oids,
                        key=lambda o: (
                            0 if statuses.get(o) else 1,
                            analysis.status_rank(statuses.get(o) or ""),
                        ),
                    )[0]
                bucket.append(
                    {
                        "aliSku": ali_sku,
                        "offerId": d.get("offerId") or "",
                        "traceStatus": d.get("traceStatus") or "",
                        "mailNo": d.get("mailNo") or "",
                        "primaryOrderId": primary,
                        "orderIds": list(oids),
                        "orderCount": len(oids),
                    }
                )
        else:
            # 老结构兜底：没有 aliDetails 时按行级字段凑一条
            bucket.append(
                {
                    "aliSku": (r.get("aliSkus") or [""])[0],
                    "offerId": r.get("offerId") or "",
                    "traceStatus": r.get("traceStatus") or "",
                    "mailNo": r.get("mailNo") or "",
                    "primaryOrderId": r.get("primaryOrderId") or "",
                    "orderIds": list(r.get("aliOrderIds") or []),
                    "orderCount": len(r.get("aliOrderIds") or []),
                }
            )

    has_logistics_data = bool(ali_logistics)

    items: list[dict] = []
    by_state: dict[str, int] = {}
    by_stock: dict[str, int] = {}
    by_logistics: dict[str, int] = {}
    for sku, v in pending_data.items():
        qty = int(v.get("qty") or 0)
        if qty <= 0:
            continue
        is_delisted = sku in delisted_set
        state_map = v.get("byState") or {}
        for st, q in state_map.items():
            by_state[st] = by_state.get(st, 0) + int(q or 0)
        stock_map = v.get("byStock") or {}
        for sk, q in stock_map.items():
            by_stock[sk] = by_stock.get(sk, 0) + int(q or 0)

        # 该店小秘 SKU 下每个 1688 SKU 各一条明细（状态/链接互不串）
        ali_details = ali_logistics.get(sku) or []
        # 列表里展示「最未到位」的那个状态（用户最该关注的那批货）
        worst_status = ""
        if ali_details:
            worst = min(
                ali_details,
                key=lambda d: analysis.status_rank(d.get("traceStatus") or ""),
            )
            worst_status = worst.get("traceStatus") or ""
            if worst_status:
                by_logistics[worst_status] = by_logistics.get(worst_status, 0) + 1

        items.append(
            {
                "dxmSku": sku,
                "aliSkus": ali_by_dxm.get(sku, []),
                "productName": v.get("name") or "",
                "specText": v.get("spec") or "",
                "imageUrl": v.get("image") or "",
                "qty": qty,
                "byState": state_map,
                "byStock": stock_map,
                "states": v.get("states") or list(state_map.keys()),
                "orders": v.get("orders") or [],
                "orderCount": len(v.get("orders") or []),
                "deadline": v.get("deadline") or "",
                "delisted": is_delisted,
                # 【按 1688 SKU 分开的物流明细】
                # 每个元素对应一个 1688 SKU，自带状态、运单号、在途订单号，
                # 前端每个 1688 SKU 单独渲染一条链接，避免状态与链接错配。
                "aliDetails": ali_details,
                # 兼容字段：行级最未到位的状态（列表汇总用）
                "traceStatus": worst_status,
            }
        )

    # 紧急的排前面：有签收时限的按时间升序，其次按件数多的
    items.sort(
        key=lambda r: (
            r["deadline"] or "9999",
            -r["qty"],
        )
    )

    return jsonify(
        {
            "ok": True,
            "items": items,
            "updated_at": updated_at,
            "error": None,
            "summary": {
                "skuCount": len(items),
                "qtyTotal": sum(int(r["qty"]) for r in items),
                "orderTotal": sum(int(r["orderCount"]) for r in items),
                "byState": by_state,
                "byStock": by_stock,
                "byLogistics": by_logistics,
            },
            # false 表示还没采集过 1688，物流列会是空的需要先点「刷新数据」
            "hasLogisticsData": has_logistics_data,
        }
    )


# ============ 在架库存 ============

@app.get("/api/stock")
def api_stock():
    """库存看板：在途 + 在架 + 占用 + 可用

    查询参数 delisted=1 时，已下架（Temu 后台已删除）的 SKU 也一起返回。
    默认隐藏，避免这些不会再补货的商品制造负库存噪音。
    """
    show_delisted = request.args.get("delisted") in ("1", "true", "yes")
    if _cache.get("board"):
        return jsonify(
            _apply_delisted_filter(
                {
                    "ok": True,
                    "board": _cache["board"],
                    "summary": _cache.get("stockSummary", {}),
                    "updated_at": _cache["updated_at"],
                    "error": _cache["error"],
                    "warnings": _cache.get("warnings", []),
                    # true 表示当前展示的是服务重启前保存的快照，建议点刷新拉最新
                    "fromSnapshot": bool(_cache.get("from_snapshot")),
                },
                show_delisted,
            )
        )
    # 只读缓存：不自动采集（采集只在 POST /api/refresh 时进行）
    return jsonify(
        _apply_delisted_filter(
            {
                "ok": True,
                "board": [],
                "summary": {},
                "updated_at": None,
                "error": None,
                "warnings": [],
                "fromSnapshot": False,
                "needRefresh": True,
            },
            show_delisted,
        )
    )


@app.post("/api/stock/receive")
def api_stock_receive():
    """确认入库：把在途商品转为在架库存

    请求体：
      { dxmSku, aliSkus: [], expectedQty, receivedQty, productName, specText,
        imageUrl, aliOrderIds, remark }
    """
    from . import stock as stock_mod

    data = request.json or {}
    dxm = str(data.get("dxmSku") or "").strip()
    ali_skus = data.get("aliSkus") or []
    try:
        received = int(data.get("receivedQty") or 0)
    except (TypeError, ValueError):
        return jsonify({"ok": False, "error": "实收数量必须是数字"}), 400

    if not dxm and not ali_skus:
        return jsonify({"ok": False, "error": "缺少店小秘 SKU 或 1688 SKU"}), 400
    if received < 0:
        return jsonify({"ok": False, "error": "实收数量不能为负"}), 400

    # 未映射的 SKU 不入库（没有店小秘 SKU 无法记账）
    if not dxm:
        return (
            jsonify({"ok": False, "error": "该商品还没有映射店小秘 SKU，请先在「SKU 映射」里补充"}),
            400,
        )

    payload = {
        "dxmSku": dxm,
        "aliSkus": ali_skus,
        "productName": data.get("productName") or "",
        "specText": data.get("specText") or "",
        "imageUrl": data.get("imageUrl") or "",
        "expectedQty": int(data.get("expectedQty") or 0),
        "receivedQty": received,
        "aliOrderIds": data.get("aliOrderIds") or [],
        "remark": data.get("remark") or "",
    }
    rid = stock_mod.create_receipt(payload)

    # 入库后立刻刷新缓存中的库存数字（不重新采集，快很多）
    _refresh_stock_cache()

    return jsonify({"ok": True, "receiptId": rid, "receivedQty": received})


@app.get("/api/stock/receipts")
def api_stock_receipts():
    from . import stock as stock_mod

    limit = int(request.args.get("limit", 200))
    sku = request.args.get("sku", "")
    return jsonify({"ok": True, "items": stock_mod.list_receipts(limit, sku)})


@app.delete("/api/stock/receipts/<int:rid>")
def api_stock_receipt_delete(rid: int):
    from . import stock as stock_mod

    ok = stock_mod.delete_receipt(rid)
    if ok:
        _refresh_stock_cache()
    return jsonify({"ok": ok})


@app.get("/api/stock/deducted")
def api_stock_deducted():
    from . import stock as stock_mod

    limit = int(request.args.get("limit", 200))
    return jsonify({"ok": True, "items": stock_mod.list_deducted(limit)})


@app.get("/api/stock/lookup")
def api_stock_lookup():
    """按店小秘 SKU 查库存快照（编辑映射时用来确认这个 SKU 有多少在架）

    【为什么需要这个接口】
      编辑 SKU 映射时，用户最怕「改完发现改错了」。
      如果在输入框旁边直接显示该 SKU 当前的入库/在架件数，
      一眼就能判断新填的 SKU 是不是自己想找的那个。

    返回：
      { ok, found, dxmSku, inStock, receivedTotal, shippedTotal,
        occupied, available, inTransit, productName, specText,
        imageUrl, receiptCount, lastReceiptAt }
    """
    from . import stock as stock_mod

    sku = (request.args.get("sku") or "").strip()
    if not sku:
        return jsonify({"ok": False, "error": "缺少 sku 参数"}), 400

    # 库存台账（入库 - 发货成功核减）
    stock_map = stock_mod.stock_by_sku()
    st = stock_map.get(sku)

    # 占用：从缓存里取（没有缓存就返回 0，不触发采集）
    occ: dict = {}
    try:
        occ = (_cache.get("occupying") or {}).get(sku) or {}
    except Exception:
        occ = {}

    # 在途：从看板行里取（同一 SKU 可能有多个 1688 商品行，需累加）
    in_transit = 0
    signed = 0
    for r in _cache.get("board") or []:
        if r.get("dxmSku") == sku:
            in_transit += int(r.get("inTransitQty") or 0)
            signed += int(r.get("signedQty") or 0)

    if not st and not occ and not in_transit:
        return jsonify(
            {
                "ok": True,
                "found": False,
                "dxmSku": sku,
                "inStock": 0,
                "receivedTotal": 0,
                "shippedTotal": 0,
                "occupied": 0,
                "available": 0,
                "inTransit": 0,
                "signed": 0,
                "productName": "",
                "specText": "",
                "imageUrl": "",
                "receiptCount": 0,
                "lastReceiptAt": "",
            }
        )

    st = st or {}
    in_stock = int(st.get("inStock") or 0)
    occupied = int(occ.get("qty") or 0)
    return jsonify(
        {
            "ok": True,
            "found": True,
            "dxmSku": sku,
            "inStock": in_stock,
            "receivedTotal": int(st.get("receivedTotal") or 0),
            "shippedTotal": int(st.get("shippedTotal") or 0),
            "occupied": occupied,
            "available": in_stock - occupied,
            "inTransit": in_transit,
            "signed": signed,
            "productName": st.get("productName") or occ.get("name") or "",
            "specText": st.get("specText") or occ.get("spec") or "",
            "imageUrl": st.get("imageUrl") or occ.get("image") or "",
            "receiptCount": int(st.get("receiptCount") or 0),
            "lastReceiptAt": st.get("lastReceiptAt") or "",
        }
    )


@app.post("/api/stock/adjust")
def api_stock_adjust():
    """直接修改某个 SKU 的「在架」件数

    请求体：{ dxmSku, qty, remark }
      dxmSku —— 店小秘 SKU
      qty    —— 想设成的在架件数（>=0）
      remark —— 可选备注（记录为什么改）

    【为什么不直接改 receipts 里那条入库单】
      在架是「入库累计 − 发货累计」算出来的。硬插入一条入库单会污染
      入库台账：入库件数、批次、渠道统计全被带偏，事后也分不清哪条是
      真入库、哪条是人工凑数。
      所以调整量单独存 stock_adjust，最终在架 = 计算值 + 调整量。
      原始台账始终真实，调整随时可撤销。
    """
    from . import stock as stock_mod

    data = request.get_json(silent=True) or {}
    sku = str(data.get("dxmSku") or "").strip()
    if not sku:
        return jsonify({"ok": False, "error": "缺少 dxmSku"}), 400

    try:
        qty = int(data.get("qty"))
    except (TypeError, ValueError):
        return jsonify({"ok": False, "error": "qty 必须是整数"}), 400

    if qty < 0:
        return jsonify({"ok": False, "error": "在架件数不能为负"}), 400
    if qty > 999999:
        return jsonify({"ok": False, "error": "件数过大，请检查"}), 400

    remark = str(data.get("remark") or "").strip()[:200]
    result = stock_mod.set_adjust(sku, qty, remark)

    # 调整后立即重算看板，让数字当场变过来（不重新采集外部接口）
    _rebuild_board()

    return jsonify({"ok": True, **result})


@app.post("/api/stock/adjust/clear")
def api_stock_adjust_clear():
    """撤销人工调整，回到系统算出来的在架值"""
    from . import stock as stock_mod

    data = request.get_json(silent=True) or {}
    sku = str(data.get("dxmSku") or "").strip()
    if not sku:
        return jsonify({"ok": False, "error": "缺少 dxmSku"}), 400

    removed = stock_mod.clear_adjust(sku)
    _rebuild_board()
    return jsonify({"ok": True, "cleared": removed, "dxmSku": sku})


@app.get("/api/stock/adjust")
def api_stock_adjust_list():
    """所有被人工调整过的 SKU（供界面标记「手工改过」）"""
    from . import stock as stock_mod

    items = stock_mod.list_adjust()
    return jsonify({"ok": True, "items": items, "count": len(items)})


# ============ 退货提醒 ============

@app.get("/api/stock/return-alerts")
def api_return_alerts():
    """退货提醒：1688 已签收、窗口剩 ≤1 天、在架仍有货"""
    if _cache.get("board"):
        return jsonify(
            {
                "ok": True,
                "items": _cache.get("returnAlerts", []),
                "updated_at": _cache["updated_at"],
            }
        )
    # 只读缓存：不自动采集（采集只在 POST /api/refresh 时进行）
    return jsonify({"ok": True, "items": [], "updated_at": None, "needRefresh": True})


@app.post("/api/stock/return-alerts/dismiss")
def api_return_dismiss():
    """处置一条退货提醒

    请求体：{ orderId, dxmSku, action: 'applied'|'ignored' }
      applied = 已申请退货
      ignored = 不复退货（货能卖掉/留着自己用）
    """
    from . import stock as stock_mod

    data = request.json or {}
    oid = str(data.get("orderId") or "").strip()
    action = str(data.get("action") or "").strip()
    if not oid:
        return jsonify({"ok": False, "error": "缺少 orderId"}), 400
    if action not in ("applied", "ignored"):
        return jsonify({"ok": False, "error": "action 必须是 applied 或 ignored"}), 400
    stock_mod.dismiss_return(oid, str(data.get("dxmSku") or ""), action)
    with _cache_lock:
        _cache["returnAlerts"] = [
            a for a in _cache.get("returnAlerts", []) if a.get("orderId") != oid
        ]
    return jsonify({"ok": True, "action": action})


@app.post("/api/stock/return-alerts/undo")
def api_return_undo():
    """撤销处置，让提醒重新出现"""
    from . import stock as stock_mod

    data = request.json or {}
    oid = str(data.get("orderId") or "").strip()
    if not oid:
        return jsonify({"ok": False, "error": "缺少 orderId"}), 400
    stock_mod.undismiss_return(oid)
    return jsonify({"ok": True})


def _refresh_stock_cache() -> None:
    """入库/删除后重算库存看板（用缓存里的在途数据，不重新请求接口）"""
    # 与 _rebuild_board 逻辑一致：用最新映射重新解析 SKU
    _rebuild_board()


# ============ 已下架名单 ============

@app.get("/api/delisted")
def api_delisted_list():
    """已下架名单概览（导入状态 + 明细）"""
    m = delisted_mod.meta()
    items = delisted_mod.list_all(limit=int(request.args.get("limit", 500)))
    return jsonify(
        {
            "ok": True,
            "count": len(delisted_mod.load_set()),
            "source": m.get("source", ""),
            "importedAt": m.get("imported_at", ""),
            "defaultFile": str(delisted_mod.DEFAULT_EXCEL),
            "items": items,
        }
    )


@app.post("/api/delisted/import")
def api_delisted_import():
    """重新导入已下架名单

    请求体可选：{ path: "自定义 xlsx 路径" }
    默认读 ~/Desktop/temu/商品基础信息-已下架.xlsx
    """
    data = request.get_json(silent=True) or {}
    r = delisted_mod.import_from_excel(data.get("path") or None)
    if not r.get("ok"):
        return jsonify(r), 400
    # 名单变了，看板需要重新打标记（不重新采集，秒级完成）
    _rebuild_board()
    return jsonify(r)


@app.get("/api/delisted/check")
def api_delisted_check():
    """检查源文件是否有更新（前端用于提示重新导入）"""
    p = delisted_mod.DEFAULT_EXCEL
    m = delisted_mod.meta()
    exists = p.exists()
    stale = False
    if exists:
        try:
            stale = p.stat().st_mtime > float(m.get("mtime") or 0)
        except Exception:
            stale = False
    return jsonify(
        {
            "ok": True,
            "exists": exists,
            "path": str(p),
            "importedAt": m.get("imported_at", ""),
            "stale": stale,
            "count": len(delisted_mod.load_set()),
        }
    )


# ============ 映射 ============

@app.get("/api/mapping")
def api_mapping_list():
    m = mapping.load_map()
    dismissed = mapping.load_dismissed()
    items = [{"aliSku": k, "dxmSku": v} for k, v in sorted(m.items())]
    return jsonify({"ok": True, "items": items, "count": len(items),
                    "dismissed": sorted(dismissed)})


@app.post("/api/mapping/move-group")
def api_mapping_move_group():
    """把一个店小秘 SKU 名下的全部 1688 SKU 整体改到另一个店小秘 SKU。

    请求体：{ fromDxm, toDxm }
      fromDxm —— 改之前的店小秘 SKU（这一行的当前值）
      toDxm   —— 改成的新店小秘 SKU

    【为什么需要这个接口，而不是复用 /api/mapping/batch】
      batch 接口信任前端传来的 aliSkus 列表。但那个列表来自看板缓存，
      可能不完整（比如缓存是几分钟前的、或某次重算只带了一部分）。
      实测踩过：某组实际 5 个 1688 SKU，前端只传了 4 个，
      结果剩下那 1 个还挂在旧店小秘 SKU 上，库存就被拆成了两半。

      这里改成「以服务端的映射表为准」：前端只告诉我要从哪个组改到哪个组，
      具体有哪些 1688 SKU 由后端自己查。前端漏传也不会漏改。

    【语义边界 —— 只动这一组】
      只影响 fromDxm 名下的 SKU。其他店小秘 SKU 的映射一条都不碰。
      这正是用户要的：同组一起变，异组不受影响。
    """
    data = request.get_json(silent=True) or {}
    from_dxm = str(data.get("fromDxm") or "").strip()
    to_dxm = str(data.get("toDxm") or "").strip()

    if not from_dxm or not to_dxm:
        return jsonify({"ok": False, "error": "fromDxm 和 toDxm 都不能为空"}), 400
    if not re.match(r"^\d{8,20}$", to_dxm):
        return jsonify({"ok": False, "error": "店小秘 SKU 格式不对（应为 8~20 位数字）"}), 400
    if from_dxm == to_dxm:
        return jsonify({"ok": True, "moved": [], "count": 0, "unchanged": True})

    # ① 以映射表为准，查出这一组的全部 1688 SKU
    targets = mapping.lookup_ali_list(from_dxm)
    if not targets:
        return jsonify({
            "ok": False,
            "error": f"映射表里找不到 {from_dxm} 名下的 1688 SKU（看板可能已过期，请刷新页面）",
        }), 409

    # ② 逐个改到新店小秘 SKU，并解除可能存在的黑名单
    for a in targets:
        store.unexclude_ali_sku(a)
        mapping.set_mapping(a, to_dxm)

    _rebuild_board()
    print(f"[mapping] 整组迁移 {from_dxm} → {to_dxm}，共 {len(targets)} 个 1688 SKU")
    return jsonify({"ok": True, "moved": targets, "count": len(targets)})


@app.post("/api/mapping")
def api_mapping_set():
    data = request.json or {}
    ali = str(data.get("aliSku") or "").strip()
    dxm = str(data.get("dxmSku") or "").strip()
    if not ali or not dxm:
        return jsonify({"ok": False, "error": "两个 SKU 都不能为空"}), 400
    if len(dxm) < 5:
        return jsonify({"ok": False, "error": "店小秘 SKU 格式不对"}), 400
    mapping.set_mapping(ali, dxm, data.get("meta"))
    return jsonify({"ok": True})


@app.delete("/api/mapping/<ali_sku>")
def api_mapping_delete(ali_sku: str):
    """删除映射，并加入排除列表

    【为什么还要拉黑】只删映射不够：该 1688 SKU 的在途订单还在，
    下次采集重算时 build_stock_board 会从在途数据里把它捡回来。
    拉黑后重算会跳过它，用户的删除才算真正生效。
    """
    dxm = mapping.lookup_dxm(ali_sku)
    mapping.delete_mapping(ali_sku)
    store.exclude_ali_sku(ali_sku, dxm)
    _rebuild_board()
    return jsonify({"ok": True})


@app.post("/api/mapping/batch")
def api_mapping_batch():
    """批量设置某行的映射（一个店小秘 SKU ↔ 多个 1688 SKU）

    请求体：{ dxmSku, aliSkus: [], removeAliSkus: [] }
      aliSkus       —— 要保留/新建的 1688 SKU
      removeAliSkus —— 要删除并拉黑的 1688 SKU

    【为什么要批量】前端逐条删会触发多次重算，慢且容易看到中间态。
    """
    data = request.json or {}
    dxm = str(data.get("dxmSku") or "").strip()
    keep = [str(a).strip() for a in (data.get("aliSkus") or []) if str(a).strip()]
    remove = [
        str(a).strip() for a in (data.get("removeAliSkus") or []) if str(a).strip()
    ]

    if not dxm:
        return jsonify({"ok": False, "error": "店小秘 SKU 不能为空"}), 400

    # ① 删除并拉黑
    for a in remove:
        mapping.delete_mapping(a)
        store.exclude_ali_sku(a, dxm)

    # ② 建立/更新保留的映射（同时解除黑名单）
    for a in keep:
        store.unexclude_ali_sku(a)
        mapping.set_mapping(a, dxm)

    # ③ 一次性重算
    _rebuild_board()
    return jsonify(
        {"ok": True, "kept": len(keep), "removed": len(remove)}
    )


@app.post("/api/mapping/unexclude")
def api_mapping_unexclude():
    """撤销排除（让该 SKU 重新参与看板）"""
    data = request.json or {}
    ali = str(data.get("aliSku") or "").strip()
    if not ali:
        return jsonify({"ok": False, "error": "缺少 aliSku"}), 400
    store.unexclude_ali_sku(ali)
    _rebuild_board()
    return jsonify({"ok": True})


@app.get("/api/mapping/excluded")
def api_mapping_excluded():
    return jsonify({"ok": True, "items": store.list_excluded()})


@app.post("/api/mapping/dismiss")
def api_mapping_dismiss():
    data = request.json or {}
    ali = str(data.get("aliSku") or "").strip()
    if not ali:
        return jsonify({"ok": False, "error": "缺少 aliSku"}), 400
    if data.get("undo"):
        mapping.undismiss(ali)
    else:
        mapping.dismiss(ali)
    return jsonify({"ok": True})


@app.post("/api/mapping/import")
def api_mapping_import():
    data = request.json or {}
    pairs = data.get("pairs") or []
    # 重新建立映射时自动解除黑名单
    for p in pairs:
        ali = str(p.get("aliSku") or "").strip()
        if ali:
            store.unexclude_ali_sku(ali)
    n = mapping.import_map(pairs)
    # 映射变更会影响库存归属（1688SKU → 店小秘SKU），重算看板
    if n:
        _rebuild_board()
    return jsonify({"ok": True, "imported": n})


def _resync_rows(rows: list[dict]) -> list[dict]:
    """按【最新的映射表】重新解析，并按店小秘 SKU 合并行

    【为什么必须做】
      快照里存的是采集当时的映射结果（dxm_sku）。
      用户后来改了映射、删了某个 1688 SKU，快照不会自动更新。
      直接用旧快照就会出现「删了还在」「改了不生效」「两边不同步」。

    【为什么要合并行】
      采集时两个 1688 SKU 可能分属两行（当时映射不同或都没映射）。
      用户在界面上把 A 改到 B 所在店小秘 SKU 下后，
      它们必须合并成一行，否则库存页和预警页会各看到一半。

    【aliDetails 只保留不过滤】
      这里不剔除被排除的 SKU —— 剔除只在显示层做。
      否则用户「删除 → 又加回来」时，物流明细已经被丢弃，再也拿不回来。

    处理内容：
      1. dxmSku      —— 按最新映射表重新解析
      2. aliSkus     —— 剔除排除项；无映射的行用店小秘 SKU 反查补全
      3. aliDetails  —— 合并所有 1688 SKU 的明细（不过滤，保留原始数据）
      4. 同店小秘 SKU 的多行合并为一行（件数相加、明细 union）
    """
    excluded = store.load_excluded()
    merged: dict[str, dict] = {}
    order: list[str] = []

    for r in rows:
        # 用于解析店小秘 SKU 的候选（已剔除排除项）
        cand = [a for a in (r.get("aliSkus") or []) if a not in excluded]
        # 明细保留全部，便于用户「删了再加回来」时不丢物流数据
        detail_map = dict(r.get("aliDetails") or {})

        # 【按最新映射把这一行拆开，不要整行塞给第一个 SKU 的映射】
        #   踩过的坑：缓存行里 [SKU1, SKU2] 原本都属于店小秘 A。
        #   用户把 SKU1 改到 B 之后，如果只取「第一个能查到映射的」当 dxm，
        #   就会得到 dxm=B，但 aliSkus 仍是 [SKU1, SKU2] ——
        #   SKU2 明明还属于 A，却被拖进了 B 那一行。
        #   表现就是「我只改了一个 SKU，另一个也跟着变了」。
        #
        #   正确做法：按每个 SKU 自己的映射分组，属于 A 的留在 A，属于 B 的去 B。
        groups: dict[str, list[str]] = {}
        for a in cand:
            d = mapping.lookup_dxm(a) or ""
            groups.setdefault(d, []).append(a)

        # 没有任何 1688 SKU 的行（纯占用行）：沿用原来的店小秘 SKU
        if not groups:
            groups = {r.get("dxmSku") or "": []}

        for dxm, ali_skus in groups.items():
            # 【反向补全】映射表里有、但缓存行里还没有的 SKU 也要带上。
            #   采集时和现在之间可能新增了映射，不补就会发现「映射加了但看不到」。
            if dxm:
                for a in mapping.lookup_ali_list(dxm):
                    if a not in excluded and a not in ali_skus:
                        ali_skus.append(a)

            key = dxm or f"__unmapped__{(ali_skus or [''])[0]}"

            if key not in merged:
                merged[key] = {
                    **r,
                    "dxmSku": dxm,
                    "aliSkus": list(ali_skus),
                    "aliDetails": dict(detail_map),
                }
                order.append(key)
                continue

            # 合并到已有行
            cur = merged[key]
            for a in ali_skus:
                if a not in cur["aliSkus"]:
                    cur["aliSkus"].append(a)
            cur["aliDetails"].update(detail_map)
            cur["inTransitQty"] = int(cur.get("inTransitQty") or 0) + int(
                r.get("inTransitQty") or 0
            )
            cur["receivedQty"] = int(cur.get("receivedQty") or 0) + int(
                r.get("receivedQty") or 0
            )
            for oid in r.get("aliOrderIds") or []:
                if oid not in cur.setdefault("aliOrderIds", []):
                    cur["aliOrderIds"].append(oid)
            cur.setdefault("orderStatus", {}).update(r.get("orderStatus") or {})
            # 状态取「最未到位」的那个
            if analysis.status_rank(r.get("traceStatus") or "") < analysis.status_rank(
                cur.get("traceStatus") or ""
            ):
                cur["traceStatus"] = r.get("traceStatus") or ""
                cur["mailNo"] = r.get("mailNo") or cur.get("mailNo") or ""

    return [merged[k] for k in order]


def _rebuild_board() -> None:
    """映射变更后重算库存看板（用缓存里的在途数据，不重新请求外部接口）

    【关键】不能直接复用 _cache["rows"] 里的 dxmSku —— 那是采集当时的映射结果快照。
    必须用 rows 里的 aliSkus 重新查一次映射表，否则新增/删除的映射不会生效。
    """
    try:
        rows = _cache.get("rows") or []
        if not rows:
            return
        from . import stock as stock_mod

        fresh = _resync_rows(rows)

        occupying = _cache.get("occupying") or {}
        stock_map = stock_mod.stock_by_sku()
        excluded = store.load_excluded()
        received_keys = stock_mod.load_received_keys()
        board = analysis.build_stock_board(
            fresh, occupying, stock_map, excluded, received_keys,
            delisted_skus=delisted_mod.load_set(),
        )
        _fill_offer_ids(board)
        with _cache_lock:
            _cache["rows"] = fresh
            _cache["board"] = board
            _cache["stockSummary"] = analysis.stock_summary(board)

        # 【退货提醒也要跟着重算】
        #   提醒里带 店小秘 SKU 和在架件数，两个都依赖映射表。
        #   改了映射却不重算，界面上就会一直显示旧 SKU / 旧件数
        #   —— 用户会以为"改了没用"。
        #
        #   这里复用采集时存下的 signedOrders（原始签收订单），
        #   只重跑本地聚合，不重新请求 1688（否则每次改 SKU 都要等 20 秒）。
        signed_orders = _cache.get("signedOrders") or []
        if signed_orders:
            with _cache_lock:
                _cache["returnAlerts"] = analysis.build_return_alerts(
                    signed_orders, stock_map, stock_mod.list_return_dismissed()
                )
    except Exception as exc:
        print(f"[warn] 重算库存看板失败: {exc}")


# ============ 事件与趋势 ============

@app.get("/api/events")
def api_events():
    limit = int(request.args.get("limit", 200))
    return jsonify({"ok": True, "items": store.list_events(limit)})


@app.get("/api/trend")
def api_trend():
    days = int(request.args.get("days", 30))
    return jsonify({"ok": True, "items": store.trend(days)})


@app.get("/api/snapshots")
def api_snapshots():
    limit = int(request.args.get("limit", 50))
    return jsonify({"ok": True, "items": store.list_snapshots(limit)})


def _fill_offer_ids(
    board: list[dict], extra: dict[str, dict] | None = None
) -> None:
    """给看板每行补上 offerId（1688 商品详情页跳转必需）

    优先级：
      1. 该行在途数据里已有的 offerId（最准，来自当前订单）
      2. 本次采集到的 SKU → OfferId（extra）
      3. 数据库缓存（历史订单积累的）

    为什么需要多层：纯占用行（只有店小秘订单、1688 侧无在途）拿不到 offerId，
    但用户仍希望点商品名能跳到 1688 详情页核对。
    """
    try:
        detail = store.load_offer_detail()
        extra_map = extra or {}
        if not detail and not extra_map:
            return
        for r in board:
            alis = r.get("aliSkus") or []
            # 补 offerId
            if not r.get("offerId"):
                for a in alis:
                    info = extra_map.get(a) or detail.get(a)
                    if info and info.get("offerId"):
                        r["offerId"] = info["offerId"]
                        break
            # 补商品名/图片（纯占用行常缺）
            if not r.get("productName"):
                for a in alis:
                    info = extra_map.get(a) or detail.get(a)
                    if info and info.get("productName"):
                        r["productName"] = info["productName"]
                        break
            if not r.get("imageUrl"):
                for a in alis:
                    info = extra_map.get(a) or detail.get(a)
                    if info and info.get("imageUrl"):
                        r["imageUrl"] = info["imageUrl"]
                        break
    except Exception as exc:
        print(f"[warn] 补全 offerId 失败: {exc}")


def _restore_from_snapshot() -> bool:
    """服务启动时从最近一次采集快照恢复看板

    【为什么需要】
      采集很慢（20~30 秒），重启服务后如果只靠实时采集，
      用户打开页面会看到空白等待。
      用上次的快照先渲染出来，用户能立刻看到数据（标注数据时间），
      点「刷新」再拉最新的。

    返回是否成功恢复
    """
    try:
        rows, snap = store.latest_snapshot_rows()
        if not rows or not snap:
            return False

        from . import stock as stock_mod

        # 【关键】快照里存的是采集当时的映射，用户之后改过映射/删过 SKU 都不会同步。
        # 恢复时先按最新映射表和排除名单重新解析一遍，
        # 否则会出现「删掉的 1688 SKU 重启后又冒出来」「改过的映射不生效」。
        rows = _resync_rows(rows)

        # 占用数据同样从库里恢复，否则重启后占用会显示 0
        occupying = store.load_occupying()
        stock_map = stock_mod.stock_by_sku()
        excluded = store.load_excluded()
        received_keys = stock_mod.load_received_keys()
        board = analysis.build_stock_board(
            rows, occupying, stock_map, excluded, received_keys,
            delisted_skus=delisted_mod.load_set(),
        )
        _fill_offer_ids(board)
        summary = analysis.stock_summary(board)

        with _cache_lock:
            _cache["rows"] = rows
            _cache["board"] = board
            _cache["stockSummary"] = summary
            _cache["summary"] = analysis.summarize(rows)
            _cache["updated_at"] = snap.get("created_at")
            _cache["from_snapshot"] = True
            _cache["occupying"] = occupying
            _cache["error"] = None
        print(f"  已从快照恢复看板（数据时间 {snap.get('created_at')}）")
        return True
    except Exception as exc:
        print(f"[warn] 快照恢复失败: {exc}")
        return False


def serve() -> None:
    store.init_db()
    store.init_occupy()
    store.init_offer()
    store.init_excluded()
    # SKU 映射：首次运行时把内置种子铺到 data/sku_map.json
    # 【为什么必须有】data/ 被 gitignore 排除，全新克隆的仓库没有映射表，
    # 不播种的话所有商品都显示「未映射」，核心功能不可用。
    mapping.init()
    from . import stock as stock_mod
    stock_mod.init()
    stock_mod.init_return()
    # 已下架名单：初始化表；若桌面导出文件比上次导入新，自动重新导入
    delisted_mod.init()
    imported = delisted_mod.auto_import_if_stale()
    if imported and imported.get("ok"):
        print(f"  已导入已下架名单：{imported['count']} 个 SKU")

    # 启动即恢复上次数据，避免用户打开页面看到空白
    restored = _restore_from_snapshot()

    print(f"\n  熊大库存看板已启动： http://localhost:{PORT}")
    if restored:
        print("  已加载上次数据，点「刷新」可拉取最新\n")
    else:
        print("  首次启动，打开页面会自动采集（约 20~30 秒）\n")

    app.run(host="127.0.0.1", port=PORT, debug=False, threaded=True)
