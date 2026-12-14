// 在架库存页面
//
// 四类数字：
//   在途   —— 1688 物流未签收
//   在架   —— 用户已确认收货入账的
//   占用   —— 店小秘未交运订单（待审核/待处理/运单号申请/待打单）
//   可用   —— 在架 − 占用
//
// 核心操作：物流「已签收」的商品可以点「确认入库」，核实件数后转为在架库存。

import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Clock,
  ExternalLink,
  Minus,
  Package,
  PackageCheck,
  Pencil,
  Plus,
  RefreshCw,
  Truck,
  Warehouse,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { Button } from '@/components/ui/button';
import { ReturnAlerts } from './ReturnAlerts';
import { cn } from '@/lib/utils';

interface TransitItem {
  aliSku: string;
  productName: string;
  specText: string;
  imageUrl: string;
  qty: number;
  traceStatus: string;
  mailNo: string;
  deadline: string;
  daysLeft: number | null;
  alert: string;
  aliOrderIds: string[];
}

export interface StockRow {
  dxmSku: string;
  aliSkus: string[];
  /** 1688 商品 OfferId，用于拼详情页链接 */
  offerId?: string;
  productName: string;
  specText: string;
  imageUrl: string;
  unmapped: boolean;
  inTransitQty: number;
  inStockQty: number;
  occupiedQty: number;
  availableQty: number;
  receivedTotal: number;
  shippedTotal: number;
  /** 入库缺口：发货成功件数 > 入库件数 的超出量（说明入库记录没录全） */
  overflowQty?: number;
  /** 人工调整量：在架被手工改过多少（0 表示没手工改过） */
  adjustQty?: number;
  /** 纯系统计算值（入库累计 − 发货累计），不含人工调整 */
  calcInStock?: number;
  occupiedByState: Record<string, number>;
  occupiedOrders: string[];
  transitItems: TransitItem[];
  readyToReceive: boolean;
  signedQty: number;
  /** 已下架（Temu 后台删除）：仅在「显示已下架」时出现在看板 */
  delisted?: boolean;
}

/** /api/stock/lookup 的返回：编辑映射时用来确认这个 SKU 有多少在架 */
interface StockLookup {
  ok: boolean;
  found: boolean;
  dxmSku: string;
  inStock: number;
  receivedTotal: number;
  shippedTotal: number;
  occupied: number;
  available: number;
  inTransit: number;
  signed: number;
  productName: string;
  specText: string;
  imageUrl: string;
  receiptCount: number;
  lastReceiptAt: string;
}

interface StockSummary {
  skuCount: number;
  inTransitTotal: number;
  inStockTotal: number;
  occupiedTotal: number;
  availableTotal: number;
  readyToReceive: number;
  readyQty: number;
  negativeCount: number;
  /** 已签收待入库件数合计 */
  signedTotal?: number;
  /** 有在途或已签收的商品数 */
  transitSkuCount?: number;
  /** 缺店小秘 SKU 的行数（需要补映射） */
  unmappedCount?: number;
  /** 近 30 天没有任何 1688 采购、已视为停售的行数 */
  staleCount?: number;
  /** 已下架且当前显示的行数 */
  delistedCount?: number;
}

const STATUS_STYLE: Record<string, string> = {
  待发货: 'bg-slate-100 text-slate-600 border-slate-200',
  待揽件: 'bg-slate-100 text-slate-600 border-slate-200',
  已发货: 'bg-amber-50 text-amber-700 border-amber-200',
  已揽件: 'bg-sky-50 text-sky-700 border-sky-200',
  运输中: 'bg-sky-50 text-sky-700 border-sky-200',
  派送中: 'bg-sky-50 text-sky-700 border-sky-200',
  已签收: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  物流异常提醒: 'bg-rose-50 text-rose-700 border-rose-200',
};

export function StockPage() {
  const [board, setBoard] = useState<StockRow[]>([]);
  const [summary, setSummary] = useState<StockSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');
  const [needLogin, setNeedLogin] = useState(false);
  const [fromSnapshot, setFromSnapshot] = useState(false);
  const [dataTime, setDataTime] = useState('');
  const [warnings, setWarnings] = useState<string[]>([]);
  const [kw, setKw] = useState('');
  const [filter, setFilter] = useState<
    'all' | 'ready' | 'occupied' | 'negative' | 'transit' | 'inStock'
  >('all');
  const [receiving, setReceiving] = useState<StockRow | null>(null);
  /** 是否显示已下架（Temu 后台已删除）的 SKU */
  const [showDelisted, setShowDelisted] = useState(false);
  const [delistedInfo, setDelistedInfo] = useState<{
    total: number;
    hidden: number;
    keptActive: number;
    stockOnly: number;
    zero: number;
    showing: boolean;
  }>({
    total: 0,
    hidden: 0,
    keptActive: 0,
    stockOnly: 0,
    zero: 0,
    showing: false,
  });

  const load = useCallback(async (withDelisted: boolean) => {
    setLoading(true);
    setErr('');
    try {
      const res = await fetch(`/api/stock${withDelisted ? '?delisted=1' : ''}`);
      const r = await res.json();
      if (r.needLogin || r.error?.includes('登录')) {
        setNeedLogin(true);
      }
      if (r.ok) {
        setBoard(r.board ?? []);
        setSummary(r.summary ?? null);
        setWarnings(r.warnings ?? []);
        setFromSnapshot(!!r.fromSnapshot);
        setDataTime(r.updated_at ?? '');
        if (r.delisted) setDelistedInfo(r.delisted);
        if (r.error) setErr(r.error);
      } else {
        setErr(r.error ?? '加载失败');
      }
    } catch (e) {
      setErr(String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(showDelisted);
  }, [load, showDelisted]);

  const refresh = async () => {
    setLoading(true);
    setErr('');
    try {
      const res = await fetch('/api/refresh', { method: 'POST' });
      const r = await res.json();
      if (r.needLogin || res.status === 401) {
        setNeedLogin(true);
      }
      if (r.ok) {
        setNeedLogin(false);
        setFromSnapshot(false);
        await load(showDelisted);
      } else {
        setErr(r.error ?? '采集失败');
      }
    } catch (e) {
      setErr(String(e));
    } finally {
      setLoading(false);
    }
  };

  const filtered = useMemo(() => {
    let list = board;
    if (filter === 'ready') list = list.filter((r) => r.readyToReceive);
    if (filter === 'occupied') list = list.filter((r) => r.occupiedQty > 0);
    if (filter === 'negative') list = list.filter((r) => r.availableQty < 0);
    // 点击「在途」卡片：只看有在途（物流未签收）或已签收待入库的商品
    if (filter === 'transit') {
      list = list
        .filter((r) => r.inTransitQty > 0 || r.signedQty > 0)
        // 真正在路上（在途 > 0）的排前面，其次是已签收待入库的
        .sort(
          (a, b) =>
            b.inTransitQty - a.inTransitQty || b.signedQty - a.signedQty,
        );
    }
    // 点击「在架库存」卡片：只看在架数量 > 0 的商品
    if (filter === 'inStock') {
      list = list
        .filter((r) => r.inStockQty > 0)
        // 在架多的排前面，方便先处理大件库存
        .sort((a, b) => b.inStockQty - a.inStockQty);
    }
    if (kw.trim()) {
      const k = kw.trim().toLowerCase();
      list = list.filter(
        (r) =>
          r.dxmSku.includes(k) ||
          r.aliSkus.some((a) => a.includes(k)) ||
          r.productName.toLowerCase().includes(k),
      );
    }
    return list;
  }, [board, filter, kw]);

  return (
    <div className="mx-auto max-w-[1500px] p-6">
      <div className="mb-5 flex items-center gap-3">
        <div className="flex size-11 items-center justify-center rounded-xl bg-blue-50 ring-1 ring-blue-200">
          <Warehouse className="size-6 text-blue-600" />
        </div>
        <div className="flex-1">
          <h1 className="text-xl font-bold tracking-tight">在架库存</h1>
          <p className="text-sm text-muted-foreground">
            在途 → 确认入库 → 在架 → 交运自动核减 · 店小秘未交运订单计入占用
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={() => void refresh()} disabled={loading}>
          <RefreshCw className={cn('size-4', loading && 'animate-spin')} />
          刷新
        </Button>
      </div>

      {err && (
        <div className="mb-4 flex flex-wrap items-center gap-3 rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
          <span className="flex-1">{err}</span>
          {needLogin && (
            <>
              <Button
                size="sm"
                className="h-7 bg-rose-600 text-xs hover:bg-rose-700"
                onClick={async () => {
                  const r = await fetch('/api/login', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ site: '1688' }),
                  }).then((x) => x.json());
                  if (r.ok) {
                    setNeedLogin(false);
                    setErr('');
                    void refresh();
                  }
                }}
              >
                重新登录 1688
              </Button>
              <Button
                size="sm"
                variant="outline"
                className="h-7 text-xs"
                onClick={async () => {
                  const r = await fetch('/api/login', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ site: 'dianxiaomi' }),
                  }).then((x) => x.json());
                  if (r.ok) {
                    setNeedLogin(false);
                    setErr('');
                    void refresh();
                  }
                }}
              >
                重新登录店小秘
              </Button>
            </>
          )}
        </div>
      )}
      {warnings.map((w, i) => (
        <div
          key={i}
          className="mb-2 rounded border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800"
        >
          部分数据获取失败：{w}
        </div>
      ))}

      {/* 快照数据提示：服务重启后先展示上次数据 */}
      {fromSnapshot && (
        <div className="mb-3 flex flex-wrap items-center gap-2 rounded-lg border border-sky-200 bg-sky-50 px-4 py-2.5 text-sm text-sky-800">
          <span className="flex-1">
            当前展示的是上次保存的数据
            {dataTime && `（${dataTime}）`}，可能已变化
          </span>
          <Button
            size="sm"
            className="h-7 bg-sky-600 text-xs hover:bg-sky-700"
            onClick={() => void refresh()}
            disabled={loading}
          >
            <RefreshCw className={cn('size-3', loading && 'animate-spin')} />
            拉取最新
          </Button>
        </div>
      )}

      {/* 退货提醒 */}
      <ReturnAlerts />

      {/* 四个核心数字：点「在途」「在架库存」可直接下钻看商品明细 */}
      <div className="mb-5 grid grid-cols-2 gap-3 md:grid-cols-4">
        <NumCard
          icon={<Truck className="size-4" />}
          label="在途"
          value={summary?.inTransitTotal ?? 0}
          sub={`未签收 · 已签收待入库 ${summary?.signedTotal ?? 0} · 点击查看`}
          tone="sky"
          active={filter === 'transit'}
          onClick={() => setFilter(filter === 'transit' ? 'all' : 'transit')}
        />
        <NumCard
          icon={<Warehouse className="size-4" />}
          label="在架库存"
          value={summary?.inStockTotal ?? 0}
          sub="已确认入库 · 点击查看"
          tone="emerald"
          active={filter === 'inStock'}
          onClick={() => setFilter(filter === 'inStock' ? 'all' : 'inStock')}
        />
        <NumCard
          icon={<Clock className="size-4" />}
          label="占用"
          value={summary?.occupiedTotal ?? 0}
          sub="店小秘未交运"
          tone="amber"
        />
        <NumCard
          icon={<PackageCheck className="size-4" />}
          label="可用"
          value={summary?.availableTotal ?? 0}
          sub="在架 − 占用"
          tone={
            (summary?.availableTotal ?? 0) < 0 ? 'rose' : 'default'
          }
        />
      </div>

      {(summary?.readyToReceive ?? 0) > 0 && (
        <div className="mb-4 flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-sm text-emerald-800">
          <CheckCircle2 className="size-4" />
          有 <b>{summary?.readyToReceive}</b> 个 SKU 近一个月物流已签收，
          {(summary?.readyQty ?? 0) > 0 ? (
            <>
              共 <b>{summary?.readyQty}</b> 件待确认入库
            </>
          ) : (
            // 快照恢复时可能没存件数，此时别显示「共 0 件」误导用户
            <>待确认入库（件数需刷新后显示）</>
          )}
          <Button
            size="sm"
            variant="outline"
            className="ml-2 h-7"
            onClick={() => setFilter('ready')}
          >
            去确认
          </Button>
        </div>
      )}

      {/* 筛选 */}
      <div className="mb-3 flex flex-wrap items-center gap-2">
        {(
          [
            { k: 'all', label: `全部 ${board.length}` },
            { k: 'ready', label: `待入库 ${summary?.readyToReceive ?? 0}` },
            { k: 'occupied', label: `有占用 ${board.filter((r) => r.occupiedQty > 0).length}` },
            { k: 'negative', label: `库存不足 ${summary?.negativeCount ?? 0}` },
            // 点击上方卡片后，把当前下钻口径也显示成一个页签，
            // 否则用户会以为列表「莫名其妙少了一半」
            ...(filter === 'transit'
              ? [
                  {
                    k: 'transit' as const,
                    label: `在途商品 ${board.filter((r) => r.inTransitQty > 0 || r.signedQty > 0).length}`,
                  },
                ]
              : []),
            ...(filter === 'inStock'
              ? [
                  {
                    k: 'inStock' as const,
                    label: `在架商品 ${board.filter((r) => r.inStockQty > 0).length}`,
                  },
                ]
              : []),
          ] as { k: typeof filter; label: string }[]
        ).map((f) => (
          <button
            key={f.k}
            onClick={() => setFilter(f.k)}
            className={cn(
              'rounded-md px-3 py-1.5 text-sm font-medium',
              filter === f.k
                ? 'bg-amber-100 text-amber-800'
                : 'text-muted-foreground hover:bg-muted',
            )}
          >
            {f.label}
          </button>
        ))}
        <div className="flex-1" />
        {delistedInfo.total > 0 && (
          <label
            className="flex cursor-pointer items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs text-muted-foreground"
            title={
              `已下架 ${delistedInfo.total} 个：` +
              `${delistedInfo.keptActive} 个仍有在途/占用（继续跟踪退货）、` +
              `${delistedInfo.stockOnly} 个只剩在架库存、` +
              `${delistedInfo.zero} 个已完全清空` +
              (showDelisted ? '；当前全部显示' : `（已清空的 ${delistedInfo.hidden} 个已隐藏）`)
            }
          >
            <input
              type="checkbox"
              checked={showDelisted}
              onChange={(e) => setShowDelisted(e.target.checked)}
              className="size-3.5 accent-amber-600"
            />
            显示已下架
            <span className="text-muted-foreground/70">
              ({delistedInfo.total})
              {!showDelisted && delistedInfo.hidden > 0
                ? ` · 已清空 ${delistedInfo.hidden}`
                : ''}
            </span>
          </label>
        )}
        <input
          value={kw}
          onChange={(e) => setKw(e.target.value)}
          placeholder="搜索 SKU / 商品名"
          className="w-56 rounded-md border px-3 py-1.5 text-sm outline-none focus:border-amber-400"
        />
      </div>

      {/* 表格 */}
      <div className="overflow-hidden rounded-lg border">
        <table className="w-full text-sm">
          <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
            <tr>
              <th className="px-3 py-2 font-medium">商品</th>
              <th className="px-3 py-2 font-medium">店小秘 SKU</th>
              <th className="px-3 py-2 text-right font-medium">在途</th>
              <th className="px-3 py-2 text-right font-medium">已签收</th>
              <th className="px-3 py-2 text-right font-medium">在架</th>
              <th className="px-3 py-2 font-medium">占用明细</th>
              <th className="px-3 py-2 text-right font-medium">可用</th>
              <th className="px-3 py-2 font-medium">操作</th>
            </tr>
          </thead>
          <tbody>
            {loading && !board.length && (
              <tr>
                <td colSpan={8} className="px-3 py-12 text-center text-muted-foreground">
                  正在采集数据…
                </td>
              </tr>
            )}
            {!loading && !filtered.length && (
              <tr>
                <td colSpan={8} className="px-3 py-12 text-center text-muted-foreground">
                  {board.length ? '当前筛选下无数据' : '暂无库存数据'}
                </td>
              </tr>
            )}
            {filtered.map((r, i) => (
              <StockRowView
                key={r.dxmSku || `u-${i}`}
                row={r}
                onReceive={() => setReceiving(r)}
                onMapped={() => void load(showDelisted)}
              />
            ))}
          </tbody>
        </table>
      </div>

      {receiving && (
        <ReceiveDialog
          row={receiving}
          onClose={() => setReceiving(null)}
          onDone={() => {
            setReceiving(null);
            void load(showDelisted);
          }}
        />
      )}
    </div>
  );
}

function NumCard({
  icon,
  label,
  value,
  sub,
  tone,
  onClick,
  active = false,
}: {
  icon: React.ReactNode;
  label: string;
  value: number;
  sub: string;
  tone: 'default' | 'sky' | 'emerald' | 'amber' | 'rose';
  /** 点击卡片按该口径筛选列表（不传则卡片不可点） */
  onClick?: () => void;
  /** 当前列表是否正按这个卡片的口径筛选 */
  active?: boolean;
}) {
  const cls = {
    default: 'border-border bg-card',
    sky: 'border-sky-200 bg-sky-50',
    emerald: 'border-emerald-200 bg-emerald-50',
    amber: 'border-amber-200 bg-amber-50',
    rose: 'border-rose-300 bg-rose-50',
  }[tone];
  const val = {
    default: 'text-foreground',
    sky: 'text-sky-700',
    emerald: 'text-emerald-700',
    amber: 'text-amber-700',
    rose: 'text-rose-700',
  }[tone];
  const clickable = typeof onClick === 'function';
  return (
    <div
      onClick={onClick}
      role={clickable ? 'button' : undefined}
      tabIndex={clickable ? 0 : undefined}
      onKeyDown={(e) => {
        if (clickable && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault();
          onClick?.();
        }
      }}
      title={clickable ? '点击查看对应商品明细' : undefined}
      className={cn(
        'rounded-lg border p-3',
        cls,
        clickable &&
          'cursor-pointer transition hover:shadow-sm hover:ring-2 hover:ring-offset-1',
        // 选中态：加粗描边，和未选中区分开
        clickable && active && 'ring-2 ring-offset-1',
        clickable && active && {
          default: 'ring-foreground/40',
          sky: 'ring-sky-400',
          emerald: 'ring-emerald-400',
          amber: 'ring-amber-400',
          rose: 'ring-rose-400',
        }[tone],
      )}
    >
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
        {icon}
        {label}
        {clickable && (
          <span className="ml-auto text-[10px] text-muted-foreground/60">
            {active ? '筛选中' : '查看'}
          </span>
        )}
      </div>
      <div className={cn('mt-1 text-2xl font-bold tabular-nums', val)}>{value}</div>
      <div className="text-[11px] text-muted-foreground">{sub}</div>
    </div>
  );
}

/** 补录 1688 SKU 的内联编辑器
 *
 * 【场景】
 *   行里有店小秘 SKU（来自店小秘订单），但没有对应的 1688 SKU
 *   （这些货在 1688 侧没采购记录，或映射表还没建）。
 *   用户在这里填入 1688 采购 SKU，就能建立映射，之后在途/入库都能归到这个店小秘 SKU。
 *
 * 【与 InlineMapEditor 的区别】
 *   InlineMapEditor：已知 1688 SKU，补店小秘 SKU
 *   本组件：已知店小秘 SKU，补 1688 SKU
 */
function InlineAliSkuEditor({ row, onSaved }: { row: StockRow; onSaved: () => void }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const save = async () => {
    const raw = value.trim();
    if (!raw) {
      setErr('请输入 1688 SKU');
      return;
    }
    // 支持一次填多个
    const targets = raw
      .split(/[,，、\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (!targets.length) {
      setErr('请输入 1688 SKU');
      return;
    }
    // 1688 SKU 一般是 13 位数字
    const invalid = targets.find((t) => !/^\d{8,20}$/.test(t));
    if (invalid) {
      setErr(`「${invalid}」格式不对，1688 SKU 应为 8~20 位数字`);
      return;
    }

    setBusy(true);
    setErr('');
    try {
      const pairs = targets.map((ali) => ({ aliSku: ali, dxmSku: row.dxmSku }));
      const r = await fetch('/api/mapping/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pairs }),
      }).then((x) => x.json());
      if (r.ok) {
        onSaved();
        setEditing(false);
        setValue('');
      } else {
        setErr(r.error ?? '保存失败');
      }
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  };

  if (!editing) {
    return (
      <button
        onClick={() => setEditing(true)}
        className="inline-flex items-center gap-0.5 rounded border border-dashed border-amber-300 bg-amber-50 px-1 py-0 text-[10px] text-amber-700 hover:border-amber-400 hover:bg-amber-100"
        title="补充这个店小秘 SKU 对应的 1688 采购 SKU"
      >
        <Pencil className="size-2.5" />
        缺 1688 SKU
      </button>
    );
  }

  return (
    <div className="mt-0.5 flex flex-col gap-0.5">
      <div className="flex items-center gap-1">
        <input
          autoFocus
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            setErr('');
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void save();
            if (e.key === 'Escape') {
              setEditing(false);
              setValue('');
              setErr('');
            }
          }}
          placeholder="1688 SKU"
          className="w-32 rounded border border-amber-300 px-1 py-0.5 text-[10px] outline-none focus:border-amber-500"
        />
        <button
          onClick={() => void save()}
          disabled={busy}
          className="rounded bg-amber-600 p-0.5 text-white hover:bg-amber-700 disabled:opacity-50"
          title="保存（回车）"
        >
          <Check className="size-2.5" />
        </button>
        <button
          onClick={() => {
            setEditing(false);
            setValue('');
            setErr('');
          }}
          className="rounded p-0.5 text-muted-foreground hover:bg-muted"
          title="取消（Esc）"
        >
          <X className="size-2.5" />
        </button>
      </div>
      {err && <div className="text-[10px] text-rose-600">{err}</div>}
    </div>
  );
}

/** SKU 单元格：展示 + 双击编辑
 *
 * 【交互设计】
 *   双击任意行的 SKU 区域进入编辑态，同时可改店小秘 SKU 和 1688 SKU。
 *   这样不管是「缺店小秘 SKU」「缺1688 SKU」还是「映射错了」，都用同一个入口解决，
 *   不用记哪行该点哪个按钮。
 *
 * 【为什么要两个输入框】
 *   一行里店铺 SKU 和 1688 SKU 是两回事：
 *     - 店小秘 SKU 是库存记账主体（可能一个对应多个 1688 SKU）
 *     - 1688 SKU 是采购来源，可能一行聚合了多个
 *   编辑时两个都允许改，留空表示不改动。
 */
function SkuCell({ row, onSaved }: { row: StockRow; onSaved: () => void }) {
  const [editing, setEditing] = useState(false);
  const [dxmVal, setDxmVal] = useState('');
  const [aliVal, setAliVal] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  // 编辑态实时查询：输入的这个店小秘 SKU 目前有多少在架库存
  // 【为什么需要】改映射时最怕改错 SKU，看不到对应库存就只能凭记忆。
  // 旁边直接显示在架/占用/可用，一眼就能判断是不是想找的那个商品。
  const [lookup, setLookup] = useState<StockLookup | null>(null);
  const [lookupBusy, setLookupBusy] = useState(false);

  useEffect(() => {
    if (!editing) return;
    const sku = dxmVal.trim();
    // 太短的不查（避免每敲一个字都打接口）
    if (!sku || sku.length < 5) {
      setLookup(null);
      return;
    }
    let cancelled = false;
    setLookupBusy(true);
    const timer = setTimeout(() => {
      fetch(`/api/stock/lookup?sku=${encodeURIComponent(sku)}`)
        .then((r) => r.json())
        .then((d) => {
          if (!cancelled) setLookup(d?.ok ? d : null);
        })
        .catch(() => {
          if (!cancelled) setLookup(null);
        })
        .finally(() => {
          if (!cancelled) setLookupBusy(false);
        });
    }, 350); // 防抖：停止输入 350ms 后才查
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [editing, dxmVal]);

  const startEdit = () => {
    setDxmVal(row.dxmSku || '');
    setAliVal(row.aliSkus.join(', '));
    setErr('');
    setLookup(null);
    setEditing(true);
  };

  const save = async () => {
    const dxm = dxmVal.trim();
    const alis = aliVal
      .split(/[,，、\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    // 只改其中一个也允许；但两者都空就没意义
    const dxmChanged = dxm !== (row.dxmSku || '');
    const aliChanged = alis.join(',') !== row.aliSkus.join(',');
    if (!dxmChanged && !aliChanged) {
      setEditing(false);
      return;
    }

    // 校验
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
      setErr('店小秘 SKU 不能为空（库存要按它记账）');
      return;
    }

    setBusy(true);
    setErr('');
    try {
      // 一次批量提交：保留的写映射，删掉的拉黑，后端只重算一次
      const keep = alis;
      const remove = row.aliSkus.filter((a) => !alis.includes(a));
      const r = await fetch('/api/mapping/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dxmSku: dxm, aliSkus: keep, removeAliSkus: remove }),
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
        className="flex flex-col gap-1 rounded border border-blue-300 bg-blue-50/50 p-1.5"
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            setEditing(false);
            setErr('');
          }
        }}
      >
        <div className="flex items-center gap-1">
          <span className="w-14 shrink-0 text-[10px] text-muted-foreground">店小秘</span>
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
            className="w-28 rounded border px-1 py-0.5 font-mono text-[11px] outline-none focus:border-blue-500"
          />
        </div>

        {/* 该 SKU 当前的库存快照 —— 确认改对了没有
            改映射最怕改错，旁边直接给出在架/可用件数就能一眼核对 */}
        {lookupBusy && (
          <div className="pl-[60px] text-[10px] text-muted-foreground">查询库存…</div>
        )}
        {!lookupBusy && lookup && lookup.inStock > 0 && (
          <div className="rounded border border-emerald-200 bg-emerald-50/60 px-1.5 py-1 text-[10px] leading-tight">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <span className="text-muted-foreground">在架</span>
              <span className="font-bold tabular-nums text-emerald-700">{lookup.inStock}</span>
              {lookup.occupied > 0 && (
                <>
                  <span className="text-muted-foreground">占用</span>
                  <span className="font-semibold tabular-nums text-amber-700">
                    {lookup.occupied}
                  </span>
                </>
              )}
              <span className="text-muted-foreground">可用</span>
              <span
                className={cn(
                  'font-bold tabular-nums',
                  lookup.available < 0 ? 'text-rose-600' : 'text-emerald-700',
                )}
              >
                {lookup.available}
              </span>
              {lookup.inTransit > 0 && (
                <>
                  <span className="text-muted-foreground">在途</span>
                  <span className="font-semibold tabular-nums text-blue-600">
                    {lookup.inTransit}
                  </span>
                </>
              )}
            </div>
            {(lookup.productName || lookup.receiptCount > 0) && (
              <div className="mt-0.5 truncate text-muted-foreground">
                {lookup.productName && (
                  <span title={lookup.productName}>{lookup.productName.slice(0, 18)}</span>
                )}
                {lookup.receiptCount > 0 && (
                  <span className="ml-1">
                    · 入库 {lookup.receiptCount} 批（累计 {lookup.receivedTotal}
                    {lookup.shippedTotal > 0 && `，已发 ${lookup.shippedTotal}`}）
                  </span>
                )}
              </div>
            )}
          </div>
        )}
        {!lookupBusy && lookup && !lookup.found && (
          <div className="pl-[60px] text-[10px] text-amber-600">无在架库存</div>
        )}
        {!lookupBusy && lookup && lookup.found && lookup.inStock <= 0 && (
          <div className="pl-[60px] text-[10px] text-amber-600">无在架库存</div>
        )}
        <div className="flex items-center gap-1">
          <span className="w-14 shrink-0 text-[10px] text-muted-foreground">1688</span>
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
            className="w-28 rounded border px-1 py-0.5 font-mono text-[11px] outline-none focus:border-blue-500"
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

  // ===== 展示态 =====
  // 【不显示「缺 SKU」类提示】
  //   已下架商品的映射永远补不齐，在列表里标红只会制造噪音。
  //   这里只显示已有的店小秘 SKU；没有就显示一个中性占位符，
  //   双击编辑能力仍然保留（悬停 tooltip 会提示）。
  return (
    <div
      onDoubleClick={startEdit}
      className="cursor-pointer select-none rounded px-1 py-0.5 hover:bg-blue-50"
      title="双击编辑 SKU"
    >
      {row.dxmSku ? (
        <code className="rounded bg-primary/10 px-1.5 py-0.5 text-xs font-semibold text-primary">
          {row.dxmSku}
        </code>
      ) : (
        <span className="text-xs text-muted-foreground/50">—</span>
      )}
      {row.aliSkus.length > 0 && (
        <div className="mt-0.5 text-[10px] text-muted-foreground">
          {row.aliSkus.slice(0, 2).join(', ')}
          {row.aliSkus.length > 2 && ` +${row.aliSkus.length - 2}`}
        </div>
      )}
    </div>
  );
}

/** 未映射行的内联映射编辑器
 *
 * 【为什么要内联】
 *   库存页是处理商品的唯一场景，看到未映射还要跳去「SKU 映射」页很打断。
 *   直接在表格里填完即可，填完立刻重算库存归属。
 *
 * 【一填多】
 *   一个 1688 SKU 可能供应多个店小秘 SKU（同款多渠道）。
 *   所以支持输入多个，用逗号分隔，每个都会建一条映射。
 */
function InlineMapEditor({ row, onSaved }: { row: StockRow; onSaved: () => void }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  // 未映射行走这里时，aliSkus 可能只有一个（也可能聚合了多个同规格的）
  const aliSku = row.aliSkus[0] ?? '';

  const save = async () => {
    const raw = value.trim();
    if (!raw) {
      setErr('请输入店小秘 SKU');
      return;
    }
    // 支持一次填多个，逗号/顿号/空格分隔
    const targets = raw
      .split(/[,，、\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    if (!targets.length) {
      setErr('请输入店小秘 SKU');
      return;
    }
    const invalid = targets.find((t) => t.length < 5 || !/^\d[\dA-Za-z-]*$/.test(t));
    if (invalid) {
      setErr(`「${invalid}」格式不对，店小秘 SKU 一般是 10 位以上数字`);
      return;
    }

    setBusy(true);
    setErr('');
    try {
      // 为该行的每个 1688 SKU 都建立映射
      const pairs = row.aliSkus.flatMap((ali) =>
        targets.map((dxm) => ({ aliSku: ali, dxmSku: dxm })),
      );
      const r = await fetch('/api/mapping/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pairs }),
      }).then((x) => x.json());
      if (r.ok) {
        // 后端已重算库存归属，这里只刷新本地数据（不重新采集，秒级完成）
        onSaved();
        setEditing(false);
        setValue('');
      } else {
        setErr(r.error ?? '保存失败');
      }
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  };

  if (!editing) {
    return (
      <button
        onClick={() => setEditing(true)}
        className="inline-flex items-center gap-1 rounded border border-dashed border-rose-300 bg-rose-50 px-1.5 py-0.5 text-xs text-rose-600 hover:border-rose-400 hover:bg-rose-100"
        title={`为 ${row.aliSkus.join(', ')} 补充店小秘 SKU`}
      >
        <Pencil className="size-3" />
        未映射 · 点击补充
      </button>
    );
  }

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-1">
        <input
          autoFocus
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            setErr('');
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void save();
            if (e.key === 'Escape') {
              setEditing(false);
              setValue('');
              setErr('');
            }
          }}
          placeholder="店小秘 SKU"
          className="w-36 rounded border border-rose-300 px-1.5 py-0.5 text-xs outline-none focus:border-rose-500"
        />
        <button
          onClick={() => void save()}
          disabled={busy}
          className="rounded bg-rose-600 p-1 text-white hover:bg-rose-700 disabled:opacity-50"
          title="保存（回车）"
        >
          <Check className="size-3" />
        </button>
        <button
          onClick={() => {
            setEditing(false);
            setValue('');
            setErr('');
          }}
          className="rounded p-1 text-muted-foreground hover:bg-muted"
          title="取消（Esc）"
        >
          <X className="size-3" />
        </button>
      </div>
      {row.aliSkus.length > 1 && (
        <div className="text-[10px] text-muted-foreground">
          将同时绑定 {row.aliSkus.length} 个 1688 SKU
        </div>
      )}
      {err && <div className="text-[10px] text-rose-600">{err}</div>}
    </div>
  );
}

/** 已下架标记：区分「还要退货/发货」与「只剩死库存」
 *
 * 【为什么分两种颜色】
 *   已下架商品最容易出事的是「还有在途/占用」——
 *   货在路上或平台还有订单要发，一旦漏看就会压货或超卖。
 *   只剩在架库存的已下架商品不需要退货，只是不能上架卖，灰色提示即可。
 */
function DelistedBadge({ row }: { row: StockRow }) {
  const pending =
    row.inTransitQty > 0 || row.occupiedQty > 0 || row.signedQty > 0;
  const hasStock = row.inStockQty > 0;
  if (!pending && !hasStock) {
    return (
      <span className="mt-0.5 inline-block rounded border border-slate-300 bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-500">
        已下架 · 已清空
      </span>
    );
  }
  return (
    <span
      className={cn(
        'mt-0.5 inline-block rounded border px-1.5 py-0.5 text-[10px]',
        pending
          ? 'border-amber-300 bg-amber-50 text-amber-700'
          : 'border-slate-300 bg-slate-100 text-slate-500',
      )}
      title={
        pending
          ? 'Temu 后台已下架，但仍有在途/占用/待入库，跟踪至清空（可能退货）'
          : 'Temu 后台已下架，手上仍有库存，不能再上架销售'
      }
    >
      {pending ? '已下架 · 待清理' : '已下架 · 有库存'}
    </span>
  );
}

/**
 * 在架单元格：展示 + 点击编辑
 *
 * 【为什么允许直接改】
 *   在架 = 入库累计 − 发货累计。只要入库记录有缺失（系统 12-08 才开始录，
 *   更早的货没录进来），算出来的数就会偏小。用户实际点过货、知道真实数量，
 *   就应该能直接改。
 *
 * 【为什么改的是「调整量」不是原始台账】
 *   直接插入一条入库单会污染入库台账（入库件数、批次、渠道统计全被带偏），
 *   事后也分不清哪条是真入库。所以这里提交的是「我想让它显示成 N」，
 *   后端换算成差值存到 stock_adjust，原始台账永远真实、调整可撤销。
 *
 * 【改过之后怎么看出来】
 *   数字旁边标「手工」，鼠标悬停能看到「系统算出 X，你改成了 Y」，
 *   并提供一键撤销，回到系统值。
 */
function InStockCell({ row, onSaved }: { row: StockRow; onSaved: () => void }) {
  const [editing, setEditing] = useState(false);
  const [val, setVal] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const adjusted = (row.adjustQty ?? 0) !== 0;

  // 【记账主体：优先店小秘 SKU，没有就用 1688 SKU】
  //   调整量必须挂在某个标识上。正常情况下挂店小秘 SKU（库存就按它记账）。
  //   但「未映射」的行也有在架库存要修正（比如新采购还没配映射），
  //   不能因为缺映射就不让改 —— 那反而把这些货彻底锁死了。
  //   所以没有店小秘 SKU 时，退化成用第一个 1688 SKU 当 key。
  const adjustKey = row.dxmSku || (row.aliSkus && row.aliSkus[0]) || '';
  const canEdit = !!adjustKey;

  const startEdit = () => {
    if (!canEdit) return;
    setVal(String(row.inStockQty ?? 0));
    setErr('');
    setEditing(true);
  };

  const submit = async () => {
    const raw = val.trim();
    if (!/^\d+$/.test(raw)) {
      setErr('请填 0 或正整数');
      return;
    }
    const qty = Number(raw);
    if (qty === row.inStockQty) {
      setEditing(false);
      return;
    }
    setBusy(true);
    setErr('');
    try {
      const r = await fetch('/api/stock/adjust', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dxmSku: adjustKey, qty }),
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

  const clearAdjust = async () => {
    setBusy(true);
    try {
      await fetch('/api/stock/adjust/clear', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dxmSku: adjustKey }),
      });
      onSaved();
    } finally {
      setBusy(false);
    }
  };

  // ===== 编辑态 =====
  if (editing) {
    return (
      <div className="flex flex-col items-end gap-1 rounded bg-emerald-50/70 p-1 ring-1 ring-emerald-300">
        <div className="flex items-center gap-1">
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
            className="w-20 rounded border-2 border-emerald-500 bg-white px-1.5 py-0.5 text-right text-sm font-bold tabular-nums text-emerald-800 outline-none focus:border-emerald-600"
          />
          <button
            onClick={() => void submit()}
            disabled={busy}
            title="保存（回车）"
            className="rounded bg-emerald-600 p-1 text-white hover:bg-emerald-700 disabled:opacity-50"
          >
            <Check className="size-3.5" />
          </button>
          <button
            onClick={() => setEditing(false)}
            title="取消（Esc）"
            className="rounded border border-slate-300 bg-white p-1 text-slate-500 hover:bg-slate-100"
          >
            <X className="size-3.5" />
          </button>
        </div>
        {err && <span className="text-[10px] text-rose-600">{err}</span>}
        {!err && (row.calcInStock ?? 0) !== row.inStockQty && (
          <span className="text-[10px] text-slate-500">
            系统算出 {row.calcInStock ?? 0}
          </span>
        )}
      </div>
    );
  }

  // ===== 展示态 =====
  return (
    <div className="group flex flex-col items-end">
      <button
        onClick={startEdit}
        disabled={!canEdit}
        title={
          !canEdit
            ? '这一行缺少可用的 SKU 标识，无法记录库存调整'
            : adjusted
              ? `已手工调整\n系统算出 ${row.calcInStock ?? 0}，你改成了 ${row.inStockQty}\n点击可再改`
              : '点击可直接修改在架件数'
        }
        className={cn(
          'inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-bold tabular-nums transition',
          canEdit && 'hover:bg-emerald-100 hover:ring-1 hover:ring-emerald-400',
          !canEdit && 'cursor-not-allowed opacity-60',
          adjusted ? 'text-amber-700' : 'text-emerald-700',
        )}
      >
        {row.inStockQty}
        {adjusted ? (
          <span className="rounded bg-amber-100 px-1 text-[9px] font-normal text-amber-700">
            手工
          </span>
        ) : (
          canEdit && (
            // 悬停才出现的铅笔，明确告诉用户「这里能点」
            <Pencil className="size-2.5 opacity-0 transition group-hover:opacity-60" />
          )
        )}
      </button>
      {row.shippedTotal > 0 && (
        <div className="text-[10px] text-muted-foreground">已扣 {row.shippedTotal}</div>
      )}
      {(row.overflowQty ?? 0) > 0 && (
        <div
          className="text-[10px] text-rose-500"
          title={`发货成功 ${row.shippedTotal} 件，但入库只录了 ${row.receivedTotal} 件。差额 ${row.overflowQty} 件是更早的入库没录进系统，在架已按 0 计。`}
        >
          入库缺 {row.overflowQty}
        </div>
      )}
      {adjusted && (
        <button
          onClick={() => void clearAdjust()}
          disabled={busy}
          title={`撤销手工调整，回到系统值 ${row.calcInStock ?? 0}`}
          className="text-[10px] text-muted-foreground hover:text-rose-600 hover:underline"
        >
          撤销
        </button>
      )}
    </div>
  );
}

function StockRowView({
  row,
  onReceive,
  onMapped,
}: {
  row: StockRow;
  onReceive: () => void;
  onMapped: () => void;
}) {
  const occEntries = Object.entries(row.occupiedByState);
  return (
    <tr className={cn('border-t hover:bg-muted/30', row.readyToReceive && 'bg-emerald-50/40')}>
      <td className="px-3 py-2">
        <div className="flex items-center gap-2">
          {row.imageUrl ? (
            row.offerId ? (
              <a
                href={`https://detail.1688.com/offer/${row.offerId}.html`}
                target="_blank"
                rel="noreferrer"
                title="在 1688 打开商品详情"
                className="shrink-0"
              >
                <img
                  src={row.imageUrl}
                  alt=""
                  className="size-9 rounded border object-cover hover:ring-2 hover:ring-blue-400"
                  loading="lazy"
                />
              </a>
            ) : (
              <img src={row.imageUrl} alt="" className="size-9 shrink-0 rounded border object-cover" loading="lazy" />
            )
          ) : (
            <div className="flex size-9 items-center justify-center rounded border bg-muted">
              <Package className="size-4 text-muted-foreground" />
            </div>
          )}
          <div className="min-w-0 max-w-[280px]">
            {row.offerId ? (
              <a
                href={`https://detail.1688.com/offer/${row.offerId}.html`}
                target="_blank"
                rel="noreferrer"
                title={`在 1688 打开：${row.productName}\nOffer: ${row.offerId}`}
                className="group flex items-center gap-1 truncate text-foreground hover:text-blue-600 hover:underline"
              >
                <span className="truncate">{row.productName || '—'}</span>
                <ExternalLink className="size-3 shrink-0 opacity-0 group-hover:opacity-100" />
              </a>
            ) : (
              <div className="truncate" title={row.productName || '无 1688 来源'}>
                {row.productName || '—'}
              </div>
            )}
            {row.specText && (
              <div className="truncate text-xs text-muted-foreground" title={row.specText}>
                {row.specText}
              </div>
            )}
            {row.delisted && <DelistedBadge row={row} />}
          </div>
        </div>
      </td>

      <td className="px-3 py-2">
        <SkuCell row={row} onSaved={onMapped} />
      </td>

      {/* 在途：物流还没签收的件数（货还在路上） */}
      <td className="px-3 py-2 text-right">
        <div
          className={cn(
            'font-bold tabular-nums',
            row.inTransitQty > 0 ? 'text-sky-700' : 'text-muted-foreground/60',
          )}
          title="物流未签收件数（货还在路上）"
        >
          {row.inTransitQty}
        </div>
      </td>

      {/* 已签收：货已到、但还没点确认入库。单独成列，避免和「在途」混看 */}
      <td className="px-3 py-2 text-right">
        {row.signedQty > 0 ? (
          <div
            className="inline-flex items-center gap-0.5 rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 text-[11px] font-semibold text-emerald-700"
            title="物流已签收、待确认入库的件数"
          >
            <PackageCheck className="size-3" />
            {row.signedQty}
          </div>
        ) : (
          <span className="text-xs text-muted-foreground/60">0</span>
        )}
      </td>

      <td className="px-3 py-2 text-right">
        <InStockCell row={row} onSaved={onMapped} />
      </td>

      <td className="px-3 py-2">
        {occEntries.length ? (
          <div className="flex flex-wrap gap-1">
            {occEntries.map(([st, q]) => (
              <span
                key={st}
                className="rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[10px] text-amber-700"
              >
                {st} {q}
              </span>
            ))}
          </div>
        ) : (
          <span className="text-xs text-muted-foreground">—</span>
        )}
      </td>

      <td className="px-3 py-2 text-right">
        <span
          className={cn(
            'font-bold tabular-nums',
            row.availableQty < 0 ? 'text-rose-600' : 'text-foreground',
          )}
        >
          {row.availableQty}
        </span>
        {row.availableQty < 0 && (
          <AlertTriangle className="ml-1 inline size-3 text-rose-500" />
        )}
      </td>

      <td className="px-3 py-2">
        {row.readyToReceive && row.dxmSku ? (
          <Button size="sm" className="h-7 px-2.5 text-xs" onClick={onReceive}>
            <PackageCheck className="size-3.5" />
            确认入库
          </Button>
        ) : row.unmapped ? (
          <span className="text-[10px] text-muted-foreground">需先映射</span>
        ) : null}
      </td>
    </tr>
  );
}

/** 确认入库弹框：可修改实收数量 */
function ReceiveDialog({
  row,
  onClose,
  onDone,
}: {
  row: StockRow;
  onClose: () => void;
  onDone: () => void;
}) {
  const [qty, setQty] = useState(row.signedQty || row.inTransitQty);
  const [remark, setRemark] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const expected = row.signedQty || row.inTransitQty;
  const diff = qty - expected;

  const submit = async () => {
    if (qty <= 0) {
      setErr('实收数量必须大于 0');
      return;
    }
    setBusy(true);
    setErr('');
    try {
      const r = await fetch('/api/stock/receive', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          dxmSku: row.dxmSku,
          aliSkus: row.aliSkus,
          productName: row.productName,
          specText: row.specText,
          imageUrl: row.imageUrl,
          expectedQty: expected,
          receivedQty: qty,
          aliOrderIds: row.transitItems.flatMap((t) => t.aliOrderIds),
          remark,
        }),
      }).then((x) => x.json());
      if (r.ok) {
        onDone();
      } else {
        setErr(r.error ?? '入库失败');
      }
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40"
      onClick={onClose}
    >
      <div
        className="w-[520px] rounded-lg bg-white p-5 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="mb-1 text-base font-bold">确认入库</h3>
        <p className="mb-4 text-xs text-muted-foreground">
          核实实际收到的数量，确认后转为在架库存
        </p>

        <div className="mb-4 rounded border bg-muted/30 p-3">
          <div className="flex items-center gap-2">
            {row.imageUrl && (
              <img src={row.imageUrl} alt="" className="size-12 rounded border object-cover" />
            )}
            <div className="min-w-0">
              <div className="truncate text-sm font-medium">{row.productName}</div>
              <div className="truncate text-xs text-muted-foreground">{row.specText}</div>
              <code className="text-xs text-primary">{row.dxmSku}</code>
            </div>
          </div>
        </div>

        {/* 在途明细 */}
        <div className="mb-4">
          <div className="mb-1.5 text-xs font-medium text-muted-foreground">关联在途批次</div>
          <div className="max-h-32 space-y-1 overflow-auto">
            {row.transitItems.map((t, i) => (
              <div
                key={i}
                className="flex items-center gap-2 rounded border bg-white px-2 py-1 text-xs"
              >
                <span
                  className={cn(
                    'rounded border px-1 py-0.5',
                    STATUS_STYLE[t.traceStatus] ?? 'bg-slate-100',
                  )}
                >
                  {t.traceStatus}
                </span>
                <span className="font-mono text-[10px] text-muted-foreground">{t.aliSku}</span>
                <div className="flex-1" />
                <span className="font-semibold tabular-nums">{t.qty} 件</span>
              </div>
            ))}
          </div>
        </div>

        {/* 数量输入 */}
        <div className="mb-4">
          <label className="mb-1.5 block text-xs font-medium">
            实收数量
            <span className="ml-1 text-muted-foreground">
              （应到 {expected} 件，可修改）
            </span>
          </label>
          <div className="flex items-center gap-2">
            <button
              onClick={() => setQty((q) => Math.max(0, q - 1))}
              className="rounded border p-1.5 hover:bg-muted"
            >
              <Minus className="size-4" />
            </button>
            <input
              type="number"
              value={qty}
              onChange={(e) => setQty(Math.max(0, Number(e.target.value) || 0))}
              className="w-28 rounded border px-3 py-1.5 text-center text-lg font-bold tabular-nums outline-none focus:border-amber-400"
            />
            <button
              onClick={() => setQty((q) => q + 1)}
              className="rounded border p-1.5 hover:bg-muted"
            >
              <Plus className="size-4" />
            </button>
            {diff !== 0 && (
              <span
                className={cn(
                  'text-xs font-medium',
                  diff > 0 ? 'text-emerald-600' : 'text-rose-600',
                )}
              >
                {diff > 0 ? `多收 ${diff}` : `少收 ${Math.abs(diff)}`} 件
              </span>
            )}
          </div>
        </div>

        <div className="mb-4">
          <label className="mb-1.5 block text-xs font-medium">备注（可选）</label>
          <input
            value={remark}
            onChange={(e) => setRemark(e.target.value)}
            placeholder="如：少发 2 件，已联系卖家补发"
            className="w-full rounded border px-3 py-1.5 text-sm outline-none focus:border-amber-400"
          />
        </div>

        {err && (
          <div className="mb-3 rounded border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
            {err}
          </div>
        )}

        <div className="flex justify-end gap-2">
          <Button variant="outline" size="sm" onClick={onClose}>
            取消
          </Button>
          <Button size="sm" onClick={() => void submit()} disabled={busy}>
            {busy ? '入库中…' : '确认入库'}
          </Button>
        </div>
      </div>
    </div>
  );
}
