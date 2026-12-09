"""SQLite 存储：保存每次采集的快照，支持历史趋势查询

【表设计】
  snapshots   一次采集的汇总（时间点 + 总量指标）
  snapshot_rows  该次采集的每个 SKU 明细
  events      预警事件（首次进入 5 天/4 天/超期时记一条，避免重复通知）
"""
from __future__ import annotations

import json
import sqlite3
from contextlib import contextmanager
from datetime import datetime
from typing import Any, Iterator

from .config import DB_PATH

SCHEMA = """
CREATE TABLE IF NOT EXISTS snapshots (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at  TEXT NOT NULL,
    sku_count   INTEGER,
    in_transit  INTEGER,
    warn5       INTEGER,
    warn4       INTEGER,
    overdue     INTEGER,
    summary     TEXT
);

CREATE TABLE IF NOT EXISTS snapshot_rows (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    snapshot_id  INTEGER NOT NULL,
    dxm_sku      TEXT,
    ali_skus     TEXT,
    product_name TEXT,
    in_transit   INTEGER,
    trace_status TEXT,
    deadline     TEXT,
    days_left    INTEGER,
    alert        TEXT,
    -- 已签收件数：不持久化的话重启后这些行签收量为 0，
    -- 会被当成「什么都没有」从看板丢弃（导致看板少掉大半行）
    received_qty INTEGER DEFAULT 0,
    -- 最早下单时间：用于判断「签收是否太久远」，丢了会把历史老单当待入库
    earliest_order_time TEXT,
    -- 1688 订单号（逗号分隔）与运单号
    -- 预警页的「1688 物流」列要用订单号拼详情页链接；
    -- 不存的话重启后链接全变成空的，点进去看不到物流。
    ali_order_ids TEXT,
    mail_no       TEXT,
    offer_id      TEXT,
    -- 按 1688 SKU 拆分的物流明细（JSON 数组）
    -- 一个店小秘 SKU 可能对应多个 1688 SKU，各自有独立订单和物流；
    -- 不存的话重启后无法区分，只能退化成「一个状态配一个链接」而错配。
    ali_details   TEXT,
    FOREIGN KEY (snapshot_id) REFERENCES snapshots(id)
);

CREATE TABLE IF NOT EXISTS events (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL,
    dxm_sku    TEXT,
    level      TEXT,
    days_left  INTEGER,
    message    TEXT
);

CREATE INDEX IF NOT EXISTS idx_rows_snap ON snapshot_rows(snapshot_id);
CREATE INDEX IF NOT EXISTS idx_rows_sku  ON snapshot_rows(dxm_sku);
CREATE INDEX IF NOT EXISTS idx_events_sku ON events(dxm_sku);
"""


@contextmanager
def conn() -> Iterator[sqlite3.Connection]:
    c = sqlite3.connect(DB_PATH)
    c.row_factory = sqlite3.Row
    try:
        yield c
        c.commit()
    finally:
        c.close()


def init_db() -> None:
    with conn() as c:
        c.executescript(SCHEMA)
        # 【迁移】旧库缺这些列，逐列补上（幂等）
        existing = {
            r["name"]
            for r in c.execute("PRAGMA table_info(snapshot_rows)").fetchall()
        }
        if "received_qty" not in existing:
            c.execute(
                "ALTER TABLE snapshot_rows ADD COLUMN received_qty INTEGER DEFAULT 0"
            )
        if "earliest_order_time" not in existing:
            c.execute(
                "ALTER TABLE snapshot_rows ADD COLUMN earliest_order_time TEXT"
            )
        # 1688 订单号/运单号/商品 ID：预警页的物流链接要用
        for col in ("ali_order_ids", "mail_no", "offer_id", "ali_details"):
            if col not in existing:
                c.execute(f"ALTER TABLE snapshot_rows ADD COLUMN {col} TEXT")


def save_snapshot(rows: list[dict[str, Any]], summary: dict[str, Any]) -> int:
    """保存一次采集结果，返回 snapshot id"""
    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    with conn() as c:
        cur = c.execute(
            """INSERT INTO snapshots
               (created_at, sku_count, in_transit, warn5, warn4, overdue, summary)
               VALUES (?,?,?,?,?,?,?)""",
            (
                now,
                summary.get("skuCount", 0),
                summary.get("inTransitTotal", 0),
                summary.get("warn5", 0),
                summary.get("warn4", 0),
                summary.get("overdue", 0),
                json.dumps(summary, ensure_ascii=False),
            ),
        )
        sid = cur.lastrowid
        c.executemany(
            """INSERT INTO snapshot_rows
               (snapshot_id, dxm_sku, ali_skus, product_name,
                in_transit, trace_status, deadline, days_left, alert,
                received_qty, earliest_order_time,
                ali_order_ids, mail_no, offer_id, ali_details)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
            [
                (
                    sid,
                    r.get("dxmSku", ""),
                    ",".join(r.get("aliSkus") or []),
                    r.get("productName", "")[:120],
                    r.get("inTransitQty", 0),
                    r.get("traceStatus", ""),
                    r.get("deadline", ""),
                    r.get("daysLeft"),
                    r.get("alert", ""),
                    # 已签收件数：不持久化重启后会变成 0，整行被丢弃
                    int(r.get("receivedQty") or 0),
                    # 最早下单时间：判断「签收是否太久远」要用
                    r.get("earliestOrderTime") or "",
                    # 1688 订单号/运单号/offerId：预警页拼物流详情链接要用
                    ",".join(r.get("aliOrderIds") or []),
                    r.get("mailNo") or "",
                    r.get("offerId") or "",
                    # 按 1688 SKU 拆分的物流明细：重启后仍能正确配对状态与链接
                    json.dumps(r.get("aliDetails") or {}, ensure_ascii=False),
                )
                for r in rows
            ],
        )
        return sid


def save_events(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """记录预警事件：同一 SKU 同一级别只记一次

    返回本次「新产生」的事件（即前一次采集没有的），供前端高亮。
    """
    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    new_events: list[dict[str, Any]] = []
    with conn() as c:
        for r in rows:
            lvl = r.get("alert")
            if lvl not in ("warn5", "warn4", "overdue"):
                continue
            sku = r.get("dxmSku") or ",".join(r.get("aliSkus") or [])
            exists = c.execute(
                "SELECT 1 FROM events WHERE dxm_sku=? AND level=? LIMIT 1",
                (sku, lvl),
            ).fetchone()
            if exists:
                continue
            msg = {
                "warn5": f"距签收时限还剩 5 天",
                "warn4": f"距签收时限仅剩 4 天",
                "overdue": f"已超过签收时限 {abs(r.get('daysLeft') or 0)} 天",
            }[lvl]
            c.execute(
                """INSERT INTO events (created_at, dxm_sku, level, days_left, message)
                   VALUES (?,?,?,?,?)""",
                (now, sku, lvl, r.get("daysLeft"), msg),
            )
            new_events.append(
                {
                    "time": now,
                    "sku": sku,
                    "level": lvl,
                    "daysLeft": r.get("daysLeft"),
                    "message": msg,
                    "productName": r.get("productName", ""),
                }
            )
    return new_events


def list_events(limit: int = 200) -> list[dict[str, Any]]:
    with conn() as c:
        rows = c.execute(
            "SELECT * FROM events ORDER BY id DESC LIMIT ?", (limit,)
        ).fetchall()
        return [dict(r) for r in rows]


def list_snapshots(limit: int = 100) -> list[dict[str, Any]]:
    with conn() as c:
        rows = c.execute(
            "SELECT * FROM snapshots ORDER BY id DESC LIMIT ?", (limit,)
        ).fetchall()
        return [dict(r) for r in rows]


def trend(days: int = 30) -> list[dict[str, Any]]:
    """按天取每天最后一次采集的在途总量，用于画趋势"""
    with conn() as c:
        rows = c.execute(
            """SELECT date(created_at) AS d,
                      MAX(id) AS last_id
               FROM snapshots
               GROUP BY date(created_at)
               ORDER BY d DESC
               LIMIT ?""",
            (days,),
        ).fetchall()
        out = []
        for r in rows:
            s = c.execute(
                "SELECT * FROM snapshots WHERE id=?", (r["last_id"],)
            ).fetchone()
            if s:
                out.append(dict(s))
        return list(reversed(out))


def latest_snapshot_rows() -> tuple[list[dict], dict | None]:
    """取最近一次采集的明细与汇总，用于服务重启后快速恢复看板

    返回 (rows, snapshot_info)
    rows 的结构与 save_snapshot 写入前一致（可直接喂给 build_stock_board）
    """
    with conn() as c:
        snap = c.execute(
            "SELECT * FROM snapshots ORDER BY id DESC LIMIT 1"
        ).fetchone()
        if not snap:
            return [], None
        rows = c.execute(
            "SELECT * FROM snapshot_rows WHERE snapshot_id=? ORDER BY id",
            (snap["id"],),
        ).fetchall()

        out: list[dict] = []
        for r in rows:
            ali = [a for a in (r["ali_skus"] or "").split(",") if a]

            def _str_col(name: str) -> str:
                """读新增列（旧快照行没有该列时为 NULL）"""
                try:
                    return r[name] or ""
                except (IndexError, KeyError):
                    return ""

            def _json_col(name: str) -> dict:
                """读 JSON 列，解析失败按空对象处理（旧快照没有该列）"""
                raw = _str_col(name)
                if not raw:
                    return {}
                try:
                    val = json.loads(raw)
                    return val if isinstance(val, dict) else {}
                except (ValueError, TypeError):
                    return {}

            def _int_col(name: str) -> int:
                try:
                    return int(r[name] or 0)
                except (IndexError, KeyError, TypeError):
                    return 0

            # 已签收件数：优先 received_qty，旧快照没写该列时用切分列求和兜底。
            # 不还原的话这些行签收量为 0，会被 build_stock_board 当成空行整行丢弃，
            # 导致「明明还有已签收待入库」的 SKU 从看板上消失。
            recent_recv = _int_col("recent_received")
            old_recv = _int_col("old_received")
            received_total = _int_col("received_qty") or (recent_recv + old_recv)

            out.append(
                {
                    "dxmSku": r["dxm_sku"] or "",
                    "aliSkus": ali,
                    "productName": r["product_name"] or "",
                    "specText": "",
                    "imageUrl": "",
                    "inTransitQty": r["in_transit"] or 0,
                    "receivedQty": received_total,
                    "traceStatus": r["trace_status"] or "",
                    "mailNo": _str_col("mail_no"),
                    "traceRemark": "",
                    # 1688 订单号：预警页拼物流详情链接要用
                    "aliOrderIds": [
                        x for x in _str_col("ali_order_ids").split(",") if x
                    ],
                    "offerId": _str_col("offer_id"),
                    # 按 1688 SKU 拆分的物流明细：保证重启后状态与链接仍能一一对应
                    "aliDetails": _json_col("ali_details"),
                    "dxmOrderIds": [],
                    "deadline": r["deadline"] or "",
                    "daysLeft": r["days_left"],
                    "alert": r["alert"] or "normal",
                    # 最早下单时间：判断「签收是否过期」要用，丢了会把老单算进待入库
                    "earliestOrderTime": _str_col("earliest_order_time"),
                    "unmapped": not r["dxm_sku"],
                }
            )
        return out, dict(snap)


# ============ 占用数据持久化 ============
# 占用来自店小秘未交运订单（含缺货），采集较慢。存下来供重启后恢复。
OCCUPY_SCHEMA = """
CREATE TABLE IF NOT EXISTS occupy_cache (
    dxm_sku    TEXT PRIMARY KEY,
    qty        INTEGER NOT NULL,
    by_state   TEXT,
    orders     TEXT,
    updated_at TEXT NOT NULL,
    -- 商品信息：预警页要展示图片/名称/规格，否则每行都是空白
    product_name TEXT,
    spec_text    TEXT,
    image_url    TEXT,
    deadline     TEXT,
    -- 有货/缺货 件数（取自商品项 isStockOut）
    by_stock     TEXT
);
"""


def init_occupy() -> None:
    with conn() as c:
        c.executescript(OCCUPY_SCHEMA)
        # 【迁移】旧库缺这些列，逐列补上（幂等）
        existing = {
            r["name"] for r in c.execute("PRAGMA table_info(occupy_cache)").fetchall()
        }
        for col, typ in (
            ("product_name", "TEXT"),
            ("spec_text", "TEXT"),
            ("image_url", "TEXT"),
            ("deadline", "TEXT"),
            ("by_stock", "TEXT"),
        ):
            if col not in existing:
                c.execute(f"ALTER TABLE occupy_cache ADD COLUMN {col} {typ}")


def save_occupying(occupying: dict[str, dict]) -> None:
    """保存占用快照（整体替换，因为占用是实时变化的）

    【为什么连商品信息一起存】
      预警页要显示商品图/名称/规格。只存数量的话，
      服务重启从快照恢复后整页都是空白行，看不出是哪个商品。
    """
    now = __import__("datetime").datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    with conn() as c:
        c.execute("DELETE FROM occupy_cache")
        for sku, v in occupying.items():
            c.execute(
                """INSERT INTO occupy_cache
                   (dxm_sku, qty, by_state, orders, updated_at,
                    product_name, spec_text, image_url, deadline, by_stock)
                   VALUES (?,?,?,?,?,?,?,?,?,?)""",
                (
                    sku,
                    int(v.get("qty") or 0),
                    json.dumps(v.get("byState") or {}, ensure_ascii=False),
                    json.dumps(v.get("orders") or [], ensure_ascii=False),
                    now,
                    v.get("name") or "",
                    v.get("spec") or "",
                    v.get("image") or "",
                    v.get("deadline") or "",
                    json.dumps(v.get("byStock") or {}, ensure_ascii=False),
                ),
            )


def load_occupying() -> dict[str, dict]:
    """读取占用快照"""

    def _col(r, name: str) -> str:
        """读新增列（旧快照可能没有该列）"""
        try:
            return r[name] or ""
        except (IndexError, KeyError):
            return ""

    with conn() as c:
        try:
            rows = c.execute("SELECT * FROM occupy_cache").fetchall()
        except Exception:
            return {}
        out: dict[str, dict] = {}
        for r in rows:
            out[r["dxm_sku"]] = {
                "qty": r["qty"],
                "byState": json.loads(r["by_state"] or "{}"),
                "byStock": json.loads(_col(r, "by_stock") or "{}"),
                "orders": json.loads(r["orders"] or "[]"),
                "name": _col(r, "product_name"),
                "spec": _col(r, "spec_text"),
                "image": _col(r, "image_url"),
                "deadline": _col(r, "deadline"),
                "states": list(json.loads(r["by_state"] or "{}").keys()),
            }
        return out


# ============ 1688 SKU → OfferId 缓存 ============
# 1688 商品详情页必须用 offerId 拼 URL（skuId 拼不出来）。
# 订单接口里能拿到对应关系，存下来供「点击商品跳转」使用，
# 尤其是纯占用行（没有在途数据）也要能跳过去。
OFFER_SCHEMA = """
CREATE TABLE IF NOT EXISTS ali_offer_map (
    ali_sku    TEXT PRIMARY KEY,
    offer_id   TEXT NOT NULL,
    product_name TEXT,
    image_url  TEXT,
    updated_at TEXT NOT NULL
);
"""


def init_offer() -> None:
    with conn() as c:
        c.executescript(OFFER_SCHEMA)


def save_offer_map(mapping_: dict[str, dict]) -> None:
    """保存/更新 SKU → OfferId 映射

    mapping_: {aliSku: {"offerId":..., "productName":..., "imageUrl":...}}
    """
    if not mapping_:
        return
    now = __import__("datetime").datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    with conn() as c:
        for sku, v in mapping_.items():
            oid = v.get("offerId") or ""
            if not sku or not oid:
                continue
            c.execute(
                """INSERT INTO ali_offer_map
                   (ali_sku, offer_id, product_name, image_url, updated_at)
                   VALUES (?,?,?,?,?)
                   ON CONFLICT(ali_sku) DO UPDATE SET
                     offer_id=excluded.offer_id,
                     product_name=excluded.product_name,
                     image_url=excluded.image_url,
                     updated_at=excluded.updated_at""",
                (
                    sku,
                    oid,
                    (v.get("productName") or "")[:200],
                    v.get("imageUrl") or "",
                    now,
                ),
            )


def load_offer_map() -> dict[str, str]:
    """读取 {aliSku: offerId}"""
    with conn() as c:
        try:
            rows = c.execute("SELECT ali_sku, offer_id FROM ali_offer_map").fetchall()
        except Exception:
            return {}
        return {r["ali_sku"]: r["offer_id"] for r in rows}


def load_offer_detail() -> dict[str, dict]:
    """读取完整信息 {aliSku: {offerId, productName, imageUrl}}

    看板里纯占用行（无 1688 在途数据）的商品名、图片只能从这里补。
    """
    with conn() as c:
        try:
            rows = c.execute(
                "SELECT ali_sku, offer_id, product_name, image_url FROM ali_offer_map"
            ).fetchall()
        except Exception:
            return {}
        return {
            r["ali_sku"]: {
                "offerId": r["offer_id"],
                "productName": r["product_name"] or "",
                "imageUrl": r["image_url"] or "",
            }
            for r in rows
        }


# ============ 用户手动移除的映射（黑名单） ============
# 【为什么需要】
#   用户在界面上把某条 1688 SKU → 店小秘 SKU 的映射删掉，
#   但该 1688 SKU 的在途订单还在，下次采集重算时会被"捡回来"。
#   记录到黑名单后，重算时跳过这些 SKU，尊重用户的删除。
EXCLUDE_SCHEMA = """
CREATE TABLE IF NOT EXISTS ali_sku_excluded (
    ali_sku    TEXT PRIMARY KEY,
    dxm_sku    TEXT,
    created_at TEXT NOT NULL
);
"""


def init_excluded() -> None:
    with conn() as c:
        c.executescript(EXCLUDE_SCHEMA)


def exclude_ali_sku(ali_sku: str, dxm_sku: str = "") -> None:
    """把某个 1688 SKU 加入排除列表"""
    now = __import__("datetime").datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    with conn() as c:
        c.execute(
            """INSERT INTO ali_sku_excluded (ali_sku, dxm_sku, created_at)
               VALUES (?,?,?)
               ON CONFLICT(ali_sku) DO UPDATE SET
                 dxm_sku=excluded.dxm_sku, created_at=excluded.created_at""",
            (str(ali_sku).strip(), dxm_sku, now),
        )


def unexclude_ali_sku(ali_sku: str) -> None:
    with conn() as c:
        c.execute("DELETE FROM ali_sku_excluded WHERE ali_sku=?", (str(ali_sku).strip(),))


def load_excluded() -> set[str]:
    """读取被排除的 1688 SKU 集合"""
    with conn() as c:
        try:
            rows = c.execute("SELECT ali_sku FROM ali_sku_excluded").fetchall()
        except Exception:
            return set()
        return {r["ali_sku"] for r in rows}


def list_excluded() -> list[dict]:
    with conn() as c:
        try:
            rows = c.execute(
                "SELECT * FROM ali_sku_excluded ORDER BY created_at DESC"
            ).fetchall()
        except Exception:
            return []
        return [dict(r) for r in rows]
