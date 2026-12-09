// 后端 API 客户端
// 前后端同源部署，直接相对路径请求即可

export interface InventoryRow {
  dxmSku: string;
  aliSkus: string[];
  productName: string;
  specText: string;
  imageUrl: string;
  inTransitQty: number;
  receivedQty: number;
  traceStatus: string;
  mailNo: string;
  traceRemark: string;
  aliOrderIds: string[];
  dxmOrderIds: string[];
  deadline: string;
  daysLeft: number | null;
  alert: 'normal' | 'warn5' | 'warn4' | 'overdue';
  earliestOrderTime: string;
  unmapped: boolean;
}

export interface Summary {
  skuCount: number;
  inTransitTotal: number;
  warn5: number;
  warn4: number;
  overdue: number;
  unmapped: number;
  byStatus: Record<string, number>;
}

export interface InventoryResp {
  ok: boolean;
  rows: InventoryRow[];
  summary: Summary;
  updated_at: string | null;
  error: string | null;
  needLogin?: boolean;
}

export interface LoginState {
  name: string;
  logged_in: boolean;
  missing: string[];
  cookie_count: number;
}

export interface StatusResp {
  ok: boolean;
  login: Record<string, LoginState>;
  cache: { updated_at: string | null; error: string | null; rowCount: number };
  mappingCount: number;
  collecting: boolean;
}

export interface MappingItem {
  aliSku: string;
  dxmSku: string;
}

export interface EventItem {
  id: number;
  created_at: string;
  dxm_sku: string;
  level: string;
  days_left: number;
  message: string;
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...init,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok && !data.error) {
    throw new Error(`HTTP ${r.status}`);
  }
  return data as T;
}

export const api = {
  status: () => req<StatusResp>('/api/status'),

  inventory: () => req<InventoryResp>('/api/inventory'),

  refresh: () =>
    req<InventoryResp & { stats?: Record<string, number> }>('/api/refresh', {
      method: 'POST',
    }),

  login: (site: string) =>
    req<{ ok: boolean; error?: string }>('/api/login', {
      method: 'POST',
      body: JSON.stringify({ site }),
    }),

  mappingList: () =>
    req<{ ok: boolean; items: MappingItem[]; count: number; dismissed: string[] }>(
      '/api/mapping',
    ),

  setMapping: (aliSku: string, dxmSku: string) =>
    req<{ ok: boolean; error?: string }>('/api/mapping', {
      method: 'POST',
      body: JSON.stringify({ aliSku, dxmSku }),
    }),

  deleteMapping: (aliSku: string) =>
    req<{ ok: boolean }>(`/api/mapping/${encodeURIComponent(aliSku)}`, {
      method: 'DELETE',
    }),

  dismiss: (aliSku: string, undo = false) =>
    req<{ ok: boolean }>('/api/mapping/dismiss', {
      method: 'POST',
      body: JSON.stringify({ aliSku, undo }),
    }),

  importMapping: (pairs: MappingItem[]) =>
    req<{ ok: boolean; imported: number }>('/api/mapping/import', {
      method: 'POST',
      body: JSON.stringify({ pairs }),
    }),

  events: (limit = 200) =>
    req<{ ok: boolean; items: EventItem[] }>(`/api/events?limit=${limit}`),

  trend: (days = 30) =>
    req<{ ok: boolean; items: Array<Record<string, unknown>> }>(
      `/api/trend?days=${days}`,
    ),
};
