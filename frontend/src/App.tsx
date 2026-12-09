// 应用主入口：顶部导航 + 页面路由 + 登录态提示
//
// 不引 react-router，用简单状态切换即可（只有 3 个页面）。

import { History, Link2, Package, Warehouse } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';

import { Button } from '@/components/ui/button';
import { api, type StatusResp } from '@/lib/api';
import { cn } from '@/lib/utils';
import { HistoryPage } from '@/pages/HistoryPage';
import { InventoryPage } from '@/pages/InventoryPage';
import { MappingPage } from '@/pages/MappingPage';
import { StockPage } from '@/pages/StockPage';

type Tab = 'stock' | 'inventory' | 'mapping' | 'history';

const TABS: { k: Tab; label: string; icon: React.ReactNode }[] = [
  { k: 'stock', label: '在架库存', icon: <Warehouse className="size-4" /> },
  { k: 'inventory', label: '在途预警', icon: <Package className="size-4" /> },
  { k: 'mapping', label: 'SKU 映射', icon: <Link2 className="size-4" /> },
  { k: 'history', label: '预警历史', icon: <History className="size-4" /> },
];

export default function App() {
  const [tab, setTab] = useState<Tab>('stock');
  const [status, setStatus] = useState<StatusResp | null>(null);
  const [loginMsg, setLoginMsg] = useState('');

  const loadStatus = useCallback(async () => {
    try {
      const s = await api.status();
      setStatus(s);
    } catch {
      // 后端未启动时静默
    }
  }, []);

  useEffect(() => {
    void loadStatus();
    const t = window.setInterval(() => void loadStatus(), 30000);
    return () => window.clearInterval(t);
  }, [loadStatus]);

  const needLogin = status
    ? Object.entries(status.login).filter(([, v]) => !v.logged_in)
    : [];

  const doLogin = async (site: string) => {
    setLoginMsg(`正在打开浏览器，请在窗口内完成 ${site} 登录…`);
    try {
      const r = await api.login(site);
      setLoginMsg(r.ok ? '登录成功，已保存 Cookie' : r.error ?? '登录失败');
      await loadStatus();
      window.setTimeout(() => setLoginMsg(''), 3000);
    } catch (e) {
      setLoginMsg(String(e));
    }
  };

  return (
    <div className="min-h-screen bg-background">
      {/* 顶部导航 */}
      <header className="sticky top-0 z-40 border-b bg-background/95 backdrop-blur">
        <div className="mx-auto flex h-14 max-w-[1400px] items-center gap-4 px-6">
          <div className="flex items-center gap-2">
            <div className="flex size-8 items-center justify-center rounded-lg bg-amber-50 ring-1 ring-amber-200">
              <Package className="size-4 text-amber-600" />
            </div>
            <span className="font-bold">熊大库存看板</span>
          </div>

          <nav className="flex gap-1">
            {TABS.map((t) => (
              <button
                key={t.k}
                onClick={() => setTab(t.k)}
                className={cn(
                  'flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium transition-colors',
                  tab === t.k
                    ? 'bg-amber-100 text-amber-800'
                    : 'text-muted-foreground hover:bg-muted',
                )}
              >
                {t.icon}
                {t.label}
              </button>
            ))}
          </nav>

          <div className="flex-1" />

          {/* 登录态 */}
          <div className="flex items-center gap-2">
            {status &&
              Object.entries(status.login).map(([site, v]) => (
                <button
                  key={site}
                  onClick={() => void doLogin(site)}
                  title={
                    v.logged_in
                      ? `${v.name} 已登录（${v.cookie_count} 个 Cookie）`
                      : `点击登录 ${v.name}`
                  }
                  className={cn(
                    'flex items-center gap-1 rounded border px-2 py-1 text-xs',
                    v.logged_in
                      ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                      : 'border-rose-200 bg-rose-50 text-rose-700',
                  )}
                >
                  <span
                    className={cn(
                      'size-1.5 rounded-full',
                      v.logged_in ? 'bg-emerald-500' : 'bg-rose-500',
                    )}
                  />
                  {v.name}
                </button>
              ))}
            {!status && (
              <span className="text-xs text-muted-foreground">
                后端未连接（请先运行 python3 run.py）
              </span>
            )}
          </div>
        </div>

        {loginMsg && (
          <div className="border-t bg-amber-50 px-6 py-1.5 text-xs text-amber-800">
            {loginMsg}
          </div>
        )}
        {needLogin.length > 0 && !loginMsg && (
          <div className="border-t bg-rose-50 px-6 py-1.5 text-xs text-rose-700">
            检测到 {needLogin.map(([, v]) => v.name).join('、')} 未登录，
            点击右上角按钮登录后才能采集数据
          </div>
        )}
      </header>

      <main>
        {tab === 'stock' && <StockPage />}
        {tab === 'inventory' && <InventoryPage />}
        {tab === 'mapping' && <MappingPage />}
        {tab === 'history' && <HistoryPage />}
      </main>
    </div>
  );
}
