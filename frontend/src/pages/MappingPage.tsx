// SKU 映射管理页
//
// 支持：
//   - 查看全部 1688SKU → 店小秘SKU 映射
//   - 新增/修改/删除
//   - 批量导入（粘贴两列文本，来自 Excel）
//   - 忽略列表管理

import { Download, Plus, Save, Search, Trash2, Upload, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { Button } from '@/components/ui/button';
import { api, type MappingItem } from '@/lib/api';
import { cn } from '@/lib/utils';

export function MappingPage() {
  const [items, setItems] = useState<MappingItem[]>([]);
  const [dismissed, setDismissed] = useState<string[]>([]);
  const [keyword, setKeyword] = useState('');
  const [editing, setEditing] = useState<Record<string, string>>({});
  const [newAli, setNewAli] = useState('');
  const [newDxm, setNewDxm] = useState('');
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState('');
  const [msg, setMsg] = useState('');

  const load = useCallback(async () => {
    const r = await api.mappingList();
    setItems(r.items);
    setDismissed(r.dismissed);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const filtered = useMemo(() => {
    if (!keyword.trim()) return items;
    const kw = keyword.trim();
    return items.filter(
      (it) => it.aliSku.includes(kw) || it.dxmSku.includes(kw),
    );
  }, [items, keyword]);

  const toast = (m: string) => {
    setMsg(m);
    window.setTimeout(() => setMsg(''), 2500);
  };

  const saveOne = async (aliSku: string) => {
    const v = (editing[aliSku] ?? '').trim();
    if (!v) return;
    const r = await api.setMapping(aliSku, v);
    if (r.ok) {
      toast(`已保存 ${aliSku} → ${v}`);
      setEditing((e) => {
        const n = { ...e };
        delete n[aliSku];
        return n;
      });
      await load();
    } else {
      toast(r.error ?? '保存失败');
    }
  };

  const removeOne = async (aliSku: string) => {
    await api.deleteMapping(aliSku);
    toast(`已删除 ${aliSku}`);
    await load();
  };

  const addNew = async () => {
    if (!newAli.trim() || !newDxm.trim()) return;
    const r = await api.setMapping(newAli.trim(), newDxm.trim());
    if (r.ok) {
      toast('已新增');
      setNewAli('');
      setNewDxm('');
      await load();
    } else {
      toast(r.error ?? '新增失败');
    }
  };

  const doImport = async () => {
    // 解析「1688SKU,店小秘SKU」两列文本，逗号/制表符/空格都支持
    const pairs: MappingItem[] = [];
    importText.split('\n').forEach((line) => {
      const parts = line.split(/[,\t;]+/).map((s) => s.trim()).filter(Boolean);
      if (parts.length >= 2 && /^\d{6,}$/.test(parts[0])) {
        pairs.push({ aliSku: parts[0], dxmSku: parts[1] });
      }
    });
    if (!pairs.length) {
      toast('没有解析到有效数据，格式应为：1688SKU,店小秘SKU');
      return;
    }
    const r = await api.importMapping(pairs);
    toast(`已导入 ${r.imported} 条`);
    setImportOpen(false);
    setImportText('');
    await load();
  };

  const exportCsv = () => {
    const csv =
      '1688SKU,店小秘SKU\n' + items.map((i) => `${i.aliSku},${i.dxmSku}`).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `SKU映射_${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const undoDismiss = async (aliSku: string) => {
    await api.dismiss(aliSku, true);
    await load();
  };

  return (
    <div className="mx-auto max-w-[1200px] p-6">
      <div className="mb-5 flex items-center gap-3">
        <div className="flex-1">
          <h1 className="text-xl font-bold tracking-tight">SKU 映射管理</h1>
          <p className="text-sm text-muted-foreground">
            1688 采购 SKU → 店小秘 SKU · 共 {items.length} 条
            {dismissed.length > 0 && ` · ${dismissed.length} 个已忽略`}
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={exportCsv}>
          <Download className="size-4" />
          导出 CSV
        </Button>
        <Button variant="outline" size="sm" onClick={() => setImportOpen(true)}>
          <Upload className="size-4" />
          批量导入
        </Button>
      </div>

      {msg && (
        <div className="mb-3 rounded border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-700">
          {msg}
        </div>
      )}

      {/* 新增行 */}
      <div className="mb-3 flex items-center gap-2 rounded-lg border bg-muted/30 p-2">
        <input
          value={newAli}
          onChange={(e) => setNewAli(e.target.value)}
          placeholder="1688 SKU"
          className="w-44 rounded border px-2 py-1.5 font-mono text-sm outline-none focus:border-amber-400"
        />
        <span className="text-muted-foreground">→</span>
        <input
          value={newDxm}
          onChange={(e) => setNewDxm(e.target.value)}
          placeholder="店小秘 SKU"
          className="w-44 rounded border px-2 py-1.5 font-mono text-sm outline-none focus:border-amber-400"
        />
        <Button size="sm" onClick={() => void addNew()}>
          <Plus className="size-4" />
          新增
        </Button>
        <div className="flex-1" />
        <div className="relative">
          <Search className="absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <input
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            placeholder="搜索"
            className="w-48 rounded border py-1.5 pl-7 pr-2 text-sm outline-none focus:border-amber-400"
          />
        </div>
      </div>

      {/* 映射表 */}
      <div className="overflow-hidden rounded-lg border">
        <table className="w-full text-sm">
          <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
            <tr>
              <th className="px-3 py-2 font-medium">1688 SKU</th>
              <th className="px-3 py-2 font-medium">店小秘 SKU</th>
              <th className="px-3 py-2 w-32 font-medium">操作</th>
            </tr>
          </thead>
          <tbody>
            {filtered.map((it) => {
              const isEditing = it.aliSku in editing;
              return (
                <tr key={it.aliSku} className="border-t hover:bg-muted/30">
                  <td className="px-3 py-1.5 font-mono text-xs">{it.aliSku}</td>
                  <td className="px-3 py-1.5">
                    {isEditing ? (
                      <input
                        autoFocus
                        value={editing[it.aliSku]}
                        onChange={(e) =>
                          setEditing((s) => ({ ...s, [it.aliSku]: e.target.value }))
                        }
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void saveOne(it.aliSku);
                          if (e.key === 'Escape')
                            setEditing((s) => {
                              const n = { ...s };
                              delete n[it.aliSku];
                              return n;
                            });
                        }}
                        className="w-40 rounded border px-2 py-0.5 font-mono text-xs outline-none focus:border-amber-400"
                      />
                    ) : (
                      <code className="rounded bg-primary/10 px-1.5 py-0.5 text-xs font-semibold text-primary">
                        {it.dxmSku}
                      </code>
                    )}
                  </td>
                  <td className="px-3 py-1.5">
                    <div className="flex gap-1">
                      {isEditing ? (
                        <>
                          <button
                            onClick={() => void saveOne(it.aliSku)}
                            className="rounded p-1 text-emerald-600 hover:bg-emerald-50"
                            title="保存"
                          >
                            <Save className="size-3.5" />
                          </button>
                          <button
                            onClick={() =>
                              setEditing((s) => {
                                const n = { ...s };
                                delete n[it.aliSku];
                                return n;
                              })
                            }
                            className="rounded p-1 text-muted-foreground hover:bg-muted"
                            title="取消"
                          >
                            <X className="size-3.5" />
                          </button>
                        </>
                      ) : (
                        <button
                          onClick={() =>
                            setEditing((s) => ({ ...s, [it.aliSku]: it.dxmSku }))
                          }
                          className="rounded px-2 py-0.5 text-xs text-muted-foreground hover:bg-muted"
                        >
                          修改
                        </button>
                      )}
                      <button
                        onClick={() => void removeOne(it.aliSku)}
                        className="rounded p-1 text-rose-500 hover:bg-rose-50"
                        title="删除"
                      >
                        <Trash2 className="size-3.5" />
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
            {!filtered.length && (
              <tr>
                <td colSpan={3} className="px-3 py-10 text-center text-muted-foreground">
                  没有匹配的映射
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {/* 忽略列表 */}
      {dismissed.length > 0 && (
        <div className="mt-6">
          <h2 className="mb-2 text-sm font-semibold">已忽略的 SKU（不计入看板）</h2>
          <div className="flex flex-wrap gap-1.5">
            {dismissed.map((d) => (
              <span
                key={d}
                className="inline-flex items-center gap-1 rounded border bg-muted px-2 py-0.5 font-mono text-xs text-muted-foreground"
              >
                {d}
                <button
                  onClick={() => void undoDismiss(d)}
                  className="hover:text-rose-500"
                  title="取消忽略"
                >
                  <X className="size-3" />
                </button>
              </span>
            ))}
          </div>
        </div>
      )}

      {/* 导入弹窗 */}
      {importOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40"
          onClick={() => setImportOpen(false)}
        >
          <div
            className="w-[560px] rounded-lg bg-white p-5"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="mb-1 text-base font-semibold">批量导入映射</h3>
            <p className="mb-3 text-xs text-muted-foreground">
              每行一条，格式：<code>1688SKU,店小秘SKU</code>
              （可直接从 Excel 复制两列粘贴）
            </p>
            <textarea
              value={importText}
              onChange={(e) => setImportText(e.target.value)}
              rows={10}
              placeholder={'6011559413146,494411555614\n6330123456789,421632187505'}
              className="w-full rounded border p-2 font-mono text-xs outline-none focus:border-amber-400"
            />
            <div className="mt-3 flex justify-end gap-2">
              <Button variant="outline" size="sm" onClick={() => setImportOpen(false)}>
                取消
              </Button>
              <Button size="sm" onClick={() => void doImport()}>
                导入
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
