"""按 1688 订单历史计算每个店小秘 SKU 的采购单价。

做法：
  1. 分页拉取 1688 买家订单（尽量往前翻）
  2. 对每个 (aliSku) 收集所有采购单价（分）
  3. 用「最近一次采购单价」作为成本基准（加权平均备选）
  4. 通过映射表把 aliSku → dxmSku

只读，不写业务数据。
输出到 /tmp/dxm_cost.json 供核算脚本使用。
"""
import json
import sys
from collections import defaultdict
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))
from backend import collector
from backend import mapping


def fetch_all_ali_orders(max_pages: int = 40, page_size: int = 100):
    """分页拉 1688 订单（全部状态）"""
    all_orders = []
    for page in range(1, max_pages + 1):
        try:
            body = collector._mtop_call(
                "mtop.1688.trading.dataline.service",
                "1.0",
                {
                    "serviceId": "OrderListDataLineService.buyerOrderList",
                    "param": json.dumps(
                        {"tradeStatus": "", "page": page, "pageSize": page_size},
                        separators=(",", ":"),
                    ),
                },
            )
            d = body.get("data", {})
            if isinstance(d, str):
                d = json.loads(d)
            inner = d.get("data", {}).get("result")
            if isinstance(inner, str):
                inner = json.loads(inner)
            lst = (inner or {}).get("data", {}).get("data", []) or []
            if not lst:
                break
            all_orders.extend(lst)
            print(f"  第 {page} 页: {len(lst)} 单 (累计 {len(all_orders)})")
            if len(lst) < page_size:
                break
        except Exception as e:
            print(f"  第 {page} 页失败: {str(e)[:80]}")
            break
    return all_orders


def main():
    print("拉取 1688 订单…")
    orders = fetch_all_ali_orders()
    print(f"共 {len(orders)} 单\n")

    # aliSku → [(时间, 单价元)]
    price_hist = defaultdict(list)
    for o in orders:
        gmt = str(o.get("gmtCreate") or "")
        for e in (o.get("orderEntries") or []):
            sku = str(e.get("skuId") or "").strip()
            if not sku:
                continue
            q = e.get("quantity") or {}
            qty = 0
            try:
                qty = float(q.get("realAmount") or q.get("calAmount") or 0)
            except (TypeError, ValueError):
                qty = 0
            # 优先 actualUnitPrice，其次 price；单位是「分」
            unit_fen = e.get("actualUnitPrice") or e.get("price") or 0
            try:
                unit_fen = float(unit_fen)
            except (TypeError, ValueError):
                unit_fen = 0
            if unit_fen <= 0:
                continue
            price_hist[sku].append((gmt, unit_fen / 100.0, qty))

    print(f"有价格记录的 1688 SKU: {len(price_hist)}")

    # 取每个 SKU 最近一次的单价 + 加权平均
    cost = {}
    for sku, hist in price_hist.items():
        hist.sort(key=lambda x: x[0])           # 按时间升序
        latest = hist[-1]
        # 加权平均（按数量加权）
        tot_qty = sum(h[2] for h in hist if h[2] > 0)
        if tot_qty > 0:
            wavg = sum(h[1] * h[2] for h in hist if h[2] > 0) / tot_qty
        else:
            wavg = sum(h[1] for h in hist) / len(hist)
        cost[sku] = {
            "latest": round(latest[1], 4),
            "wavg": round(wavg, 4),
            "count": len(hist),
            "lastTime": latest[0][:10],
            "prices": [round(h[1], 4) for h in hist[-5:]],
        }

    # ali → dxm 映射
    m = mapping.load_map()
    dxm_cost = {}
    for ali, info in cost.items():
        dxm = m.get(ali, "")
        if not dxm:
            continue
        # 一个店小秘 SKU 可能对应多个 1688 SKU（取最近的）
        prev = dxm_cost.get(dxm)
        if prev is None or info["lastTime"] > prev["lastTime"]:
            dxm_cost[dxm] = {**info, "aliSku": ali}

    print(f"可算出成本的店小秘 SKU: {len(dxm_cost)}")

    out = Path("/tmp/dxm_cost.json")
    out.write_text(
        json.dumps({"dxmCost": dxm_cost, "aliCost": cost}, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    print(f"已保存: {out}")

    # 抽样展示
    print("\n=== 成本样本（元）===")
    for i, (k, v) in enumerate(list(dxm_cost.items())[:8]):
        print(f"  {k}: 最近 {v['latest']} 元 (来自 ali {v['aliSku']}, "
              f"{v['count']} 次采购, 均价 {v['wavg']})")


if __name__ == "__main__":
    main()
