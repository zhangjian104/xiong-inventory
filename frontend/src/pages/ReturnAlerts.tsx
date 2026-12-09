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
                    <div className="flex items-center gap-2 text-[10px] text-muted-foreground">
                      <span className="truncate">{it.specText}</span>
                      <code className="text-primary">{it.dxmSku}</code>
                    </div>
                  </div>
                  <div className="shrink-0 text-right text-[11px]">
                    <div className="text-muted-foreground">
                      本单买 <b className="text-foreground">{it.orderQty}</b> 件
                    </div>
                    <div className="font-semibold text-emerald-700">
                      在架剩 {it.inStockQty} 件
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
