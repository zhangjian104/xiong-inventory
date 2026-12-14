"""SKU 映射管理

【数据来源优先级】
  1. data/sku_map.json —— 用户手动维护/程序补录的映射（可写）
  2. backend/seed/sku_map.json —— 内置种子映射（只读，随仓库分发）

【为什么要有种子映射】
  data/ 目录被 .gitignore 排除（含登录 Cookie 与业务数据库），
  所以全新克隆的仓库里没有 data/sku_map.json。
  没有映射表时所有商品都显示「未映射」，核心功能等于不可用。
  因此把初始映射作为只读种子随代码一起分发，
  首次运行时自动播种到 data/sku_map.json，之后用户改动只写后者。

【映射方向】
  1688SKU → 店小秘SKU。注意是「多对一」：多个 1688 SKU 可对应同一个店小秘 SKU
  （同款商品多渠道采购），所以反向查询要聚合。
"""
from __future__ import annotations

import json
from pathlib import Path

from .config import DATA_DIR

MAP_PATH = DATA_DIR / "sku_map.json"
DISMISS_PATH = DATA_DIR / "dismissed_skus.json"
# 种子映射：随代码分发，只读
SEED_PATH = Path(__file__).parent / "seed" / "sku_map.json"


def _load(path: Path) -> dict:
    if not path.exists():
        return {}
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return {}


def _save(path: Path, data: dict) -> None:
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")


def _seed_if_empty() -> None:
    """首次运行时把种子映射播种到 data/sku_map.json

    【只在文件不存在时播种】
      一旦用户改过映射，data/sku_map.json 就是唯一事实来源。
      每次启动都覆盖会把用户的修改冲掉，所以只在缺失时铺一次。
    """
    if MAP_PATH.exists():
        return
    seed = _load(SEED_PATH)
    if not seed:
        return
    MAP_PATH.parent.mkdir(parents=True, exist_ok=True)
    _save(MAP_PATH, seed)


def init() -> None:
    """启动时调用：确保映射表就绪"""
    _seed_if_empty()


# ============ 映射读写 ============

def load_map() -> dict[str, str]:
    """返回 {1688SKU: 店小秘SKU}

    文件不存在时先尝试用种子映射播种，保证新克隆的仓库开箱可用。
    """
    if not MAP_PATH.exists():
        _seed_if_empty()
    return _load(MAP_PATH)


def set_mapping(ali_sku: str, dxm_sku: str, meta: dict | None = None) -> None:
    """写入一条映射（自动记录补录时间与商品信息，便于追溯）"""
    m = load_map()
    m[str(ali_sku).strip()] = str(dxm_sku).strip()
    _save(MAP_PATH, m)
    if meta:
        extra = _load(DATA_DIR / "map_meta.json")
        extra[str(ali_sku).strip()] = meta
        _save(DATA_DIR / "map_meta.json", extra)


def delete_mapping(ali_sku: str) -> None:
    m = load_map()
    m.pop(str(ali_sku).strip(), None)
    _save(MAP_PATH, m)


def lookup_dxm(ali_sku: str) -> str:
    return load_map().get(str(ali_sku).strip(), "")


def lookup_ali_list(dxm_sku: str) -> list[str]:
    """反查：一个店小秘 SKU 对应的所有 1688 SKU"""
    return [a for a, d in load_map().items() if d == str(dxm_sku).strip()]


def all_dxm_skus() -> list[str]:
    return sorted(set(load_map().values()))


# ============ 忽略列表 ============

def load_dismissed() -> set[str]:
    return set(_load(DISMISS_PATH).get("skus", []))


def dismiss(ali_sku: str) -> None:
    d = load_dismissed()
    d.add(str(ali_sku).strip())
    _save(DISMISS_PATH, {"skus": sorted(d)})


def undismiss(ali_sku: str) -> None:
    d = load_dismissed()
    d.discard(str(ali_sku).strip())
    _save(DISMISS_PATH, {"skus": sorted(d)})


def import_map(pairs: list[dict]) -> int:
    """批量导入 [{aliSku, dxmSku}]，返回导入条数"""
    m = load_map()
    n = 0
    for p in pairs:
        a = str(p.get("aliSku") or "").strip()
        d = str(p.get("dxmSku") or "").strip()
        if a and d and len(d) >= 5:
            m[a] = d
            n += 1
    _save(MAP_PATH, m)
    return n
