"""已下架商品名单（Temu 商品基础信息-已下架.xlsx）

【为什么需要】
  Temu 后台已经下架/删除的商品，店小秘里仍残留订单与占用数据。
  这些 SKU 不会再补货，留在「在架库存」看板里只会造成负库存噪音。
  把下架名单导入后，看板默认隐藏这些 SKU。

【匹配口径】
  店内 SKU = 模板里的「SKU ID」列（与看板 dxmSku 同一套编号）。
  注意不是 SKU货号、也不是 SPU ID。
"""
from __future__ import annotations

import sqlite3
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path
from typing import Any

from .config import DB_PATH

# 默认导入源：用户桌面上的导出文件
DEFAULT_EXCEL = Path.home() / "Desktop" / "temu" / "商品基础信息-已下架.xlsx"

SCHEMA = """
CREATE TABLE IF NOT EXISTS delisted_sku (
    dxm_sku     TEXT PRIMARY KEY,
    spu_id      TEXT,
    sku_id      TEXT NOT NULL,
    title       TEXT,
    imported_at TEXT NOT NULL
);

-- 导入元信息：来源文件、时间、文件修改时间（用于判断是否需要重新导入）
CREATE TABLE IF NOT EXISTS delisted_meta (
    key   TEXT PRIMARY KEY,
    value TEXT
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


def _read_excel(path: Path) -> list[dict[str, str]]:
    """读取导出表：商品标题 / SPU ID / SKC ID / SKU ID

    表头可能带空格或换行，所以按关键字定位列，不写死列序。
    """
    import openpyxl

    wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
    ws = wb.worksheets[0]
    rows_iter = ws.iter_rows(values_only=True)

    header = next(rows_iter, None) or ()
    idx: dict[str, int] = {}
    for i, h in enumerate(header):
        name = str(h or "").replace(" ", "").replace("\n", "").upper()
        if "标题" in name:
            idx.setdefault("title", i)
        elif name.startswith("SPU"):
            idx["spu"] = i
        elif name.startswith("SKU") and "货号" not in name:
            idx["sku"] = i

    out: list[dict[str, str]] = []
    if "sku" not in idx:
        wb.close()
        return out

    seen: set[str] = set()
    for row in rows_iter:
        def cell(k: str) -> str:
            i = idx.get(k)
            if i is None or i >= len(row):
                return ""
            v = row[i]
            return str(v).strip() if v is not None else ""

        sku = cell("sku")
        if not sku or sku in seen:
            continue
        seen.add(sku)
        out.append({"skuId": sku, "spuId": cell("spu"), "title": cell("title")})
    wb.close()
    return out


def import_from_excel(path: str | Path | None = None) -> dict[str, Any]:
    """用 Excel 整体替换已下架名单（幂等：重复导入结果一致）"""
    p = Path(path) if path else DEFAULT_EXCEL
    if not p.exists():
        return {"ok": False, "error": f"文件不存在：{p}"}

    items = _read_excel(p)
    if not items:
        return {"ok": False, "error": "未解析到 SKU ID 列，请检查导出文件格式"}

    init()  # 首次导入时表可能还不存在

    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    with conn() as c:
        c.execute("DELETE FROM delisted_sku")
        c.executemany(
            """INSERT OR REPLACE INTO delisted_sku
               (dxm_sku, spu_id, sku_id, title, imported_at)
               VALUES (?,?,?,?,?)""",
            [(it["skuId"], it["spuId"], it["skuId"], it["title"][:200], now) for it in items],
        )
        c.execute(
            """INSERT OR REPLACE INTO delisted_meta (key, value) VALUES ('source', ?)""",
            (str(p),),
        )
        c.execute(
            """INSERT OR REPLACE INTO delisted_meta (key, value) VALUES ('imported_at', ?)""",
            (now,),
        )
        c.execute(
            """INSERT OR REPLACE INTO delisted_meta (key, value) VALUES ('mtime', ?)""",
            (str(p.stat().st_mtime),),
        )

    return {"ok": True, "count": len(items), "source": str(p), "importedAt": now}


def load_set() -> set[str]:
    """已下架店小秘 SKU 集合（看板过滤用）"""
    with conn() as c:
        try:
            rows = c.execute("SELECT dxm_sku FROM delisted_sku").fetchall()
        except sqlite3.OperationalError:
            return set()
        return {r["dxm_sku"] for r in rows}


def meta() -> dict[str, str]:
    with conn() as c:
        try:
            rows = c.execute("SELECT key, value FROM delisted_meta").fetchall()
        except sqlite3.OperationalError:
            return {}
        return {r["key"]: r["value"] for r in rows}


def list_all(limit: int = 500) -> list[dict]:
    with conn() as c:
        try:
            rows = c.execute(
                "SELECT * FROM delisted_sku ORDER BY sku_id LIMIT ?", (limit,)
            ).fetchall()
        except sqlite3.OperationalError:
            return []
        return [dict(r) for r in rows]


def clear() -> None:
    with conn() as c:
        c.execute("DELETE FROM delisted_sku")
        c.execute("DELETE FROM delisted_meta")


def auto_import_if_stale() -> dict[str, Any] | None:
    """启动时若源文件比上次导入更新，则自动重新导入

    只在有默认文件时生效，失败不阻断服务启动。
    """
    p = DEFAULT_EXCEL
    if not p.exists():
        return None
    try:
        m = meta()
        last_mtime = float(m.get("mtime") or 0)
        if p.stat().st_mtime <= last_mtime and load_set():
            return None
        return import_from_excel(p)
    except Exception as exc:  # 启动阶段不能因导入失败挂掉
        print(f"[warn] 已下架名单自动导入失败: {exc}")
        return None
