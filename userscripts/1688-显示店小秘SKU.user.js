// ==UserScript==
// @name         1688 已买到的货品 · 显示店小秘 SKU
// @namespace    https://xiong.local/ali1688-sku
// @version      1.9.0
// @description  在 1688「已买到的货品」每个商品下显示【1688采购SKU】和【店小秘SKU】，单击复制、双击改店小秘 SKU
// @author       xiong
// @match        https://air.1688.com/*
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      127.0.0.1
// @connect      localhost
// ==/UserScript==

/*
 * 【要解决的问题】
 *   1688「已买到的货品」页面本身不显示采购 SKU（skuId），
 *   只有商品标题和规格文字（颜色/尺码）。店小秘 SKU 更是 1688 不认识的。
 *   找货、对单时对不上号，只能一个个点开看。
 *
 * 【怎么做的】
 *   1. 主世界注入 hook，截获页面自己的 mtop 订单响应（fetch / XHR）
 *      → 拿到每个商品的 skuId，同时用 CustomEvent 回传给隔离世界
 *   2. 映射表从本地库存服务 http://127.0.0.1:5566 启动时拉取一次（实测 298 条），
 *      拉不到时回退脚本内置快照（271 条，打包时的静态副本），断网也能显示
 *   3. 在商品项的 shadow DOM（.product-sku-info）里插入徽标
 *
 * 【为什么用 Tampermonkey 而不是扩展】
 *   脚本是单文件，粘贴即生效，不用构建、不用打包、不受 Chrome 扩展更新策略影响。
 *
 * 【为什么取数要绕到主世界】
 *   mtop 的签名依赖页面自己的 lib.mtop（含 token、时间戳），
 *   隔离世界拿不到，所以注入 <script> 到主世界代发请求，
 *   再用 CustomEvent 把结果传回来。
 *
 * 【为什么用 GM_xmlhttpRequest 访问本地服务】
 *   https 页面直连 127.0.0.1 会被 Chrome 的 Local Network Access 拦掉，
 *   报错信息写成 CORS 但加响应头无效。GM_xmlhttpRequest 不受该限制。
 *
 * 【页面结构注意】
 *   1688 订单列表是 Web Components + Shadow DOM 多层嵌套：
 *     order-item（订单卡片）
 *       └─ shadowRoot → order-item-entry-product（商品项）
 *            └─ shadowRoot → .product-sku-info（规格区，徽标插这里）
 *   普通 querySelectorAll 穿不透 shadowRoot，必须递归查找。
 *
 *   商品项与接口条目的对应用四级锚点依次尝试（见 matchEntries）：
 *     ① entryId（= 订单号，但同订单内多条会重复，只能做粗筛）
 *     ② 主图指纹 imageKey()      ← 实际最可靠
 *     ③ 规格文本 blockSpecText()
 *     ④ 顺序兜底
 *   ⚠️ 2026-12 实测：`a.product-snapshot` 锚点已失效，
 *      querySelectorAll 返回 0 个，不要再依赖它。
 */

(function () {
  'use strict';

  // ============ 同页面多副本协调 ============
  //
  // 【要解决的问题】
  //   Tampermonkey 里同一个脚本可能装了好几份（历史版本没删干净、或从不同
  //   安装源各装了一次）。它们全部 enabled 时会在同一个页面里同时运行：
  //     · 各自持有一份 MAP（旧版可能是过期的）
  //     · 各自每 1.2 秒跑一次 tick，互相删除、重建对方的徽标
  //     · 用户刚双击改好的值，被另一份用旧 MAP 重新渲染成旧值
  //   表现就是「保存成功了，但一会儿又变回去」。
  //
  // 【作用域必须限定在「当前这一个标签页」】
  //   ⚠️ 这里踩过一个严重的坑，务必不要改回 localStorage：
  //      localStorage 是同源「跨标签页」共享的。用它当锁时，
  //      只要开过两个 1688 订单页（哪怕后来关掉一个，锁里仍留着未过期的
  //      记录），新标签页就会判定「我不是 leader」→ renderAll 直接 return
  //      → 一个徽标都不显示。
  //
  //   所以改用 document.documentElement 上的一个属性当登记簿：
  //     · DOM 天然是「每个标签页独立」的 → 跨标签页不会互相干扰
  //     · 页面刷新时 DOM 重建 → 旧记录自动消失，不需要超时清理
  //     · Tampermonkey 各副本共享同一个 document → 同页面内互相可见
  //
  // 【登记簿的用途：只用来发现旧版本，不用来限制谁来画】
  //   ⚠️ 曾经用它选 leader，只有 leader 才渲染徽标。这是错的方向：
  //      一旦协调出问题（脏数据、心跳超时误判），整页一个徽标都不画，
  //      比重复画一遍严重得多。
  //   而重复画是安全的：injectOne 会比对「版本号 + 当前应显示的值」，
  //   两者都一致就直接跳过，不会重复插入、也不会闪烁。
  var INSTANCE_ATTR = 'data-xiong-sku-instances';
  var MY_ID = '';        // 延迟生成（首次使用时 SCRIPT_VERSION 已就绪）
  var MY_TIMERS = [];
  var stopped = false;

  /** 生成自己的唯一标识：版本 + 随机串（同一标签页内唯一即可） */
  function myId() {
    if (!MY_ID) {
      MY_ID = SCRIPT_VERSION + '~' +
        Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    }
    return MY_ID;
  }

  // 【注意：故意不做「只让顶层窗口参与」的限制】
  //   曾经加过 isTopFrame 判断，但这带来更严重的问题：如果 1688 把订单
  //   列表放进 iframe，顶层判定后就直接退出，结果一个徽标都不显示。
  //   而多跑几个 iframe 的代价只是每 1.2 秒一次 querySelectorAll，
  //   查不到 order-item 时 injectOne 会直接返回 —— 成本极低，风险也低。

  /** 读登记簿：形如 "1.6.0~abc,1.5.0~def" */
  function readInstances() {
    try {
      var raw = document.documentElement.getAttribute(INSTANCE_ATTR) || '';
      return raw.split(',').map(function (s) { return s.trim(); }).filter(Boolean);
    } catch (e) {
      return [];
    }
  }

  function writeInstances(list) {
    try {
      document.documentElement.setAttribute(INSTANCE_ATTR, list.join(','));
    } catch (e) {}
  }

  /** 版本号比较（1.10.0 > 1.9.0，不能直接字符串比） */
  function compareVersion(a, b) {
    var pa = String(a || '0').split('.').map(Number);
    var pb = String(b || '0').split('.').map(Number);
    for (var i = 0; i < Math.max(pa.length, pb.length); i++) {
      var x = pa[i] || 0;
      var y = pb[i] || 0;
      if (x !== y) return x > y ? 1 : -1;
    }
    return 0;
  }

  /** 从形如 "1.6.0~abc" 的 id 里取出版本号 */
  function versionOf(id) {
    return String(id || '').split('~')[0];
  }

  /**
   * 登记自己，并检测同页面是否还有旧版本在跑。
   *
   * 【为什么不选 leader 来控制渲染】
   *   早期版本用 leader 来「保证只有一个副本画徽标」，但那是错的方向：
   *   一旦协调出问题（登记簿脏数据、心跳超时误判），整页就一个徽标都不画，
   *   比重复画一遍严重得多。而重复画本身是安全的 —— injectOne 会比对
   *   「版本号 + 当前应显示的值」，都一致就直接跳过，不会重复插入也不闪。
   *
   *   所以这里只保留真正需要协调的那件事：发现旧版本，并开启对它产物的压制。
   */
  function registerSelf() {
    if (stopped) return;
    var id = myId();
    var list = readInstances();
    if (list.indexOf(id) < 0) {
      list.push(id);
      writeInstances(list);
    }

    // 同页面里还有更老的版本在跑 → 开启压制 + 提示用户清理
    var oldVersions = list
      .filter(function (x) { return x !== id; })
      .map(versionOf)
      .filter(function (v) { return compareVersion(v, SCRIPT_VERSION) < 0; });

    if (oldVersions.length) {
      // 从此刻起，每轮 tick 都会先清掉旧版画的徽标，再用自己的映射重建
      suppressOldVersions = true;
      if (!warnedOldVersion) {
        warnedOldVersion = true;
        var uniq = Array.from(new Set(oldVersions));
        status('检测到旧版脚本 ' + uniq.join('/') + ' 同时在运行，请到 Tampermonkey 删除旧版', 'warn');
        console.warn(TAG, '存在旧版副本：', uniq,
          '→ 请打开 Tampermonkey 管理面板删除旧版本，否则映射可能被改回');
      }
    }
  }
  var warnedOldVersion = false;

  /** 从登记簿里移除自己（页面卸载时调用，让同页其它副本能接管） */
  function unregisterSelf() {
    try {
      var list = readInstances().filter(function (x) { return x !== myId(); });
      writeInstances(list);
    } catch (e) {}
  }

  /** 清掉不是本版本画的徽标（编辑中的除外） */
  function clearForeignBadges() {
    var cleared = 0;
    (function walk(root) {
      try {
        root.querySelectorAll?.('[' + BADGE_ATTR + ']').forEach(function (b) {
          if (b.querySelector('[data-xiong-editing="1"]')) return;
          if (b.getAttribute(BADGE_ATTR) === SCRIPT_VERSION) return;
          b.parentNode && b.parentNode.removeChild(b);
          cleared += 1;
        });
        root.querySelectorAll?.('*').forEach(function (e) {
          if (e.shadowRoot) walk(e.shadowRoot);
        });
      } catch (e) {}
    })(document);
    return cleared;
  }

  // ============ 压制旧版脚本 ============
  //
  // 【为什么】旧版没有协调机制，只会照自己节奏每 1.2 秒重建徽标，
  //   用的是它内置的过期 MAP。不压制的话新旧两份会不停互删互画，
  //   用户看到的值在两边随机跳。
  //
  // 【做法】每轮 tick 开头清掉外来徽标，再由本地 injectOne 用正确映射重建。
  //   代价是旧版重建后最多脏 1.2 秒；根本解法仍是去 Tampermonkey 删掉旧版。
  var suppressCount = 0;
  var suppressOldVersions = false;

  function suppressForeignBadgesOnce() {
    if (stopped) return 0;
    var removed = clearForeignBadges();
    if (removed) {
      suppressCount += removed;
      if (suppressCount <= 10 || suppressCount % 50 === 0) {
        log('已压制旧版徽标', suppressCount, '次（请在 Tampermonkey 里删掉旧版本）');
      }
    }
    return removed;
  }

  /** 注册一个会长跑的定时器，退出时统一清理 */
  function every(fn, ms) {
    var t = setInterval(function () {
      if (stopped) return;
      fn();
    }, ms);
    MY_TIMERS.push(t);
    return t;
  }

  function after(fn, ms) {
    var t = setTimeout(function () {
      if (stopped) return;
      fn();
    }, ms);
    MY_TIMERS.push(t);
    return t;
  }

  function stopMyself(reason) {
    if (stopped) return;
    stopped = true;
    MY_TIMERS.forEach(function (t) { clearInterval(t); clearTimeout(t); });
    MY_TIMERS = [];
    unregisterSelf();
    console.log('[1688-SKU] 本副本已退出：' + reason);
  }

  // ============ 映射表：1688 SKU → 店小秘 SKU ============
  // 数据结构 { "1688SKU": ["店小秘SKU1", ...] }
  // 少数 1688 SKU 对应多个店小秘 SKU（同款多渠道采购），所以值是数组
  const MAP = {
  "4888169632184": ["445758289259"],
  "4888169632189": ["592519144364"],
  "5046295616352": ["542413423239"],
  "5183314943390": ["586231248434"],
  "5200073119118": ["586231248434"],
  "5203907736005": ["452656674127"],
  "5203907736008": ["466918723238"],
  "5404419358389": ["522594767731"],
  "5412846734572": ["586192598464"],
  "5412846734587": ["446856308643"],
  "5533116983550": ["521047010010"],
  "5533116983552": ["413057047671"],
  "5554985097697": ["436672505285"],
  "5598955476238": ["573240864153"],
  "5620441868447": ["421101016746"],
  "5621597145399": ["536689633643"],
  "5628083681236": ["454473450665"],
  "5662128536432": ["467622545222"],
  "5662128536433": ["466887358588"],
  "5662128536434": ["575058636032"],
  "5663459375453": ["453650279914"],
  "5679765073504": ["405773943899"],
  "5679765073505": ["452018255146"],
  "5679765073506": ["479376796538"],
  "5679765073507": ["584215493256"],
  "5684014925340": ["468464433311"],
  "5690773637875": ["586231248434"],
  "5703916802035": ["447678172835"],
  "5703916802037": ["547235507145"],
  "5705988954366": ["547235507145"],
  "5742290818361": ["404243301395"],
  "5744599596597": ["404243301395"],
  "5744599596598": ["423868089423"],
  "5746132803409": ["579553129229"],
  "581363042226": ["581363042226"],
  "5838156052448": ["586192598464"],
  "5838156052464": ["536277354489"],
  "5841899139218": ["495254730674"],
  "5872650289199": ["419121011510"],
  "5887144412097": ["541209194390"],
  "5922651965332": ["438269049340"],
  "5922651965333": ["489577661716"],
  "5922651965335": ["464427113622"],
  "5925220573026": ["579104666543"],
  "5925777037883": ["549898839200"],
  "5925777037884": ["566795511653"],
  "5929561553251": ["418727591952"],
  "5931952012573": ["547235507145"],
  "5931952452312": ["581816913731"],
  "5935187609649": ["589120573199"],
  "5935187609650": ["574939292189"],
  "5935187609661": ["422573342899"],
  "5935187609662": ["421632187505"],
  "5935187609697": ["506267340265"],
  "5935187609698": ["538999812404"],
  "5939362756087": ["443966657350"],
  "5939362756088": ["593435026223"],
  "5939362756089": ["454291302443"],
  "5939362756090": ["431139334021"],
  "5942294321318": ["513604177229"],
  "5942294321321": ["418727591952"],
  "5951801657701": ["479609845074"],
  "5951801657702": ["558304397577"],
  "5951801657703": ["562125040478"],
  "5955648616264": ["419629654153"],
  "5956495104865": ["563412493390"],
  "5956495104866": ["475909039549"],
  "5956495104867": ["557123263141"],
  "5956495104868": ["414429532082"],
  "5958104157166": ["454195434362"],
  "5966266309555": ["511795573925"],
  "5968893606090": ["511897353006"],
  "5976456104367": ["578506349190"],
  "5976456104368": ["558674553735"],
  "5976456104371": ["524073399340"],
  "5978626768313": ["495254730674"],
  "5982363907250": ["531277770248"],
  "5982363907251": ["452623505579"],
  "5983866290843": ["555942221653"],
  "5983866290844": ["571625868298"],
  "5986326769234": ["475678193429"],
  "5986326769240": ["475812377575"],
  "5986326769241": ["416182765070"],
  "5991227984426": ["445465828479"],
  "5991227984427": ["515560352305"],
  "5993105081774": ["598353520697"],
  "5993105081775": ["472489472299"],
  "5993105081776": ["578955779237"],
  "5993105081779": ["585251951902"],
  "5993105081780": ["436111606915"],
  "5993105081781": ["526502261675"],
  "5996763771883": ["581798769640"],
  "6003072093910": ["479609845074"],
  "6003072093912": ["558304397577"],
  "6003072093913": ["562125040478"],
  "6011559413146": ["586936481681"],
  "6011559413147": ["435852047386"],
  "6011559413148": ["424857281840"],
  "6011559413149": ["525608864159"],
  "6029073997857": ["536277354489"],
  "6029073997860": ["475246005450"],
  "6045099955199": ["413068944662"],
  "6045099955200": ["457547460675"],
  "6057731680207": ["548091599013"],
  "6057731680208": ["548091599013"],
  "6062428237653": ["404622626564"],
  "6063070337539": ["467279004948"],
  "6063070337540": ["467279004948"],
  "6063112029736": ["549362904195"],
  "6063112029737": ["549362904195"],
  "6077434320176": ["425023384273"],
  "6082025151541": ["419121011510"],
  "6089969470221": ["549082487490"],
  "6106164731593": ["479609845074"],
  "6107547596022": ["467622545222"],
  "6107547596023": ["466887358588"],
  "6107547596024": ["575058636032"],
  "6111408528648": ["555050623720"],
  "6111602698143": ["539746838128"],
  "6113341674449": ["536769487102"],
  "6113341674450": ["458468025755"],
  "6113341674451": ["575170973388"],
  "6114002847603": ["553961986192"],
  "6114002847617": ["444137042658"],
  "6114517122468": ["429595126892"],
  "6116234084566": ["592316958708"],
  "6116234084567": ["408181464366"],
  "6116234084568": ["408181464366"],
  "6116234084570": ["588273213290"],
  "6122699165282": ["536769487102"],
  "6125762240250": ["555913951409"],
  "6125762240261": ["442140819247"],
  "6127516928315": ["536184627530"],
  "6129075376969": ["462645668704"],
  "6129771932876": ["521038601257"],
  "6132203948962": ["589802744594"],
  "6132930572862": ["469186483553"],
  "6139951812010": ["404622626564"],
  "6140241452828": ["504398951720"],
  "6140862353739": ["529889648530"],
  "6140862353740": ["452013367713"],
  "6141892760208": ["463506835326"],
  "6141892760210": ["463506835326"],
  "6143218253646": ["487524216196"],
  "6143632382122": ["494411555614"],
  "6143632382123": ["435284515431"],
  "6143632382124": ["587008598221"],
  "6144433028281": ["527226579925"],
  "6145461796677": ["574939292189"],
  "6145461796678": ["421632187505"],
  "6145461796681": ["538999812404"],
  "6145461796695": ["589120573199"],
  "6145461796696": ["422573342899"],
  "6145461796699": ["506267340265"],
  "6145566256002": ["473450693044"],
  "6145566256004": ["455495493569"],
  "6145566256008": ["461702262877"],
  "6145566256009": ["557345262143"],
  "6145566256010": ["426660588954"],
  "6147532096659": ["581392172505"],
  "6150002794644": ["502061575089"],
  "6150002794646": ["428803862219"],
  "6150002794648": ["418727591952"],
  "6150794973096": ["444452172630"],
  "6150917084496": ["454327195686"],
  "6151628540433": ["445264753608"],
  "6151628540436": ["463978943608"],
  "6151628540438": ["481380601636"],
  "6151628540441": ["588232826002"],
  "6151628540444": ["575322426694"],
  "6151628540445": ["575322426694"],
  "6152476153866": ["415688473558"],
  "6152476153868": ["568529236944"],
  "6152900932712": ["581392172505"],
  "6152900932713": ["582349432608"],
  "6152900932714": ["537945011288"],
  "6152900932715": ["427175617888"],
  "6153282577033": ["527226579925"],
  "6153441845383": ["412327863534"],
  "6153441845384": ["512828728788"],
  "6153513097632": ["575322426694"],
  "6154429444782": ["557394871557"],
  "6155240433494": ["413979406946"],
  "6155375814247": ["401237545647"],
  "6155451830912": ["509042156439"],
  "6156728254298": ["532977538865"],
  "6157076452627": ["543734639762"],
  "6159845521254": ["448452307558"],
  "6169572935591": ["462037293548"],
  "6176629011915": ["557845508431"],
  "6176629011917": ["489103632355"],
  "6176629011920": ["555500273496"],
  "6211291614711": ["454195434362"],
  "6253649550473": ["559433069413"],
  "6253649550477": ["499460133966"],
  "6269801666611": ["516530970555"],
  "6284686086462": ["518347561348"],
  "6284686086463": ["449318263299"],
  "6286742906859": ["579408040345"],
  "6286742906862": ["552876641499"],
  "6288142022923": ["467591644990"],
  "6288142022924": ["447678172835"],
  "6290426547317": ["561324859646"],
  "6290426547319": ["482721120512"],
  "6295002950550": ["495936550564"],
  "6295002950551": ["473038913903"],
  "6295002950552": ["464806682597"],
  "6295002950553": ["462889711468"],
  "6296316306800": ["525524775843"],
  "6296316306801": ["584228765766"],
  "6296316306802": ["518642099110"],
  "6297153083145": ["589802744594"],
  "6297164359624": ["589802744594"],
  "6297376578810": ["514750324453"],
  "6297376578812": ["419961743480"],
  "6297376578813": ["441675378868"],
  "6297376578823": ["419961743480"],
  "6299253654675": ["439884216274"],
  "6299430170181": ["587307819494"],
  "6299430170199": ["587307819494"],
  "6302592467920": ["593141576436"],
  "6302592467924": ["585290754713"],
  "6302741310336": ["435153443093"],
  "6302741310337": ["581323901162"],
  "6302741310338": ["438232908403"],
  "6303211987581": ["428704069093"],
  "6305283966584": ["562466417392"],
  "6306390842313": ["586192598464"],
  "6306390842334": ["446856308643"],
  "6306415102417": ["429513787901"],
  "6306415102418": ["429513787901"],
  "6306415102419": ["429513787901"],
  "6306415102420": ["429513787901"],
  "6308565087976": ["492915474331"],
  "6311591035177": ["409508714013"],
  "6311591035178": ["469239496614"],
  "6314031062377": ["586192598464"],
  "6314031062381": ["446856308643"],
  "6314195355454": ["457547460675"],
  "6314531758310": ["415688473558"],
  "6314811746728": ["514719001415"],
  "6315024886734": ["435284515431"],
  "6315024886735": ["494411555614"],
  "6315024886737": ["587008598221"],
  "6315461490524": ["427997116268"],
  "6315461490525": ["527390894757"],
  "6316509787419": ["413979406946"],
  "6316655707970": ["443173502685"],
  "6316655707971": ["502009870872"],
  "6316655707974": ["533265294278"],
  "6316799802051": ["443966657350"],
  "6316799802052": ["454291302443"],
  "6316799802053": ["431139334021"],
  "6316900003241": ["421316297256"],
  "6318420654153": ["539746838128"],
  "6318420654154": ["494411555614"],
  "6318420654155": ["587008598221"],
  "6318502030152": ["514336942029"],
  "6319125343754": ["484172283298"],
  "6319125343756": ["561202777720"],
  "6319125343759": ["484172283298"],
  "6319125343761": ["561202777720"],
  "6319351447661": ["414429532082"],
  "6319351447662": ["475909039549"],
  "6319351447664": ["563412493390"],
  "6323502859667": ["493108353675"],
  "6325325791828": ["557539900532"],
  "6326569206461": ["431139334021"],
  "6326716722133": ["536769487102"],
  "6326716722134": ["458468025755"],
  "6326716722136": ["575170973388"],
  };

  // ============ 配置 ============
  const BADGE_ATTR = 'data-xiong-sku-badge';
  const POLL_MS = 1200;           // DOM 轮询间隔（页面会重渲染，需要反复补）

  // 脚本自身版本（用于识别并替换旧版注入的徽标）
  // 【为什么不从 GM_info 读】@grant none 时拿不到 GM_info，所以手写常量，
  // 每次改逻辑务必和文件头的 @version 一起改。
  const SCRIPT_VERSION = '1.9.0';

  // 本地库存看板服务（改映射要存到它那里）
  const API_BASE = 'http://127.0.0.1:5566';
  const FETCH_RETRY_MS = 30000;   // 拉取失败后的冷却时间，避免疯狂重试

  const TAG = '[1688-SKU]';

  // ============ 运行状态 ============
  let pageData = null;   // { orderId: { entries: [...] } }
  let lastKey = '';      // 当前页标识 page|size|word|status
  let lastFetchAt = 0;
  let fetching = false;
  let hookInstalled = false;   // 请求截获是否已装好（决定报错策略）

  function log() {
    console.log.apply(console, [TAG].concat(Array.from(arguments)));
  }

  // ============ 穿透 shadow DOM 查找元素 ============
  function deepQueryAll(root, selector, out) {
    out = out || [];
    try {
      root.querySelectorAll(selector).forEach(function (el) { out.push(el); });
    } catch (e) { /* 选择器异常跳过 */ }
    var kids = root.querySelectorAll('*');
    for (var i = 0; i < kids.length; i++) {
      var sr = kids[i].shadowRoot;
      if (sr) deepQueryAll(sr, selector, out);
    }
    return out;
  }

  // ============ 当前页查询参数 ============
  function queryContext() {
    var p = new URLSearchParams(location.search);
    return {
      page: parseInt(p.get('page') || '1', 10) || 1,
      pageSize: parseInt(p.get('pageSize') || '10', 10) || 10,
      word: p.get('word') || '',
      tradeStatus: p.get('tradeStatus') || '',
    };
  }

  // ============ 从店小秘跳转过来时携带的待填 SKU ============
  //
  // 【用途】
  //   在店小秘订单页看到「未配对」，点小工具的「去1688改SKU」按钮跳到这里，
  //   URL 会带 xiongDxmSku=<那个订单的店小秘 SKU>。
  //   这样双击任意商品行的「店小秘」时，输入框已经预填好这个 SKU，
  //   用户确认无误直接回车即可，不用手打一长串数字。
  //
  //   只是预填，不自动保存 —— 到底该绑到哪个 1688 商品，必须人来判断。
  var PENDING_DXM_SKU = (function () {
    try {
      var v = new URLSearchParams(location.search).get('xiongDxmSku') || '';
      return /^\d{8,20}$/.test(v.trim()) ? v.trim() : '';
    } catch (e) {
      return '';
    }
  })();

  function pageKey(ctx) {
    return [ctx.page, ctx.pageSize, ctx.word, ctx.tradeStatus].join('|');
  }

  // ============ 解析订单列表响应（纯函数，两条取数路径共用）============
  // 输入是 mtop 的响应对象：{ ret: ['SUCCESS::调用成功'], data: '{...}' }
  // 无论来自 SDK 调用还是截获页面请求，结构都一样，所以共用这一份解析。
  function parseOrderList(res) {
    var ret = (res && res.ret ? res.ret.join(' ') : '');
    if (ret && ret.indexOf('SUCCESS') === -1) {
      throw new Error('接口返回异常: ' + ret.slice(0, 100));
    }

    var d = res && res.data;
    if (typeof d === 'string') {
      try { d = JSON.parse(d); } catch (e) { return {}; }
    }
    var inner = d && d.data ? d.data.result : null;
    if (typeof inner === 'string') {
      try { inner = JSON.parse(inner); } catch (e) { return {}; }
    }
    var list = (inner && inner.data ? inner.data.data : []) || [];

    var out = {};
    list.forEach(function (o) {
      var oid = String(o.id || '');
      if (!oid) return;
      out[oid] = {
        entries: (o.orderEntries || []).map(function (e) {
          var spec = ((e.specInfo || {}).specItems || [])
            .filter(function (s) { return s.specName && s.specValue; })
            .map(function (s) { return s.specName + ': ' + s.specValue; })
            .join(' ');
          var q = e.quantity || {};
          return {
            entryId: String(e.entryId || ''),
            skuId: String(e.skuId || ''),
            offerId: String(e.sourceId || ''),
            productName: e.productName || '',
            specText: spec,
            quantity: Number(q.realAmount || q.calAmount || 0),
            // 【必须有】用于把 DOM 商品块和 API 条目精确对上。
            //   1688 改版后 order_entry_id 锚点消失，只剩「按顺序猜」，
            //   一旦顺序变化就会错位 —— 用户双击 B 实际改了 A 的 skuId。
            //   图片指纹是实测最可靠的替代锚点（每个 SKU 的主图不同）。
            imageUrl: String(e.mainSummImageUrl || e.imageUrl || ''),
            // specId 在同订单内唯一，也留着备用
            specId: String(e.specId || ''),
          };
        }),
      };
    });
    return out;
  }

  // ============ 截获页面自身的订单请求 ============
  //
  // 【为什么必须这样做】
  //   1688 的筛选条件非常复杂（关键词、交易状态、时间范围、金额、买家…），
  //   而且筛选条件并不写在 URL 里 —— 是前端组件内部状态直接塞进接口参数的。
  //   自己拼参数永远拼不全，表现就是「筛选后徽标全消失」：
  //   页面已经换了新订单，脚本的 pageData 还是旧的，按订单号匹配必然落空。
  //
  //   改成截获页面自己发出的请求后，筛选条件由页面负责拼装，
  //   我们只是「顺手抄一份返回结果」，天然与页面显示一致。
  //
  // 【为什么用 clone()】
  //   Response body 是流，只能读一次。直接读会让页面自己拿不到数据、列表变空白。
  //   必须 clone() 出一份副本来读。
  var hookActive = false;

  // 【为什么判断要放宽】
  //   1688 的 mtop 接口 URL 长这样：
  //     https://h5api.m.1688.com/h5/mtop.1688.trading.dataline.service/1.0/?...
  //   但 serviceId（OrderListDataLineService.buyerOrderList）在 POST body 里，
  //   不在 URL 上。所以不能只靠 URL 里的 serviceId 判断。
  //   策略：先按 URL 粗筛出所有 mtop 请求，再用「响应里有没有订单结构」二次确认
  //   （见 absorbOrders 里对解析结果的检查）。
  function looksLikeOrderApi(url, body) {
    var s = String(url || '');
    // mtop 全家桶：命中就进入候选，最终由响应内容决定是否采信
    if (/h5api\.m\.1688\.com|\/h5\/mtop\./i.test(s)) return true;
    // 明确是订单列表接口
    if (/OrderListDataLineService|buyerOrderList|trading\.dataline/i.test(s)) return true;
    // 兜底：body 里带了订单列表的 serviceId
    if (body && /OrderListDataLineService|buyerOrderList/i.test(String(body))) return true;
    return false;
  }

  function absorbOrders(raw, from) {
    // raw 可能是：① 已解析对象（SDK 返回）② JSON 字符串 ③ JSONP 文本
    var resObj = raw;

    if (typeof raw === 'string') {
      var text = raw.trim();
      // JSONP 包装：mtopjsonp5({...}) 或 jsonp123({...})
      var m = text.match(/^[\w$.]+\s*\(([\s\S]*)\)\s*;?\s*$/);
      if (m) text = m[1];
      try {
        resObj = JSON.parse(text);
      } catch (e) {
        return 0;
      }
    }

    var parsed;
    try {
      parsed = parseOrderList(resObj);
    } catch (e) {
      return 0;
    }
    var keys = Object.keys(parsed);
    if (!keys.length) return 0;
    // 合并而不是替换：翻页会累积多页数据，按订单号查表不会互相干扰
    if (!pageData) pageData = {};
    keys.forEach(function (k) { pageData[k] = parsed[k]; });
    hookActive = true;
    log('截获页面请求（' + from + '），新增/更新', keys.length, '单');

    // 把同一份数据交给别的副本没有意义了：
    //   真正抓数据的 MAIN world hook 通过 CustomEvent 广播，
    //   所有隔离世界的副本都能收到（document 事件跨世界）。
    //   这里只需保证自己收下并重绘。
    try { renderAll(); } catch (e) {}
    return keys.length;
  }


  function installResponseHook() {
    // ① fetch
    if (typeof window.fetch === 'function' && !window.fetch.__xiongHooked) {
      var origFetch = window.fetch;
      window.fetch = function () {
        var args = arguments;
        var url = '';
        var body = '';
        try {
          var a0 = args[0];
          url = typeof a0 === 'string' ? a0 : (a0 && a0.url) || '';
          var a1 = args[1];
          if (a1 && a1.body) body = typeof a1.body === 'string' ? a1.body : '';
        } catch (e) {}
        var p = origFetch.apply(this, args);
        if (looksLikeOrderApi(url, body)) {
          p.then(function (resp) {
            try {
              // 【必须读 text 而不是 json】
              //   1688 的 mtop 请求 dataType=jsonp，响应是
              //   mtopjsonp5({...}) 这种包装，.json() 会直接抛错。
              //   所以统一读文本，再在 absorbOrders 里剥掉 JSONP 外壳。
              //   clone() 是必须的：Response body 只能读一次，
              //   直接读会让页面自己拿不到数据、列表变空白。
              resp.clone().text().then(function (txt) {
                absorbOrders(txt, 'fetch');
              }).catch(function () {});
            } catch (e) {}
          }).catch(function () {});
        }
        return p;
      };
      window.fetch.__xiongHooked = true;
    }

    // ② XMLHttpRequest
    try {
      var OX = window.XMLHttpRequest;
      if (OX && !OX.prototype.__xiongHooked) {
        var openOrig = OX.prototype.open;
        var sendOrig = OX.prototype.send;
        OX.prototype.open = function (m, u) {
          try { this.__xiongUrl = u; } catch (e) {}
          return openOrig.apply(this, arguments);
        };
        OX.prototype.send = function (data) {
          var self = this;
          var bodyStr = typeof data === 'string' ? data : '';
          try {
            if (looksLikeOrderApi(self.__xiongUrl, bodyStr)) {
              self.addEventListener('load', function () {
                try {
                  // 同样按文本读：JSONP 场景下 responseType 是 '' 或 'text'
                  var t = self.responseType;
                  if (t === '' || t === 'text') {
                    absorbOrders(self.responseText, 'xhr');
                  } else if (t === 'json' && self.response) {
                    absorbOrders(self.response, 'xhr');
                  }
                } catch (e) {}
              });
            }
          } catch (e) {}
          return sendOrig.apply(this, arguments);
        };
        OX.prototype.__xiongHooked = true;
      }
    } catch (e) {}

    hookInstalled = true;

    // MV3 下上面的直接 hook 多半无效（脚本跑在隔离世界），必须再注入 MAIN world
    injectMainWorldHook();
  }

  // ============ MAIN world 注入 ============
  //
  // 【为什么必须这么做】
  //   Chromium MV3 下 Tampermonkey 默认把脚本放在「隔离世界」里执行：
  //     · DOM 是共享的 → 徽标能正常注入
  //     · 但 window.fetch / window.XMLHttpRequest 是隔离世界自己的副本，
  //       改它们对页面无效，一个请求都截不到
  //   实测浏览器里 fetchHooked=false、xhrHooked=false 就是这个原因。
  //
  //   所以改成：往页面插一个真正的 <script> 元素，它运行在页面的 MAIN world，
  //   hook 才真正生效。抓到数据后用 CustomEvent 回传（DOM 事件可跨世界）。
  var HOOK_SRC = [
    '(function(){',
    '  if (window.__xiongMainHook) return;',
    '  window.__xiongMainHook = true;',
    // 跨世界就绪标记：window 变量隔离世界看不到，只能挂 DOM 属性
    '  try { document.documentElement.setAttribute("data-xiong-main-hook", "1"); } catch(e){}',
    '  function send(txt){',
    '    try { document.dispatchEvent(new CustomEvent("__xiong_orders", { detail: String(txt) })); } catch(e){}',
    '  }',
    '  function isOrderReq(u,b){',
    '    return /OrderListDataLineService|buyerOrderList/i.test(String(u) + String(b||""));',
    '  }',
    '  var of = window.fetch;',
    '  if (of) {',
    '    window.fetch = function(){',
    '      var a = arguments;',
    '      var u = typeof a[0]==="string" ? a[0] : (a[0] && a[0].url) || "";',
    '      var b = (a[1] && a[1].body) || "";',
    '      var p = of.apply(this, a);',
    '      if (isOrderReq(u,b)) {',
    '        p.then(function(r){ try { r.clone().text().then(send).catch(function(){}); } catch(e){} }).catch(function(){});',
    '      }',
    '      return p;',
    '    };',
    '  }',
    '  var OX = window.XMLHttpRequest;',
    '  if (OX && !OX.prototype.__xiongMainHooked) {',
    '    var oo = OX.prototype.open, os = OX.prototype.send;',
    '    OX.prototype.open = function(m,u){ try { this.__xu = u; } catch(e){} return oo.apply(this, arguments); };',
    '    OX.prototype.send = function(b){',
    '      var self = this;',
    '      try {',
    '        if (isOrderReq(self.__xu, b)) {',
    '          self.addEventListener("load", function(){',
    '            try {',
    '              if (self.responseType === "" || self.responseType === "text") send(self.responseText);',
    '              else if (self.responseType === "json" && self.response) send(JSON.stringify(self.response));',
    '            } catch(e){}',
    '          });',
    '        }',
    '      } catch(e){}',
    '      return os.apply(this, arguments);',
    '    };',
    '    OX.prototype.__xiongMainHooked = true;',
    '  }',
    // ============ mtop 调用桥接 ============
    // 【为什么需要】
    //   带 @grant 后脚本跑在隔离世界，window.lib.mtop 看不见，
    //   unsafeWindow 虽然能拿到，但在某些 Tampermonkey 版本/配置下不可靠。
    //   所以把「调 mtop」这件事也交给主世界：隔离世界只发一个事件，
    //   主世界用它自己的 window.lib.mtop 去请求，再把结果送回。
    //   这样彻底不依赖 unsafeWindow。
    '  function mtopCall(id, opt){',
    '    var done = false, tries = 0;',
    '    function reply(payload){',
    '      if (done) return; done = true;',
    '      try { document.dispatchEvent(new CustomEvent("__xiong_mtop_res", {',
    '        detail: { id: id, ok: true, payload: payload } })); } catch(e){}',
    '    }',
    '    function fail(msg){',
    '      if (done) return; done = true;',
    '      try { document.dispatchEvent(new CustomEvent("__xiong_mtop_res", {',
    '        detail: { id: id, ok: false, error: String(msg) } })); } catch(e){}',
    '    }',
    '    // SDK 可能比我们晚就绪：等一会儿再调，别立刻判死',
    '    function attempt(){',
    '      if (done) return;',
    '      var sdk = window.lib && window.lib.mtop && window.lib.mtop.request;',
    '      if (typeof sdk !== "function") {',
    '        if (tries++ > 30) { fail("主世界无 mtop SDK"); return; }   // 最多等 9 秒',
    '        setTimeout(attempt, 300);',
    '        return;',
    '      }',
    '      try {',
    '        var p = sdk.call(window.lib.mtop, opt);',
    '        if (p && typeof p.then === "function") { p.then(reply, fail); }',
    '        else reply(p);',
    '      } catch(e) { fail(e && e.message ? e.message : e); }',
    '    }',
    '    attempt();',
    '  }',
    '  document.addEventListener("__xiong_mtop", function(e){',
    '    var d = e && e.detail;',
    '    if (!d || !d.id) return;',
    '    mtopCall(d.id, d.opt);',
    '  });',
    '})();'
  ].join('\n');

  function injectMainWorldHook() {
    // 隔离世界这边接收桥接数据
    if (!window.__xiongBridgeReady) {
      document.addEventListener('__xiong_orders', function (e) {
        try {
          var detail = e && e.detail;
          if (detail) absorbOrders(String(detail), 'main-world');
        } catch (err) {}
      });
      window.__xiongBridgeReady = true;
    }

    // 幂等：已经插过就不重复插
    if (document.querySelector('script[data-xiong-hook]')) return;

    var s = document.createElement('script');
    s.setAttribute('data-xiong-hook', '1');
    s.textContent = HOOK_SRC;

    var parent = document.head || document.documentElement;
    if (parent) {
      parent.appendChild(s);
      return;
    }
    // document-start 极早期，连 documentElement 都还没有：短暂重试
    var tries = 0;
    var timer = setInterval(function () {
      tries++;
      var p = document.head || document.documentElement;
      if (p) {
        clearInterval(timer);
        p.appendChild(s);
      } else if (tries > 200) {
        clearInterval(timer);
      }
    }, 5);
  }

  // ============ 借页面 SDK 拉订单 ============
  //
  // 【v1.7.0 的关键改动】
  //   脚本带 @grant 后运行在隔离世界，window.lib.mtop 拿不到。
  //   两条路：
  //     ① 主世界桥接（首选）：发 DOM 事件 → 主世界用它自己的 SDK 请求 → 回传
  //     ② unsafeWindow（兜底）：直接穿透取页面 window 上的 SDK
  //   桥接更可靠（不依赖 Tampermonkey 是否暴露 unsafeWindow），所以优先。

  /** 隔离世界 → 主世界的 mtop 调用桥，返回 Promise<响应对象> */
  function callMtopViaBridge(opt) {
    return new Promise(function (resolve, reject) {
      var id = 'mtop-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
      var done = false;

      function onRes(e) {
        var d = e && e.detail;
        if (!d || d.id !== id || done) return;
        done = true;
        document.removeEventListener('__xiong_mtop_res', onRes);
        if (d.ok) resolve(d.payload);
        else reject(new Error(d.error || 'mtop 调用失败'));
      }

      document.addEventListener('__xiong_mtop_res', onRes);
      try {
        document.dispatchEvent(new CustomEvent('__xiong_mtop', {
          detail: { id: id, opt: opt },
        }));
      } catch (e) {
        done = true;
        document.removeEventListener('__xiong_mtop_res', onRes);
        reject(e);
        return;
      }

      // 超时保护：主世界没有 SDK 时不能一直挂着
      setTimeout(function () {
        if (done) return;
        done = true;
        document.removeEventListener('__xiong_mtop_res', onRes);
        reject(new Error('主世界 mtop 无响应'));
      }, 10000);
    });
  }

  /** 直接穿透取页面 SDK（桥接不可用时的兜底） */
  function getMtopDirect() {
    try {
      var uw = (typeof unsafeWindow !== 'undefined') ? unsafeWindow : null;
      var fn = uw && uw.lib && uw.lib.mtop && uw.lib.mtop.request;
      if (typeof fn === 'function') return fn;
    } catch (e) { /* 忽略 */ }
    try {
      var fn2 = window.lib && window.lib.mtop && window.lib.mtop.request;
      if (typeof fn2 === 'function') return fn2;
    } catch (e) { /* 忽略 */ }
    return null;
  }

  // 【关于 waitSdk】
  //   早期版本会先轮询等 SDK 就绪再发请求。现在不需要了：
  //   桥接侧的 mtopCall 自己会等 SDK（最多 9 秒），
  //   而 callMtopViaBridge 有 10 秒超时兜底。少一层轮询，逻辑更简单。

  /** 统一入口：调一次 mtop 拿响应（桥接优先，direct 兜底） */
  async function requestMtop(opt) {
    try {
      return await callMtopViaBridge(opt);
    } catch (e) {
      var direct = getMtopDirect();
      if (!direct) throw e;
      return direct(opt);
    }
  }

  async function fetchPageData(ctx) {
    return parseOrderList(await requestMtop({
      api: 'mtop.1688.trading.dataline.service',
      v: '1.0',
      type: 'POST',
      valueType: 'string',
      data: {
        serviceId: 'OrderListDataLineService.buyerOrderList',
        param: JSON.stringify({
          tradeStatus: ctx.tradeStatus,
          page: ctx.page,
          pageSize: ctx.pageSize,
        }),
      },
    }));
  }

  // ============ 从订单卡片取订单号 ============
  // .order-id 文本是「订单号\n 5127462795241013603」
  // 重渲染瞬间可能只剩「订单」二字，所以优先读 copy-to-clipboard 的 text 属性
  function readOrderId(shadow) {
    var el = shadow.querySelector('.order-id');
    if (!el) return '';
    var copy = el.querySelector('copy-to-clipboard');
    if (copy) {
      var attr = copy.getAttribute('text');
      if (attr && /^\d{10,}$/.test(attr)) return attr;
    }
    var m = (el.textContent || '').match(/\d{15,25}/);
    return m ? m[0] : '';
  }

  // ============ 从卡片解析 entryId 锚点 ============
  //
  // ⚠️ 2026-12 实测：这条已经**失效**了。
  //   1688 改版后订单卡片里不再有 a.product-snapshot 元素，
  //   querySelectorAll 返回 0 个，entryId 一个都拿不到。
  //   保留它只是为将来 1688 恢复时能自动重新生效。
  function parseEntryIds(shadow) {
    var ids = [];
    shadow.querySelectorAll('a.product-snapshot').forEach(function (a) {
      var m = (a.href || '').match(/order_entry_id=(\d+)/);
      if (m) ids.push(m[1]);
    });
    return ids;
  }

  // ============ 把 DOM 商品块和 API 条目精确对上 ============
  //
  // 【为什么非要这么做】
  //   订单里一个商品块对应 API 的一个 orderEntry，每条的 skuId 不同。
  //   如果对错了，用户双击 B 那行改店小秘 SKU，实际提交的是 A 的 skuId
  //   —— 表现就是「改了一个，另一个也跟着变」。
  //
  // 【原来的做法为什么不行】
  //   原来只靠 a.product-snapshot 里的 order_entry_id 匹配。
  //   1688 改版后这个元素不存在了（实测 0 个），于是永远退回「按顺序猜」。
  //   顺序一致时看不出问题，一旦 1688 调整渲染顺序就静默错位。
  //
  // 【现在怎么做】
  //   多锚点，按可靠性从高到低：
  //     ① entryId         —— 最准，但目前拿不到
  //     ② 主图 URL        —— 实测 100% 可区分（每个 SKU 图不同）
  //     ③ 规格文本        —— 实测 100% 可区分
  //     ④ 顺序            —— 兜底
  //   任一锚点匹配成功就用它，全部失败才退回顺序。
  //
  // 【图片 URL 怎么比】
  //   API 给的是完整 URL：.../O1CN01xxx_!!6000000003803-0-cib.jpg
  //   DOM img src 带了后缀：..._160x160.jpg_.webp
  //   所以只比对「图片 ID 段」（形如 6000000003803-0-cib）最稳。

  /** 从图片 URL 里抽出可用于比对的指纹 */
  function imageKey(url) {
    var s = String(url || '');
    // 去掉协议、域名、尺寸后缀、格式后缀
    var m = s.match(/(\d{10,}-\d+-\w+)/);   // 如 6000000003803-0-cib
    if (m) return m[1];
    // 退化：取最后一段路径
    return s.replace(/^https?:/, '').replace(/_\d+x\d+\.jpg(_\.webp)?$/i, '').slice(-45);
  }

  /** 从商品块里取出规格文本（要剔除我们自己注入的徽标，否则会污染比对） */
  function blockSpecText(blockShadow) {
    if (!blockShadow) return '';
    var el = blockShadow.querySelector('.product-sku-info');
    if (!el) return '';
    var clone = el.cloneNode(true);
    // 移除脚本注入的徽标容器，它里面有 1688/店小秘 数字，会干扰规格比对
    clone.querySelectorAll('[' + BADGE_ATTR + ']').forEach(function (x) { x.remove(); });
    return (clone.textContent || '').replace(/\s+/g, '');
  }

  /**
   * 为每个 DOM 商品块找到对应的 API 条目。
   * @returns {Array<object|null>} 与 blocks 等长的数组
   */
  function matchEntries(blocks, entries, entryIds) {
    var result = new Array(blocks.length).fill(null);
    var used = new Array(entries.length).fill(false);

    // ① entryId（目前通常拿不到，但留着）
    if (entryIds && entryIds.length) {
      blocks.forEach(function (blk, i) {
        var eid = entryIds[i];
        if (!eid) return;
        for (var j = 0; j < entries.length; j++) {
          if (!used[j] && String(entries[j].entryId) === String(eid)) {
            result[i] = entries[j];
            used[j] = true;
            return;
          }
        }
      });
    }

    // ② 主图指纹
    blocks.forEach(function (blk, i) {
      if (result[i]) return;
      var bsr = blk.shadowRoot;
      if (!bsr) return;
      var domKeys = [];
      bsr.querySelectorAll('img').forEach(function (img) {
        var k = imageKey(img.getAttribute('src'));
        if (k) domKeys.push(k);
      });
      if (!domKeys.length) return;

      for (var j = 0; j < entries.length; j++) {
        if (used[j]) continue;
        var apiKey = imageKey(entries[j].imageUrl);
        if (!apiKey) continue;
        if (domKeys.indexOf(apiKey) >= 0) {
          result[i] = entries[j];
          used[j] = true;
          return;
        }
      }
    });

    // ③ 规格文本
    blocks.forEach(function (blk, i) {
      if (result[i]) return;
      var spec = blockSpecText(blk.shadowRoot);
      if (!spec || spec.length < 4) return;

      for (var j = 0; j < entries.length; j++) {
        if (used[j]) continue;
        var apiSpec = String(entries[j].specText || '').replace(/\s+/g, '');
        if (!apiSpec) continue;
        // API 的规格是「颜色:简装卡通暖手宝随机（1片价）」
        // DOM 的是「颜色: 简装卡通暖手宝随机（1片价）」
        // 去掉空格后应完全包含
        if (spec.indexOf(apiSpec) >= 0) {
          result[i] = entries[j];
          used[j] = true;
          return;
        }
      }
    });

    // ④ 兜底：顺序（只分配给还没用过的条目）
    blocks.forEach(function (blk, i) {
      if (result[i]) return;
      for (var j = 0; j < entries.length; j++) {
        if (!used[j]) {
          result[i] = entries[j];
          used[j] = true;
          return;
        }
      }
    });

    return result;
  }

  // ============ 访问本地服务的统一通道 ============
  //
  // 【为什么不能直接用 fetch】
  //   Chrome 有 Local Network Access（本地网络访问）限制：
  //   公网 https 页面（air.1688.com）访问 127.0.0.1 被判定为
  //   「公网 → loopback」的越权访问，必须由用户显式授权。
  //   未授权时浏览器直接拒绝，控制台报：
  //     Access to fetch at 'http://127.0.0.1:5566/...' from origin
  //     'https://air.1688.com' has been blocked by CORS policy:
  //     Permission was denied for this request to access the `loopback`
  //     address space.
  //
  //   ⚠️ 这个报错虽然写着 CORS，但**加多少 CORS 响应头都没用** ——
  //      实测后端已返回 Access-Control-Allow-Origin、
  //      Access-Control-Allow-Private-Network: true，依然被拦。
  //      因为它拦在「权限」这一层，比 CORS 更靠前。
  //
  // 【正确做法：GM_xmlhttpRequest】
  //   它由 Tampermonkey 在扩展的后台上下文发起，不受页面的
  //   LNA / CORS / CSP 约束，只要 @connect 里声明了 127.0.0.1 即可。
  //
  // 【为什么不干脆一直用 GM_xmlhttpRequest】
  //   某些环境（如直接在页面里 eval 脚本做调试）没有 GM_* API，
  //   这时要能退回 fetch，否则整块功能都失效。所以做双通道 + 自动降级。
  function hasGMRequest() {
    return typeof GM_xmlhttpRequest === 'function';
  }

  /**
   * 请求本地库存服务。返回 Promise<{ok, status, json}>。
   * @param {string} path   如 '/api/mapping'
   * @param {object} opt    { method, body }
   */
  function localRequest(path, opt) {
    opt = opt || {};
    var method = (opt.method || 'GET').toUpperCase();
    var url = API_BASE + path;

    // ① 首选：GM_xmlhttpRequest（绕开 LNA/CORS）
    if (hasGMRequest()) {
      return new Promise(function (resolve) {
        try {
          GM_xmlhttpRequest({
            method: method,
            url: url,
            headers: opt.body ? { 'Content-Type': 'application/json' } : undefined,
            data: opt.body ? JSON.stringify(opt.body) : undefined,
            timeout: 8000,
            onload: function (res) {
              var json = null;
              try { json = JSON.parse(res.responseText); } catch (e) {}
              resolve({ ok: res.status >= 200 && res.status < 300, status: res.status, json: json });
            },
            onerror: function (err) {
              resolve({ ok: false, status: 0, json: null, error: 'GM 请求失败' });
            },
            ontimeout: function () {
              resolve({ ok: false, status: 0, json: null, error: '请求超时' });
            },
          });
        } catch (e) {
          resolve({ ok: false, status: 0, json: null, error: String(e) });
        }
      });
    }

    // ② 兜底：fetch（仅在 GM API 不可用时）
    return fetch(url, {
      method: method,
      headers: opt.body ? { 'Content-Type': 'application/json' } : undefined,
      body: opt.body ? JSON.stringify(opt.body) : undefined,
    })
      .then(function (r) {
        return r.json().then(function (j) {
          return { ok: r.ok, status: r.status, json: j };
        });
      })
      .catch(function (e) {
        return { ok: false, status: 0, json: null, error: String(e) };
      });
  }

  // ============ 加载实时映射（覆盖内置静态表）============
  //
  // 【为什么必须拉实时数据】
  //   文件里内置的 MAP 只是打包时的快照（271 条）。
  //   用户在店小秘后台或库存看板改完映射后，这个快照不会变，
  //   结果就是「改了店小秘 SKU，1688 页面还显示旧值」。
  //   所以启动时从本地库存看板拉一次最新映射，覆盖内置表。
  //
  // 【拉不到怎么办】
  //   本地服务没开 / 跨域被拦 → 保留内置表照常工作，
  //   只是显示的是快照数据。不阻塞页面，也不报错打扰用户。
  function loadLiveMapping() {
    return localRequest('/api/mapping', { method: 'GET' })
      .then(function (res) {
        var j = res.json;
        var items = (j && j.items) || [];
        if (!items.length) return 0;

        // 用实时数据整体替换，保证「删掉的映射」也能同步消失
        Object.keys(MAP).forEach(function (k) { delete MAP[k]; });
        items.forEach(function (it) {
          var ali = String(it.aliSku || '').trim();
          var dxm = String(it.dxmSku || '').trim();
          if (!ali || !dxm) return;
          if (!MAP[ali]) MAP[ali] = [];
          if (MAP[ali].indexOf(dxm) < 0) MAP[ali].push(dxm);
        });

        var n = Object.keys(MAP).length;
        log('已加载实时映射', n, '条（覆盖内置快照）');
        return n;
      })
      .catch(function (e) {
        log('拉取实时映射失败，沿用内置快照', String(e).slice(0, 60));
        return 0;
      });
  }

  // ============ 保存映射到本地库存看板 ============
  //
  // 【为什么要发到本地服务】
  //   脚本内置的 MAP 只是一份快照（271 条）。改完必须落到库存看板的映射表，
  //   否则刷新页面、或者库存看板重新采集时，改动就丢了。
  //
  // 【接口】POST /api/mapping/batch
  //   { dxmSku, aliSkus:[...], removeAliSkus:[...] }
  //   一次提交多个 1688 SKU 指向同一个店小秘 SKU，后端只重算一次看板。
  //
  // 【跨域】走后端的 /api/mapping/batch。注意：不能用 fetch ——
  //   Chrome 的 Local Network Access 会直接拦掉 https 页面到 127.0.0.1 的请求
  //   （报 "blocked by CORS policy: Permission was denied for this request
  //   to access the `loopback` address space"）。
  //   这个错加 CORS 响应头治不了，必须走 GM_xmlhttpRequest。详见 localRequest。
  function saveMapping(aliSku, dxmSkuList) {
    var skus = Array.isArray(dxmSkuList) ? dxmSkuList : [dxmSkuList];
    var dxm = (skus[0] || '').trim();
    if (!aliSku || !dxm) return Promise.resolve(false);

    return localRequest('/api/mapping/batch', {
      method: 'POST',
      body: {
        dxmSku: dxm,
        aliSkus: [aliSku],
        removeAliSkus: [],
      },
    })
      .then(function (res) {
        var ok = !!(res && res.ok && res.json && res.json.ok);
        if (!ok) {
          console.warn(TAG, '保存映射失败', res && (res.error || ('HTTP ' + res.status)));
        }
        return ok;
      })
      .catch(function (e) {
        console.warn(TAG, '保存映射失败（本地服务未启动？）', e);
        return false;
      });
  }

  // ============ 复制到剪贴板 ============
  //
  // 【为什么不能只用 navigator.clipboard.writeText】
  //   这是个 async API，且要求「文档处于聚焦状态」。
  //   1688 订单页是 Web Components + 多层 Shadow DOM，点击目标在 shadowRoot 深处，
  //   浏览器常判定文档未聚焦 → 抛 NotAllowedError。
  //   旧实现是 writeText(t).catch(function(){})，异常被静默吞掉，
  //   而 UI 无条件把文字改成「已复制」——表现就是「显示已复制，但粘贴是空的」。
  //
  // 【正确做法】
  //   ① 先走同步的 execCommand('copy')：它在用户点击的同一调用栈里执行，
  //      不要求文档聚焦，对 Shadow DOM 场景最可靠；
  //   ② 失败再退回 navigator.clipboard.writeText；
  //   ③ 返回真实的成功/失败，让 UI 如实反馈（不能骗用户）。
  function copyText(t) {
    var text = String(t == null ? '' : t).trim();
    if (!text) return Promise.resolve(false);

    // ① execCommand：同步、可靠
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      // fixed + 透明，避免触发页面滚动跳动
      ta.style.cssText =
        'position:fixed;top:0;left:-9999px;width:1px;height:1px;' +
        'opacity:0;padding:0;border:0;';
      document.body.appendChild(ta);
      // 显式保存并恢复原有选区，避免打断用户正在编辑的内容
      var sel = document.getSelection();
      var prevRange =
        sel && sel.rangeCount > 0 ? sel.getRangeAt(0) : null;
      ta.select();
      ta.setSelectionRange(0, ta.value.length);
      var ok = false;
      try {
        ok = document.execCommand('copy');
      } catch (e2) {
        ok = false;
      }
      ta.remove();
      if (prevRange && sel) {
        try {
          sel.removeAllRanges();
          sel.addRange(prevRange);
        } catch (e3) {}
      }
      if (ok) return Promise.resolve(true);
    } catch (e) {}

    // ② 退回异步 Clipboard API
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard
        .writeText(text)
        .then(function () { return true; })
        .catch(function () { return false; });
    }
    return Promise.resolve(false);
  }

  // ============ 往一个商品项注入 SKU 标签 ============
  //
  // 【版式要求（来自实际使用中的问题）】
  //   1. 不能和规格信息贴太近 → 整体 margin-top 留足间距
  //   2. 两个 SKU 各占一行 → flex-direction: column
  //   3. 两个框必须等宽等高 → 统一 height + width:100% + box-sizing
  //   4. 字段名「1688」「店小秘」字数不同但要等宽 → 固定 label 宽度并居中
  //   5. 两行之间要有间距 → gap
  //   6. 左边缘对齐 → align-items: flex-start + label 固定宽度
  function injectOne(productEl, entry) {
    var sr = productEl.shadowRoot;
    if (!sr) return 0;

    var skuInfo = sr.querySelector('.product-sku-info');
    if (!skuInfo) return 0;

    // ============ 幂等 + 版本升级 + 内容同步 ============
    //
    // 【为什么不能只看「有没有徽标」】
    //   Tampermonkey 里可能同时装着多个同名脚本（旧版没删干净），
    //   它们全部 enabled，谁先跑到谁注入。
    //   如果只判断「已有徽标就跳过」，旧版注入的徽标会让新版永远不生效
    //   —— 表现就是「改了代码但双击还是不能编辑」。
    //
    // 【为什么还要比对内容】
    //   用户在店小秘/库存看板改了映射后，MAP 变了，但页面上旧徽标还在。
    //   只比版本号的话会一直跳过，显示的还是旧 SKU。
    //   所以再比一次「当前该显示的值」，不一致就重绘。
    var existing = skuInfo.querySelector('[' + BADGE_ATTR + ']');
    if (existing) {
      // 【编辑中绝对不许动】
      //   轮询每 1.2 秒跑一次 tick → renderAll → injectOne。
      //   如果用户正双击打开输入框在打字，这里把徽标删掉重建，
      //   输入框会连同已输入的内容一起消失（removeChild 还会触发 blur → 存盘）。
      //   所以只要徽标里有编辑中的行，就整块跳过。
      if (existing.querySelector('[data-xiong-editing="1"]')) return 0;
      var wantDxm = (entry.skuId && MAP[entry.skuId] && MAP[entry.skuId].length)
        ? MAP[entry.skuId].join(' / ')
        : '未映射';
      var sameVer = existing.getAttribute(BADGE_ATTR) === SCRIPT_VERSION;
      var sameVal = existing.getAttribute('data-xiong-dxm') === wantDxm;
      if (sameVer && sameVal) return 0;
      existing.parentNode && existing.parentNode.removeChild(existing);
    }

    var wrap = document.createElement('div');
    wrap.setAttribute(BADGE_ATTR, SCRIPT_VERSION);
    // 记录当前渲染的店小秘 SKU，下一轮用来自检是否过期（见上）
    wrap.setAttribute(
      'data-xiong-dxm',
      (entry.skuId && MAP[entry.skuId] && MAP[entry.skuId].length)
        ? MAP[entry.skuId].join(' / ')
        : '未映射'
    );
    wrap.style.cssText = [
      'display:flex',
      'flex-direction:column',
      'align-items:flex-start',
      'gap:6px',              // ⑥ 两行之间的间距
      'margin-top:14px',      // ① 与上方规格信息拉开距离
      'width:100%',
      'box-sizing:border-box',
      // 【必须显式恢复鼠标事件】
      //   1688 的新手引导（driver.js）会给 body 加 driver-active 类，
      //   页面样式里有这条规则：
      //     .driver-active *, .driver-active .driver-overlay { pointer-events: none }
      //   pointer-events 是「可继承」属性，我们徽标挂在 shadow DOM 里，
      //   虽然选择器匹配不到自身，但会从宿主（order-item）继承到 none，
      //   结果徽标上的 click / dblclick / contextmenu 全部收不到。
      //   显式写 auto 就能盖掉继承值（CSS 规范允许父级 none、子级 auto）。
      'pointer-events:auto',
    ].join(';');

    /** 生成一行「标签 + 值」，宽度高度全部统一
     *
     * editable: 传 { aliSku, onSaved } 时支持「双击编辑店小秘 SKU 并保存」
     *   单击 → 复制（保持原有手感）
     *   双击 → 变成输入框，回车保存、Esc 取消、失焦保存
     */
    function makeRow(label, value, color, copyTarget, tip, editable) {
      var row = document.createElement('div');
      row.style.cssText = [
        'display:flex',
        'align-items:stretch',
        'height:22px',                 // ③ 统一高度
        'width:100%',                  // ③ 统一宽度（跟随容器）
        'max-width:240px',
        'box-sizing:border-box',
        'border:1px solid ' + color.border,
        'border-radius:3px',
        'background:' + color.bg,
        'overflow:hidden',
        'cursor:pointer',
        'font-size:11px',
        'line-height:20px',
      ].join(';');
      row.title = tip;

      // ④ 固定标签宽度：「1688」和「店小秘」都占同样的格子，视觉才对齐
      var lb = document.createElement('span');
      lb.textContent = label;
      lb.style.cssText = [
        'flex:0 0 46px',
        'width:46px',
        'display:flex',
        'align-items:center',
        'justify-content:center',
        'border-right:1px solid ' + color.border,
        'color:' + color.fg,
        'opacity:.85',
        'white-space:nowrap',
        'box-sizing:border-box',
      ].join(';');

      var vb = document.createElement('span');
      vb.textContent = value || '—';
      vb.style.cssText = [
        'flex:1 1 auto',
        'min-width:0',
        'display:flex',
        'align-items:center',
        'padding:0 6px',
        'color:' + color.fg,
        'font-weight:600',
        'font-family:ui-monospace,SFMono-Regular,Menlo,monospace',
        'white-space:nowrap',
        'overflow:hidden',
        'text-overflow:ellipsis',
      ].join(';');

      row.appendChild(lb);
      row.appendChild(vb);

      // 【真实值单独存一份，不依赖 DOM 文本】
      //   双击会先触发两次 click，click 处理器会把文字临时改成「已复制」。
      //   如果 enterEdit 从 vb.textContent 读值，就会读到「已复制」而不是真实 SKU，
      //   导致输入框里显示「已复制」、回车判断也不对。
      //   所以真实值始终存在 realValue 里，UI 文本只是显示层。
      var realValue = value || '';

      // 进入编辑态：把值换成输入框
      var editing = false;
      var copyRestoreTimer = null; // 复制反馈的恢复定时器

      function enterEdit() {
        if (editing || !editable) return;
        editing = true;
        // 打上编辑标记：renderAll 看到它就整块跳过，不会在打字途中重建徽标
        row.setAttribute('data-xiong-editing', '1');
        var prev = realValue;
        var oldStyle = vb.style.cssText;

        // 清掉可能挂起的复制反馈，避免它把正在编辑的文字改掉
        if (copyRestoreTimer) {
          clearTimeout(copyRestoreTimer);
          copyRestoreTimer = null;
        }
        vb.textContent = prev;   // 先恢复成真实值，避免残留「已复制」
        vb.style.color = color.fg;

        var inp = document.createElement('input');
        inp.type = 'text';
        // 预填优先级：
        //   ① 这一行已有店小秘 SKU → 填原值（用户是要改）
        //   ② 未映射，且 URL 带了 xiongDxmSku → 填它（从店小秘跳转过来）
        //   ③ 都没有 → 空
        var prefill = prev;
        if ((prev === '未映射' || prev === '—' || !prev) && PENDING_DXM_SKU) {
          prefill = PENDING_DXM_SKU;
        }
        inp.value = (prefill === '未映射' || prefill === '—') ? '' : prefill;
        inp.style.cssText = [
          'flex:1 1 auto',
          'min-width:0',
          'width:100%',
          'border:0',
          'outline:0',
          'padding:0 6px',
          'background:transparent',
          'color:' + color.fg,
          'font-weight:600',
          'font-size:11px',
          'font-family:ui-monospace,SFMono-Regular,Menlo,monospace',
          'box-sizing:border-box',
        ].join(';');
        inp.placeholder = '输入店小秘 SKU，回车保存';

        vb.style.display = 'none';
        row.appendChild(inp);
        inp.focus();
        inp.select();

        var done = false;
        var close = function () {
          if (done) return;
          done = true;
          editing = false;
          // 解除编辑标记，让轮询恢复正常重绘
          row.removeAttribute('data-xiong-editing');
          if (inp.parentNode) inp.parentNode.removeChild(inp);
          vb.style.cssText = oldStyle;
          vb.style.display = '';
        };

        var saving = false;
        var save = function () {
          if (saving) return;      // 防重入：回车保存后失焦会再触发一次
          // 【必须挡住】已关闭（Esc 取消 / 已保存）时不再发请求。
          //   否则 close() 里 removeChild 会触发 blur → save()，
          //   把用户按 Esc 想丢弃的值真的存进去。
          if (done) return;
          var next = (inp.value || '').trim();
          // 没改动 或 清空 → 直接退出，不发请求
          if (!next || next === prev) {
            close();
            return;
          }
          // 映射关系是「一个 1688 SKU → 一个店小秘 SKU」，
          // 后端 /api/mapping/batch 也只接受单个 dxmSku。
          // 所以这里只取第一个，多余的直接忽略（不假装保存了全部）。
          var list = next.split(/[\/,，、\s]+/).filter(Boolean);
          var dxm = list[0] || '';

          if (!/^\d{8,20}$/.test(dxm)) {
            vb.textContent = '格式不对';
            vb.style.color = '#d4380d';
            setTimeout(function () {
              // 失败退出时必须把文字还原成真实值，
              // 否则 close() 只恢复样式，行上会一直挂着「格式不对」
              vb.textContent = realValue || prev;
              vb.style.color = color.fg;
              close();
            }, 1200);
            return;
          }

          saving = true;
          vb.textContent = '保存中…';
          saveMapping(editable.aliSku, dxm)
            .then(function (ok) {
              if (ok) {
                vb.textContent = '已保存 ✓';
                setTimeout(function () {
                  // 关键：先把显示值换成新 SKU，再退出编辑态。
                  // 否则 close() 只恢复样式，文字会一直停在「已保存 ✓」。
                  vb.textContent = dxm;
                  close();
                  // 同步「真实值」——否则第二次双击编辑时输入框里还是旧 SKU
                  realValue = dxm;
                  // 同步内存里的映射表，避免下次重渲染又显示旧值
                  MAP[editable.aliSku] = [dxm];
                  if (editable.onSaved) editable.onSaved([dxm]);
                }, 700);
              } else {
                vb.textContent = '保存失败';
                vb.style.color = '#d4380d';
                setTimeout(function () {
                  // 同上：退出前还原真实值，避免「保存失败」永久挂在行上
                  vb.textContent = realValue || prev;
                  vb.style.color = color.fg;
                  close();
                }, 1500);
              }
            })
            .catch(function () {
              vb.textContent = '保存失败';
              vb.style.color = '#d4380d';
              setTimeout(function () {
                vb.textContent = realValue || prev;
                vb.style.color = color.fg;
                close();
              }, 1500);
            })
            .then(function () { saving = false; });
        };

        inp.addEventListener('keydown', function (e) {
          e.stopPropagation();
          if (e.key === 'Enter') { e.preventDefault(); save(); }
          else if (e.key === 'Escape') { e.preventDefault(); close(); }
        });
        inp.addEventListener('blur', function () { save(); });
        // 阻止点击冒泡到订单行
        ['click', 'mousedown', 'pointerdown', 'dblclick'].forEach(function (t) {
          inp.addEventListener(t, function (e) { e.stopPropagation(); });
        });
      }

      // ============ 单击复制 / 双击编辑 ============
      //
      // 【v1.5.0 的回归 BUG（本次修复）】
      //   1.5.0 重构时把 dblclick 监听整段删掉了，只留了 contextmenu（右键），
      //   但徽标 title 里写的还是「双击修改」。
      //   结果：用户按习惯双击 → 只触发两次单击复制，永远进不了编辑态，
      //   表现就是「双击无法修改保存」。
      //   实测（Playwright）：双击后徽标内无 input；右键后才有 input。
      //
      // 【为什么单击要延迟 260ms】
      //   浏览器双击的事件序列是：click → click → dblclick。
      //   若 click 里立刻复制并把文字改成「已复制」，会污染编辑框预填值；
      //   而且第一下 click 就把视觉反馈打乱，用户会以为在复制而不是要编辑。
      //   所以单击延后执行，期间若来了 dblclick 就取消复制、直接进编辑。
      //
      // 【慢双击也能编辑】
      //   若两下间隔超过 260ms，第一下 click 已经复制了 —— 无所谓，
      //   enterEdit 读的是 realValue（真实值），不是 DOM 文字，不会被污染。
      var clickTimer = null;

      function doCopy() {
        if (!copyTarget) return;
        var old = realValue || vb.textContent;
        var oldColor = color.fg;
        copyText(copyTarget).then(function (ok) {
          if (ok) {
            vb.textContent = '已复制';
            vb.style.color = oldColor;
          } else {
            // 复制失败必须如实告知，不能显示「已复制」骗人
            vb.textContent = '复制失败';
            vb.style.color = '#d4380d';
          }
          if (copyRestoreTimer) clearTimeout(copyRestoreTimer);
          copyRestoreTimer = setTimeout(function () {
            copyRestoreTimer = null;
            // 编辑态下不要动，避免把输入框旁边的文字改回去
            if (editing) return;
            vb.textContent = old;
            vb.style.color = oldColor;
          }, 900);
        });
      }

      row.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        if (editing) return;
        // 不可编辑行：立即复制，保持原有手感（没有双击语义，不用等）
        if (!editable) {
          doCopy();
          return;
        }
        // 可编辑行：等一下，看是不是双击
        if (clickTimer) clearTimeout(clickTimer);
        clickTimer = setTimeout(function () {
          clickTimer = null;
          doCopy();
        }, 260);
      });

      // 双击 → 进入编辑（可编辑行）
      row.addEventListener('dblclick', function (e) {
        e.preventDefault();
        e.stopPropagation();
        if (!editable || editing) return;
        // 取消挂起的单击复制，否则它会在输入框打开后再改文字
        if (clickTimer) {
          clearTimeout(clickTimer);
          clickTimer = null;
        }
        enterEdit();
      });

      // 右键 → 进入编辑（可编辑行）
      //   保留作为备用入口：有些场景（触控板双指点按）双击不好使，
      //   右键更稳；两者互不冲突。
      if (editable) {
        row.addEventListener('contextmenu', function (e) {
          e.preventDefault();
          e.stopPropagation();
          if (editing) return;
          if (clickTimer) {
            clearTimeout(clickTimer);
            clickTimer = null;
          }
          enterEdit();
        });
      }

      return row;
    }

    // ② 1688 采购 SKU —— 单独一行
    if (entry.skuId) {
      wrap.appendChild(makeRow(
        '1688',
        entry.skuId,
        { bg: '#eef6ff', border: '#9ec9f0', fg: '#1a5fa8' },
        entry.skuId,
        '1688 采购 SKU，点击复制'
      ));
    }

    // ③ 店小秘 SKU —— 可编辑：单击复制，双击改值并保存到库存看板
    var dxm = entry.skuId ? MAP[entry.skuId] : null;
    if (dxm && dxm.length) {
      var joined = dxm.join(' / ');
      wrap.appendChild(makeRow(
        '店小秘',
        joined,
        { bg: '#f0fbf0', border: '#8fd08f', fg: '#1f7a1f' },
        joined,
        '店小秘 SKU｜单击复制 · 双击修改（右键也可以）',
        {
          aliSku: entry.skuId,
          onSaved: function (list) {
            MAP[entry.skuId] = list;
          },
        }
      ));
    } else {
      wrap.appendChild(makeRow(
        '店小秘',
        '未映射',
        { bg: '#fff7e6', border: '#f0c987', fg: '#a86a00' },
        null,
        '这个 1688 SKU 还没有店小秘 SKU｜双击填写（右键也可以）',
        {
          aliSku: entry.skuId,
          onSaved: function (list) {
            MAP[entry.skuId] = list;
          },
        }
      ));
    }

    skuInfo.appendChild(wrap);
    return 1;
  }

  // ============ 渲染整页 ============
  function renderAll() {
    // 【这里刻意不加 isLeader 判断】
    //   v1.6.0 早期版本把渲染锁在「leader 副本」上，结果一旦协调失败
    //   （比如登记簿残留脏数据），整页一个徽标都不显示 —— 比多画一遍严重得多。
    //
    //   实际上同版本副本重复渲染是安全的：injectOne 会比对
    //   「版本号 + 当前应显示的 SKU」，两者都一致就直接跳过，不会重复插入，
    //   也不会闪烁。所以「宁可多画一遍，也不能不画」。
    //   真正的互删风险只存在于「新旧不同版本」，那由 suppressForeignBadgesOnce 处理。
    if (!pageData) return 0;
    var items = deepQueryAll(document, 'order-item');
    var injected = 0;

    items.forEach(function (item) {
      var sr = item.shadowRoot;
      if (!sr) return;

      var oid = readOrderId(sr);
      var data = oid ? pageData[oid] : null;
      if (!data) return;

      var blocks = sr.querySelectorAll('order-item-entry-product');
      var entryIds = parseEntryIds(sr);

      // 【关键修复：用多锚点精确匹配，不要靠顺序猜】
      //   原来这里只按 entryId 匹配，但 1688 改版后 entryId 锚点已消失，
      //   实际永远退回「按顺序取第 idx 个」。
      //   顺序碰巧一致时看不出问题，一旦错位就会出现：
      //     用户双击 B 那行改店小秘 SKU，提交的却是 A 的 skuId
      //     → 界面上「改了一个，另一个也跟着变」
      //   现在改用「entryId → 主图指纹 → 规格文本 → 顺序」四级匹配。
      var matched = matchEntries(blocks, data.entries || [], entryIds);

      blocks.forEach(function (block, idx) {
        var entry = matched[idx];
        if (!entry || !entry.skuId) return;
        injected += injectOne(block, entry);
      });
    });

    return injected;
  }

  // ============ 拉数据 + 渲染 ============
  async function tick(force) {
    var ctx = queryContext();
    var key = pageKey(ctx);

    // 翻页/改 URL 时清掉缓存，避免把上一页的 SKU 注到新页面上。
    // 但只有在「没装请求截获」时才清 ——
    // 装了截获后 pageData 是页面实际返回的数据集合，清掉反而会让
    // 刚截到的数据丢失（页面改 URL 和发请求的时序并不固定）。
    if (key !== lastKey) {
      lastKey = key;
      if (!hookActive) pageData = null;
    }

    // 没有截获到数据、也没有缓存时，才主动调 SDK 拉一次
    if (!pageData || (force && !hookActive)) {
      if (fetching) return;
      if (!force && lastFetchAt && Date.now() - lastFetchAt < FETCH_RETRY_MS) return;

      fetching = true;
      try {
        pageData = await fetchPageData(ctx);
        log('已拉取', Object.keys(pageData).length, '单');
        status('已读取 ' + Object.keys(pageData).length + ' 个订单，正在显示 SKU…', 'info');
      } catch (e) {
        lastFetchAt = Date.now();
        var msg = (e && (e.message || e.ret || String(e))) || '未知错误';
        console.warn(TAG, '拉取失败：', msg);
        // SDK 不可用不算致命错误：请求截获仍在工作，只是暂时还没截到数据。
        // 这种情况下不要刷红色报错，避免误导用户以为脚本坏了。
        if (hookInstalled) {
          status('SKU 脚本运行中，等待页面加载订单数据…', 'info');
        } else {
          status('SKU 脚本：读取订单失败 — ' + String(msg).slice(0, 60), 'error');
        }
        fetching = false;
        // 仍然尝试渲染一次，可能已有截获的数据
        renderAll();
        return;
      }
      fetching = false;
    }

    // 清理旧版本脚本画的徽标，再由下面的 renderAll 用正确映射重建。
    // 必须在 renderAll 之前 —— 否则 injectOne 会看到「已有徽标且版本不同」，
    // 自己也会删一次，白绕一圈。
    if (suppressOldVersions) suppressForeignBadgesOnce();

    var n = renderAll();
    if (n > 0) log('已注入', n, '个商品');

    // 【过滤状态必须在每轮 tick 后重新套用】
    //   tick 每 1.2 秒跑一次，1688 自己也会重渲染列表（重新插入卡片）。
    //   不重新套用的话，过滤只生效一秒，卡片马上又全冒出来了。
    if (filterState.active) {
      try { applyFilter(); } catch (e) {}
    }

    // 状态条统一由 reportStuck 决定（它内部会先数已有徽标，
    // 已有徽标就显示「已显示 N 个」，否则报告卡在哪一步）。
    // 【为什么合并】之前 n>0 和 n==0 分别写两套文案，两处容易不一致：
    // 实际出现过「徽标明明已注入，状态条却停在『正在读取订单』」的矛盾。
    reportStuck();
  }

  // 诊断：注入 0 个时，把「卡在哪一步」写到状态条和控制台
  var lastStuckReport = '';
  function reportStuck() {
    // 【先数徽标】renderAll 返回 0 有两种含义：
    //     a) 一个都没注入 → 真出问题了
    //     b) 已经注入过了、这轮内容没变化，injectOne 直接跳过 → 完全正常
    //   不区分这两种就会把「一切正常」误报成「匹配失败」。
    var badgeCount = 0;
    (function walk(root) {
      try {
        badgeCount += root.querySelectorAll('[' + BADGE_ATTR + ']').length;
        root.querySelectorAll('*').forEach(function (e) {
          if (e.shadowRoot) walk(e.shadowRoot);
        });
      } catch (e) {}
    })(document);
    if (badgeCount > 0) {
      status('已在 ' + badgeCount + ' 个商品上显示 SKU', 'ok');
      return;
    }

    var orderItems = deepQueryAll(document, 'order-item').length;
    var skuInfo = 0;
    var blocks = 0;
    (function walk(root) {
      try {
        skuInfo += root.querySelectorAll('.product-sku-info').length;
        blocks += root.querySelectorAll('order-item-entry-product').length;
        root.querySelectorAll('*').forEach(function (e) {
          if (e.shadowRoot) walk(e.shadowRoot);
        });
      } catch (e) {}
    })(document);

    var orderCount = pageData ? Object.keys(pageData).length : 0;
    var msg = '订单数据 ' + orderCount + ' 单｜order-item ' + orderItems +
      ' 个｜商品块 ' + blocks + ' 个｜SKU区 ' + skuInfo + ' 个';
    if (lastStuckReport === msg) return;   // 内容没变就不重复刷
    lastStuckReport = msg;

    if (!orderCount) {
      // 数据没拿到：截获没抓到，兜底 SDK 也没成功
      status('未获取到订单数据（' + msg + '）。请确认已登录 1688', 'error');
    } else if (!orderItems || !blocks) {
      // 有数据但 DOM 还没渲染出来：1688 自己还在加载
      status('已读到 ' + orderCount + ' 单，等待页面渲染商品…', 'warn');
    } else if (!skuInfo) {
      // 有订单块但找不到 .product-sku-info：1688 改了 DOM 结构
      status('页面结构异常：未找到 SKU 区域（' + msg + '）', 'error');
    } else {
      // 有 skuInfo 但没注入成功：订单号/entryId 对不上
      status('订单号匹配失败（' + msg + '）', 'warn');
    }
    console.warn(TAG, '[诊断]', msg);
  }

  // ============ 可见状态条 ============
  // 【为什么要有】之前用户完全不知道脚本到底有没有运行，
  // 只能猜。这里放一个右下角浮条，把状态直接写在页面上。
  let statusEl = null;
  // 警告类消息的「保持到什么时候」。
  // 【为什么需要】tick 每 1.2 秒就会调 reportStuck() 刷新状态条，
  // 把「检测到旧版脚本」「已解除引导遮罩」这类重要提示瞬间冲掉，
  // 用户根本来不及看。所以给 warn/error 一个粘性窗口。
  let statusHoldUntil = 0;

  function status(text, tone) {
    if (!statusEl) {
      statusEl = document.createElement('div');
      statusEl.id = 'xiong-sku-status';
      statusEl.style.cssText =
        'position:fixed;right:16px;bottom:16px;z-index:2147483647;' +
        'padding:8px 12px;border-radius:6px;font-size:12px;line-height:1.5;' +
        'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;' +
        'box-shadow:0 2px 10px rgba(0,0,0,.15);cursor:default;user-select:none;' +
        'max-width:320px;';
      document.body.appendChild(statusEl);
    }

    // 粘性窗口：防止 1.2 秒轮询把重要提示冲掉
    // 【规则】
    //   · warn/error 会开启粘性窗口，窗口内 info 不许覆盖（否则一刷新就没了）
    //   · ok（成功）必须能立即覆盖 —— 它代表「问题已解决」，
    //     如果还挂着 8 秒前的红色报错，用户会以为脚本一直是坏的。
    //   · warn/error 之间可以互相覆盖（新的警告比旧的更相关）
    var now = Date.now();
    if (tone === 'ok') {
      statusHoldUntil = 0;           // 成功即清空粘性
    } else if (now < statusHoldUntil && tone === 'info') {
      return;                        // 粘性窗口内，普通信息让位
    } else if (tone === 'warn') {
      statusHoldUntil = now + 8000;
    } else if (tone === 'error') {
      statusHoldUntil = now + 15000;
    }
    var colors = {
      info:  { bg:'#eef6ff', bd:'#9ec9f0', fg:'#1a5fa8' },
      ok:    { bg:'#f0fbf0', bd:'#8fd08f', fg:'#1f7a1f' },
      warn:  { bg:'#fff7e6', bd:'#f0c987', fg:'#a86a00' },
      error: { bg:'#fff1f0', bd:'#f0a09a', fg:'#a8180d' },
    };
    var c = colors[tone] || colors.info;
    statusEl.style.background = c.bg;
    statusEl.style.border = '1px solid ' + c.bd;
    statusEl.style.color = c.fg;
    statusEl.textContent = text;
  }


  // ============ SKU 搜索面板 ============
  //
  // 【为什么在本地建索引，而不是用 1688 的搜索框】
  //   实测 1688 的订单接口 word 参数不认 SKU：
  //     按 1688 SKU 搜 → 0 条
  //     按店小秘 SKU 搜 → 0 条
  //   只有订单号/商品名能搜。
  //   所以这里自己分页拉全部订单，在本地建 1688SKU / 店小秘SKU 索引，
  //   搜索时直接查索引，不依赖 1688 的搜索能力。
  //
  // 【索引什么时候建】
  //   首次搜索时懒加载（避免每次开页面都翻十几页接口）。
  //   之后同一会话内复用；点「重建」可强制刷新。

  var indexState = {
    built: false,
    building: false,
    byAliSku: {},    // 1688SKU → [{orderId, productName, specText, quantity}]
    byDxmSku: {},    // 店小秘SKU → 同上
    orders: 0,
    builtAt: 0,
  };

  /** 构建全量 SKU 索引（分页拉订单） */
  async function buildIndex(onProgress) {
    if (indexState.building) return;
    indexState.building = true;
    indexState.byAliSku = {};
    indexState.byDxmSku = {};

    var page = 1;
    var maxPage = 20;
    var total = 0;

    while (page <= maxPage) {
      if (onProgress) onProgress(page);
      var res;
      try {
        res = await requestMtop({
          api: 'mtop.1688.trading.dataline.service',
          v: '1.0',
          type: 'POST',
          valueType: 'string',
          data: {
            serviceId: 'OrderListDataLineService.buyerOrderList',
            param: JSON.stringify({ tradeStatus: '', page: page, pageSize: 100 }),
          },
        });
      } catch (e) {
        break;
      }

      var ret = (res && res.ret ? res.ret.join(' ') : '');
      if (ret.indexOf('SUCCESS') === -1) break;

      var d = res.data;
      if (typeof d === 'string') d = JSON.parse(d);
      var inner = d && d.data ? d.data.result : null;
      if (typeof inner === 'string') inner = JSON.parse(inner);
      var list = (inner && inner.data ? inner.data.data : []) || [];
      if (!list.length) break;

      for (var i = 0; i < list.length; i++) {
        var o = list[i];
        var oid = String(o.id || '');
        total += 1;
        var entries = o.orderEntries || [];
        for (var j = 0; j < entries.length; j++) {
          var e = entries[j];
          var aliSku = String(e.skuId || '');
          if (!aliSku) continue;
          var spec = ((e.specInfo || {}).specItems || [])
            .filter(function (x) { return x.specName && x.specValue; })
            .map(function (x) { return x.specName + ': ' + x.specValue; })
            .join(' ');
          var rec = {
            orderId: oid,
            createTime: o.gmtCreate || '',
            statusLabel: o.statusLabel || '',
            productName: e.productName || '',
            specText: spec,
            quantity: Number((e.quantity || {}).realAmount || 0),
            aliSku: aliSku,
            offerId: String(e.sourceId || ''),
          };

          // 索引 1：1688 SKU
          (indexState.byAliSku[aliSku] = indexState.byAliSku[aliSku] || []).push(rec);

          // 索引 2：店小秘 SKU（通过映射表反查，一个 1688SKU 可能对应多个）
          var dxms = MAP[aliSku] || [];
          for (var k = 0; k < dxms.length; k++) {
            var dxm = dxms[k];
            (indexState.byDxmSku[dxm] = indexState.byDxmSku[dxm] || []).push(rec);
          }
        }
      }

      if (list.length < 100) break;
      page += 1;
    }

    indexState.orders = total;
    indexState.built = true;
    indexState.building = false;
    indexState.builtAt = Date.now();
    log('SKU 索引已建立：', total, '单，',
      Object.keys(indexState.byAliSku).length, '个1688SKU');
  }

  /** 查询：先当 1688 SKU 查，再当店小秘 SKU 查，都支持模糊 */
  function searchSku(kw) {
    kw = (kw || '').trim();
    if (!kw) return [];
    var out = [];
    var seen = {};

    // 精确 + 前缀匹配 1688 SKU
    Object.keys(indexState.byAliSku).forEach(function (s) {
      if (s === kw || s.indexOf(kw) === 0) {
        indexState.byAliSku[s].forEach(function (r) {
          var k = r.orderId + '|' + r.aliSku;
          if (seen[k]) return;
          seen[k] = 1;
          out.push(r);
        });
      }
    });

    // 精确 + 前缀匹配店小秘 SKU
    Object.keys(indexState.byDxmSku).forEach(function (s) {
      if (s === kw || s.indexOf(kw) === 0) {
        indexState.byDxmSku[s].forEach(function (r) {
          var k = r.orderId + '|' + r.aliSku;
          if (seen[k]) return;
          seen[k] = 1;
          out.push(r);
        });
      }
    });

    // 按时间倒序
    out.sort(function (a, b) {
      return String(b.createTime).localeCompare(String(a.createTime));
    });
    return out.slice(0, 100);
  }

  var panelEl = null;
  var panelBodyEl = null;
  var panelInputEl = null;

  // ============ 列表过滤状态 ============
  //
  // 【为什么用「过滤列表」而不是「弹出结果面板」】
  //   用户的实际需求是「在已买到的订单里按 SKU 找到那些单」。
  //   弹个独立面板看结果，还得再点进去、再找一次，多一层。
  //   直接把不匹配的订单卡片藏起来，剩下的就是答案，最直观。
  //
  // 【为什么不直接改 URL 让 1688 自己过滤】
  //   实测过：?skuId=xxx 和 ?word=xxx 都不生效
  //   （带 skuId 仍返回 10 单，带 word 反而变成 0 单）。
  //   1688 页面的搜索框 placeholder 也只写了
  //   「商品名称/订单号/下游订单号/运单号」——本来就不支持 SKU。
  //   但接口本身支持 skuId 参数（实测精确命中），
  //   所以做法是：用接口查出匹配的订单号 → 在页面上按订单号隐藏。
  var filterState = {
    active: false,      // 是否正在过滤
    keyword: '',        // 用户输入的原始关键词
    orderIds: null,     // Set 形式的匹配订单号；null 表示不过滤
    matched: 0,         // 匹配到的订单数
    hidden: 0,          // 被隐藏的卡片数
  };

  /** 按 filterState 套用可见性到页面上的 order-item 卡片 */
  function applyFilter() {
    var items = deepQueryAll(document, 'order-item');
    if (!filterState.active || !filterState.orderIds) {
      // 恢复全部可见
      items.forEach(function (it) {
        it.style.display = '';
        it.removeAttribute('data-xiong-filtered');
      });
      filterState.hidden = 0;
      return;
    }

    var shown = 0;
    var hidden = 0;
    items.forEach(function (it) {
      var sr = it.shadowRoot;
      var oid = sr ? readOrderId(sr) : '';
      if (oid && filterState.orderIds.has(oid)) {
        it.style.display = '';
        it.removeAttribute('data-xiong-filtered');
        shown += 1;
      } else {
        it.style.display = 'none';
        it.setAttribute('data-xiong-filtered', '1');
        hidden += 1;
      }
    });
    filterState.matched = shown;
    filterState.hidden = hidden;
  }

  /**
   * 按 SKU 过滤订单列表。
   * @param kw 1688 SKU 或店小秘 SKU
   */
  async function filterBySku(kw) {
    kw = (kw || '').trim();
    if (!kw) {
      clearFilter();
      return { ok: false, empty: true };
    }

    var dxms = aliSkusOfDxm(kw);
    var aliList = dxms.length ? dxms : [kw];
    var mode = dxms.length ? 'dxm' : 'ali';

    // 逐个 1688 SKU 查匹配的订单号
    var ids = {};
    var queryErrors = [];
    for (var i = 0; i < aliList.length; i++) {
      try {
        var rows = await queryByAliSku(aliList[i]);
        rows.forEach(function (r) {
          if (r.orderId) ids[r.orderId] = 1;
        });
      } catch (e) {
        queryErrors.push(String(e).slice(0, 60));
      }
    }

    filterState.active = true;
    filterState.keyword = kw;
    filterState.orderIds = new Set(Object.keys(ids));
    applyFilter();

    return {
      ok: true,
      mode: mode,
      aliCount: aliList.length,
      total: filterState.orderIds.size,
      shown: filterState.matched,
      hidden: filterState.hidden,
      errors: queryErrors,
    };
  }

  /** 取消过滤，恢复整页订单 */
  function clearFilter() {
    filterState.active = false;
    filterState.keyword = '';
    filterState.orderIds = null;
    applyFilter();
    tick(false);
  }

  // ============ 右侧抽屉式查询面板 ============
  //
  // 【为什么放在右侧做成抽屉】
  //   1688 订单列表本身是通栏宽度，查询面板浮在左下角会挡住订单内容，
  //   而且每次要关掉才能看全列表。改成右侧抽屉后：
  //     · 从右边缘滑出，不遮挡左侧订单卡片
  //     · 可以一直开着，边看订单边改 SKU
  //     · 收起后只剩右边缘中间一个小竖条，不干扰浏览
  //
  // 【为什么用 transform 而不是改 display】
  //   每次 show/hide 都重建 DOM 会丢输入框内容。
  //   用 transform: translateX 平移，节点保留，输入到一半收起再展开还在。
  var drawerOpen = false;

  function buildSearchPanel() {
    if (panelEl) return panelEl;

    panelEl = document.createElement('div');
    panelEl.id = 'xiong-sku-search';
    panelEl.style.cssText = [
      'position:fixed',
      'top:0',
      'right:0',
      'width:360px',
      'height:100vh',
      'z-index:2147483646',
      'background:#fff',
      'border-left:1px solid #d0d7de',
      'box-shadow:-4px 0 18px rgba(0,0,0,.12)',
      'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif',
      'font-size:12px',
      'display:flex',
      'flex-direction:column',
      'overflow:hidden',
      // 收起时整体平移出视口右侧
      'transform:translateX(100%)',
      'transition:transform .22s cubic-bezier(.4,0,.2,1)',
      'box-sizing:border-box',
    ].join(';');

    var head = document.createElement('div');
    head.style.cssText =
      'padding:10px 12px;background:#f6f8fa;border-bottom:1px solid #e5e9ee;' +
      'display:flex;align-items:center;gap:8px;flex-wrap:nowrap;flex:0 0 auto;';
    head.innerHTML =
      '<span style="font-weight:600;color:#24292f;white-space:nowrap;font-size:13px;">SKU 查询</span>';

    panelInputEl = document.createElement('input');
    panelInputEl.type = 'text';
    panelInputEl.placeholder = '1688 SKU / 店小秘 SKU';
    panelInputEl.style.cssText =
      'flex:1;min-width:0;padding:5px 8px;border:1px solid #d0d7de;border-radius:5px;' +
      'font-size:12px;outline:none;box-sizing:border-box;';
    head.appendChild(panelInputEl);

    var btnClose = document.createElement('button');
    btnClose.textContent = '×';
    btnClose.title = '收起（Esc）';
    btnClose.style.cssText =
      'border:none;background:transparent;font-size:18px;line-height:1;' +
      'cursor:pointer;color:#8b949e;padding:0 4px;flex:0 0 auto;';
    btnClose.onclick = function () { closeDrawer(); };
    head.appendChild(btnClose);

    panelBodyEl = document.createElement('div');
    panelBodyEl.style.cssText = 'overflow-y:auto;padding:8px 10px;flex:1 1 auto;';

    panelEl.appendChild(head);
    panelEl.appendChild(panelBodyEl);
    document.body.appendChild(panelEl);

    var debounce = null;
    panelInputEl.addEventListener('input', function () {
      clearTimeout(debounce);
      debounce = setTimeout(function () { doSearch(); }, 300);
    });
    panelInputEl.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { clearTimeout(debounce); doSearch(); }
      if (e.key === 'Escape') closeDrawer();
    });

    return panelEl;
  }

  var drawerTabEl = null;

  /** 右边缘中间的竖向拉手（收起状态时显示） */
  function ensureDrawerTab() {
    if (drawerTabEl) return drawerTabEl;

    drawerTabEl = document.createElement('button');
    drawerTabEl.id = 'xiong-sku-search-tab';
    drawerTabEl.title = '点击展开 SKU 查询';
    // 竖排文字 + 小巧胶囊，贴在右边缘正中
    drawerTabEl.innerHTML =
      '<span style="writing-mode:vertical-rl;letter-spacing:2px;">SKU</span>';
    drawerTabEl.style.cssText = [
      'position:fixed',
      'top:50%',
      'right:0',
      'transform:translateY(-50%)',
      'z-index:2147483646',
      'padding:14px 6px',
      'background:#0969da',
      'color:#fff',
      'border:none',
      'border-radius:8px 0 0 8px',
      'font-size:12px',
      'font-weight:600',
      'cursor:pointer',
      'box-shadow:-2px 0 10px rgba(9,105,218,.35)',
      'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif',
      'transition:background .15s',
    ].join(';');
    drawerTabEl.onmouseenter = function () { drawerTabEl.style.background = '#0b5fc0'; };
    drawerTabEl.onmouseleave = function () { drawerTabEl.style.background = '#0969da'; };
    drawerTabEl.onclick = function () { openDrawer(); };
    document.body.appendChild(drawerTabEl);
    return drawerTabEl;
  }

  function openDrawer() {
    buildSearchPanel();
    drawerOpen = true;
    panelEl.style.transform = 'translateX(0)';
    if (drawerTabEl) drawerTabEl.style.display = 'none';
    // 延迟聚焦，等平移动画起步后再抢焦点，避免页面滚动跳动
    setTimeout(function () {
      try { panelInputEl.focus(); } catch (e) {}
    }, 120);
  }

  function closeDrawer() {
    if (!panelEl) return;
    drawerOpen = false;
    panelEl.style.transform = 'translateX(100%)';
    if (drawerTabEl) drawerTabEl.style.display = '';
  }

  /** 给页面加右侧拉手（抽屉收起时可见） */
  function ensureSearchEntry() {
    ensureDrawerTab();
  }

  function renderPanel(html) {
    if (!panelBodyEl) return;
    panelBodyEl.innerHTML = html;
  }

  // ============ SKU 搜索（接口直查）============
  //
  // 【2026-12 实测的重要发现】
  //   1688 订单列表接口的「word」参数**不认 SKU**：
  //     word=订单号   → 能搜到
  //     word=1688SKU  → 0 条
  //     word=店小秘SKU → 0 条
  //   但换成 **skuId** 参数就能搜：
  //     skuId=6116040544231 → 精确命中 1 单
  //     skuId=不存在的号     → 0 条（正确返回空）
  //   所以别再走「本地建索引翻十几页」的老路，直接带上 skuId 请求即可。
  //
  // 【店小秘 SKU 怎么搜】
  //   接口只认 1688 SKU。店小秘 SKU 要先通过映射表反查出它名下的
  //   所有 1688 SKU（可能多个），再逐个用 skuId 查，最后合并去重。

  /** 反查：一个店小秘 SKU 对应的所有 1688 SKU */
  function aliSkusOfDxm(dxm) {
    var out = [];
    Object.keys(MAP).forEach(function (ali) {
      var arr = MAP[ali] || [];
      if (arr.indexOf(dxm) >= 0) out.push(ali);
    });
    return out;
  }

  /** 调接口按单个 1688 SKU 搜订单 */
  async function queryByAliSku(aliSku) {
    var res = await requestMtop({
      api: 'mtop.1688.trading.dataline.service',
      v: '1.0',
      type: 'POST',
      valueType: 'string',
      data: {
        serviceId: 'OrderListDataLineService.buyerOrderList',
        param: JSON.stringify({
          tradeStatus: '',
          page: 1,
          pageSize: 50,
          skuId: aliSku,
        }),
      },
    });

    var ret = (res && res.ret ? res.ret.join(' ') : '');
    if (ret && ret.indexOf('SUCCESS') === -1) {
      throw new Error(ret.slice(0, 80));
    }
    var d = res && res.data;
    if (typeof d === 'string') d = JSON.parse(d);
    var inner = d && d.data ? d.data.result : null;
    if (typeof inner === 'string') inner = JSON.parse(inner);
    var list = (inner && inner.data ? inner.data.data : []) || [];

    var out = [];
    list.forEach(function (o) {
      (o.orderEntries || []).forEach(function (e) {
        var sku = String(e.skuId || '');
        if (!sku) return;
        var spec = ((e.specInfo || {}).specItems || [])
          .filter(function (x) { return x.specName && x.specValue; })
          .map(function (x) { return x.specName + ': ' + x.specValue; })
          .join(' ');
        out.push({
          orderId: String(o.id || ''),
          createTime: o.gmtCreate || '',
          statusLabel: o.statusLabel || '',
          productName: e.productName || '',
          specText: spec,
          quantity: Number((e.quantity || {}).realAmount || 0),
          aliSku: sku,
          offerId: String(e.sourceId || ''),
        });
      });
    });
    return out;
  }

  /** 搜索入口：自动判断是 1688 SKU 还是店小秘 SKU */
  async function searchByKeyword(kw, onProgress) {
    var dxms = aliSkusOfDxm(kw);
    var aliList;

    if (dxms.length) {
      // 输入的是店小秘 SKU → 查它名下所有 1688 SKU
      aliList = dxms;
    } else {
      // 当作 1688 SKU 直接查
      aliList = [kw];
    }

    var all = [];
    var seen = {};
    for (var i = 0; i < aliList.length; i++) {
      if (onProgress) onProgress(i + 1, aliList.length, aliList[i]);
      try {
        var rows = await queryByAliSku(aliList[i]);
        rows.forEach(function (r) {
          var k = r.orderId + '|' + r.aliSku;
          if (seen[k]) return;
          seen[k] = 1;
          all.push(r);
        });
      } catch (e) {
        log('查询 SKU 失败', aliList[i], String(e).slice(0, 60));
      }
    }

    // 新订单排前面
    all.sort(function (a, b) {
      return String(b.createTime).localeCompare(String(a.createTime));
    });
    return { mode: dxms.length ? 'dxm' : 'ali', aliList: aliList, hits: all };
  }

  async function doSearch() {
    var kw = (panelInputEl.value || '').trim();
    if (!kw) {
      clearFilter();
      renderPanel('<div style="color:#8b949e;padding:8px 4px;">输入 1688 SKU 或店小秘 SKU，直接过滤下方订单列表</div>');
      return;
    }

    renderPanel('<div style="color:#1a5fa8;padding:8px 4px;">正在按「' + esc(kw) + '」过滤订单…</div>');

    var r;
    try {
      r = await filterBySku(kw);
    } catch (e) {
      renderPanel('<div style="color:#a8180d;padding:8px 4px;">过滤失败：' +
        esc(String(e.message || e).slice(0, 80)) + '</div>');
      return;
    }

    if (r.empty) {
      renderPanel('<div style="color:#8b949e;padding:8px 4px;">输入 SKU 后自动过滤订单列表</div>');
      return;
    }

    var head = r.mode === 'dxm'
      ? '店小秘 SKU「' + esc(kw) + '」对应 ' + r.aliCount + ' 个 1688 SKU'
      : '1688 SKU「' + esc(kw) + '」';

    if (!r.total) {
      renderPanel(
        '<div style="color:#a86a00;padding:8px 4px;">没有找到对应的订单' +
        '<div style="color:#8b949e;margin-top:4px;">' + head + '</div>' +
        (r.mode === 'dxm' && r.aliCount === 0
          ? '<div style="color:#a86a00;margin-top:4px;">映射表里没有这个店小秘 SKU</div>'
          : '') +
        '</div>'
      );
      return;
    }

    // 过滤已生效，面板只显示摘要 + 恢复按钮
    renderPanel(
      '<div style="padding:8px 4px;color:#1f7a1f;font-weight:600;">' +
        '已过滤：显示 ' + r.shown + ' 单' +
        (r.hidden ? '（隐藏 ' + r.hidden + ' 单）' : '') +
      '</div>' +
      '<div style="padding:2px 4px;color:#8b949e;">' + head + '</div>' +
      '<div style="padding:8px 4px;">' +
        '<button id="xiong-clear-filter" style="padding:4px 12px;border:1px solid #d0d7de;' +
        'border-radius:5px;background:#fff;cursor:pointer;font-size:12px;">' +
        '显示全部订单</button>' +
      '</div>'
    );

    var btn = document.getElementById('xiong-clear-filter');
    if (btn) {
      btn.onclick = function () {
        clearFilter();
        panelInputEl.value = '';
        renderPanel('<div style="color:#8b949e;padding:8px 4px;">已恢复全部订单</div>');
      };
    }
  }

  function esc(t) {
    return String(t == null ? '' : t)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // ============ 启动 ============
  //
  // 【为什么要拆成两段】
  //   @run-at document-start 时 document.body 还不存在，
  //   而状态条、搜索按钮都要 appendChild 到 body。
  //   所以：请求截获必须「立刻」装（错过后页面首次请求就漏掉了），
  //   DOM 相关的初始化则等 body 可用之后再做。
  function bootEarly() {
    // 【不限制路径 —— 必须无条件装截获】
    //   这里原来写着「只在 trade-order-list 页生效」，但那是个定时炸弹：
    //   1688 一旦改版或换入口（URL 里没有 trade-order-list），
    //   请求截获就装不上 → 拿不到订单数据 → 页面上一个徽标都不显示，
    //   而且脚本看起来"正常运行"，完全不报错。
    //
    //   @match 已限定在 air.1688.com/*，在这个域上无条件 hook 的成本
    //   只是多判断几个请求 URL，但能保证不管 URL 怎么变都能拿到数据。
    //
    // 关键：必须在页面发出第一个订单请求之前装好截获
    installResponseHook();
    log('请求截获已装载（run-at: document-start），路径：' + location.pathname);
  }

  // ============ 让页面新手引导遮罩不再拦截鼠标 ============
  //
  // 【为什么必须处理】
  //   1688 首次打开订单页会弹 driver.js 引导（标题如「AI订单巡检」）。
  //   它盖了一层全屏 SVG：<svg class="driver-overlay"><path/></svg>
  //   —— position:fixed、z-index:10000、pointer-events:auto、尺寸=整个视口。
  //   实测 document.elementFromPoint(徽标坐标) 命中的是这个 svg 的 <path>，
  //   也就是说徽标上的 click / dblclick / contextmenu 全部收不到，
  //   表现同样是「双击无法修改」，和代码里的 dblclick BUG 叠加在一起。
  //
  // 【为什么不直接关掉引导】
  //   这是 1688 自己的功能提示，直接关掉对用户不礼貌（也可能影响人家的
  //   「不再提示」记录）。只把遮罩的鼠标穿透打开即可：
  //   视觉上引导还在，用户点「关闭」照样能点，底下的页面也能正常操作。
  function unblockGuideOverlay() {
    var overlays = document.querySelectorAll('svg.driver-overlay');
    for (var i = 0; i < overlays.length; i++) {
      var svg = overlays[i];
      if (svg.dataset.xiongUnblocked) continue;
      svg.dataset.xiongUnblocked = '1';
      svg.style.pointerEvents = 'none';
      // path 才是实际命中目标，单独再打一次
      var path = svg.querySelector('path');
      if (path) path.style.pointerEvents = 'none';
      log('已放行引导遮罩的鼠标事件');
      status('已解除页面引导浮层的鼠标拦截，SKU 现在可以双击修改', 'warn');
    }
  }

  var booted = false;
  function bootDom() {
    // 防御：bootDom 绝不允许跑第二遍（否则同一页面会有两套定时器互相打架）
    if (booted) return;
    if (!document.body) return;
    booted = true;

    // 【不做路径判断，也不限制 iframe】
    //   历史教训：v1.5/v1.6 都加过 location.pathname 判断（要求含
    //   'trade-order-list'）和 isTopFrame 判断。这两处一旦和 1688 的
    //   实际 DOM/URL 结构不符，脚本就「装了但完全没反应」，而且没有任何
    //   可见报错，极难排查。
    //
    //   实际上 @match 已把范围限定在 air.1688.com/*，这个域名下的页面
    //   基本都是订单相关。多跑几个空 tick 的成本极低（就是每 1.2 秒一次
    //   querySelectorAll），而漏跑一次就是功能全失效。所以宁可多跑。

    // 先登记自己（同页面多副本可见），再按需选主
    // 登记自己（同页面多副本可见），发现旧版本就开启压制
    registerSelf();
    every(registerSelf, 2000);

    log('脚本已启动，内置映射表', Object.keys(MAP).length, '条，版本', SCRIPT_VERSION);
    status('SKU 脚本已启动，正在读取订单…', 'info');
    ensureSearchEntry();

    // 引导浮层可能在页面加载后才插入，所以立即试一次 + 后续轮询再试
    unblockGuideOverlay();
    every(unblockGuideOverlay, 1000);

    // 页面关闭时把自己从登记簿里删掉，让同页其它副本能立刻接管
    window.addEventListener('pagehide', unregisterSelf);
    window.addEventListener('beforeunload', unregisterSelf);

    // 先拉实时映射（覆盖内置快照），再开始渲染。
    // 否则第一轮会用旧映射渲染，等用户发现显示错了才刷新。
    loadLiveMapping().then(function () {
      // 首轮稍等，让 1688 自己的组件先渲染
      after(function () { tick(false); }, 1200);
    });

    // 轮询补注入：页面切页、滚动加载、组件重渲染都会清掉徽标
    var busy = false;
    every(function () {
      if (busy) return;
      busy = true;
      tick(false).finally(function () { busy = false; });
    }, POLL_MS);

    // 定时同步映射：用户可能随时在店小秘/库存看板改店小秘 SKU，
    // 这里定期重拉一次，变了就清掉所有徽标让 renderAll 用新值重建。
    // 【为什么要清空全部】映射可能改的是任一 SKU，逐个对比成本更高，
    // 统一重建最简单可靠；徽标数量有限（一屏几十个），开销可忽略。
    every(function () {
      var before = JSON.stringify(MAP);
      loadLiveMapping().then(function (n) {
        if (!n) return;
        if (JSON.stringify(MAP) === before) return;
        log('检测到映射变更，重新渲染');
        var cleared = 0;
        (function clearBadges(root) {
          try {
            root.querySelectorAll?.('[' + BADGE_ATTR + ']').forEach(function (b) {
              // 正在编辑的徽标不许清，否则输入框和已输入内容一起消失
              if (b.querySelector('[data-xiong-editing="1"]')) return;
              b.parentNode && b.parentNode.removeChild(b);
              cleared += 1;
            });
            root.querySelectorAll?.('*').forEach(function (e) {
              if (e.shadowRoot) clearBadges(e.shadowRoot);
            });
          } catch (e) {}
        })(document);
        if (cleared) {
          status('映射已更新，正在刷新 ' + cleared + ' 个商品…', 'info');
          tick(false);
        }
      });
    }, 20000);

    // 监听 URL 变化（1688 切页只改 query，不刷新页面）
    var oldHref = location.href;
    every(function () {
      if (location.href === oldHref) return;
      oldHref = location.href;
      log('页面切换，重新拉取');
      after(function () { tick(true); }, 800);
    }, 800);
  }

  function waitBody(cb) {
    if (document.body) return cb();
    // 【必须只调用一次】
    //   MutationObserver 和下面的兜底轮询都会在 body 出现时触发。
    //   之前没有去重，cb() 被执行两次 → 同一页面跑起两份完整副本：
    //     · 两份各自注入徽标，按自己的 MAP 渲染
    //     · 一份刚把 SKU 改成新值，另一份 1.2 秒后按旧 MAP 重建，值又被改回去
    //   这是「改完一会儿又变回去」的直接原因，比 Tampermonkey 装多份更常见。
    var called = false;
    var fire = function () {
      if (called) return;
      called = true;
      try { obs && obs.disconnect(); } catch (e) {}
      try { clearInterval(timer); } catch (e) {}
      cb();
    };

    var obs = new MutationObserver(function () {
      if (document.body) fire();
    });
    obs.observe(document.documentElement || document, { childList: true, subtree: true });
    // 兜底轮询，防止 observer 因某些原因没触发
    var timer = setInterval(function () {
      if (document.body) fire();
    }, 100);
  }

  // 第一段：立刻执行，抢在页面请求之前
  bootEarly();

  // 第二段：等 DOM 可用
  if (document.readyState === 'loading') {
    waitBody(function () { bootDom(); });
  } else {
    bootDom();
  }
})();
