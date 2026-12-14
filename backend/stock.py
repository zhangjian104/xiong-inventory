"""在架库存台账

【业务链路】
  1. 在途（1688 未签收）→ 物流显示「已签收」
  2. 用户核实实收数量 → 点确认入库 → 转为「在架库存」
  3. 店小秘订单进入占用状态（待审核/待处理/运单号申请/待打单）→ 显示「占用」
  4. 店小秘订单进入「已交运」→ 从在架库存自动核减

【为什么用「入库单」而不是直接改库存数字】
  库存数字要能追溯：这批货是哪天、从哪个 1688 订单、实收多少进来的。
  所以每次确认入库生成一条入库单（receipt），库存 = 入库单累加 − 出库累加。
  这样任何数字都能查到来源，也能处理"发 30 件实收 28 件"的差异。

【已交运核减的幂等保证】
  店小秘「已交运」是持续状态，每次采集都会看到同一批订单。
  用 shipped_deducted 表记录「该店小秘订单的该 SKU 已扣减过」，
  保证同一订单只扣一次，不会重复扣库存。
"""
from __future__ import annotations

import sqlite3
from contextlib import contextmanager
from datetime import datetime
from typing import Any

from .config import DB_PATH

SCHEMA = """
-- 入库单：每次用户确认收货生成一条
CREATE TABLE IF NOT EXISTS receipts (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at  TEXT NOT NULL,
    ali_skus    TEXT,
    dxm_sku     TEXT NOT NULL,
    product_name TEXT,
    spec_text   TEXT,
    image_url   TEXT,
    expected_qty INTEGER,
    received_qty INTEGER NOT NULL,
    ali_order_ids TEXT,
    remark      TEXT,
    -- 采购渠道：1688 / pdd（拼多多）。默认 1688 兼容历史数据
    channel     TEXT DEFAULT '1688'
);

-- 已交运扣减记录：保证同一店小秘订单的同一 SKU 只扣一次
CREATE TABLE IF NOT EXISTS shipped_deducted (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL,
    dxm_sku    TEXT NOT NULL,
    order_id   TEXT NOT NULL,
    package_no TEXT,
    quantity   INTEGER NOT NULL,
    UNIQUE(dxm_sku, order_id)
);

CREATE INDEX IF NOT EXISTS idx_receipts_sku ON receipts(dxm_sku);
CREATE INDEX IF NOT EXISTS idx_deducted_sku ON shipped_deducted(dxm_sku);

-- 在架库存人工调整：用户在库存看板上直接改「在架」数字时记在这里
--
-- 【为什么单独建表，不直接改 receipts】
--   在架是算出来的：入库累计 − 发货累计。直接插入一条负数入库单会污染
--   入库台账（入库件数、批次、渠道统计全都被带偏），而且很难看出来是
--   人工改的还是真入库。
--   所以单独记「调整量」，最终在架 = 计算值 + 调整量。
--   好处：原始台账永远可追溯，调整可以随时撤销，也不会破坏渠道汇总。
CREATE TABLE IF NOT EXISTS stock_adjust (
    dxm_sku    TEXT PRIMARY KEY,
    -- 调整量（可正可负）：最终在架 = (入库累计 − 发货累计) + adjust_qty
    adjust_qty INTEGER NOT NULL,
    -- 改之前系统算出来的在架值，用于追溯「当时是什么情况」
    base_qty   INTEGER,
    remark     TEXT,
    updated_at TEXT NOT NULL
);
"""


@contextmanager
def conn():
    c = sqlite3.connect(DB_PATH)
    c.row_factory = sqlite3.Row
    try:
        yield c
        c.commit()
    finally:
        c.close()


def init() -> None:
    with conn() as c:
        c.executescript(SCHEMA)
        _migrate(c)


def _migrate(c: sqlite3.Connection) -> None:
    """轻量迁移：给已存在的表补新字段

    【为什么需要】SCHEMA 用的是 CREATE TABLE IF NOT EXISTS，
    表已经存在时不会执行建表语句，新加的字段永远不会生效。
    所以要显式检查并 ALTER TABLE。
    """
    cols = {r["name"] for r in c.execute("PRAGMA table_info(receipts)").fetchall()}
    if "channel" not in cols:
        # 历史入库单都是 1688 渠道，默认值直接填上
        c.execute("ALTER TABLE receipts ADD COLUMN channel TEXT DEFAULT '1688'")
        c.execute("UPDATE receipts SET channel='1688' WHERE channel IS NULL")


# ============ 入库 ============

def create_receipt(payload: dict[str, Any]) -> int:
    """生成一条入库单（用户确认收货时调用）

    channel: 采购渠道，1688 / pdd（拼多多）。默认 1688 兼容老调用方。
    """
    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    channel = str(payload.get("channel") or "1688").strip().lower()
    if channel not in ("1688", "pdd"):
        channel = "1688"
    with conn() as c:
        cur = c.execute(
            """INSERT INTO receipts
               (created_at, ali_skus, dxm_sku, product_name, spec_text, image_url,
                expected_qty, received_qty, ali_order_ids, remark, channel)
               VALUES (?,?,?,?,?,?,?,?,?,?,?)""",
            (
                now,
                ",".join(payload.get("aliSkus") or []),
                payload["dxmSku"],
                payload.get("productName") or "",
                payload.get("specText") or "",
                payload.get("imageUrl") or "",
                int(payload.get("expectedQty") or 0),
                int(payload["receivedQty"]),
                ",".join(payload.get("aliOrderIds") or []),
                payload.get("remark") or "",
                channel,
            ),
        )
        return cur.lastrowid


def list_receipts(limit: int = 200, dxm_sku: str = "") -> list[dict]:
    with conn() as c:
        if dxm_sku:
            rows = c.execute(
                "SELECT * FROM receipts WHERE dxm_sku=? ORDER BY id DESC LIMIT ?",
                (dxm_sku, limit),
            ).fetchall()
        else:
            rows = c.execute(
                "SELECT * FROM receipts ORDER BY id DESC LIMIT ?", (limit,)
            ).fetchall()
        return [dict(r) for r in rows]


def delete_receipt(rid: int) -> bool:
    with conn() as c:
        cur = c.execute("DELETE FROM receipts WHERE id=?", (rid,))
        return cur.rowcount > 0


# ============ 已交运核减 ============

def deduct_shipped(dxm_sku: str, order_id: str, package_no: str, qty: int) -> bool:
    """记录一次交运扣减。已存在则返回 False（表示本次不重复扣）"""
    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    with conn() as c:
        try:
            c.execute(
                """INSERT INTO shipped_deducted
                   (created_at, dxm_sku, order_id, package_no, quantity)
                   VALUES (?,?,?,?,?)""",
                (now, dxm_sku, order_id, package_no, qty),
            )
            return True
        except sqlite3.IntegrityError:
            return False


def list_deducted(limit: int = 200) -> list[dict]:
    with conn() as c:
        rows = c.execute(
            "SELECT * FROM shipped_deducted ORDER BY id DESC LIMIT ?", (limit,)
        ).fetchall()
        return [dict(r) for r in rows]


def is_order_deducted(dxm_sku: str, order_id: str) -> bool:
    with conn() as c:
        r = c.execute(
            "SELECT 1 FROM shipped_deducted WHERE dxm_sku=? AND order_id=? LIMIT 1",
            (dxm_sku, order_id),
        ).fetchone()
        return r is not None


def auto_deduct_orders(shipped_orders: list[dict]) -> list[dict]:
    """按订单明细扣减库存

    shipped_orders: [{orderId, packageNumber, items:[{sku, quantity, name}]}]
    返回本次真正扣减的明细（用于前端提示）

    【口径：全量扣减，不做时间过滤】
      「在架库存」= 1688 采购入库累计 − 店小秘发货成功累计。
      发货成功订单可能是入库前的历史单（货早卖完了），但那批货同样占用了
      采购额度，所以只要该 SKU 有入库记录，就一律扣减 —— 否则库存会虚高。

    【为什么仍要求「该 SKU 有入库记录」】
      店小秘发货成功里有大量从没在 1688 采购过的 SKU，
      对它们做减法只会得出巨额负数，毫无意义。
      只对「已录入入库」的 SKU 扣减，才能保证每个数字都有采购依据。

    幂等：shipped_deducted 表 UNIQUE(dxm_sku, order_id)，
    重复刷新不会重复扣。
    """
    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    with conn() as c:
        # 有入库记录的 SKU 集合：只对这些 SKU 扣减
        has_receipt: set[str] = {
            r["dxm_sku"]
            for r in c.execute("SELECT DISTINCT dxm_sku FROM receipts").fetchall()
        }
        if not has_receipt:
            return []  # 还没有任何入库，不存在可扣减的库存

        deducted: list[dict] = []
        for o in shipped_orders:
            oid = o.get("orderId") or ""
            pkg = o.get("packageNumber") or ""
            shipped_at = (o.get("shippedTimeStr") or "")[:19].replace("T", " ")
            for it in o.get("items") or []:
                sku = it.get("sku") or ""
                qty = int(it.get("quantity") or 0)
                if not sku or qty <= 0:
                    continue
                if sku not in has_receipt:
                    continue  # 该 SKU 从未入库，不扣
                try:
                    c.execute(
                        """INSERT INTO shipped_deducted
                           (created_at, dxm_sku, order_id, package_no, quantity)
                           VALUES (?,?,?,?,?)""",
                        (now, sku, oid, pkg, qty),
                    )
                    deducted.append(
                        {
                            "dxmSku": sku,
                            "orderId": oid,
                            "packageNumber": pkg,
                            "quantity": qty,
                            "shippedAt": shipped_at,
                            "name": it.get("name") or "",
                        }
                    )
                except sqlite3.IntegrityError:
                    # 该订单该 SKU 已扣过，跳过
                    pass
        return deducted


# ============ 库存汇总 ============

def stock_by_sku() -> dict[str, dict]:
    """按店小秘 SKU 汇总库存台账

    在架 = 入库累加 − 已交运扣减累加
    """
    result: dict[str, dict] = {}

    with conn() as c:
        for r in c.execute(
            """SELECT dxm_sku,
                      SUM(received_qty) AS qty,
                      COUNT(*) AS cnt,
                      MAX(product_name) AS name,
                      MAX(spec_text) AS spec,
                      MAX(image_url) AS img,
                      MAX(created_at) AS last_at
               FROM receipts GROUP BY dxm_sku"""
        ).fetchall():
            sku = r["dxm_sku"]
            result[sku] = {
                "dxmSku": sku,
                "receivedTotal": int(r["qty"] or 0),
                "shippedTotal": 0,
                "inStock": int(r["qty"] or 0),
                "receiptCount": int(r["cnt"] or 0),
                "productName": r["name"] or "",
                "specText": r["spec"] or "",
                "imageUrl": r["img"] or "",
                "lastReceiptAt": r["last_at"] or "",
            }

        for r in c.execute(
            "SELECT dxm_sku, SUM(quantity) AS qty FROM shipped_deducted GROUP BY dxm_sku"
        ).fetchall():
            sku = r["dxm_sku"]
            cur = result.setdefault(
                sku,
                {
                    "dxmSku": sku,
                    "receivedTotal": 0,
                    "shippedTotal": 0,
                    "inStock": 0,
                    "receiptCount": 0,
                    "productName": "",
                    "specText": "",
                    "imageUrl": "",
                    "lastReceiptAt": "",
                },
            )
            cur["shippedTotal"] = int(r["qty"] or 0)

    # 【人工调整】读出来叠加到最终在架值上
    #   调整量单独存表，不改动 receipts / shipped_deducted 原始台账。
    #   这样入库件数、批次、渠道统计仍然真实，调整也能随时撤销。
    adjusts: dict[str, dict] = {}
    with conn() as c:
        try:
            for r in c.execute(
                "SELECT dxm_sku, adjust_qty, base_qty, remark, updated_at FROM stock_adjust"
            ).fetchall():
                adjusts[r["dxm_sku"]] = {
                    "adjustQty": int(r["adjust_qty"] or 0),
                    "baseQty": int(r["base_qty"] or 0),
                    "remark": r["remark"] or "",
                    "updatedAt": r["updated_at"] or "",
                }
        except sqlite3.OperationalError:
            # 老库还没建表（init 未跑）时静默跳过，不影响主流程
            pass

    # 只有调整量、没有任何台账记录的 SKU 也要出现在结果里，
    # 否则用户手工填的数量会凭空消失。
    for sku, adj in adjusts.items():
        if sku not in result:
            result[sku] = {
                "dxmSku": sku,
                "receivedTotal": 0,
                "shippedTotal": 0,
                "inStock": 0,
                "receiptCount": 0,
                "productName": "",
                "specText": "",
                "imageUrl": "",
                "lastReceiptAt": "",
            }

    for sku, v in result.items():
        # 计算值 = 入库累计 − 发货成功累计
        raw = v["receivedTotal"] - v["shippedTotal"]
        # 【为什么不能直接显示负数】真实在架件数不可能小于 0。
        # 出现负数只说明「该 SKU 的入库记录不完整」——12-08 才开始录入入库，
        # 更早的入库（货早卖完了）没进系统。此时如实显示负数会让人误以为
        # 库存算错了，正确做法是夹到 0，并把超出量单独记为 overflowQty，
        # 供前端提示「发货量大于入库量，入库记录需补录」。
        clamped = raw if raw > 0 else 0

        adj = adjusts.get(sku)
        if adj:
            # 最终在架 = 夹断后的计算值 + 人工调整
            v["inStock"] = max(0, clamped + adj["adjustQty"])
            v["adjustQty"] = adj["adjustQty"]
            v["adjustBase"] = clamped
            v["adjustRemark"] = adj["remark"]
            v["adjustAt"] = adj["updatedAt"]
        else:
            v["inStock"] = clamped
            v["adjustQty"] = 0

        v["calcInStock"] = clamped
        v["overflowQty"] = -raw if raw < 0 else 0
    return result


def set_adjust(dxm_sku: str, target_qty: int, remark: str = "") -> dict[str, Any]:
    """把某个 SKU 的「在架」直接改成指定值。

    【为什么存的是差值而不是目标值】
      在架会随新入库/新发货变化。如果只存目标值，之后来一批新入库，
      在架就被冻死不变了。
      存差值（= 目标值 − 当时计算值）才符合直觉：调整是一次性的修正，
      后续的入库/发货照常累加。

    【target_qty 传负数或 0】
      target_qty = 0 时把 adjust 设成「抵消掉当前计算值」，即在架归零。
    """
    base = 0
    calc = stock_by_sku().get(dxm_sku, {})
    if calc:
        # 去掉既有调整后的纯计算值
        base = int(calc.get("calcInStock") or 0)

    adjust = int(target_qty) - base
    now = __import__("datetime").datetime.now().strftime("%Y-%m-%d %H:%M:%S")

    with conn() as c:
        c.execute(
            """INSERT INTO stock_adjust (dxm_sku, adjust_qty, base_qty, remark, updated_at)
               VALUES (?,?,?,?,?)
               ON CONFLICT(dxm_sku) DO UPDATE SET
                 adjust_qty=excluded.adjust_qty,
                 base_qty=excluded.base_qty,
                 remark=excluded.remark,
                 updated_at=excluded.updated_at""",
            (str(dxm_sku).strip(), adjust, base, remark, now),
        )

    return {
        "dxmSku": dxm_sku,
        "targetQty": int(target_qty),
        "calcInStock": base,
        "adjustQty": adjust,
    }


def clear_adjust(dxm_sku: str) -> bool:
    """撤销人工调整，回到系统算出来的在架值"""
    with conn() as c:
        cur = c.execute("DELETE FROM stock_adjust WHERE dxm_sku=?", (str(dxm_sku).strip(),))
        return cur.rowcount > 0


def list_adjust() -> dict[str, dict[str, Any]]:
    """所有人工调整过的 SKU"""
    out: dict[str, dict[str, Any]] = {}
    with conn() as c:
        try:
            for r in c.execute(
                "SELECT * FROM stock_adjust ORDER BY updated_at DESC"
            ).fetchall():
                out[r["dxm_sku"]] = {
                    "dxmSku": r["dxm_sku"],
                    "adjustQty": int(r["adjust_qty"] or 0),
                    "baseQty": int(r["base_qty"] or 0),
                    "remark": r["remark"] or "",
                    "updatedAt": r["updated_at"] or "",
                }
        except sqlite3.OperationalError:
            pass
    return out


def channel_summary() -> dict[str, Any]:
    """按采购渠道汇总（1688 / 拼多多）

    【为什么单独一个函数而不塞进 stock_by_sku】
      stock_by_sku 是按 SKU 聚合的台账，一个 SKU 可能既有 1688 入库
      又有拼多多入库（用户选的是「按入库批次标渠道」）。
      渠道统计必须回到 receipts 逐条累加，不能从 SKU 汇总里反推。

    返回：
      {
        channels: {
          "1688": {orderCount, receiptCount, qty, amount, ...},
          "pdd":  {...},
        },
        total: {...},
        details: [逐条入库明细，带渠道，供表格展示]
      }
    """
    import json as _json

    channels: dict[str, dict] = {
        "1688": _empty_channel("1688"),
        "pdd": _empty_channel("pdd"),
    }

    with conn() as c:
        rows = c.execute(
            """SELECT id, created_at, dxm_sku, product_name, spec_text,
                      received_qty, ali_skus, ali_order_ids, remark,
                      COALESCE(channel,'1688') AS channel
               FROM receipts ORDER BY id DESC"""
        ).fetchall()

    details: list[dict] = []
    for r in rows:
        ch = r["channel"] if r["channel"] in channels else "1688"
        cur = channels[ch]
        qty = int(r["received_qty"] or 0)
        cur["receiptCount"] += 1
        cur["qty"] += qty
        # 订单号：拼多多的订单号也存在 ali_order_ids 里，只是前缀不同
        for oid in (r["ali_order_ids"] or "").split(","):
            oid = oid.strip()
            if oid and oid not in cur["orderIds"]:
                cur["orderIds"].append(oid)
        details.append(
            {
                "id": r["id"],
                "createdAt": r["created_at"],
                "dxmSku": r["dxm_sku"],
                "productName": r["product_name"] or "",
                "specText": r["spec_text"] or "",
                "qty": qty,
                "aliSkus": [s for s in (r["ali_skus"] or "").split(",") if s.strip()],
                "orderIds": [o.strip() for o in (r["ali_order_ids"] or "").split(",") if o.strip()],
                "remark": r["remark"] or "",
                "channel": ch,
            }
        )

    for cur in channels.values():
        cur["orderCount"] = len(cur["orderIds"])
        cur["orderIds"] = cur["orderIds"][:50]  # 前端只需要看最近几条

    total = _empty_channel("total")
    for cur in channels.values():
        total["receiptCount"] += cur["receiptCount"]
        total["qty"] += cur["qty"]
        total["orderCount"] += cur["orderCount"]
    total["orderIds"] = total["orderIds"][:50]

    return {"channels": channels, "total": total, "details": details[:200]}


def _empty_channel(name: str) -> dict:
    return {
        "channel": name,
        "label": {"1688": "1688", "pdd": "拼多多", "total": "合计"}.get(name, name),
        "receiptCount": 0,
        "orderCount": 0,
        "qty": 0,
        "amount": 0.0,   # 金额待接拼多多订单明细后填充
        "orderIds": [],
    }


# ============ 退货提醒 ============

RETURN_SCHEMA = """
-- 1688 订单签收时间缓存：避免每次都去查物流详情（一单一次请求，较重）
CREATE TABLE IF NOT EXISTS ali_sign_cache (
    order_id   TEXT PRIMARY KEY,
    sign_time  TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

-- 退货提醒的处置状态：用户点「已申请退货」或「忽略」后记录，避免重复打扰
CREATE TABLE IF NOT EXISTS return_dismissed (
    order_id   TEXT PRIMARY KEY,
    dxm_sku    TEXT,
    action     TEXT NOT NULL,
    created_at TEXT NOT NULL
);
"""


def init_return() -> None:
    with conn() as c:
        c.executescript(RETURN_SCHEMA)


def get_sign_cache() -> dict[str, str]:
    with conn() as c:
        return {
            r["order_id"]: r["sign_time"]
            for r in c.execute("SELECT order_id, sign_time FROM ali_sign_cache")
        }


def save_sign_cache(pairs: dict[str, str]) -> None:
    """保存签收时间缓存（只增不删，历史签收时间不会变）"""
    if not pairs:
        return
    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    with conn() as c:
        for oid, t in pairs.items():
            if not oid or not t:
                continue
            c.execute(
                """INSERT INTO ali_sign_cache (order_id, sign_time, updated_at)
                   VALUES (?,?,?)
                   ON CONFLICT(order_id) DO NOTHING""",
                (oid, t, now),
            )


def dismiss_return(order_id: str, dxm_sku: str, action: str) -> None:
    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    with conn() as c:
        c.execute(
            """INSERT INTO return_dismissed (order_id, dxm_sku, action, created_at)
               VALUES (?,?,?,?)
               ON CONFLICT(order_id) DO UPDATE SET action=excluded.action,
                                                   created_at=excluded.created_at""",
            (order_id, dxm_sku, action, now),
        )


def list_return_dismissed() -> dict[str, str]:
    with conn() as c:
        return {
            r["order_id"]: r["action"]
            for r in c.execute("SELECT order_id, action FROM return_dismissed")
        }


def undismiss_return(order_id: str) -> None:
    with conn() as c:
        c.execute("DELETE FROM return_dismissed WHERE order_id=?", (order_id,))


def load_received_keys() -> set[str]:
    """返回「已确认入库」的键集合，用于在看板上标记哪些货已经入过库

    键的格式：
      "sku:1688SKU"            —— 该 1688 SKU 有入库记录
      "order:1688订单号"        —— 该订单有入库记录

    判断逻辑：已签收的商品如果已经入过库，就不该再显示「待确认入库」，
    否则用户会重复点击造成库存翻倍。
    """
    keys: set[str] = set()
    with conn() as c:
        try:
            rows = c.execute("SELECT ali_skus, ali_order_ids FROM receipts").fetchall()
        except Exception:
            return keys
        for r in rows:
            for a in (r["ali_skus"] or "").split(","):
                a = a.strip()
                if a:
                    keys.add(f"sku:{a}")
            for o in (r["ali_order_ids"] or "").split(","):
                o = o.strip()
                if o:
                    keys.add(f"order:{o}")
    return keys
