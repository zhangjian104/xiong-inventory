"""库存分析与预警计算

【核心口径】
  在途件数 = 1688 订单里物流未签收的件数
  签收时限 = 店小秘订单的 latestDeliveryDateStr（平台承诺送达截止日）
  剩余天数 = 签收时限 − 今天
  预警：剩 5 天 → 第一次；剩 4 天 → 第二次；已过期 → 超期

【关联链路】
  1688订单 → skuId → 映射表 → 店小秘SKU → 店小秘订单 → 签收时限
"""
from __future__ import annotations

from datetime import datetime
from typing import Any

from .config import (
    DEADLINE_LOOKBACK_DAYS,
    WARN_FIRST_DAYS,
    WARN_SECOND_DAYS,
)
from .mapping import load_dismissed, load_map, lookup_ali_list


# 不算作库存的 1688 订单状态
#   cancel  → 交易关闭（买家/卖家自主取消）
#   refound → 退款（部分场景会复购，但原单不应算在途）
_EXCLUDED_ORDER_STATUS = {"cancel", "refound"}
_EXCLUDED_STATUS_LABELS = ("交易关闭", "已退款", "退款成功")


def is_closed_order(o: dict) -> bool:
    """判断 1688 订单是否为「交易关闭 / 已退款」这类不该计入库存的单

    实测这类订单在物流接口里可能仍返回「已签收」等残留状态，
    所以必须按订单本身的 status 判断，不能只看物流。
    """
    st = (o.get("status") or "").strip()
    label = (o.get("statusLabel") or "").strip()
    if st in _EXCLUDED_ORDER_STATUS:
        return True
    return any(k in label for k in _EXCLUDED_STATUS_LABELS)


def parse_dt(s: str) -> datetime | None:
    if not s:
        return None
    try:
        return datetime.strptime(s.strip().replace("T", " ")[:19], "%Y-%m-%d %H:%M:%S")
    except ValueError:
        try:
            return datetime.strptime(s.strip()[:10], "%Y-%m-%d")
        except ValueError:
            return None


def days_left(deadline: datetime, now: datetime | None = None) -> int:
    """距截止日的剩余天数（按自然日算，向上取整）

    用自然日而非 24 小时，符合"还剩几天"的直觉：
    今天 23:00 到期，现在是 21:00，应该说"今天到期"而不是"剩 1 天"。
    """
    now = now or datetime.now()
    delta = (deadline.date() - now.date()).days
    return delta


def alert_of(days: int) -> str:
    """预警级别"""
    if days < 0:
        return "overdue"
    if days <= WARN_SECOND_DAYS:
        return "warn4"
    if days == WARN_FIRST_DAYS:
        return "warn5"
    return "normal"


# 物流状态"未到位"排序：越靠前越未到位
STATUS_RANK = [
    "待发货",
    "待揽件",
    "已发货",
    "已揽件",
    "运输中",
    "派送中",
    "清关中",
    "物流异常提醒",
    "轨迹缺失",
    "已签收",
]


def status_rank(s: str) -> int:
    try:
        return STATUS_RANK.index(s)
    except ValueError:
        return len(STATUS_RANK) - 1


# 已签收多久内算「待确认入库」
# 太老的单货早处理完了，不该一直挂在待入库列表里
SIGNED_PENDING_DAYS = 30


def _recently_signed(r: dict, now: datetime) -> bool:
    """判断已签收的行是否还在「值得提示入库」的时间窗内

    依据：订单下单时间（没有精确签收时间，下单时间是可用的近似）
    """
    t = parse_dt(r.get("earliestOrderTime") or "")
    if not t:
        return True  # 拿不到时间的保守处理：仍提示
    return (now - t).days <= SIGNED_PENDING_DAYS


def build_inventory(
    ali_orders: list[dict],
    traces: dict[str, dict],
    dxm_orders: list[dict],
    now: datetime | None = None,
) -> list[dict]:
    """装配库存看板数据"""
    now = now or datetime.now()
    mapping = load_map()
    dismissed = load_dismissed()

    # ① 店小秘：SKU → 最早签收时限
    dxm_by_sku: dict[str, dict[str, Any]] = {}
    cutoff = now.timestamp() - DEADLINE_LOOKBACK_DAYS * 86400
    for o in dxm_orders:
        dl_str = o.get("latestDeliveryDate") or ""
        dl = parse_dt(dl_str)
        if not dl:
            continue
        # 过期太久的订单不参与（历史噪音）
        if dl.timestamp() < cutoff:
            continue
        for it in o.get("items") or []:
            sku = it.get("sku") or ""
            if not sku:
                continue
            prev = dxm_by_sku.get(sku)
            if prev is None:
                dxm_by_sku[sku] = {
                    "deadline": dl,
                    "deadline_str": dl_str,
                    "order_ids": [o["orderId"]],
                }
            else:
                if o["orderId"] not in prev["order_ids"]:
                    prev["order_ids"].append(o["orderId"])
                if dl < prev["deadline"]:  # 取最紧的
                    prev["deadline"] = dl
                    prev["deadline_str"] = dl_str

    # ② 1688：按 SKU 聚合在途
    by_ali: dict[str, dict[str, Any]] = {}
    for o in ali_orders:
        oid = o["orderId"]

        # 【跳过交易关闭的订单】
        # status='cancel' 且 statusLabel='交易关闭'，是买家/卖家自主取消的订单，
        # 货根本没发出（或已退回），不能算在途库存。
        # 注意：这类订单在物流系统里可能仍残留「已签收」等状态，
        # 只看物流状态会误判，必须按订单状态排除。
        if is_closed_order(o):
            continue

        trace = traces.get(oid) or {}
        status = trace.get("currentStatus") or ""
        remark = trace.get("remark") or ""
        mail_no = trace.get("mailNo") or ""

        signed = status == "已签收"
        # 买家自提：货已到手，不算在途
        self_pickup = "自提" in remark

        # 无轨迹时按订单时间兜底
        effective = status
        in_transit = not signed and not self_pickup
        if not status:
            created = parse_dt(o.get("createTime") or "")
            age_days = (now - created).days if created else 999
            if age_days > 20:
                in_transit = False
                effective = "轨迹缺失"
            elif age_days <= 1:
                effective = "待发货"
            else:
                effective = "待揽件"

        for e in o.get("entries") or []:
            sku = e.get("skuId") or ""
            if not sku or sku in dismissed:
                continue
            qty = int(e.get("quantity") or 0)
            cur = by_ali.get(sku)
            if cur is None:
                cur = {
                    "aliSku": sku,
                    "offerId": e.get("offerId") or "",
                    "productName": e.get("productName") or "",
                    "specText": e.get("specText") or "",
                    "imageUrl": e.get("imageUrl") or "",
                    "inTransitQty": 0,
                    "receivedQty": 0,
                    "traceStatus": effective,
                    "mailNo": mail_no,
                    "traceRemark": remark,
                    "orderIds": [],
                    "earliestOrderTime": o.get("createTime") or "",
                    # 订单级轨迹状态：{orderId: status}
                    # 【为什么记这个】同一 1688 SKU 常有多张订单（3 张已签收 + 1 张在途），
                    # 生成物流详情链接时必须挑「真正在途」那一单，
                    # 否则点进去看到的是早就签收的历史单。这里逐单记下状态供后续挑选。
                    "orderStatus": {},
                }
                by_ali[sku] = cur
            cur["orderStatus"][oid] = effective
            if signed:
                cur["receivedQty"] += qty
            elif in_transit:
                cur["inTransitQty"] += qty

            if oid not in cur["orderIds"]:
                cur["orderIds"].append(oid)
            # 记录最早下单时间（用于判断签收是否太久远）
            ct = o.get("createTime") or ""
            if ct and (not cur["earliestOrderTime"] or ct < cur["earliestOrderTime"]):
                cur["earliestOrderTime"] = ct
            # 取最未到位的状态
            if in_transit and status_rank(effective) < status_rank(cur["traceStatus"]):
                cur["traceStatus"] = effective
                cur["mailNo"] = mail_no
                cur["traceRemark"] = remark

    # ③ 合并成看板行（按店小秘 SKU）
    rows: dict[str, dict[str, Any]] = {}
    for ali_sku, a in by_ali.items():
        # 【重要】不能只保留在途的。
        # 已签收的商品 inTransitQty=0，但需要出现在看板上等着用户确认入库。
        # 所以条件是「有过任何采购记录」，而不是「还在途」。
        if a["inTransitQty"] <= 0 and a.get("receivedQty", 0) <= 0:
            continue
        dxm_sku = mapping.get(ali_sku, "")
        key = dxm_sku or f"__unmapped__{ali_sku}"
        meta = dxm_by_sku.get(dxm_sku) if dxm_sku else None
        dl = meta["deadline"] if meta else None
        d_left = days_left(dl, now) if dl else None

        row = rows.get(key)
        if row is None:
            rows[key] = {
                "dxmSku": dxm_sku,
                "aliSkus": [ali_sku],
                "productName": a["productName"],
                "specText": a["specText"],
                "imageUrl": a["imageUrl"],
                "inTransitQty": a["inTransitQty"],
                "receivedQty": a["receivedQty"],
                "traceStatus": a["traceStatus"],
                "mailNo": a["mailNo"],
                "traceRemark": a["traceRemark"],
                "aliOrderIds": list(a["orderIds"]),
                # 订单级状态：{orderId: 状态}，用于挑出真正在途的那一单
                "orderStatus": dict(a.get("orderStatus") or {}),
                # 【按 1688 SKU 分组保留明细】
                # 一个店小秘 SKU 可能对应多个 1688 SKU，各自有独立的订单和物流。
                # 混在一起取「最未到位」会导致 A 商品的状态配上 B 商品的链接，
                # 所以这里按 1688 SKU 分开记，前端每个 1688 SKU 单独一个链接。
                "aliDetails": {
                    ali_sku: {
                        "orderIds": list(a["orderIds"]),
                        "orderStatus": dict(a.get("orderStatus") or {}),
                        "traceStatus": a["traceStatus"],
                        "mailNo": a["mailNo"],
                        "offerId": a.get("offerId") or "",
                        "inTransitQty": a["inTransitQty"],
                    }
                },
                "dxmOrderIds": list(meta["order_ids"]) if meta else [],
                "deadline": meta["deadline_str"] if meta else "",
                "daysLeft": d_left,
                "alert": alert_of(d_left) if d_left is not None else "normal",
                "earliestOrderTime": a["earliestOrderTime"],
                "unmapped": not dxm_sku,
            }
        else:
            row["inTransitQty"] += a["inTransitQty"]
            row["receivedQty"] += a["receivedQty"]
            if ali_sku not in row["aliSkus"]:
                row["aliSkus"].append(ali_sku)
            for oid in a["orderIds"]:
                if oid not in row["aliOrderIds"]:
                    row["aliOrderIds"].append(oid)
            row["orderStatus"].update(a.get("orderStatus") or {})
            row.setdefault("aliDetails", {})[ali_sku] = {
                "orderIds": list(a["orderIds"]),
                "orderStatus": dict(a.get("orderStatus") or {}),
                "traceStatus": a["traceStatus"],
                "mailNo": a["mailNo"],
                "offerId": a.get("offerId") or "",
                "inTransitQty": a["inTransitQty"],
            }
            if meta:
                for oid in meta["order_ids"]:
                    if oid not in row["dxmOrderIds"]:
                        row["dxmOrderIds"].append(oid)
            if status_rank(a["traceStatus"]) < status_rank(row["traceStatus"]):
                row["traceStatus"] = a["traceStatus"]
                row["mailNo"] = a["mailNo"]
                row["traceRemark"] = a["traceRemark"]
            if d_left is not None and (
                row["daysLeft"] is None or d_left < row["daysLeft"]
            ):
                row["daysLeft"] = d_left
                row["deadline"] = meta["deadline_str"] if meta else ""
                row["alert"] = alert_of(d_left)

    # ④ 每个 1688 SKU 各自挑出「真正在途的那一单」
    #
    # 【为什么按 1688 SKU 分开挑】一个店小秘 SKU 可能对应多个 1688 SKU
    #   （实测 37 个待发 SKU 里有 9 个是这样）。它们的订单、物流完全独立，
    #   混在一起挑必然错配：链接指向 A 的订单，状态却来自 B。
    # 所以在每个 1688 SKU 内部按「未到位程度」排序，各取自己最未到位的那单。
    for row in rows.values():
        details = row.get("aliDetails") or {}
        for ali_sku, d in details.items():
            statuses = d.get("orderStatus") or {}
            oids = d.get("orderIds") or []
            if not oids:
                d["primaryOrderId"] = ""
                continue
            ordered = sorted(
                oids,
                key=lambda o: (
                    0 if statuses.get(o) else 1,  # 有轨迹的优先
                    status_rank(statuses.get(o) or ""),
                ),
            )
            best = ordered[0]
            d["primaryOrderId"] = best
            # 该 1688 SKU 自己的展示状态要和它的链接同源
            if statuses.get(best):
                d["traceStatus"] = statuses[best]

        # 行级汇总（用于列表展示）：取所有 1688 SKU 里最未到位的那个
        if details:
            worst = min(
                details.values(),
                key=lambda d: status_rank(d.get("traceStatus") or ""),
            )
            row["primaryOrderId"] = worst.get("primaryOrderId") or ""
            row["traceStatus"] = worst.get("traceStatus") or row.get("traceStatus")
            row["mailNo"] = worst.get("mailNo") or row.get("mailNo")

    # ④ 排序：预警紧急度 → 剩余天数 → 在途件数
    rank = {"overdue": 0, "warn4": 1, "warn5": 2, "normal": 3}
    out = list(rows.values())
    out.sort(
        key=lambda r: (
            rank.get(r["alert"], 3),
            r["daysLeft"] if r["daysLeft"] is not None else 9999,
            -r["inTransitQty"],
        )
    )
    return out


def summarize(rows: list[dict]) -> dict[str, Any]:
    s = {
        "skuCount": len(rows),
        "inTransitTotal": 0,
        "warn5": 0,
        "warn4": 0,
        "overdue": 0,
        "unmapped": 0,
        "byStatus": {},
    }
    for r in rows:
        s["inTransitTotal"] += r["inTransitQty"]
        st = r["traceStatus"] or "未知"
        s["byStatus"][st] = s["byStatus"].get(st, 0) + r["inTransitQty"]
        if r["alert"] == "warn5":
            s["warn5"] += 1
        elif r["alert"] == "warn4":
            s["warn4"] += 1
        elif r["alert"] == "overdue":
            s["overdue"] += 1
        if r.get("unmapped"):
            s["unmapped"] += 1
    return s


def build_stock_board(
    inventory_rows: list[dict],
    occupying: dict[str, dict],
    stock: dict[str, dict],
    excluded_ali: set[str] | None = None,
    received_keys: set[str] | None = None,
    delisted_skus: set[str] | None = None,
    stats: dict | None = None,
) -> list[dict]:
    """构建「在架库存」看板

    合并三类数据：
      1. 在途（1688 物流未签收）
      2. 在架（用户确认入库的）
      3. 占用（店小秘未交运订单的件数）

    excluded_ali: 用户在界面上手动移除的 1688 SKU 集合。
      即使在途数据里还有这个 SKU，也不显示（尊重用户的删除操作）。

    delisted_skus: 已下架（Temu 后台已删除）的店小秘 SKU 集合。
      命中的行会带 delisted=True 标记，是否隐藏由调用方决定。

    关键派生：
      可用 = 在架 − 占用
    """
    excluded_ali = excluded_ali or set()
    received_keys = received_keys or set()
    delisted_skus = delisted_skus or set()
    now = datetime.now()

    # 以店小秘 SKU 为主键汇总（未映射的用 aliSku 占位）
    keys: set[str] = set()
    keys.update(stock.keys())
    keys.update(occupying.keys())
    for r in inventory_rows:
        if r.get("dxmSku"):
            keys.add(r["dxmSku"])
        else:
            for a in r.get("aliSkus") or []:
                keys.add(f"__unmapped__{a}")

    out: list[dict] = []
    delisted_marked = 0
    for k in keys:
        unmapped = k.startswith("__unmapped__")
        dxm = "" if unmapped else k
        ali_sku = k.replace("__unmapped__", "") if unmapped else ""

        # 【下架标记】Temu 后台已下架的商品不再补货。
        # 这里只做标记不做剔除：接口层按 ?delisted=1 决定是否展示，
        # 这样同一份缓存既能给默认视图，也能给核对视图。
        is_delisted = bool(dxm) and dxm in delisted_skus
        if is_delisted:
            delisted_marked += 1

        # 【库存归属：优先店小秘 SKU，未映射时退到 1688 SKU】
        #   未映射的行没有店小秘 SKU，但用户可能给它手工补了在架数
        #   （比如新采的货还没配映射）。这种调整挂在 1688 SKU 上，
        #   所以这里要用 ali_sku 去查，否则用户填的数字永远显示不出来。
        if dxm:
            st = stock.get(dxm, {})
        elif ali_sku:
            st = stock.get(ali_sku, {})
        else:
            st = {}
        occ = occupying.get(dxm, {}) if dxm else {}
        in_stock = int(st.get("inStock") or 0)
        occupied = int(occ.get("qty") or 0)

        # 收集所有相关行（含在途与已签收）
        transit = 0
        transit_rows = []
        for r in inventory_rows:
            if (dxm and r.get("dxmSku") == dxm) or (
                unmapped and ali_sku in (r.get("aliSkus") or [])
            ):
                transit += r["inTransitQty"]
                transit_rows.append(r)

        # 已签收待确认入库的（1688 已签收但用户还没点入库）
        # 注意：这些行 inTransitQty 为 0，件数在 receivedQty 里
        # 已确认入库过的不再计入，避免重复提示/重复入库
        def _already_received(r: dict) -> bool:
            for a in r.get("aliSkus") or []:
                if f"sku:{a}" in received_keys:
                    return True
            for oid in r.get("aliOrderIds") or []:
                if f"order:{oid}" in received_keys:
                    return True
            return False

        # 只把「近期签收」的算作待入库。
        # 太老的单（半年前、一年前）货早处理完了，不该一直挂在待入库列表里，
        # 否则历史订单会堆成几千件的假待入库。
        signed_rows = [
            r
            for r in transit_rows
            if r.get("traceStatus") == "已签收"
            and not _already_received(r)
            and _recently_signed(r, now)
        ]
        signed_qty = sum(int(r.get("receivedQty") or 0) for r in signed_rows)

        # 保留条件：有任何库存相关数据就显示
        #   in_stock   —— 已确认入库
        #   occupied   —— 店小秘占用
        #   transit    —— 在途
        #   signed_qty —— 已签收待确认入库（还没入库，但货到了）
        if not in_stock and not occupied and not transit and not signed_qty:
            continue

        # 【商品名称要统一口径】
        # 同一店小秘 SKU 在「在架库存」和「在途预警」两页必须显示同一个名字，
        # 否则用户会以为是两个商品。
        # 优先级：店小秘订单里的名称（最权威，两页都能拿到）
        #        → 入库单名称 → 1688 采购商品名（兜底）
        name = (
            (occ.get("name") or "").strip()
            or st.get("productName")
            or (transit_rows[0]["productName"] if transit_rows else "")
        )
        spec = (
            (occ.get("spec") or "").strip()
            or st.get("specText")
            or (transit_rows[0]["specText"] if transit_rows else "")
        )
        img = st.get("imageUrl") or (transit_rows[0].get("imageUrl") if transit_rows else "")
        # 预警页有图时优先用它，保证两页图片也一致
        if occ.get("image"):
            img = occ["image"]

        # 1688 SKU 列表：优先取在途行的，没有则用映射表反查
        # 【为什么必须反查】纯占用行（只有店小秘订单、没有 1688 在途）的 transit_rows 为空，
        # 不反查的话这些行会缺 1688 SKU，用户无法核对。
        if unmapped:
            ali_list = [ali_sku]
        else:
            ali_list = [a for r in transit_rows for a in r.get("aliSkus") or []]
            # 用户在界面上删掉的 1688 SKU 要尊重（不能因为在途数据里有就捡回来）
            ali_list = [a for a in ali_list if a not in excluded_ali]
            if not ali_list and dxm:
                ali_list = [
                    a for a in lookup_ali_list(dxm) if a not in excluded_ali
                ]
        # 去重保序
        ali_list = list(dict.fromkeys(a for a in ali_list if a))

        # offerId：1688 商品详情页的跳转必需项（skuId 不能直接拼详情页 URL）
        offer_id = ""
        for r in transit_rows:
            oid = r.get("offerId") or ""
            if oid:
                offer_id = oid
                break

        out.append(
            {
                "dxmSku": dxm,
                "aliSkus": ali_list,
                "offerId": offer_id,
                "productName": name,
                "specText": spec,
                "imageUrl": img,
                "unmapped": unmapped,
                # 已下架（Temu 后台删除）：由接口层决定显示还是隐藏
                "delisted": is_delisted,
                # 四类库存
                "inTransitQty": transit,
                "inStockQty": in_stock,
                "occupiedQty": occupied,
                "availableQty": in_stock - occupied,
                # 明细
                "receivedTotal": int(st.get("receivedTotal") or 0),
                "shippedTotal": int(st.get("shippedTotal") or 0),
                # 入库缺口：发货成功量已超过入库量（入库记录没录全，已在 0 处夹断）
                "overflowQty": int(st.get("overflowQty") or 0),
                # 人工调整：在架上被手工改过多少、改之前系统算的是多少
                #   前端据此在「在架」旁边打「手工改」标记，并支持一键撤销。
                "adjustQty": int(st.get("adjustQty") or 0),
                "calcInStock": int(st.get("calcInStock") or 0),
                "occupiedByState": occ.get("byState") or {},
                "occupiedOrders": occ.get("orders") or [],
                # 在途/待入库明细（供确认入库弹框使用）
                "transitItems": [
                    {
                        "aliSku": a,
                        "productName": r["productName"],
                        "specText": r["specText"],
                        "imageUrl": r.get("imageUrl") or "",
                        # 已签收的用实收件数（在途件数为 0），否则弹框里会显示 0 件
                        "qty": (
                            int(r.get("receivedQty") or 0)
                            if r.get("traceStatus") == "已签收"
                            else r["inTransitQty"]
                        ),
                        "traceStatus": r["traceStatus"],
                        "mailNo": r.get("mailNo") or "",
                        "deadline": r.get("deadline") or "",
                        "daysLeft": r.get("daysLeft"),
                        "alert": r.get("alert"),
                        "aliOrderIds": r.get("aliOrderIds") or [],
                    }
                    for r in transit_rows
                    for a in (r.get("aliSkus") or [""])
                ],
                # 有已签收的在途 → 提示可以确认入库
                "readyToReceive": len(signed_rows) > 0,
                "signedQty": signed_qty,
                # 最早下单时间：前端排序与时间窗判断需要
                "earliestOrderTime": min(
                    (r.get("earliestOrderTime") or "" for r in transit_rows if r.get("earliestOrderTime")),
                    default="",
                ),
            }
        )

    # 排序：待入库 > 占用 > 在架为负 > 按在架量
    # 已下架且「全部归零」的行永远排最后（打开「显示已下架」时它们只是历史残留）
    def is_zero_delisted(r: dict) -> bool:
        return bool(r.get("delisted")) and not (
            r["inTransitQty"] > 0
            or r["occupiedQty"] > 0
            or r["inStockQty"] > 0
            or r["signedQty"] > 0
        )

    def sort_key(r: dict):
        return (
            1 if is_zero_delisted(r) else 0,
            0 if r["readyToReceive"] else 1,
            0 if r["occupiedQty"] > 0 else 1,
            0 if r["availableQty"] < 0 else 1,
            -r["inStockQty"],
        )

    out.sort(key=sort_key)
    if stats is not None:
        stats["delistedMarked"] = delisted_marked
        stats["delistedTotal"] = len(delisted_skus)
    return out


def stock_summary(board: list[dict]) -> dict[str, Any]:
    s = {
        "skuCount": len(board),
        "inTransitTotal": 0,
        "inStockTotal": 0,
        "occupiedTotal": 0,
        "availableTotal": 0,
        "readyToReceive": 0,
        "readyQty": 0,
        "negativeCount": 0,
        # 已签收待入库件数合计（所有行，不只是 readyToReceive 的行）
        "signedTotal": 0,
        # 有在途或已签收的商品数（点「在途」卡片时列表会显示这些行）
        "transitSkuCount": 0,
    }
    for r in board:
        s["inTransitTotal"] += r["inTransitQty"]
        s["inStockTotal"] += r["inStockQty"]
        s["occupiedTotal"] += r["occupiedQty"]
        s["availableTotal"] += r["availableQty"]
        s["signedTotal"] += int(r.get("signedQty") or 0)
        if int(r.get("inTransitQty") or 0) > 0 or int(r.get("signedQty") or 0) > 0:
            s["transitSkuCount"] += 1
        if r["readyToReceive"]:
            s["readyToReceive"] += 1
            s["readyQty"] += r["signedQty"]
        if r["availableQty"] < 0:
            s["negativeCount"] += 1
    return s


# ============ 退货提醒 ============

# 1688 确认收货后 7 天内可申请退货
RETURN_WINDOW_DAYS = 7
# 剩余天数 ≤ 该值时提醒（用户选择：剩 1 天内才提醒）
RETURN_REMIND_DAYS = 1


def build_return_alerts(
    signed_orders: list[dict],
    stock_map: dict[str, dict],
    dismissed: dict[str, str] | None = None,
    now: datetime | None = None,
) -> list[dict]:
    """生成退货提醒

    【逻辑】
      1688 订单物流签收后 7 天内可申请退货。
      如果这批货对应的店小秘 SKU 在架库存还有货（卖不动），
      就提醒趁窗口期申请退货，避免压货。

    【触发条件】
      1. 订单已签收，且有精确签收时间
      2. 距签收 ≤ 7 天（窗口未关）
      3. 剩余天数 ≤ 1（用户要求：剩 1 天内才提醒）
      4. 对应的店小秘 SKU 在架库存 > 0
      5. 用户未处置过（没点过"已申请退货"或"忽略"）

    signed_orders: [{orderId, signTime, items:[{skuId, productName, quantity}]}]
    stock_map: {dxmSku: {inStock, productName, ...}}
    """
    now = now or datetime.now()
    dismissed = dismissed or {}
    alerts: list[dict] = []

    for o in signed_orders:
        oid = o.get("orderId") or ""
        if not oid or oid in dismissed:
            continue
        sign_str = (o.get("signTime") or "")[:19].replace("T", " ")
        if not sign_str:
            continue
        try:
            sign_dt = datetime.strptime(sign_str, "%Y-%m-%d %H:%M:%S")
        except ValueError:
            continue

        days_since = (now - sign_dt).days
        days_left = RETURN_WINDOW_DAYS - days_since

        # 窗口已关 / 还没到提醒时点 → 跳过
        if days_left < 0:
            continue
        if days_left > RETURN_REMIND_DAYS:
            continue

        # 该订单里的商品，按店小秘 SKU 聚在架库存
        mapping = load_map()
        item_rows: list[dict] = []
        for it in o.get("items") or []:
            ali_sku = it.get("skuId") or ""
            dxm_sku = mapping.get(ali_sku, "")
            st = stock_map.get(dxm_sku, {}) if dxm_sku else {}
            in_stock = int(st.get("inStock") or 0)
            if not dxm_sku or in_stock <= 0:
                continue
            item_rows.append(
                {
                    "aliSku": ali_sku,
                    "dxmSku": dxm_sku,
                    "productName": it.get("productName") or st.get("productName") or "",
                    "specText": it.get("specText") or st.get("specText") or "",
                    "imageUrl": it.get("imageUrl") or st.get("imageUrl") or "",
                    # 该订单买了多少
                    "orderQty": int(it.get("quantity") or 0),
                    # 现在在架还剩多少
                    "inStockQty": in_stock,
                }
            )

        if not item_rows:
            continue

        alerts.append(
            {
                "orderId": oid,
                "signTime": sign_str,
                "daysSinceSign": days_since,
                "daysLeft": days_left,
                # 越临近截止越紧急
                "urgent": days_left <= 0,
                "mailNo": o.get("mailNo") or "",
                "items": item_rows,
                "totalInStock": sum(r["inStockQty"] for r in item_rows),
            }
        )

    # 排序：剩余天数少的在前
    alerts.sort(key=lambda a: (a["daysLeft"], -a["totalInStock"]))
    return alerts
