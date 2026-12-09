// 预警历史与趋势页
//
// 展示：
//   - 在途总量趋势（每次采集的记录）
//   - 预警事件流水（5天/4天/超期，同一 SKU 同一级别只记一次）

import { AlertTriangle, Clock, TrendingUp } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';

import { Button } from '@/components/ui/button';
import { api, type EventItem } from '@/lib/api';
import { cn } from '@/lib/utils';

interface TrendItem {
  id: number;
  created_at: string;
  in_transit: number;
  sku_count: number;
  warn5: number;
  warn4: number;
  overdue: number;
}

const LEVEL_META: Record<string, { label: string; cls: string }> = {
  warn5: { label: '5天预警', cls: 'bg-amber-50 text-amber-700 border-amber-200' },
  warn4: { label: '4天预警', cls: 'bg-rose-50 text-rose-700 border-rose-200' },
  overdue: { label: '已超期', cls: 'bg-rose-600 text-white border-rose-700' },
};

export function HistoryPage() {
  const [events, setEvents] = useState<EventItem[]>([]);
  const [trend, setTrend] = useState<TrendItem[]>([]);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [e, t] = await Promise.all([api.events(300), api.trend(30)]);
      setEvents(e.items);
      setTrend(t.items as unknown as TrendItem[]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // 趋势图的纵向缩放
  const maxVal = Math.max(1, ...trend.map((t) => t.in_transit));

  return (
    <div className="mx-auto max-w-[1200px] p-6">
      <div className="mb-5 flex items-center gap-3">
        <div className="flex-1">
          <h1 className="text-xl font-bold tracking-tight">预警历史与趋势</h1>
          <p className="text-sm text-muted-foreground">
            每次刷新的在途总量变化 · 预警触发记录
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
          刷新
        </Button>
      </div>

      {/* 趋势图（纯 CSS 柱状，无需图表库） */}
      <div className="mb-6 rounded-lg border p-4">
        <div className="mb-3 flex items-center gap-2 text-sm font-semibold">
          <TrendingUp className="size-4 text-amber-600" />
          在途件数趋势（最近 {trend.length} 次采集）
        </div>
        {trend.length ? (
          <div className="flex h-40 items-end gap-1">
            {trend.map((t) => (
              <div
                key={t.id}
                className="group relative flex-1 min-w-[6px] rounded-t bg-amber-400/70 hover:bg-amber-500"
                style={{ height: `${Math.max(4, (t.in_transit / maxVal) * 100)}%` }}
                title={`${t.created_at}\n在途 ${t.in_transit} 件 / ${t.sku_count} SKU`}
              />
            ))}
          </div>
        ) : (
          <div className="py-10 text-center text-sm text-muted-foreground">
            暂无历史数据，刷新几次后这里会出现趋势
          </div>
        )}
      </div>

      {/* 事件列表 */}
      <div className="rounded-lg border">
        <div className="flex items-center gap-2 border-b px-4 py-2.5 text-sm font-semibold">
          <AlertTriangle className="size-4 text-rose-500" />
          预警事件（{events.length}）
        </div>
        <table className="w-full text-sm">
          <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
            <tr>
              <th className="px-3 py-2 font-medium">时间</th>
              <th className="px-3 py-2 font-medium">级别</th>
              <th className="px-3 py-2 font-medium">店小秘 SKU</th>
              <th className="px-3 py-2 font-medium">说明</th>
            </tr>
          </thead>
          <tbody>
            {events.map((e) => {
              const m = LEVEL_META[e.level] ?? LEVEL_META.warn5;
              return (
                <tr key={e.id} className="border-t hover:bg-muted/30">
                  <td className="px-3 py-2 text-xs text-muted-foreground">
                    {e.created_at}
                  </td>
                  <td className="px-3 py-2">
                    <span
                      className={cn(
                        'inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-xs font-semibold',
                        m.cls,
                      )}
                    >
                      {e.level !== 'overdue' && <Clock className="size-3" />}
                      {m.label}
                    </span>
                  </td>
                  <td className="px-3 py-2">
                    <code className="rounded bg-primary/10 px-1.5 py-0.5 text-xs font-semibold text-primary">
                      {e.dxm_sku || '—'}
                    </code>
                  </td>
                  <td className="px-3 py-2 text-xs">{e.message}</td>
                </tr>
              );
            })}
            {!events.length && (
              <tr>
                <td colSpan={4} className="px-3 py-10 text-center text-muted-foreground">
                  还没有触发过预警
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
