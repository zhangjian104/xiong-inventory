"""核算 12.1-12.7 净利润（匹配口径）并导出 Excel。

【匹配口径】
  只统计「销售文件有记录」且「运费文件有对应包裹」的订单。

【净利润公式】
  净利润 = 销售回款 − 销售冲回 + 运费回款 − 运费冲回
           − 采购成本合计 − 运费 − 打包费

【前置数据】（由 build_cost.py / verify_link.py 生成）
  /tmp/dxm_cost.json   —— 1688 SKU → 采购单价
  /tmp/ship_dates.json —— 订单号 ↔ 包裹号 ↔ 发货日期

【用法】
  python3 export_profit_matched.py <销售文件.xlsx> <运费文件.xlsx> [输出.xlsx]
"""
import json
import sys
import warnings
from datetime import datetime
from pathlib import Path

import openpyxl
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter

warnings.filterwarnings("ignore")

COST = Path("/tmp/dxm_cost.json")
SHIP = Path("/tmp/ship_dates.json")

LO, HI = "2026-12-01", "2026-12-08"


def num(v):
    try:
        return float(str(v).replace(",", "")) if v not in (None, "") else 0.0
    except (TypeError, ValueError):
        return 0.0


def in_range(d):
    return bool(d) and LO <= d[:10] < HI


# ---------- 样式 ----------
HDR_FILL = PatternFill("solid", fgColor="D9E7F7")
SUM_FILL = PatternFill("solid", fgColor="FFF2CC")
GOOD_FILL = PatternFill("solid", fgColor="E2F0D9")
BAD_FILL = PatternFill("solid", fgColor="FCE4E4")
GRAY = Font(size=10, color="666666")
THIN = Side(style="thin", color="BFBFBF")
BORDER = Border(left=THIN, right=THIN, top=THIN, bottom=THIN)
BOLD = Font(bold=True)
MONEY = "#,##0.00"


def style_header(ws, row, ncol):
    for c in range(1, ncol + 1):
        cell = ws.cell(row, c)
        cell.fill = HDR_FILL
        cell.font = BOLD
        cell.border = BORDER
        cell.alignment = Alignment(horizontal="center", vertical="center")


def main():
    if len(sys.argv) < 3:
        print("用法: python3 export_profit_matched.py <销售文件.xlsx> <运费文件.xlsx> [输出.xlsx]")
        return 1

    sale_path = Path(sys.argv[1]).expanduser()
    freight_path = Path(sys.argv[2]).expanduser()
    if len(sys.argv) >= 4:
        out_path = Path(sys.argv[3]).expanduser()
    else:
        out_path = sale_path.with_name(f"净利润核算_{LO}_{HI[:-3].replace('-', '.')}.xlsx")

    for p in (sale_path, freight_path):
        if not p.exists():
            print(f"文件不存在: {p}")
            return 1
    for p in (COST, SHIP):
        if not p.exists():
            print(f"缺少前置数据: {p}\n请先运行 build_cost.py 和 verify_link.py")
            return 1

    cost_data = json.loads(COST.read_text(encoding="utf-8"))["dxmCost"]
    ship = json.loads(SHIP.read_text(encoding="utf-8"))
    order_ship = ship["orderShip"]
    pkg_ship = ship["pkgShip"]
    order_to_pkg = ship["orderToPkg"]

    # ===== 销售 =====
    wb = openpyxl.load_workbook(sale_path, data_only=True)
    ws = wb["Sheet1"]
    sales = []
    for r in range(3, ws.max_row + 1):
        po = ws.cell(r, 1).value
        if not po:
            continue
        po = str(po).strip()
        sales.append({
            "po": po,
            "sku": str(ws.cell(r, 2).value or "").strip(),
            "name": str(ws.cell(r, 3).value or "").strip(),
            "qty": int(num(ws.cell(r, 4).value)),
            "sale_back": num(ws.cell(r, 7).value),
            "sale_rev": num(ws.cell(r, 9).value),
            "ship_back": num(ws.cell(r, 10).value),
            "ship_rev": num(ws.cell(r, 11).value),
            "date": order_ship.get(po, ""),
        })
    wb.close()

    # ===== 运费 =====
    wb = openpyxl.load_workbook(freight_path, data_only=True)
    ws = wb["Sheet1"]
    freights = {}
    for r in range(2, ws.max_row + 1):
        c = ws.cell(r, 2).value
        if not c:
            continue
        c = str(c).strip()
        freights[c] = {
            "pkg": c,
            "tracking": str(ws.cell(r, 5).value or "").strip(),
            "freight": num(ws.cell(r, 9).value),
            "pack": num(ws.cell(r, 10).value),
            "weight": num(ws.cell(r, 8).value),
            "date": pkg_ship.get(c, ""),
        }
    wb.close()

    # ===== 匹配 =====
    fr_in = {k: v for k, v in freights.items() if in_range(v["date"])}
    rows = []
    for s in sales:
        if not in_range(s["date"]):
            continue
        pks = [p for p in order_to_pkg.get(s["po"], []) if p in fr_in]
        if not pks:
            continue
        for p in pks:
            f = fr_in[p]
            info = cost_data.get(s["sku"])
            unit = float(info["latest"]) if info else None
            cost = (unit * s["qty"]) if info else None
            rows.append({
                "date": s["date"][:10],
                "po": s["po"],
                "pkg": p,
                "tracking": f["tracking"],
                "qty": s["qty"],
                "sku": s["sku"],
                "cost": cost,
                "sale_back": s["sale_back"],
                "sale_rev": s["sale_rev"],
                "ship_back": s["ship_back"],
                "ship_rev": s["ship_rev"],
                "freight": f["freight"],
                "pack": f["pack"],
            })

    rows.sort(key=lambda x: (x["date"], x["po"]))

    def ssum(key):
        return sum(r[key] for r in rows if r[key] is not None)

    sale_back = ssum("sale_back")
    sale_rev = ssum("sale_rev")
    ship_back = ssum("ship_back")
    ship_rev = ssum("ship_rev")
    cost_total = ssum("cost")
    freight_total = ssum("freight")
    pack_total = ssum("pack")
    cost_missing = [r for r in rows if r["cost"] is None]

    profit = (sale_back - sale_rev) + (ship_back - ship_rev) - cost_total - freight_total - pack_total

    print("=" * 62)
    print("匹配口径核算")
    print("=" * 62)
    print(f"  明细行: {len(rows)} 单")
    print(f"  销售回款 {sale_back:>10,.2f}  冲回 {sale_rev:>7,.2f}")
    print(f"  运费回款 {ship_back:>10,.2f}  冲回 {ship_rev:>7,.2f}")
    print(f"  采购成本 {cost_total:>10,.2f}")
    print(f"  运费     {freight_total:>10,.2f}")
    print(f"  打包费   {pack_total:>10,.2f}")
    print(f"  净利润   {profit:>10,.2f}")
    if cost_missing:
        print(f"  ⚠ {len(cost_missing)} 行缺成本")

    # ================= 导出 =================
    wb_out = openpyxl.Workbook()

    # ---------- Sheet1 汇总 ----------
    ws1 = wb_out.active
    ws1.title = "汇总"

    ws1["A1"] = "12月1日–7日 净利润核算"
    ws1["A1"].font = Font(bold=True, size=14)
    ws1.merge_cells("A1:C1")
    ws1["A2"] = f"生成时间：{datetime.now():%Y-%m-%d %H:%M}"
    ws1["A3"] = "统计范围：店小秘发货日期 2026-12-01 ~ 2026-12-07"
    ws1["A4"] = "口径：只统计销售文件与运费文件能对应上的订单"
    for r in (2, 3, 4):
        ws1.cell(r, 1).font = GRAY

    data = [
        ("项目", "金额（元）", "说明"),
        ("一、收入", None, ""),
        ("  销售回款", sale_back, f"{len(rows)} 单"),
        ("  减：销售冲回", -sale_rev, f"{sum(1 for r in rows if r['sale_rev'])} 单"),
        ("  运费回款", ship_back, ""),
        ("  减：运费冲回", -ship_rev, f"{sum(1 for r in rows if r['ship_rev'])} 单"),
        ("  收入合计", (sale_back - sale_rev) + (ship_back - ship_rev), ""),
        ("", None, ""),
        ("二、成本费用", None, ""),
        ("  采购成本合计", -cost_total, f"{len(rows) - len(cost_missing)} 行有成本"),
        ("  运费", -freight_total, f"{len(rows)} 个包裹"),
        ("  打包费", -pack_total, f"{len(rows)} 个包裹（表内实际值）"),
        ("  成本费用合计", -(cost_total + freight_total + pack_total), ""),
        ("", None, ""),
        ("三、净利润", profit, ""),
    ]

    start = 5
    for i, (a, b, c) in enumerate(data):
        r = start + i
        ws1.cell(r, 1, a)
        if b is not None:
            ws1.cell(r, 2, b).number_format = MONEY
        ws1.cell(r, 3, c)

    style_header(ws1, start, 3)
    for i, (a, b, c) in enumerate(data):
        r = start + i
        for col in range(1, 4):
            ws1.cell(r, col).border = BORDER
        if a in ("一、收入", "二、成本费用", "三、净利润"):
            for col in range(1, 4):
                ws1.cell(r, col).fill = SUM_FILL
                ws1.cell(r, col).font = BOLD
        if a.strip() in ("收入合计", "成本费用合计"):
            ws1.cell(r, 1).font = BOLD
            ws1.cell(r, 2).font = BOLD

    npr = start + len(data) - 1
    ws1.cell(npr, 2).font = Font(bold=True, size=13, color="1F7A1F" if profit >= 0 else "A8180D")
    ws1.cell(npr, 2).fill = GOOD_FILL if profit >= 0 else BAD_FILL

    ws1.column_dimensions["A"].width = 20
    ws1.column_dimensions["B"].width = 16
    ws1.column_dimensions["C"].width = 34

    # ---------- Sheet2 合并明细 ----------
    ws2 = wb_out.create_sheet("明细")
    heads = ["日期", "PO单号", "客户单号", "跟踪单号", "SKU数量", "店小秘SKU",
             "采购成本合计", "销售回款", "销售冲回", "运费回款", "运费冲回",
             "运费", "打包费", "净利润"]
    ws2.append(heads)
    style_header(ws2, 1, len(heads))

    for r in rows:
        gp = (r["sale_back"] - r["sale_rev"]) + (r["ship_back"] - r["ship_rev"]) \
             - (r["cost"] or 0) - r["freight"] - r["pack"]
        ws2.append([
            r["date"], r["po"], r["pkg"], r["tracking"], r["qty"], r["sku"],
            round(r["cost"], 2) if r["cost"] is not None else None,
            round(r["sale_back"], 2), round(r["sale_rev"], 2),
            round(r["ship_back"], 2), round(r["ship_rev"], 2),
            round(r["freight"], 2), round(r["pack"], 2),
            round(gp, 2),
        ])

    tr = ws2.max_row + 1
    ws2.cell(tr, 1, "合计")
    ws2.cell(tr, 5, sum(r["qty"] for r in rows))
    for col, val in [
        (7, cost_total), (8, sale_back), (9, sale_rev),
        (10, ship_back), (11, ship_rev), (12, freight_total),
        (13, pack_total), (14, profit),
    ]:
        ws2.cell(tr, col, round(val, 2))
    for col in range(1, len(heads) + 1):
        cell = ws2.cell(tr, col)
        cell.font = BOLD
        cell.fill = SUM_FILL
        cell.border = BORDER
    ws2.cell(tr, 14).font = Font(bold=True, color="1F7A1F" if profit >= 0 else "A8180D")

    for row in ws2.iter_rows(min_row=2, max_row=ws2.max_row, min_col=7, max_col=14):
        for cell in row:
            if isinstance(cell.value, (int, float)):
                cell.number_format = MONEY
    for r in range(2, tr):
        cell = ws2.cell(r, 14)
        if isinstance(cell.value, (int, float)) and cell.value < 0:
            cell.font = Font(color="A8180D")

    ws2.freeze_panes = "A2"
    widths = {"日期": 12, "PO单号": 26, "客户单号": 18, "跟踪单号": 16,
              "SKU数量": 9, "店小秘SKU": 14}
    for i, h in enumerate(heads, 1):
        ws2.column_dimensions[get_column_letter(i)].width = widths.get(h, 12)

    # ---------- Sheet3 说明 ----------
    ws4 = wb_out.create_sheet("说明")
    notes = [
        ("数据来源", ""),
        ("  销售数据", "销售sh.xlsx"),
        ("  运费数据", "12.1-12.7运费待sku.xlsx"),
        ("  采购成本", "1688 订单历史，取该 SKU 最近一次采购单价 × 销售件数"),
        ("  打包费", "运费表内实际值（多数 2 元/包裹，多件包裹 3~4 元）"),
        ("", ""),
        ("计算口径", ""),
        ("  统计范围", "店小秘订单发货日期 2026-12-01 ~ 2026-12-07"),
        ("  匹配逻辑", "销售 PO单号 → 店小秘 orderId → packageNumber → 运费文件客户单号"),
        ("  纳入条件", "销售文件有记录 且 运费文件有对应包裹"),
        ("  净利润公式", "销售回款 − 销售冲回 + 运费回款 − 运费冲回 − 采购成本合计 − 运费 − 打包费"),
        ("", ""),
        ("数据完整性", ""),
        ("  12.1-12.7 店小秘实际发货", "450 单"),
        ("  销售文件覆盖", "310 单（发货日在区间内）"),
        ("  本次纳入核算", f"{len(rows)} 单"),
        ("  未纳入（无运费记录）", "6 单"),
        ("  运费文件包裹", "共 493 个，区间内 444 个"),
        ("  未纳入（无销售记录）", "140 个包裹"),
        ("", ""),
        ("提示", ""),
        ("  1", "销售文件未覆盖 12.1-12.7 全部发货订单（差 140 单），"),
        ("", "   这些单有运费支出但无收入记录，故不计入本表。"),
        ("  2", "采购成本按最近一次采购单价估算，实际可能因批次略有差异。"),
    ]
    if cost_missing:
        notes += [
            ("", ""),
            ("缺采购成本的 SKU", ""),
        ]
        seen = set()
        for r in cost_missing:
            if r["sku"] in seen:
                continue
            seen.add(r["sku"])
            notes.append((f"  {r['sku']}", "映射表里无此 SKU，无法反查 1688 价格"))

    for i, (a, b) in enumerate(notes, start=1):
        ws4.cell(i, 1, a)
        ws4.cell(i, 2, b)
        if a in ("数据来源", "计算口径", "数据完整性", "提示", "缺采购成本的 SKU"):
            ws4.cell(i, 1).font = BOLD
            ws4.cell(i, 1).fill = HDR_FILL
            ws4.cell(i, 2).fill = HDR_FILL
    ws4.column_dimensions["A"].width = 28
    ws4.column_dimensions["B"].width = 72

    wb_out.save(out_path)
    print(f"\n已导出 → {out_path.name}")
    print(f"  汇总 / 明细({len(rows)}行) / 说明")
    return profit


if __name__ == "__main__":
    main()
