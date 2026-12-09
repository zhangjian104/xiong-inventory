// 在途预警页面
//
// 【口径】只显示店小秘五种「已下单、货未发出」的状态：
//   待审核 → 待处理 → 运单号申请 → 有货 / 缺货
//   这五种才是真正的在途待发；已交运的货已经走了，不算在途。
//
//   有货 / 缺货 是同一环节（已分配库存、待出库）的两种结果：
//     有货 = 库位上有货，可以正常打单发走
//     缺货   = 库位上没货，卡住等补货（更紧急：货没有，签收时限却照走）
//
// 【为什么不再用 1688 物流状态】
//   之前这页混了 1688 的运输中/派送中/已签收，
//   和店小秘订单状态是两套口径，看板上的数字对不上。
//   现在统一以店小秘为准：每个 SKU 压了多少件、卡在哪个环节，一目了然。

import {
  AlertTriangle,
  Clock,
  ExternalLink,
  Package,
  Pencil,
  RefreshCw,
  Search,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

/** 店小秘五种待发状态（顺序即流程顺序） */
const STATE_ORDER = ['待审核', '待处理', '运单号申请', '有货', '缺货'];

const STATE_STYLE: Record<string, string> = {
  待审核: 'bg-amber-50 text-amber-700 border-amber-200',
  待处理: 'bg-sky-50 text-sky-700 border-sky-200',
  运单号申请: 'bg-violet-50 text-violet-700 border-violet-200',
  有货: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  缺货: 'bg-rose-50 text-rose-700 border-rose-300',
};

/** 1688 物流状态样式（越往后越"到位"） */
const TRACE_STYLE: Record<string, string> = {
  待发货: 'bg-slate-100 text-slate-600 border-slate-200',
  待揽件: 'bg-slate-100 text-slate-600 border-slate-200',
  已发货: 'bg-amber-50 text-amber-700 border-amber-200',
  已揽件: 'bg-sky-50 text-sky-700 border-sky-200',
  已揽收: 'bg-sky-50 text-sky-700 border-sky-200',
  运输中: 'bg-sky-50 text-sky-700 border-sky-200',
  派送中: 'bg-blue-50 text-blue-700 border-blue-200',
  清关中: 'bg-violet-50 text-violet-700 border-violet-200',
  物流异常提醒: 'bg-rose-50 text-rose-700 border-rose-200',
  已签收: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  轨迹缺失: 'bg-slate-100 text-slate-400 border-slate-200',
};

/** 在途预警页的 SKU 单元格：双击编辑店小秘 SKU 与 1688 SKU
 *
 * 【为什么要在预警页也能改】
 *   预警页列出的正是「最需要补映射」的商品：订单已下、货还没发。
 *   看到缺映射还要切到「在架库存」页去补，很打断流程，
 *   所以这里直接双击就地编辑。
 *
 * 【一次提交两个字段】
 *   店小秘 SKU 和 1688 SKU 是两回事：
 *     店小秘 SKU 是库存记账主体（一个可对应多个 1688 SKU）
 *     1688 SKU 是采购来源（可填多个，逗号分隔）
 *   走 /api/mapping/batch 一次提交，后端只重算一次看板。
 */
function SkuEditCell({
  item,
  onSaved,
}: {
  item: PendingItem;
  onSaved: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [dxmVal, setDxmVal] = useState('');
  const [aliVal, setAliVal] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const startEdit = () => {
    setDxmVal(item.dxmSku || '');
    // 用 aliDetails 里的 1688 SKU 更准（aliSkus 是映射表反查的结果）
    const fromDetails = (item.aliDetails ?? []).map((d) => d.aliSku);
    setAliVal((fromDetails.length ? fromDetails : item.aliSkus).join(', '));
    setErr('');
    setEditing(true);
  };

  const save = async () => {
    const dxm = dxmVal.trim();
    const alis = aliVal
      .split(/[,，、\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    if (dxm && (dxm.length < 5 || !/^\d[\dA-Za-z-]*$/.test(dxm))) {
      setErr('店小秘 SKU 格式不对（一般 10 位以上数字）');
      return;
    }
    const badAli = alis.find((a) => !/^\d{8,20}$/.test(a));
    if (badAli) {
      setErr(`「${badAli}」不是有效的 1688 SKU（应为 8~20 位数字）`);
      return;
    }
    if (!dxm) {
      setErr('店小秘 SKU 不能为空');
      return;
    }

    const oldAlis = (item.aliDetails ?? []).map((d) => d.aliSku);
    const baseAlis = oldAlis.length ? oldAlis : item.aliSkus;
    const remove = baseAlis.filter((a) => !alis.includes(a));
    if (dxm === item.dxmSku && remove.length === 0 && alis.length === baseAlis.length) {
      setEditing(false);
      return;
    }

    setBusy(true);
    setErr('');
    try {
      const r = await fetch('/api/mapping/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dxmSku: dxm, aliSkus: alis, removeAliSkus: remove }),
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

  // ===== 编辑态 =====
  if (editing) {
    return (
      <div
        className="flex w-full min-w-[190px] flex-col gap-1 rounded border border-blue-300 bg-blue-50/50 p-1.5"
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            setEditing(false);
            setErr('');
          }
        }}
      >
        <div className="flex items-center gap-1">
          <span className="w-11 shrink-0 text-[10px] text-muted-foreground">店小秘</span>
          <input
            autoFocus
            value={dxmVal}
            onChange={(e) => {
              setDxmVal(e.target.value);
              setErr('');
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void save();
            }}
            placeholder="店小秘 SKU"
            className="w-full rounded border px-1 py-0.5 font-mono text-[11px] outline-none focus:border-blue-500"
          />
        </div>
        <div className="flex items-center gap-1">
          <span className="w-11 shrink-0 text-[10px] text-muted-foreground">1688</span>
          <input
            value={aliVal}
            onChange={(e) => {
              setAliVal(e.target.value);
              setErr('');
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void save();
            }}
            placeholder="多个用逗号分隔"
            className="w-full rounded border px-1 py-0.5 font-mono text-[11px] outline-none focus:border-blue-500"
          />
        </div>
        <div className="flex items-center gap-1">
          <button
            onClick={() => void save()}
            disabled={busy}
            className="rounded bg-blue-600 px-2 py-0.5 text-[10px] text-white hover:bg-blue-700 disabled:opacity-50"
          >
            {busy ? '保存中…' : '保存'}
          </button>
          <button
            onClick={() => {
              setEditing(false);
              setErr('');
            }}
            className="rounded border px-2 py-0.5 text-[10px] text-muted-foreground hover:bg-muted"
          >
            取消
          </button>
        </div>
        {err && <div className="text-[10px] text-rose-600">{err}</div>}
      </div>
    );
  }

  // ===== 展示态（双击整格进入编辑） =====
  const aliList = (item.aliDetails ?? []).map((d) => d.aliSku);
  const shownAli = aliList.length ? aliList : item.aliSkus;
  return (
    <div
      onDoubleClick={startEdit}
      className="min-h-[32px] w-full cursor-pointer select-none rounded px-1 py-1 hover:bg-blue-50"
      title="双击编辑店小秘 SKU 与 1688 SKU"
    >
      {item.dxmSku ? (
        <code className="rounded bg-primary/10 px-1.5 py-0.5 text-xs font-semibold text-primary">
          {item.dxmSku}
        </code>
      ) : (
        <span className="inline-flex items-center gap-0.5 rounded border border-dashed border-rose-300 bg-rose-50 px-1.5 py-0.5 text-xs text-rose-600">
          <Pencil className="size-3" />
          缺店小秘 SKU
        </span>
      )}
      <div className="mt-0.5 truncate text-[10px] text-muted-foreground">
        {shownAli.length ? (
          <>
            {shownAli.slice(0, 1).join(', ')}
            {shownAli.length > 1 && ` +${shownAli.length - 1}`}
          </>
        ) : (
          <span className="text-amber-700">未映射</span>
        )}
      </div>
    </div>
  );
}

/** 运单号是否值得展示
 *
 * 1688 在某些发货方式下会把说明文字塞进 mailNo 字段
 * （例如「买家自提」），那不是运单号，展示出来只会让人困惑。
 */
function isRealMailNo(mailNo?: string): boolean {
  if (!mailNo) return false;
  // 纯数字/字母构成的才算运单号；含中文的通常是说明文字
  return !/[\u4e00-\u9fa5]/.test(mailNo);
}

/** 拼某个 1688 SKU 的物流详情页链接
 *
 * 用该 1688 SKU 自己「真正在途的那一单」订单号，
 * 保证点进去看到的物流和旁边显示的状态是同一个商品。
 */
function aliLogisticsUrl(d: AliDetail): string {
  const oid = d.primaryOrderId || (d.orderIds ?? [])[0] || '';
  if (!oid) return '';
  return `https://air.1688.com/app/ctf-page/trade-order-detail/index.html?orderId=${oid}`;
}

/** 单个 1688 SKU 的物流明细（一个店小秘 SKU 可能对应多个） */
interface AliDetail {
  /** 1688 SKU（采购规格 ID） */
  aliSku: string;
  /** 1688 商品 offerId */
  offerId?: string;
  /** 该 1688 SKU 的物流状态 */
  traceStatus?: string;
  /** 该 1688 SKU 的运单号 */
  mailNo?: string;
  /** 该 1688 SKU 真正在途的那一单（用它拼详情页链接） */
  primaryOrderId?: string;
  /** 该 1688 SKU 名下所有订单号 */
  orderIds?: string[];
  orderCount?: number;
}

interface PendingItem {
  dxmSku: string;
  aliSkus: string[];
  productName: string;
  specText: string;
  imageUrl: string;
  qty: number;
  byState: Record<string, number>;
  byStock: Record<string, number>;
  states: string[];
  orders: string[];
  orderCount: number;
  deadline: string;
  delisted: boolean;
  /** 行级汇总状态（取值最未到位的那个 1688 SKU） */
  traceStatus?: string;
  /** 按 1688 SKU 拆分的物流明细 */
  aliDetails?: AliDetail[];
}

interface PendingResp {
  ok: boolean;
  items: PendingItem[];
  updated_at: string | null;
  error: string | null;
  summary: {
    skuCount: number;
    qtyTotal: number;
    orderTotal: number;
    byState: Record<string, number>;
    byStock?: Record<string, number>;
    byLogistics?: Record<string, number>;
  };
  /** 有可用的 1688 物流数据 */
  hasLogisticsData?: boolean;
  /** 后端没有任何缓存，需要用户点「刷新数据」采集 */
  needRefresh?: boolean;
}

type FilterKey = 'all' | 'urgent' | 'delisted';

/** 前端构建标记：用于确认浏览器是否加载了最新代码
 *  改了 SKU 编辑逻辑后，如果页面上看不到新版本号，
 *  说明浏览器还在用缓存或旧页面，硬刷新即可（Cmd+Shift+R）。
 */
const BUILD_TAG = 'sku-edit-3';

export function InventoryPage() {
  const [data, setData] = useState<PendingResp | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');
  /** 采集时发现登录态失效（需要用户重新登录对应站点） */
  const [needLogin, setNeedLogin] = useState(false);
  const [filter, setFilter] = useState<FilterKey>('all');
  const [keyword, setKeyword] = useState('');

  const load = useCallback(async (force = false) => {
    setLoading(true);
    setErr('');
    try {
      // 【只有点「刷新数据」才采集】
      // force=true → 调用 /api/refresh 真正去采集 1688 采购 + 店小秘 ERP
      //   （这一趟要翻 10 页 1688 订单 + 逐单查物流，几十秒）
      // force=false → 只读上次采集结果，毫秒级返回，不会触发任何外部请求
      if (force) {
        const rr = await fetch('/api/refresh', { method: 'POST' }).then((x) =>
          x.json(),
        );
        if (!rr.ok && rr.error) {
          setErr(rr.error);
          if (rr.needLogin) setNeedLogin(true);
          setLoading(false);
          return;
        }
        setNeedLogin(false);
      }
      const r: PendingResp = await fetch('/api/pending').then((x) => x.json());
      if (!r.ok && r.error) {
        setErr(r.error);
      } else {
        setData(r);
        if (r.error) setErr(r.error);
        // 后端没有任何缓存时返回 needRefresh，提示用户去点刷新
        if (r.needRefresh) {
          setErr('还没有采集过数据，请点右上角「刷新数据」拉取');
        }
      }
    } catch (e) {
      setErr(String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(false);
  }, [load]);

  const items = data?.items ?? [];
  const summary = data?.summary;

  /** 距签收时限还剩几天（负数表示已超期） */
  const daysLeft = (deadline: string): number | null => {
    if (!deadline) return null;
    const d = new Date(deadline.replace(' ', 'T'));
    if (Number.isNaN(d.getTime())) return null;
    const today = new Date();
    const a = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    const b = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    return Math.round((a.getTime() - b.getTime()) / 86400000);
  };

  const isUrgent = (r: PendingItem) => {
    const d = daysLeft(r.deadline);
    return d !== null && d <= 1;
  };

  const filtered = useMemo(() => {
    let list = items;
    if (filter === 'urgent') list = list.filter(isUrgent);
    if (filter === 'delisted') list = list.filter((r) => r.delisted);
    if (keyword.trim()) {
      const kw = keyword.trim().toLowerCase();
      list = list.filter(
        (r) =>
          r.dxmSku.toLowerCase().includes(kw) ||
          r.aliSkus.some((a) => a.includes(kw)) ||
          r.productName.toLowerCase().includes(kw),
      );
    }
    return list;
  }, [items, filter, keyword]);

  const urgentCount = items.filter(isUrgent).length;
  const delistedCount = items.filter((r) => r.delisted).length;

  return (
    <div className="mx-auto max-w-[1400px] p-6">
      {/* 头部 */}
      <div className="mb-5 flex items-center gap-3">
        <div className="flex size-11 items-center justify-center rounded-xl bg-amber-50 ring-1 ring-amber-200">
          <Package className="size-6 text-amber-600" />
        </div>
        <div className="flex-1">
          <h1 className="text-xl font-bold tracking-tight">在途预警 · 待发货 SKU</h1>
          <p className="text-sm text-muted-foreground">
            店小秘待审核 / 待处理 / 运单号申请 / 有货 / 缺货
            {data?.updated_at && ` · 更新于 ${data.updated_at}`}
            <span
              className="ml-2 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-400"
              title="前端构建版本，用于确认浏览器是否加载了最新代码"
            >
              v{BUILD_TAG}
            </span>
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => void load(true)}
          disabled={loading}
        >
          <RefreshCw className={cn('size-4', loading && 'animate-spin')} />
          刷新数据
        </Button>
      </div>

      {err && (
        <div className="mb-4 rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
          {err}
        </div>
      )}

      {/* 统计卡片：总数 + 五种状态 */}
      <div className="mb-5 grid grid-cols-2 gap-3 md:grid-cols-6">
        <StatCard
          icon={<Package className="size-4" />}
          label="待发总计"
          value={summary?.qtyTotal ?? 0}
          sub={`${summary?.skuCount ?? 0} 个 SKU · ${summary?.orderTotal ?? 0} 单`}
          tone="default"
        />
        {STATE_ORDER.map((st) => (
          <StatCard
            key={st}
            icon={<Clock className="size-4" />}
            label={st}
            value={summary?.byState?.[st] ?? 0}
            sub={
              st === '待审核'
                ? '等审单'
                : st === '有货'
                  ? '有货待出库'
                  : st === '缺货'
                    ? '无货等补货'
                    : '处理中'
            }
            // 缺货最危险：货没有、签收时限还在走
            tone={
              st === '缺货' ? 'danger' : st === '待审核' ? 'warn' : 'default'
            }
          />
        ))}
      </div>

      {/* 筛选栏 */}
      <div className="mb-3 flex flex-wrap items-center gap-2">
        {(
          [
            { k: 'all', label: `全部 ${items.length}` },
            { k: 'urgent', label: `签收临期 ${urgentCount}` },
            { k: 'delisted', label: `已下架 ${delistedCount}` },
          ] as { k: FilterKey; label: string }[]
        ).map((f) => (
          <button
            key={f.k}
            onClick={() => setFilter(f.k)}
            className={cn(
              'rounded-md px-3 py-1.5 text-sm font-medium transition-colors',
              filter === f.k
                ? 'bg-amber-100 text-amber-800'
                : 'text-muted-foreground hover:bg-muted',
            )}
          >
            {f.label}
          </button>
        ))}
        <div className="flex-1" />
        <input
          value={keyword}
          onChange={(e) => setKeyword(e.target.value)}
          placeholder="搜索 SKU / 商品名"
          className="w-56 rounded-md border px-3 py-1.5 text-sm outline-none focus:border-amber-400"
        />
      </div>

      {/* 表格 */}
      <div className="overflow-x-auto rounded-lg border">
        <table className="w-full text-sm">
          <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
            <tr>
              <th className="px-3 py-2 font-medium">商品</th>
              <th className="px-3 py-2 font-medium">店小秘 SKU</th>
              <th className="px-3 py-2 text-right font-medium">待发件数</th>
              <th className="px-3 py-2 font-medium">状态明细</th>
              <th className="px-3 py-2 text-right font-medium">订单数</th>
              <th className="px-3 py-2 font-medium">1688 物流</th>
              <th className="px-3 py-2 font-medium">最紧签收时限</th>
            </tr>
          </thead>
          <tbody>
            {loading && !items.length && (
              <tr>
                <td
                  colSpan={7}
                  className="px-3 py-12 text-center text-muted-foreground"
                >
                  正在读取店小秘待发商品…
                </td>
              </tr>
            )}
            {!loading && !filtered.length && (
              <tr>
                <td
                  colSpan={7}
                  className="px-3 py-12 text-center text-muted-foreground"
                >
                  {items.length
                    ? '当前筛选下没有数据'
                    : '暂无待发货商品（四种状态都是空的）'}
                </td>
              </tr>
            )}
            {filtered.map((r) => {
              const d = daysLeft(r.deadline);
              return (
                <tr
                  key={r.dxmSku}
                  className="border-t hover:bg-muted/30"
                >
                  <td className="px-3 py-2">
                    <div className="flex items-center gap-2">
                      {r.imageUrl ? (
                        <img
                          src={r.imageUrl}
                          alt=""
                          className="size-9 shrink-0 rounded border object-cover"
                          loading="lazy"
                        />
                      ) : (
                        <div className="flex size-9 shrink-0 items-center justify-center rounded border bg-muted">
                          <Package className="size-4 text-muted-foreground" />
                        </div>
                      )}
                      <div className="min-w-0 max-w-[300px]">
                        <div
                          className="truncate"
                          title={r.productName || '无商品名'}
                        >
                          {r.productName || '—'}
                        </div>
                        {r.specText && (
                          <div
                            className="truncate text-xs text-muted-foreground"
                            title={r.specText}
                          >
                            {r.specText}
                          </div>
                        )}
                        {r.delisted && (
                          <span className="mt-0.5 inline-block rounded border border-slate-300 bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-500">
                            已下架
                          </span>
                        )}
                      </div>
                    </div>
                  </td>

                  {/* 双击可改店小秘 SKU 与 1688 SKU；
                      保存后 mapping/batch 已重算缓存，这里只需重新读取即可。
                      td 不设内边距，由 SkuEditCell 自己撑满整格 ——
                      否则点在 td 的 padding 上不会触发双击。 */}
                  <td className="p-0">
                    <SkuEditCell item={r} onSaved={() => void load(false)} />
                  </td>

                  <td className="px-3 py-2 text-right">
                    <span className="font-bold tabular-nums text-amber-700">
                      {r.qty}
                    </span>
                  </td>

                  <td className="px-3 py-2">
                    <div className="flex flex-wrap gap-1">
                      {STATE_ORDER.filter((st) => r.byState[st]).map((st) => (
                        <span
                          key={st}
                          className={cn(
                            'rounded border px-1.5 py-0.5 text-[10px]',
                            STATE_STYLE[st] ??
                              'bg-slate-50 text-slate-600 border-slate-200',
                          )}
                        >
                          {st} {r.byState[st]}
                        </span>
                      ))}
                    </div>
                  </td>

                  <td className="px-3 py-2 text-right text-xs tabular-nums text-muted-foreground">
                    {r.orderCount}
                  </td>

                  {/* 1688 物流：按 1688 SKU 逐条展示
                      一个店小秘 SKU 可能对应多个 1688 SKU，各有独立订单和物流。
                      每条都用「自己那单」的订单号生成链接，避免状态与链接错配。 */}
                  <td className="px-3 py-2 text-xs">
                    {(() => {
                      const details = r.aliDetails ?? [];
                      if (!details.length) {
                        return (
                          <span
                            className="inline-flex items-center rounded border border-dashed border-slate-300 bg-slate-50 px-1.5 py-0.5 text-slate-400"
                            title="该店小秘 SKU 还没有映射到 1688 SKU，无法关联物流"
                          >
                            未映射
                          </span>
                        );
                      }
                      return (
                        <div className="space-y-1">
                          {details.map((d) => {
                            const url = aliLogisticsUrl(d);
                            const label = d.traceStatus || '无物流';
                            const badge = cn(
                              'inline-flex items-center gap-1 rounded border px-1.5 py-0.5',
                              TRACE_STYLE[d.traceStatus || ''] ??
                                'bg-slate-50 text-slate-400 border-slate-200',
                            );
                            return (
                              <div key={d.aliSku}>
                                <div className="flex items-center gap-1">
                                  {/* 1688 SKU：标明这条状态属于哪个采购规格 */}
                                  <span
                                    className="rounded bg-slate-100 px-1 py-0.5 font-mono text-[10px] text-slate-500"
                                    title={`1688 SKU ${d.aliSku}（共 ${
                                      d.orderCount ?? 0
                                    } 单）`}
                                  >
                                    {d.aliSku}
                                  </span>
                                  {url ? (
                                    <a
                                      href={url}
                                      target="_blank"
                                      rel="noreferrer"
                                      className={cn(badge, 'hover:brightness-95')}
                                      title={`1688 物流：${label}${
                                        isRealMailNo(d.mailNo)
                                          ? ` · 运单 ${d.mailNo}`
                                          : ''
                                      }\n订单 ${d.primaryOrderId || ''}\n点击查看物流详情`}
                                    >
                                      {label}
                                      <ExternalLink className="size-2.5 opacity-60" />
                                    </a>
                                  ) : (
                                    <span className={badge} title="该 1688 SKU 暂无订单号">
                                      {label}
                                    </span>
                                  )}
                                </div>
                                {isRealMailNo(d.mailNo) && (
                                  <div
                                    className="truncate pl-1 text-[10px] text-muted-foreground"
                                    title={d.mailNo}
                                  >
                                    {d.mailNo}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      );
                    })()}
                  </td>

                  <td className="px-3 py-2 text-xs">
                    {d === null ? (
                      <span className="text-muted-foreground/60">—</span>
                    ) : (
                      <span
                        className={cn(
                          'inline-flex items-center gap-1 rounded px-1.5 py-0.5',
                          d < 0
                            ? 'bg-rose-100 font-semibold text-rose-700'
                            : d <= 1
                              ? 'bg-rose-50 font-semibold text-rose-600'
                              : d <= 5
                                ? 'bg-amber-50 text-amber-700'
                                : 'text-muted-foreground',
                        )}
                        title={r.deadline}
                      >
                        {d < 0 && <AlertTriangle className="size-3" />}
                        {d < 0
                          ? `已超期 ${Math.abs(d)} 天`
                          : d === 0
                            ? '今天到期'
                            : `剩 ${d} 天`}
                      </span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <p className="mt-3 text-xs text-muted-foreground">
        只统计店小秘「待审核 → 待处理 → 运单号申请 → 有货 / 缺货」，这五种都是已下单、
        货还没发出的在途；已交运的不在此列 · 签收时限取该 SKU 名下最紧的一单
      </p>
    </div>
  );
}

function StatCard({
  icon,
  label,
  value,
  sub,
  tone,
}: {
  icon: React.ReactNode;
  label: string;
  value: number;
  sub: string;
  tone: 'default' | 'warn' | 'danger' | 'muted';
}) {
  const toneClass = {
    default: 'border-border bg-card',
    warn: 'border-amber-200 bg-amber-50',
    danger: 'border-rose-200 bg-rose-50',
    muted: 'border-slate-200 bg-slate-50',
  }[tone];
  const valueClass = {
    default: 'text-foreground',
    warn: 'text-amber-700',
    danger: 'text-rose-700',
    muted: 'text-slate-600',
  }[tone];
  return (
    <div className={cn('rounded-lg border p-3', toneClass)}>
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
        {icon}
        <span>{label}</span>
      </div>
      <div className={cn('mt-1 text-2xl font-bold tabular-nums', valueClass)}>
        {value}
      </div>
      <div className="text-[11px] text-muted-foreground">{sub}</div>
    </div>
  );
}
