"""数据采集器：1688 订单/物流 + 店小秘订单

【接口调用原理】
  1688 的 mtop 接口需要 sign，算法已通过实测反推：
    sign = md5(token + '&' + t + '&' + appKey + '&' + data)
    token 来自 _m_h5_tk cookie 的前半段（用 _ 分割取 [0]）
  拿到 sign 后就能脱离浏览器直接请求。

【店小秘】
  普通表单 POST，只需 JSESSIONID cookie。

【为什么都放在这里而不是拆成两个文件】
  两个采集器的调用方式（重试、超时、错误处理）几乎一致，
  放在一起便于统一维护；业务解析逻辑各自独立。
"""
from __future__ import annotations

import hashlib
import json
import time
import urllib.parse
from typing import Any

import requests

from .auth import cookie_dict, cookie_header

# ============ 1688 mtop ============

MTOP_APP_KEY = "12574478"
MTOP_BASE = "https://h5api.m.1688.com/h5"

_UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36"
)


def load_ali_cache() -> tuple[list[dict], dict[str, dict]] | None:
    """读取 1688 抓取缓存（由 scripts/fetch-ali.mjs 生成）

    返回 (订单列表, {orderId: 最新轨迹})，没有缓存返回 None。

    【为什么要走缓存】
      1688 有风控，requests 直连必被拦（RGV587/TLS 指纹）。
      只有真实浏览器页面里 fetch 才通，而这只能由 Node 侧做。
      所以抓取和采集分开：Node 抓完落文件，这里读文件。
    """
    import os
    from pathlib import Path

    p = Path(__file__).resolve().parent.parent / "data" / "ali-cache.json"
    if not p.exists():
        return None
    # 缓存超过 30 分钟就当过期，避免用陈旧数据算出错误的在途
    try:
        if time.time() - p.stat().st_mtime > 30 * 60:
            return None
        raw = json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        return None
    orders = raw.get("orders") or []
    traces = raw.get("traces") or {}
    if not orders:
        return None
    return orders, traces

# 浏览器抓取器（在页面内发请求，绕过 1688 风控）
# 【为什么要共享】每次连 CDP 要 1~2 秒，一次采集要翻 10 页，
# 共享一个实例能把整个采集过程压到只连一次。
_browser_fetcher = None


def set_browser_fetcher(fetcher) -> None:
    """设置/清空当前采集使用的浏览器抓取器"""
    global _browser_fetcher
    _browser_fetcher = fetcher


class NotLoggedInError(Exception):
    """登录态失效，需要用户重新登录"""


def _mtop_token() -> str:
    tk = cookie_dict("1688").get("_m_h5_tk", "")
    return tk.split("_")[0] if tk else ""


def _save_set_cookies(resp: requests.Response) -> list[tuple[str, str]]:
    """把响应里的 Set-Cookie 写回本地 cookie 文件

    1688 的 `_m_h5_tk` 每隔一段时间会轮换，服务端通过 Set-Cookie 下发新的。
    不保存下来下次请求又会用旧 token 失败。

    返回 [(name, value)]，供调用方判断 token 是否被刷新。
    """
    updates: list[tuple[str, str]] = []
    for k, v in resp.cookies.items():
        if k in ("_m_h5_tk", "_m_h5_tk_enc", "cookie2", "cookie17", "sgcookie"):
            updates.append((k, v))
    if not updates:
        return updates

    try:
        from .config import COOKIE_PATH

        data = json.loads(COOKIE_PATH.read_text(encoding="utf-8"))
        ali = data.get("1688", [])
        upd_map = dict(updates)
        for c in ali:
            if c.get("name") in upd_map:
                c["value"] = upd_map.pop(c["name"])
        # 新增的 cookie
        for name, val in upd_map.items():
            ali.append(
                {
                    "name": name,
                    "value": val,
                    "domain": ".1688.com",
                    "path": "/",
                }
            )
        data["1688"] = ali
        COOKIE_PATH.write_text(
            json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8"
        )
    except Exception as exc:
        print(f"[warn] 保存 Set-Cookie 失败: {exc}")
    return updates


def _mtop_call(api: str, version: str, data_obj: dict[str, Any]) -> dict[str, Any]:
    """通用 mtop 调用（带令牌过期自动重试）

    【为什么需要重试】
      1688 的 `_m_h5_tk` 有效期只有 8 小时左右。
      过期后接口返回 FAIL_SYS_TOKEN_EXOIRED，但同时会在 Set-Cookie 里
      下发一个新的 `_m_h5_tk`。用新 token 重新签名请求一次就能成功，
      不需要用户重新登录。
    """
    token = _mtop_token()
    if not token:
        raise NotLoggedInError("1688 登录态失效（缺少 _m_h5_tk），请重新登录")

    last_error = ""
    for attempt in range(2):
        t = str(int(time.time() * 1000))
        data = json.dumps(data_obj, separators=(",", ":"), ensure_ascii=False)
        sign = hashlib.md5(
            f"{token}&{t}&{MTOP_APP_KEY}&{data}".encode()
        ).hexdigest()

        params = {
            "jsv": "2.7.4",
            "appKey": MTOP_APP_KEY,
            "t": t,
            "sign": sign,
            "api": api,
            "v": version,
            "type": "originaljson",
            "dataType": "json",
        }
        url = f"{MTOP_BASE}/{api.lower()}/{version}/?" + urllib.parse.urlencode(
            params
        )

        resp = requests.post(
            url,
            data={"data": data},
            headers={
                "Cookie": cookie_header("1688"),
                "Content-Type": "application/x-www-form-urlencoded",
                "User-Agent": _UA,
                "Referer": "https://air.1688.com/",
                "Origin": "https://air.1688.com",
            },
            timeout=25,
        )
        resp.raise_for_status()

        # 先尝试保存 Set-Cookie（可能含新的 _m_h5_tk）
        updates = _save_set_cookies(resp)

        body = resp.json()
        ret = body.get("ret", [])
        ret_text = " ".join(str(r) for r in ret).upper()

        token_expired = "TOKEN_EXOIRED" in ret_text or "TOKEN_EXPIRED" in ret_text

        # 令牌过期：若服务端下发了新 token，换新 token 重试一次
        if token_expired and attempt == 0:
            new_token = _mtop_token()
            if new_token and new_token != token:
                print("[info] 1688 令牌已自动刷新，重试请求")
                token = new_token
                continue
            last_error = "令牌过期且未获取到新令牌"

        # 需要重新登录的几种情况
        auth_markers = ("SESSION", "FAIL_SYS_USER_VALIDATE")
        if token_expired or any(m in ret_text for m in auth_markers):
            raise NotLoggedInError(
                last_error
                or "1688 登录态已过期（令牌失效），请点右上角「1688 采购」重新登录"
            )

        if not any(str(r).startswith("SUCCESS") for r in ret):
            raise RuntimeError(f"1688 接口失败: {ret}")
        return body

    raise NotLoggedInError(
        "1688 登录态已过期（令牌刷新失败），请重新登录"
    )


def fetch_ali_orders(page: int = 1, page_size: int = 100, status: str = "") -> list[dict]:
    """拉取 1688 买家订单列表

    【优先走浏览器】1688 有风控，requests 直接用会被拦
    （FAIL_SYS_USER_VALIDATE / RGV587，TLS 指纹不像浏览器）。
    所以如果当前有浏览器抓取器，就在已登录页面里发请求。
    没有时才回退到 requests（可能失败）。
    """
    param = {"tradeStatus": status, "page": page, "pageSize": page_size}

    if _browser_fetcher is not None:
        body = _browser_fetcher.mtop(
            "OrderListDataLineService.buyerOrderList", param
        )
        return _parse_ali_orders(body)

    body = _mtop_call(
        "mtop.1688.trading.dataline.service",
        "1.0",
        {
            "serviceId": "OrderListDataLineService.buyerOrderList",
            "param": json.dumps(param, separators=(",", ":")),
        },
    )
    return _parse_ali_orders(body)


def _parse_ali_orders(body: dict) -> list[dict]:
    """把 1688 订单接口返回解析成内部结构"""
    d = body.get("data", {})
    if isinstance(d, str):
        d = json.loads(d)
    inner = d.get("data", {}).get("result")
    if isinstance(inner, str):
        inner = json.loads(inner)
    if not inner:
        return []

    out: list[dict] = []
    for o in inner.get("data", {}).get("data", []) or []:
        entries = []
        for e in o.get("orderEntries") or []:
            qty_obj = e.get("quantity") or {}
            qty = qty_obj.get("realAmount") or 0
            if not qty:
                try:
                    qty = int(qty_obj.get("calAmount") or 0)
                except (TypeError, ValueError):
                    qty = 0
            spec = " ".join(
                f"{s.get('specName')}: {s.get('specValue')}"
                for s in (e.get("specInfo", {}) or {}).get("specItems", []) or []
                if s.get("specName") and s.get("specValue")
            )
            entries.append(
                {
                    "entryId": str(e.get("entryId") or ""),
                    "skuId": str(e.get("skuId") or ""),
                    "offerId": str(e.get("sourceId") or ""),
                    "productName": e.get("productName") or "",
                    "quantity": int(qty),
                    "specText": spec,
                    "imageUrl": e.get("mainSummImageUrl") or "",
                }
            )
        out.append(
            {
                "orderId": str(o.get("id") or ""),
                "status": o.get("status") or "",
                "statusLabel": o.get("statusLabel") or "",
                "createTime": o.get("gmtCreate") or "",
                "sellerName": (o.get("sellerInfo") or {}).get("companyName")
                or (o.get("sellerInfo") or {}).get("loginId", ""),
                "entries": entries,
            }
        )
    return out


def fetch_ali_traces(order_ids: list[str]) -> dict[str, dict]:
    """批量查物流轨迹，返回 {orderId: 最新trace}

    与订单列表一样优先走浏览器（1688 风控拦 requests）。
    """
    result: dict[str, dict] = {}
    BATCH = 100
    for i in range(0, len(order_ids), BATCH):
        chunk = order_ids[i : i + BATCH]
        try:
            if _browser_fetcher is not None:
                body = _browser_fetcher.mtop(
                    "MtopLgtTraceService.queryTrace",
                    {"orderIds": ",".join(chunk)},
                )
            else:
                body = _mtop_call(
                    "mtop.1688.MtopLgtTraceService.queryTrace",
                    "1.0",
                    {"orderIds": ",".join(chunk)},
                )
            payload = body.get("data", {})
            # 结构：{ result: [...] }，没有 data 包裹
            lst = payload.get("result") or payload.get("data", {}).get("result") or []
            for item in lst:
                oid = str(item.get("orderId") or "")
                traces = item.get("trace") or []
                if oid and traces:
                    result[oid] = traces[-1]
        except NotLoggedInError:
            raise
        except Exception as exc:  # 单批失败不影响整体
            print(f"[warn] 物流查询失败 {chunk[:2]}...: {exc}")
        if i + BATCH < len(order_ids):
            time.sleep(0.7)
    return result


# ============ 店小秘 ============

DXM_HOST = "https://www.dianxiaomi.com"

# 店小秘订单状态链（实测值，已对照页面标签核对）
#
#   待审核 paid → 待处理 approved → 运单号申请 processed
#       → [待打单] 有货 allocated_has / 缺货 allocated_out
#       → 已交运 shipped
#
#   ⚠ 「待打单」是页面上的父级分组标题，不是订单状态本身。
#     它下面有两个真实状态：有货、缺货 —— 这才是接口里的 state 值。
#
# 【这五种状态统一算「占用」和「在途待发」】
#   待审核 + 待处理 + 运单号申请 + 有货 + 缺货
#
#   关于「缺货」：不是仓库没采购，而是货已经在 1688 下单买了、还没到仓，
#   打包时暂时没有实物。所以它同样占着库存额度
#   （可用 = 在架 − 占用，这批货迟早要进来再发出去），
#   也必须出现在在途预警里 —— 缺货反而最紧急，签收时限照样在走。
DXM_STATE_PENDING = [
    "paid",
    "approved",
    "processed",
    "allocated_has",
    "allocated_out",
]
# 占用库存 = 在途待发（同一套状态，语义上一个是"占着库存"、一个是"要盯时限"）
DXM_STATE_OCCUPY = DXM_STATE_PENDING
DXM_STATE_SHIPPED = "shipped"

DXM_STATE_NAMES = {
    "paid": "待审核",
    "approved": "待处理",
    "processed": "运单号申请",
    "allocated_has": "有货",
    "allocated_out": "缺货",
    "shipped": "已交运",
    "refound": "已退款",
    "voided": "已搁置",
}

# 店小秘列表接口的完整参数模板
# 【为什么必须传全套】实测该接口对缺省参数敏感：少传 state 会返回全部，
# 少传 isVoided 会把已搁置单混进来。照搬网页真实请求是最稳的做法。
_DXM_BODY = (
    "pageNo={page}&pageSize={size}&shopId=-1&state={state}&platform=&isSearch=0"
    "&searchType=orderId&authId=-1&startTime=&endTime=&country=&orderField=order_pay_time"
    "&isVoided=0&isRemoved=0&ruleId=-1&sysRule=&applyType=&applyStatus=&printJh=-1"
    "&printMd=-1&commitPlatform=&productStatus=&jhComment=-1&storageId=0&isOversea=-1"
    "&isFree=0&isBatch=0&history=&custom=-1&timeOut=0&refundStatus=0&buyerAccount="
    "&forbiddenStatus=-1&forbiddenReason=0&behindTrack=-1&orderId=&axios_cancelToken=true"
)


def _dxm_session() -> requests.Session:
    sess = requests.Session()
    sess.headers.update(
        {
            "Cookie": cookie_header("dianxiaomi"),
            "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
            "X-Requested-With": "XMLHttpRequest",
            "User-Agent": _UA,
        }
    )
    return sess


def _dxm_page(
    sess: requests.Session,
    state: str,
    page_no: int = 1,
    page_size: int = 100,
    extra: dict[str, str] | None = None,
) -> dict:
    """调店小秘订单列表接口

    extra: 额外参数覆盖（例如 {"commitPlatform": "success"} 用于只取发货成功）
    """
    body = _DXM_BODY.format(page=page_no, size=page_size, state=state)
    if extra:
        from urllib.parse import parse_qsl, urlencode

        params = dict(parse_qsl(body, keep_blank_values=True))
        params.update(extra)
        body = urlencode(params)
    r = sess.post(f"{DXM_HOST}/api/package/list.json", data=body, timeout=30)
    r.raise_for_status()
    j = r.json()
    if j.get("code") != 0:
        raise NotLoggedInError("店小秘登录态失效，请重新登录")
    return j.get("data", {}).get("page", {}) or {}


def _normalize_dxm_order(o: dict) -> dict:
    """把店小秘原始订单转成内部结构"""
    items = []
    for it in o.get("productList") or []:
        # isStockOut: 0=库位有货(可打单), 1=库位没货(缺货)
        # 这是「有货/缺货」的真正判据：同一订单里可能部分商品有货、部分缺货
        raw_stock_out = it.get("isStockOut")
        is_stock_out = None
        if raw_stock_out is not None:
            try:
                is_stock_out = int(raw_stock_out) == 1
            except (TypeError, ValueError):
                is_stock_out = None

        items.append(
            {
                "sku": str(it.get("productSubSku") or it.get("productSku") or "").strip(),
                "spu": str(it.get("productSku") or "").strip(),
                "name": it.get("productName") or "",
                "quantity": int(it.get("quantity") or 0),
                "spec": _parse_dxm_spec(it),
                "image": it.get("productImg") or it.get("oriProductImg") or "",
                # True=缺货, False=有货, None=该状态不涉及库存判断
                "outOfStock": is_stock_out,
            }
        )
    st = o.get("orderState") or ""
    return {
        "orderId": o.get("orderId") or "",
        "packageNumber": o.get("packageNumber") or "",
        "platform": o.get("platform") or "",
        "buyerName": o.get("buyerName") or "",
        "buyerCountry": o.get("buyerCountry") or "",
        "orderState": st,
        "stateName": DXM_STATE_NAMES.get(st, st),
        "orderCreateTimeStr": o.get("orderCreateTimeStr") or "",
        "shippedTimeStr": o.get("shippedTimeStr") or "",
        # 签收时限：倒计时基准
        "latestDeliveryDate": o.get("latestDeliveryDateStr") or "",
        "items": items,
    }


def fetch_dxm_by_state(
    state: str, max_orders: int = 500, extra: dict[str, str] | None = None
) -> list[dict]:
    """按指定状态拉取店小秘订单（用于计算占用库存）

    extra: 额外参数覆盖，例如 {"commitPlatform": "success"} 只取发货成功
    """
    sess = _dxm_session()
    first = _dxm_page(sess, state, 1, 100, extra=extra)
    total = first.get("totalSize", 0) or 0
    if not total:
        return []

    PAGE_SIZE = 100
    raw: list[dict] = []
    page = 1
    total_page = first.get("totalPage", 1) or 1
    while page <= total_page and len(raw) < max_orders:
        p = (
            first
            if page == 1
            else _dxm_page(sess, state, page, PAGE_SIZE, extra=extra)
        )
        lst = p.get("list", []) or []
        if not lst:
            break
        raw.extend(lst)
        page += 1
    return [_normalize_dxm_order(o) for o in raw]


def fetch_dxm_occupying(states: list[str] | None = None) -> dict[str, dict]:
    """汇总店小秘待发商品：按 SKU 累加件数

    【两个口径共用这一个函数，靠 states 参数区分】
      占用库存：DXM_STATE_OCCUPY（不含缺货）
        缺货意味着仓库根本没这批货，不该从「可用」里扣。
      在途预警：DXM_STATE_PENDING（含缺货）
        缺货订单同样卡在待发环节，而且更紧急，必须提醒。

    返回 {dxmSku: {
            qty: 件数,
            byState: {状态名: 件数},
            byStock: {"有货": n, "缺货": n},
            orders: [订单号],
            name / spec / image: 商品信息,
            deadline: 最紧的签收时限,
            states: [涉及的状态列表],
          }}
    """
    use_states = states if states is not None else DXM_STATE_OCCUPY
    result: dict[str, dict] = {}
    for state in use_states:
        try:
            orders = fetch_dxm_by_state(state)
        except NotLoggedInError:
            raise
        except Exception as exc:
            print(f"[warn] 拉取 {state} 失败: {exc}")
            continue
        for o in orders:
            for it in o["items"]:
                sku = it["sku"]
                if not sku:
                    continue
                cur = result.setdefault(
                    sku,
                    {
                        "qty": 0,
                        "byState": {},
                        "byStock": {},
                        "orders": [],
                        "name": "",
                        "spec": "",
                        "image": "",
                        "deadline": "",
                        "states": [],
                    },
                )
                cur["qty"] += it["quantity"]
                name = o["stateName"]
                cur["byState"][name] = cur["byState"].get(name, 0) + it["quantity"]
                if o["orderId"] not in cur["orders"]:
                    cur["orders"].append(o["orderId"])
                if name not in cur["states"]:
                    cur["states"].append(name)

                # 有货/缺货：取自商品项的 isStockOut
                # 同一订单可能部分商品有货、部分缺货，所以按商品项统计
                stock = it.get("outOfStock")
                if stock is True:
                    cur["byStock"]["缺货"] = cur["byStock"].get("缺货", 0) + it["quantity"]
                elif stock is False:
                    cur["byStock"]["有货"] = cur["byStock"].get("有货", 0) + it["quantity"]

                # 商品信息：第一次遇到时记下来（同一 SKU 的名字都一样）
                if not cur["name"] and it.get("name"):
                    cur["name"] = it["name"]
                if not cur["spec"] and it.get("spec"):
                    cur["spec"] = it["spec"]
                if not cur["image"] and it.get("image"):
                    cur["image"] = it["image"]

                # 签收时限取最紧的一个（越早越紧急）
                dl = o.get("latestDeliveryDate") or ""
                if dl and (not cur["deadline"] or dl < cur["deadline"]):
                    cur["deadline"] = dl
    return result


def fetch_dxm_pending() -> dict[str, dict]:
    """在途预警数据：待审核 + 待处理 + 运单号申请 + 待打单 + 缺货

    与 fetch_dxm_occupying 的区别只在统计范围多了「缺货」。
    """
    return fetch_dxm_occupying(DXM_STATE_PENDING)


# 「发货成功」= 已交运（state=shipped）+ 平台已回传成功（commitPlatform=success）
# 【为什么必须加这个参数】只传 state=shipped 拿到的是「已交运」全集，
# 其中夹杂平台回传失败/未确认的包裹（实测 1988 单发货成功 / 1989 单已交运）。
# 用户在店小秘后台看到的是「发货成功」这个口径，看板核减必须与之对齐。
DXM_SHIPPED_SUCCESS_EXTRA = {"commitPlatform": "success"}


def fetch_dxm_shipped_success(max_orders: int = 4000) -> list[dict]:
    """拉取「发货成功」订单原始明细（state=shipped + commitPlatform=success）

    返回订单列表而非按 SKU 汇总，因为核减需要按「订单 + SKU」粒度落库
    （shipped_deducted 表带 UNIQUE(dxm_sku, order_id) 幂等键）。
    """
    return fetch_dxm_by_state(
        DXM_STATE_SHIPPED, max_orders=max_orders, extra=DXM_SHIPPED_SUCCESS_EXTRA
    )


import re as _re

# 运单号前缀 → 快递公司
# 实测前缀规律：43x/46x→韵达，77x→申通，79x→中通，8xxx→中通，YT→韵达，JT→极兔
_CARRIER_RULES: list[tuple[str, str, str]] = [
    (r"^YT", "YUNDA", "韵达快递"),
    (r"^JT", "JTSD", "极兔速递"),
    (r"^SF", "SF", "顺丰速运"),
    (r"^JD", "JD", "京东物流"),
    (r"^43\d{12,}$", "YUNDA", "韵达快递"),
    (r"^46\d{12,}$", "YUNDA", "韵达快递"),
    (r"^77\d{12,}$", "STO", "申通快递"),
    (r"^79\d{10,}$", "ZTO", "中通快递"),
    (r"^8\d{11,}$", "ZTO", "中通快递"),
    (r"^1\d{14,}$", "YTO", "圆通速递"),
]

# 猜不到时的兜底顺序：实测接口对 cpCode 校验不严，
# 传错也能返回轨迹（返回体里的 cpName 才是真实的），所以按常见度依次试。
_CARRIER_FALLBACK: list[tuple[str, str]] = [
    ("YUNDA", "韵达快递"),
    ("STO", "申通快递"),
    ("ZTO", "中通快递"),
    ("YTO", "圆通速递"),
    ("JTSD", "极兔速递"),
    ("SF", "顺丰速运"),
    ("JD", "京东物流"),
]


def guess_carrier(mail_no: str) -> tuple[str, str]:
    """从运单号推断快递公司代码与名称"""
    if not mail_no:
        return "", ""
    for pattern, code, name in _CARRIER_RULES:
        if _re.search(pattern, mail_no):
            return code, name
    return "", ""


def _query_trace_detail(
    order_id: str, logistics_id: str, mail_no: str, cp_code: str, cp_name: str
) -> dict:
    """调轨迹详情接口，返回 logisticsTraceDetail"""
    body = _mtop_call(
        "mtop.1688.LogisticsTraceRenderMTopService.queryTraceWithRender",
        "1.0",
        {
            "tradeSourceType": "",
            "queryInvoiceLogistics": False,
            "traceSource": "",
            "logisticsId": logistics_id,
            "mailNo": mail_no,
            "cpCode": cp_code or "",
            "cpName": cp_name or "",
            "tradeId": order_id,
            "customizationScene": "",
        },
    )
    raw = body.get("data")
    if isinstance(raw, str):
        raw = json.loads(raw)
    model = (raw or {}).get("model") or {}
    return model.get("logisticsTraceDetail") or {}


def _extract_sign_time(detail: dict) -> str | None:
    """从轨迹详情里抽签收时间：优先 SIGN 节点，兜底取整体已签收时的最后节点"""
    for day in detail.get("groupTracesIndex") or []:
        for node in (detail.get("groupTracesMap") or {}).get(day) or []:
            st = node.get("status") or node.get("simplifiedStatus") or ""
            desc = node.get("simplifiedStatusDesc") or ""
            if st == "SIGN" or "签收" in desc:
                t = node.get("acceptTimeString") or node.get("actionTime")
                if t:
                    return str(t)[:19]

    if detail.get("currentStatus") == "SIGN":
        days = detail.get("groupTracesIndex") or []
        if days:
            nodes = (detail.get("groupTracesMap") or {}).get(days[0]) or []
            if nodes:
                t = nodes[-1].get("acceptTimeString")
                if t:
                    return str(t)[:19]
    return None


def fetch_ali_sign_time(
    order_id: str, logistics_id: str, mail_no: str, cp_code: str, cp_name: str
) -> str | None:
    """查询单个订单的精确签收时间

    【为什么要单独调这个接口】
      订单列表只有 createTime，物流轨迹列表只有状态文字，都不含签收精确时间。
      必须调 queryTraceWithRender 拿完整轨迹节点，
      其中 status=SIGN 的节点 acceptTimeString 就是签收时间。

    【cpCode 必须传】
      实测不传 cpCode 会直接返回 succeed=false、轨迹为空。
      但传错不会失败（接口返回体里的 cpName 才是真实快递公司），
      所以策略是：先按运单号猜，猜不到就按常见度依次试。

    【成本】
      一个订单一次请求，较重。调用方需按订单号缓存。
    """
    if not logistics_id or not mail_no:
        return None

    # ① 按运单号猜测
    if not cp_code:
        cp_code, cp_name = guess_carrier(mail_no)

    tried: set[str] = set()
    # ② 先试猜测的，再按兜底顺序
    candidates: list[tuple[str, str]] = []
    if cp_code:
        candidates.append((cp_code, cp_name))
    candidates.extend(_CARRIER_FALLBACK)

    for code, name in candidates:
        if not code or code in tried:
            continue
        tried.add(code)
        try:
            detail = _query_trace_detail(
                order_id, logistics_id, mail_no, code, name
            )
            if not detail:
                continue
            t = _extract_sign_time(detail)
            if t:
                return t
        except Exception as exc:
            print(f"[warn] 查签收时间失败 {order_id}/{code}: {str(exc)[:50]}")
        # 最多试 3 个，避免一单打太多请求
        if len(tried) >= 3:
            break
    return None


def fetch_ali_signed_orders(
    max_orders: int = 40, cached_sign_times: dict[str, str] | None = None
) -> list[dict]:
    """拉取「已签收」的 1688 订单，并补上精确签收时间

    cached_sign_times: {orderId: 签收时间}，已有的不再重复请求
    返回 [{orderId, signTime, items:[{skuId, productName, quantity, ...}]}]
    """
    cache = cached_sign_times or {}

    # ① 拉近期订单（最新在前）
    orders: list[dict] = []
    for page in range(1, 4):
        batch = fetch_ali_orders(page=page, page_size=100)
        if not batch:
            break
        orders.extend(batch)
        if len(batch) < 100:
            break

    if not orders:
        return []

    # 排除交易关闭/已退款：这些单不该触发退货提醒
    orders = [
        o
        for o in orders
        if (o.get("status") or "") not in ("cancel", "refound")
        and "交易关闭" not in (o.get("statusLabel") or "")
        and "退款" not in (o.get("statusLabel") or "")
    ]

    # ② 查物流状态，挑出已签收的
    ids = [o["orderId"] for o in orders if o.get("orderId")]
    traces = fetch_ali_traces(ids)

    signed: list[dict] = []
    for o in orders:
        t = traces.get(o["orderId"]) or {}
        if t.get("currentStatus") != "已签收":
            continue
        oid = o["orderId"]
        sign_time = cache.get(oid)

        # ③ 没有缓存的签收时间，才去查详情
        if not sign_time and len(signed) < max_orders:
            mail_no = t.get("mailNo") or ""
            cp_code = t.get("cpCode") or ""
            cp_name = t.get("cpName") or ""
            # 轨迹列表接口不返回快递公司，按运单号推断
            if not cp_code:
                cp_code, cp_name = guess_carrier(mail_no)
            sign_time = fetch_ali_sign_time(
                oid,
                t.get("logisticsId") or "",
                mail_no,
                cp_code,
                cp_name,
            )
            if sign_time:
                time.sleep(0.3)  # 轻微限速

        signed.append(
            {
                "orderId": oid,
                "signTime": sign_time or "",
                "statusLabel": o.get("statusLabel") or "",
                "mailNo": t.get("mailNo") or "",
                "items": o.get("entries") or [],
            }
        )
    return signed


def fetch_dxm_orders(max_orders: int = 400) -> list[dict]:
    """拉取店小秘全部订单（含签收时限）

    【关键】店小秘订单是「最旧在前」，最新订单在最后一页，
    接口不支持倒序参数，必须从最后一页往前拉。
    """
    sess = _dxm_session()
    first = _dxm_page(sess, "", 1, 100)
    total_page = first.get("totalPage", 1) or 1
    total_size = first.get("totalSize", 0) or 0
    if not total_size:
        return []

    PAGE_SIZE = 100
    raw: list[dict] = []
    page = total_page
    while page >= 1 and len(raw) < max_orders:
        p = first if page == 1 else _dxm_page(sess, "", page, PAGE_SIZE)
        lst = p.get("list", []) or []
        if not lst:
            break
        raw = lst + raw  # 倒序插入，最终保持「新 → 旧」
        page -= 1

    return [_normalize_dxm_order(o) for o in raw]


def _parse_dxm_spec(item: dict) -> str:
    """从 productStandard 里解析规格（specification 字段通常为空）"""
    raw = str(item.get("productStandard") or item.get("specification") or "")
    if not raw:
        return ""
    for seg in raw.replace("<br/>", "\n").replace("<br>", "\n").split("</n>"):
        s = seg.strip()
        if s.startswith("Variants"):
            parts = s.replace("：", ":").split(":", 1)
            if len(parts) == 2 and parts[1].strip():
                return parts[1].strip()
    return ""
