// 抓取 1688 订单与物流 → data/ali-cache.json
//
// 【为什么这么设计】
//   1688 的 mtop 接口有风控，Python requests 直连必被拦：
//     FAIL_SYS_USER_VALIDATE / RGV587（TLS 指纹不像浏览器）
//   只有真实浏览器页面里 fetch 才通。
//
// 【为什么用全新的独立浏览器，而不是连用户的 Chrome】
//   连用户已开的 Chrome 会干扰他正在用的页面（甚至可能被 close 掉），
//   而且容易触发 1688 的登录检测。
//   改成：起一个 headless 浏览器，把已导出的 cookie 注入进去，
//   页面加载完就能正常调接口，对用户浏览器零影响。
//
// 【cookie 来源】data/cookies.json（登录成功后自动写回，见 /api/login）
import { chromium } from 'playwright';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const HOME = process.env.HOME;
const ROOT = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
const DATA_DIR = path.join(ROOT, 'data');
const BACKUP = path.join(DATA_DIR, 'cookies.json');
const OUT = path.join(DATA_DIR, 'ali-cache.json');

const CHROME =
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';
const APPKEY = '12574478';
const ORDER_API = 'mtop.1688.trading.dataline.service';
const TRACE_API = 'mtop.1688.MtopLgtTraceService.queryTrace';

/** 读 cookie：只用已保存的 cookies.json
 *
 * 【只用落地保存的凭证，彻底不碰用户 Chrome】
 *   反复 connectOverCDP 会干扰用户浏览器、触发登录检测，
 *   导致会话级 cookie（店小秘 JSESSIONID）丢失。
 */
function loadAliCookies() {
  for (const p of [BACKUP]) {
    if (!fs.existsSync(p)) continue;
    try {
      const d = JSON.parse(fs.readFileSync(p, 'utf8'));
      const list = d['1688'] || [];
      if (list.length) return list;
    } catch {}
  }
  return [];
}

/** 转成 Playwright addCookies 需要的格式 */
function toPlaywrightCookies(list) {
  return list
    .filter((c) => c.name && c.domain)
    .map((c) => ({
      name: c.name,
      value: c.value ?? '',
      domain: c.domain,
      path: c.path || '/',
      ...(c.expires && c.expires > 0 ? { expires: c.expires } : {}),
      ...(c.httpOnly ? { httpOnly: true } : {}),
      ...(c.secure ? { secure: true } : {}),
    }));
}

const cookies = loadAliCookies();
if (!cookies.length) {
  console.error('没有可用的 1688 cookie，请先在页面上重新登录 1688');
  process.exit(1);
}

let browser;
try {
  browser = await chromium.launch({
    executablePath: fs.existsSync(CHROME) ? CHROME : undefined,
    headless: true,
    args: ['--disable-blink-features=AutomationControlled'],
  });
  const ctx = await browser.newContext({ userAgent: UA });
  await ctx.addCookies(toPlaywrightCookies(cookies));

  const page = await ctx.newPage();
  // 必须导航到 1688 域，注入的 cookie 才会随请求带上
  await page.goto(
    'https://air.1688.com/app/ctf-page/trade-order-list/buyer-order-list.html',
    { waitUntil: 'domcontentloaded', timeout: 60000 },
  );
  await page.waitForTimeout(3000);

  const token = await page.evaluate(() => {
    const m = document.cookie.match(/_m_h5_tk=([^;]+)/);
    return m ? m[1].split('_')[0] : '';
  });
  if (!token) throw new Error('页面里取不到 _m_h5_tk，cookie 可能已失效');

  // 在页面内发 mtop 请求（自动带 cookie / referer / TLS 指纹）
  // wrap=true  → 订单列表需要 {serviceId, param} 包装
  // wrap=false → 物流轨迹接口直接收 {orderIds}，多包一层会报「缺少业务参数」
  async function mtop(api, serviceId, param, wrap = true) {
    const t = String(Date.now());
    const data = JSON.stringify(
      wrap ? { serviceId, param: JSON.stringify(param) } : param,
    );
    const sign = crypto
      .createHash('md5')
      .update(`${token}&${t}&${APPKEY}&${data}`)
      .digest('hex');
    const qs = new URLSearchParams({
      jsv: '2.7.4', appKey: APPKEY, t, sign, ecode: '1',
      type: 'json', valueType: 'string', api, v: '1.0', dataType: 'jsonp',
    });
    const url = `https://h5api.m.1688.com/h5/${api}/1.0/?${qs}`;
    return page.evaluate(
      async ({ url, data }) => {
        const r = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
          },
          body: 'data=' + encodeURIComponent(data),
          credentials: 'include',
        });
        const txt = await r.text();
        try { return JSON.parse(txt); } catch { return { __raw: txt.slice(0, 200) }; }
      },
      { url, data },
    );
  }

  // ---- 1. 订单列表（最多 10 页）----
  const orders = [];
  for (let p = 1; p <= 10; p++) {
    const body = await mtop(ORDER_API, 'OrderListDataLineService.buyerOrderList', {
      tradeStatus: '', page: p, pageSize: 100,
    });
    const ret = (body.ret || []).join(' ');
    if (!ret.includes('SUCCESS')) {
      throw new Error('1688 订单接口返回异常: ' + ret.slice(0, 120));
    }
    let d = body.data;
    if (typeof d === 'string') d = JSON.parse(d);
    let inner = d?.data?.result;
    if (typeof inner === 'string') inner = JSON.parse(inner);
    const list = inner?.data?.data || [];
    if (!list.length) break;

    for (const o of list) {
      orders.push({
        orderId: String(o.id || ''),
        status: o.status || '',
        statusLabel: o.statusLabel || '',
        createTime: o.gmtCreate || '',
        sellerName: o.sellerInfo?.companyName || o.sellerInfo?.loginId || '',
        entries: (o.orderEntries || []).map((e) => ({
          entryId: String(e.entryId || ''),
          skuId: String(e.skuId || ''),
          offerId: String(e.sourceId || ''),
          productName: e.productName || '',
          quantity: Number(e.quantity?.realAmount || e.quantity?.calAmount || 0),
          specText: (e.specInfo?.specItems || [])
            .filter((s) => s.specName && s.specValue)
            .map((s) => `${s.specName}: ${s.specValue}`)
            .join(' '),
          imageUrl: e.mainSummImageUrl || '',
        })),
      });
    }
    if (list.length < 100) break;
  }

  // ---- 2. 物流轨迹（每批 100 单）----
  const traces = {};
  const ids = orders.map((o) => o.orderId).filter(Boolean);
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    try {
      const body = await mtop(
        TRACE_API, 'MtopLgtTraceService.queryTrace',
        { orderIds: chunk.join(',') },
        false,
      );
      const lst = body.data?.result || [];
      for (const item of lst) {
        const oid = String(item.orderId || '');
        const tr = item.trace || [];
        if (oid && tr.length) traces[oid] = tr[tr.length - 1];
      }
    } catch (e) {
      console.error('物流批次失败:', String(e).slice(0, 80));
    }
  }

  fs.writeFileSync(
    OUT,
    JSON.stringify({ fetchedAt: new Date().toISOString(), orders, traces }),
    'utf8',
  );
  console.log(`已抓取 订单=${orders.length} 轨迹=${Object.keys(traces).length}`);
} catch (e) {
  console.error('抓取失败:', String(e).slice(0, 160));
  process.exit(1);
} finally {
  try {
    if (browser) await browser.close(); // 关的是自己起的独立浏览器
  } catch {}
}
