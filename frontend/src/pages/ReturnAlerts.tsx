// 退货提醒组件
//
// 【业务】
//   1688 订单物流签收后 7 天内可申请退货。
//   若这批货对应的店小秘 SKU 在架库存还有货（卖不动），
//   就在窗口快关闭时（剩 ≤1 天）提醒申请退货，避免压货。
//
// 【两条处置路径】
//   已申请退货 → 记录，不再提醒
//   不复退货   → 记录，表示货能卖掉/自己留用

import {
  AlertTriangle,
  Check,
  Clock,
  Pencil,
  RotateCcw,
  Undo2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';

import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

export interface ReturnAlertItem {
  aliSku: string;
  dxmSku: string;
  productName: string;
  specText: string;
  imageUrl: string;
  orderQty: number;
  inStockQty: number;
}

export interface ReturnAlert {
  orderId: string;
  signTime: string;
  daysSinceSign: number;
  daysLeft: number;
  urgent: boolean;
  mailNo: string;
  items: ReturnAlertItem[];
  totalInStock: number;
}

export function ReturnAlerts({ onCountChange }: { onCountChange?: (n: number) => void }) {
  const [alerts, setAlerts] = useState<ReturnAlert[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const r = await fetch('/api/stock/return-alerts').then((x) => x.json());
      const items = (r.items ?? []) as ReturnAlert[];
      setAlerts(items);
      onCountChange?.(items.length);
    } finally {
      setLoading(false);
    }
  }, [onCountChange]);

  useEffect(() => {
    void load();
  }, [load]);

  const dismiss = async (orderId: string, dxmSku: string, action: string) => {
    setBusy(orderId);
    try {
      const r = await fetch('/api/stock/return-alerts/dismiss', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId, dxmSku, action }),
      }).then((x) => x.json());
      if (r.ok) {
        const next = alerts.filter((a) => a.orderId !== orderId);
        setAlerts(next);
        onCountChange?.(next.length);
      }
    } finally {
      setBusy('');
    }
  };

  if (loading && !alerts.length) {
    return (
      <div className="rounded-lg border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
        正在检查退货窗口…
      </div>
    );
  }

  if (!alerts.length) return null;

  return (
    <div className="mb-4 overflow-hidden rounded-lg border border-rose-300 bg-rose-50">
      <div className="flex items-center gap-2 border-b border-rose-200 px-4 py-2.5">
        <AlertTriangle className="size-4 text-rose-600" />
        <span className="text-sm font-bold text-rose-800">
          退货窗口即将关闭（{alerts.length} 单）
        </span>
        <span className="text-xs text-rose-600">
          以下 1688 订单已签收接近 7 天，但在架库存仍有货
        </span>
        <div className="flex-1" />
        <button
          onClick={() => void load()}
          className="rounded p-1 text-rose-600 hover:bg-rose-100"
          title="重新检查"
        >
          <RotateCcw className="size-3.5" />
        </button>
      </div>

      <div className="divide-y divide-rose-200">
        {alerts.map((a) => (
          <div key={a.orderId} className="p-3">
            <div className="mb-2 flex flex-wrap items-center gap-2">
              <code className="rounded bg-white px-1.5 py-0.5 text-xs font-semibold text-rose-700 ring-1 ring-rose-200">
                {a.orderId}
              </code>
              <span
                className={cn(
                  'inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-semibold',
                  a.urgent
                    ? 'bg-rose-600 text-white'
                    : 'bg-amber-100 text-amber-800',
                )}
              >
                <Clock className="size-3" />
                {a.daysLeft < 0
                  ? `窗口已关闭 ${Math.abs(a.daysLeft)} 天`
                  : a.daysLeft === 0
                    ? '今天最后一天'
                    : `剩 ${a.daysLeft} 天`}
              </span>
              <span className="text-[11px] text-rose-600">
                签收于 {a.signTime}（{a.daysSinceSign} 天前）
              </span>
              {a.mailNo && (
                <span className="text-[11px] text-muted-foreground">{a.mailNo}</span>
              )}
              <div className="flex-1" />
              <Button
                size="sm"
                className="h-7 bg-rose-600 px-2.5 text-xs hover:bg-rose-700"
                disabled={busy === a.orderId}
                onClick={() =>
                  void dismiss(a.orderId, a.items[0]?.dxmSku ?? '', 'applied')
                }
              >
                <Check className="size-3.5" />
                已申请退货
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="h-7 px-2.5 text-xs"
                disabled={busy === a.orderId}
                onClick={() =>
                  void dismiss(a.orderId, a.items[0]?.dxmSku ?? '', 'ignored')
                }
              >
                <X className="size-3.5" />
                不退货
              </Button>
            </div>

            {/* 涉及的商品 + 在架库存 */}
            <div className="space-y-1.5">
              {a.items.map((it, i) => (
                <div
                  key={i}
                  className="flex items-center gap-2 rounded border border-rose-200 bg-white px-2 py-1.5"
                >
                  {it.imageUrl ? (
                    <img
                      src={it.imageUrl}
                      alt=""
                      className="size-8 rounded border object-cover"
                      loading="lazy"
                    />
                  ) : null}
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-xs">{it.productName}</div>
                    {it.specText && (
                      <div className="truncate text-[10px] text-muted-foreground">
                        {it.specText}
                      </div>
                    )}
                  </div>
                  {/* 【右侧：两行两列对齐】
                      第 1 行  店小秘 SKU  ←→  本单买 N 件
                      第 2 行  1688 SKU    ←→  在架剩 N 件

                      为什么做成两行：
                        两个 SKU 并排会挤在一起，长 SKU 还会换行错位，一眼扫不清。
                        竖排 + 和件数逐行对齐后，横向看是「SKU → 件数」，读起来是一条直线。

                      为什么两个 SKU 都要显示：
                        退货要对两边账 —— 店小秘 SKU 是库存记账主体（退货申请填它），
                        1688 SKU 是 1688 后台/客服核对的采购规格号。
                        只给一个就得去别处翻另一个，很容易退错货。 */}
                  <div className="flex shrink-0 flex-col gap-1 text-[10px]">
                    <div className="flex items-center justify-end gap-2">
                      <ReturnDxmSkuCell
                        item={it}
                        onSaved={() => {
                          void load();
                        }}
                      />
                      <span className="w-[88px] shrink-0 text-right text-muted-foreground">
                        本单买 <b className="text-foreground">{it.orderQty}</b> 件
                      </span>
                    </div>
                    <div className="flex items-center justify-end gap-2">
                      <span
                        className="inline-flex items-center gap-1 rounded border border-sky-200 bg-sky-50 px-1 py-0.5"
                        title="1688 采购 SKU（1688 后台核对用）"
                      >
                        <span className="text-sky-600">1688</span>
                        <code className="font-semibold tabular-nums text-sky-800">
                          {it.aliSku || '—'}
                        </code>
                      </span>
                      <span className="w-[88px] shrink-0 text-right font-semibold text-emerald-700">
                        在架剩 {it.inStockQty} 件
                      </span>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>

      <div className="border-t border-rose-200 bg-rose-100/60 px-4 py-1.5 text-[11px] text-rose-700">
        提示：1688 确认收货后 7 天内可申请退货。若货卖得动就点「不退货」，
        点过的不会再提醒。
      </div>
    </div>
  );
}

/**
 * 退货提醒里的「店小秘 SKU」单元格：单击可改
 *
 * 【为什么这里要能改】
 *   退货时需要按店小秘 SKU 对账（退货申请填的就是它）。
 *   如果映射是错的/缺失的，用户就得切到「SKU 映射」页去找那一行改，
 *   回来还得重新找到这条退货提醒 —— 来回跳很容易改错单。
 *   就地点击修改，改完立刻重新拉取，件数会跟着重算。
 *
 * 【改的是映射，不是库存】
 *   这里提交的是「这个 1688 SKU 该对应哪个店小秘 SKU」，
 *   走的是 /api/mapping/batch，只动这一条映射，不影响同组其他 1688 SKU。
 */
function ReturnDxmSkuCell({ item, onSaved }: { item: ReturnAlertItem; onSaved: () => void }) {
  const [editing, setEditing] = useState(false);
  const [val, setVal] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const hasSku = !!item.dxmSku;

  const startEdit = () => {
    setVal(item.dxmSku || '');
    setErr('');
    setEditing(true);
  };

  const submit = async () => {
    const next = val.trim();
    if (!next) {
      setErr('不能为空');
      return;
    }
    if (!/^\d{8,20}$/.test(next)) {
      setErr('格式不对（应为 8~20 位数字）');
      return;
    }
    if (next === item.dxmSku) {
      setEditing(false);
      return;
    }
    setBusy(true);
    setErr('');
    try {
      const r = await fetch('/api/mapping/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          dxmSku: next,
          aliSkus: [item.aliSku],
          removeAliSkus: [],
        }),
      }).then((x) => x.json());
      if (r.ok) {
        setEditing(false);
        onSaved();
      } else {
        setErr(r.error ?? '保存失败');
      }
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  };

  if (editing) {
    return (
      <span className="inline-flex flex-col items-end gap-0.5">
        <span className="inline-flex items-center gap-0.5 rounded border border-emerald-400 bg-white px-1 py-0.5">
          <input
            autoFocus
            value={val}
            onChange={(e) => setVal(e.target.value)}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === 'Enter') void submit();
              if (e.key === 'Escape') setEditing(false);
            }}
            inputMode="numeric"
            placeholder="店小秘 SKU"
            className="w-24 rounded border border-emerald-300 px-1 text-right text-[10px] font-semibold tabular-nums text-emerald-800 outline-none focus:border-emerald-500"
          />
          <button
            onClick={() => void submit()}
            disabled={busy}
            title="保存（回车）"
            className="rounded bg-emerald-600 p-0.5 text-white hover:bg-emerald-700 disabled:opacity-50"
          >
            <Check className="size-2.5" />
          </button>
          <button
            onClick={() => setEditing(false)}
            title="取消（Esc）"
            className="rounded p-0.5 text-slate-500 hover:bg-slate-100"
          >
            <X className="size-2.5" />
          </button>
        </span>
        {err && <span className="text-[9px] text-rose-600">{err}</span>}
      </span>
    );
  }

  return (
    <button
      onClick={startEdit}
      title="点击修改店小秘 SKU"
      className={cn(
        'inline-flex items-center gap-1 rounded border px-1 py-0.5 transition',
        hasSku
          ? 'border-emerald-200 bg-emerald-50 hover:border-emerald-400 hover:bg-emerald-100'
          : 'border-amber-200 bg-amber-50 hover:border-amber-400 hover:bg-amber-100',
      )}
    >
      <span className={hasSku ? 'text-emerald-600' : 'text-amber-600'}>店小秘</span>
      <code
        className={cn(
          'font-semibold tabular-nums',
          hasSku ? 'text-emerald-800' : 'text-amber-700',
        )}
      >
        {item.dxmSku || '未映射'}
      </code>
      <Pencil className="size-2.5 opacity-40" />
    </button>
  );
}

/** 已处置记录的恢复入口（用于误点后找回） */
export function ReturnDismissedHint() {
  const [count, setCount] = useState(0);

  useEffect(() => {
    void fetch('/api/stock/return-alerts')
      .then((r) => r.json())
      .then((d) => setCount((d.items ?? []).length))
      .catch(() => {});
  }, []);

  if (!count) return null;
  return (
    <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
      <Undo2 className="size-3" />
      {count} 条退货提醒待处理
    </span>
  );
}
