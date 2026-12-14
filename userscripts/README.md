# userscripts

配套本看板使用的两个 Tampermonkey 脚本。都是单文件，粘贴进 Tampermonkey 即生效，
不需要构建。

| 脚本 | 作用 | 生效页面 |
|---|---|---|
| `dxm-可用库存编辑.user.js` | 订单页「可用库存」处直接改数字，回车写入仓库清单 | `*.dianxiaomi.com` 订单 → 待打单-有货 |
| `1688-显示店小秘SKU.user.js` | 1688 已买到的货品显示采购 SKU + 店小秘 SKU，支持按 SKU 搜订单 | `air.1688.com` 已买到的货品 |

两个脚本都依赖本看板后端（默认 `http://127.0.0.1:5566`）运行，
先启动看板再使用。

---

## 安装

脚本内没有 `@updateURL`，**装完不会自动更新**。改了代码必须重新安装，
并在 Tampermonkey 管理面板里删掉旧版本条目 —— 同一脚本装多份会互相干扰：

- 1688 脚本：多副本各自 tick，互相删除对方的徽标
- 库存编辑脚本：多副本会重复提交同一笔保存

### 方式一：本地托管（推荐）

看板仓库根目录起一个静态服务，用 URL 安装：

```bash
cd xiong-inventory/userscripts
python3 -m http.server 8765
```

浏览器打开对应 URL，Tampermonkey 会弹出安装页：

```
http://127.0.0.1:8765/dxm-可用库存编辑.user.js
http://127.0.0.1:8765/1688-显示店小秘SKU.user.js
```

### 方式二：手动粘贴

Tampermonkey 面板 → 添加新脚本 → 全选删除模板 → 粘贴文件全部内容 → 保存。

---

## dxm-可用库存编辑

### 只在「待打单 → 有货」页可用

实测各页面的「可用库存」元素数量：

| 页面 | `.order-sku` | `.order-sku__inventory` |
|---|---|---|
| 待审核 `/web/order/paid` | 0 | 0 |
| 发货成功 `/web/order/shipped/success` | 107 | **0** |
| 待打单 `/web/order/allocated` | 有 | 0 |
| **待打单-有货 `/web/order/allocated/has`** | 43 | **43** |

其他页面根本没有这个元素，脚本自然不会注入 —— 不是脚本坏了。

### 操作

| 操作 | 结果 |
|---|---|
| 输入数字 | 同一 SKU 的其他行立刻显示成这个值，标蓝「待同步」 |
| 回车 | 只提交一次，落库后所有行一起变绿 |
| Esc | 撤回，回到已落库的值 |
| 保存失败 | 所有行一起回滚，不留蓝色残留 |

### 同 SKU 多行同步的注意点

库存是仓库级、按 SKU 存一份。一个订单里同一个 SKU 出现多行时，
改一行必须让其他行跟着变，否则会出现「同一 SKU 三行三个库存」的矛盾状态。

技术上要满足几条（都踩过坑）：

- 同步靠注册表回调，不是重新扫 DOM —— 闭包里的 `curVal` 外部改不到
- 输入时只改显示不改基准，否则 Esc 回不到真实库存
- 页面表格重绘用 `innerHTML` 序列化，**事件监听器会全丢**，
  靠内存属性 `__xiongBound` 识别僵尸节点并重建
- 重绘触发的 blur 里 `input.isConnected` 仍是 `true`，
  必须延后 120ms 再判断，否则只是滚动列表就会写入库存

### 接口

```
① POST /api/warehouseProduct/pageList.json   searchType=1&searchValue=<SKU>
   → list[0].idStr
② GET  /api/warehouseProduct/editBefore.json?id=<ID>
   → 13 字段完整表单
③ POST /api/warehouseProduct/saveEdit.json   （JSON body）
   → 必须整体回写，只传 stockNum 会抹掉货架位和备注
```

请求间隔强制 ≥800ms。`totalSize === null` 表示被限流。

---

## 1688-显示店小秘SKU

### 徽标

商品项下插入两行徽标：`1688 <采购SKU>` / `店小秘 <映射SKU>`。
单击复制，双击改店小秘 SKU（写回看板的映射表）。

### 按 SKU 搜订单

页面右边缘的竖向 `SKU` 胶囊，点开是 360px 抽屉。

⚠️ **1688 官方搜索框不认 SKU**。实测对照：

| 关键词 | 接口收到的 `word` | 结果 |
|---|---|---|
| 商品名「围巾」 | `围巾` | 10 单 ✓ |
| 1688 SKU | 该 SKU 原文 | **0 单** ✗ |

placeholder 也印证：只支持「商品名称/订单号/下游订单号/运单号」。

脚本改走接口的 `skuId` 参数（`OrderListDataLineService.buyerOrderList`），
实测精确命中。店小秘 SKU 会先反查成名下所有 1688 SKU 再逐个查。

### 映射表

启动时从 `http://127.0.0.1:5566/api/mapping` 拉一次最新映射（实测 298 条），
覆盖脚本内置的静态快照（271 条）。看板没开或请求被拦就沿用内置表，不报错。

### 技术要点

| 问题 | 做法 |
|---|---|
| mtop 签名依赖页面 token | 注入 `<script>` 到主世界代发请求，`CustomEvent` 回传 |
| Chrome 拦 https 页面访问 127.0.0.1 | 用 `GM_xmlhttpRequest`（报错写 CORS，加响应头无效） |
| 引导遮罩 z-index:10000 挡住点击 | `unblockGuideOverlay()` 处理 `svg.driver-overlay` |
| 商品 ↔ 接口条目对应 | 四级锚点：entryId → 主图指纹 → 规格文本 → 顺序 |

---

## 排查

| 现象 | 检查 |
|---|---|
| 没有任何徽标/输入框 | Tampermonkey 里是否 enabled；当前页面是否在 `@match` 范围 |
| 输入框在但敲字没反应 | 表格刚重绘过，等 1~2 秒；或脚本装了多份互相干扰 |
| 改了库存但页面没变 | 看板服务是否在 5566 运行；F12 看 `/api/warehouseProduct` 是否 200 |
| 双击改 SKU 没反应 | 引导遮罩（`svg.driver-overlay`）是否还在 |
| 1688 搜 SKU 无结果 | 先确认看板在跑（映射表拉不到时会退化成内置快照） |
