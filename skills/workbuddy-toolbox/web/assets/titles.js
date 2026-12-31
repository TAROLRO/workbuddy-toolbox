/* WorkBuddy 工具箱 · 命名与整理（titles.js）
 * 生产前端模块：所有数据与写操作均经 window.WBTBridge.postAction 调真实后端。
 * 命名空间：window.WBTTitles
 */
(function () {
  "use strict";

  var LS_POL_KEY = "wbt-title-current-pol";
  var SS_RETURN_KEY = "wbt-title-wizard-return";
  var SS_FROM_TITLES = "wbt-title-mig-return";

  var BLOCK_TYPES_FALLBACK = [
    { t: "date", label: "日期", hint: "如 12-29" },
    { t: "time", label: "时间", hint: "如 08:00" },
    { t: "slot", label: "星期/时段", hint: "如 周一早" },
    { t: "project", label: "项目名", hint: "如 工具箱" },
    { t: "family", label: "主题组名", hint: "如 签到插件" },
    { t: "summary", label: "内容概括", hint: "AI 读内容总结的主题" },
    { t: "seq", label: "分支序号", hint: "如 分支2" },
    { t: "status", label: "完成状态", hint: "已完成 / 进行中" },
    { t: "result", label: "执行结果", hint: "如 已领3张" },
    { t: "text", label: "固定文字", hint: "自己写几个字" }
  ];
  var SEP_CHARS = ["｜", "·", " - ", " "];

  var DEFAULT_GROUP_ID = "grp-57b81d65c5e2";

  var S = {
    inited: false,
    mode: "simple",
    policies: [],
    currentDefaultId: "",
    policyId: "",
    workPolicy: null,
    templates: { all: [], builtin: [], custom: [], block_types: BLOCK_TYPES_FALLBACK },
    models: [],
    modelsLoaded: false,
    modelsReadAt: "",
    groupOptions: [],
    groupScope: null,
    showSyncDetail: false,
    migCardDetailOpen: false,
    preview: { items: [], skipped: [], stats: {}, replica_preview: null, group_scope: null },
    effModels: null,
    previewSeq: 0,
    previewLoading: false,
    selected: new Set(),
    knownItemMap: {},
    draftEdits: {},
    forceIds: [],
    homeFilter: "policy",
    searchQ: "",
    skippedOpen: false,
    batches: [],
    historyExpanded: false,
    autoMaster: { enabled: false, effective_enabled: false, loaded: false, busy: false, prereq: null },
    pendingAutoTidyOn: false,
    pendingFocusSid: "",
    syncState: { enabled: false, target_uids: [], target_labels: [], scope_label: "", bound_accounts: [], can_enable: false, reason: "" },
    autoChannelReady: false,
    lastHandledSidsParam: null,
    lastHandledOpenPol: false,
    migDirty: false,
    migDraftUids: [],
    migDraftEnabled: false,
    migHighlightTimer: null,
    runTasks: {},       // plan_id -> task context（后台轮询、进度胶囊）
    polTilesSampleMap: {}
  };

  // 策略管理弹窗私有状态
  var PM = {
    open: false,
    view: "list",
    draft: null,
    editId: null,
    step: 1,
    confirmDeleteId: null,
    tplDraft: null,
    tplReturnTo: "wizard",
    sampleShift: 0,
    step2Samples: [],
    step2Offset: 0,
    step2Loading: false,
    effNote: "",
    estimate: "",
    returnFromPro: false
  };

  // 一键整理弹窗当前展示状态（非轮询状态本身）
  var TIDY_VIEW = { planId: null, prompt: "", autoReady: false, initing: false, channelErr: "", copyOk: false, closed: false };
  var tidyPlanSeq = 0;
  var tidyPlanCreating = false;
  var tidyCreateBtns = [];
  var batchWatchTimer = null;
  var batchWatchSeq = 0;

  function unlockTidyCreating() {
    tidyPlanCreating = false;
    (tidyCreateBtns || []).forEach(function (b) { if (b) b.disabled = false; });
    tidyCreateBtns = [];
  }

  function $(sel, root) { return (root || document).querySelector(sel); }
  function $$(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }
  function clone(x) { return x == null ? x : JSON.parse(JSON.stringify(x)); }
  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function debounce(fn, ms) {
    var t = null;
    return function () {
      var args = arguments, self = this;
      clearTimeout(t);
      t = setTimeout(function () { fn.apply(self, args); }, ms);
    };
  }

  function bridge() { return window.WBTBridge || {}; }
  function toast(text, kind) {
    var b = bridge();
    if (b && typeof b.showToast === "function") { b.showToast(String(text || ""), kind || "ok"); return; }
    try { console.log("[WBTTitles]", kind || "info", text); } catch (e) {}
  }
  function errMsg(res, fallback) {
    if (res && res.error && res.error.message) return String(res.error.message);
    if (res && res.report) return String(res.report);
    return fallback || "操作没有成功，请稍后重试。";
  }
  function post(payload) {
    var b = bridge();
    if (!b || typeof b.postAction !== "function") {
      return Promise.resolve({ ok: false, error: { code: "NO_BRIDGE", message: "工具箱桥接尚未就绪，请刷新页面重试。" } });
    }
    return Promise.resolve()
      .then(function () { return b.postAction(payload); })
      .then(function (res) {
        if (!res || typeof res !== "object") return { ok: false, error: { message: "服务返回为空，请稍后重试。" } };
        return res;
      })
      .catch(function (e) {
        return { ok: false, error: { code: "NET", message: "网络请求失败：" + (e && e.message ? e.message : e) } };
      });
  }
  function enhance(root) {
    var b = bridge();
    if (b && typeof b.enhanceSelectsIn === "function" && root) {
      try { b.enhanceSelectsIn(root); } catch (e) {}
    }
  }
  function copyText(text) {
    var b = bridge();
    if (b && typeof b.copyText === "function") {
      return Promise.resolve(b.copyText(text)).then(function (ok) { return ok !== false; }).catch(function () { return false; });
    }
    return Promise.resolve(false);
  }

  function lsGetPolId() {
    try {
      var v = localStorage.getItem(LS_POL_KEY) || "";
      if (v && v.charAt(0) === '"') { try { v = JSON.parse(v); } catch (e) {} }
      return v || "";
    } catch (e) { return ""; }
  }
  function lsSetPolId(id) {
    try { localStorage.setItem(LS_POL_KEY, String(id || "")); } catch (e) {}
  }

  // ---------- 策略字段与文案（snake_case 唯一规范） ----------
  var STYLE_IDS = ["clean", "action", "plain", "minimal", "detail", "lively"];
  var STYLE_OPTS = [
    { id: "clean", name: "简洁清晰", desc: "自然短语，好读不啰嗦", hint: "如：签到与定时排障", prompt: "简洁清晰（自然短名词/动宾短语，4~12字，去掉「帮我」「关于」等客套词）" },
    { id: "action", name: "动作结果", desc: "突出做了什么、解决了啥", hint: "如：修复切号401", prompt: "动作结果导向（优先「动词+对象」或「动作+结果」，如「修复切号401」「联调比价脚本」）" },
    { id: "plain", name: "直白记事", desc: "大白话说清这件事本身", hint: "如：排查签到定时问题", prompt: "直白记事（用直白大白话说明事情本身，少用抽象术语）" },
    { id: "minimal", name: "极简短语", desc: "只留核心词，越短越好", hint: "如：签到排障", prompt: "极简短语（只留最核心2~4个词，总长4~8字，删掉可省修饰词）" },
    { id: "detail", name: "信息完整", desc: "保留对象场景与细节", hint: "如：签到接口联调与排障", prompt: "信息完整（保留对象、场景与关键约束，8~18字，不加句号）" },
    { id: "lively", name: "自然口语", desc: "像随手起的名字好懂", hint: "如：签到怎么排障", prompt: "自然口语（像人随手起的名字一样好懂，不用公文腔）" }
  ];
  function stylePromptText(st) {
    var hit = STYLE_OPTS.filter(function (x) { return x.id === st; })[0];
    return hit ? hit.prompt : STYLE_OPTS[0].prompt;
  }
  var LAYOUT_OPTS = [
    { label: "日期在前", tpl: "t-date-topic" },
    { label: "内容在前", tpl: "t-topic-first" },
    { label: "项目在前", tpl: "t-proj-date" },
    { label: "日期 + 项目", tpl: "t-date-proj-topic" },
    { label: "组名在前", tpl: "t-family-topic" },
    { label: "状态在前", tpl: "t-status-summary" },
    { label: "精确到时分", tpl: "t-precise" },
    { label: "只要内容", tpl: "t-short" }
  ];
  function normalizePolicy(p) {
    var o = Object.assign({}, p || {});
    // 全账号共享不是独立范围类型：旧 group 归一为普通范围「当前账号的全部对话」
    var sc = o.scope === "group" ? "all" : (o.scope || "smart");
    o.scope = ["smart", "project", "family", "auto", "all"].indexOf(sc) >= 0 ? sc : "smart";
    o.project = o.project || "";
    o.family_group = o.family_group || "";
    o.family_root_sid = o.family_root_sid || "";
    o.group_id = o.group_id || "";
    o.protect_manual = o.protect_manual !== false;
    o.skip_empty = o.skip_empty !== false;
    o.tpl_id = o.tpl_id || "t-date-topic";
    o.custom_blocks = o.custom_blocks || null;
    o.sep_override = o.sep_override || "";
    o.style = STYLE_IDS.indexOf(o.style) >= 0 ? o.style : "clean";
    o.max_len = Number(o.max_len || 28);
    o.rule_only = !!o.rule_only;
    o.model_ids = Array.isArray(o.model_ids) ? o.model_ids.slice() : [];
    o.cost_cap = o.cost_cap || "free";
    o.fallback = o.fallback || "auto";
    o.cloud_result = !!o.cloud_result;
    // 仅预置全账号共享策略（id=pol-sync-demo）允许勾选「全部账号同步命名」；普通策略强制只改本机
    o.sync_all_accounts = (o.id === "pol-sync-demo") && !!o.sync_all_accounts;
    o.group_id = (o.id === "pol-sync-demo") ? (o.group_id || DEFAULT_GROUP_ID) : "";
    o.replica_manual = o.replica_manual || "keep";
    return o;
  }

  function builtinPresetList() {
    return [
      { id: "pol-daily", name: "日常省心整理", builtin: true, scope: "smart", tpl_id: "t-date-topic", max_len: 28, model_ids: ["hy4.1-flash", "glm-5.3-flash"], cost_cap: "free", rule_only: false },
      { id: "pol-fork-only", name: "只整理分支乱名字", builtin: true, scope: "family", tpl_id: "t-family", max_len: 30, model_ids: ["hy4.1-flash", "glm-5.3-flash"], cost_cap: "free", rule_only: false },
      { id: "pol-bracket", name: "【项目】括号归档风", builtin: true, scope: "project", project: "workbuddy-toolbox", tpl_id: "t-bracket", max_len: 32, model_ids: ["hy4.1-flash", "glm-5.3-flash"], cost_cap: "free", rule_only: false },
      { id: "pol-auto", name: "自动任务打卡命名", builtin: true, scope: "auto", tpl_id: "t-auto-log", max_len: 30, model_ids: [], cost_cap: "free", rule_only: true },
      { id: "pol-short", name: "极简内容短标题", builtin: true, scope: "smart", tpl_id: "t-short", max_len: 22, model_ids: ["hy4.1-flash", "glm-5.3-flash"], cost_cap: "free", rule_only: false },
      { id: "pol-topic-first", name: "内容在前方便搜", builtin: true, scope: "all", tpl_id: "t-topic-first", max_len: 28, model_ids: ["hy4.1-flash", "glm-5.3-flash"], cost_cap: "free", rule_only: false }
    ].map(normalizePolicy);
  }

  function activePolicy() {
    var p = S.policies.filter(function (x) { return x.id === S.policyId; })[0];
    return p || S.policies[0] || normalizePolicy({ name: "日常省心整理" });
  }
  function curWorkPolicy() {
    if (!S.workPolicy) S.workPolicy = normalizePolicy(clone(activePolicy()));
    return S.workPolicy;
  }
  function tplById(id) {
    return S.templates.all.filter(function (t) { return t.id === id; })[0] || S.templates.all[0] || null;
  }
  function costCapText(c) {
    return { free: "只用免费", "0.10": "最高 0.10x", "0.15": "最高 0.15x", any: "不限成本" }[c] || c || "只用免费";
  }
  function scopeSummaryPlain(p) {
    var m = {
      smart: "自动挑带 (1) 的分支和同名任务",
      project: "「" + (p.project || "指定项目") + "」里的对话",
      family: "一组主对话和它的分支",
      auto: "自动任务的同名对话",
      all: "当前账号的全部对话"
    };
    return m[p.scope] || m.smart;
  }

  function isSharedSyncPol(p) { return !!(p && p.id === "pol-sync-demo"); }
  function groupSyncOn(p) { return isSharedSyncPol(p) && !!p.sync_all_accounts; }
  function masterSyncOn() {
    if (S.autoMaster && S.autoMaster.loaded) return !!S.autoMaster.effective_enabled;
    return !!(S.syncState && S.syncState.enabled);
  }
  function groupNameOf(gid) {
    var g = (S.groupOptions || []).filter(function (x) { return x.group_id === gid; })[0];
    return g ? g.name : "";
  }
  function modelSummaryPlain(p, eff) {
    if (p.rule_only) return "纯规则拼名字（0 积分）";
    var e = eff || localEffectiveModels(p);
    if (e.chain && e.chain.length) {
      var c0 = e.chain[0];
      return "首选「" + c0.name + "」（" + (c0.rate === 0 ? "免费" : (c0.rate_text || c0.rateText || "")) + (c0.auto_sub ? " · 自动替补" : "") + "）" +
        (e.chain.length > 1 ? "，另有 " + (e.chain.length - 1) + " 个备选" : "");
    }
    return "未配可用模型（建议重新勾选或纯规则）";
  }
  function capValue(cap) { return cap === "free" ? 0 : (cap === "0.10" ? 0.10 : (cap === "0.15" ? 0.15 : 999)); }
  function localEffectiveModels(pol) {
    var p = normalizePolicy(pol);
    if (p.rule_only) return { rule_only: true, chain: [], notes: [] };
    var cap = capValue(p.cost_cap), chain = [], notes = [];
    p.model_ids.forEach(function (id) {
      var m = S.models.filter(function (x) { return x.id === id; })[0];
      if (m && Number(m.rate || 0) <= cap + 1e-9) {
        chain.push({ id: m.id, name: m.name, rate: Number(m.rate || 0), rate_text: m.rate_text || "", auto_sub: false });
      }
    });
    if (!chain.length) {
      if (p.fallback === "auto") {
        var pool = S.models.filter(function (m) { return Number(m.rate || 0) <= cap + 1e-9; })
          .sort(function (a, b) { return Number(a.rate || 0) - Number(b.rate || 0); });
        if (pool.length) {
          chain.push({ id: pool[0].id, name: pool[0].name, rate: Number(pool[0].rate || 0), rate_text: pool[0].rate_text || "", auto_sub: true });
          notes.push("已自动换用当前预算内最便宜的「" + pool[0].name + "」。");
        } else notes.push("当前成本上限内没有可用模型，请放宽上限或勾选「不用模型」。");
      } else notes.push("已勾模型超预算或不可用，按设置先停下来问你。");
    }
    return { rule_only: false, chain: chain, notes: notes };
  }

  // 模型下拉框胶囊 HTML（第 3 步与专业模式共用）
  function modelChipsHtml(p) {
    if (p.rule_only) return '<span class="wbt-mp-chip">纯规则拼名字 · 不用模型</span>';
    var sel = (p.model_ids || []).map(function (id) { return S.models.filter(function (m) { return m.id === id; })[0]; }).filter(Boolean);
    if (!sel.length) return '<span class="wbt-muted-xs">还没勾选模型，点这里去选</span>';
    return sel.slice(0, 2).map(function (m) {
      return '<span class="wbt-mp-chip">' + esc(m.name) + (m.free || Number(m.rate) === 0 ? " · 免费" : " · " + esc(m.rate_text || "")) + '</span>';
    }).join("") + (sel.length > 2 ? '<span class="wbt-mp-more">+' + (sel.length - 2) + ' 个</span>' : "");
  }

  // ---------- 自绘可见滚动条轨道 ----------
  function attachTrack(el) {
    if (!el || !el.parentNode) return;
    el.classList.add("wbt-scroll");
    if (!el.__wbtTracked) {
      el.__wbtTracked = true;
      var wrap = document.createElement("div");
      wrap.className = "wbt-vwrap";
      el.parentNode.insertBefore(wrap, el);
      wrap.appendChild(el);
      var rail = document.createElement("div");
      rail.className = "wbt-vrail";
      var thumb = document.createElement("div");
      thumb.className = "wbt-vthumb";
      rail.appendChild(thumb);
      wrap.appendChild(rail);
      el.__wbtRail = rail;
      el.__wbtThumb = thumb;

      function update() {
        var ch = el.clientHeight || 0, sh = el.scrollHeight || 0;
        if (!ch) return;
        rail.style.top = "4px";
        rail.style.height = Math.max(24, ch - 8) + "px";
        if (sh <= ch + 2) {
          rail.style.opacity = "0";
          rail.style.pointerEvents = "none";
          return;
        }
        rail.style.opacity = "1";
        rail.style.pointerEvents = "auto";
        var railH = ch - 8;
        var th = Math.max(26, Math.min(railH, railH * ch / sh));
        var maxT = Math.max(0, railH - th);
        var maxS = Math.max(1, sh - ch);
        thumb.style.height = Math.round(th) + "px";
        thumb.style.top = Math.round(maxT * (el.scrollTop / maxS)) + "px";
      }
      el.__wbtUpdateTrack = update;
      el.addEventListener("scroll", update, { passive: true });
      rail.addEventListener("mousedown", function (e) {
        if (e.target === thumb) return;
        e.preventDefault();
        var rect = rail.getBoundingClientRect();
        var railH = rect.height || 1;
        var th = thumb.offsetHeight || 30;
        var ratio = Math.max(0, Math.min(1, (e.clientY - rect.top - th / 2) / Math.max(1, railH - th)));
        var target = ratio * (el.scrollHeight - el.clientHeight);
        if (el.scrollTo) el.scrollTo({ top: target, behavior: "smooth" });
        else el.scrollTop = target;
      });
      thumb.addEventListener("mousedown", function (e) {
        e.preventDefault();
        e.stopPropagation();
        var startY = e.clientY, startTop = el.scrollTop;
        var railH = Math.max(24, el.clientHeight - 8);
        var maxT = Math.max(1, railH - thumb.offsetHeight);
        var maxS = Math.max(1, el.scrollHeight - el.clientHeight);
        function move(ev) {
          el.scrollTop = startTop + (ev.clientY - startY) * (maxS / maxT);
        }
        function up() {
          document.removeEventListener("mousemove", move, true);
          document.removeEventListener("mouseup", up, true);
        }
        document.addEventListener("mousemove", move, true);
        document.addEventListener("mouseup", up, true);
      });
      if (window.ResizeObserver) {
        try {
          var ro = new ResizeObserver(function () { update(); });
          ro.observe(el);
        } catch (e) {}
      }
    }
    requestAnimationFrame(function () { if (el.__wbtUpdateTrack) el.__wbtUpdateTrack(); });
  }

  // ---------- 弹窗骨架（模块自建 DOM，不碰 app.js 的 #modalMask） ----------
  function ensureModalLayers() {
    if (!document.getElementById("wbtPolMask")) {
      var d = document.createElement("div");
      d.innerHTML =
        '<div class="wbt-mask" id="wbtPolMask"><div class="wbt-dialog" id="wbtPolDialog" role="dialog" aria-modal="true"></div></div>' +
        '<div class="wbt-mask wbt-exec-mask" id="wbtExecMask"><div class="wbt-dialog wbt-exec-dialog" id="wbtExecDialog" role="dialog" aria-modal="true"></div></div>' +
        '<div class="wbt-mask wbt-sub-mask" id="wbtSubMask"><div class="wbt-dialog wbt-sub-dialog" id="wbtSubDialog" role="dialog" aria-modal="true"></div></div>' +
        '<div class="wbt-mask wbt-confirm-mask" id="wbtConfirmMask"><div class="wbt-dialog wbt-sub-dialog sm" id="wbtConfirmDialog" role="alertdialog" aria-modal="true"></div></div>' +
        '<div class="wbt-menu-pop" id="wbtMenuPop"></div>';
      while (d.firstChild) document.body.appendChild(d.firstChild);

      bindLayerBasics("wbtPolMask", "wbtPolDialog", closePolicyManager);
      bindLayerBasics("wbtExecMask", "wbtExecDialog", closeTidyModal);
      bindLayerBasics("wbtSubMask", "wbtSubDialog", closeSubModal);
      bindLayerBasics("wbtConfirmMask", "wbtConfirmDialog", function () { closeConfirm(false); });

      var menu = document.getElementById("wbtMenuPop");
      menu.addEventListener("mousedown", function (e) { e.stopPropagation(); });
      menu.addEventListener("click", function (e) {
        e.stopPropagation();
        var it = e.target.closest("[data-wt-menu-act]");
        if (!it) return;
        var act = it.getAttribute("data-wt-menu-act"), id = it.getAttribute("data-wt-pid");
        closeDotsMenu();
        if (act === "edit") startEditPolicy(id);
        else if (act === "delete") { PM.confirmDeleteId = id; if (PM.view !== "list") PM.view = "list"; renderPolicyManager(); }
      });

      document.addEventListener("mousedown", function (e) {
        var m = document.getElementById("wbtMenuPop");
        if (m && m.classList.contains("open") && !m.contains(e.target) && !e.target.closest("[data-wt-pol-dots]")) closeDotsMenu();
      }, true);
    }
  }

  function bindLayerBasics(maskId, boxId, closeFn) {
    var mask = document.getElementById(maskId), box = document.getElementById(boxId);
    mask.addEventListener("mousedown", function (e) { e.stopPropagation(); });
    mask.addEventListener("click", function (e) {
      e.stopPropagation();
      if (e.target === mask) { closeFn(); return; }
      if (maskId === "wbtSubMask" && e.target.closest("[data-wt-sub-close]")) { closeSubModal(); return; }
      var c = e.target.closest("[data-wt-close]");
      if (c) closeFn();
    });
    box.addEventListener("mousedown", function (e) { e.stopPropagation(); });
  }

  function setMainModalHtml(html) {
    ensureModalLayers();
    closeDotsMenu();
    var box = document.getElementById("wbtPolDialog");
    box.innerHTML = html;
    document.getElementById("wbtPolMask").classList.add("show");
    PM.open = true;
    enhance(box);
    if (window.WBTBridge) return box;
    return box;
  }

  function closePolicyManager() {
    closeDotsMenu();
    var m = document.getElementById("wbtPolMask");
    if (m) m.classList.remove("show");
    PM.open = false;
    PM.returnFromPro = false;
  }


  function resetSubModalStates() {
    if (typeof HIST_MODAL === "object" && HIST_MODAL) { HIST_MODAL.open = false; HIST_MODAL.focus = null; }
    if (typeof PICK === "object" && PICK) { PICK.open = false; PICK.seq = (PICK.seq || 0) + 1; }
  }
  function openSubModal(html, small) {
    ensureModalLayers();
    var oldBox = document.getElementById("wbtSubDialog");
    // 每次替换全新节点，避免上一次弹窗绑在 dialog 上的事件监听残留导致二次打开重复触发
    var box = oldBox.cloneNode(false);
    if (oldBox.parentNode) oldBox.parentNode.replaceChild(box, oldBox);
    box.className = "wbt-dialog wbt-sub-dialog" + (small ? " sm" : "");
    box.removeAttribute("data-wt-pick-modal");
    resetSubModalStates();
    box.innerHTML = html;
    document.getElementById("wbtSubMask").classList.add("show");
    enhance(box);
    box.querySelectorAll("[data-wt-sub-close]").forEach(function (b) {
      b.addEventListener("click", function () { closeSubModal(); });
    });
    return box;
  }
  function closeSubModal() {
    clearBatchWatch();
    var m = document.getElementById("wbtSubMask");
    if (m) m.classList.remove("show");
    var box = document.getElementById("wbtSubDialog");
    if (box) {
      box.className = "wbt-dialog wbt-sub-dialog";
      box.removeAttribute("data-wt-pick-modal");
    }
    resetSubModalStates();
  }

  var confirmResolver = null;
  function confirmSub(opts) {
    ensureModalLayers();
    closeSubModalIfConfirm();
    return new Promise(function (resolve) {
      confirmResolver = resolve;
      var box = document.getElementById("wbtConfirmDialog");
      box.innerHTML =
        '<div class="wbt-dlg-head"><div class="wbt-dlg-head-l"><h3>' + esc(opts.title || "确认操作？") + '</h3>' +
        (opts.sub ? '<p>' + esc(opts.sub) + '</p>' : '') + '</div>' +
        '<button type="button" class="icon-btn" data-wt-cf="0" aria-label="关闭">×</button></div>' +
        '<div class="wbt-dlg-body">' + (opts.html || ('<div class="wbt-callout">' + esc(opts.text || "") + '</div>')) + '</div>' +
        '<div class="wbt-dlg-foot"><span class="wbt-muted-xs">' + esc(opts.hint || "") + '</span><div class="wbt-foot-r">' +
          '<button type="button" class="btn ghost" data-wt-cf="0">取消</button>' +
          '<button type="button" class="btn ' + (opts.danger ? "" : "primary") + '" data-wt-cf="1"' + (opts.danger ? ' style="background:var(--danger);border-color:var(--danger);color:#fff"' : '') + '>' + esc(opts.okText || "确认") + '</button>' +
        '</div></div>';
      box.querySelectorAll("[data-wt-cf]").forEach(function (b) {
        b.addEventListener("click", function () { closeConfirm(b.getAttribute("data-wt-cf") === "1"); });
      });
      document.getElementById("wbtConfirmMask").classList.add("show");
    });
  }
  function closeSubModalIfConfirm() {}
  function closeConfirm(val) {
    var m = document.getElementById("wbtConfirmMask");
    if (m) m.classList.remove("show");
    if (confirmResolver) { var r = confirmResolver; confirmResolver = null; r(!!val); }
  }

  function headHtml(title, sub, rightHtml, closeKind) {
    return '<div class="wbt-dlg-head"><div class="wbt-dlg-head-l"><h3>' + esc(title) + '</h3>' +
      (sub ? '<p>' + sub + '</p>' : '') + '</div><div class="wbt-dlg-head-r">' +
      (rightHtml || '') +
      '<button type="button" class="icon-btn" ' + (closeKind === "sub" ? 'data-wt-sub-close="1"' : 'data-wt-close="1"') + ' aria-label="关闭">×</button>' +
      '</div></div>';
  }

  // ---------- 初始数据加载与生命周期 ----------
  function loadPolicyState() {
    return post({ action: "titles_policy_state" }).then(function (res) {
      if (!res || !res.ok) {
        if (res && res.error) toast("读取策略失败：" + errMsg(res), "err");
        return false;
      }
      S.policies = (res.policies || []).map(normalizePolicy);
      S.currentDefaultId = res.current_default_id || "";
      S.groupOptions = Array.isArray(res.group_options) ? res.group_options.slice() : [];
      var ms = res.migration_sync || res.mig_sync;
      if (ms && typeof ms.enabled === "boolean" && !S.syncState.enabled) {
        S.syncState = Object.assign({}, S.syncState, ms);
      }
      if (!S.policies.length) return true;
      var saved = lsGetPolId();
      var pick = (saved && S.policies.some(function (p) { return p.id === saved; })) ? saved
        : (S.currentDefaultId && S.policies.some(function (p) { return p.id === S.currentDefaultId; })) ? S.currentDefaultId
        : S.policies[0].id;
      if (!S.policyId || !S.policies.some(function (p) { return p.id === S.policyId; })) S.policyId = pick;
      if (!S.workPolicy || S.workPolicy.id !== S.policyId) S.workPolicy = clone(S.policies.filter(function (p) { return p.id === S.policyId; })[0] || S.policies[0]);
      lsSetPolId(S.policyId);
      return true;
    });
  }

  function loadTemplates() {
    return post({ action: "titles_template_state" }).then(function (res) {
      if (res && res.ok) {
        var all = res.all || [];
        S.templates = {
          all: all,
          builtin: res.builtin || all.filter(function (t) { return t.builtin; }),
          custom: res.custom || all.filter(function (t) { return !t.builtin; }),
          block_types: (res.block_types && res.block_types.length) ? res.block_types : BLOCK_TYPES_FALLBACK
        };
      }
      return res && res.ok;
    });
  }

  function loadModels(force) {
    return post({ action: "titles_models", refresh: !!force }).then(function (res) {
      if (res && res.ok) {
        S.models = res.models || [];
        S.modelsLoaded = true;
        S.modelsReadAt = res.read_at || "";
      }
      return res && res.ok;
    });
  }

  function loadSyncState() {
    return post({ action: "titles_sync_state" }).then(function (res) {
      if (res && res.ok) {
        S.syncState = res;
        if (!S.migDirty) {
          S.migDraftUids = (res.target_uids || []).slice();
          S.migDraftEnabled = !!res.enabled;
        }
        return true;
      }
      return false;
    });
  }

  function loadBatches() {
    return post({ action: "titles_batches", limit: 100, include_items: true }).then(function (res) {
      if (res && res.ok) {
        S.batches = realHistoryBatches(res.batches);
        renderHistoryCardOnly();
        return true;
      }
      return false;
    });
  }

  function loadAutoMaster() {
    return post({ action: "titles_auto_state" }).then(function (res) {
      if (res && res.ok) {
        S.autoMaster = {
          enabled: !!res.enabled,
          effective_enabled: !!res.effective_enabled,
          loaded: true,
          busy: !!(S.autoMaster && S.autoMaster.busy),
          prereq: res.prereq || null
        };
        return true;
      }
      return false;
    });
  }

  // 简洁主页只挂载自动命名/历史记录/进度胶囊卡，没有预览列表（cleanSubHtml 未挂载）；
  // 仅专业模式或页面上确有列表容器时才请求全量 titles_preview，省掉主页无意义的抽样 IO。
  function previewListVisible() {
    return S.mode === "pro" || !!document.getElementById("wbtHomeListBox") || !!document.getElementById("wbtProListBox");
  }

  function refreshPreview(mode) {
    if (!previewListVisible()) { S.previewLoading = false; return Promise.resolve(false); }
    var p = curWorkPolicy();
    var seq = ++S.previewSeq;
    S.previewLoading = true;
    var spec = { action: "titles_preview", policy: clone(p), home_filter: S.homeFilter, force_ids: S.forceIds.slice() };
    if (S.mode === "pro" && S.proUid) spec.policy.uid = S.proUid;
    return post(spec).then(function (res) {
      if (seq !== S.previewSeq) return false; // 防旧响应覆盖新响应
      S.previewLoading = false;
      if (!res || !res.ok) {
        toast("预览加载失败：" + errMsg(res), "err");
        renderPreviewListOnly();
        return false;
      }
      applyPreviewData(res, mode !== "reset");
      return true;
    });
  }

  function applyPreviewData(res, keepSelection) {
    S.preview = {
      items: res.items || [],
      skipped: res.skipped || [],
      stats: res.stats || {},
      replica_preview: res.replica_preview || null,
      group_scope: res.group_scope || null
    };
    S.groupScope = res.group_scope || null;
    if (res.effective_models) S.effModels = res.effective_models;
    if (res.migration_sync && res.migration_sync.enabled !== undefined) S.syncState = Object.assign({}, S.syncState, res.migration_sync);

    var nextMap = {}, nextSel = new Set();
    S.preview.items.forEach(function (it) {
      nextMap[it.sid] = it;
      if (keepSelection) {
        if (S.selected.has(it.sid)) nextSel.add(it.sid);
      } else if (it.selected !== false) nextSel.add(it.sid);
    });
    S.knownItemMap = nextMap;
    S.selected = nextSel;
    if (!keepSelection) { S.draftEdits = {}; }
    renderPreviewListOnly();
    if (S.mode === "pro") renderProSidePanels();
  }

  function init() {
    if (S.inited) { handleUrlParams(); return; }
    S.inited = true;
    ensureModalLayers();
    mountGlobalListeners();

    var pane = document.getElementById("insPane-titles");
    if (pane && !document.getElementById("wbtTitlesRoot")) {
      pane.innerHTML = '<div class="wbt-root" id="wbtTitlesRoot">' + renderShellSkeleton() + '</div>';
    }
    S.proUid = ""; S.proKeyword = ""; S.proDays = "0"; S.proCustomDays = 14;
    S.proOnlyChanged = false; S.proShowSkipped = false;

    Promise.all([
      loadPolicyState(),
      loadTemplates(),
      S.modelsLoaded ? Promise.resolve(true) : loadModels(false),
      loadBatches(),
      loadSyncState(),
      loadAutoMaster()
    ]).then(function () {
      S.homeReady = true;
      if (S.pendingPickSids && S.pendingPickSids.length) {
        var initPickSids = S.pendingPickSids; S.pendingPickSids = null;
        openManualPickModal(initPickSids);
      }
      S.workPolicy = clone(activePolicy());
      if (!S.migDraftUids.length) S.migDraftUids = (S.syncState.target_uids || []).slice();
      S.migDraftEnabled = !!S.syncState.enabled;
      renderHomeAll();
      refreshPreview("reset").then(function () { handleUrlParams(); consumePendingFocusSid(); });
    });
    handleUrlParams();
  }

  function onShow() {
    if (!S.inited || !S.homeReady) { init(); return; }
    handleUrlParams();
    // 恢复后台未完成任务轮询
    Object.keys(S.runTasks).forEach(function (pid) {
      var t = S.runTasks[pid];
      if (t && !t.finished && !t.timer) {
        t.deadline = Date.now() + 180000; // 切回页面恢复轮询时给全新 3 分钟窗口，避免旧过期 deadline 立即停表
        startPlanPolling(pid, "bg");
      }
    });
    var now = Date.now();
    if (S.showInflight || (now - (S.lastShowAt || 0) < 800)) {
      renderHomeAll();
      if (S.pendingFocusSid || sessionStorage.getItem("wbt-rename-target-sid")) consumePendingFocusSid();
      return;
    }
    S.lastShowAt = now;
    S.showInflight = true;
    S.migDirty = false;
    Promise.all([
      loadPolicyState(),
      loadTemplates(),
      S.modelsLoaded ? Promise.resolve(true) : loadModels(false),
      loadBatches(),
      loadSyncState(),
      loadAutoMaster()
    ]).then(function () {
      S.showInflight = false;
      S.lastShowAt = Date.now();
      if (!S.workPolicy) S.workPolicy = clone(activePolicy());
      renderHomeAll();
      if (S.mode === "pro") renderProView();
      consumePendingFocusSid();
      return refreshPreview("keep");
    }, function () {
      S.showInflight = false;
    });
  }

  function onViewChange(viewName) {
    if (viewName === "migration") {
      // 「命名多账号同步」已统一收口到命名页的自动命名整理开关卡，迁移页不再挂载任何同步条
      mountMigSyncCard(true);
      return;
    }
    if (viewName !== "insights") {
      closeDotsMenu();
      clearBatchWatch();
      // 离开命名页时暂停界面轮询（后台任务继续跑，下次 onShow 重新拉起）
      Object.keys(S.runTasks).forEach(function (pid) {
        var t = S.runTasks[pid];
        if (t && t.timer) { clearTimeout(t.timer); t.timer = null; }
      });
    }
  }

  function handleUrlParams() {
    var qs = new URLSearchParams(location.search);
    if (qs.get("titleSids")) {
      var raw = qs.get("titleSids");
      if (S.lastHandledSidsParam !== raw) {
        S.lastHandledSidsParam = raw;
        var want = new Set(raw.split(",").map(function (s) { return s.trim(); }).filter(Boolean));
        var applySel = function () {
          if (!S.homeReady) { S.pendingPickSids = Array.from(want); return; }
          openManualPickModal(Array.from(want));
        };
        if (S.homeReady) applySel();
        else S.pendingPickSids = Array.from(want);
      }
    }
    if (qs.get("titleOpenPol") === "1" && !S.lastHandledOpenPol) {
      S.lastHandledOpenPol = true;
      openPolicyManager();
      try {
        var u = new URL(location.href);
        u.searchParams.delete("titleOpenPol");
        history.replaceState(null, "", u.pathname + u.search);
      } catch (e) {}
    }
    var migView = document.getElementById("view-migration");
    var onMig = (migView && !migView.hidden) || qs.get("view") === "migration";
    if (onMig) {
      try { sessionStorage.removeItem(SS_FROM_TITLES); } catch (e) {}
    }
    if (qs.get("renameSid")) {
      var rs = qs.get("renameSid");
      try {
        var u2 = new URL(location.href);
        u2.searchParams.delete("renameSid");
        history.replaceState(null, "", u2.pathname + u2.search);
      } catch (e) {}
      S.pendingFocusSid = rs;
      consumePendingFocusSid();
    }
  }

  function renderShellSkeleton() {
    return '<section class="card wbt-auto-card"><div class="wbt-skel" style="width:180px"></div><div class="wbt-skel" style="width:320px;height:24px"></div><div class="wbt-skel" style="width:460px"></div></section>' +
      '<section class="card wbt-clean-card"><div class="wbt-skel" style="width:200px"></div><div class="wbt-skel"></div><div class="wbt-skel"></div><div class="wbt-skel"></div></section>';
  }

  // ---------- 简洁主页（三张卡：自动命名整理 → 历史记录 → 准备改成这些名字） ----------
  function cleanSubHtml() {
    return '<section class="card wbt-clean-card">' +
      '<div class="wbt-clean-head">' +
        '<div><h2>准备改成这些名字</h2><p class="wbt-clean-sub">勾选要整理的对话；在右边框里输入想要的名字或修改要求后点「整理」，会生成给 AI 的对话，由 AI 依照你的需求改。</p></div>' +
        '<div class="wbt-clean-tools">' +
          '<select class="select slim" data-wt-ctrl="home-filter" aria-label="看哪些对话" title="切换临时查看范围：默认按当前策略挑；也可临时只看分支、只看自动任务或看全部对话，不会改策略本身">' +
            [['policy', '按当前策略挑出的'], ['forks', '只看带 (1) 的分支'], ['autos', '只看同名自动任务'], ['all', '当前账号全部对话']].map(function (o) {
              return '<option value="' + o[0] + '"' + (S.homeFilter === o[0] ? " selected" : "") + '>' + o[1] + '</option>';
            }).join("") +
          '</select>' +
          '<input class="input slim" data-wt-inp="home-search" placeholder="搜名字" value="' + esc(S.searchQ) + '" aria-label="搜索标题">' +
          '<button type="button" class="wbt-icon-mini" data-wt-act="refresh-preview" title="刷新预览" aria-label="刷新预览">' + refreshSvg() + '</button>' +
          '<button type="button" class="btn primary small" data-wt-act="quick-tidy" id="wbtCardTidyBtn" title="生成给 AI 的整理对话">整理</button>' +
        '</div>' +
      '</div>' +
      '<div class="wbt-subbar">' +
        '<label class="wbt-check-label"><input type="checkbox" class="chk" id="wbtHomeAllChk"><span>全选下面列出的</span></label>' +
        '<span class="wbt-muted-xs" id="wbtHomeSelCount"></span>' +
      '</div>' +
      '<div id="wbtScopeHintBox"></div>' +
      '<div id="wbtHomeListBox"></div>' +
    '</section>';
  }

function autoMasterCardHtml() {
    var am = S.autoMaster || {};
    var pol = curWorkPolicy();
    var enabled = !!am.enabled;
    var effOn = am.effective_enabled !== undefined ? !!am.effective_enabled : enabled;
    var suspended = enabled && !effOn;
    var pr = am.prereq || {};
    var prereqOk = pr.ok !== undefined ? !!pr.ok : true;
    var showPrereqWarn = !!am.loaded && !prereqOk;
    var busy = !!am.busy;
    var scopeTxt = pr.share_scope_text ? String(pr.share_scope_text)
      : ((pr.scope_mode === "all" && pr.content_mode === "all") ? "全部账号共享全部对话" : "尚未开启「全部账号共享全部对话」");
    var subText = !am.loaded
      ? "正在读取自动命名整理状态…"
      : (suspended
        ? "开关已记录开启，但共享圈前置条件未满足，当前暂停副本自动同步；满足后自动生效。"
        : (effOn
          ? "开启中：整理后的新名字会自动同步到共享圈其他账号已有的副本。"
          : "已关闭：点下方「手动修改」可以随时挑选当前账号的会话改名。"));
    var badgeHtml = !am.loaded
      ? '<span class="wbt-badge outline">读取中</span>'
      : (suspended ? '<span class="wbt-badge warm">已挂起（前置未满足）</span>'
        : (effOn ? '<span class="wbt-badge ok">已开启</span>' : '<span class="wbt-badge outline">已关闭</span>'));
    var prereqHtml = "";
    if (showPrereqWarn) {
      prereqHtml =
        '<div class="wbt-auto-prereq is-warn" id="wbtAutoPrereqWarn">' +
          '<div class="wbt-auto-prereq-l">' +
            '<i class="wbt-auto-p-dot"></i>' +
            '<div class="wbt-auto-p-txt"><b>开启前需要先满足共享条件</b><span>需开启「全部账号共享全部对话」并同步开启分组跟随</span>' +
              '<div class="wbt-auto-p-cur">当前状态：' + esc(scopeTxt) + '</div></div>' +
          '</div>' +
          '<div class="wbt-auto-prereq-r">' +
            '<button type="button" class="btn small primary" data-wt-act="open-auto-guide">去开启</button>' +
          '</div>' +
        '</div>';
    }
    return '<section class="card wbt-auto-card wbt-auto-hero' + (effOn ? " is-on" : "") + '" id="wbtAutoMasterCard">' +
      '<div class="wbt-auto-head">' +
        '<div class="wbt-auto-title-wrap">' +
          '<div class="wbt-auto-icon">' +
            '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l1.8 4.8L18.6 9.6l-4.8 1.8L12 16.2l-1.8-4.8L5.4 9.6l4.8-1.8z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z"/></svg>' +
          '</div>' +
          '<div class="wbt-auto-hero-copy">' +
            '<div class="wbt-auto-title-row"><h2>自动命名整理</h2>' + badgeHtml + (busy ? '<span class="wbt-badge outline">处理中…</span>' : "") + '</div>' +
            '<p class="wbt-auto-sub">' + esc(subText) + '</p>' +
          '</div>' +
        '</div>' +
        '<div class="wbt-auto-switch-box">' +
          '<button type="button" class="wbt-sw wbt-sw-lg' + (effOn ? " is-on" : "") + '" data-wt-act="toggle-auto-master" role="switch" aria-checked="' + (effOn ? "true" : "false") + '" aria-label="自动命名整理总开关"' + (suspended ? ' title="开关已记录开启，前置条件未满足，当前挂起"' : '') + (busy ? " disabled" : "") + '>' +
            '<span class="wbt-sw-knob"></span>' +
          '</button>' +
        '</div>' +
      '</div>' +
      prereqHtml +
      '<div class="wbt-auto-pol-row hero-pol-row">' +
        '<div class="wbt-auto-pol-info">' +
          '<span class="wbt-auto-pol-k">当前策略</span>' +
          '<b class="wbt-cur-pol-name">' + esc(pol.name || "默认策略") + '</b>' +
        '</div>' +
        '<div class="wbt-auto-pol-btns hero-btns">' +
          '<button type="button" class="btn hero-btn" data-wt-act="open-pol">切换策略</button>' +
          '<button type="button" class="btn primary hero-btn" data-wt-act="open-manual-pick" id="wbtManualTidyBtn">手动修改</button>' +
        '</div>' +
      '</div>' +
    '</section>';
  }

  function renderAutoMasterCardOnly() {
    if (S.mode !== "simple") return;
    var card = document.getElementById("wbtAutoMasterCard");
    if (card) {
      card.outerHTML = autoMasterCardHtml();
      var nc = document.getElementById("wbtAutoMasterCard");
      if (nc) enhance(nc);
    }
  }

  function renderHomeAll() {
    var pane = document.getElementById("insPane-titles");
    if (!pane) return;
    var root = document.getElementById("wbtTitlesRoot");
    if (!root) { pane.innerHTML = '<div class="wbt-root" id="wbtTitlesRoot"></div>'; root = document.getElementById("wbtTitlesRoot"); }
    root.innerHTML =
      '<div id="wbtRunPillMount"></div>' +
      autoMasterCardHtml() +
      '<section class="card wbt-history-card" id="wbtHistoryCard">' +
        '<div class="card-head wbt-hist-head">' +
          '<div class="wbt-hist-head-l"><h2>历史记录</h2></div>' +
          '<div class="card-head-right wbt-hist-head-r">' +
            '<span class="wbt-badge outline" id="wbtHistChip" hidden></span>' +
            '<button type="button" class="btn small" data-wt-act="open-history-modal" id="wbtHistMoreBtn">查看更多</button>' +
          '</div>' +
        '</div>' +
        '<p class="wbt-hist-caption">每次改名的起止时间和新旧标题对照，点任意一条打开全部记录并定位。</p>' +
        '<div id="wbtHistListBox"></div>' +
      '</section>';
    enhance(root);
    renderHistoryCardOnly();
    renderRunPills();
  }

  function refreshSvg() {
    return '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>';
  }

  function oldTitleHtml(title) {
    var s = String(title || "");
    var m = s.match(/^((?:\(\d+\)\s*)+)/);
    if (m) return '<span class="wbt-old-prefix">' + esc(m[1].replace(/\s+$/, "")) + '</span>' + esc(s.slice(m[0].length));
    return esc(s);
  }

  function visibleSimpleItems() {
    var q = S.searchQ.trim().toLowerCase();
    var items = S.preview.items || [];
    if (!q) return items;
    return items.filter(function (it) {
      var d = S.draftEdits.hasOwnProperty(it.sid) ? S.draftEdits[it.sid] : (it.draft || "");
      return (String(it.title || "") + " " + d + " " + (it.note || "")).toLowerCase().indexOf(q) >= 0;
    });
  }

  function renderPreviewListOnly() {
    var box = document.getElementById("wbtHomeListBox");
    if (!box || S.mode !== "simple") return;
    var vis = visibleSimpleItems();
    var selN = S.preview.items.filter(function (it) { return S.selected.has(it.sid); }).length;

    var chkAll = document.getElementById("wbtHomeAllChk");
    if (chkAll) {
      var visSel = vis.filter(function (it) { return S.selected.has(it.sid); }).length;
      chkAll.checked = vis.length > 0 && visSel === vis.length;
      chkAll.indeterminate = visSel > 0 && visSel < vis.length;
    }
    var cntEl = document.getElementById("wbtHomeSelCount");
    if (cntEl) cntEl.textContent = "共 " + vis.length + " 个 · 已勾 " + selN + " 个";

    var cardTidyBtn = document.getElementById("wbtCardTidyBtn");
    if (cardTidyBtn) {
      cardTidyBtn.textContent = selN > 0 ? ("整理（" + selN + "）") : "整理";
      cardTidyBtn.title = selN > 0 ? ("把已勾选的 " + selN + " 个会话整理成给 AI 的对话") : "先勾选要整理的会话，再点整理";
    }

    var editedCnt = Object.keys(S.draftEdits).filter(function (sid) { return S.selected.has(sid) && String(S.draftEdits[sid] || "").trim(); }).length;
    var hintBox = document.getElementById("wbtScopeHintBox");
    if (hintBox) {
      var outScope = Number(S.preview.out_of_scope || (S.preview.stats && S.preview.stats.out_of_scope) || 0);
      var curPol = curWorkPolicy();
      var reqTip = editedCnt > 0
        ? ' 你手改了 <b>' + editedCnt + '</b> 条，点「整理」后会把你的输入作为「我的需求」写给 AI，由 AI 依照你的需求改。'
        : ' 想指定名字或叫法，直接在右边框里输入，点「整理」后由 AI 依照你的需求改。';
      var hHtml = "";
      if (S.homeFilter === "policy") {
        if (outScope > 0) {
          hHtml = '<div class="wbt-scope-note">这里已列全当前策略「<b>' + esc(curPol.name || "当前策略") + '</b>」挑出的 <b>' + (S.preview.items || []).length + '</b> 个对话（规则：' + esc(scopeSummaryPlain(curPol)) + '）。另有 <b>' + outScope + '</b> 个普通对话不在该策略范围内，想看可切左上角「当前账号全部对话」。' + reqTip + '</div>';
        } else if ((S.preview.items || []).length > 0) {
          hHtml = '<div class="wbt-scope-note">按当前策略「<b>' + esc(curPol.name || "当前策略") + '</b>」列出 ' + (S.preview.items || []).length + ' 个对话。' + reqTip + '</div>';
        }
      } else {
        var hfLabel = { forks: "只看带 (1) 的分支", autos: "只看同名自动任务", all: "当前账号全部对话" }[S.homeFilter] || S.homeFilter;
        hHtml = '<div class="wbt-scope-note">当前是临时查看视角「<b>' + esc(hfLabel) + '</b>」，不会改变策略本身。' + reqTip + '</div>';
      }
      hintBox.innerHTML = hHtml;
    }

    // 按 group_label 分组（保持后端返回顺序）
    var groups = [], gMap = {};
    vis.forEach(function (it) {
      var label = it.group_label || (it.kind === "auto" ? "自动任务" : (it.kind === "fork" || it.kind === "root" ? "主对话与分支" : "其他对话"));
      if (!gMap[label]) { gMap[label] = { label: label, items: [] }; groups.push(gMap[label]); }
      gMap[label].items.push(it);
    });

    var html = "";
    groups.forEach(function (g) {
      html += '<div class="wbt-plain-group"><div class="wbt-plain-group-head"><span>' + esc(g.label) + '<small>' + g.items.length + ' 个</small></span></div>';
      g.items.forEach(function (it) {
        var edited = S.draftEdits.hasOwnProperty(it.sid);
        var val = edited ? S.draftEdits[it.sid] : (it.draft || "");
        html +=
          '<div class="wbt-prow' + (S.renameFocusSid && S.renameFocusSid === it.sid ? ' wbt-rename-target' : '') + '">' +
            '<input type="checkbox" class="chk" data-wt-sel-sid="' + esc(it.sid) + '"' + (S.selected.has(it.sid) ? " checked" : "") + ' aria-label="选择这条对话">' +
            '<div class="wbt-prow-main"><div class="wbt-prow-old">' + oldTitleHtml(it.title) + '</div><div class="wbt-prow-note">' + esc((it.date_label ? it.date_label + " · " : "") + (it.note || it.kind_label || "")) + '</div></div>' +
            '<div class="wbt-prow-arrow">→</div>' +
            '<div class="wbt-prow-new"><input type="text" class="wbt-draft-inp' + (edited ? " is-edited" : "") + '" data-wt-draft-sid="' + esc(it.sid) + '" value="' + esc(val) + '" maxlength="200" title="输入想要的名字或修改要求，点上方「整理」后由 AI 依照你的需求改" placeholder="名字或修改要求">' +
              (edited ? '<div class="wbt-prow-req-hint">已记为我的需求 · 整理时交给 AI 依照你的需求改</div>' : '') + '</div>' +
            '<div class="wbt-prow-ops">' +
              (edited ? '<button type="button" class="btn small ghost" data-wt-reset-draft="' + esc(it.sid) + '" title="还原为自动生成的名字">还原</button>' : '') +
              '<button type="button" class="btn small" data-wt-only-one="' + esc(it.sid) + '" title="只勾选这一条并打开整理">只改这条</button>' +
            '</div>' +
          '</div>';
      });
      html += '</div>';
    });

    if (!vis.length) {
      var emptyTip = "当前筛选下没有要改的对话，可换个右上角的「看哪些」范围试试。";
      html += '<div class="wbt-empty">' + (S.previewLoading ? "正在计算新名字预览…" : (S.searchQ ? "没有搜到匹配的对话，换个关键词试试。" : emptyTip)) + '</div>';
    }

    var skipped = S.preview.skipped || [];
    if (skipped.length) {
      html += '<div class="wbt-skipped-fold"><button type="button" class="wbt-skipped-toggle" data-wt-act="toggle-skipped"><span>有 ' + skipped.length + ' 个这次先不改</span><span>' + (S.skippedOpen ? "收起 ▲" : "看原因 ▼") + '</span></button>';
      if (S.skippedOpen) {
        skipped.forEach(function (s) {
          html += '<div class="wbt-skipped-item"><span class="grow">' + esc(s.title) + '</span><span class="wbt-pill-tag" title="' + esc(s.reason) + '">' + esc(s.reason) + '</span>' +
            (s.forceable ? '<button type="button" class="btn small ghost" data-wt-force-sid="' + esc(s.sid) + '">这个也要改</button>' : "") + '</div>';
        });
      }
      html += '</div>';
    }
    box.innerHTML = html;
  }

  function realHistoryBatches(list) {
    return (list || []).filter(function (b) {
      return !!(b && (b.has_applied || b.can_rollback || b.rolled_back));
    });
  }

  function histItemStatusTag(st, rolled) {
    if (rolled || st === "rolled_back") return '<span class="wbt-hb-st muted">已回滚</span>';
    if (st === "applied") return '<span class="wbt-hb-st ok">已改</span>';
    if (st === "unchanged") return '<span class="wbt-hb-st">未变</span>';
    if (st === "failed") return '<span class="wbt-hb-st err">失败</span>';
    return "";
  }

function histItemsHtml(b, maxRows, pickable) {
    var items = (b.items || []).slice();
    if (!items.length) {
      return '<div class="wbt-hb-empty">这批还没有写入明细（' + esc(b.desc || "") + '）</div>';
    }
    var show = maxRows ? items.slice(0, maxRows) : items;
    var h = show.map(function (it, idx) {
      var isRep = it.role && it.role !== "local_primary";
      return '<div class="wbt-hb-item' + (pickable ? " pickable" : "") + '"' +
        (pickable ? ' data-hm-idx="' + idx + '" data-hm-sid="' + esc(it.sid || "") + '" title="点一下选中这条明细"' : "") + '>' +
        '<span class="wbt-hb-old" title="' + esc(it.old_title) + '">' + esc(it.old_title) + '</span>' +
        '<span class="wbt-hb-arrow">→</span>' +
        '<span class="wbt-hb-new" title="' + esc(it.new_title) + '">' + esc(it.new_title) + '</span>' +
        histItemStatusTag(it.status, b.rolled_back || b.status === "rolled_back") +
        (isRep ? '<span class="wbt-hb-rep">副本</span>' : '') +
      '</div>';
    }).join("");
    if (maxRows && items.length > maxRows) {
      h += '<div class="wbt-hb-more">还有 ' + (items.length - maxRows) + ' 条，点「查看更多」看全部</div>';
    }
    return h;
  }

  function histShortRange(b) {
    var txt = String(b.range_text || b.time_text || "");
    var m = txt.match(/(\d{2}-\d{2})\s+(\d{2}:\d{2})/);
    if (m) return m[1] + " " + m[2];
    var m2 = txt.match(/(\d{2}:\d{2})/);
    if (m2) return m2[1];
    return txt.slice(0, 11) || "—";
  }

function renderHistoryCardOnly() {
    var listBox = document.getElementById("wbtHistListBox");
    var chip = document.getElementById("wbtHistChip");
    if (!listBox) return;
    var all = S.batches || [];
    var totalItems = 0;
    var flat = [];
    all.forEach(function (b) {
      var items = b.items || [];
      totalItems += items.length;
      items.forEach(function (it, idx) {
        if (flat.length < 3) flat.push({ b: b, it: it, idx: idx });
      });
    });
    if (chip) {
      chip.hidden = !all.length;
      chip.textContent = all.length ? ("共 " + all.length + " 批") : "";
    }
    if (!all.length || !flat.length) {
      listBox.innerHTML = '<div class="wbt-hist-empty-box">' +
        '<b>还没有改名记录</b>' +
        '<span>点上方「手动修改」勾选会话，改名写回后会在这里展示最近 3 条</span>' +
      '</div>';
      return;
    }
    var cardsHtml = flat.map(function (row) {
      var b = row.b, it = row.it;
      var bid = b.id || b.plan_id || "";
      var rolled = !!(b.rolled_back || b.status === "rolled_back");
      var stHtml = rolled ? '<span class="wbt-badge outline">已回滚</span>'
        : (it.status === "failed" ? '<span class="wbt-badge warm">失败</span>' : '<span class="wbt-badge brand">已改</span>');
      return '<button type="button" class="wbt-hi-card" data-wt-hi-bid="' + esc(bid) + '" data-wt-hi-idx="' + row.idx + '" data-wt-hi-sid="' + esc(it.sid || "") + '" title="打开全部历史记录并定位到这一条">' +
        '<span class="wbt-hi-time" title="' + esc(b.range_text || b.time_text || "") + '">' + esc(histShortRange(b)) + '</span>' +
        '<span class="wbt-hi-old" title="原标题：' + esc(it.old_title) + '">' + esc(it.old_title || "—") + '</span>' +
        '<span class="wbt-hi-arrow" aria-hidden="true">→</span>' +
        '<span class="wbt-hi-new" title="新名字：' + esc(it.new_title) + '">' + esc(it.new_title || "—") + '</span>' +
        '<span class="wbt-hi-right">' + stHtml + '<span class="wbt-hi-chev" aria-hidden="true">›</span></span>' +
      '</button>';
    }).join("");
    var moreHint = totalItems > flat.length
      ? '<div class="wbt-hist-foot-hint">已显示最近 ' + flat.length + ' 条 · 共 ' + totalItems + ' 条记录，点任意一条查看全部</div>'
      : '<div class="wbt-hist-foot-hint">共 ' + totalItems + ' 条记录 · 点任意一条查看详情或回滚</div>';
    listBox.innerHTML = '<div class="wbt-hist-cards" id="wbtHistCards">' + cardsHtml + '</div>' + moreHint;
  }

  var HIST_MODAL = { open: false, q: "" };
function historyModalBodyHtml(list) {
    var q = (HIST_MODAL.q || "").trim().toLowerCase();
    var filtered = (list || []).filter(function (b) {
      if (!q) return true;
      var hay = [b.pol_name || "", b.desc || "", b.range_text || b.time_text || ""];
      (b.items || []).forEach(function (it) { hay.push(it.old_title || "", it.new_title || ""); });
      return hay.join(" ").toLowerCase().indexOf(q) >= 0;
    });
    var cnt = document.getElementById("wbtHmCount");
    if (cnt) cnt.textContent = q ? ("匹配 " + filtered.length + " / 共 " + (list || []).length + " 批") : ("共 " + (list || []).length + " 批");
    if (!filtered.length) {
      return '<div class="wbt-empty" style="padding:26px 10px;text-align:center">' + (q ? "没有找到包含该关键词的改名记录。" : "还没有改名记录。") + '</div>';
    }
    var rowBudget = 300, totalRows = 0;
    filtered.forEach(function (b) { totalRows += (b.items || []).length; });
    var parts = [];
    for (var i = 0; i < filtered.length && rowBudget > 0; i++) {
      var b = filtered[i];
      var bid = b.id || b.plan_id || "";
      var isRb = !!b.rolled_back || b.status === "rolled_back";
      var stBadge = isRb ? '<span class="wbt-badge outline">已回滚</span>'
        : '<span class="wbt-badge brand">改了 ' + esc(b.count || (b.items || []).length) + ' 个</span>';
      var take = Math.min((b.items || []).length, rowBudget);
      rowBudget -= take;
      var bView = Object.assign({}, b, { items: (b.items || []).slice(0, take) });
      parts.push('<div class="wbt-hb-block hm" data-hm-bid="' + esc(bid) + '">' +
        '<div class="wbt-hb-head">' +
          '<div class="wbt-hb-meta"><span class="wbt-hb-time">' + esc(b.range_text || b.time_text || "") + '</span>' + stBadge +
            '<span class="wbt-hb-pol">' + esc(b.pol_name || "命名整理") + '</span>' +
            '<span class="wbt-muted-xs">' + esc(b.desc || "") + '</span></div>' +
          '<div class="wbt-hb-ops">' +
            (b.can_rollback && !isRb ? '<button type="button" class="btn small ghost" data-wt-hm-rb="' + esc(bid) + '">回滚这批</button>' : '') + '</div>' +
        '</div>' +
        '<div class="wbt-hb-items">' + histItemsHtml(bView, 0, true) + '</div>' +
      '</div>');
    }
    if (totalRows > 300) {
      parts.push('<div class="wbt-muted-xs" style="padding:10px;text-align:center">仅显示前 300 条匹配明细，请细化搜索词</div>');
    }
    return parts.join("");
  }

function openHistoryModal(focusInfo) {
    ensureModalLayers();
    HIST_MODAL.q = "";
    var box = openSubModal(
      headHtml("全部历史记录", "点任意一条明细选中查看；回滚整批会自动跳过你后来又改过的名字", "", "sub") +
      '<div class="wbt-dlg-body wbt-hm-body">' +
        '<div class="wbt-hm-toolbar">' +
          '<input type="search" class="input slim" id="wbtHmSearch" placeholder="搜索原标题、新标题或策略名…" aria-label="搜索历史记录">' +
          '<span class="wbt-muted-xs" id="wbtHmCount"></span>' +
          '<button type="button" class="btn small ghost" id="wbtHmRefresh">刷新</button>' +
        '</div>' +
        '<div class="wbt-hm-scroll" id="wbtHmScroll"><div class="wbt-empty" style="padding:24px">正在读取历史记录…</div></div>' +
      '</div>' +
      '<div class="wbt-dlg-foot"><span class="wbt-muted-xs">回滚有哈希守卫：后来又手动改过的名字不会被覆盖</span><button type="button" class="btn ghost" data-wt-sub-close="1">关闭</button></div>',
      false
    );
    box.classList.add("wbt-hist-modal");
    HIST_MODAL.open = true;
    var si = document.getElementById("wbtHmSearch");
    // lastSel 持久记住当前选中的明细（跨后台重绘保持高亮）；pendingScroll=true 表示下一次重绘后要滚过去
    var lastSel = (focusInfo && focusInfo.bid) ? {
      bid: String(focusInfo.bid), sid: String(focusInfo.sid || ""), idx: Number(focusInfo.idx || 0)
    } : null;
    var pendingScroll = !!lastSel;

    function applySelToDom(shouldScroll) {
      if (!lastSel) return false;
      var sc = document.getElementById("wbtHmScroll");
      if (!sc) return false;
      var block = sc.querySelector('[data-hm-bid="' + CSS.escape(lastSel.bid) + '"]');
      if (!block && shouldScroll && HIST_MODAL.q) {
        // 若被搜索词过滤掉了，首次定位自动清掉搜索词重新渲染
        HIST_MODAL.q = "";
        if (si) si.value = "";
        sc.innerHTML = historyModalBodyHtml(S.batches || []);
        block = sc.querySelector('[data-hm-bid="' + CSS.escape(lastSel.bid) + '"]');
      }
      if (!block) return false;
      var row = null;
      if (lastSel.sid) {
        var rows = block.querySelectorAll(".wbt-hb-item");
        for (var i = 0; i < rows.length; i++) {
          if (rows[i].getAttribute("data-hm-sid") === lastSel.sid) { row = rows[i]; break; }
        }
      }
      if (!row) row = block.querySelector('[data-hm-idx="' + lastSel.idx + '"]') || block.querySelector(".wbt-hb-item");
      sc.querySelectorAll(".wbt-hb-item.hm-sel").forEach(function (el) { el.classList.remove("hm-sel"); });
      sc.querySelectorAll(".wbt-hb-block.hm-b-focus").forEach(function (el) { el.classList.remove("hm-b-focus"); });
      block.classList.add("hm-b-focus");
      if (!row) return false;
      row.classList.add("hm-sel");
      if (shouldScroll) {
        try {
          var scRect = sc.getBoundingClientRect(), rRect = row.getBoundingClientRect();
          sc.scrollTop = Math.max(0, sc.scrollTop + (rRect.top - scRect.top) - sc.clientHeight / 2 + rRect.height / 2);
        } catch (e) {}
      }
      return true;
    }

    function paint(scrollToSel) {
      var sc = document.getElementById("wbtHmScroll");
      if (!sc) return;
      var keepTop = sc.scrollTop;
      sc.innerHTML = historyModalBodyHtml(S.batches || []);
      applySelToDom(!!scrollToSel);
      if (!scrollToSel) sc.scrollTop = keepTop;
    }

    paint(true);
    setTimeout(function () {
      if (!HIST_MODAL.open || !pendingScroll) return;
      if (applySelToDom(true)) pendingScroll = false;
    }, 60);
    post({ action: "titles_batches", limit: 200, include_items: true }).then(function (res) {
      if (!HIST_MODAL.open) return;
      if (res && res.ok) {
        S.batches = realHistoryBatches(res.batches);
        // 后台刷新回来后：若还没定位成功就再尝试定位并滚动，否则只保持高亮、不动滚动位置
        if (pendingScroll) {
          paint(true);
          pendingScroll = false;
        } else {
          paint(false);
        }
      }
    });
    if (si) {
      var hmSearchTimer = null, hmComposing = false;
      var applyHmSearch = function () {
        if (!HIST_MODAL.open || !document.getElementById("wbtHmScroll")) return;
        HIST_MODAL.q = si.value;
        lastSel = null;
        pendingScroll = false;
        var sc = document.getElementById("wbtHmScroll");
        if (sc) { sc.innerHTML = historyModalBodyHtml(S.batches || []); sc.scrollTop = 0; }
      };
      si.addEventListener("compositionstart", function () { hmComposing = true; });
      si.addEventListener("compositionend", function () {
        hmComposing = false;
        clearTimeout(hmSearchTimer);
        hmSearchTimer = setTimeout(applyHmSearch, 200);
      });
      si.addEventListener("input", function (e) {
        if (hmComposing || (e && e.isComposing)) return;
        clearTimeout(hmSearchTimer);
        hmSearchTimer = setTimeout(applyHmSearch, 200);
      });
    }
    var rf = document.getElementById("wbtHmRefresh");
    if (rf) rf.addEventListener("click", function () {
      rf.disabled = true; rf.textContent = "刷新中…";
      loadBatches().then(function () {
        if (document.getElementById("wbtHmScroll")) {
          paint(false);
          rf.disabled = false; rf.textContent = "刷新";
        }
      });
    });
    box.addEventListener("click", function (e) {
      var rb = e.target.closest("[data-wt-hm-rb]");
      if (rb) {
        e.stopPropagation();
        HIST_MODAL.open = false;
        openRollbackModal(rb.getAttribute("data-wt-hm-rb"));
        return;
      }
      var item = e.target.closest(".wbt-hb-item");
      if (item) {
        var blk = item.closest("[data-hm-bid]");
        lastSel = {
          bid: blk ? (blk.getAttribute("data-hm-bid") || "") : "",
          sid: item.getAttribute("data-hm-sid") || "",
          idx: Number(item.getAttribute("data-hm-idx") || 0)
        };
        pendingScroll = false;
        box.querySelectorAll(".wbt-hb-item.hm-sel").forEach(function (el) { el.classList.remove("hm-sel"); });
        item.classList.add("hm-sel");
      }
    });
  }

  function closeSubModalSafeHist() { HIST_MODAL.open = false; }


  // ---------- 手动修改弹窗（复用「会话与检索」UI；只选当前登录账号；左下打勾多选） ----------
  var PICK = {
    open: false, seq: 0, curUid: "", acctLabel: "",
    baseItems: [], msgMatches: null, msgInfo: "",
    q: "", range: "all", sort: "recent", hideArch: true, group: false,
    msgOpen: false, msgQ: "", msgAny: false, msgSearching: false, msgErr: "",
    page: 1, ps: 24, loading: false, err: "",
    selected: null, preTargetSids: [], pendingLocateSid: ""
  };

  function pickDays() {
    if (PICK.range === "all") return null;
    var n = parseInt(PICK.range, 10);
    return (n === 7 || n === 30 || n === 90) ? n : null;
  }

  function resolvePickCurUid() {
    var b = bridge();
    if (!b || typeof b.ensureCurrentAccount !== "function") return Promise.resolve();
    return b.ensureCurrentAccount().then(function (info) {
      if (info && info.uid) {
        PICK.curUid = String(info.uid);
        if (info.label) PICK.acctLabel = String(info.label);
      } else if (!PICK.curUid && typeof b.getCurrentUid === "function") {
        PICK.curUid = String(b.getCurrentUid() || "");
      }
      var pill = document.getElementById("wbtMpAcctPill");
      if (pill && PICK.acctLabel) pill.textContent = "当前账号：" + PICK.acctLabel;
    }, function () {});
  }

  function fetchPickBaseItems(offset) {
    var off = Number(offset || 0);
    return resolvePickCurUid().then(function () {
      var b = bridge();
      if (!b || typeof b.fetchSessionsForPick !== "function") {
        return { ok: false, message: "会话读取接口未就绪" };
      }
      if (!PICK.curUid) {
        return { ok: false, message: "还没确认到当前登录账号，为避免串号暂不列出会话，请稍后重试" };
      }
      return b.fetchSessionsForPick({
        all: pickDays() === null,
        days: pickDays() || 7,
        uid: PICK.curUid,
        sort: PICK.sort,
        search: String(PICK.q || "").trim(),
        hideArchived: false,
        limit: 500,
        offset: off
      }).then(function (d) {
        if (d && d.ok === false) {
          return { ok: false, message: (d.error && (d.error.message || d.error.code)) || d.message || "读取会话失败" };
        }
        var raw = (d && d.sessions) ? d.sessions.slice() : [];
        var list = raw.filter(function (c) { return String(c.uid || "") === String(PICK.curUid); });
        var total = (d && d.sessions_total != null) ? Number(d.sessions_total) : raw.length;
        return { ok: true, items: list, rawCount: raw.length, total: isFinite(total) ? total : raw.length };
      }).catch(function (e) {
        return { ok: false, message: String((e && e.message) || e || "读取会话失败") };
      });
    });
  }

  function pickIsArchived(c) { return !!(c && (c.archived || c.status === "archived")); }

  function pickViewItems() {
    var list = (PICK.baseItems || []).filter(function (c) {
      if (!c) return false;
      if (PICK.curUid && String(c.uid || "") !== String(PICK.curUid)) return false;
      if (PICK.hideArch && pickIsArchived(c)) return false;
      return true;
    });
    return list;
  }

  function pickEsc(s) { return esc(s == null ? "" : String(s)); }

  function openManualPickModal(preSids) {
    ensureModalLayers();
    var b = bridge();
    PICK.curUid = (b && typeof b.getCurrentUid === "function") ? String(b.getCurrentUid() || "") : "";
    var acctName = (b && typeof b.getCurrentAccountLabel === "function") ? String(b.getCurrentAccountLabel() || "") : "";
    PICK.acctLabel = acctName ? acctName : (PICK.curUid ? ("账号 " + PICK.curUid.slice(0, 8)) : "当前登录账号");
    PICK.baseItems = [];
    PICK.msgMatches = null;
    PICK.msgInfo = "";
    PICK.msgErr = "";
    PICK.q = "";
    PICK.range = "all";
    PICK.sort = "recent";
    PICK.hideArch = true;
    PICK.group = false;
    PICK.page = 1;
    PICK.ps = 24;
    PICK.loading = true;
    PICK.err = "";
    PICK.selected = new Set();
    PICK.preTargetSids = Array.isArray(preSids) ? preSids.map(function (x) { return String(x); }).filter(Boolean) : [];
    PICK.pendingLocateSid = "";

    var rightHtml = '<span class="wbt-pm-acct-pill" id="wbtMpAcctPill">当前账号：' + pickEsc(PICK.acctLabel) + '</span>';
    var html =
      headHtml("手动修改", "只改当前登录账号的会话；点左下打勾勾选，点「查看会话」核对内容", rightHtml, "sub") +
      '<div class="wbt-pm-body">' +
        '<div class="sess-toolbar wbt-pm-toolbar">' +
          '<div class="sess-tools">' +
            '<input class="input slim" id="wbtMpSearch" placeholder="搜索标题、提问或工作区" autocomplete="off">' +
            '<select class="select slim" id="wbtMpRange" aria-label="日期范围">' +
              '<option value="all" selected>全部时间</option>' +
              '<option value="7">近 7 天</option>' +
              '<option value="30">近 30 天</option>' +
              '<option value="90">近 90 天</option>' +
            '</select>' +
            '<select class="select slim" id="wbtMpSort" aria-label="排序方式">' +
              '<option value="recent" selected>按最近活动</option>' +
              '<option value="tokens">按计费 Token</option>' +
              '<option value="credits">按积分</option>' +
              '<option value="context">按上下文占用</option>' +
            '</select>' +
            '<label class="check-label" title="隐藏 WorkBuddy 中已归档的会话"><input type="checkbox" id="wbtMpHideArch" class="chk" checked><span>隐藏归档会话</span></label>' +
            '<label class="check-label"><input type="checkbox" id="wbtMpGroup" class="chk"><span>按工作区分组</span></label>' +
            '<span id="wbtMpStatText">正在读取…</span>' +
          '</div>' +
        '</div>' +
        '<div class="wbt-pm-cards-wrap">' +
          '<div class="ins-cards wbt-pm-cards" id="wbtMpCards"></div>' +
          '<div class="wbt-pm-loading" id="wbtMpLoading"><span>正在读取会话…</span></div>' +
          '<div class="empty wbt-pm-empty" id="wbtMpEmpty" hidden>所选范围内没有匹配的会话。</div>' +
        '</div>' +
        '<div class="ins-pager wbt-pm-pager" id="wbtMpPager" hidden></div>' +
      '</div>' +
      '<div class="wbt-dlg-foot wbt-pm-foot">' +
        '<div class="wbt-pm-foot-left">' +
          '<span class="wbt-pm-selbadge" id="wbtMpSelCount">已勾选 0 个</span>' +
          '<button type="button" class="btn small ghost" id="wbtMpClearSelBtn" data-wt-pm-act="clear-sel" disabled>清空</button>' +
          '<input type="text" class="input slim wbt-pm-req" id="wbtMpReq" maxlength="120" placeholder="修改要求（可不填，默认按当前策略起名）" aria-label="统一修改要求">' +
        '</div>' +
        '<div class="wbt-pm-foot-r">' +
          '<button type="button" class="btn ghost" data-wt-sub-close="1">取消</button>' +
          '<button type="button" class="btn primary" id="wbtMpSubmit" data-wt-pm-act="submit">生成给 AI 的对话</button>' +
        '</div>' +
      '</div>';
    var box = openSubModal(html, false);
    box.classList.add("wbt-pick-modal");
    box.setAttribute("data-wt-pick-modal", "1");
    PICK.open = true;
    var mySeq = ++PICK.seq;

    box.addEventListener("click", function (e) {
      // 查看会话：wbtSubMask 阻止冒泡到 document，这里直接调 WBTBridge 打开查看器
      var viewBtn = e.target.closest("[data-ins-view]");
      if (viewBtn) {
        e.preventDefault();
        e.stopPropagation();
        var sidView = viewBtn.getAttribute("data-ins-view");
        var vb = bridge();
        if (vb && typeof vb.openSessionViewer === "function" && sidView) vb.openSessionViewer(sidView);
        return;
      }
      if (e.target.closest("[data-wt-sub-close]")) return; // openSubModal 已绑定 closeSubModal
      e.stopPropagation();

      var pickBtn = e.target.closest("[data-wt-pick-sid]");
      if (pickBtn) {
        togglePickSid(pickBtn.getAttribute("data-wt-pick-sid"));
        return;
      }
      var pageBtn = e.target.closest("[data-wt-pm-page]");
      if (pageBtn && !pageBtn.disabled) {
        var v = pageBtn.getAttribute("data-wt-pm-page");
        var view = pickViewItems();
        var tp = Math.max(1, Math.ceil(view.length / PICK.ps));
        if (v === "prev") PICK.page = Math.max(1, PICK.page - 1);
        else if (v === "next") PICK.page = Math.min(tp, PICK.page + 1);
        else { var n = parseInt(v, 10); if (n >= 1 && n <= tp) PICK.page = n; }
        renderPickCardsAndPager();
        var wrap = document.querySelector("#wbtSubDialog .wbt-pm-cards-wrap") || document.getElementById("wbtMpCards");
        if (wrap) wrap.scrollTop = 0;
        return;
      }
      var actBtn = e.target.closest("[data-wt-pm-act]");
      if (actBtn) {
        var act = actBtn.getAttribute("data-wt-pm-act");
        if (act === "clear-sel") clearAllPickSelection();
        else if (act === "submit") submitManualPick();
      }
    });

    box.addEventListener("input", function (e) {
      var t = e.target;
      if (!t) return;
      if (t.id === "wbtMpSearch") {
        PICK.q = t.value;
        clearTimeout(PICK._qTimer);
        PICK._qTimer = setTimeout(function () { reloadPickBase(true); }, 260);
      }
    });

    box.addEventListener("change", function (e) {
      var t = e.target;
      if (!t) return;
      if (t.id === "wbtMpRange") {
        PICK.range = t.value || "all";
        reloadPickBase(true);
      } else if (t.id === "wbtMpSort") {
        PICK.sort = t.value || "recent";
        reloadPickBase(true);
      } else if (t.id === "wbtMpHideArch") {
        PICK.hideArch = !!t.checked;
        renderPickCardsAndPager();
      } else if (t.id === "wbtMpGroup") {
        PICK.group = !!t.checked;
        renderPickCardsAndPager();
      } else if (t.id === "wbtMpPs") {
        var n = parseInt(t.value, 10);
        if ([12, 24, 48].indexOf(n) >= 0) { PICK.ps = n; PICK.page = 1; renderPickCardsAndPager(); }
      }
    });

    refreshPickData(mySeq, true);
  }

  function refreshPickData(seq, firstLoad) {
    PICK.loading = true;
    PICK.err = "";
    updatePickLoadingUI();
    fetchPickBaseItems(0).then(function (r) {
      if (!PICK.open || seq !== PICK.seq) return;
      if (!r.ok) {
        PICK.loading = false;
        PICK.baseItems = [];
        PICK.err = r.message || "读取失败";
        updatePickLoadingUI();
        renderPickCardsAndPager();
        return;
      }
      PICK.baseItems = r.items || [];
      handlePickPreTargets(seq, r.total, r.rawCount).then(function () {
        if (!PICK.open || seq !== PICK.seq) return;
        PICK.loading = false;
        updatePickLoadingUI();
        renderPickCardsAndPager();
        if (PICK.pendingLocateSid) schedulePickLocate(PICK.pendingLocateSid);
      });
    });
  }

  function reloadPickBase(resetPage) {
    if (!PICK.open) return;
    if (resetPage) PICK.page = 1;
    var seq = ++PICK.seq;
    refreshPickData(seq, false);
  }

  function handlePickPreTargets(seq, total, firstRawCount) {
    if (!PICK.preTargetSids || !PICK.preTargetSids.length) return Promise.resolve();
    var targets = PICK.preTargetSids.slice();
    PICK.preTargetSids = [];
    var byId = {};
    (PICK.baseItems || []).forEach(function (c) { byId[String(c.id)] = c; });
    var findMissing = function () {
      return targets.filter(function (sid) {
        var c = byId[String(sid)];
        return !c || (PICK.curUid && String(c.uid || "") !== String(PICK.curUid));
      });
    };
    var offset = Number(firstRawCount || 0), fetchedRaw = Number(firstRawCount || 0), totalAll = Number(total || 0);
    function chainFetch() {
      var stillMiss = findMissing();
      if (!stillMiss.length || fetchedRaw >= 3000 || (totalAll > 0 && offset >= totalAll)) return Promise.resolve();
      return fetchPickBaseItems(offset).then(function (pr) {
        if (!PICK.open || seq !== PICK.seq || !pr || !pr.ok || !pr.rawCount) return;
        offset += pr.rawCount;
        fetchedRaw += pr.rawCount;
        if (pr.total) totalAll = pr.total;
        var merged = (PICK.baseItems || []).slice();
        pr.items.forEach(function (c) {
          var k = String(c.id);
          if (!byId[k]) { byId[k] = c; merged.push(c); }
        });
        PICK.baseItems = merged;
        return chainFetch();
      });
    }
    return chainFetch().then(function () {
      if (!PICK.open || seq !== PICK.seq) return;
      var missing = 0, firstFound = "", archivedHit = false;
      targets.forEach(function (sid) {
        var c = byId[String(sid)];
        if (!c || (PICK.curUid && String(c.uid || "") !== String(PICK.curUid))) {
          PICK.selected.delete(sid);
          missing++;
        } else {
          PICK.selected.add(sid);
          if (pickIsArchived(c)) archivedHit = true;
          if (!firstFound) firstFound = sid;
        }
      });
      if (archivedHit) {
        PICK.hideArch = false;
        var ha = document.getElementById("wbtMpHideArch");
        if (ha) ha.checked = false;
      }
      if (missing > 0) {
        toast(missing === 1
          ? "该会话未找到（可能已删除、不属于当前账号，或未在当前加载范围内），可尝试搜索标题后手动勾选"
          : (missing + " 个会话未找到（可能已删除、不属于当前账号，或未在当前加载范围内），已去掉勾选；可搜索标题后手动勾选"), "warn");
      }
      if (firstFound) {
        var view = pickViewItems();
        var idx = view.findIndex(function (c) { return String(c.id) === String(firstFound); });
        if (idx >= 0) PICK.page = Math.floor(idx / PICK.ps) + 1;
        PICK.pendingLocateSid = firstFound;
      }
    });
  }

  function schedulePickLocate(sid) {
    PICK.pendingLocateSid = "";
    setTimeout(function () {
      if (!PICK.open) return;
      var wrap = document.getElementById("wbtMpCards");
      if (!wrap) return;
      var cards = wrap.querySelectorAll(".ins-card");
      var target = null;
      for (var i = 0; i < cards.length; i++) {
        if (cards[i].getAttribute("data-ins-sid") === String(sid)) { target = cards[i]; break; }
      }
      if (!target) return;
      try {
        var wRect = wrap.getBoundingClientRect(), tRect = target.getBoundingClientRect();
        wrap.scrollTop = Math.max(0, wrap.scrollTop + (tRect.top - wRect.top) - wrap.clientHeight / 2 + tRect.height / 2);
      } catch (e) {}
      target.classList.add("wbt-pm-target");
      setTimeout(function () { target.classList.remove("wbt-pm-target"); }, 2200);
    }, 50);
  }

  function updatePickLoadingUI() {
    var ld = document.getElementById("wbtMpLoading");
    if (ld) ld.hidden = !PICK.loading;
    var st = document.getElementById("wbtMpStatText");
    if (st && PICK.loading) st.textContent = "正在读取当前账号会话…";
  }

  function renderPickPager(total) {
    var pager = document.getElementById("wbtMpPager");
    if (!pager) return;
    if (!total) { pager.hidden = true; pager.innerHTML = ""; pager.__lastHtml = ""; return; }
    var ps = PICK.ps || 24;
    var totalPages = Math.max(1, Math.ceil(total / ps));
    var cur = Math.max(1, Math.min(totalPages, PICK.page));
    PICK.page = cur;
    pager.hidden = false;
    var nums = [];
    if (totalPages <= 7) { for (var i = 1; i <= totalPages; i++) nums.push(i); }
    else {
      var seen = { 1: true };
      seen[totalPages] = true;
      for (var p = cur - 2; p <= cur + 2; p++) if (p >= 1 && p <= totalPages) seen[p] = true;
      nums = Object.keys(seen).map(Number).sort(function (a, b) { return a - b; });
    }
    var pageBtns = "";
    for (var k = 0; k < nums.length; k++) {
      if (k > 0 && nums[k] - nums[k - 1] > 1) {
        if (nums[k] - nums[k - 1] === 2) pageBtns += '<button type="button" class="ins-pager-btn" data-wt-pm-page="' + (nums[k] - 1) + '">' + (nums[k] - 1) + '</button>';
        else pageBtns += '<span class="ins-pager-ellipsis" aria-hidden="true">…</span>';
      }
      var on = nums[k] === cur;
      pageBtns += '<button type="button" class="ins-pager-btn' + (on ? " is-on" : "") + '" data-wt-pm-page="' + nums[k] + '"' + (on ? ' aria-current="page"' : "") + ">" + nums[k] + "</button>";
    }
    var selHtml = '<select class="select slim" id="wbtMpPs" aria-label="每页显示条数">' +
      [12, 24, 48].map(function (n) { return '<option value="' + n + '"' + (n === ps ? " selected" : "") + ">" + n + " 条/页</option>"; }).join("") +
      "</select>";
    var html = '<span class="ins-pager-info">共 ' + total + " 个 · 第 " + cur + " / " + totalPages + " 页</span>" +
      '<div class="ins-pager-btns">' +
      '<button type="button" class="ins-pager-btn ins-pager-nav" data-wt-pm-page="prev"' + (cur <= 1 ? " disabled" : "") + ">上一页</button>" +
      pageBtns +
      '<button type="button" class="ins-pager-btn ins-pager-nav" data-wt-pm-page="next"' + (cur >= totalPages ? " disabled" : "") + ">下一页</button>" +
      '<span class="ins-pager-size">' + selHtml + "</span>" +
      "</div>";
    if (pager.__lastHtml !== html) {
      pager.innerHTML = html;
      pager.__lastHtml = html;
      enhance(pager);
    }
  }

  function renderPickCardsAndPager() {
    var cardsEl = document.getElementById("wbtMpCards");
    var emptyEl = document.getElementById("wbtMpEmpty");
    var stEl = document.getElementById("wbtMpStatText");
    if (!cardsEl) return;
    if (PICK.err) {
      cardsEl.innerHTML = "";
      if (emptyEl) { emptyEl.hidden = false; emptyEl.textContent = "读取会话失败：" + PICK.err; }
      if (stEl) stEl.textContent = "读取失败";
      renderPickPager(0);
      return;
    }
    var view = pickViewItems();
    var total = view.length;
    var ps = PICK.ps || 24;
    var tp = Math.max(1, Math.ceil(total / ps));
    if (PICK.page > tp) PICK.page = tp;
    if (PICK.page < 1) PICK.page = 1;
    var slice = view.slice((PICK.page - 1) * ps, PICK.page * ps);

    var b = bridge();
    var cardFn = (b && typeof b.insCardHtmlForPick === "function") ? b.insCardHtmlForPick : null;
    function oneCard(c) {
      var sid = String(c.id || "");
      var on = PICK.selected.has(sid);
      return cardFn ? cardFn(c, on) : '<article class="ins-card" data-ins-sid="' + pickEsc(sid) + '">' + pickEsc(c.title) + '</article>';
    }

    var bodyHtml = "";
    if (PICK.group) {
      var groups = [];
      var gIdx = {};
      slice.forEach(function (c) {
        var g = c.workspace || "未命名工作区";
        if (gIdx[g] === undefined) { gIdx[g] = groups.length; groups.push({ name: g, items: [] }); }
        groups[gIdx[g]].items.push(c);
      });
      bodyHtml = groups.map(function (g) {
        return '<div class="ins-group-title">' + pickEsc(g.name) + ' · ' + g.items.length + ' 个会话</div>' +
          g.items.map(oneCard).join("");
      }).join("");
    } else {
      bodyHtml = slice.map(oneCard).join("");
    }

    cardsEl.innerHTML = bodyHtml;
    if (emptyEl) {
      emptyEl.hidden = total > 0 || PICK.loading;
      emptyEl.textContent = "所选范围内没有匹配的会话。";
    }
    if (stEl) {
      var fromN = total ? (PICK.page - 1) * ps + 1 : 0;
      var toN = Math.min(PICK.page * ps, total);
      stEl.textContent = total ? ("显示 " + fromN + "–" + toN + " / 共 " + total + " 个") : "共 0 个";
    }
    renderPickPager(total);
    updatePickFooter();
  }

  function updatePickFooter() {
    var n = PICK.selected ? PICK.selected.size : 0;
    var cnt = document.getElementById("wbtMpSelCount");
    if (cnt) cnt.textContent = "已勾选 " + n + " 个";
    var clearBtn = document.getElementById("wbtMpClearSelBtn");
    if (clearBtn) clearBtn.disabled = n === 0;
  }

  function togglePickSid(sid) {
    sid = String(sid || "");
    if (!sid || !PICK.selected) return;
    var on = !PICK.selected.has(sid);
    if (on) PICK.selected.add(sid); else PICK.selected.delete(sid);
    var cards = document.querySelectorAll('#wbtMpCards .ins-card[data-ins-sid]');
    for (var i = 0; i < cards.length; i++) {
      if (cards[i].getAttribute("data-ins-sid") === sid) {
        cards[i].classList.toggle("is-picked", on);
        var btn = cards[i].querySelector("[data-wt-pick-sid]");
        if (btn) {
          btn.classList.toggle("is-on", on);
          btn.setAttribute("aria-pressed", on ? "true" : "false");
          btn.title = on ? "已勾选 · 再点一下取消" : "点一下勾选这条会话";
        }
        break;
      }
    }
    updatePickFooter();
  }

  function clearAllPickSelection() {
    if (!PICK.selected) return;
    PICK.selected.clear();
    document.querySelectorAll("#wbtMpCards .ins-card.is-picked").forEach(function (c) { c.classList.remove("is-picked"); });
    document.querySelectorAll("#wbtMpCards .ins-pick-btn.is-on").forEach(function (btn) {
      btn.classList.remove("is-on");
      btn.setAttribute("aria-pressed", "false");
      btn.title = "点一下勾选这条会话";
    });
    updatePickFooter();
  }

  function togglePickMsgPanel(forceOpen) {
    PICK.msgOpen = (typeof forceOpen === "boolean") ? forceOpen : !PICK.msgOpen;
    var panel = document.getElementById("wbtMpMsgPanel");
    var btn = document.getElementById("wbtMpMsgToggle");
    if (panel) panel.hidden = !PICK.msgOpen;
    if (btn) {
      btn.setAttribute("aria-expanded", PICK.msgOpen ? "true" : "false");
      btn.classList.toggle("is-on", PICK.msgOpen);
    }
  }

  function updatePickMsgUi(hintText) {
    var hint = document.getElementById("wbtMpMsgHint");
    if (hint) hint.textContent = hintText || "在当前登录账号的对话正文里找关键词，只挑出正文命中的会话";
    var chip = document.getElementById("wbtMpMsgChip");
    var chipTxt = document.getElementById("wbtMpMsgChipTxt");
    if (chip) {
      chip.hidden = !PICK.msgMatches;
      if (chipTxt) chipTxt.textContent = "对话检索过滤中 · 命中 " + (PICK.msgMatches ? Object.keys(PICK.msgMatches).length : 0) + " 个";
    }
  }

  function runPickMsgSearch() {
    if (PICK.msgSearching || !PICK.open) return;
    var qEl = document.getElementById("wbtMpMsgQ");
    var q = String((qEl && qEl.value) || PICK.msgQ || "").trim();
    if (!q) { toast("先输入要在对话正文里找的关键词", "warn"); if (qEl) qEl.focus(); return; }
    var b = bridge();
    if (!b || typeof b.searchMessagesForPick !== "function") { toast("对话检索接口未就绪", "err"); return; }
    PICK.msgQ = q;
    PICK.msgSearching = true;
    var seq = PICK.seq;
    updatePickMsgUi("正在检索当前账号的对话正文…");
    b.searchMessagesForPick({
      q: q,
      uid: PICK.curUid || "",
      all: pickDays() === null,
      days: pickDays() || 7,
      any: !!PICK.msgAny,
      hideArchived: false,
      limit: 60
    }).then(function (d) {
      if (!PICK.open || seq !== PICK.seq) return;
      PICK.msgSearching = false;
      if (d && d.ok === false) {
        PICK.msgMatches = null;
        updatePickMsgUi("对话检索失败：" + ((d.error && d.error.message) || d.message || "请稍后重试"));
        return;
      }
      var mm = {};
      ((d && d.sessions) || []).forEach(function (s) {
        if (s && s.id != null) {
          if (!PICK.curUid || !s.uid || String(s.uid) === String(PICK.curUid)) mm[String(s.id)] = s.matches || [];
        }
      });
      PICK.msgMatches = mm;
      PICK.page = 1;
      if (Object.keys(mm).length) updatePickMsgUi('按关键词「' + q + '」过滤，点卡片右下角「查看会话」可核对原文');
      else updatePickMsgUi('没有找到包含「' + q + '」的对话正文，可换个关键词或点「清空」恢复全部');
      renderPickCardsAndPager();
    }).catch(function (e) {
      if (!PICK.open || seq !== PICK.seq) return;
      PICK.msgSearching = false;
      updatePickMsgUi("对话检索失败：" + String((e && e.message) || e || "网络异常"));
    });
  }

  function clearPickMsgSearch() {
    PICK.msgMatches = null;
    PICK.msgQ = "";
    PICK.msgInfo = "";
    PICK.page = 1;
    var qEl = document.getElementById("wbtMpMsgQ");
    if (qEl) qEl.value = "";
    updatePickMsgUi("");
    renderPickCardsAndPager();
  }

  function submitManualPick() {
    var sids = PICK.selected ? Array.from(PICK.selected) : [];
    if (!sids.length) {
      toast("先点卡片左下角的打勾按钮，勾选要改名的会话", "warn");
      return;
    }
    var reqEl = document.getElementById("wbtMpReq");
    var reqText = reqEl ? String(reqEl.value || "").trim() : "";
    closeSubModal();
    openQuickTidy({ sids: sids, requirement: reqText });
  }

  // ---------- 自动命名整理总开关（开启前后端校验前置，未满足弹引导窗带去开共享配置） ----------
  function setAutoMasterEnabled(targetOn, opts) {
    opts = opts || {};
    if (S.autoMaster && S.autoMaster.busy) return Promise.resolve(false);
    if (!S.autoMaster) S.autoMaster = {};
    S.autoMaster.busy = true;
    renderAutoMasterCardOnly();
    return post({ action: "titles_auto_set", enabled: !!targetOn }).then(function (res) {
      S.autoMaster.busy = false;
      if (res && res.ok) {
        S.autoMaster.enabled = !!res.enabled;
        S.autoMaster.effective_enabled = !!res.effective_enabled;
        S.autoMaster.loaded = true;
        S.autoMaster.prereq = res.prereq || S.autoMaster.prereq;
        renderAutoMasterCardOnly();
        loadSyncState().then(function () { refreshPreview("keep"); });
        toast(res.report || (targetOn ? "已开启自动命名整理。" : "已关闭自动命名整理，之后只改当前登录账号。"), "ok");
        return true;
      }
      if (res && (res.need_share_all || (res.error && res.error.code === "SHARE_ALL_REQUIRED"))) {
        S.autoMaster.enabled = false;
        S.autoMaster.effective_enabled = false;
        S.autoMaster.loaded = true;
        S.autoMaster.prereq = res.prereq || S.autoMaster.prereq;
        renderAutoMasterCardOnly();
        openAutoGuideModal(res.prereq || (S.autoMaster && S.autoMaster.prereq) || {});
        return false;
      }
      toast("切换自动命名整理失败：" + errMsg(res), "err");
      loadAutoMaster().then(renderAutoMasterCardOnly);
      return false;
    }, function () {
      S.autoMaster.busy = false;
      renderAutoMasterCardOnly();
      toast("本地服务连接没响应，请稍后重试。", "err");
      return false;
    });
  }

  function openAutoGuideModal(prereq) {
    prereq = prereq || {};
    var scopeOk = prereq.scope_all_ok !== false;
    var groupOk = !!prereq.group_enabled_ok;
    function rowOk(ok, label, curTxt) {
      return '<div class="wbt-ag-row">' +
        '<div class="wbt-ag-l"><span class="wbt-ag-dot ' + (ok ? "ok" : "warn") + '"></span><div><b>' + esc(label) + '</b>' + (curTxt ? '<small>' + esc(curTxt) + '</small>' : '') + '</div></div>' +
        '<span class="wbt-ag-tag ' + (ok ? "ok" : "warn") + '">' + (ok ? "已满足" : "待开启") + '</span></div>';
    }
    var box = openSubModal(
      headHtml("还差一步就能开启自动命名整理", "自动命名整理需要和全账号共享圈一起工作，开启前会帮你检查共享范围", "", "sub") +
      '<div class="wbt-dlg-body">' +
        '<div class="wbt-ag-list">' +
          rowOk(scopeOk, "对话迁移已开启全部账号共享全部对话", scopeOk ? "" : ("当前共享范围：" + (prereq.scope_mode_label || "未配置"))) +
          rowOk(groupOk, "分组跟随里的共享圈规则已启用", groupOk ? ((prereq.group_name || "全账号共享圈") + " · 覆盖 " + (prereq.target_count || 0) + " 个目标账号") : (prereq.group_name || "")) +
        '</div>' +
        '<div class="wbt-ag-tip">点下面按钮打开共享配置向导，已经帮你预选「全部账号共享全部对话」。你按提示点完成后，会自动回到这里并帮你开启自动命名整理。</div>' +
      '</div>' +
      '<div class="wbt-dlg-foot"><span></span><div class="wbt-foot-r" style="display:flex;gap:8px">' +
        '<button type="button" class="btn ghost" data-wt-sub-close="1">暂不开启</button>' +
        '<button type="button" class="btn primary" id="wbtGoOpenShareAllBtn">去开启全部账号共享全部对话</button>' +
      '</div></div>',
      false
    );
    box.classList.add("wbt-auto-guide-modal");
    var btn = document.getElementById("wbtGoOpenShareAllBtn");
    if (btn) btn.addEventListener("click", function () {
      S.pendingAutoTidyOn = true;
      closeSubModal();
      if (window.WBTSettings && typeof window.WBTSettings.openGuide === "function") {
        window.WBTSettings.openGuide(true, { preferIntent: "all", returnTo: "titles" });
      } else {
        S.pendingAutoTidyOn = false;
        toast("共享配置向导还没加载好，请刷新页面后重试。", "err");
      }
    });
  }

  function switchToTitlesTab() {
    try { sessionStorage.removeItem(SS_FROM_TITLES); } catch (e) {}
    try {
      var u = new URL(location.href);
      u.searchParams.set("view", "insights");
      u.searchParams.set("itab", "titles");
      u.searchParams.delete("titleSyncSetup");
      u.searchParams.delete("fromTitles");
      history.replaceState(null, "", u.pathname + u.search);
    } catch (e) {}
    var b = bridge();
    if (b && b.setView) b.setView("insights");
    var tabBtn = document.querySelector('.ins-subnav [data-instab="titles"]');
    if (tabBtn) tabBtn.click();
    var pane = document.getElementById("insPane-titles");
    if (pane) {
      pane.hidden = false;
      ["insPane-sessions", "insPane-charts"].forEach(function (id) { var el = document.getElementById(id); if (el) el.hidden = true; });
    }
    S.mode = "simple";
    onShow();
  }

  function highlightAutoMasterCard() {
    setTimeout(function () {
      var card = document.getElementById("wbtAutoMasterCard");
      if (!card) return;
      card.classList.add("wbt-flash");
      if (S.migHighlightTimer) clearTimeout(S.migHighlightTimer);
      S.migHighlightTimer = setTimeout(function () { card.classList.remove("wbt-flash"); }, 3200);
      try {
        var r = card.getBoundingClientRect();
        window.scrollTo({ top: Math.max(0, window.pageYOffset + r.top - 110), behavior: "smooth" });
      } catch (e) {}
    }, 120);
  }

  function consumePendingFocusSid() {
    var sid = S.pendingFocusSid || "";
    if (!sid) {
      try { sid = sessionStorage.getItem("wbt-rename-target-sid") || ""; } catch (e) {}
    }
    if (!sid) return;
    S.pendingFocusSid = "";
    try { sessionStorage.removeItem("wbt-rename-target-sid"); } catch (e) {}
    focusSessionForRenameNow(sid, 0);
  }

function focusSessionForRenameNow(sid, attempt) {
    attempt = attempt || 0;
    var pane = document.getElementById("insPane-titles");
    if (pane && pane.hidden) return;
    if (!S.homeReady || S.showInflight) {
      if (attempt < 20) setTimeout(function () { focusSessionForRenameNow(sid, attempt + 1); }, 240);
      return;
    }
    S.pendingFocusSid = "";
    S.renameFocusSid = "";
    try { sessionStorage.removeItem("wbt-rename-target-sid"); } catch (e) {}
    openManualPickModal([String(sid)]);
  }

  function focusSessionForRename(sid) {
    sid = String(sid || "").trim();
    if (!sid) return;
    try { sessionStorage.setItem("wbt-rename-target-sid", sid); } catch (e) {}
    S.pendingFocusSid = sid;
    switchToTitlesTab();
    setTimeout(function () { if (S.pendingFocusSid) consumePendingFocusSid(); }, 450);
  }

  // ---------- 回滚（预检 → 复制 AI 指令 / 本地离线恢复） ----------
  function openRollbackModal(batchId) {
    if (!batchId) return;
    var b = S.batches.filter(function (x) { return (x.id || x.plan_id) === batchId; })[0] || {};
    var box = openSubModal(
      headHtml("回滚这次改名？", esc((b.time_text || "") + " · " + (b.pol_name || "改名批次")), "", "sub") +
      '<div class="wbt-dlg-body"><div class="wbt-callout">正在做回滚前预检（只读检查当前标题，不会改任何数据）…</div></div>' +
      '<div class="wbt-dlg-foot"><span class="wbt-muted-xs">哈希守卫：你后来又手动改过的名字会自动跳过</span><button type="button" class="btn ghost" data-wt-sub-close="1">取消</button></div>',
      false
    );
    post({ action: "titles_rollback", batch_id: batchId, via: "prepare-mcp", dry_run: true }).then(function (res) {
      if (!res || !res.ok) {
        box.innerHTML = headHtml("回滚这次改名？", "", "", "sub") +
          '<div class="wbt-dlg-body"><div class="wbt-callout err">' + esc(errMsg(res, "回滚预检失败")) + '</div></div>' +
          '<div class="wbt-dlg-foot"><span></span><button type="button" class="btn ghost" data-wt-sub-close="1">关闭</button></div>';
        box.querySelectorAll("[data-wt-sub-close]").forEach(function (x) { x.addEventListener("click", closeSubModal); });
        return;
      }
      var restorable = Number(res.restorable || (res.items ? res.items.length : 0) || 0);
      var skippedMod = Array.isArray(res.skipped_modified) ? res.skipped_modified.length : Number(res.skipped_modified || 0);
      box.innerHTML =
        headHtml("回滚这次改名？", esc((b.time_text || "") + " · " + (b.pol_name || "改名批次")), "", "sub") +
        '<div class="wbt-dlg-body">' +
          '<div class="wbt-callout info" style="margin-bottom:12px">预检结果：可安全还原 <b>' + restorable + '</b> 个标题' + (skippedMod ? '，其中 <b>' + skippedMod + '</b> 个你后来又改过，已自动跳过不覆盖' : '') + '。</div>' +
          '<div style="display:flex;flex-direction:column;gap:10px">' +
            '<button type="button" class="wbt-rb-opt" data-wt-rb-ai="1"><b>方式 1：复制回滚指令给 AI（推荐 · 在线即时刷新）</b><span>粘贴到 WorkBuddy 对话发送，AI 会用官方工具恢复标题并自动写回账本；副本本地行 AI 会自动选择精确离线恢复。</span></button>' +
            '<button type="button" class="wbt-rb-opt" data-wt-rb-sql="1"><b>方式 2：直接本地恢复（可精确去掉手动锁）</b><span>直接恢复原标题与原本的手动锁状态。客户端开着时界面不会立即刷新，需稍后重开列表或重启软件。</span></button>' +
          '</div>' +
          '<div id="wbtRbStatus" class="wbt-muted-xs" style="margin-top:12px"></div>' +
        '</div>' +
        '<div class="wbt-dlg-foot"><span class="wbt-muted-xs">还原过程只改标题，不动聊天正文</span><button type="button" class="btn ghost" data-wt-sub-close="1">关闭</button></div>';
      box.querySelectorAll("[data-wt-sub-close]").forEach(function (x) { x.addEventListener("click", closeSubModal); });
      box.querySelector('[data-wt-rb-ai]').addEventListener("click", function () { doRollbackCopyAi(batchId, box); });
      box.querySelector('[data-wt-rb-sql]').addEventListener("click", function () { doRollbackSqlite(batchId, box); });
    });
  }

  function cliPathText() {
    return 'wb_toolbox.py';
  }

  function buildRollbackPrompt(batchId, dryRes) {
    return "请帮我用 workbuddy-toolbox 技能回滚一批会话标题修改（批次号 batch_id = " + batchId + "）。\n\n" +
      "要求：只还原这个批次里还没有被二次改动的会话；如果某条标题在我改名之后又被我手动改过（预检 skipped_modified），请跳过不要覆盖。\n\n" +
      "执行步骤（用 Python 运行 <workbuddy-toolbox技能目录>/scripts/" + cliPathText() + "）：\n" +
      "1. 先运行只读预检确认可还原项：\n   python \"<技能目录>/scripts/wb_toolbox.py\" titles rollback --batch-id " + batchId + " --via prepare-mcp --dry-run\n" +
      "2. 对预检中当前登录账号的行（含本地与云端支持项）运行：\n   python \"<技能目录>/scripts/wb_toolbox.py\" titles rollback --batch-id " + batchId + " --via prepare-mcp --confirmed\n" +
      "   拿到返回的 mcp_calls 列表（每项含 conversationId 与 title），用 ToolSearch 加载官方工具 workbuddy_app_set_conversation_title，逐条 DeferExecuteTool 写回原标题。\n" +
      "3. 把官方工具返回结果整理成 [{sid, ok, message?}] JSON 写入临时文件，运行：\n   python \"<技能目录>/scripts/wb_toolbox.py\" titles record --plan-id " + batchId + " --results-file <路径> --phase rollback\n" +
      "   将对应记录标为已回滚。\n" +
      "4. 若预检中有非当前账号的本地同步副本行（官方工具改不到它们）或我明确需要彻底去掉 custom_title 手动锁，则在确认没有二次手改的前提下执行离线精确还原：\n   python \"<技能目录>/scripts/wb_toolbox.py\" titles rollback --batch-id " + batchId + " --via sqlite --dry-run\n   确认后加 --confirmed --allow-while-client-running 执行。\n" +
      "5. 完成后简洁告诉我恢复了多少个、跳过了哪几个及原因。";
  }

  function doRollbackCopyAi(batchId, box) {
    var st = document.getElementById("wbtRbStatus");
    if (st) st.textContent = "正在生成回滚指令并复制…";
    post({ action: "titles_rollback", batch_id: batchId, via: "prepare-mcp", dry_run: true }).then(function (res) {
      if (!res || !res.ok) {
        if (st) st.innerHTML = '<div class="wbt-callout warn">预检失败：' + esc(errMsg(res)) + '，请稍后重试。</div>';
        toast("回滚预检失败：" + errMsg(res), "err");
        return;
      }
      var promptText = buildRollbackPrompt(batchId, res);
      return copyText(promptText).then(function (ok) {
        if (!ok) { toast("自动复制失败，请检查浏览器剪贴板权限后重试。", "err"); if (st) st.textContent = "复制失败，请重试。"; return; }
        if (st) st.innerHTML = '<div class="wbt-callout info"><b>已复制回滚指令！</b>请粘贴到 WorkBuddy 对话里发送，AI 会用官方工具恢复这些标题。<br>若需连其他账号本地副本精确还原（含解除手动锁），选上方「方式 2 直接本地恢复」。</div>' +
          '<div style="margin-top:8px;display:flex;gap:8px;flex-wrap:wrap"><button type="button" class="btn small primary" id="wbtRbOpenWbBtn">帮我唤起 WorkBuddy 窗口</button><button type="button" class="btn small ghost" id="wbtRbRefreshBtn">我已执行完，立即刷新状态</button></div>';
        var ob = document.getElementById("wbtRbOpenWbBtn"), rb = document.getElementById("wbtRbRefreshBtn");
        if (ob) ob.addEventListener("click", function () { post({ action: "titles_focus_client" }); });
        if (rb) rb.addEventListener("click", function () { loadBatches().then(function () { refreshPreview("keep"); }); toast("已刷新改名记录。", "ok"); });
        startBatchWatch(batchId);
      });
    });
  }

  function clearBatchWatch() {
    batchWatchSeq++;
    if (batchWatchTimer) { clearTimeout(batchWatchTimer); batchWatchTimer = null; }
  }

  function startBatchWatch(batchId) {
    clearBatchWatch();
    var watchSeq = batchWatchSeq;
    var deadline = Date.now() + 120000;
    function tick() {
      if (watchSeq !== batchWatchSeq) return;
      if (Date.now() > deadline) { batchWatchTimer = null; return; }
      post({ action: "titles_batches", limit: 30 }).then(function (res) {
        if (watchSeq !== batchWatchSeq) return;
        if (res && res.ok) {
          S.batches = realHistoryBatches(res.batches);
          renderHistoryCardOnly();
          var b = S.batches.filter(function (x) { return (x.id || x.plan_id) === batchId; })[0];
          // can_rollback=false 表示已没有 applied/unchanged 可回滚行（兼容部分回滚）
          if (b && (b.rolled_back || b.can_rollback === false || b.status === "rolled_back")) {
            batchWatchTimer = null;
            refreshPreview("keep");
            return;
          }
        }
        batchWatchTimer = setTimeout(tick, 3000);
      });
    }
    batchWatchTimer = setTimeout(tick, 3000);
  }

  function doRollbackSqlite(batchId, box) {
    confirmSub({
      title: "确认本地直接恢复？",
      sub: "哈希守卫保护：你后来又改过的会跳过",
      html: '<div class="wbt-callout warn">本地会话将直接恢复原标题（含解除手动锁）。客户端运行中直接改库不会立即刷新内存，需稍后重开侧边栏列表或重启软件才能完全显示。</div>',
      okText: "确认恢复",
      hint: "会先自动备份数据库再写入"
    }).then(function (ok) {
      if (!ok) return;
      var st = document.getElementById("wbtRbStatus");
      if (st) st.textContent = "正在本地恢复标题…";
      post({
        action: "titles_rollback", batch_id: batchId, via: "sqlite", dry_run: false,
        confirmed: true, allow_while_client_running: true
      }).then(function (res) {
        if (!res || !res.ok) {
          if (st) st.textContent = "恢复失败：" + errMsg(res);
          toast("恢复失败：" + errMsg(res), "err");
          return;
        }
        var sum = res.summary || {};
        toast("已恢复 " + (sum.restored != null ? sum.restored : "") + " 个标题" + (sum.skipped ? "，跳过 " + sum.skipped + " 个" : "") + "。重开侧边栏列表后可见。", "ok");
        closeSubModal();
        Promise.all([loadBatches(), refreshPreview("keep")]);
      });
    });
  }


  // ---------- 策略管理弹窗：列表 / 现成推荐 / 3 步向导 / 内嵌模板编辑 ----------
  var TPL_TEXT_CACHE = {};   // blocks签名 -> {text, samples}

  function blocksForPolicyPreview(d) {
    var t = tplById(d.tpl_id);
    var base = (d.custom_blocks && d.custom_blocks.length) ? d.custom_blocks : (t ? t.blocks : [{ t: "date" }, { t: "sep", v: "｜" }, { t: "summary" }]);
    var blocks = clone(base) || [];
    var sep = String(d.sep_override || "").trim();
    if (sep) blocks.forEach(function (b) { if (b.t === "sep") b.v = sep; });
    return blocks;
  }

  function templatePreviewCached(d) {
    var blocks = blocksForPolicyPreview(d);
    var spec = { blocks: blocks, max_len: d.max_len || 28, rule_only: !!d.rule_only, cloud_result: !!d.cloud_result, style: d.style || "clean" };
    var key = JSON.stringify(spec);
    if (TPL_TEXT_CACHE[key]) return Promise.resolve(TPL_TEXT_CACHE[key]);
    return post(Object.assign({ action: "titles_template_preview" }, spec)).then(function (res) {
      if (res && res.ok) TPL_TEXT_CACHE[key] = res;
      return res;
    });
  }

  function openPolicyManager(opts) {
    init();
    ensureModalLayers();
    opts = opts || {};
    PM.confirmDeleteId = null;
    if (opts.view) PM.view = opts.view;
    else PM.view = "list";
    renderPolicyManager();
  }

  function openPolicyManagerList() {
    PM.view = "list";
    PM.confirmDeleteId = null;
    renderPolicyManager();
  }

  function renderPolicyManager() {
    if (!PM.open && document.getElementById("wbtPolMask") && !document.getElementById("wbtPolMask").classList.contains("show")) {
      PM.open = true;
    }
    if (PM.view === "list") return renderPMList();
    if (PM.view === "pick") { startNewWizard(null); return; }
    if (PM.view === "wizard") return renderPMWizard();
    if (PM.view === "tplEdit") return renderPMTemplateEditor();
  }

  function renderPMList() {
    var confirmBar = "";
    if (PM.confirmDeleteId) {
      var dp = S.policies.filter(function (p) { return p.id === PM.confirmDeleteId; })[0];
      if (dp) {
        confirmBar = '<div class="wbt-inline-confirm"><span>确定删除策略「<b>' + esc(dp.name) + '</b>」吗？（不会影响已经改过的标题）</span>' +
          '<div class="field-row" style="flex-wrap:nowrap;gap:8px"><button type="button" class="btn small ghost" id="wbtCancelDelPol">取消</button>' +
          '<button type="button" class="btn small" id="wbtDoDelPol" style="background:var(--danger);color:#fff;border-color:var(--danger)">确认删除</button></div></div>';
      } else PM.confirmDeleteId = null;
    }

    var tiles = S.policies.map(function (p) {
      var isCur = p.id === S.policyId;
      var pSync = groupSyncOn(p);
      var cached = TPL_TEXT_CACHE[JSON.stringify({ blocks: blocksForPolicyPreview(p), max_len: p.max_len || 28, rule_only: !!p.rule_only, cloud_result: !!p.cloud_result, style: p.style || "clean" })];
      var eg = cached ? cached.text : "示例生成中…";
      var syncLabel = masterSyncOn() ? "副本同步随总开关" : "只改当前账号";
      return '<div class="wbt-pol-tile' + (isCur ? " is-current" : "") + '" data-wt-pol-use="' + esc(p.id) + '" role="button" tabindex="0" title="点击使用这个策略">' +
        '<button type="button" class="wbt-dots-btn" data-wt-pol-dots="' + esc(p.id) + '" title="更多操作（编辑 / 删除）" aria-label="策略更多操作">⋯</button>' +
        '<div class="wbt-pol-tile-title">' + esc(p.name) + '</div>' +
        '<div class="wbt-pol-tile-eg" data-wt-tile-eg="' + esc(p.id) + '">' + esc(eg) + '</div>' +
        '<div class="wbt-pol-tile-tags">' + (isCur ? '<span class="wbt-badge brand">使用中</span>' : "") +
          '<span>' + (p.rule_only ? "纯规则 0 积分" : costCapText(p.cost_cap)) + '</span><span>·</span><span>' + esc(syncLabel) + '</span>' +
        '</div></div>';
    }).join("");
    if (!S.policies.length) tiles = '<div class="wbt-empty" style="grid-column:1/-1">还没有可用策略，点右上角「+ 新建策略」或底部恢复默认。</div>';

    var html =
      headHtml("切换 / 管理策略", "点卡片直接用；点右上角 ⋯ 可以编辑或删除。共 " + S.policies.length + " 套（框内滚动看更多）",
        '<button type="button" class="btn primary small" id="wbtPmNewBtn">+ 新建策略</button>', "main") +
      '<div class="wbt-dlg-body" style="overflow:visible">' + confirmBar +
        '<div class="wbt-pol-grid-scroll" id="wbtPolGridScroll">' + tiles + '</div>' +
      '</div>' +
      '<div class="wbt-dlg-foot"><button type="button" class="btn small ghost" id="wbtResetPolsBtn">恢复内置默认策略</button><span class="wbt-muted-xs">策略只保存在工具箱本地，改名前仍会给你看预览</span></div>';

    setMainModalHtml(html);
    attachTrack(document.getElementById("wbtPolGridScroll"));

    // 异步填充策略卡真实示例（来自后端模板预览，非硬编码）
    S.policies.forEach(function (p) {
      templatePreviewCached(p).then(function (res) {
        var el = document.querySelector('[data-wt-tile-eg="' + cssEsc(p.id) + '"]');
        if (el && res && res.ok) el.textContent = res.text || res.samples && res.samples[0] && res.samples[0].new || "—";
      });
    });

    document.getElementById("wbtPmNewBtn").addEventListener("click", function () { startNewWizard(null); });
    document.getElementById("wbtResetPolsBtn").addEventListener("click", function () {
      post({ action: "titles_policy_reset" }).then(function (res) {
        if (!res || !res.ok) { toast("恢复默认失败：" + errMsg(res), "err"); return; }
        S.policies = (res.policies || []).map(normalizePolicy);
        renderPMList();
        toast("已补回内置默认策略（你的自定义策略保留）。", "ok");
      });
    });
    var cd = document.getElementById("wbtCancelDelPol"), dd = document.getElementById("wbtDoDelPol");
    if (cd) cd.addEventListener("click", function () { PM.confirmDeleteId = null; renderPMList(); });
    if (dd) dd.addEventListener("click", function () { doDeletePolicy(PM.confirmDeleteId); });

    document.querySelectorAll("[data-wt-pol-dots]").forEach(function (btn) {
      btn.addEventListener("click", function (e) {
        e.stopPropagation();
        openDotsMenu(btn, btn.getAttribute("data-wt-pol-dots"));
      });
    });
    document.querySelectorAll("[data-wt-pol-use]").forEach(function (card) {
      card.addEventListener("click", function (e) {
        if (e.target.closest(".wbt-dots-btn")) return;
        selectPolicyAndClose(card.getAttribute("data-wt-pol-use"));
      });
      card.addEventListener("keydown", function (e) {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); selectPolicyAndClose(card.getAttribute("data-wt-pol-use")); }
      });
    });
  }

  function cssEsc(s) { return String(s).replace(/"/g, '\\"'); }

  function openDotsMenu(btn, id) {
    var menu = document.getElementById("wbtMenuPop");
    if (!menu) return;
    if (menu.classList.contains("open") && menu.getAttribute("data-for-id") === id) { closeDotsMenu(); return; }
    var iconEdit = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5Z"/></svg>';
    var iconDel = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14M10 11v5M14 11v5"/></svg>';
    menu.setAttribute("data-for-id", id);
    menu.innerHTML =
      '<button type="button" class="wbt-menu-item" data-wt-menu-act="edit" data-wt-pid="' + esc(id) + '">' + iconEdit + '<span>编辑</span></button>' +
      '<button type="button" class="wbt-menu-item danger" data-wt-menu-act="delete" data-wt-pid="' + esc(id) + '">' + iconDel + '<span>删除</span></button>';
    var r = btn.getBoundingClientRect();
    var left = Math.max(10, Math.min(window.innerWidth - 150, r.right - 136));
    var top = r.bottom + 5;
    if (top + 96 > window.innerHeight) top = r.top - 98;
    menu.style.left = Math.round(left) + "px";
    menu.style.top = Math.round(top) + "px";
    menu.classList.add("open");
  }
  function closeDotsMenu() {
    var m = document.getElementById("wbtMenuPop");
    if (m) { m.classList.remove("open"); m.removeAttribute("data-for-id"); }
  }

  function doDeletePolicy(id) {
    if (!id) return;
    post({ action: "titles_policy_delete", id: id }).then(function (res) {
      if (!res || !res.ok) { toast("删除失败：" + errMsg(res), "err"); return; }
      S.policies = (res.policies || S.policies.filter(function (p) { return p.id !== id; })).map(normalizePolicy);
      if (S.policyId === id && S.policies.length) {
        selectPolicyAndClose(S.policies[0].id, true);
        PM.view = "list";
        renderPMList();
        document.getElementById("wbtPolMask").classList.add("show");
        PM.open = true;
      } else renderPMList();
      PM.confirmDeleteId = null;
      toast("已删除该策略。", "ok");
    });
  }

  function selectPolicyAndClose(id, silent) {
    var p = S.policies.filter(function (x) { return x.id === id; })[0];
    if (!p) return;
    S.policyId = id;
    lsSetPolId(id);
    S.workPolicy = normalizePolicy(clone(p));
    S.homeFilter = "policy";
    S.searchQ = "";
    S.forceIds = [];
    S.draftEdits = {};
    S.selected = new Set();
    closePolicyManager();
    if (S.mode === "pro") { S.mode = "simple"; }
    renderHomeAll();
    refreshPreview("reset").then(function () { refreshPreviewChainRefresh(); });
    if (!silent) toast("已切换为策略「" + (p.name || "") + "」。", "ok");
  }

  function refreshPreviewChainRefresh() {
    loadSyncState();
  }

  function findSharedPolicy() {
    var list = S.policies.filter(function (p) { return p.id === "pol-sync-demo"; });
    return list[0] || null;
  }

  function switchToSharedPolicy() {
    var existing = findSharedPolicy();
    if (existing) {
      if (!existing.sync_all_accounts) {
        // 用户在「全部账号同步」入口点切到全账号共享策略时，顺带把同步开关勾上
        var nextEx = clone(existing);
        nextEx.sync_all_accounts = true;
        post({ action: "titles_policy_save", policy: nextEx, as_new: false }).then(function (res) {
          if (!res || !res.ok) { toast("保存全账号同步策略失败：" + errMsg(res), "err"); return; }
          if (res.policies) S.policies = res.policies.map(normalizePolicy);
          selectPolicyAndClose(existing.id);
        });
      } else {
        selectPolicyAndClose(existing.id);
      }
      return;
    }
    var fresh = normalizePolicy({
      id: "pol-sync-demo",
      name: "全账号同步整理（预设）",
      scope: "all",
      group_id: DEFAULT_GROUP_ID,
      sync_all_accounts: true,
      tpl_id: "t-proj-date",
      max_len: 28
    });
    post({ action: "titles_policy_save", policy: fresh, as_new: false }).then(function (res) {
      if (!res || !res.ok) { toast("切换全账号共享策略失败：" + errMsg(res), "err"); return; }
      if (res.policies) S.policies = res.policies.map(normalizePolicy);
      else if (res.policy) S.policies.push(normalizePolicy(res.policy));
      var target = (res.policy && normalizePolicy(res.policy)) || fresh;
      var pid = target.id || fresh.id;
      S.policyId = pid; lsSetPolId(pid); S.workPolicy = normalizePolicy(clone(target));
      S.homeFilter = "policy"; S.searchQ = ""; S.forceIds = []; S.draftEdits = {}; S.selected = new Set();
      closePolicyManager();
      S.mode = "simple";
      renderHomeAll();
      refreshPreview("reset").then(refreshPreviewChainRefresh);
      toast("已切到全账号共享策略「" + (target.name || "") + "」。", "ok");
    });
  }

  function toggleSharedSync() {
    var pol = curWorkPolicy();
    if (!isSharedSyncPol(pol)) return;
    var next = clone(pol);
    next.sync_all_accounts = !pol.sync_all_accounts;
    post({ action: "titles_policy_save", policy: next, as_new: false }).then(function (res) {
      if (!res || !res.ok) { toast("保存策略失败：" + errMsg(res), "err"); return; }
      if (res.policies) S.policies = res.policies.map(normalizePolicy);
      var target = (res.policy && normalizePolicy(res.policy)) || normalizePolicy(next);
      S.policyId = target.id || S.policyId;
      lsSetPolId(S.policyId);
      S.workPolicy = normalizePolicy(clone(target));
      S.showSyncDetail = false;
      renderHomeAll();
      refreshPreview("reset").then(refreshPreviewChainRefresh);
      toast(target.sync_all_accounts ? "已开启全部账号同步命名。" : "已暂停全部账号同步命名，只改当前本机。", "ok");
    });
  }

  function goTitlesAndUseShared() {
    var b = bridge();
    try {
      var u = new URL(location.href);
      u.searchParams.set("view", "insights");
      u.searchParams.set("itab", "titles");
      u.searchParams.delete("fromTitles");
      u.searchParams.delete("titleSyncSetup");
      history.replaceState(null, "", u.pathname + u.search);
    } catch (e) {}
    if (b && b.setView) b.setView("insights");
    var tabBtn = document.querySelector('.ins-subnav [data-instab="titles"]');
    if (tabBtn) tabBtn.click();
    var pane = document.getElementById("insPane-titles");
    if (pane) {
      pane.hidden = false;
      ["insPane-sessions", "insPane-charts"].forEach(function (id) { var el = document.getElementById(id); if (el) el.hidden = true; });
    }
    S.mode = "simple";
    switchToSharedPolicy();
  }

  function startEditPolicy(id) {
    var p = S.policies.filter(function (x) { return x.id === id; })[0];
    if (!p) return;
    PM.view = "wizard";
    PM.draft = normalizePolicy(clone(p));
    PM.editId = id;
    PM.step = 2;
    PM.returnFromPro = false;
    closeDotsMenu();
    document.getElementById("wbtPolMask").classList.add("show");
    PM.open = true;
    renderPMWizard();
  }

  function startNewWizard(prefillPolicy, opts) {
    var base = prefillPolicy ? clone(prefillPolicy) : {
      scope: "smart", project: "", family_group: "", family_root_sid: "",
      protect_manual: true, skip_empty: true,
      tpl_id: "t-date-topic", custom_blocks: null, sep_override: "", style: "clean", max_len: 28,
      rule_only: false, model_ids: ["hy4.1-flash", "glm-5.3-flash"], cost_cap: "free", fallback: "auto",
      cloud_result: false, sync_all_accounts: false, replica_manual: "keep"
    };
    var d = normalizePolicy(base);
    d.id = ""; d.builtin = false; d.sync_all_accounts = false; d.group_id = "";
    d.name = prefillPolicy ? ((prefillPolicy.name || "") + "（副本）") : "";
    PM.view = "wizard";
    PM.draft = d;
    PM.editId = null;
    PM.step = 2;
    PM.sampleShift = 0;
    PM.returnFromPro = !!(opts && opts.fromPro);
    document.getElementById("wbtPolMask").classList.add("show");
    PM.open = true;
    renderPMWizard();
  }

  // 新建第一屏：先挑现成策略
  function renderPMPick() {
    var presets = builtinPresetList();
    var cards = presets.map(function (p) {
      var cached = TPL_TEXT_CACHE[JSON.stringify({ blocks: blocksForPolicyPreview(p), max_len: p.max_len || 28, rule_only: !!p.rule_only, cloud_result: !!p.cloud_result, style: p.style || "clean" })];
      return '<div class="wbt-tpl-card" data-wt-pick-ready="' + p.id + '" role="button" tabindex="0">' +
        '<div class="wbt-tpl-card-top"><b>' + esc(p.name) + '</b><span class="wbt-badge ' + (p.rule_only ? "purple" : "brand") + '">' + (p.rule_only ? "0 积分" : "免费优先") + '</span></div>' +
        '<div class="wbt-tpl-card-eg" data-wt-tile-eg="' + p.id + '">' + esc(cached ? cached.text : "预览生成中…") + '</div>' +
        '<small>' + esc(scopeSummaryPlain(p)) + '</small></div>';
    }).join("");

    var html =
      headHtml("新建命名策略", "先挑一个现成的策略直接用；都不满意再一步步配", '<button type="button" class="btn small ghost" id="wbtPickBackBtn">← 策略列表</button>', "main") +
      '<div class="wbt-dlg-body">' +
        '<div class="wbt-tpl-gallery">' + cards + '</div>' +
        '<div class="wbt-callout info" style="margin-top:16px;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">' +
          '<div><b>上面这些都不满意？</b><span> 按你的喜好一步步选；最后如果和已有规则重复，会优先推荐你用现成的。</span></div>' +
          '<button type="button" class="btn primary" id="wbtStartWizardBtn">都不满意？自己一步步配 →</button>' +
        '</div>' +
      '</div>' +
      '<div class="wbt-dlg-foot"><span class="wbt-muted-xs">点上面的现成策略卡即可直接选用，无需再走下一步</span><button type="button" class="btn ghost" data-wt-close="1">取消</button></div>';

    setMainModalHtml(html);
    presets.forEach(function (p) {
      templatePreviewCached(p).then(function (res) {
        var el = document.querySelector('[data-wt-tile-eg="' + p.id + '"]');
        if (el && res && res.ok) el.textContent = res.text || "—";
      });
    });
    document.getElementById("wbtPickBackBtn").addEventListener("click", openPolicyManagerList);
    document.getElementById("wbtStartWizardBtn").addEventListener("click", function () { startNewWizard(null); });
    document.querySelectorAll("[data-wt-pick-ready]").forEach(function (c) {
      c.addEventListener("click", function () {
        var rid = c.getAttribute("data-wt-pick-ready");
        var existing = S.policies.filter(function (p) { return p.id === rid; })[0];
        if (existing) { selectPolicyAndClose(existing.id); return; }
        var preset = presets.filter(function (x) { return x.id === rid; })[0];
        post({ action: "titles_policy_save", policy: clone(preset), as_new: false }).then(function (res) {
          if (!res || !res.ok) { toast("启用策略失败：" + errMsg(res), "err"); return; }
          if (res.policies) S.policies = res.policies.map(normalizePolicy);
          else if (res.policy) S.policies.push(normalizePolicy(res.policy));
          var targetId = (res.policy && res.policy.id) || rid;
          if (!S.policies.some(function (p) { return p.id === targetId; }) && res.policy) S.policies.push(normalizePolicy(res.policy));
          selectPolicyAndClose(targetId);
        });
      });
    });
  }

  // ---------- 向导 ----------
  function renderPMWizard() {
    var d = normalizePolicy(PM.draft);
    PM.draft = d;
    PM.step = 2; // 第三轮：策略配置单页化，只保留「标题样式」

    var backLabel = PM.returnFromPro ? "返回" : "返回策略列表";
    var html =
      headHtml(PM.editId ? "编辑策略" : "新建命名策略", "只配标题样式：模板、排布、命名风格、长度和分隔符；右侧实时预览效果",
        '<button type="button" class="btn small ghost" id="wbtWBackListBtn">' + backLabel + '</button>', "main") +
      '<div class="wbt-dlg-body">' +
        '<div class="wbt-w-name-row">' +
          '<span class="wbt-w-name-lbl">策略名称</span>' +
          '<input type="text" class="input" id="wbtWPolName" maxlength="26" placeholder="留空则按所选模板自动起名" value="' + esc(d.name || "") + '">' +
          '<span class="wbt-muted-xs">' + (PM.editId ? "正在修改这套策略的标题样式" : "干净的新草稿，不带入现有策略参数") + '</span>' +
        '</div>' +
        '<div id="wbtWStepBody"></div>' +
      '</div>' +
      '<div class="wbt-dlg-foot"><span class="wbt-muted-xs" id="wbtWFootHint"></span><div class="wbt-foot-r" style="flex-wrap:nowrap">' +
        '<button type="button" class="btn ghost" id="wbtWCancelBtn">取消</button>' +
        '<button type="button" class="btn primary" id="wbtWSaveBtn">' + (PM.editId ? "保存修改" : "保存并使用") + '</button>' +
      '</div></div>';

    var modalBox = setMainModalHtml(html);
    modalBox.classList.add("wbt-pol-style-modal");
    document.getElementById("wbtWBackListBtn").addEventListener("click", function () {
      if (PM.returnFromPro) { closePolicyManager(); return; }
      openPolicyManagerList();
    });
    document.getElementById("wbtWCancelBtn").addEventListener("click", function () {
      if (PM.returnFromPro) { closePolicyManager(); return; }
      openPolicyManagerList();
    });
    document.getElementById("wbtWPolName").addEventListener("input", function (e) { PM.draft.name = e.target.value; });
    document.getElementById("wbtWSaveBtn").addEventListener("click", function () {
      if (PM.editId) saveEditedPolicy(); else createNewPolicyDirect();
    });
    renderWStep2();
  }

  var wizEstSeq = 0;
  function refreshWizardEstimate() {
    var hint = document.getElementById("wbtWFootHint");
    if (!hint) return;
    if (PM.step === 1) {
      var seq = ++wizEstSeq;
      hint.textContent = "正在按当前范围估算对话数量…";
      post({ action: "titles_preview", policy: clone(PM.draft), home_filter: "policy" }).then(function (res) {
        if (seq !== wizEstSeq || PM.step !== 1) return;
        if (res && res.ok) {
          var n = (res.items || []).length, sk = (res.skipped || []).length;
          S.effModels = res.effective_models || S.effModels;
          hint.textContent = "当前范围预计整理 " + n + " 个 · 跳过保护 " + sk + " 个（下一步：挑标题格式）";
        } else hint.textContent = "估算失败：" + errMsg(res, "稍后再试") + "（不影响下一步配置）";
      });
    } else if (PM.step === 3) {
      hint.textContent = "点「完成」时：有一样的现成策略会优先推荐给你";
    } else {
      hint.textContent = "模板拼装由后端实时计算，所见即所得";
    }
  }

  function renderWStep1() {
    var d = PM.draft, box = document.getElementById("wbtWStepBody");
    var opts = [
      ["smart", "自动挑出乱名字（推荐）", "带 (1) 的分支名和同名任务都挑出来"],
      ["project", "某个项目里的对话", "只整理某一个项目目录里的对话"],
      ["family", "一组主对话和它的分支", "把某棵分叉树下的主对话与分支一起理顺"],
      ["auto", "自动任务的同名对话", "比如每天定时跑、名字一模一样的任务"],
      ["all", "当前账号的全部对话", "全部整理一遍（你手改过的默认仍保护）"]
    ];
    box.innerHTML =
      '<div style="font-size:15px;font-weight:650;margin-bottom:4px">想整理哪些对话？</div>' +
      '<div class="wbt-muted-xs" style="margin-bottom:12px">选个范围，保存后主页还能再逐个勾选。</div>' +
      '<div class="wbt-pick-grid">' +
        opts.map(function (o) {
          var extra = "";
          if (o[0] === "project" && d.scope === "project") {
            extra = '<div class="wbt-pick-extra" onclick="event.stopPropagation()"><input class="input slim" id="wbtWProjInp" placeholder="项目目录关键词，如 workbuddy-toolbox" value="' + esc(d.project || "") + '"></div>';
          }
          if (o[0] === "family" && d.scope === "family") {
            extra = '<div class="wbt-pick-extra" onclick="event.stopPropagation()"><input class="input slim" id="wbtWFamInp" placeholder="可选：分叉根编号 / 家族标识（不填自动匹配）" value="' + esc(d.family_root_sid || d.family_group || "") + '"></div>';
          }
          return '<button type="button" class="wbt-pick-card' + (d.scope === o[0] ? " active" : "") + '" data-wt-ws1="' + o[0] + '"><b>' + o[1] + '</b><p>' + o[2] + '</p>' + extra + '</button>';
        }).join("") + '</div>' +
      '<div class="wbt-callout" style="margin-top:12px">' +
        '<label class="wbt-check-row"><input type="checkbox" class="chk" id="wbtWProtChk"' + (d.protect_manual ? " checked" : "") + '><div>不动我自己手动改过的名字（保护手动标题）</div></label>' +
        '<label class="wbt-check-row"><input type="checkbox" class="chk" id="wbtWEmptyChk"' + (d.skip_empty ? " checked" : "") + '><div>刚分出来还没聊的分支先不改</div></label>' +
      '</div>';

    refreshWizardEstimate();
    box.querySelectorAll("[data-wt-ws1]").forEach(function (b) {
      b.addEventListener("click", function (e) {
        if (e.target.closest("input,select")) return;
        d.scope = b.getAttribute("data-wt-ws1");
        renderWStep1();
      });
    });
    var pi = document.getElementById("wbtWProjInp");
    if (pi) pi.addEventListener("input", debounce(function () { d.project = pi.value.trim(); refreshWizardEstimate(); }, 260));
    var fi = document.getElementById("wbtWFamInp");
    if (fi) fi.addEventListener("input", debounce(function () { d.family_root_sid = fi.value.trim(); refreshWizardEstimate(); }, 260));
    document.getElementById("wbtWProtChk").addEventListener("change", function (e) { d.protect_manual = e.target.checked; refreshWizardEstimate(); });
    document.getElementById("wbtWEmptyChk").addEventListener("change", function (e) { d.skip_empty = e.target.checked; refreshWizardEstimate(); });
  }

  // 第 2 步：左 3 条高滚动模板列 + 右侧大预览框（数据全部来自后端模板/预览接口）
  var step2Seq = 0;
  function activeLayoutTplId(d) {
    if (d.custom_blocks) return "";
    var hit = LAYOUT_OPTS.filter(function (l) { return l.tpl === d.tpl_id; })[0];
    return hit ? hit.tpl : "";
  }
  function syncWStep2Active() {
    var d = PM.draft;
    if (!d) return;
    var lay = activeLayoutTplId(d);
    var box = document.getElementById("wbtWStepBody");
    if (!box) return;
    box.querySelectorAll("[data-wt-wtpl]").forEach(function (row) {
      row.classList.toggle("active", !d.custom_blocks && row.getAttribute("data-wt-wtpl") === d.tpl_id);
    });
    box.querySelectorAll("[data-wt-wlayout]").forEach(function (b) {
      b.classList.toggle("active", !!lay && b.getAttribute("data-wt-wlayout") === lay);
    });
    box.querySelectorAll("[data-wt-wstyle]").forEach(function (b) {
      b.classList.toggle("active", b.getAttribute("data-wt-wstyle") === (d.style || "clean"));
    });
  }
  function scrollTplRowIntoBox(tplId) {
    var sc = document.getElementById("wbtTplScrollBox");
    if (!sc) return;
    var row = sc.querySelector('[data-wt-wtpl="' + cssEsc(tplId) + '"]');
    if (!row) return;
    var top = row.offsetTop, bottom = top + row.offsetHeight;
    if (top < sc.scrollTop) sc.scrollTop = Math.max(0, top - 6);
    else if (bottom > sc.scrollTop + sc.clientHeight) sc.scrollTop = bottom - sc.clientHeight + 6;
  }
  function renderWStep2() {
    var d = PM.draft, box = document.getElementById("wbtWStepBody");
    if (!box) return;
    var curTpl = tplById(d.tpl_id);
    var curTplName = d.custom_blocks ? "自定义积木" : (curTpl ? curTpl.name : "模板");

    var rows = S.templates.all.map(function (t) {
      var on = !d.custom_blocks && d.tpl_id === t.id;
      return '<div class="wbt-tpl-opt-row' + (on ? " active" : "") + '" data-wt-wtpl="' + esc(t.id) + '" role="button" tabindex="0">' +
        '<span class="wbt-tpl-opt-dot"></span>' +
        '<div class="wbt-tpl-opt-txt"><b>' + esc(t.name) + (t.builtin ? '' : ' <span class="wbt-badge purple" style="font-size:10px;padding:0 6px">我的</span>') + '</b>' +
        '<small data-wt-row-eg="' + esc(t.id) + '">' + esc(t.desc || "点击选用") + '</small></div>' +
        (!t.builtin ? '<button type="button" class="btn small ghost" style="flex:none" data-wt-wedit-tpl="' + esc(t.id) + '">改</button>' : "") +
        '</div>';
    }).join("");
    if (!rows) rows = '<div class="wbt-empty">模板还没加载好，稍候再试。</div>';

    var curLay = activeLayoutTplId(d);
    var layHtml = LAYOUT_OPTS.map(function (l) {
      return '<button type="button" class="wbt-opt-chip' + (l.tpl === curLay ? " active" : "") + '" data-wt-wlayout="' + esc(l.tpl) + '">' + esc(l.label) + '</button>';
    }).join("");

    var curStyle = d.style || "clean";
    var styleHtml = STYLE_OPTS.map(function (s) {
      return '<button type="button" class="wbt-style-card' + (s.id === curStyle ? " active" : "") + '" data-wt-wstyle="' + esc(s.id) + '">' +
        '<b>' + esc(s.name) + '</b><span>' + esc(s.desc) + '</span><small>' + esc(s.hint) + '</small></button>';
    }).join("");

    var lenOpts = [[16, "很短（16 字以内）"], [20, "短一点（20 字左右）"], [28, "适中（28 字，推荐）"], [36, "稍详细（36 字）"], [48, "更完整（48 字内）"]];
    var lenKnown = lenOpts.some(function (o) { return o[0] === d.max_len; });
    var lenHtml = lenOpts.map(function (o) {
      return '<option value="' + o[0] + '"' + (d.max_len === o[0] ? " selected" : "") + '>' + o[1] + '</option>';
    }).join("") + (!lenKnown ? '<option value="' + d.max_len + '" selected>' + d.max_len + ' 字</option>' : "");

    var sepOpts = [["", "跟模板自带的一样"], ["｜", "统一用 ｜"], ["·", "统一用 ·"], ["-", "统一用短横 -"], ["：", "统一用冒号 ："], ["—", "统一用长破折 —"], ["/", "统一用斜杠 /"]];
    var sepKnown = sepOpts.some(function (o) { return o[0] === (d.sep_override || ""); });
    var sepHtml = sepOpts.map(function (o) {
      return '<option value="' + esc(o[0]) + '"' + ((d.sep_override || "") === o[0] ? " selected" : "") + '>' + esc(o[1]) + '</option>';
    }).join("") + (!sepKnown ? '<option value="' + esc(d.sep_override) + '" selected>统一用 ' + esc(d.sep_override) + '</option>' : "");

    box.innerHTML =
      '<div class="wbt-tpl-v3-grid">' +
        '<div>' +
          '<div style="font-size:12.5px;font-weight:600;margin-bottom:6px;display:flex;justify-content:space-between"><span>选一个样式模板</span><span class="wbt-muted-xs">共 ' + S.templates.all.length + ' 套 · 框内滚动</span></div>' +
          '<div class="wbt-tpl-scroll-box wbt-style-tpl-box" id="wbtTplScrollBox">' + rows + '</div>' +
          '<button type="button" class="btn block" id="wbtWNewTplBtn" style="margin-top:8px">+ 新建我的模板</button>' +
        '</div>' +
        '<div class="wbt-big-preview-box wbt-style-preview-box" id="wbtStep2PreviewBox">' +
          '<div class="wbt-bpv-head"><span class="wbt-bpv-title">新标题效果预览（' + esc(curTplName) + '）</span><button type="button" class="btn small ghost" id="wbtBpvCycleBtn">换一组例子</button></div>' +
          '<div class="wbt-bpv-main" id="wbtBpvMain">正在计算预览…</div>' +
          '<div class="wbt-bpv-sub-list" id="wbtBpvSubs"></div>' +
        '</div>' +
      '</div>' +
      '<div class="wbt-sec-label">排布<small>各部分先后位置（点一下直接切到对应模板，也可在上面细挑）</small></div>' +
      '<div class="wbt-chip-row">' + layHtml + '</div>' +
      '<div class="wbt-sec-label">命名风格<small>AI 概括内容短语时的语气与详略（写了专门修改需求的条目仍以你的需求为准）</small></div>' +
      '<div class="wbt-style-grid">' + styleHtml + '</div>' +
      '<div class="wbt-big-ctl-grid">' +
        '<div class="wbt-big-ctl"><span>标题长度</span><select class="select" id="wbtWLenSel">' + lenHtml + '</select></div>' +
        '<div class="wbt-big-ctl"><span>分隔符</span><select class="select" id="wbtWSepSel">' + sepHtml + '</select></div>' +
      '</div>';

    enhance(box);
    attachTrack(document.getElementById("wbtTplScrollBox"));

    document.getElementById("wbtWLenSel").addEventListener("change", function (e) { d.max_len = Number(e.target.value) || 28; fetchStep2Preview(true); });
    document.getElementById("wbtWSepSel").addEventListener("change", function (e) { d.sep_override = e.target.value || ""; fetchStep2Preview(false); });
    document.getElementById("wbtBpvCycleBtn").addEventListener("click", function () {
      PM.sampleShift = (PM.sampleShift || 0) + 3;
      fetchStep2Preview(false);
    });
    document.getElementById("wbtWNewTplBtn").addEventListener("click", function () { openTemplateEditorInline(null, "wizard"); });
    box.querySelectorAll("[data-wt-wtpl]").forEach(function (row) {
      row.addEventListener("click", function (e) {
        if (e.target.closest("[data-wt-wedit-tpl]")) return;
        d.tpl_id = row.getAttribute("data-wt-wtpl");
        d.custom_blocks = null;
        syncWStep2Active();
        fetchStep2Preview(false);
      });
    });
    box.querySelectorAll("[data-wt-wlayout]").forEach(function (b) {
      b.addEventListener("click", function () {
        d.tpl_id = b.getAttribute("data-wt-wlayout");
        d.custom_blocks = null;
        syncWStep2Active();
        scrollTplRowIntoBox(d.tpl_id);
        fetchStep2Preview(false);
      });
    });
    box.querySelectorAll("[data-wt-wstyle]").forEach(function (b) {
      b.addEventListener("click", function () {
        d.style = b.getAttribute("data-wt-wstyle");
        syncWStep2Active();
        fetchStep2Preview(true);
      });
    });
    box.querySelectorAll("[data-wt-wedit-tpl]").forEach(function (b) {
      b.addEventListener("click", function (e) {
        e.stopPropagation();
        openTemplateEditorInline(b.getAttribute("data-wt-wedit-tpl"), "wizard");
      });
    });

    fetchStep2Preview(true);
  }

  function fetchStep2Preview(withLeftSamples) {
    if (PM.step !== 2 || PM.view !== "wizard") return;
    var d = PM.draft;
    var seq = ++step2Seq;
    var curTpl = tplById(d.tpl_id);
    var titleEl = document.querySelector("#wbtStep2PreviewBox .wbt-bpv-title");
    if (titleEl) titleEl.textContent = "新标题效果预览（" + (d.custom_blocks ? "自定义积木" : (curTpl ? curTpl.name : "")) + "）";

    var tplSpec = { blocks: blocksForPolicyPreview(d), max_len: d.max_len || 28, rule_only: !!d.rule_only, cloud_result: !!d.cloud_result, style: d.style || "clean" };
    var tplP = post(Object.assign({ action: "titles_template_preview" }, tplSpec));
    var prevP = post({ action: "titles_preview", policy: clone(d), home_filter: "all" });

    Promise.all([tplP, prevP]).then(function (arr) {
      if (seq !== step2Seq || PM.step !== 2) return;
      var tRes = arr[0], pRes = arr[1];
      if (withLeftSamples !== false) fillLeftTemplateSamples(d.max_len || 28, d.style || "clean");
      var main = "—", rowsHtml = "";
      var items = (pRes && pRes.ok && pRes.items) ? pRes.items : [];
      if (pRes && pRes.ok && pRes.effective_models) S.effModels = pRes.effective_models;
      var realSamples = items.map(function (it) { return { old: it.title, nw: it.draft }; });
      var tplSamples = (tRes && tRes.ok && tRes.samples) ? tRes.samples.map(function (s) { return { old: s.old, nw: s.new }; }) : [];

      var useList = realSamples.length ? realSamples : tplSamples;
      var shift = (PM.sampleShift || 0) % Math.max(1, useList.length);
      var picked = [];
      for (var i = 0; i < Math.min(4, useList.length); i++) picked.push(useList[(shift + i) % useList.length]);
      if (picked.length) {
        main = picked[0].nw || "—";
        rowsHtml = picked.slice(1, 4).map(function (s) {
          return '<div class="wbt-bpv-sub-row"><span class="bpv-old wbt-bpv-old">' + esc(s.old) + '</span><span>→</span><span class="wbt-bpv-new">' + esc(s.nw) + '</span></div>';
        }).join("");
      } else if (tRes && tRes.ok) {
        main = tRes.text || "—";
      } else {
        main = "预览计算失败：" + errMsg(tRes, "请稍后再试");
      }
      var mEl = document.getElementById("wbtBpvMain"), sEl = document.getElementById("wbtBpvSubs");
      if (mEl) mEl.textContent = main;
      if (sEl) sEl.innerHTML = rowsHtml;
      var hint = document.getElementById("wbtWFootHint");
      if (hint && PM.step === 2) hint.textContent = items.length ? "已结合你本机 " + items.length + " 条真实会话试算样式（正式改名前仍由 AI 归纳主题）" : "已用后端内置示例试算样式";
    });
  }

  function fillLeftTemplateSamples(maxLen, style) {
    var st = style || (PM.draft && PM.draft.style) || "clean";
    S.templates.all.forEach(function (t) {
      templatePreviewCached({ tpl_id: t.id, custom_blocks: null, max_len: maxLen || 28, rule_only: false, cloud_result: false, style: st }).then(function (res) {
        var el = document.querySelector('[data-wt-row-eg="' + cssEsc(t.id) + '"]');
        if (el && res && res.ok) {
          var sampleNew = res.samples && res.samples[0] ? res.samples[0].new : res.text;
          el.textContent = sampleNew || res.text || t.desc || "";
        }
      });
    });
  }

  // ---------- 内嵌模板编辑器（同一主弹窗内切换，不开第二主弹窗） ----------
  function blockLabel(bk) {
    if (bk.t === "sep") return "分隔 " + (bk.v === " " ? "空格" : (bk.v || "｜"));
    if (bk.t === "result-sep") return "可选分隔 ·";
    if (bk.t === "text") return "「" + (bk.v || "") + "」";
    var bt = (S.templates.block_types || BLOCK_TYPES_FALLBACK).filter(function (x) { return x.t === bk.t; })[0];
    return bt ? bt.label : bk.t;
  }
  function blocksToText(blocks) {
    var map = { date: "{日期}", time: "{时间}", slot: "{星期}", project: "{项目}", family: "{组名}", summary: "{内容}", seq: "{序号}", status: "{状态}", result: "{结果}" };
    return (blocks || []).map(function (b) {
      if (b.t === "sep") return b.v;
      if (b.t === "result-sep") return "{可选分隔}";
      if (b.t === "text") return b.v || "";
      return map[b.t] || "";
    }).join("");
  }
  function textToBlocks(str) {
    var map = { "日期": "date", "时间": "time", "星期": "slot", "时段": "slot", "项目": "project", "项目名": "project", "组名": "family", "主题组": "family", "内容": "summary", "内容概括": "summary", "概括": "summary", "序号": "seq", "状态": "status", "结果": "result", "可选分隔": "result-sep", "结果分隔": "result-sep" };
    var blocks = [];
    var re = /\{(日期|时间|星期|时段|项目名|项目|组名|主题组|内容概括|内容|概括|序号|状态|结果|可选分隔|结果分隔)\}/g;
    var last = 0, m;
    function pushLit(text) {
      if (!text) return;
      text.split(/(｜|·| - |\s+)/).filter(Boolean).forEach(function (p) {
        if (p === "｜" || p === "·" || p === " - " || /^\s+$/.test(p)) blocks.push({ t: "sep", v: /^\s+$/.test(p) ? " " : p });
        else blocks.push({ t: "text", v: p });
      });
    }
    while ((m = re.exec(str)) !== null) { pushLit(str.slice(last, m.index)); blocks.push({ t: map[m[1]] }); last = re.lastIndex; }
    pushLit(str.slice(last));
    return blocks;
  }

  function openTemplateEditorInline(tid, returnTo) {
    PM.tplReturnTo = returnTo || "wizard";
    var all = S.templates.all;
    var base = tid ? all.filter(function (t) { return t.id === tid; })[0] : null;
    PM.tplDraft = base ? clone({ id: base.id, name: base.name, desc: base.desc || "", blocks: base.blocks }) : { id: null, name: "", desc: "", blocks: [{ t: "date" }, { t: "sep", v: "｜" }, { t: "summary" }] };
    PM.tplDraft.textDirty = false;
    PM.tplDraft.textDraft = "";
    PM.view = "tplEdit";
    document.getElementById("wbtPolMask").classList.add("show");
    PM.open = true;
    renderPMTemplateEditor();
  }

  var tplEdPreviewSeq = 0;
  function renderPMTemplateEditor() {
    var td = PM.tplDraft;
    var bts = (S.templates.block_types && S.templates.block_types.length) ? S.templates.block_types : BLOCK_TYPES_FALLBACK;
    var palette = bts.map(function (bt) { return '<button type="button" class="wbt-blk-add-btn" data-wt-tp-add="' + esc(bt.t) + '" title="' + esc(bt.hint || "") + '">+ ' + esc(bt.label) + '</button>'; }).join("") +
      ["｜", "·", " - ", " "].map(function (s) { return '<button type="button" class="wbt-blk-add-btn sep-b" data-wt-tp-sep="' + esc(s) + '">+ ' + (s === " " ? "空格" : s) + '</button>'; }).join("");

    var html =
      headHtml(td.id ? "编辑我的模板" : "新建我的命名模板", "起个名字，点积木拼格式；日期与项目由系统自动填准",
        '<button type="button" class="btn small ghost" id="wbtTplBackBtn">← 返回样式选择</button>', "main") +
      '<div class="wbt-dlg-body">' +
        '<div class="field-row" style="margin-bottom:4px">' +
          '<label class="mini-field"><span>模板名字（必填）</span><input class="input" id="wbtTpNameInp" placeholder="例如：我的日报风" maxlength="24" value="' + esc(td.name) + '"></label>' +
          '<label class="mini-field"><span>备注（可不写）</span><input class="input" id="wbtTpDescInp" placeholder="一句话说明" maxlength="50" value="' + esc(td.desc || "") + '"></label>' +
        '</div>' +
        '<div class="wbt-blk-palette">' + palette + '</div>' +
        '<div class="wbt-blk-track" id="wbtTpTrack"></div>' +
        '<details style="margin-top:12px"><summary style="cursor:pointer;font-size:12px;color:var(--brand-ink)">用文字格式写（如：{项目} · {日期}｜{内容}）</summary>' +
          '<div class="field-row" style="flex-wrap:nowrap;margin-top:8px"><input class="input" id="wbtTpTextInp"><button type="button" class="btn small" id="wbtTpTextBtn" style="flex:none">同步到积木</button></div></details>' +
        '<div class="wbt-big-preview-box" style="min-height:120px;margin-top:14px;padding:12px 16px">' +
          '<div class="wbt-bpv-title">实时效果（后端按模板规则试算）</div>' +
          '<div class="wbt-bpv-main" id="wbtTpLiveBig" style="font-size:19px">计算中…</div>' +
          '<div class="wbt-bpv-sub-list" id="wbtTpLiveSubs"></div>' +
        '</div>' +
      '</div>' +
      '<div class="wbt-dlg-foot"><span class="wbt-muted-xs" id="wbtTpFootMsg">保存后会自动选中这套模板</span>' +
        '<div class="wbt-foot-r" style="flex-wrap:nowrap"><button type="button" class="btn ghost" id="wbtTpCancelBtn">取消</button><button type="button" class="btn primary" id="wbtTpSaveBtn">保存模板</button></div></div>';

    setMainModalHtml(html);

    var editIdx = -1;
    function redrawTrack() {
      var track = document.getElementById("wbtTpTrack");
      if (!track) return;
      track.innerHTML = td.blocks.length ? td.blocks.map(function (bk, i) {
        var cls = (bk.t === "sep" || bk.t === "result-sep") ? "blk-sep" : (bk.t === "summary" || bk.t === "family" ? "blk-summary" : "");
        if (bk.t === "text" && editIdx === i) {
          return '<span class="wbt-blk-item ' + cls + '"><input type="text" id="wbtTpCellInp" value="' + esc(bk.v) + '" aria-label="固定文字"></span>';
        }
        return '<span class="wbt-blk-item ' + cls + '">' +
          '<button type="button" data-wt-tpa="l" data-i="' + i + '" title="左移">‹</button>' +
          '<button type="button" data-wt-tpa="t" data-i="' + i + '" title="' + (bk.t === "sep" ? "点击切换分隔符" : (bk.t === "text" ? "点击修改文字" : esc(blockLabel(bk)))) + '">' + esc(blockLabel(bk)) + '</button>' +
          '<button type="button" data-wt-tpa="r" data-i="' + i + '" title="右移">›</button>' +
          '<button type="button" data-wt-tpa="d" data-i="' + i + '" title="移除">×</button></span>';
      }).join("") : '<span class="wbt-muted-xs">点上方积木开始拼</span>';
      var ti = document.getElementById("wbtTpTextInp");
      if (ti && !td.textDirty) {
        ti.value = blocksToText(td.blocks);
        td.textDraft = ti.value;
      }
      if (editIdx >= 0) {
        var ci = document.getElementById("wbtTpCellInp");
        if (ci) {
          ci.focus();
          ci.addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); commitCell(); } });
          ci.addEventListener("blur", function () { setTimeout(commitCell, 120); });
        }
      }
    }
    function commitCell() {
      if (editIdx < 0) return;
      var ci = document.getElementById("wbtTpCellInp"), idx = editIdx;
      editIdx = -1;
      if (ci && td.blocks[idx]) td.blocks[idx].v = ci.value || " ";
      redrawTrack();
      fetchTpPreview();
    }

    function fetchTpPreview() {
      var seq = ++tplEdPreviewSeq;
      post({ action: "titles_template_preview", blocks: clone(td.blocks), max_len: PM.draft && PM.draft.max_len || 28, rule_only: false, cloud_result: true }).then(function (res) {
        if (seq !== tplEdPreviewSeq) return;
        var m = document.getElementById("wbtTpLiveBig"), s = document.getElementById("wbtTpLiveSubs");
        if (!m || !s) return;
        if (res && res.ok) {
          m.textContent = res.text || "—";
          s.innerHTML = (res.samples || []).slice(0, 3).map(function (x) {
            return '<div class="wbt-bpv-sub-row"><span class="wbt-bpv-old">' + esc(x.old) + '</span><span>→</span><span class="wbt-bpv-new">' + esc(x.new) + '</span></div>';
          }).join("");
        } else m.textContent = "预览失败：" + errMsg(res);
      });
    }

    document.querySelectorAll("[data-wt-tp-add]").forEach(function (b) {
      b.addEventListener("click", function () {
        var t = b.getAttribute("data-wt-tp-add");
        if (t === "result") td.blocks.push({ t: "result-sep" });
        td.blocks.push(t === "text" ? { t: "text", v: "字" } : { t: t });
        redrawTrack();
        fetchTpPreview();
      });
    });
    document.querySelectorAll("[data-wt-tp-sep]").forEach(function (b) {
      b.addEventListener("click", function () { td.blocks.push({ t: "sep", v: b.getAttribute("data-wt-tp-sep") }); redrawTrack(); fetchTpPreview(); });
    });
    document.getElementById("wbtTpTrack").addEventListener("click", function (e) {
      var b = e.target.closest("[data-wt-tpa]"); if (!b) return;
      var i = Number(b.getAttribute("data-i")), a = b.getAttribute("data-wt-tpa");
      if (editIdx >= 0 && editIdx !== i) commitCell();
      if (a === "d") td.blocks.splice(i, 1);
      else if (a === "l" && i > 0) { var x = td.blocks.splice(i, 1)[0]; td.blocks.splice(i - 1, 0, x); }
      else if (a === "r" && i < td.blocks.length - 1) { var y = td.blocks.splice(i, 1)[0]; td.blocks.splice(i + 1, 0, y); }
      else if (a === "t") {
        if (td.blocks[i].t === "sep") {
          var idx = SEP_CHARS.indexOf(td.blocks[i].v);
          td.blocks[i].v = SEP_CHARS[(idx + 1) % SEP_CHARS.length];
        } else if (td.blocks[i].t === "text") editIdx = i;
      }
      redrawTrack();
      fetchTpPreview();
    });
    var tpTextInpEl = document.getElementById("wbtTpTextInp");
    if (tpTextInpEl) tpTextInpEl.addEventListener("input", function () {
      td.textDirty = true;
      td.textDraft = tpTextInpEl.value;
    });
    document.getElementById("wbtTpTextBtn").addEventListener("click", function () {
      var v = document.getElementById("wbtTpTextInp").value;
      var parsed = textToBlocks(v);
      if (!parsed.length) { toast("没识别出有效格式，试试 {日期}｜{内容} 这样的写法。", "warn"); return; }
      td.blocks = parsed;
      td.textDirty = false;
      redrawTrack();
      fetchTpPreview();
      toast("已同步到积木。", "ok");
    });

    var back = function () {
      if (PM.tplReturnTo === "pro") {
        closePolicyManager();
        renderProView();
      } else {
        PM.view = "wizard"; PM.step = 2; renderPMWizard();
      }
    };
    document.getElementById("wbtTplBackBtn").addEventListener("click", back);
    document.getElementById("wbtTpCancelBtn").addEventListener("click", back);
    document.getElementById("wbtTpSaveBtn").addEventListener("click", function () {
      var name = document.getElementById("wbtTpNameInp").value.trim();
      if (!name) { toast("先给模板起个名字吧。", "warn"); return; }
      if (editIdx >= 0) commitCell();
      var hasContent = td.blocks.some(function (bk) { return bk.t !== "sep" && bk.t !== "result-sep" && !(bk.t === "text" && !String(bk.v || "").trim()); });
      if (!hasContent) { toast("模板里至少加一块内容积木。", "warn"); return; }
      td.name = name;
      td.desc = document.getElementById("wbtTpDescInp").value.trim();
      var saveObj = { name: td.name, desc: td.desc, blocks: clone(td.blocks) };
      if (td.id && S.templates.custom.some(function (t) { return t.id === td.id; })) saveObj.id = td.id;
      // 内置模板后端会自动另存为新自定义模板（不覆盖内置）
      var btn = this;
      btn.disabled = true; btn.textContent = "正在保存…";
      post({ action: "titles_template_save", template: saveObj }).then(function (res) {
        if (!res || !res.ok) {
          btn.disabled = false; btn.textContent = "保存模板";
          toast("保存模板失败：" + errMsg(res), "err");
          return;
        }
        return loadTemplates().then(function () {
          var nt = res.template || {};
          var tid = nt.id || (S.templates.custom[S.templates.custom.length - 1] && S.templates.custom[S.templates.custom.length - 1].id);
          if (PM.tplReturnTo === "pro") {
            curWorkPolicy().tpl_id = tid;
            curWorkPolicy().custom_blocks = null;
            closePolicyManager();
            renderProView();
            refreshPreview("keep");
          } else {
            PM.draft.tpl_id = tid;
            PM.draft.custom_blocks = null;
            PM.view = "wizard"; PM.step = 2;
            renderPMWizard();
          }
          toast("模板「" + name + "」已保存并选中！", "ok");
        });
      });
    });

    redrawTrack();
    fetchTpPreview();
  }

  // ---------- 第 3 步：模型与账号 ----------
  function renderWStep3() {
    var d = normalizePolicy(PM.draft); PM.draft = d;
    var box = document.getElementById("wbtWStepBody");
    var eff = S.effModels || localEffectiveModels(d);
    // 多账号副本同步统一由主页「自动命名整理」总开关控制，策略向导不再单独勾选，避免双开关打架
    var accountHtml =
      '<div>' +
        '<div class="wbt-s3-title-row"><h4>多账号副本同步</h4></div>' +
        '<div class="wbt-acct-opt active" style="cursor:default">' +
          '<div class="wbt-acct-opt-top"><b>先改当前账号，副本按总开关同步</b><span class="wbt-badge brand">统一控制</span></div>' +
          '<p style="margin-top:6px">命名时先用官方工具改当前登录账号的对话；是否把新名字同步到全账号共享圈其他账号已有的副本，由主页「自动命名整理」开关统一控制，无需在每个策略里重复勾选。</p>' +
          '<div style="margin-top:8px;font-size:12px;color:var(--text-2)">当前状态：' + (masterSyncOn() ? '<b style="color:var(--brand-ink)">自动命名整理已开启</b>，已开启副本同步' : '<b>自动命名整理未开启</b>，只改当前账号') + '</div>' +
        '</div>' +
      '</div>';

    box.innerHTML =
      '<div class="wbt-s3-grid">' +
        '<div>' +
          '<div class="wbt-s3-title-row"><h4>用什么模型帮你想名字？</h4></div>' +
          '<div class="wbt-big-ctl" style="margin-top:0"><span>我愿意接受的最大成本</span><select class="select" id="wbtWCostCapSel">' +
            '<option value="free"' + (d.cost_cap === "free" ? " selected" : "") + '>只用免费的（0.00x）</option>' +
            '<option value="0.10"' + (d.cost_cap === "0.10" ? " selected" : "") + '>最高 0.10x（便宜优先）</option>' +
            '<option value="0.15"' + (d.cost_cap === "0.15" ? " selected" : "") + '>最高 0.15x</option>' +
            '<option value="any"' + (d.cost_cap === "any" ? " selected" : "") + '>不限成本，我勾啥用啥</option>' +
          '</select></div>' +
          '<div style="font-size:12.5px;font-weight:600;margin:14px 0 6px">用来起名字的模型</div>' +
          '<button type="button" class="wbt-model-pick-box" id="wbtModelPickTrigger"><span class="wbt-mp-chips">' + modelChipsHtml(d) + '</span><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="color:var(--text-3);flex:none"><path d="M6 9l6 6 6-6"/></svg></button>' +
          '<div id="wbtWEffNotes" style="margin-top:8px"></div>' +
          '<label class="wbt-check-label" style="margin-top:10px;font-size:12px;color:var(--text)"><input type="checkbox" class="chk" id="wbtWRuleOnlyChk"' + (d.rule_only ? " checked" : "") + '><span>完全不用模型，纯按格式拼（0 积分）</span></label>' +
          '<details class="wbt-s3-fold"><summary>模型高级设置（涨价替补与刷新）</summary><div class="wbt-s3-fold-body">' +
            '<div style="font-size:12px;color:var(--text-2);margin-bottom:6px">已勾模型涨价或没额度时</div>' +
            '<select class="select" id="wbtWFallbackSel" style="width:100%">' +
              '<option value="auto"' + (d.fallback === "auto" ? " selected" : "") + '>自动换便宜的可用模型</option>' +
              '<option value="ask"' + (d.fallback === "ask" ? " selected" : "") + '>先停下来问我</option>' +
            '</select>' +
            '<button type="button" class="btn small ghost" id="wbtWRefreshModelsBtn" style="margin-top:10px">重新读取最新模型</button>' +
          '</div></details>' +
        '</div>' +

        accountHtml +
      '</div>';

    enhance(box);
    refreshWizardEstimate();

    var noteBox = document.getElementById("wbtWEffNotes");
    function renderNotes(effObj) {
      if (!noteBox) return;
      var notes = (effObj && effObj.notes) || [];
      if (d.rule_only || !notes.length) { noteBox.innerHTML = ""; return; }
      noteBox.innerHTML = '<div class="wbt-callout ' + (effObj.chain && effObj.chain.length ? "info" : "warn") + '" style="font-size:11.5px;padding:8px 10px">' + notes.map(esc).join(" ") + '</div>';
    }
    renderNotes(localEffectiveModels(d));
    // 拉后端权威 effective_models 说明（含替补与超上限提示）
    post({ action: "titles_preview", policy: clone(d), home_filter: "policy" }).then(function (res) {
      if (res && res.ok && PM.step === 3) { S.effModels = res.effective_models || S.effModels; renderNotes(S.effModels); }
    });

    document.getElementById("wbtWCostCapSel").addEventListener("change", function (e) { d.cost_cap = e.target.value; renderWStep3(); });
    document.getElementById("wbtWFallbackSel").addEventListener("change", function (e) { d.fallback = e.target.value; renderWStep3(); });
    document.getElementById("wbtWRuleOnlyChk").addEventListener("change", function (e) { d.rule_only = e.target.checked; renderWStep3(); });
    document.getElementById("wbtWReplicaManualSel") && document.getElementById("wbtWReplicaManualSel").addEventListener("change", function (e) { d.replica_manual = e.target.value; });

    document.getElementById("wbtWRefreshModelsBtn").addEventListener("click", function () {
      var b = this; b.disabled = true; b.textContent = "正在读取…";
      loadModels(true).then(function (ok) {
        if (PM.view === "wizard" && PM.step === 3) renderWStep3();
        toast(ok ? "已重新读取当前账号的最新模型与倍率。" : "读取最新模型失败，请稍后再试。", ok ? "ok" : "err");
      });
    });
    document.getElementById("wbtModelPickTrigger").addEventListener("click", function () {
      openModelPickerSubModal(d, function (ids, ruleOnly) {
        d.model_ids = ids; d.rule_only = ruleOnly;
        if (PM.view === "wizard" && PM.step === 3) renderWStep3();
      });
    });

    box.querySelectorAll("[data-wt-wacct]").forEach(function (c) {
      c.addEventListener("click", function () {
        var k = c.getAttribute("data-wt-wacct");
        if (k === "local") { d.sync_all_accounts = false; renderWStep3(); return; }
        if (k === "sync" && isSharedDraft) { d.sync_all_accounts = true; renderWStep3(); }
      });
    });
    var swSharedBtn = document.getElementById("wbtWSwitchSharedBtn");
    if (swSharedBtn) swSharedBtn.addEventListener("click", function () { switchToSharedPolicy(); });
  }

  function goMigrationConfigFromDraft() {
    try {
      sessionStorage.setItem(SS_RETURN_KEY, JSON.stringify({ draft: PM.draft, editId: PM.editId || null, step: 3 }));
      sessionStorage.setItem(SS_FROM_TITLES, "1");
    } catch (e) {}
    S.migDirty = false;
    closeSubModal();
    closeDotsMenu();
    closePolicyManager();
    try {
      var u = new URL(location.href);
      u.searchParams.set("view", "migration");
      u.searchParams.set("titleSyncSetup", "1");
      u.searchParams.set("fromTitles", "1");
      history.replaceState(null, "", u.pathname + u.search);
    } catch (e) {}
    var b = bridge();
    if (b && b.setView) b.setView("migration");
    onViewChange("migration");
    loadSyncState().then(function () {
      mountMigSyncCard(true);
      highlightMigCard();
    });
  }

  // ---------- 通用模型勾选子弹窗（第 3 步与专业模式共用，子弹窗独立不关闭主弹窗） ----------
  function openModelPickerSubModal(targetPolicy, onOk) {
    var workIds = (targetPolicy.model_ids || []).slice();
    var workRule = !!targetPolicy.rule_only;
    var seq = 0;

    function renderM() {
      var mySeq = ++seq;
      var sorted = S.models.slice().sort(function (a, b) {
        var ao = workIds.indexOf(a.id), bo = workIds.indexOf(b.id);
        // 先按倍率从低到高展示，方便挑选免费/便宜模型
        if (Number(a.rate || 0) !== Number(b.rate || 0)) return Number(a.rate || 0) - Number(b.rate || 0);
        if (ao >= 0 && bo >= 0) return ao - bo;
        return ao >= 0 ? -1 : (bo >= 0 ? 1 : 0);
      });
      var rows = sorted.map(function (m) {
        var idx = workIds.indexOf(m.id), on = idx >= 0;
        return '<div class="wbt-mm-row' + (on ? " on" : "") + '" data-wt-mmid="' + esc(m.id) + '">' +
          '<input type="checkbox" class="chk" data-wt-mmcid="' + esc(m.id) + '"' + (on ? " checked" : "") + '>' +
          '<span class="wbt-mm-prio">' + (on ? idx + 1 : "") + '</span>' +
          '<div style="flex:1;min-width:0"><div><b style="font-size:13px">' + esc(m.name) + '</b> ' +
            (m.free || Number(m.rate) === 0 ? '<span class="wbt-badge brand">当前免费</span>' : '<span class="wbt-badge outline">' + esc(m.tag || "") + '</span>') +
          '</div><small class="wbt-muted-xs" style="display:block;margin-top:2px">' + esc(m.until || "按倍率消耗积分") + '</small></div>' +
          (on && idx > 0 ? '<button type="button" class="btn small ghost" style="flex:none;padding:0 8px" data-wt-mup="' + esc(m.id) + '">↑ 优先</button>' : "") +
          '<div style="min-width:50px;text-align:right;font-weight:680;color:' + (m.free || Number(m.rate) === 0 ? "var(--brand-ink)" : "var(--text)") + '">' + esc(m.rate_text || "") + '</div>' +
        '</div>';
      }).join("");
      if (!rows) rows = '<div class="wbt-empty">' + (S.modelsLoaded ? "没有读到模型列表，点右上「重新读取最新模型」再试。" : "正在读取模型目录…") + '</div>';

      var box = openSubModal(
        headHtml("勾选用来起名字的便宜模型", "可以多勾几个：1 号不行自动试 2 号（成本上限按外面的设置执行）",
          '<button type="button" class="btn small ghost" id="wbtMmRefreshBtn">重新读取最新模型</button>', "sub") +
        '<div class="wbt-dlg-body">' +
          '<div class="wbt-mm-list" id="wbtMmScrollList">' + rows + '</div>' +
          '<div class="wbt-callout" style="margin-top:12px;padding:10px 12px"><label class="wbt-check-label"><input type="checkbox" class="chk" id="wbtMmRuleChk"' + (workRule ? " checked" : "") + '><span>完全不用模型，纯按格式拼名字（0 积分）</span></label></div>' +
        '</div>' +
        '<div class="wbt-dlg-foot"><span class="wbt-muted-xs">已选 ' + workIds.length + ' 个模型（按优先级顺序调用）</span>' +
          '<div class="wbt-foot-r"><button type="button" class="btn ghost" id="wbtMmCancelBtn">取消</button><button type="button" class="btn primary" id="wbtMmOkBtn">确定</button></div></div>',
        false
      );

      attachTrack(document.getElementById("wbtMmScrollList"));

      function toggle(mid) {
        var i = workIds.indexOf(mid);
        if (i >= 0) workIds.splice(i, 1); else workIds.push(mid);
        renderM();
      }
      box.querySelectorAll("[data-wt-mmid]").forEach(function (r) {
        r.addEventListener("click", function (e) {
          if (e.target.closest("[data-wt-mup]")) return;
          // 复选框点击自然冒泡到行统一 toggle（renderM 重绘 checked），保证恰好触发一次
          toggle(r.getAttribute("data-wt-mmid"));
        });
      });
      box.querySelectorAll("[data-wt-mup]").forEach(function (b) {
        b.addEventListener("click", function (e) {
          e.stopPropagation();
          var id = b.getAttribute("data-wt-mup"), i = workIds.indexOf(id);
          if (i > 0) { workIds.splice(i, 1); workIds.splice(i - 1, 0, id); }
          renderM();
        });
      });
      document.getElementById("wbtMmRuleChk").addEventListener("change", function (e) { workRule = e.target.checked; });
      document.getElementById("wbtMmRefreshBtn").addEventListener("click", function () {
        var rb = this; rb.disabled = true; rb.textContent = "正在读取…";
        loadModels(true).then(function () {
          if (mySeq <= seq && document.getElementById("wbtSubMask").classList.contains("show")) renderM();
          toast("已重新读取最新模型。", "ok");
        });
      });
      document.getElementById("wbtMmCancelBtn").addEventListener("click", function () { closeSubModal(); });
      document.getElementById("wbtMmOkBtn").addEventListener("click", function () {
        closeSubModal();
        if (onOk) onOk(workIds.slice(), workRule);
      });
    }
    renderM();
    if (!S.modelsLoaded) loadModels(false).then(renderM);
  }

  // ---------- 完成配策略：查重推荐 / 命名新建 / 保存修改 ----------
  function createNewPolicyDirect() {
    var btn = document.getElementById("wbtWSaveBtn");
    var nmEl = document.getElementById("wbtWPolName");
    var d = normalizePolicy(clone(PM.draft));
    d.name = ((nmEl ? nmEl.value.trim() : "") || String(d.name || "").trim() || suggestPolicyName(d));
    delete d.id;
    d.builtin = false;
    d.sync_all_accounts = false;
    d.group_id = "";
    if (btn) { btn.disabled = true; btn.textContent = "正在保存…"; }
    post({ action: "titles_policy_save", policy: d, as_new: true }).then(function (res) {
      if (!res || !res.ok) {
        if (btn) { btn.disabled = false; btn.textContent = "保存并使用"; }
        toast("保存策略失败：" + errMsg(res), "err");
        return;
      }
      if (res.policies) S.policies = res.policies.map(normalizePolicy);
      else if (res.policy) S.policies.push(normalizePolicy(clone(res.policy)));
      var pid = (res.policy && res.policy.id) || targetPolicyId(res.policy) || "";
      var target = (res.policy && normalizePolicy(res.policy)) || d;
      if (pid) { S.policyId = pid; lsSetPolId(pid); }
      S.workPolicy = normalizePolicy(clone(target));
      S.draftEdits = {}; S.forceIds = []; S.homeFilter = "policy";
      PM.returnFromPro = false;
      closePolicyManager();
      S.mode = "simple";
      renderHomeAll();
      refreshPreview("reset");
      toast("已创建并使用策略「" + (target.name || d.name) + "」。", "ok");
    }).catch(function (e) {
      if (btn) { btn.disabled = false; btn.textContent = "保存并使用"; }
      toast("保存策略异常：" + (e && e.message ? e.message : e), "err");
    });
  }
  function targetPolicyId(p) { return (p && p.id) ? String(p.id) : ""; }

  function saveEditedPolicy() {
    var btn = document.getElementById("wbtWSaveBtn");
    var nmEl = document.getElementById("wbtWPolName");
    var d = normalizePolicy(clone(PM.draft));
    if (PM.editId) d.id = PM.editId;
    d.name = ((nmEl ? nmEl.value.trim() : "") || String(d.name || "").trim() || suggestPolicyName(d));
    if (btn) { btn.disabled = true; btn.textContent = "正在保存…"; }
    post({ action: "titles_policy_save", policy: d, as_new: false }).then(function (res) {
      if (!res || !res.ok) {
        if (btn) { btn.disabled = false; btn.textContent = "保存修改"; }
        toast("保存策略失败：" + errMsg(res), "err");
        return;
      }
      if (res.policies) S.policies = res.policies.map(normalizePolicy);
      var pid = (res.policy && res.policy.id) || PM.editId || d.id;
      var target = (res.policy && normalizePolicy(res.policy)) || d;
      S.policyId = pid; lsSetPolId(pid); S.workPolicy = normalizePolicy(clone(target));
      S.draftEdits = {}; S.forceIds = []; S.homeFilter = "policy";
      PM.returnFromPro = false;
      closePolicyManager();
      renderHomeAll();
      refreshPreview("reset");
      toast("策略「" + (target.name || d.name) + "」已保存并应用。", "ok");
    }).catch(function (e) {
      if (btn) { btn.disabled = false; btn.textContent = "保存修改"; }
      toast("保存策略异常：" + (e && e.message ? e.message : e), "err");
    });
  }

  function policySig(p) {
    p = normalizePolicy(p);
    var tplKey = p.custom_blocks && p.custom_blocks.length ? JSON.stringify(p.custom_blocks) : p.tpl_id;
    return [p.scope, p.scope === "project" ? (p.project || "") : "", p.scope === "family" ? (p.family_root_sid || p.family_group || "") : "", tplKey, p.sep_override || "", p.max_len || 28, p.style || "clean", p.cost_cap || "free", !!p.rule_only, !!p.sync_all_accounts].join("|");
  }

  function suggestPolicyName(d) {
    var t = tplById(d.tpl_id);
    var tn = d.custom_blocks ? "我的自定义" : (t ? t.name : "整理");
    return (tn + " · " + (d.rule_only ? "纯规则" : costCapText(d.cost_cap))).slice(0, 24);
  }

  function finishWizardFlow(fromEdit) {
    var d = normalizePolicy(clone(PM.draft));
    var sig = policySig(d);
    var m = S.policies.filter(function (p) { return p.id !== PM.editId && policySig(p) === sig; })[0];
    if (m) {
      openSubModal(
        headHtml("有现成的策略跟这个一样", "你选的规则和下面这套策略基本一样，直接用它就行，不用重复建", "", "sub") +
        '<div class="wbt-dlg-body"><div class="wbt-callout info"><b style="font-size:14px">' + esc(m.name) + '</b><p style="margin:6px 0 0;font-size:12px">' + esc(scopeSummaryPlain(m)) + ' · ' + esc(modelSummaryPlain(m)) + '</p></div></div>' +
        '<div class="wbt-dlg-foot"><span></span><div class="wbt-foot-r"><button type="button" class="btn ghost" id="wbtStillNewBtn">我还是单独建一个</button><button type="button" class="btn primary" id="wbtUseMatchedBtn">就用这个现成的</button></div></div>',
        false
      );
      document.getElementById("wbtUseMatchedBtn").addEventListener("click", function () { closeSubModal(); selectPolicyAndClose(m.id); });
      document.getElementById("wbtStillNewBtn").addEventListener("click", function () { closeSubModal(); openNameNewPolicySubModal(d, fromEdit); });
    } else openNameNewPolicySubModal(d, fromEdit);
  }

  function openNameNewPolicySubModal(d, keepPro) {
    var box = openSubModal(
      headHtml("配好了！给这个新策略起个名字", "没找到一模一样的现成策略，为你新建一套专属策略", "", "sub") +
      '<div class="wbt-dlg-body"><label class="mini-field"><span>策略名称（以后好认）</span><input class="input" id="wbtNewPolNameInp" maxlength="26" value="' + esc(suggestPolicyName(d)) + '" style="height:40px;font-size:14px"></label>' +
        '<div class="wbt-callout" style="margin-top:12px;font-size:12px">范围：' + esc(scopeSummaryPlain(d)) + '<br>模型：' + esc(modelSummaryPlain(d)) + '</div></div>' +
      '<div class="wbt-dlg-foot"><span></span><div class="wbt-foot-r"><button type="button" class="btn ghost" data-wt-sub-close="1">再改改</button><button type="button" class="btn primary" id="wbtConfirmCreatePolBtn">保存并使用</button></div></div>',
      true
    );
    var inp = document.getElementById("wbtNewPolNameInp");
    setTimeout(function () { if (inp) inp.focus(); }, 60);
    function doSave() {
      var btn = document.getElementById("wbtConfirmCreatePolBtn");
      var name = inp.value.trim() || suggestPolicyName(d);
      var copy = normalizePolicy(clone(d));
      copy.name = name;
      delete copy.id;
      copy.builtin = false;
      btn.disabled = true; btn.textContent = "正在保存…";
      post({ action: "titles_policy_save", policy: copy, as_new: true }).then(function (res) {
        if (!res || !res.ok) { btn.disabled = false; btn.textContent = "保存并使用"; toast("新建策略失败：" + errMsg(res), "err"); return; }
        if (res.policies) S.policies = res.policies.map(normalizePolicy);
        else if (res.policy) S.policies.push(normalizePolicy(res.policy));
        var np = res.policy || copy;
        var pid = np.id || (S.policies[S.policies.length - 1] && S.policies[S.policies.length - 1].id);
        S.policyId = pid;
        lsSetPolId(pid);
        S.workPolicy = normalizePolicy(clone(S.policies.filter(function (p) { return p.id === pid; })[0] || np));
        S.homeFilter = "policy"; S.searchQ = ""; S.forceIds = []; S.draftEdits = {}; S.selected = new Set();
        closeSubModal();
        closePolicyManager();
        S.mode = "simple";
        renderHomeAll();
        refreshPreview("reset");
        toast("已创建并使用你的新策略「" + name + "」！", "ok");
      });
    }
    document.getElementById("wbtConfirmCreatePolBtn").addEventListener("click", doSave);
    inp.addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); doSave(); } });
  }

  // ---------- 对话迁移：只读同步状态卡（仅挂在「分组跟随」子页签内，不再常驻子页签上方） ----------
  function activeMgTab() {
    var btn = document.querySelector(".mg-subnav [data-mgtab].active");
    return btn ? btn.getAttribute("data-mgtab") : "";
  }

  var migTabObserverBound = false;
  function ensureMigTabObserver() {
    if (migTabObserverBound) return;
    migTabObserverBound = true;
  }

  function mountMigSyncCard(forceRender) {
    // 迁移页不再单独展示「命名多账号同步」条，统一由「命名与整理」主页的自动命名整理开关卡管理
    var mount = document.getElementById("wbtMigSyncMount");
    if (mount) {
      mount.innerHTML = "";
      mount.style.display = "none";
      mount.hidden = true;
    }
  }

  function isFromTitlesFlag() {
    try {
      if (new URLSearchParams(location.search).get("fromTitles") === "1") return true;
      return sessionStorage.getItem(SS_FROM_TITLES) === "1";
    } catch (e) { return false; }
  }

  function renderMigCardContent(mount) {
    mount = mount || document.getElementById("wbtMigSyncMount");
    if (mount) { mount.innerHTML = ""; mount.style.display = "none"; mount.hidden = true; }
  }

  function toggleMigSyncFromCard() {
    var shared = findSharedPolicy();
    if (!shared) { switchToSharedPolicy(); return; } // 预置全账号共享策略不存在时：自动补齐并切过去
    var next = clone(shared);
    if (!next.scope || next.scope === "group") next.scope = "all";
    next.group_id = shared.group_id || DEFAULT_GROUP_ID;
    next.sync_all_accounts = !groupSyncOn(shared);
    post({ action: "titles_policy_save", policy: next, as_new: false }).then(function (res) {
      if (!res || !res.ok) { toast("保存策略失败：" + errMsg(res), "err"); return; }
      if (res.policies) S.policies = res.policies.map(normalizePolicy);
      var target = (res.policy && normalizePolicy(res.policy)) || normalizePolicy(next);
      if (S.policyId === shared.id) {
        S.policyId = target.id || S.policyId;
        S.workPolicy = normalizePolicy(clone(target));
      }
      renderMigCardContent(document.getElementById("wbtMigSyncMount"));
      refreshPreview("keep").then(refreshPreviewChainRefresh);
      toast(target.sync_all_accounts ? "已开启全部账号同步命名。" : "已暂停全部账号同步命名。", "ok");
    });
  }

  function highlightMigCard() {
    switchToTitlesTab();
    highlightAutoMasterCard();
  }

  function returnToTitlesFromMigration() {
    try { sessionStorage.removeItem(SS_FROM_TITLES); } catch (e) {}
    try {
      var u = new URL(location.href);
      u.searchParams.set("view", "insights");
      u.searchParams.set("itab", "titles");
      u.searchParams.delete("fromTitles");
      u.searchParams.delete("titleSyncSetup");
      history.replaceState(null, "", u.pathname + u.search);
    } catch (e) {}
    var b = bridge();
    if (b && b.setView) b.setView("insights");
    // 优先点现成的二级页签按钮（触发主页面 setInsTab），双保险确保页签显示
    var tabBtn = document.querySelector('.ins-subnav [data-instab="titles"]');
    if (tabBtn) tabBtn.click();
    var pane = document.getElementById("insPane-titles");
    if (pane) {
      pane.hidden = false;
      ["insPane-sessions", "insPane-charts"].forEach(function (id) { var el = document.getElementById(id); if (el) el.hidden = true; });
    }
    S.mode = "simple";
    onShow();
    loadSyncState().then(function () {
      openWizardFromReturn();
    });
  }

  function openWizardFromReturn() {
    var raw = null;
    try { raw = sessionStorage.getItem(SS_RETURN_KEY); } catch (e) {}
    if (!raw) { openPolicyManager({ view: "list" }); return false; }
    var obj = null;
    try { obj = JSON.parse(raw); } catch (e) {}
    try { sessionStorage.removeItem(SS_RETURN_KEY); } catch (e) {}
    if (!obj || !obj.draft) { openPolicyManager({ view: "list" }); return false; }
    ensureModalLayers();
    PM.view = "wizard";
    PM.draft = normalizePolicy(obj.draft);
    PM.editId = obj.editId || null;
    PM.step = obj.step || 3;
    PM.returnFromPro = false;
    return loadSyncState().then(function () {
      PM.draft = normalizePolicy(PM.draft);
      document.getElementById("wbtPolMask").classList.add("show");
      PM.open = true;
      renderPMWizard();
      toast("已返回命名与整理向导。", "ok");
      return true;
    });
  }

  // ---------- 一键整理（真实 titles_plan + 复制给 AI / Web 后台直接跑 + 轮询闭环） ----------
  function selectedSidsList() {
    var inPreview = {};
    S.preview.items.forEach(function (it) { inPreview[it.sid] = true; });
    return Array.from(S.selected).filter(function (sid) { return inPreview[sid]; });
  }

function openQuickTidy(override) {
    if (tidyPlanCreating) { toast("正在创建整理计划，请稍候…", "warn"); return; }
    var sids = (override && override.sids) ? override.sids.slice() : selectedSidsList();
    if (!sids.length) { toast(override ? "先点左下角打勾按钮勾选要改名的会话。" : "先选几个要整理的名字吧。", "warn"); return; }
    var pol = clone(curWorkPolicy());
    var edits = Object.keys(S.draftEdits).filter(function (sid) { return S.selected.has(sid) && String(S.draftEdits[sid] || "").trim(); })
      .map(function (sid) { return { sid: sid, draft: S.draftEdits[sid] }; });
    var reqText = "";
    if (override) {
      pol.uid = "";
      reqText = String(override.requirement || "").trim();
      edits = reqText ? sids.map(function (sid) { return { sid: sid, draft: reqText }; }) : [];
    }

    tidyPlanCreating = true;
    var seq = ++tidyPlanSeq;
    tidyCreateBtns = Array.prototype.slice.call(document.querySelectorAll('[data-wt-act="quick-tidy"]'));
    tidyCreateBtns.forEach(function (b) { b.disabled = true; });

    ensureModalLayers();
    TIDY_VIEW.closed = false;
    TIDY_VIEW.copyOk = false;
    TIDY_VIEW.channelErr = "";
    TIDY_VIEW.autoReady = !!S.autoChannelReady;
    TIDY_VIEW.planId = null;
    var dlg = document.getElementById("wbtExecDialog");
    dlg.innerHTML = headHtml("整理对话 · 生成给 AI 的对话", "正在按当前策略生成整理计划（不改任何数据）…", "", "exec") +
      '<div class="wbt-dlg-body"><div class="wbt-skel" style="width:40%"></div><div class="wbt-skel"></div><div class="wbt-skel"></div></div>' +
      '<div class="wbt-dlg-foot"><span class="wbt-muted-xs"></span><button type="button" class="btn ghost" data-wt-close="1">关闭</button></div>';
    dlg.querySelector('[data-wt-close]').addEventListener("click", closeTidyModal);
    document.getElementById("wbtExecMask").classList.add("show");

    var payload = {
      action: "titles_plan",
      policy: pol,
      selected_sids: sids,
      edits: edits,
      edits_mode: "requirement",
      home_filter: S.homeFilter,
      force_ids: (S.forceIds || []).slice()
    };
    if (override) {
      payload.ids = sids.slice();
      payload.force_ids = sids.slice();
      payload.home_filter = "all";
      payload.include_archived = true;
    } else if (sids.length) {
      // 让后端 SQL 范围直接收敛到用户勾选的会话集合，避免把策略范围内未勾选会话也写进 job.items
      payload.ids = sids.slice();
    }
    post(payload).then(function (res) {
      unlockTidyCreating();
      if (TIDY_VIEW.closed || seq !== tidyPlanSeq) return;
      if (!res || !res.ok) {
        dlg.innerHTML = headHtml("手动修改标题", "", "", "exec") +
          '<div class="wbt-dlg-body"><div class="wbt-callout err">' + esc(errMsg(res, "生成整理计划失败")) + '</div></div>' +
          '<div class="wbt-dlg-foot"><span></span><button type="button" class="btn ghost" data-wt-close="1">关闭</button></div>';
        dlg.querySelector('[data-wt-close]').addEventListener("click", closeTidyModal);
        toast("生成整理计划失败：" + errMsg(res), "err");
        return;
      }
      var pid = res.plan_id;
      var polUsed = normalizePolicy(res.policy || pol);
      var selCount = (res.stats && res.stats.selected_default != null)
        ? Number(res.stats.selected_default)
        : (res.items || []).filter(function (it) { return it.selected !== false; }).length;
      if (!(selCount > 0)) {
        toast("所选会话均被范围或保护规则跳过，未生成可执行项", "warn");
        closeTidyModal();
        return;
      }
      if (res.effective_models) S.effModels = res.effective_models;
      var t = S.runTasks[pid] || { planId: pid, lastApplied: 0, lastDone: 0 };
      t.planId = pid; t.pol = polUsed; t.selCount = selCount; t.lastPlanRes = res; t.finished = false; t.webMode = false;
      t.failedState = false; t.partialState = false; t.toastDoneShown = false; t.failCount = 0;
      t.startedAt = Date.now(); t.deadline = 0;
      S.runTasks[pid] = t;
      TIDY_VIEW.planId = pid;
      renderTidyModalFromState();
      pollPlanOnce(pid);
    }, function () {
      unlockTidyCreating();
    });
  }

  function openExistingPlanModal(planId) {
    if (!planId) return;
    unlockTidyCreating(); // 取消可能在途的旧 openQuickTidy 占用并解锁按钮
    var seq = ++tidyPlanSeq;
    var t = S.runTasks[planId];
    ensureModalLayers();
    TIDY_VIEW.closed = false;
    TIDY_VIEW.planId = planId;
    TIDY_VIEW.autoReady = !!S.autoChannelReady;
    TIDY_VIEW.copyOk = true;
    if (t && t.lastPlanRes) {
      if (!t.pol) t.pol = normalizePolicy(t.lastPlanRes.policy || curWorkPolicy());
      if (!t.selCount) t.selCount = (t.lastPlanRes.items || []).filter(function (x) { return x.selected !== false; }).length || t.lastPlanRes.summary_counts && t.lastPlanRes.summary_counts.total || 1;
      renderTidyModalFromState();
      pollPlanOnce(planId);
    } else {
      var dlg = document.getElementById("wbtExecDialog");
      dlg.innerHTML = headHtml("一键整理进度", "", "", "exec") + '<div class="wbt-dlg-body"><div class="wbt-callout">正在读取任务进度…</div></div>';
      document.getElementById("wbtExecMask").classList.add("show");
      post({ action: "titles_plan_status", plan_id: planId }).then(function (res) {
        if (TIDY_VIEW.closed || TIDY_VIEW.planId !== planId || seq !== tidyPlanSeq) return;
        if (!res || !res.ok) { closeTidyModal(); toast("读取任务状态失败：" + errMsg(res), "err"); return; }
        var nt = t || { planId: planId, lastApplied: 0, lastDone: 0 };
        nt.lastPlanRes = res; nt.pol = normalizePolicy(res.policy || curWorkPolicy());
        nt.selCount = (res.summary_counts && res.summary_counts.total) || (res.items || []).length || 1;
        S.runTasks[planId] = nt;
        renderTidyModalFromState();
      });
    }
  }

  function closeTidyModal() {
    TIDY_VIEW.closed = true;
    tidyPlanSeq++; // 使在途的旧 openQuickTidy / openExistingPlanModal 回调失效
    var curPid = TIDY_VIEW.planId;
    if (curPid && S.runTasks[curPid] && S.runTasks[curPid].finished && S.runTasks[curPid].failedState) {
      delete S.runTasks[curPid]; // 失败/部分失败提示在用户查看并关闭弹窗后清除
    }
    TIDY_VIEW.planId = null;
    var m = document.getElementById("wbtExecMask");
    if (m) m.classList.remove("show");
    renderRunPills();
  }

  // 后端 draft_plan/apply_plan 定稿时会把 needs_ai 置 false 且 status 置 drafted；这里同时用 status 兜底防旧缓存
  function itemNeedsAi(it) {
    if (!it) return false;
    if (it.status === "drafted" || it.status === "applied" || it.status === "unchanged" || it.status === "rolled_back") return false;
    return it.needs_ai === undefined ? it.status === "pending_ai" : !!it.needs_ai;
  }

  function buildApplyPrompt(planId, pol, count, direct) {
    var eff = S.effModels || localEffectiveModels(pol);
    var t0 = S.runTasks[planId] || {};
    var planItems = (t0.lastPlanRes && t0.lastPlanRes.items) || [];
    var selPlanItems = planItems.filter(function (it) { return it.selected !== false; });
    var reqList = selPlanItems.filter(function (it) { return it.user_requirement && String(it.user_requirement).trim(); });
    var reqIds = {};
    reqList.forEach(function (it) { reqIds[it.sid] = true; });
    var manualLockedN = selPlanItems.filter(function (it) { return !!it.manual_edit && !it.user_requirement; }).length;
    var aiNeedN = (pol.rule_only && reqList.length === 0) ? 0 : selPlanItems.filter(function (it) { return itemNeedsAi(it) && !reqIds[it.sid]; }).length;
    var hasPendingAi = selPlanItems.some(function (it) { return it.status === "pending_ai" && it.needs_ai !== false; });
    var effRuleOnly = !!pol.rule_only && reqList.length === 0;

    if (!effRuleOnly && selPlanItems.length > 0 && aiNeedN === 0 && reqList.length === 0 && !hasPendingAi) {
      var dSteps = [];
      dSteps.push("1. 这批标题已经全部定稿，不需要任何 AI 归纳或改写，也不要套模板、不要改字。直接运行：\n   python \"<技能目录>/scripts/wb_toolbox.py\" titles apply --plan-id " + planId + " --via prepare 获取官方工具参数 mcp_calls。");
      dSteps.push("2. 用 ToolSearch 搜索并加载官方改名工具 workbuddy_app_set_conversation_title，把 mcp_calls 里的 {conversationId, title} 原样分批用 DeferExecuteTool 写回（不要写 SQLite 数据库、不要改 JSONL 文件）。把每次调用结果整理成 [{\"sid\":\"...\",\"ok\":true/false,\"message\":\"...\"}] 写入临时文件，运行：\n   python \"<技能目录>/scripts/wb_toolbox.py\" titles record --plan-id " + planId + " --results-file <结果json路径>");
      return "请用 workbuddy-toolbox 技能把计划 " + planId + " 里已定稿的 " + count + " 条会话标题写回。\n\n" +
        "计划编号 plan_id = " + planId + "（这批标题已定稿，不需要模型归纳）。\n\n" +
        "请严格按步骤执行（先把 <技能目录> 替换为 workbuddy-toolbox 技能的绝对路径）：\n" + dSteps.join("\n") + "\n" + syncLineForPol(pol, planId) +
        "\n最后简洁汇报：成功改了哪几个、跳过/失败原因、可回滚批次号（就是 " + planId + "）。";
    }
    var modelLine = effRuleOnly ? "纯规则本地拼装（不需要 AI 起名字）"
      : "优先用便宜模型池：" + (eff.chain && eff.chain.length ? eff.chain.map(function (m) { return m.name + "(" + (m.rate_text || "") + ")"; }).join(" → ") : "预算内最便宜可用模型");
    var syncLine = syncLineForPol(pol, planId);
    var styleHint = stylePromptText(pol.style || "clean");

    var steps = [];
    steps.push("1. 运行只读抽样命令读取增量对话内容与当前草稿：\n   python \"<技能目录>/scripts/wb_toolbox.py\" titles context --plan-id " + planId);
    if (!effRuleOnly || reqList.length > 0) {
      var normalItems = selPlanItems.filter(function (it) { return !reqIds[it.sid] && (itemNeedsAi(it) || !effRuleOnly); });
      if (reqList.length > 0) {
        var reqLines = reqList.map(function (it, i) {
          return "   (" + (i + 1) + ") sid=\"" + it.sid + "\"\n       原标题：" + String(it.orig_title || it.title || "").replace(/\s+/g, " ") + "\n       我的修改要求（原文）：「" + String(it.user_requirement).trim() + "」";
        }).join("\n");
        steps.push([
          "2. 依照我的需求改成这个名字",
          "以下 " + reqList.length + " 个会话我在页面上专门写了修改要求，请严格按每一条原文要求改，不要套模板默认风格：",
          reqLines,
          "处理规则：",
          "a) 上面每个 sid（在 titles context 输出的 need_ai_items 里也带有 user_requirement 字段），请结合它对应的会话内容 sample_text，依照我的需求生成最终完整标题（简洁自然，不超过策略字数上限 " + (pol.max_len || 28) + " 字左右；如果我的需求明确要求了格式/前后缀/字数，优先完全听我的）。",
          "b) 这些需求条目调用 titles draft 时必须传 {\"sid\":\"...\",\"title\":\"最终完整标题\"}（用 title 键传最终完整标题，不要用 summary 键，避免被模板二次包装改掉我要的名字）。"
        ].join("\n"));
        if (normalItems.length > 0) {
          steps.push("3. 其余未写修改要求的条目（共 " + normalItems.length + " 条）：阅读 need_ai_items 里这些 sid 的 sample_text，概括「本会话在做什么」的主题短语（命名风格：' + styleHint + '；不要照抄 (1) 前缀或原标题）。对这些条目传 {\"sid\":\"...\",\"summary\":\"主题短语\"}（不要自己拼日期或分隔符前缀）。把上面第 2 步需求条目的 title 项和第 3 步其余条目的 summary 项合并成同一个 JSON 数组，保存到临时文件后运行：\n   python \"<技能目录>/scripts/wb_toolbox.py\" titles draft --plan-id " + planId + " --drafts-file <草稿json路径>\n   确认计划内所有选中条目都已有最终标题。");
        } else {
          steps.push("3. 把上面所有需求条目的 {\"sid\":\"...\",\"title\":\"最终完整标题\"} 组成 JSON 数组，保存到临时文件后运行：\n   python \"<技能目录>/scripts/wb_toolbox.py\" titles draft --plan-id " + planId + " --drafts-file <草稿json路径>");
        }
      } else {
        steps.push("2. 标题归纳：调用插件子代理 session-titler（若不可用则用上面模型池里的便宜模型自行小批归纳）阅读 need_ai_items 的 sample_text，只概括「本分支/本会话主题短语」（命名风格：' + styleHint + '；分叉会话只看分开后新聊的内容，不要照抄 (1) 前缀或原标题）。输出严格 JSON 数组 [{\"sid\":\"...\",\"summary\":\"12字内主题短语\"}] 到临时文件。\n   注意：我在网页上手动改过标题的条目（本计划共 " + manualLockedN + " 条手改锁定项）已由工具箱锁定为最终完整标题，不会出现在 need_ai_items 里，严禁对它们运行 draft 覆盖或改写。写好后运行：\n   python \"<技能目录>/scripts/wb_toolbox.py\" titles draft --plan-id " + planId + " --drafts-file <草稿json路径>\n   （工具箱只对 AI 主题短语按模板拼装日期、分隔符与长度，不要自己拼完整标题。）");
      }
      steps.push("4. " + (direct
        ? "执行授权：我已经在工具箱网页确认过这份清单，直接运行 python \"<技能目录>/scripts/wb_toolbox.py\" titles apply --plan-id " + planId + " --via prepare 获取官方工具参数 mcp_calls（无需再问我一遍）。"
        : "先只生成草稿并在对话里给我展示「旧标题 → 新标题」对照清单，等我回复「确认」后再运行 python \"<技能目录>/scripts/wb_toolbox.py\" titles apply --plan-id " + planId + " --via prepare 获取官方工具参数 mcp_calls。"));
      steps.push("5. 用 ToolSearch 搜索并加载官方改名工具 workbuddy_app_set_conversation_title，把 mcp_calls 里的 {conversationId, title} 分批用 DeferExecuteTool 写回（不要写 SQLite 数据库、不要改 JSONL 文件）。把每次调用结果整理成 [{\"sid\":\"...\",\"ok\":true/false,\"message\":\"...\"}] 写入临时文件，运行：\n   python \"<技能目录>/scripts/wb_toolbox.py\" titles record --plan-id " + planId + " --results-file <结果json路径>");
    } else {
      steps.push("2. 本策略为纯规则命名，工具箱已算好最终标题（跳过 AI 归纳，直接执行）。" + (direct ? "我已确认清单，直接运行" : "先给我看一眼「旧 → 新」清单，我回复确认后再运行") + " python \"<技能目录>/scripts/wb_toolbox.py\" titles apply --plan-id " + planId + " --via prepare 获取 mcp_calls。");
      steps.push("3. 用 ToolSearch 加载官方工具 workbuddy_app_set_conversation_title，分批 DeferExecuteTool 写回 mcp_calls；把结果写成 [{\"sid\":\"...\",\"ok\":true/false}] JSON 文件后运行 python \"<技能目录>/scripts/wb_toolbox.py\" titles record --plan-id " + planId + " --results-file <结果json路径> 回写账本。");
    }

    return "请用 workbuddy-toolbox 技能按策略「" + (pol.name || "") + "」整理我在工具箱选好的 " + count + " 个会话标题。\n\n" +
      "计划编号 plan_id = " + planId + "（会话白名单和已确认草稿都已存在计划账本里，以该 plan 为准，不要额外挑选会话）。\n" +
      "标题规则：长度不超过 " + (pol.max_len || 28) + " 字（有专门需求的条目优先按需求）；命名风格：" + styleHint + "；模型策略：" + modelLine + "（最大成本：" + costCapText(pol.cost_cap) + "）。\n\n" +
      "请严格按步骤执行（先把 <技能目录> 替换为 workbuddy-toolbox 技能的绝对路径）：\n" + steps.join("\n") + "\n" + syncLine +
      "最后简洁汇报：成功改了哪几个、跳过/失败原因、可回滚批次号（就是 " + planId + "）。";
  }

  function syncLineForPol(pol, planId) {
    return masterSyncOn()
      ? "6. 检查副本同步：当前「自动命名整理」总开关已开启，用 titles status --plan-id " + planId + " 检查 replica_summary / sync_summary；若本机标题已应用但副本尚未同步，运行 python \"<技能目录>/scripts/wb_toolbox.py\" titles sync-replicas --plan-id " + planId + " --execute 把新名字同步到对应账号副本（严格血缘匹配，只改标题）。\n"
      : "6. 只处理本机当前登录账号这批会话，不动其他账号（自动命名整理总开关未开启）。\n";
  }

  function renderTidyModalFromState() {
    var pid = TIDY_VIEW.planId;
    var t = S.runTasks[pid] || {};
    var pol = normalizePolicy(t.pol || curWorkPolicy());
    var count = t.selCount || selectedSidsList().length || 1;
    TIDY_VIEW.prompt = buildApplyPrompt(pid, pol, count, true);

    var dlg = document.getElementById("wbtExecDialog");
    var directChkHtml = '<label class="wbt-check-label"><input type="checkbox" class="chk" id="wbtTidyPreviewFirstChk"><span>先让 AI 列给我看一遍再改（不勾则直接改）</span></label>';

    var tItems = (t.lastPlanRes && t.lastPlanRes.items) || [];
    var reqItems = tItems.filter(function (it) { return it.selected !== false && it.user_requirement && String(it.user_requirement).trim(); });
    var reqN = reqItems.length;
    var manualNoteHtml = "";
    if (reqN > 0) {
      manualNoteHtml = '<div class="wbt-callout info" style="margin-bottom:10px;font-size:12px">你在页面手改了 <b>' + reqN + '</b> 条：已把你的输入原样写进给 AI 的对话里，专门请 AI 依照你的需求改成这个名字。</div>';
    }

    dlg.innerHTML =
      headHtml("整理对话 · 复制给 AI 的对话", "按当前策略「" + esc(pol.name || "") + "」处理已勾选的 " + count + " 个对话（计划已保存）",
        '<button type="button" class="btn small ghost" id="wbtTidyMinBtn" title="最小化到主页进度条">后台继续跑</button>', "exec") +
      '<div class="wbt-dlg-body">' +
        '<div id="wbtTidyPlanStatusLine" style="margin-bottom:10px"></div>' +
        manualNoteHtml +
        '<div class="wbt-exec-card rec wbt-ai-hero" id="wbtTidyCard1">' +
          '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap"><h4>复制给 AI 的对话</h4><span class="wbt-badge brand">推荐</span></div>' +
          '<p style="margin:4px 0 8px;font-size:12.5px;color:var(--text-2)">粘贴到 WorkBuddy 发送：用官方改名工具写回、侧边栏立即生效；你输入的修改要求也会一起交给 AI 按需求处理。</p>' +
          '<pre class="wbt-prompt-box" id="wbtTidyPromptPre"></pre>' +
          '<div class="wbt-hero-btns">' +
            '<button type="button" class="btn primary" id="wbtTidyCopyBtn">复制给 AI 的对话</button>' +
            '<button type="button" class="btn" id="wbtTidyCopyOpenBtn">复制并打开 WorkBuddy</button>' +
          '</div>' +
          '<div id="wbtCopyStateBox" style="font-size:11.5px;color:var(--text-3);margin-top:8px">粘贴发送后 AI 会自动开始改，本页会自动跟踪进度</div>' +
        '</div>' +

        '<details class="wbt-fold wbt-web-fold" id="wbtWebRunFold">' +
          '<summary>不想复制粘贴？展开用 Web 后台直接跑</summary>' +
          '<div class="wbt-exec-card" id="wbtTidyCard2" style="margin-top:10px">' +
            '<div style="display:flex;justify-content:space-between;align-items:center;gap:6px"><h4>Web 后台直接跑</h4><span class="wbt-badge warm">实验</span></div>' +
            '<p>由工具箱后台通过 HTTP 直连模型归纳并写回（会处理你写的修改要求，但侧边栏不会立刻变，需重开列表或重启软件）。</p>' +
            '<div id="wbtWebRunBox"></div>' +
            '<div class="wbt-way-btns" id="wbtWebBtnBox"></div>' +
          '</div>' +
        '</details>' +
      '</div>' +
      '<div class="wbt-dlg-foot">' + directChkHtml + '<button type="button" class="btn ghost" data-wt-close="1">关闭弹窗（后台继续跟踪）</button></div>';

    document.getElementById("wbtTidyMinBtn").addEventListener("click", closeTidyModal);
    dlg.querySelector('[data-wt-close]').addEventListener("click", closeTidyModal);
    document.getElementById("wbtTidyPreviewFirstChk").addEventListener("change", function (e) {
      updateTidyPrompt(!e.target.checked);
    });
    document.getElementById("wbtTidyCopyBtn").addEventListener("click", function () { doTidyCopy(false); });
    document.getElementById("wbtTidyCopyOpenBtn").addEventListener("click", function () { doTidyCopy(true); });

    updateTidyPrompt(true);
    renderWebCardBox();
    renderTidyLiveStatus(t.lastPlanRes || t);
  }

  function updateTidyPrompt(direct) {
    var pid = TIDY_VIEW.planId, t = S.runTasks[pid] || {};
    var pol = normalizePolicy(t.pol || curWorkPolicy());
    TIDY_VIEW.prompt = buildApplyPrompt(pid, pol, t.selCount || 1, direct);
    var pre = document.getElementById("wbtTidyPromptPre");
    if (pre) pre.textContent = TIDY_VIEW.prompt;
  }

  function doTidyCopy(openWindow) {
    var pid = TIDY_VIEW.planId, t = S.runTasks[pid] || {};
    var btn1 = document.getElementById("wbtTidyCopyBtn");
    copyText(TIDY_VIEW.prompt).then(function (ok) {
      if (!ok) { toast("自动复制失败，请手动选中指令文本复制。", "err"); return; }
      TIDY_VIEW.copyOk = true;
      if (btn1) { btn1.textContent = "已复制 ✓ 去 WorkBuddy 粘贴发送"; btn1.classList.add("primary"); }
      var cs = document.getElementById("wbtCopyStateBox");
      if (cs) cs.innerHTML = '<span style="color:var(--brand-ink);font-weight:600">已复制 ✓ 去 WorkBuddy 粘贴发送</span> · 正在后台跟踪执行进度…';
      if (t) { t.deadline = Date.now() + 180000; t.aiStarted = true; }
      toast(openWindow ? "已复制指令并唤起 WorkBuddy，粘贴发送即可。" : "已复制整理指令！到 WorkBuddy 对话框粘贴发送即可。", "ok");
      if (openWindow) post({ action: "titles_focus_client" });
      startPlanPolling(pid, "ai");
    });
  }

  function renderWebCardBox() {
    var box = document.getElementById("wbtWebRunBox"), btnBox = document.getElementById("wbtWebBtnBox");
    if (!box || !btnBox) return;
    var pid = TIDY_VIEW.planId, t = S.runTasks[pid] || {};
    var pol = t.pol || curWorkPolicy();
    var eff = (t.lastPlanRes && t.lastPlanRes.effective_models) || S.effModels || localEffectiveModels(pol);
    var run = t.lastPlanRes && t.lastPlanRes.web_run ? t.lastPlanRes.web_run : null;
    var wfold = document.getElementById("wbtWebRunFold");
    if (wfold && run && run.state && run.state !== "idle") wfold.open = true;

    if (run && run.state && run.state !== "idle") {
      var pct = run.total ? Math.min(100, Math.round((run.done || 0) / run.total * 100)) : (run.state === "done" ? 100 : 20);
      var stCls = run.state === "error" ? "err" : (run.state === "partial" ? "warn" : "info");
      var extra = "";
      if (run.state === "done") {
        var rs = t.lastPlanRes && (t.lastPlanRes.replica_summary || t.lastPlanRes.sync_summary);
        extra = '<div style="margin-top:6px;font-size:11.5px">本机标题已写入' + (rs && rs.summary ? '，副本同步：改 ' + (rs.summary.applied || 0) + ' 个 / 跳 ' + (rs.summary.skipped || 0) + ' 个' : ((pol.scope === "group" && pol.sync_all_accounts) ? '，副本同步状态见改名记录' : '')) + '。</div>';
      } else if (run.state === "error" || run.state === "partial") {
        extra = '<div style="margin-top:8px"><button type="button" class="btn small primary" id="wbtSwitchToAiBtn">改用复制给 AI</button></div>';
      }
      box.innerHTML = '<div class="wbt-callout ' + stCls + '" style="font-size:12px;padding:10px 11px">' +
        '<div style="display:flex;justify-content:space-between;gap:8px"><b>' + esc(run.stage || (run.state === "done" ? "已完成" : run.state === "error" ? "失败" : run.state === "partial" ? "部分完成" : "进行中")) + '</b><span>' + (run.done || 0) + '/' + (run.total || t.selCount || 0) + '</span></div>' +
        '<div class="wbt-progress" style="margin:8px 0"><i style="width:' + pct + '%"></i></div>' +
        (run.message ? '<div style="font-size:11.5px;word-break:break-word">' + esc(run.message) + '</div>' : '') + extra + '</div>';
      var sw = document.getElementById("wbtSwitchToAiBtn");
      if (sw) sw.addEventListener("click", function () {
        var c1 = document.getElementById("wbtTidyCard1");
        var cb = document.getElementById("wbtTidyCopyBtn");
        if (cb) { cb.textContent = "复制给 AI 的对话（推荐改用此方式）"; cb.focus(); }
        if (c1) c1.style.boxShadow = "0 0 0 3px var(--brand-line)";
      });

      btnBox.innerHTML = run.state === "done" || run.state === "error" || run.state === "partial"
        ? '<button type="button" class="btn small ghost block" id="wbtWebCloseDoneBtn">关闭并查看改名记录</button>'
        : '<button type="button" class="btn small ghost block" id="wbtWebMinBtn">最小化到主页进度胶囊（后台继续）</button>';
      var cd = document.getElementById("wbtWebCloseDoneBtn");
      if (cd) cd.addEventListener("click", function () { closeTidyModal(); loadBatches(); refreshPreview("keep"); });
      var wm = document.getElementById("wbtWebMinBtn");
      if (wm) wm.addEventListener("click", closeTidyModal);
      return;
    }

    var itemsList = (t.lastPlanRes && t.lastPlanRes.items) || null;
    var selList = itemsList ? itemsList.filter(function (it) { return it.selected !== false; }) : null;
    var aiNeedCount = selList ? selList.filter(function (it) { return itemNeedsAi(it); }).length : null;
    if (selList && selList.length > 0 && aiNeedCount === 0) {
      box.innerHTML = '<div class="wbt-callout info" style="font-size:12px;padding:10px 11px"><b style="color:var(--brand-ink)">无需 AI，可直接写回</b><div style="font-size:11.5px;margin-top:3px">勾选的标题都已由你手动定稿或为纯规则结果，0 积分、不调任何模型。</div></div>';
      btnBox.innerHTML = '<button type="button" class="btn primary block" id="wbtRunWebNowBtn">直接写回这 ' + (selList.length || t.selCount || 0) + ' 个（不调 AI）</button>' +
        '<div class="wbt-muted-xs" style="font-size:11px">直接写入本机数据库；客户端开着时，侧边栏需重开列表或重启软件后显示</div>';
      document.getElementById("wbtRunWebNowBtn").addEventListener("click", function () { confirmAndRunWeb(pid); });
      return;
    }

    if (TIDY_VIEW.autoReady) {
      var modelTxt = pol.rule_only ? "纯规则直写（不调模型 · 0 积分）" : "后台归纳模型：" + esc(eff.chain && eff.chain[0] ? eff.chain[0].name + "（" + eff.chain[0].rate_text + "）" : "按成本池自动选择");
      box.innerHTML = '<div class="wbt-callout info" style="font-size:12px;padding:10px 11px"><b style="color:var(--brand-ink)">后台执行通道已就绪</b><div style="font-size:11.5px;margin-top:3px">' + modelTxt + '</div></div>';
      btnBox.innerHTML = '<button type="button" class="btn primary block" id="wbtRunWebNowBtn">后台直接跑（' + (t.selCount || 0) + ' 个）</button>' +
        '<div class="wbt-muted-xs" style="font-size:11px">客户端开着时写入后需重开侧边栏列表或重启软件显示最新标题</div>';
      document.getElementById("wbtRunWebNowBtn").addEventListener("click", function () { confirmAndRunWeb(pid); });
    } else {
      var eff0 = (t.lastPlanRes && t.lastPlanRes.effective_models) || S.effModels || localEffectiveModels(pol);
      var noChain = !pol.rule_only && (!eff0.chain || !eff0.chain.length);
      box.innerHTML = (TIDY_VIEW.channelErr || noChain
        ? '<div class="wbt-callout err" style="font-size:12px;padding:10px 11px">' + esc(TIDY_VIEW.channelErr || "当前成本上限内没有可用于后台归纳的模型，请先放宽成本上限或换勾选模型，或改用左侧方式 1。") + '</div>'
        : '<div class="wbt-callout" style="font-size:12px;padding:10px 11px">通道状态：尚未初始化。后台会用当前策略首选模型归纳并直接写入本机标题。</div>');
      btnBox.innerHTML = '<button type="button" class="btn block" id="wbtInitWebChBtn"' + (noChain ? " disabled" : "") + '>' + (TIDY_VIEW.initing ? "正在检查后台通道…" : "初始化后台执行通道") + '</button>';
      var ib = document.getElementById("wbtInitWebChBtn");
      if (ib) ib.addEventListener("click", function () {
        TIDY_VIEW.initing = true;
        renderWebCardBox();
        setTimeout(function () {
          TIDY_VIEW.initing = false;
          TIDY_VIEW.autoReady = true;
          S.autoChannelReady = true;
          if (!TIDY_VIEW.closed && document.getElementById("wbtExecMask").classList.contains("show")) renderWebCardBox();
          toast("后台执行通道已就绪。", "ok");
        }, 650);
      });
    }
  }

  function confirmAndRunWeb(pid) {
    var t0 = S.runTasks[pid] || {};
    var itemsList = (t0.lastPlanRes && t0.lastPlanRes.items) || null;
    var selList = itemsList ? itemsList.filter(function (it) { return it.selected !== false; }) : null;
    var noAi = !!(selList && selList.length > 0 && selList.every(function (it) { return !itemNeedsAi(it) && !it.user_requirement; }));
    confirmSub({
      title: noAi ? "确认直接写回这些标题？" : "确认由后台直接整理标题？",
      sub: noAi ? "按规则生成已定稿（0 积分 · 不调模型）" : "本地归纳 + 受控写入（执行前自动备份数据库）",
      html: noAi
        ? '<div class="wbt-callout info">将把已勾选的规则定稿标题直接写入，不会调用模型。执行前自动备份数据库。当前客户端正在运行时，侧边栏需<b>重开列表或重启软件</b>后完全显示。</div>'
        : '<div class="wbt-callout warn">将由本地后台直接归纳并写入标题。个别未归纳成功的条目会保留原标题并在结果中列出，不会强写。当前客户端正在运行时，新标题需<b>重开侧边栏列表或重启软件</b>后完全显示（非当前账号同步副本下次切号可见）。</div>',
      okText: noAi ? "直接写回" : "后台直接跑",
      hint: noAi ? "原文写回，不调用任何模型" : "后台归纳使用当前策略模型链，失败会给出原因"
    }).then(function (ok) {
      if (!ok) return;
      post({ action: "titles_execute_web", plan_id: pid }).then(function (res) {
        if (!res || !res.ok) { toast("启动后台执行失败：" + errMsg(res), "err"); return; }
        var t = S.runTasks[pid] || (S.runTasks[pid] = { planId: pid, lastApplied: 0 });
        if (res.started === false) {
          toast(res.report || "该整理计划已在后台执行中，已为你同步最新进度。", "warn");
        }
        t.webMode = true;
        t.finished = false;
        t.failedState = false;
        t.partialState = false;
        t.toastDoneShown = false;
        t.failCount = 0;
        t.deadline = Date.now() + 180000;
        // 不写死本地“排队中”假状态，直接拉后端真实 web_run 并启动轮询
        pollPlanOnce(pid).then(function () {
          if (!t.finished) startPlanPolling(pid, "web");
        });
      });
    });
  }

  function pollPlanOnce(pid) {
    return post({ action: "titles_plan_status", plan_id: pid }).then(function (res) {
      handlePlanStatus(pid, res);
      return res;
    });
  }

  function startPlanPolling(pid, kind) {
    var t = S.runTasks[pid];
    if (!t || t.finished) return;
    if (t.timer) { clearTimeout(t.timer); t.timer = null; }
    var baseDelay = kind === "web" ? 1500 : (kind === "ai" ? 2500 : 5500);
    if (!t.deadline) t.deadline = Date.now() + 180000; // bg 恢复默认 3 分钟窗口，防止无限轮询
    t.failCount = t.failCount || 0;
    function loop() {
      t.timer = null; // 本次定时器已触发，旧句柄立即置空，保证 deadline 到期后 t.timer 为 null
      if (t.finished) return;
      if (t.deadline && Date.now() > t.deadline) {
        t.deadline = 0;
        renderRunPills();
        if (!TIDY_VIEW.closed && TIDY_VIEW.planId === pid) renderTidyLiveStatus(t.lastPlanRes || {});
        return; // 到期后停表，下次 onShow 进入时重新开窗口恢复
      }
      pollPlanOnce(pid).then(function (res) {
        if (res && res.ok) t.failCount = 0;
        else t.failCount = (t.failCount || 0) + 1;
        if (!t.finished) {
          var delay = t.failCount > 0 ? Math.min(30000, baseDelay * Math.pow(2, t.failCount - 1)) : baseDelay;
          t.timer = setTimeout(loop, delay);
        }
      });
    }
    t.timer = setTimeout(loop, baseDelay);
  }

  function handlePlanStatus(pid, res) {
    if (!res || !res.ok) return;
    var t = S.runTasks[pid] || (S.runTasks[pid] = { planId: pid, lastApplied: 0, lastDone: 0, startedAt: Date.now() });
    // 合并缓存兜底 needs_ai / orig_title：后端显式给出的值（含 false）绝不覆盖
    var prevItems = (t.lastPlanRes && t.lastPlanRes.items) || [];
    var prevBySid = {};
    prevItems.forEach(function (it) { if (it && it.sid != null) prevBySid[String(it.sid)] = it; });
    (res.items || []).forEach(function (it) {
      if (!it) return;
      var p = prevBySid[String(it.sid)] || {};
      if (it.needs_ai === undefined && p.needs_ai !== undefined) it.needs_ai = p.needs_ai;
      if ((it.orig_title === undefined || it.orig_title === null || it.orig_title === "") && p.orig_title) it.orig_title = p.orig_title;
      it.needs_ai = !!it.needs_ai;
      it.orig_title = it.orig_title || it.title || "";
    });
    t.lastPlanRes = res;
    var c = res.summary_counts || {};
    var okDone = (c.applied || 0) + (c.unchanged || 0) + (c.rolled_back || 0); // 真实成功数，不含 failed
    var failN = (c.failed || 0);
    var total = c.total || (t.selCount || 0);
    var web = res.web_run || {};

    // 有实际写入进展时刷新记录卡（限频，避免高频重绘）
    var touched = okDone + failN > 0;
    var now = Date.now();
    if (touched && (!t.lastBatchRefreshAt || now - t.lastBatchRefreshAt > 7000)) {
      t.lastBatchRefreshAt = now;
      loadBatches();
      if (!t.lastPreviewRefreshAt || now - t.lastPreviewRefreshAt > 9000) {
        t.lastPreviewRefreshAt = now;
        refreshPreview("keep");
      }
    }

    var isErrState = res.status === "failed" || web.state === "error";
    var isPartialState = !isErrState && (res.status === "partial" || web.state === "partial");
    var isOkState = !isErrState && !isPartialState && (
      res.status === "applied" || res.status === "rolled_back" || web.state === "done" || (total > 0 && okDone >= total)
    );

    if (isOkState || isPartialState || isErrState) {
      t.finished = true;
      if (t.timer) { clearTimeout(t.timer); t.timer = null; }
      t.failedState = !isOkState;   // 失败/部分失败保留主页胶囊入口供用户查看明细
      t.partialState = isPartialState;
      // 清理已改项的手改草稿缓存
      (res.items || []).forEach(function (it) {
        if (it.status === "applied" || it.status === "unchanged") delete S.draftEdits[it.sid];
      });
      Promise.all([loadBatches(), refreshPreview("keep")]).then(function () {
        renderRunPills();
      });
      renderRunPills();
      if (!t.toastDoneShown) {
        t.toastDoneShown = true;
        if (isErrState) {
          var emsg = web.message || (failN ? ("失败 " + failN + " 条，可在详情中查看原因") : "未成功写回标题，可在详情中查看原因");
          toast("标题整理未完成：" + emsg, "err");
        } else if (isPartialState) {
          toast(web.message || res.report || "标题整理部分完成，部分条目未写回，可在弹窗或改名记录中查看详情。", "warn");
        } else {
          toast("标题整理已完成，结果已记入「改名记录与还原」。", "ok");
        }
      }
    } else {
      t.failedState = false;
      t.partialState = false;
      renderRunPills();
    }

    if (!TIDY_VIEW.closed && document.getElementById("wbtExecMask").classList.contains("show") && TIDY_VIEW.planId === pid) {
      renderTidyLiveStatus(res);
      if (web.state && web.state !== "idle") renderWebCardBox();
    }
  }

  function renderTidyLiveStatus(res) {
    var line = document.getElementById("wbtTidyPlanStatusLine");
    if (!line || !res) return;
    var c = res.summary_counts || {};
    var done = (c.applied || 0) + (c.unchanged || 0) + (c.failed || 0);
    var total = c.total || (res.items ? res.items.length : 0);
    var t = S.runTasks[TIDY_VIEW.planId] || {};
    if (t.finished || done > 0 || (res.status && res.status !== "prepared" && res.status !== "drafted")) {
      var boxCls = (t.failedState && !t.partialState) || res.status === "failed" || (res.web_run && res.web_run.state === "error") ? "err"
        : ((t.partialState || res.status === "partial" || (res.web_run && res.web_run.state === "partial")) ? "warn" : "info");
      var prefix = boxCls === "err" ? "未完成：" : (boxCls === "warn" ? "部分完成：" : "进度：");
      line.innerHTML = '<div class="wbt-callout ' + boxCls + '" style="padding:9px 12px;font-size:12px">' + prefix + '已写入 <b>' + (c.applied || 0) + '</b> 个' +
        (c.failed ? ' · 失败 <b>' + c.failed + '</b>' : '') + (c.unchanged ? ' · 无需变化 ' + c.unchanged : '') +
        '（共 ' + total + ' 个）' + (t.deadline && !t.finished ? ' · 自动轮询中' : ' · 点下方按钮可手动刷新') +
        ' <button type="button" class="btn small ghost" id="wbtManualPollBtn" style="margin-left:6px">刷新进度</button></div>';
      var mp = document.getElementById("wbtManualPollBtn");
      if (mp) mp.addEventListener("click", function () {
        var pid = TIDY_VIEW.planId;
        if (t) { t.finished = false; t.deadline = Date.now() + 60000; t.toastDoneShown = true; t.failCount = 0; }
        pollPlanOnce(pid).then(function () { if (t && !t.finished) startPlanPolling(pid, "ai"); });
      });
    } else {
      line.innerHTML = '<div class="wbt-callout" style="padding:9px 12px;font-size:12px">计划已就绪，共 ' + (total || t.selCount || 0) + ' 个待处理会话。点下方「复制给 AI 的对话」去 WorkBuddy 发送后，这里会自动显示进度。</div>';
    }
  }

  function renderRunPills() {
    var mount = document.getElementById("wbtRunPillMount");
    if (!mount) return;
    var html = "";
    Object.keys(S.runTasks).forEach(function (pid) {
      var t = S.runTasks[pid];
      if (!t) return;
      var c = (t.lastPlanRes && t.lastPlanRes.summary_counts) || {};
      var appliedN = (c.applied || 0) + (c.unchanged || 0);
      var failedN = (c.failed || 0);
      var total = c.total || t.selCount || 0;
      if (t.finished && t.failedState) {
        // 失败/部分失败保留警示胶囊，点击重新打开明细，点 × 或查看后关闭弹窗再清除
        var col = t.partialState ? "var(--warm, #d98a00)" : "var(--danger, #d93026)";
        var label = t.partialState ? "部分完成 · 点击查看" : "整理失败 · 点击查看";
        html += '<div class="wbt-run-pill" data-wt-open-run="' + esc(pid) + '" role="button" tabindex="0" title="点击查看未完成的标题明细" style="border-color:rgba(214,69,69,.35)">' +
          '<span class="dot-live" style="background:' + col + ';box-shadow:none;animation:none"></span>' +
          '<span><b style="color:' + col + '">' + label + '</b> · 已写回 ' + appliedN + ' / 共 ' + total + (failedN ? ' · 失败 ' + failedN : '') + '</span>' +
          '<button type="button" class="btn small ghost" data-wt-dismiss-run="' + esc(pid) + '" style="margin-left:2px;padding:0 7px" title="清除此提示" aria-label="清除此提示">×</button></div>';
        return;
      }
      if (t.finished) return;
      // 只给已开始执行的（复制后或 Web 启动后）显示胶囊
      var hasProgress = t.aiStarted || t.webMode || (t.lastPlanRes && t.lastPlanRes.summary_counts && t.lastPlanRes.summary_counts.applied > 0);
      if (!hasProgress) return;
      var pct = total ? Math.round(appliedN / total * 100) : 15;
      var stage = (t.lastPlanRes && t.lastPlanRes.web_run && t.lastPlanRes.web_run.stage) || (t.deadline ? "跟踪中" : "待检查");
      html += '<div class="wbt-run-pill" data-wt-open-run="' + esc(pid) + '" role="button" tabindex="0" title="点击查看一键整理进度">' +
        '<span class="dot-live"></span><span><b>后台正在执行：</b>' + appliedN + '/' + total + ' · ' + esc(stage) + '</span>' +
        '<div class="wbt-progress"><i style="width:' + Math.max(4, pct) + '%"></i></div><span class="wbt-muted-xs">查看</span></div>';
    });
    mount.innerHTML = html;
  }

  // ---------- 专业模式（同一页签内 S.mode='pro'，与简洁主页共享 workPolicy / preview / plan） ----------
  function renderProView() {
    var pane = document.getElementById("insPane-titles");
    if (!pane) return;
    var root = document.getElementById("wbtTitlesRoot");
    if (!root) { pane.innerHTML = '<div class="wbt-root" id="wbtTitlesRoot"></div>'; root = document.getElementById("wbtTitlesRoot"); }
    var pol = curWorkPolicy();
    var tplOpts = S.templates.all.map(function (t) {
      return '<option value="' + esc(t.id) + '"' + (!pol.custom_blocks && pol.tpl_id === t.id ? " selected" : "") + '>' + esc(t.name) + (t.builtin ? "" : "（我的）") + '</option>';
    }).join("");

    var bound = S.syncState.bound_accounts || [];
    var uidOpts = '<option value="">当前登录账号（默认）</option>' + bound.map(function (a) {
      return '<option value="' + esc(a.uid) + '"' + (S.proUid === a.uid ? " selected" : "") + '>' + esc(a.label || a.uid) + '（仅预览参考）</option>';
    }).join("");

    root.innerHTML =
      '<div id="wbtRunPillMount"></div>' +
      '<div class="wbt-pro-bar">' +
        '<div class="wbt-pro-bar-l"><button type="button" class="btn small ghost" data-wt-act="leave-pro">← 返回简洁主页</button><h2>专业模式（完整参数面板）</h2><span class="wbt-badge outline">与简洁主页共用策略与预览引擎</span></div>' +
        '<div class="wbt-pro-bar-r"><button type="button" class="btn" data-wt-act="pro-save-new">用当前参数保存为新策略</button><button type="button" class="btn primary" data-wt-act="quick-tidy" id="wbtProTopTidyBtn">一键整理</button></div>' +
      '</div>' +
      '<div class="wbt-pro-grid">' +
        // 左栏
        '<article class="card wbt-pro-col">' +
          '<div class="card-head"><h2>范围与规则</h2><span class="chip plain">纯内存预览</span></div>' +
          '<div class="wbt-pro-sec">账号与整理范围</div>' +
          '<div class="wbt-pro-field"><select class="select slim" data-wt-pro="uid" aria-label="预览账号">' + uidOpts + '</select></div>' +
          '<div class="wbt-pro-field"><select class="select slim" data-wt-pro="scope" aria-label="整理范围">' +
            [['smart', 'smart · 分叉与同名任务'], ['project', 'project · 指定项目'], ['family', 'family · 分叉家族'], ['auto', 'auto · 自动任务'], ['all', 'all · 全部对话']].map(function (o) {
              return '<option value="' + o[0] + '"' + (pol.scope === o[0] ? " selected" : "") + '>' + o[1] + '</option>';
            }).join("") + '</select></div>' +
          (pol.scope === "project" ? '<div class="wbt-pro-field"><input class="input slim" data-wt-pro="project" placeholder="项目目录关键词" value="' + esc(pol.project || "") + '"></div>' : "") +
          '<div class="wbt-pro-field"><input class="input slim" data-wt-pro-kw="1" placeholder="关键词过滤当前预览标题" value="' + esc(S.proKeyword || "") + '"></div>' +
          '<div class="wbt-pro-field"><select class="select slim" data-wt-pro="days" aria-label="日期范围">' +
            [['0', '全部日期'], ['7', '近 7 天'], ['30', '近 30 天'], ['custom', '自定义天数']].map(function (o) {
              return '<option value="' + o[0] + '"' + (String(S.proDays || "0") === o[0] ? " selected" : "") + '>' + o[1] + '</option>';
            }).join("") + '</select></div>' +
          (String(S.proDays) === "custom" ? '<div class="wbt-pro-field"><input type="number" class="input slim" data-wt-pro-cdays="1" min="1" max="365" value="' + esc(S.proCustomDays || 14) + '" aria-label="自定义天数"></div>' : "") +

          '<div class="wbt-pro-sec">保护规则</div>' +
          '<label class="wbt-check-row"><input type="checkbox" class="chk" data-wt-pro-chk="protect_manual"' + (pol.protect_manual ? " checked" : "") + '><span>保护手动改过的名字</span></label>' +
          '<label class="wbt-check-row"><input type="checkbox" class="chk" data-wt-pro-chk="skip_empty"' + (pol.skip_empty ? " checked" : "") + '><span>跳过没聊过的空分支</span></label>' +

          '<div class="wbt-pro-sec">命名模板</div>' +
          '<div class="wbt-pro-field"><select class="select slim" data-wt-pro="tpl_id" aria-label="模板选择">' + tplOpts + '</select></div>' +
          '<button type="button" class="btn small ghost block" style="margin-top:8px" data-wt-act="pro-new-tpl">+ 新建模板</button>' +
          '<div class="wbt-big-ctl-grid" style="gap:8px;margin-top:10px">' +
            '<div><div class="wbt-muted-xs" style="margin-bottom:4px">长度</div><select class="select slim" data-wt-pro="max_len">' +
              [20, 22, 28, 30, 32, 36].map(function (n) { return '<option value="' + n + '"' + (Number(pol.max_len) === n ? " selected" : "") + '>' + n + ' 字</option>'; }).join("") +
            '</select></div>' +
            '<div><div class="wbt-muted-xs" style="margin-bottom:4px">分隔符</div><select class="select slim" data-wt-pro="sep_override">' +
              '<option value=""' + (!pol.sep_override ? " selected" : "") + '>跟模板</option>' +
              '<option value="｜"' + (pol.sep_override === "｜" ? " selected" : "") + '>｜</option>' +
              '<option value="·"' + (pol.sep_override === "·" ? " selected" : "") + '>·</option>' +
              '<option value=" - "' + (pol.sep_override === " - " ? " selected" : "") + '>-</option>' +
            '</select></div>' +
          '</div>' +

          '<div class="wbt-pro-sec">动态模型池</div>' +
          '<div class="wbt-pro-field"><select class="select slim" data-wt-pro="cost_cap" aria-label="成本上限">' +
            '<option value="free"' + (pol.cost_cap === "free" ? " selected" : "") + '>只用免费（0.00x）</option>' +
            '<option value="0.10"' + (pol.cost_cap === "0.10" ? " selected" : "") + '>最高 0.10x</option>' +
            '<option value="0.15"' + (pol.cost_cap === "0.15" ? " selected" : "") + '>最高 0.15x</option>' +
            '<option value="any"' + (pol.cost_cap === "any" ? " selected" : "") + '>不限成本</option>' +
          '</select></div>' +
          '<button type="button" class="wbt-model-pick-box wbt-pro-model-box" data-wt-act="pro-pick-models"><span class="wbt-mp-chips">' + modelChipsHtml(pol) + '</span><span class="wbt-muted-xs">选择</span></button>' +
          '<label class="wbt-check-row" style="margin-top:6px"><input type="checkbox" class="chk" data-wt-pro-chk="rule_only"' + (pol.rule_only ? " checked" : "") + '><span>纯规则拼装（不调模型）</span></label>' +
        '</article>' +

        // 中栏
        '<article class="card wbt-pro-col" style="padding:14px 16px">' +
          '<div class="card-head" style="margin-bottom:8px"><h2>分叉树与新旧标题预览</h2><div class="card-head-right"><span class="chip" id="wbtProSelChip">已选 0</span><span class="chip plain" id="wbtProTotalChip">共 0</span></div></div>' +
          '<div class="wbt-pro-toolbar">' +
            '<div style="display:flex;gap:6px;flex-wrap:wrap"><button type="button" class="btn small ghost" data-wt-act="pro-sel-all">全选</button><button type="button" class="btn small ghost" data-wt-act="pro-sel-none">清空</button></div>' +
            '<input class="input slim" data-wt-pro-srch="1" placeholder="搜索当前 / 新标题" value="' + esc(S.proSearchQ || "") + '">' +
          '</div>' +
          '<div style="display:flex;gap:14px;flex-wrap:wrap;margin-bottom:8px">' +
            '<label class="wbt-check-label"><input type="checkbox" class="chk" data-wt-pro-view="onlyChanged"' + (S.proOnlyChanged ? " checked" : "") + '><span>仅看有变化</span></label>' +
            '<label class="wbt-check-label"><input type="checkbox" class="chk" data-wt-pro-view="showSkipped"' + (S.proShowSkipped ? " checked" : "") + '><span>显示跳过项</span></label>' +
          '</div>' +
          '<div class="wbt-pro-list" id="wbtProListBox"></div>' +
        '</article>' +

        // 右栏
        '<div class="wbt-pro-right">' +
          '<article class="card wbt-pro-col">' +
            '<div class="card-head"><h2>执行与预检</h2></div>' +
            '<div id="wbtProPrecheckBody"></div>' +
            '<button type="button" class="btn primary block lg" style="margin-top:12px" data-wt-act="quick-tidy" id="wbtProMainExecBtn">一键整理</button>' +
          '</article>' +
          '<article class="card wbt-pro-col" style="margin-top:14px">' +
            '<div class="card-head"><h2>最近批次</h2></div>' +
            '<div id="wbtProBatchMini"></div>' +
          '</article>' +
        '</div>' +
      '</div>';

    enhance(root);
    attachTrack(document.getElementById("wbtProListBox"));
    renderProListOnly();
    renderProSidePanels();
    renderRunPills();
    refreshPreview("keep");
  }

  function proFilteredItems() {
    var q = (S.proSearchQ || "").trim().toLowerCase();
    var kw = (S.proKeyword || "").trim().toLowerCase();
    var days = S.proDays === "custom" ? Number(S.proCustomDays || 14) : Number(S.proDays || 0);
    var now = new Date();
    function inDays(it) {
      if (!days) return true;
      var m = String(it.date_label || "").match(/(\d{1,2})-(\d{1,2})/);
      if (!m) return true;
      var dt = new Date(now.getFullYear(), Number(m[1]) - 1, Number(m[2]));
      if (dt - now > 86400000 * 2) dt.setFullYear(dt.getFullYear() - 1);
      return (now - dt) <= days * 86400000 + 43200000;
    }
    return (S.preview.items || []).filter(function (it) {
      var d = S.draftEdits.hasOwnProperty(it.sid) ? S.draftEdits[it.sid] : (it.draft || "");
      if (kw && (String(it.title || "") + " " + d).toLowerCase().indexOf(kw) < 0) return false;
      if (q && (String(it.title || "") + " " + d).toLowerCase().indexOf(q) < 0) return false;
      if (!inDays(it)) return false;
      if (S.proOnlyChanged) {
        var normOld = String(it.title || "").replace(/^(?:\s*\(\d+\)\s*)+/, "");
        if (normOld.trim() === d.trim()) return false;
      }
      return true;
    });
  }

  function renderProListOnly() {
    var box = document.getElementById("wbtProListBox");
    if (!box || S.mode !== "pro") return;
    var items = proFilteredItems();
    var html = items.map(function (it) {
      var depth = Math.max(0, Math.min(4, Number(it.depth || 0)));
      var edited = S.draftEdits.hasOwnProperty(it.sid);
      var val = edited ? S.draftEdits[it.sid] : (it.draft || "");
      return '<div class="wbt-ptree-row depth-' + depth + (edited || it.draft !== it.title ? " has-change" : "") + '" data-wt-prow="' + esc(it.sid) + '">' +
        (depth > 0 ? '<span class="wbt-ptree-elbow"></span>' : "") +
        '<div class="wbt-ptree-top">' +
          '<input type="checkbox" class="chk" data-wt-sel-sid="' + esc(it.sid) + '"' + (S.selected.has(it.sid) ? " checked" : "") + '>' +
          '<span class="wbt-badge ' + (it.kind === "fork" ? "purple" : (it.kind === "auto" ? "warm" : "outline")) + '">' + esc(it.kind_label || it.kind || "对话") + '</span>' +
          '<span class="wbt-ptree-title">' + oldTitleHtml(it.title) + '</span>' +
          (edited ? '<button type="button" class="btn small ghost" style="flex:none" data-wt-reset-draft="' + esc(it.sid) + '">还原</button>' : "") +
        '</div>' +
        '<div class="wbt-ptree-meta">' + esc((it.date_label ? it.date_label + " · " : "") + (it.note || "")) + (it.transport === "cloud" ? " · 云端任务" : "") + '</div>' +
        '<div class="wbt-ptree-bot"><span class="wbt-prow-arrow">→</span><input type="text" class="wbt-draft-inp' + (edited ? " is-edited" : "") + '" data-wt-draft-sid="' + esc(it.sid) + '" value="' + esc(val) + '" maxlength="200"></div>' +
        '</div>';
    }).join("");
    if (!items.length) html = '<div class="wbt-empty">' + (S.previewLoading ? "正在计算预览…" : "没有符合当前过滤条件的预览项。") + '</div>';

    if (S.proShowSkipped && (S.preview.skipped || []).length) {
      html += '<div class="wbt-skipped-fold"><div class="wbt-muted-xs" style="padding:4px 2px">跳过项（' + S.preview.skipped.length + '）</div>';
      S.preview.skipped.forEach(function (s) {
        html += '<div class="wbt-skipped-item"><span class="grow">' + esc(s.title) + '</span><span class="wbt-pill-tag">' + esc(s.reason) + '</span></div>';
      });
      html += '</div>';
    }
    box.innerHTML = html;
    attachTrack(box);
    updateProCounts();
  }

  function updateProCounts() {
    var n = Array.from(S.selected).filter(function (sid) { return S.knownItemMap[sid]; }).length;
    var c1 = document.getElementById("wbtProSelChip"), c2 = document.getElementById("wbtProTotalChip");
    if (c1) c1.textContent = "已选 " + n;
    if (c2) c2.textContent = "预览 " + S.preview.items.length;
    var b1 = document.getElementById("wbtProMainExecBtn"), b2 = document.getElementById("wbtProTopTidyBtn");
    if (b1) b1.textContent = "一键整理（已选 " + n + "）";
  }

  function renderProSidePanels() {
    var pre = document.getElementById("wbtProPrecheckBody");
    if (!pre) return;
    var pol = curWorkPolicy();
    var eff = S.effModels || localEffectiveModels(pol);
    var first = eff && eff.chain && eff.chain[0] ? eff.chain[0] : null;
    var n = Array.from(S.selected).filter(function (sid) { return S.knownItemMap[sid]; }).length;
    var sk = (S.preview.skipped || []).length;
    var syncOn = !!(S.syncState && S.syncState.enabled);
    var rp = S.preview.replica_preview;

    pre.innerHTML =
      '<div class="wbt-kpi-grid">' +
        '<div class="wbt-kpi-cell"><b>' + n + '</b><span>已选将更新</span></div>' +
        '<div class="wbt-kpi-cell"><b>' + sk + '</b><span>保护跳过</span></div>' +
      '</div>' +
      '<div class="wbt-kv-row"><span>模型首选</span><span>' + (pol.rule_only ? "纯规则（0 模型）" : (first ? esc(first.name) + " · " + esc(first.rate_text || (first.rate + "x")) : "未匹配到可用模型")) + '</span></div>' +
      '<div class="wbt-kv-row"><span>成本上限</span><span>' + costCapText(pol.cost_cap) + (pol.fallback === "auto" ? " · 自动替补" : " · 停下询问") + '</span></div>' +
      '<div class="wbt-kv-row"><span>预计消耗</span><span>' + (pol.rule_only || (first && first.rate === 0) ? "0 积分（免费/纯规则）" : "按所选模型折后倍率计") + '</span></div>' +
      '<div class="wbt-kv-row"><span>账号同步</span><span>' + (masterSyncOn() ? (syncOn ? "开启 · " + esc(S.syncState.scope_label || "同步目标账号") : "总开关已开启 · 待迁移侧同步状态") : "只改当前账号（总开关未开启）") + '</span></div>' +
      (rp && rp.ready && masterSyncOn() ? '<div class="wbt-kv-row"><span>副本预估</span><span>预计同步 ' + (rp.total || 0) + ' 个本地副本</span></div>' : "") +
      (S.proUid ? '<div class="wbt-callout warn" style="margin-top:10px;font-size:11.5px;padding:8px 10px">正在预览其他账号会话：官方工具只改当前登录账号，非当前号行会在写回预检时自动跳过。</div>' : "");

    updateProCounts();
    var bm = document.getElementById("wbtProBatchMini");
    if (bm) {
      var recent = S.batches.slice(0, 3);
      bm.innerHTML = recent.length ? recent.map(function (b) {
        return '<div class="wbt-hist-row" style="padding:8px 0;cursor:default"><div class="wbt-hist-main"><b style="font-size:12px">' + esc(b.pol_name || "批次") + '</b><small>' + esc(b.time_text || "") + ' · ' + esc(b.desc || "") + '</small></div>' +
          (b.can_rollback && !b.rolled_back ? '<button type="button" class="btn small ghost" data-wt-rollback="' + esc(b.id || b.plan_id) + '">回滚</button>' : "") + '</div>';
      }).join("") : '<div class="wbt-muted-xs">还没有执行记录</div>';
    }
  }

  var proRefreshDebounced = null;
  function proTriggerPreview(mode) {
    if (!proRefreshDebounced) proRefreshDebounced = debounce(function (m) { refreshPreview(m || "keep"); }, 260);
    proRefreshDebounced(mode);
  }

  // ---------- 事件委托（绑定在自有容器上并 stopPropagation，避开 app.js 全局 data-act 委托） ----------
  var listenersBound = false;
  function mountGlobalListeners() {
    if (listenersBound) return;
    listenersBound = true;

    var rootHost = document.getElementById("insPane-titles") || document;
    function onHomeClick(e) {
      var inRoot = e.target.closest("#wbtTitlesRoot");
      if (!inRoot) return;
      e.stopPropagation();

      var actEl = e.target.closest("[data-wt-act]");
      if (actEl) {
        var act = actEl.getAttribute("data-wt-act");
        if (act === "enter-pro") { S.mode = "pro"; renderProView(); }
        else if (act === "leave-pro") { S.mode = "simple"; renderHomeAll(); refreshPreview("keep"); }
        else if (act === "open-pol") openPolicyManager({ view: "list" });
        else if (act === "quick-tidy") openQuickTidy();
        else if (act === "refresh-preview") { actEl.classList.add("spinning"); refreshPreview("keep").then(function () { actEl.classList.remove("spinning"); }); }
        else if (act === "toggle-auto-master") setAutoMasterEnabled(!(S.autoMaster && S.autoMaster.enabled));
        else if (act === "open-auto-guide") openAutoGuideModal((S.autoMaster && S.autoMaster.prereq) || {});
        else if (act === "open-history-modal") openHistoryModal();
        else if (act === "open-manual-pick") openManualPickModal([]);
        else if (act === "toggle-skipped") { S.skippedOpen = !S.skippedOpen; renderPreviewListOnly(); }
        else if (act === "toggle-sync-fold") { S.showSyncDetail = !S.showSyncDetail; renderHomeAll(); }
        else if (act === "pro-save-new") { ensureModalLayers(); PM.open = true; document.getElementById("wbtPolMask").classList.add("show"); startNewWizard(clone(curWorkPolicy()), { fromPro: true, step: 1 }); }
        else if (act === "pro-new-tpl") { ensureModalLayers(); PM.open = true; openTemplateEditorInline(null, "pro"); }
        else if (act === "pro-pick-models") openModelPickerSubModal(curWorkPolicy(), function (ids, ruleOnly) {
          curWorkPolicy().model_ids = ids; curWorkPolicy().rule_only = ruleOnly;
          renderProView();
        });
        else if (act === "pro-sel-all") { proFilteredItems().forEach(function (it) { S.selected.add(it.sid); }); renderProListOnly(); renderProSidePanels(); }
        else if (act === "pro-sel-none") { S.selected.clear(); renderProListOnly(); renderProSidePanels(); }
        return;
      }

      var disPill = e.target.closest("[data-wt-dismiss-run]");
      if (disPill) {
        e.stopPropagation();
        var dpid = disPill.getAttribute("data-wt-dismiss-run");
        if (S.runTasks[dpid] && S.runTasks[dpid].timer) { clearTimeout(S.runTasks[dpid].timer); S.runTasks[dpid].timer = null; }
        delete S.runTasks[dpid];
        renderRunPills();
        return;
      }
      var pill = e.target.closest("[data-wt-open-run]");
      if (pill) { openExistingPlanModal(pill.getAttribute("data-wt-open-run")); return; }

      var hiCard = e.target.closest(".wbt-hi-card");
      if (hiCard) {
        e.stopPropagation();
        openHistoryModal({
          bid: hiCard.getAttribute("data-wt-hi-bid") || "",
          idx: Number(hiCard.getAttribute("data-wt-hi-idx") || 0),
          sid: hiCard.getAttribute("data-wt-hi-sid") || ""
        });
        return;
      }
      var rb = e.target.closest("[data-wt-rollback]");
      if (rb) { e.stopPropagation(); openRollbackModal(rb.getAttribute("data-wt-rollback")); return; }

      var jumpMig = e.target.closest("[data-wt-jump-mig]");
      if (jumpMig) {
        goMigrationFromHome(jumpMig.getAttribute("data-wt-jump-mig") === "group");
        return;
      }
      if (e.target.closest("[data-wt-toggle-shared-sync]")) { toggleSharedSync(); return; }
      if (e.target.closest("[data-wt-switch-shared-policy]")) { switchToSharedPolicy(); return; }
      if (e.target.closest("[data-wt-go-titles-shared]")) { goTitlesAndUseShared(); return; }

      var fOne = e.target.closest("[data-wt-force-sid]");
      if (fOne) {
        var fsid = fOne.getAttribute("data-wt-force-sid");
        if (S.forceIds.indexOf(fsid) < 0) S.forceIds.push(fsid);
        S.selected.add(fsid);
        refreshPreview("keep").then(function () { S.selected.add(fsid); renderPreviewListOnly(); });
        return;
      }
      var rInp = e.target.closest("[data-wt-reset-draft]");
      if (rInp) {
        var rsid = rInp.getAttribute("data-wt-reset-draft");
        delete S.draftEdits[rsid];
        renderPreviewListOnly();
        if (S.mode === "pro") renderProListOnly();
        return;
      }
      var onlyOne = e.target.closest("[data-wt-only-one]");
      if (onlyOne) {
        S.selected = new Set([onlyOne.getAttribute("data-wt-only-one")]);
        renderPreviewListOnly();
        openQuickTidy();
        return;
      }

    }

    function onHomeChange(e) {
      if (!e.target.closest("#wbtTitlesRoot")) return;
      var t = e.target;
      if (t.id === "wbtHomeAllChk") {
        visibleSimpleItems().forEach(function (it) { if (t.checked) S.selected.add(it.sid); else S.selected.delete(it.sid); });
        renderPreviewListOnly();
        return;
      }
      if (t.hasAttribute("data-wt-sel-sid")) {
        var sid = t.getAttribute("data-wt-sel-sid");
        if (t.checked) S.selected.add(sid); else S.selected.delete(sid);
        if (S.mode === "pro") { updateProCounts(); renderProSidePanels(); }
        else renderPreviewListOnly();
        return;
      }
      if (t.hasAttribute("data-wt-ctrl") && t.getAttribute("data-wt-ctrl") === "home-filter") {
        S.homeFilter = t.value;
        S.searchQ = "";
        var inp = document.querySelector('[data-wt-inp="home-search"]');
        if (inp) inp.value = "";
        S.selected = new Set();
        refreshPreview("reset");
        return;
      }
      if (t.hasAttribute("data-wt-pro")) {
        var k = t.getAttribute("data-wt-pro");
        var pol = curWorkPolicy();
        if (k === "uid") { S.proUid = t.value; refreshPreview("keep"); return; }
        if (k === "days") { S.proDays = t.value; renderProView(); return; }
        if (k === "scope" || k === "tpl_id" || k === "cost_cap" || k === "sep_override") pol[k] = t.value;
        else if (k === "project") pol.project = t.value.trim();
        else if (k === "max_len") pol.max_len = Number(t.value);
        renderProView();
      }
      if (t.hasAttribute("data-wt-pro-chk")) {
        var ck = t.getAttribute("data-wt-pro-chk");
        curWorkPolicy()[ck] = t.checked;
        if (ck === "rule_only") renderProView(); else proTriggerPreview("keep");
      }
      if (t.hasAttribute("data-wt-pro-view")) {
        var vk = t.getAttribute("data-wt-pro-view");
        if (vk === "onlyChanged") S.proOnlyChanged = t.checked;
        else S.proShowSkipped = t.checked;
        renderProListOnly();
      }
    }

    function onHomeInput(e) {
      if (!e.target.closest("#wbtTitlesRoot")) return;
      var t = e.target;
      if (t.hasAttribute("data-wt-inp") && t.getAttribute("data-wt-inp") === "home-search") {
        S.searchQ = t.value;
        renderPreviewListOnly();
        return;
      }
      if (t.hasAttribute("data-wt-draft-sid")) {
        var sid = t.getAttribute("data-wt-draft-sid");
        var it = S.knownItemMap[sid];
        if (it && t.value === it.draft) delete S.draftEdits[sid];
        else S.draftEdits[sid] = t.value;
        t.classList.toggle("is-edited", S.draftEdits.hasOwnProperty(sid));
        // 就地更新「还原」按钮，避免整表重绘打断打字（input 不在 .wbt-prow-ops 内，要先定位所在行）
        var prowEl = t.closest(".wbt-prow");
        if (S.renameFocusSid) {
          S.renameFocusSid = "";
          var marked = document.querySelectorAll(".wbt-prow.wbt-rename-target");
          for (var mi = 0; mi < marked.length; mi++) marked[mi].classList.remove("wbt-rename-target");
        }
        var rowOps = prowEl ? prowEl.querySelector(".wbt-prow-ops") : null;
        if (rowOps) {
          var existR = rowOps.querySelector("[data-wt-reset-draft]");
          if (S.draftEdits.hasOwnProperty(sid) && !existR) rowOps.insertAdjacentHTML("afterbegin", '<button type="button" class="btn small ghost" data-wt-reset-draft="' + esc(sid) + '" title="还原为自动生成的名字">还原</button>');
          else if (!S.draftEdits.hasOwnProperty(sid) && existR) existR.remove();
        }
        var pRow = t.closest(".wbt-ptree-row");
        if (pRow) {
          var topEl = pRow.querySelector(".wbt-ptree-top");
          var rBtn = topEl && topEl.querySelector("[data-wt-reset-draft]");
          if (S.draftEdits.hasOwnProperty(sid)) {
            pRow.classList.add("has-change");
            if (!rBtn && topEl) topEl.insertAdjacentHTML("beforeend", '<button type="button" class="btn small ghost" style="flex:none" data-wt-reset-draft="' + esc(sid) + '">还原</button>');
          } else {
            if (it && it.draft !== it.title) {} else pRow.classList.remove("has-change");
            if (rBtn) rBtn.remove();
          }
        }
        return;
      }
      if (t.hasAttribute("data-wt-pro-srch")) { S.proSearchQ = t.value; renderProListOnly(); }
      if (t.hasAttribute("data-wt-pro-kw")) { S.proKeyword = t.value; renderProListOnly(); }
      if (t.hasAttribute("data-wt-pro-cdays")) { S.proCustomDays = Number(t.value || 14); renderProListOnly(); }
    }

    rootHost.addEventListener("click", onHomeClick);
    rootHost.addEventListener("change", onHomeChange);
    rootHost.addEventListener("input", onHomeInput);

    // 离开命名二级页签时关闭 ⋯ 菜单
    document.addEventListener("click", function (e) {
      if (e.target.closest(".ins-subnav [data-instab]")) {
        closeDotsMenu();
        var tab = e.target.closest(".ins-subnav [data-instab]").getAttribute("data-instab");
        if (tab !== "titles") {
          Object.keys(S.runTasks).forEach(function (pid) { var t = S.runTasks[pid]; if (t && t.timer) { clearTimeout(t.timer); t.timer = null; } });
        }
      }
    });

    // Esc 分层（window 捕获阶段，避免与 app.js 抢事件；有官方下拉弹层展开时优先让 app.js 关下拉）
    window.addEventListener("keydown", function (e) {
      if (e.key !== "Escape" && e.key !== "Esc") return;
      var openCsel = document.querySelector(".csel-pop:not([hidden])");
      if (openCsel) return; // 交给 app.js 捕获阶段的 cselClose
      var cfMask = document.getElementById("wbtConfirmMask");
      if (cfMask && cfMask.classList.contains("show")) { e.preventDefault(); e.stopImmediatePropagation(); closeConfirm(false); return; }
      var svMask = document.getElementById("sessMask");
      if (svMask && svMask.classList.contains("show")) return;
      var subMask = document.getElementById("wbtSubMask");
      if (subMask && subMask.classList.contains("show")) { e.preventDefault(); e.stopImmediatePropagation(); closeSubModal(); return; }
      var exMask = document.getElementById("wbtExecMask");
      if (exMask && exMask.classList.contains("show")) { e.preventDefault(); e.stopImmediatePropagation(); closeTidyModal(); return; }
      var menu = document.getElementById("wbtMenuPop");
      if (menu && menu.classList.contains("open")) { e.preventDefault(); e.stopImmediatePropagation(); closeDotsMenu(); return; }
      var polMask = document.getElementById("wbtPolMask");
      if (polMask && polMask.classList.contains("show")) { e.preventDefault(); e.stopImmediatePropagation(); closePolicyManager(); return; }
    }, true);

    window.addEventListener("resize", function () { closeDotsMenu(); });

    // 共享配置向导从「自动命名整理」引导打开时：完成则回命名页自动开总开关；中途关闭则清掉待开启标记
    window.addEventListener("wbt:share-guide-done", function () {
      if (!S.pendingAutoTidyOn) return;
      S.pendingAutoTidyOn = false;
      switchToTitlesTab();
      loadAutoMaster().then(function () {
        renderAutoMasterCardOnly();
        highlightAutoMasterCard();
        setAutoMasterEnabled(true);
      });
    });
    window.addEventListener("wbt:share-guide-closed", function () {
      if (S.pendingAutoTidyOn) {
        S.pendingAutoTidyOn = false;
        toast("已退出共享配置向导，自动命名整理暂未开启。", "");
      }
    });
  }

  function jumpToGroupsTab() {
    var deadline = Date.now() + 2000;
    function attempt() {
      var btn = document.querySelector('.mg-subnav [data-mgtab="groups"]');
      if (btn) {
        btn.click();
        setTimeout(function () {
          mountMigSyncCard(true);
          highlightMigCard();
        }, 120);
        return;
      }
      if (Date.now() < deadline) setTimeout(attempt, 120);
    }
 attempt();
  }

  function goMigrationFromHome(toGroupTab) {
    try { sessionStorage.setItem(SS_FROM_TITLES, "1"); } catch (e) {}
    try {
      var u = new URL(location.href);
      u.searchParams.set("view", "migration");
      u.searchParams.set("titleSyncSetup", "1");
      u.searchParams.set("fromTitles", "1");
      history.replaceState(null, "", u.pathname + u.search);
    } catch (e) {}
    var b = bridge();
    if (b && b.setView) b.setView("migration");
    onViewChange("migration");
    loadSyncState().then(function () {
      mountMigSyncCard(true);
      if (toGroupTab) jumpToGroupsTab(); else highlightMigCard();
    });
    if (toGroupTab) jumpToGroupsTab();
  }

  function applyServerPreview(res, opts) {
    if (!res || !res.items) return false;
    applyPreviewData(res, !(opts && opts.reset));
    return true;
  }

  // ---------- 导出与自执行初始化 ----------
  var API = {
    init: init,
    onShow: onShow,
    reloadBatches: function () { return loadBatches(); },
    openManualPickModal: function (sids) { return openManualPickModal(sids); },
    openHistoryModal: function (focus) { return openHistoryModal(focus); },
    reloadAutoMaster: function () { return loadAutoMaster().then(function (ok) { renderHomeAll(); return ok; }); },
    focusSessionForRename: focusSessionForRename,
    openAutoGuideModal: function () { openAutoGuideModal((S.autoMaster && S.autoMaster.prereq) || {}); },
    onViewChange: onViewChange,
    handleUrlParams: handleUrlParams,
    handleUrlSetup: handleUrlParams,
    openPolicyManager: openPolicyManager,
    openWizardFromReturn: openWizardFromReturn,
    applyServerPreview: applyServerPreview
  };
  window.WBTTitles = API;

  function boot() { try { init(); } catch (e) { try { console.error("[WBTTitles] init error", e); } catch (e2) {} } }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
