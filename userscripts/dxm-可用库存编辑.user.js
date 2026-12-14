// ==UserScript==
// @name         店小秘订单 · 可用库存直接编辑
// @namespace    https://xiong.local/dxm-stock-edit
// @version      1.1.1
// @description  在店小秘订单页「商品信息」的最后一行「可用库存」处直接输入数量，回车即写入仓库清单
// @author       xiong
// @match        https://*.dianxiaomi.com/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

/*
 * 【需求】
 *   订单页商品信息列最后一行显示「可用库存:N」，希望直接点进去改数字，
 *   改完立刻同步到「仓库 → 仓库清单」的库存量。
 *
 * 【接口链路（已实测验证）】
 *   ① 定位仓库清单记录
 *      POST /api/warehouseProduct/pageList.json
 *        searchType=1 & searchValue=<SKU> & warehouseIds=<仓库ID>
 *      → 返回 list[0].idStr    即编辑所需的记录 ID
 *   ② 读取当前完整表单（13 个字段）
 *      GET /api/warehouseProduct/editBefore.json?id=<记录ID>
 *      → {pickSafeStockNum, productId, zoneType, warehouseName, shelfName,
 *         shelfLock, imgUrl, price, stockNum, comment, id, sku, shelfState}
 *   ③ 改 stockNum 后整体回写
 *      POST /api/warehouseProduct/saveEdit.json   （JSON body，非 form）
 *
 * 【为什么必须整体回写、不能只传 stockNum】
 *   saveEdit 是全量保存语义：只传 stockNum 会把 shelfName/shelfLock/
 *   pickSafeStockNum/comment 等字段覆盖成空值，等于把货架位和备注抹掉。
 *   所以流程刻意做成「读全量 → 只改一个字段 → 原样回写」。
 *   已用原值回写验证过：库存不变、其他字段不变。
 *
 * 【限流】
 *   实测连续快速请求会返回 totalSize=null（被拦）。
 *   所有请求之间强制 ≥800ms 间隔，并在失败时重试一次。
 */

(function () {
  'use strict';

  var API = {
    WAREHOUSE_INFO: '/api/dxmWarehoseCon/getWarehoseInfo.json',
    PAGE_LIST: '/api/warehouseProduct/pageList.json',
    EDIT_BEFORE: '/api/warehouseProduct/editBefore.json',
    SAVE_EDIT: '/api/warehouseProduct/saveEdit.json',
  };

  var MARK = 'data-xiong-stock-edit';
  var MIN_GAP = 800;      // 请求最小间隔（毫秒），规避限流
  var _lastReqAt = 0;
  var _whIdCache = '';

  // ============ 工具：节流请求 ============
  function sleep(ms) {
    return new Promise(function (r) { setTimeout(r, ms); });
  }

  async function throttle() {
    var wait = MIN_GAP - (Date.now() - _lastReqAt);
    if (wait > 0) await sleep(wait);
    _lastReqAt = Date.now();
  }

  async function reqJson(url, options) {
    await throttle();
    var resp = await fetch(url, Object.assign({
      credentials: 'same-origin',
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
    }, options || {}));
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    return resp.json();
  }

  function postForm(url, params) {
    return reqJson(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: new URLSearchParams(params).toString(),
    });
  }

  function postJson(url, obj) {
    return reqJson(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json;charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: JSON.stringify(obj),
    });
  }

  // ============ 取默认仓库 ID ============
  async function getWarehouseId() {
    if (_whIdCache) return _whIdCache;
    var j = await reqJson(API.WAREHOUSE_INFO);
    var data = j.data || {};
    var ids = Object.keys(data);
    // 优先取 isMr（默认仓库）
    for (var i = 0; i < ids.length; i++) {
      if (data[ids[i]] && data[ids[i]].isMr) {
        _whIdCache = ids[i];
        return _whIdCache;
      }
    }
    _whIdCache = ids[0] || '';
    return _whIdCache;
  }

  // ============ ① 按 SKU 查仓库清单记录 ID ============
  async function findRecordId(sku, whId) {
    var j = await postForm(API.PAGE_LIST, {
      refreshFlag: '',
      zoneType: '0',
      pageNo: '1',
      pageSize: '10',
      searchType: '1',
      searchValue: sku,
      productSearchType: '1',
      warehouseIds: whId,
      productStatus: '-1',
    });
    var page = (j.data || {}).page || {};
    var list = page.list || [];
    // totalSize 为 null 表示被限流，需重试
    if (page.totalSize === null || page.totalSize === undefined) {
      if (!list.length) throw new Error('RATE_LIMIT');
    }
    if (!list.length) return null;
    var hit = list.find(function (it) {
      return (it.sku || '').trim() === sku;
    }) || list[0];
    return {
      id: hit.idStr || String(hit.id),
      stockNum: hit.stockNum,
      warehouseName: hit.warehouseName || '',
    };
  }

  // ============ ② 读完整表单 ============
  async function readForm(recordId) {
    var j = await reqJson(API.EDIT_BEFORE + '?id=' + encodeURIComponent(recordId));
    if (Number(j.code) !== 0 || !j.data) {
      throw new Error(j.msg || '读取库存表单失败');
    }
    return j.data;
  }

  // ============ ③ 整体回写（只改 stockNum） ============
  async function saveStock(recordId, newStock) {
    var form = await readForm(recordId);
    var prev = form.stockNum;
    // 关键：基于读到的完整表单改，其余字段原样保留
    form.stockNum = newStock;
    var res = await postJson(API.SAVE_EDIT, form);
    if (Number(res.code) !== 0) {
      throw new Error(res.msg || '保存失败');
    }
    // 回读校验
    var after = await readForm(recordId);
    if (String(after.stockNum) !== String(newStock)) {
      throw new Error('保存后校验失败（当前 ' + after.stockNum + '）');
    }
    return { prev: prev, now: after.stockNum };
  }

  // ============ 带重试的主流程 ============
  async function updateStock(sku, newStock) {
    var whId = await getWarehouseId();
    if (!whId) throw new Error('未取到仓库 ID');

    var rec = null;
    // 限流时重试一次
    for (var attempt = 0; attempt < 2; attempt++) {
      try {
        rec = await findRecordId(sku, whId);
        break;
      } catch (e) {
        if (String(e.message) === 'RATE_LIMIT' && attempt === 0) {
          await sleep(1500);
          continue;
        }
        throw e;
      }
    }
    if (!rec) throw new Error('仓库清单里没有 SKU ' + sku);

    return saveStock(rec.id, newStock);
  }

  // ============ 同一 SKU 的多行同步 ============
  //
  // 【要解决的问题】
  //   一个订单里可能有多行商品是同一个 SKU（拆行、合并下单、多件分批），
  //   页面上会渲染出多个「可用库存」格子。库存是仓库级的、按 SKU 存一份，
  //   所以改一行的数字，其他行的数字必须跟着变 —— 否则用户会看到
  //   「同一个 SKU 三行显示三个不同库存」的矛盾状态，极易误判。
  //
  // 【为什么用注册表而不是重新扫 DOM】
  //   每个输入框的 curVal 是 injectEditor 内部的闭包变量，
  //   外面读不到也改不了。重新扫 DOM 只能改显示文本，
  //   闭包里的 curVal 还是旧值 —— 用户随后在那一行回车，
  //   就会把旧值当成"未变化"或提交错误的对比基准。
  //   所以注册每个编辑器的读写回调，同步时一并更新。
  var editorsBySku = {};

  function registerEditor(sku, api) {
    if (!sku) return;
    (editorsBySku[sku] = editorsBySku[sku] || []).push(api);
  }

  /** 把某个 SKU 的新库存在页面上所有行同步显示 */
  function syncSkuDisplay(sku, newVal) {
    var list = editorsBySku[sku] || [];
    var n = 0;
    // 【清理已失效的编辑器】
    //   vxe-table 虚拟滚动会整块重建单元格，旧的 input 已从 DOM 移除。
    //   留着它们会越积越多，同步时白白遍历，甚至改到已废弃的节点上。
    editorsBySku[sku] = list = list.filter(function (ed) {
      try {
        return ed.isAlive ? ed.isAlive() : true;
      } catch (e) {
        return false;
      }
    });
    list.forEach(function (ed) {
      try {
        // 用户正在这一行打字：不覆盖，等他提交自己的值
        if (ed.isEditing && ed.isEditing()) return;
        if (ed.setValue) ed.setValue(newVal);
        n += 1;
      } catch (e) {}
    });
    return n;
  }

  // ============ 工具：给 input 赋值并同步 value 特性 ============
  //
  // 【为什么要同时设 value 特性和属性】
  //   input.value 是"当前值"，value 特性（attribute）是"初始值"。
  //   vxe-table 重渲染时用 innerHTML 序列化再还原，序列化只保留特性，
  //   不保留当前值 —— 结果输入框变成空字符串。
  //   两个都设上，重渲染兜底时至少能恢复到最近一次的值。
  function setInputVal(input, val) {
    var s = String(val);
    input.value = s;
    input.setAttribute('value', s);
  }

  // ============ 从 .order-sku 解析 SKU ============
  function readSkuOf(skuEl) {
    var attr = skuEl.querySelector('.order-sku__attr');
    if (attr) {
      var lines = Array.prototype.map.call(attr.children, function (c) {
        return (c.textContent || '').replace(/\s+/g, ' ').trim();
      });
      for (var i = 0; i < lines.length; i++) {
        var low = lines[i].toLowerCase();
        if (low.indexOf('productskuid') === 0) {
          var v = lines[i].split(/[：:]/).slice(1).join(':').trim();
          if (v) return v;
        }
      }
    }
    // 兜底：商品名链接就是 SKU
    var nameEl = skuEl.querySelector('.order-sku__name');
    return nameEl ? (nameEl.textContent || '').trim() : '';
  }

  // ============ 注入可编辑输入框 ============
  function injectEditor(invEl, sku) {
    if (!invEl || invEl.querySelector('[' + MARK + ']')) return false;

    // 库存数字所在的 span
    var numEl = invEl.querySelector('span.f-red') || invEl.querySelectorAll('span')[1];
    var curText = numEl ? (numEl.textContent || '').trim() : '';
    var curVal = parseInt(curText, 10);
    if (isNaN(curVal)) curVal = 0;

    var input = document.createElement('input');
    input.setAttribute(MARK, '1');
    input.type = 'number';
    input.min = '0';
    // 【重要】curVal 只取页面上的真实库存，绝不能被 pendingValues 覆盖。
    //   踩过的坑：重建时把 remembered 写进 curVal，"已落库值"的基准就被污染了，
    //   用户按 Esc 想撤回，结果停在输入到一半的数字上，而不是真实库存。
    //   remembered 只用于"显示"，见下面的 setInputVal。
    var remembered = pendingValues[sku];
    var showVal = curVal;
    if (remembered !== undefined) {
      var rn = parseInt(remembered, 10);
      if (!isNaN(rn)) showVal = rn;   // 只影响显示，不改 curVal
    }
    setInputVal(input, showVal);
    input.style.cssText = [
      'width:60px',
      'height:20px',
      'margin-left:4px',
      'padding:0 4px',
      'border:1px solid #d9dde3',
      'border-radius:3px',
      'font-size:12px',
      'line-height:18px',
      'color:#0a7f3f',
      'font-weight:600',
      'vertical-align:middle',
      'background:#fff',
    ].join(';');
    input.title = '修改后按回车保存到「仓库清单」';

    var status = document.createElement('span');
    status.setAttribute(MARK, '1');
    status.style.cssText = 'margin-left:6px;font-size:11px;';
    status.textContent = '';

    /** 这一行当前真实（已落库）的值 */
    function getCommitted() {
      return curVal;
    }

    /** 把这一行显示的值改成 val（不触发提交） */
    function setValue(val) {
      var n = parseInt(val, 10);
      if (isNaN(n)) n = 0;
      curVal = n;
      previewState = null;
      setInputVal(input, n);
      input.style.color = '#0a7f3f';
      if (numEl) {
        numEl.textContent = String(n);
        numEl.setAttribute('title', String(n));
      }
      // 清掉预览期的「待同步」，否则落库后还挂着旧提示
      if (status.textContent === '待同步') status.textContent = '';
    }

    // 预览态：别的行正在输入，本行显示"待同步"的值，但还没落库
    var previewState = null;
    // 【关键】用户是否在本行真正输入过
    //   preview 也会改 input.value，如果只看"值变了就提交"，
    //   被动同步进来的值会被当成用户输入提交掉，造成同 SKU 多行互相覆盖。
    var userDirty = false;

    /** 显示别处输入的值（预览），不改基准 curVal，不提交 */
    function preview(val) {
      // 本行用户正在打字：不要覆盖
      if (document.activeElement === input) return;
      var n = parseInt(val, 10);
      if (isNaN(n)) return;
      // 记下预览前的值，便于撤回
      if (previewState === null) previewState = { shown: curVal };
      setInputVal(input, n);
      input.style.color = '#1a5fa8';   // 蓝色 = 待同步，区别于已落库的绿色
      // 【绝不改 numEl】那可能是页面的库存数字。
      //   踩过的坑：preview 改了 f-red 的文本，表格重绘时页面 HTML 里
      //   就带着这个预览值，重新注入时被当成"真实库存"读回来，
      //   于是 curVal 被污染，用户按 Esc 也回不到真实值。
      status.style.color = '#1a5fa8';
      status.textContent = '待同步';
    }

    /** 撤回预览，恢复成已落库的值 */
    function revertPreview() {
      if (previewState === null) return;
      previewState = null;
      setInputVal(input, curVal);
      input.style.color = '#0a7f3f';
      if (numEl) numEl.textContent = String(curVal);
      if (status.textContent === '待同步') status.textContent = '';
    }

    /** 保存动作 */
    var saving = false;
    async function commit() {
      // 【防重入】input.disabled = true 会让输入框失焦，
      // 进而触发 blur 处理器再次调用 commit，导致同一笔保存提交两次。
      if (saving) return;
      var v = parseInt(input.value, 10);
      if (isNaN(v) || v < 0) {
        status.style.color = '#d4380d';
        status.textContent = '请输入非负整数';
        return;
      }
      if (v === curVal) {
        previewState = null;
        userDirty = false;
        // 没有实际变化 → 其他行挂着的「待同步」也得撤掉，
        // 否则会一直停在蓝色预览态，看着像未完成的操作
        revertOthers(sku);
        status.style.color = '#999';
        status.textContent = '未变化';
        setTimeout(function () { status.textContent = ''; }, 1500);
        return;
      }
      saving = true;
      input.disabled = true;
      status.style.color = '#666';
      status.textContent = '保存中…';
      try {
        var r = await updateStock(sku, v);
        curVal = Number(r.now);
        previewState = null;
        userDirty = false;   // 已落库，本次输入不再是"脏"的
        input.style.color = '#0a7f3f';
        if (numEl) {
          numEl.textContent = String(r.now);
          numEl.setAttribute('title', String(r.now));
        }
        rememberValue(sku, null);   // 已落库，清掉待提交值

        // 【关键】同一 SKU 的其他行同步成新值
        //   库存是仓库级、按 SKU 存一份，其他行必须跟着变，
        //   否则会出现「同一 SKU 三行显示三个不同库存」的矛盾状态。
        var n = syncSkuDisplay(sku, r.now);

        status.style.color = '#0a7f3f';
        status.textContent = n > 1 ? '已保存 ✓ 已同步 ' + (n - 1) + ' 行' : '已保存 ✓';
        setTimeout(function () { status.textContent = ''; }, 2000);
        // 给其他行一个轻提示，让用户知道它们为什么变了
        flashOthers(sku);
      } catch (e) {
        status.style.color = '#d4380d';
        status.textContent = '失败：' + String(e.message || e).slice(0, 40);
        setInputVal(input, curVal);
        input.style.color = '#0a7f3f';
        previewState = null;
        userDirty = false;
        // 【关键】保存失败后必须撤回其他行的预览
        //   踩过的坑：本行已回滚成旧值，但同 SKU 其他行还停在
        //   蓝色「待同步」的新值上 —— 页面变成「一行旧值 + 几行新值」，
        //   比不显示同步更误导用户。失败即全部回到已落库值。
        revertOthers(sku);
        rememberValue(sku, null);
      } finally {
        input.disabled = false;
        saving = false;
      }
    }

    /** 让同一 SKU 的其他行预览这个新值（只改显示，不提交） */
    function previewOthers(changedSku, val) {
      var list = editorsBySku[changedSku] || [];
      list.forEach(function (ed) {
        if (ed === selfEditor) return;
        if (ed.preview) ed.preview(val);
      });
    }

    /** 撤回其他行的预览 */
    function revertOthers(changedSku) {
      var list = editorsBySku[changedSku] || [];
      list.forEach(function (ed) {
        if (ed === selfEditor) return;
        if (ed.revertPreview) ed.revertPreview();
      });
    }

    /** 给同一 SKU 的其他行闪一下「已同步」 */
    function flashOthers(changedSku) {
      var list = editorsBySku[changedSku] || [];
      list.forEach(function (ed) {
        if (ed === selfEditor) return;
        if (ed.flash) ed.flash();
      });
    }

    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        commit();
      } else if (e.key === 'Escape') {
        setInputVal(input, curVal);
        input.style.color = '#0a7f3f';
        rememberValue(sku, null);
        revertOthers(sku);        // 其他行撤回预览
        input.blur();
      }
    });

    // 【输入时实时同步显示】
    //   敲数字的当下，就把同一个 SKU 的其他行也显示成这个值（蓝色「待同步」），
    //   但只改显示、不提交。按回车时才真正落库，落库后全部变绿。
    input.addEventListener('input', function () {
      var v = parseInt(input.value, 10);
      if (isNaN(v) || v < 0) return;
      // 用户亲手输入，标记为脏
      userDirty = true;
      // 【关键】把 value 特性也同步掉。
      //   用户手动输入只改"当前值"，不改 value 特性（特性停留在初始值）。
      //   vxe-table 重绘时用 innerHTML 序列化，只保留特性 ——
      //   不同步的话，表格一重绘输入框就退回初始库存数字，
      //   用户敲到一半的内容白丢。
      input.setAttribute('value', String(v));
      if (v !== curVal) rememberValue(sku, input.value);
      previewOthers(sku, v);
    });

    input.addEventListener('blur', function () {
      var v = parseInt(input.value, 10);
      var dirty = userDirty;
      if (!dirty) {
        userDirty = false;
        rememberValue(sku, null);
        revertOthers(sku);
        return;
      }
      // 【延迟一拍再判断是否该提交】
      //   vxe-table 重绘时会 removeChild 掉整个单元格，被移除的聚焦元素
      //   会触发 blur —— 但实测 Chrome 里 blur 回调执行时
      //   input.isConnected 仍然是 true（节点尚未真正脱离），
      //   直接判断会误判成"用户失焦"，把用户敲了一半的数字写进库存。
      //   所以延后 120ms（比表格重建的间隔长）再检查一次：
      //   节点已消失 → 是重绘导致的 blur，不提交，等恢复；
      //   节点还在 → 真失焦，正常提交。
      setTimeout(function () {
        if (!input.isConnected) return;   // 节点已销毁 → 重绘，不提交
        if (isNaN(v) || v === curVal) {
          userDirty = false;
          rememberValue(sku, null);
          revertOthers(sku);
          return;
        }
        commit();
      }, 120);
    });

    // 插到数字后面
    if (numEl && numEl.parentNode) {
      numEl.parentNode.insertBefore(input, numEl.nextSibling);
      numEl.parentNode.insertBefore(status, input.nextSibling);
    } else {
      invEl.appendChild(input);
      invEl.appendChild(status);
    }

    // 注册到 SKU 索引，供其他行同步时回调
    var selfEditor = {
      setValue: setValue,
      preview: preview,
      revertPreview: revertPreview,
      getCommitted: getCommitted,
      /** 是否正在被用户编辑（有焦点） */
      isEditing: function () {
        return document.activeElement === input;
      },
      /** 节点是否还在文档里（vxe-table 重建会把旧节点踢出文档） */
      isAlive: function () {
        return input.isConnected;
      },
      /** 被其他行的保存连带更新时，给个轻提示 */
      flash: function () {
        if (document.activeElement === input) return;
        var old = status.textContent;
        status.style.color = '#1a5fa8';
        status.textContent = '已同步';
        setTimeout(function () {
          if (status.textContent === '已同步') status.textContent = old;
        }, 1800);
      },
    };
    registerEditor(sku, selfEditor);
    // 【关键标记】内存属性，不参与 innerHTML 序列化。
    //   renderAll 靠它区分"真正活着、监听器完好"的输入框
    //   和"innerHTML 重建出来的僵尸节点"（有样式有属性，但监听器全丢）。
    input.__xiongBound = true;
    status.__xiongBound = true;

    return true;
  }

  // ============ 扫描全页 ============
  function renderAll() {
    var items = document.querySelectorAll('.order-sku');
    var injected = 0;
    for (var i = 0; i < items.length; i++) {
      var skuEl = items[i];
      var invEl = skuEl.querySelector('.order-sku__inventory');
      if (!invEl) continue;

      var existing = invEl.querySelector('input[' + MARK + ']');
      if (existing) {
        // 【识别"僵尸"输入框】
        //   vxe-table 重绘时用 innerHTML 序列化再还原：标记属性会保留，
        //   但**事件监听器全丢了** —— 输入框看着在，敲字却毫无反应。
        //   用 JS 属性 __xiongBound 区分：它是内存属性，不参与序列化，
        //   重建后的新节点一定没有它，据此判断是僵尸节点。
        if (!existing.__xiongBound) {
          existing.remove();
          // 顺手清掉可能残留的状态文字
          var st = invEl.querySelector('span[' + MARK + ']');
          if (st && !st.__xiongBound) st.remove();
        } else {
          // 真正活着：只修复可能被清空的值
          if (String(existing.value || '').trim() === '') {
            var restore = existing.getAttribute('value');
            if (restore === null || String(restore).trim() === '') {
              var redEl = invEl.querySelector('span.f-red') || invEl.querySelectorAll('span')[1];
              restore = redEl ? String(redEl.textContent || '').trim() : '0';
            }
            var skuR = readSkuOf(skuEl);
            var pend = skuR ? pendingValues[skuR] : undefined;
            setInputVal(existing, pend !== undefined ? pend : restore);
            injected += 1;
          }
          continue;
        }
      }

      var sku = readSkuOf(skuEl);
      if (!sku) continue;
      if (injectEditor(invEl, sku)) injected++;
    }
    return injected;
  }

  // ============ 启动 ============
  var timer = null;
  function scheduleScan() {
    if (timer) return;
    timer = setTimeout(function () {
      timer = null;
      renderAll();
    }, 600);
  }

  // ============ 全局拦截：防止点击输入框后订单行跳转 ============
  //
  // 【为什么要挂在 document 捕获阶段】
  //   店小秘订单表格用的是 vxe-table（虚拟滚动）。实测点输入框会跳到订单详情页：
  //   表格行（tr.vxe-body--row）上挂了点击/选中处理，
  //   事件从 input 冒泡上去就被它接住了。
  //   在 input 自己身上 stopPropagation 不够稳 —— vxe-table 重渲染会换掉
  //   整个单元格 DOM，监听随之丢失，点击正好落在换新后的行上。
  //   所以改在 document 的捕获阶段（最外层、最先执行）判断：
  //   只要事件目标是我们的输入框，就在此截断，不让它继续往下传。
  //   注意不调 preventDefault —— 那会阻止输入框获得焦点。
  var GUARD_EVENTS = ['mousedown', 'mouseup', 'click', 'dblclick', 'pointerdown', 'pointerup'];
  GUARD_EVENTS.forEach(function (type) {
    document.addEventListener(
      type,
      function (e) {
        var t = e.target;
        if (!t) return;
        // 命中自己注入的元素（输入框或状态文字）
        var hit =
          (t.nodeType === 1 && t.closest && t.closest('[' + MARK + ']')) ||
          (t.parentElement && t.parentElement.closest &&
            t.parentElement.closest('[' + MARK + ']'));
        if (!hit) return;
        // 只截断传播，保留默认行为（否则输不了字、点不进去）
        e.stopPropagation();
        e.stopImmediatePropagation();
      },
      true, // capture：抢在 vxe-table 的处理之前
    );
  });

  // ============ 重渲染时保住用户正在输入的值 ============
  // vxe-table 滚动/翻页会重建单元格，注入的 input 会消失。
  // 记下「SKU → 用户输入的值」，重建后恢复，避免输一半被清空。
  var pendingValues = {};

  function rememberValue(sku, val) {
    if (!sku) return;
    // 传 null 表示"清除待提交值"（提交成功或用户取消后调用）
    if (val === null || val === undefined) {
      delete pendingValues[sku];
      return;
    }
    // 与空串等价的值也当作清除，避免留个没意义的记录
    if (String(val).trim() === '') {
      delete pendingValues[sku];
      return;
    }
    pendingValues[sku] = val;
  }

  function boot() {
    renderAll();
    // 订单页是 SPA，翻页/筛选会重建 DOM，用 MutationObserver 增量补回
    var obs = new MutationObserver(function () { scheduleScan(); });
    obs.observe(document.body, { childList: true, subtree: true });
    // 兜底轮询：某些重渲染可能不触发 MutationObserver
    setInterval(renderAll, 4000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }

  console.log('[店小秘库存编辑] 已注入，可用库存处可直接修改');
})();
