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
    remark      TEXT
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


# ============ 入库 ============

def create_receipt(payload: dict[str, Any]) -> int:
    """生成一条入库单（用户确认收货时调用）"""
    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    with conn() as c:
        cur = c.execute(
            """INSERT INTO receipts
               (created_at, ali_skus, dxm_sku, product_name, spec_text, image_url,
                expected_qty, received_qty, ali_order_ids, remark)
               VALUES (?,?,?,?,?,?,?,?,?,?)""",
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

    for v in result.values():
        # 在架 = 入库累计 − 发货成功累计
        raw = v["receivedTotal"] - v["shippedTotal"]
        # 【为什么不能直接显示负数】真实在架件数不可能小于 0。
        # 出现负数只说明「该 SKU 的入库记录不完整」——12-08 才开始录入入库，
        # 更早的入库（货早卖完了）没进系统。此时如实显示负数会让人误以为
        # 库存算错了，正确做法是夹到 0，并把超出量单独记为 overflowQty，
        # 供前端提示「发货量大于入库量，入库记录需补录」。
        v["inStock"] = raw if raw > 0 else 0
        v["overflowQty"] = -raw if raw < 0 else 0
    return result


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
