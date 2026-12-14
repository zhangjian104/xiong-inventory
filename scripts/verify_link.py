"""验证两个文件能否通过店小秘订单关联。

销售文件：PO-100-xxx      → 店小秘 orderId
运费文件：XM2J44Dxxxxx    → 店小秘 packageNumber

如果都能对上，就能精确关联销售与运费，而不是靠总数硬算。

【用法】
  python3 verify_link.py <销售文件.xlsx> <运费文件.xlsx>
  结果写入 /tmp/order_pkg_map.json 供 export_profit_matched.py 使用
"""
import json
import sys
import warnings
from pathlib import Path

import openpyxl

warnings.filterwarnings("ignore")
sys.path.insert(0, str(Path(__file__).parent.parent))
from backend import collector

if len(sys.argv) < 3:
    print("用法: python3 verify_link.py <销售文件.xlsx> <运费文件.xlsx>")
    sys.exit(1)

SALE = Path(sys.argv[1]).expanduser()
FREIGHT = Path(sys.argv[2]).expanduser()


def load_sale_pos():
    wb = openpyxl.load_workbook(SALE, data_only=True)
    ws = wb["Sheet1"]
    pos = []
    for r in range(3, ws.max_row + 1):
        po = ws.cell(r, 1).value
        if not po:
            continue
        pos.append(str(po).strip())
    wb.close()
    return pos


def load_freight_pkgs():
    wb = openpyxl.load_workbook(FREIGHT, data_only=True)
    ws = wb["Sheet1"]
    pkgs = []
    for r in range(2, ws.max_row + 1):
        c = ws.cell(r, 2).value
        if not c:
            continue
        pkgs.append(str(c).strip())
    wb.close()
    return pkgs


def main():
    sale_pos = load_sale_pos()
    freight_pkgs = load_freight_pkgs()
    print(f"销售文件 PO 单号: {len(sale_pos)} 个（去重 {len(set(sale_pos))}）")
    print(f"运费文件 客户单号: {len(freight_pkgs)} 个（去重 {len(set(freight_pkgs))}）")

    # 拉店小秘发货成功订单，建立 orderId ↔ packageNumber 映射
    print("\n拉取店小秘订单…")
    sess = collector._dxm_session()
    first = collector._dxm_page(
        sess, collector.DXM_STATE_SHIPPED, 1, 100,
        extra=collector.DXM_SHIPPED_SUCCESS_EXTRA,
    )
    total_page = first.get("totalPage", 1) or 1
    raw = list(first.get("list") or [])
    for page in range(2, total_page + 1):
        p = collector._dxm_page(
            sess, collector.DXM_STATE_SHIPPED, page, 100,
            extra=collector.DXM_SHIPPED_SUCCESS_EXTRA,
        )
        lst = p.get("list") or []
        if not lst:
            break
        raw.extend(lst)
    print(f"  {len(raw)} 单")

    order_to_pkg = {}
    pkg_to_order = {}
    for o in raw:
        oid = str(o.get("orderId") or "").strip()
        pkg = str(o.get("packageNumber") or "").strip()
        if oid and pkg:
            order_to_pkg.setdefault(oid, []).append(pkg)
            pkg_to_order.setdefault(pkg, []).append(oid)

    # ① 销售 PO 能否对上
    sale_hit = [p for p in sale_pos if p in order_to_pkg]
    print(f"\n=== 销售 PO 单号匹配 ===")
    print(f"  命中: {len(sale_hit)} / {len(sale_pos)} ({len(sale_hit)/len(sale_pos)*100:.1f}%)")
    miss_pos = [p for p in sale_pos if p not in order_to_pkg]
    if miss_pos:
        print(f"  未命中 {len(miss_pos)} 个，样本: {miss_pos[:5]}")

    # ② 运费包裹能否对上
    pkg_hit = [p for p in freight_pkgs if p in pkg_to_order]
    print(f"\n=== 运费客户单号匹配 ===")
    print(f"  命中: {len(pkg_hit)} / {len(freight_pkgs)} ({len(pkg_hit)/len(freight_pkgs)*100:.1f}%)")

    # ③ 交集：销售订单是否能对应到运费包裹
    sale_pkgs = set()
    for p in sale_hit:
        sale_pkgs.update(order_to_pkg.get(p, []))
    common = sale_pkgs & set(freight_pkgs)
    print(f"\n=== 关联情况 ===")
    print(f"  销售订单涉及的包裹: {len(sale_pkgs)}")
    print(f"  其中出现在运费文件的: {len(common)}")
    only_sale = sale_pkgs - set(freight_pkgs)
    only_freight = set(freight_pkgs) - sale_pkgs
    print(f"  只在销售有（运费文件无）: {len(only_sale)}")
    print(f"  只在运费有（销售文件无）: {len(only_freight)}")

    if only_sale:
        print(f"    样本: {list(only_sale)[:5]}")
    if only_freight:
        print(f"    样本: {list(only_freight)[:5]}")

    # 保存映射供后续核算
    Path("/tmp/order_pkg_map.json").write_text(
        json.dumps({
            "orderToPkg": order_to_pkg,
            "pkgToOrder": pkg_to_order,
        }, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    print("\n映射已存 /tmp/order_pkg_map.json")


if __name__ == "__main__":
    main()
