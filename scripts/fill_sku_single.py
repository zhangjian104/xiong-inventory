"""给单个 xlsx 的每个工作表新增「店小秘SKU」列。

匹配：Excel「客户单号」 ↔ 店小秘发货成功订单的 packageNumber
取值：productList[].productSubSku，为空时回退顶层 sku 字段
多 SKU 用 " / " 连接

用法：
  python3 fill_sku_single.py <xlsx路径>

原文件会先备份（同名 .bak-时间戳.xlsx）。
"""
import shutil
import sys
from datetime import datetime
from pathlib import Path

import openpyxl

sys.path.insert(0, str(Path(__file__).parent.parent))
from backend import collector

COL_SKU = 12          # 新增列（原表 11 列，第 12 列空白）
HEADER = "店小秘SKU"
SEP = " / "


def fetch_raw_shipped(max_orders: int = 4000):
    """拉取「发货成功」原始订单（保留 trackingNumber 等字段）"""
    sess = collector._dxm_session()
    first = collector._dxm_page(
        sess, collector.DXM_STATE_SHIPPED, 1, 100,
        extra=collector.DXM_SHIPPED_SUCCESS_EXTRA,
    )
    total_page = first.get("totalPage", 1) or 1
    raw = list(first.get("list") or [])
    page = 2
    while page <= total_page and len(raw) < max_orders:
        p = collector._dxm_page(
            sess, collector.DXM_STATE_SHIPPED, page, 100,
            extra=collector.DXM_SHIPPED_SUCCESS_EXTRA,
        )
        lst = p.get("list") or []
        if not lst:
            break
        raw.extend(lst)
        page += 1
    return raw[:max_orders]


def build_index(orders):
    """packageNumber → {skus, trackings, orderCount}"""
    idx = {}
    for o in orders:
        pkg = (o.get("packageNumber") or "").strip()
        if not pkg:
            continue
        node = idx.setdefault(pkg, {"skus": [], "trackings": [], "orderCount": 0})
        node["orderCount"] += 1

        trk = (o.get("trackingNumber") or "").strip()
        if trk and trk not in node["trackings"]:
            node["trackings"].append(trk)

        got = False
        for p in (o.get("productList") or []):
            s = str(p.get("productSubSku") or p.get("productSku") or "").strip()
            if s:
                got = True
                if s not in node["skus"]:
                    node["skus"].append(s)
        if not got:
            raw = str(o.get("sku") or "").strip()
            if raw:
                for s in raw.replace("，", ",").split(","):
                    s = s.strip()
                    if s and s not in node["skus"]:
                        node["skus"].append(s)
    return idx


def main():
    if len(sys.argv) < 2:
        print("用法: python3 fill_sku_single.py <xlsx路径>")
        return 1

    target = Path(sys.argv[1]).expanduser()
    if not target.exists():
        print(f"文件不存在: {target}")
        return 1

    # 备份
    ts = datetime.now().strftime("%Y%m%d-%H%M%S")
    backup = target.with_name(f"{target.stem}.bak-{ts}{target.suffix}")
    shutil.copy2(target, backup)
    print(f"已备份 → {backup.name}")

    # 拉店小秘数据
    print("拉取店小秘「发货成功」数据…")
    orders = fetch_raw_shipped(max_orders=4000)
    idx = build_index(orders)
    print(f"  {len(orders)} 单 / {len(idx)} 个 packageNumber\n")

    wb = openpyxl.load_workbook(target)
    total_f = total_e = total_m = 0
    unmatched = []

    for sh in wb.sheetnames:
        ws = wb[sh]
        if ws.max_row < 2:
            continue

        head = ws.cell(1, COL_SKU)
        if not head.value:
            head.value = HEADER

        filled = empty = mism = 0
        for r in range(2, ws.max_row + 1):
            cust = ws.cell(r, 2).value
            track = ws.cell(r, 5).value
            cust = str(cust).strip() if cust else ""
            track = str(track).strip() if track else ""
            if not cust:
                continue

            node = idx.get(cust)
            if not node or not node["skus"]:
                empty += 1
                if len(unmatched) < 20:
                    unmatched.append({"sheet": sh, "row": r, "cust": cust, "track": track})
                continue

            ws.cell(r, COL_SKU).value = SEP.join(node["skus"])
            filled += 1

            if track and node["trackings"] and track not in node["trackings"]:
                mism += 1

        print(f"  [{sh}] 填入 {filled} 行，未匹配 {empty} 行"
              + (f"，跟踪号不一致 {mism} 行" if mism else ""))
        total_f += filled
        total_e += empty
        total_m += mism

    wb.save(target)
    wb.close()
    print(f"\n已保存 → {target.name}")
    print(f"合计: 填入 {total_f} 行 / 未匹配 {total_e} 行 / 跟踪号不一致 {total_m} 行")

    if unmatched:
        print("\n未匹配样本:")
        for u in unmatched:
            print(f"  [{u['sheet']}] 行{u['row']} 客户单号={u['cust']} 跟踪={u['track']}")

    return 0


if __name__ == "__main__":
    sys.exit(main())
