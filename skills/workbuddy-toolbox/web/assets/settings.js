/* WorkBuddy 工具箱 v1.6.1 设置面板与新手引导 */
(function () {
  "use strict";

  var GUIDE_VERSION = "1.6.0";
  var TABS = [
    { key: "general", label: "通用", sub: "界面主题、开机自启、默认统计时间与版本更新" },
    { key: "overview", label: "签到与派猫", sub: "自动签到、派猫猫旅行开关与默认派出时间" },
    { key: "accounts", label: "账号与接力", sub: "浏览器添加账号、凭据切换与共享/接力偏好" },
    { key: "insights", label: "上下文洞察", sub: "全文搜索、工作区统计与用量入口" },
    { key: "migration", label: "对话迁移", sub: "默认搬运方式、默认带过去的数据与界面显示偏好" }
  ];
  var DEFAULTS = {
    auto_checkin: true,
    travel_auto_enabled: true,
    travel_time: "08:00",
    mg_default_mode: "copy",
    mg_filter_local: false,
    mg_extras: {
      spaces: true, memory: false, connectors: true, automations: false, cloud_mapping: false
    },
    mg_follow_switch: true,
    mg_follow_relay: true,
    mg_show_tech: false,
    ui_hide_client_card: false,
    ui_show_nav_counts: false,
    share_new_account_policy: "ask",
    lane_protect_minutes: 30,
    default_stats_days: 30
  };
  var EXTRAS_META = [
    { key: "spaces", title: "所在空间", desc: "目标没有同名空间时自动新建" },
    { key: "connectors", title: "连接器配置", desc: "把账号的连接器设置一起带过去" },
    { key: "memory", title: "长期记忆", desc: "把账号的长期记忆文件合并过去，默认关" },
    { key: "automations", title: "定时自动化任务", desc: "默认关；开启后新账号也可能执行这些定时任务，请谨慎开启" },
    { key: "cloud_mapping", title: "云端同步映射", desc: "默认关；移动开启了云端同步的对话时会用到，可能弹出确认" }
  ];

  var currentTab = "general";
  var lastTab = "general";
  var draft = null;
  var acctUi = { addOpen: false, addName: "", addVariant: "cn", prefsOpen: false };
  var acctTimer = null;

  function stopAcctLiveTimer() {
    if (acctTimer) { clearTimeout(acctTimer); acctTimer = null; }
  }
  function scheduleAcctLiveRefresh() {
    stopAcctLiveTimer();
    acctTimer = setTimeout(function () {
      acctTimer = null;
      if (!isSettingsOpen() || currentTab !== "accounts") return;
      var b = bridge();
      if (b && typeof b.loadState === "function") {
        Promise.resolve(b.loadState()).then(function () { refreshAcctLiveBox(); scheduleAcctLiveRefresh(); }, function () { scheduleAcctLiveRefresh(); });
      } else {
        scheduleAcctLiveRefresh();
      }
    }, 12000);
  }
  function refreshAcctLiveBox() {
    var box = document.getElementById("stAcctLiveBox");
    if (!box || currentTab !== "accounts" || !isSettingsOpen()) return;
    if (box.querySelector("details.st-acct-more[open]")) return;
    box.innerHTML = acctLiveHtml();
  }

  function acctPoolItems() {
    var d = getData();
    var out = [];
    var idxByUid = {};
    var pool = (d.pool && Array.isArray(d.pool.accounts)) ? d.pool.accounts : [];
    var full = Array.isArray(d.accounts_full) ? d.accounts_full : [];
    function pushItem(a) {
      if (!a || !a.uid) return;
      var u = String(a.uid);
      if (Object.prototype.hasOwnProperty.call(idxByUid, u)) {
        var k = idxByUid[u];
        var prev = out[k];
        var merged = {};
        Object.keys(prev).forEach(function (kk) { merged[kk] = prev[kk]; });
        Object.keys(a).forEach(function (j) { if (a[j] !== undefined && a[j] !== null) merged[j] = a[j]; });
        if (!merged.credits && prev.credits) merged.credits = prev.credits;
        if (!merged.last_credits && prev.last_credits) merged.last_credits = prev.last_credits;
        out[k] = merged;
        return;
      }
      idxByUid[u] = out.length;
      out.push(a);
    }
    full.forEach(pushItem);
    pool.forEach(pushItem);
    var deskUid = (d.desktop_logged_in !== false && d.account && d.account.uid) ? String(d.account.uid) : "";
    return out.filter(function (a) { return a.bound || (deskUid && String(a.uid) === deskUid); });
  }

  function acctStatusText(a) {
    var st = a.state || (a.ok ? "ok" : (a.error ? "failed" : "unchecked"));
    if (a.active) return { text: "桌面当前登录", cls: "ok" };
    if (!a.bound) return { text: "桌面登录中 · 未保存到账号池", cls: "warn" };
    if (st === "ok" && a.ok) return { text: "凭据可用", cls: "ok" };
    if (st === "unauthorized") return { text: "访问令牌失效（可切号预检或重登恢复）", cls: "warn" };
    if (st === "failed") return { text: "本次查询失败 · 凭据已保存在本机", cls: "warn" };
    return { text: "凭据已保存", cls: "muted" };
  }

  function fmtNum(v) {
    var n = Number(v);
    if (!isFinite(n)) return String(v == null ? "" : v);
    return n.toLocaleString("zh-CN", { maximumFractionDigits: 2 });
  }

  function fmtShortTime(iso) {
    if (!iso) return "";
    var t = Date.parse(iso);
    if (!isFinite(t)) return String(iso).slice(5, 16);
    var d = new Date(t);
    function p(n) { return (n < 10 ? "0" : "") + n; }
    return p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes());
  }

  function acctCreditLine(a) {
    var c = a.credits;
    if (c && c.total !== undefined && c.total !== null) {
      return '<span class="st-acct-credit">' + esc(fmtNum(c.total)) + ' 积分</span><span class="st-acct-sub"> · 实时读取</span>';
    }
    var lc = a.last_credits;
    if (lc && lc.total !== undefined && lc.total !== null) {
      var at = a.last_ok_at || lc.checked_at || "";
      return '<span class="st-acct-credit">' + esc(fmtNum(lc.total)) + ' 积分</span><span class="st-acct-sub"> · 上次读到' + (at ? "（" + esc(fmtShortTime(at)) + "）" : "") + "</span>";
    }
    return '<span class="st-acct-sub">暂未读到积分</span>';
  }

  function acctLiveHtml() {
    var d = getData();
    var running = !!d.client_running;
    var logged = d.desktop_logged_in !== false && !!(d.account && d.account.uid);
    var statusTitle = (running ? "WorkBuddy 桌面端运行中" : "WorkBuddy 桌面端未运行") + (logged ? " · 当前登录：" + (d.account.nickname || d.account.name || "已登录") : " · 桌面端当前未登录");
    var statusSub = running
      ? (logged ? "工具箱独立运行；积分查询、签到、共享设置与切号均可正常使用。" : "桌面端已退出登录：已保存的账号仍可凭本地快照查积分、签到与切号；共享与本地设置不受影响。")
      : "工具箱独立运行：已保存账号的积分查询、签到、共享设置与本地规则照常可用。";

    var sh = d.share_status || {};
    var unjoined = {};
    if (Array.isArray(sh.unjoined)) sh.unjoined.forEach(function (u) { if (u && u.uid) unjoined[String(u.uid)] = true; });

    var listHtml = "";
    var items = acctPoolItems();
    items.forEach(function (a) {
      var stInfo = acctStatusText(a);
      var label = a.name || a.nickname || String(a.uid).slice(0, 8);
      var subName = (a.nickname && a.nickname !== a.name) ? ('<span class="st-acct-nick">' + esc(a.nickname) + "</span>") : "";
      var srcTag = a.auth_source === "external_oauth" ? '<span class="st-acct-tag">浏览器授权</span>' : "";
      var actsHtml = "";
      if (a.active) {
        actsHtml += '<span class="st-acct-current-pill">当前登录</span>';
      } else if (a.bound) {
        actsHtml += '<button type="button" class="btn small primary" data-stact="acct-switch" data-name="' + esc(a.name) + '">切换到此账号</button>';
      } else {
        actsHtml += '<button type="button" class="btn small primary" data-stact="acct-bind-current">保存到账号池</button>';
      }
      var menuItems = "";
      if (a.bound) {
        menuItems += '<button type="button" class="st-acct-menu-item" data-stact="acct-probe" data-name="' + esc(a.name) + '">重新查询积分与签到</button>';
        menuItems += '<button type="button" class="st-acct-menu-item" data-stact="acct-relogin" data-name="' + esc(a.name) + '">' + (a.state === "unauthorized" ? "重新登录更新凭据" : "浏览器重新登录") + "</button>";
        if (sh.enabled && (!Array.isArray(sh.unjoined) || unjoined[String(a.uid)])) {
          menuItems += '<button type="button" class="st-acct-menu-item" data-stact="acct-inherit" data-uid="' + esc(a.uid) + '">同步共享策略到此账号</button>';
        }
        menuItems += '<button type="button" class="st-acct-menu-item danger" data-stact="acct-remove" data-name="' + esc(a.name) + '">移除绑定（删除本地快照）</button>';
      }
      var moreHtml = menuItems
        ? '<details class="st-acct-more"><summary class="btn small ghost" title="更多操作" aria-label="更多操作">⋯</summary><div class="st-acct-menu">' + menuItems + "</div></details>"
        : "";
      listHtml += '<div class="st-acct-item">' +
        '<div class="st-acct-ava">' + esc(String(label).slice(0, 1)) + "</div>" +
        '<div class="st-acct-main">' +
          '<div class="st-acct-name-row"><span class="st-acct-name">' + esc(label) + "</span>" + subName + srcTag + '<span class="st-acct-state ' + stInfo.cls + '">' + esc(stInfo.text) + "</span></div>" +
          '<div class="st-acct-meta">' + acctCreditLine(a) + "</div>" +
        "</div>" +
        '<div class="st-acct-actions">' + actsHtml + moreHtml + "</div>" +
      "</div>";
    });
    if (!items.length) {
      listHtml = '<div class="st-acct-empty">还没有已保存的账号。点下方「+ 添加账号」在浏览器登录一次即可保存凭据。</div>';
    }

    return '<div class="st-card st-acct-status-card">' +
      '<div class="st-acct-status-left"><div class="st-row-title">' + esc(statusTitle) + '</div><div class="st-row-desc">' + esc(statusSub) + "</div></div>" +
      '<button type="button" class="btn small" data-stact="acct-refresh">刷新</button>' +
      "</div>" +
      '<div class="st-sec"><div class="st-acct-list-head"><h4 class="st-sec-title">我的账号</h4><span class="st-hint">已保存 ' + items.filter(function (x) { return x.bound; }).length + ' 个 · 凭据加密保存在本机</span></div>' +
      '<div class="st-acct-list">' + listHtml + "</div></div>";
  }

  function acctPrefSwitch(id, title, desc, checked) {
    return '<div class="st-row"><div class="st-row-txt"><div class="st-row-title">' + esc(title) + '</div><div class="st-row-desc">' + esc(desc) + '</div></div>' +
      '<label class="switch st-switch"><input type="checkbox" id="' + esc(id) + '"' + (checked ? " checked" : "") + ' aria-label="' + esc(title) + '"><span></span></label></div>';
  }

  function accountsTabHtml() {
    var cfg = getConfig();
    var prefsOpen = acctUi.prefsOpen ? " open" : "";
    var laneMin = Number(cfg.lane_protect_minutes) || 60;
    var laneOpts = [15, 30, 60, 120, 240];
    if (laneOpts.indexOf(laneMin) < 0) laneOpts.push(laneMin);
    laneOpts.sort(function (a, b) { return a - b; });
    var laneHtml = laneOpts.map(function (m) {
      return '<option value="' + m + '"' + (m === laneMin ? " selected" : "") + ">" + (m >= 60 && m % 60 === 0 ? (m / 60) + " 小时" : m + " 分钟") + "</option>";
    }).join("");
    var pol = cfg.share_new_account_policy || "ask";
    var addBox = acctUi.addOpen
      ? '<div class="st-add-acct-form">' +
          '<label class="st-field-label" for="stAddAcctName">备注名（可选）</label>' +
          '<input type="text" class="st-input" id="stAddAcctName" maxlength="32" placeholder="不填则自动使用账号昵称" value="' + esc(acctUi.addName || "") + '">' +
          '<div class="st-add-row">' +
            '<div class="st-add-variant"><label class="st-field-label" for="stAddAcctVariant">版本</label><select id="stAddAcctVariant">' +
              '<option value="cn"' + (acctUi.addVariant !== "ai" ? " selected" : "") + '>国内版</option>' +
              '<option value="ai"' + (acctUi.addVariant === "ai" ? " selected" : "") + '>国际版</option>' +
            "</select></div>" +
            '<button type="button" class="btn primary" data-stact="acct-start-add">打开浏览器登录</button>' +
          "</div>" +
          '<p class="st-hint">默认在无痕窗口打开授权页并提示换号；授权时请勿在网页上点「退出登录」。成功后凭据加密存进本机账号池，可直接用于查积分、签到与切号。</p>' +
        "</div>"
      : "";

    return '<div id="stAcctLiveBox">' + acctLiveHtml() + "</div>" +
      '<div class="st-card st-add-acct-card">' +
        '<div class="st-add-head">' +
          '<div><div class="st-row-title">添加账号</div><div class="st-row-desc">浏览器登录授权后自动保存凭据，不顶掉当前桌面登录</div></div>' +
          '<button type="button" class="btn ' + (acctUi.addOpen ? "" : "primary") + '" data-stact="acct-toggle-add">' + (acctUi.addOpen ? "收起" : "+ 添加账号") + "</button>" +
        "</div>" +
        addBox +
      "</div>" +
      '<details class="st-card st-acct-prefs"' + prefsOpen + ' id="stAcctPrefsDetails">' +
        '<summary class="st-acct-prefs-sum"><span>切换与共享偏好</span><span class="st-hint">本地设置 · WorkBuddy 未运行或未登录也能改</span></summary>' +
        '<div class="st-acct-prefs-body">' +
          acctPrefSwitch("stPrefFollowSwitch", "切换账号时按分组规则随迁", "开启后切号会把已标记「切号跟随」的分组一起迁到新账号（有暂停冲突时安全拦截）", cfg.mg_follow_switch !== false) +
          acctPrefSwitch("stPrefFollowRelay", "积分接力时带上跟随分组", "手动或自动积分接力切号时，带上开启「接力跟随」的分组", !!cfg.mg_follow_relay) +
          '<div class="st-row"><div class="st-row-txt"><div class="st-row-title">新绑定账号的共享处理</div><div class="st-row-desc">以后新添加账号时，是否按当前共享规则让它参与共享</div></div>' +
            '<select id="stPrefSharePolicy">' +
              '<option value="ask"' + (pol === "ask" ? " selected" : "") + '>先问我，手动确认</option>' +
              '<option value="auto"' + (pol === "auto" ? " selected" : "") + '>自动加入共享规则</option>' +
              '<option value="none"' + (pol === "none" ? " selected" : "") + '>保持独立，不共享</option>' +
            "</select></div>" +
          '<div class="st-row"><div class="st-row-txt"><div class="st-row-title">临时账号保护时长</div><div class="st-row-desc">手动切到非默认顺位账号后，这段时间内自动值守不切走、接力不回弹</div></div>' +
            '<select id="stPrefLaneMin">' + laneHtml + "</select></div>" +
          '<div class="st-btn-row st-acct-pref-btns">' +
            '<button type="button" class="btn small primary" data-stact="acct-save-prefs">保存偏好</button>' +
            '<button type="button" class="btn small" data-stact="acct-share-guide">调整共享范围</button>' +
            '<button type="button" class="btn small" data-stact="acct-go-groups">分组规则明细</button>' +
            '<button type="button" class="btn small ghost" data-stact="open-accounts">积分接力详细设置</button>' +
          "</div>" +
        "</div>" +
      "</details>";
  }

  function syncAcctUiFromDom() {
    var n = document.getElementById("stAddAcctName");
    if (n) acctUi.addName = n.value;
    var v = document.getElementById("stAddAcctVariant");
    if (v) acctUi.addVariant = v.value === "ai" ? "ai" : "cn";
    var pd = document.getElementById("stAcctPrefsDetails");
    if (pd) acctUi.prefsOpen = !!pd.open;
  }

  function rerenderAccountsTab() {
    syncAcctUiFromDom();
    var box = document.getElementById("stContent");
    if (!box || currentTab !== "accounts" || !isSettingsOpen()) return;
    var keepScroll = box.scrollTop;
    box.innerHTML = accountsTabHtml();
    enhanceSelectsIn(box);
    box.scrollTop = keepScroll;
    scheduleAcctLiveRefresh();
  }

  function handleAcctAction(act, el) {
    var b = bridge();
    var name = el.getAttribute("data-name") || "";
    if (act === "acct-toggle-add") {
      syncAcctUiFromDom();
      acctUi.addOpen = !acctUi.addOpen;
      rerenderAccountsTab();
      if (acctUi.addOpen) {
        var inp = document.getElementById("stAddAcctName");
        if (inp) inp.focus();
      }
      return;
    }
    if (act === "acct-refresh") {
      el.disabled = true;
      var p = (b && typeof b.loadState === "function") ? b.loadState({ force: true, refresh: true }) : Promise.resolve({ ok: true });
      Promise.resolve(p).then(function (res) {
        if (el && document.contains(el)) el.disabled = false;
        var ok = !!(res && res.ok);
        toast(ok ? "已刷新账号状态" : "刷新未完成，请查看面板提示", ok ? "ok" : "warn");
        refreshAcctLiveBox();
      }, function () {
        if (el && document.contains(el)) el.disabled = false;
        toast("刷新未完成，请查看面板提示", "warn");
        refreshAcctLiveBox();
      });
      return;
    }
    if (act === "acct-start-add") {
      syncAcctUiFromDom();
      var bindName = String(acctUi.addName || "").trim();
      if (bindName && !/^[0-9A-Za-z\u4e00-\u9fff][0-9A-Za-z\u4e00-\u9fff._-]{0,31}$/.test(bindName)) {
        toast("备注名需 1~32 位中英文或数字开头，可含点、横线、下划线", "err");
        return;
      }
      if (!b || typeof b.startAddAccount !== "function") { toast("当前页面版本不支持浏览器添加账号，请刷新页面", "err"); return; }
      acctUi.addOpen = false;
      rerenderAccountsTab();
      b.startAddAccount({
        bind: bindName,
        variant: acctUi.addVariant,
        onDone: function () {
          refreshAcctLiveBox();
          scheduleAcctLiveRefresh();
        }
      });
      return;
    }
    if (act === "acct-switch") {
      if (b && typeof b.requestSwitch === "function") b.requestSwitch(name);
      return;
    }
    if (act === "acct-relogin") {
      if (b && typeof b.reloginAccount === "function") b.reloginAccount(name);
      return;
    }
    if (act === "acct-probe") {
      if (b && typeof b.probeAccount === "function") b.probeAccount(name, function () { refreshAcctLiveBox(); });
      return;
    }
    if (act === "acct-inherit") {
      var uid = el.getAttribute("data-uid") || "";
      if (window.WBTSharePanel && typeof window.WBTSharePanel.openInherit === "function" && uid) {
        window.WBTSharePanel.openInherit([uid]);
      }
      return;
    }
    if (act === "acct-remove") {
      var confirmP = (b && typeof b.confirmAction === "function")
        ? b.confirmAction("确定移除「" + name + "」的绑定并删除本机保存的登录快照吗？只删除本机快照，不影响账号本身，也不会退出当前桌面登录。", "移除", { danger: true })
        : Promise.resolve(false);
      confirmP.then(function (ok) {
        if (!ok || !b || typeof b.postAction !== "function") return;
        return b.postAction({ action: "remove_account", name: name }).then(function (r) {
          toast(r && r.ok ? "已移除绑定「" + name + "」" : ((r && r.error && r.error.message) || "移除失败"), r && r.ok ? "ok" : "err");
          return b.loadState({ force: true });
        }).then(function () { refreshAcctLiveBox(); });
      });
      return;
    }
    if (act === "acct-bind-current") {
      var d = getData();
      var nick = (d.account && (d.account.nickname || d.account.name)) || "";
      var clean = String(nick).replace(/[^0-9A-Za-z\u4e00-\u9fff._-]/g, "").replace(/^[._-]+/, "").slice(0, 20);
      var uidS = String((d.account && d.account.uid) || "").slice(0, 6);
      var autoName = clean || ("账号-" + uidS);
      if (!b || typeof b.postAction !== "function") return;
      b.postAction({ action: "bind", name: autoName }).then(function (r) {
        toast(r && r.ok ? ("已保存到账号池：" + ((r.account && r.account.name) || autoName)) : ((r && r.error && r.error.message) || "保存失败"), r && r.ok ? "ok" : "err");
        return b.loadState({ force: true });
      }).then(function () { refreshAcctLiveBox(); });
      return;
    }
    if (act === "acct-save-prefs") {
      var fsEl = document.getElementById("stPrefFollowSwitch");
      var frEl = document.getElementById("stPrefFollowRelay");
      var spEl = document.getElementById("stPrefSharePolicy");
      var lmEl = document.getElementById("stPrefLaneMin");
      var patch = {
        mg_follow_switch: !!(fsEl && fsEl.checked),
        mg_follow_relay: !!(frEl && frEl.checked),
        share_new_account_policy: spEl ? spEl.value : "ask",
        lane_protect_minutes: lmEl ? Number(lmEl.value) : 60
      };
      saveSettings(patch).then(function (res) {
        if (res && res.ok && draft) {
          Object.keys(patch).forEach(function (k) { draft[k] = patch[k]; });
        }
      });
      return;
    }
    if (act === "acct-share-guide") {
      closeSettings();
      openGuide(true);
      return;
    }
    if (act === "acct-go-groups") {
      closeSettings();
      if (b && typeof b.setView === "function") b.setView("migration");
      if (b && typeof b.setMgTab === "function") b.setMgTab("groups");
    }
  }
  var settingsBuilt = false;
  var guideBuilt = false;
  var guideStep = 1;
  var guideReturnTo = "";
  var gDraft = null;
  var guideBusy = false;
  var guidePreviewSeq = 0;
  var lastPreviewKey = "";
  var lastPreviewData = null;
  var settingsSaving = false;
  var localCfgCache = null;
  var autoCheckStarted = false;
  var guideClosedLocally = false;
  var themeSubscribed = false;
  var updateState = {
    loading: false, result: null, error: "",
    applying: false, phase: "", progressText: "", applyError: "",
    confirmOpen: false, targetVersion: ""
  };
  var updatePollTimer = null;
  var autostartState = { data: null, seq: 0, busy: false };

  /* 引导会话缓存（仅本次打开期间有效，避免重复勾选反复拉接口） */
  var sessionCache = {};
  var sessionInflight = {};
  var sessionErrors = {};

  function bridge() { return window.WBTBridge || null; }

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function safeHttpUrl(u) {
    var s = String(u == null ? "" : u);
    return /^https?:\/\//i.test(s) ? s : "https://github.com/TAROLRO/workbuddy-toolbox";
  }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }

  function validTime(t) {
    return typeof t === "string" && /^\d{2}:\d{2}$/.test(t) ? t : DEFAULTS.travel_time;
  }

  function validPolicy(p) {
    return (p === "ask" || p === "auto" || p === "none") ? p : "ask";
  }

  function validLaneMin(v) {
    var n = Number(v);
    return (isFinite(n) && n >= 5 && n <= 240) ? Math.round(n) : 30;
  }

  function validDays(v) {
    var n = Number(v);
    return (n === 7 || n === 14 || n === 30) ? n : 30;
  }

  function normalizeCfg(raw) {
    var src = raw || {};
    var out = clone(DEFAULTS);
    Object.keys(out).forEach(function (k) {
      if (k === "mg_extras") return;
      if (src[k] !== undefined && src[k] !== null) out[k] = src[k];
    });
    out.auto_checkin = src.auto_checkin !== undefined ? !!src.auto_checkin : DEFAULTS.auto_checkin;
    out.travel_auto_enabled = src.travel_auto_enabled !== undefined ? !!src.travel_auto_enabled : DEFAULTS.travel_auto_enabled;
    out.travel_time = validTime(src.travel_time);
    out.mg_default_mode = src.mg_default_mode === "move" ? "move" : "copy";
    ["mg_filter_local", "mg_follow_switch", "mg_follow_relay", "mg_show_tech", "ui_hide_client_card", "ui_show_nav_counts"].forEach(function (k) {
      out[k] = src[k] !== undefined ? !!src[k] : DEFAULTS[k];
    });
    var ex = (src.mg_extras && typeof src.mg_extras === "object") ? src.mg_extras : {};
    Object.keys(DEFAULTS.mg_extras).forEach(function (ek) {
      out.mg_extras[ek] = ex[ek] !== undefined ? !!ex[ek] : DEFAULTS.mg_extras[ek];
    });
    out.share_new_account_policy = validPolicy(src.share_new_account_policy);
    out.lane_protect_minutes = validLaneMin(src.lane_protect_minutes);
    out.default_stats_days = validDays(src.default_stats_days);
    return out;
  }

  function pickSettings(src) {
    var out = {};
    if (!src || typeof src !== "object") return out;
    Object.keys(DEFAULTS).forEach(function (k) {
      if (k === "mg_extras") {
        if (src.mg_extras && typeof src.mg_extras === "object") {
          var ex = {};
          Object.keys(DEFAULTS.mg_extras).forEach(function (ek) {
            if (typeof src.mg_extras[ek] === "boolean") ex[ek] = src.mg_extras[ek];
          });
          out.mg_extras = ex;
        }
      } else if (src[k] !== undefined) {
        out[k] = src[k];
      }
    });
    if (out.travel_time !== undefined) out.travel_time = validTime(out.travel_time);
    if (out.share_new_account_policy !== undefined) out.share_new_account_policy = validPolicy(out.share_new_account_policy);
    if (out.lane_protect_minutes !== undefined) out.lane_protect_minutes = validLaneMin(out.lane_protect_minutes);
    if (out.default_stats_days !== undefined) out.default_stats_days = validDays(out.default_stats_days);
    return out;
  }

  function getRawConfig() {
    var b = bridge();
    if (b && typeof b.getState === "function") {
      try {
        var st = b.getState() || {};
        var d = st.data || st;
        if (d && d.config) return d.config;
      } catch (e) {}
    }
    return localCfgCache || {};
  }

  function getConfig() {
    return normalizeCfg(getRawConfig());
  }

  function getData() {
    var b = bridge();
    if (b && typeof b.getState === "function") {
      try {
        var st = b.getState() || {};
        return st.data || st || {};
      } catch (e) {}
    }
    return {};
  }

  function getAccounts() {
    var d = getData();
    return Array.isArray(d.accounts) ? d.accounts : [];
  }

  function allAccountUids() {
    var seen = {}, out = [];
    getAccounts().forEach(function (a) {
      if (!a) return;
      var uid = String(a.uid || a.name || "");
      if (uid && !seen[uid]) { seen[uid] = true; out.push(uid); }
    });
    return out;
  }

  function accountLabel(uid) {
    var u = String(uid);
    var list = getAccounts();
    for (var i = 0; i < list.length; i++) {
      var a = list[i] || {};
      if (String(a.uid || "") === u || String(a.name || "") === u) return String(a.name || a.uid || u);
    }
    return u;
  }

  function enhanceSelectsIn(el) {
    var b = bridge();
    if (b && typeof b.enhanceSelectsIn === "function" && el) {
      try { b.enhanceSelectsIn(el); } catch (e) {}
    }
  }

  function toast(text, kind) {
    var box = document.getElementById("toasts") || document.querySelector(".toasts");
    if (box) box.style.zIndex = "1200";
    var b = bridge();
    if (b && typeof b.showToast === "function") b.showToast(text, kind || "ok");
  }

  function switchHtml(key, title, desc, checked) {
    return '<div class="st-row">' +
      '<div class="st-row-txt"><div class="st-row-title">' + esc(title) + '</div>' +
      (desc ? '<div class="st-row-desc">' + esc(desc) + "</div>" : "") + "</div>" +
      '<label class="switch st-switch"><input type="checkbox" data-stkey="' + esc(key) + '"' +
      (checked ? " checked" : "") + ' aria-label="' + esc(title) + '"><span></span></label>' +
      "</div>";
  }

  function modeGroupHtml(key, mode, optCopy, optMove) {
    function card(val, t, d) {
      var on = mode === val;
      return '<button type="button" class="st-mode-card' + (on ? " is-active" : "") + '" data-mode="' + val + '" role="radio" aria-checked="' + (on ? "true" : "false") + '">' +
        '<span class="st-mode-title">' + esc(t) + '</span><span class="st-mode-desc">' + esc(d) + "</span></button>";
    }
    return '<div class="st-mode-group" data-stkey="' + esc(key) + '" role="radiogroup">' +
      card("copy", optCopy[0], optCopy[1]) + card("move", optMove[0], optMove[1]) + "</div>";
  }

  function extrasHtml(values) {
    return EXTRAS_META.map(function (m) {
      return switchHtml("mg_extras." + m.key, m.title, m.desc, !!values[m.key]);
    }).join("");
  }

  /* ---------------- 通用页：主题与检查更新 ---------------- */

  function themeCtrl() { return window.WBTTheme || null; }

  function themeMode() {
    var tc = themeCtrl();
    if (tc && typeof tc.getMode === "function") return tc.getMode();
    try {
      var s = localStorage.getItem("wbt-theme");
      return (s === "light" || s === "dark" || s === "system") ? s : "system";
    } catch (e) { return "system"; }
  }

  function themeResolved() {
    var tc = themeCtrl();
    if (tc && typeof tc.getResolved === "function") return tc.getResolved();
    return document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
  }

  function setThemeMode(mode) {
    var tc = themeCtrl();
    if (tc && typeof tc.setMode === "function") { tc.setMode(mode); return; }
    try { localStorage.setItem("wbt-theme", mode); } catch (e) {}
    var t = mode === "system" ? (window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light") : mode;
    document.documentElement.setAttribute("data-theme", t);
  }

  function themeHintText() {
    var m = themeMode();
    if (m === "light") return "已自动保存：白天模式（固定使用浅色外观）";
    if (m === "dark") return "已自动保存：黑夜模式（固定使用深色外观）";
    return "已自动保存：跟随系统（电脑当前是" + (themeResolved() === "dark" ? "黑夜" : "白天") + "，电脑切换深浅色后会自动跟着变）";
  }

  function themeCardHtml(modeVal, title, desc, iconSvg) {
    var on = themeMode() === modeVal;
    return '<button type="button" class="st-theme-card' + (on ? " is-active" : "") + '" data-theme-pick="' + modeVal + '" aria-pressed="' + (on ? "true" : "false") + '">' +
      '<span class="st-theme-ic">' + iconSvg + "</span>" +
      '<span class="st-theme-name">' + esc(title) + "</span>" +
      '<span class="st-theme-desc">' + esc(desc) + "</span></button>";
  }

  function themeGroupHtml() {
    var svgOpen = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">';
    return '<div class="st-theme-group" role="group" aria-label="主题">' +
      themeCardHtml("light", "白天", "明亮清爽的浅色界面", svgOpen + '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/></svg>') +
      themeCardHtml("dark", "黑夜", "深色背景，夜间更舒服", svgOpen + '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>') +
      themeCardHtml("system", "跟随系统", "跟着电脑深浅色自动变", svgOpen + '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>') +
      "</div>";
  }

  function refreshThemeCards() {
    var root = document.getElementById("stContent");
    if (!root) return;
    var mode = themeMode();
    var cards = root.querySelectorAll("[data-theme-pick]");
    for (var i = 0; i < cards.length; i++) {
      var on = cards[i].getAttribute("data-theme-pick") === mode;
      cards[i].classList.toggle("is-active", on);
      cards[i].setAttribute("aria-pressed", on ? "true" : "false");
    }
    var hint = document.getElementById("stThemeHint");
    if (hint) hint.textContent = themeHintText();
  }

  function ensureThemeSubscribed() {
    if (themeSubscribed) return;
    var tc = themeCtrl();
    if (tc && typeof tc.subscribe === "function") {
      themeSubscribed = true;
      tc.subscribe(function () {
        if (isSettingsOpen() && currentTab === "general") refreshThemeCards();
      });
    }
  }

  function serverRenderedVer() {
    try {
      var el = document.getElementById("verLbl");
      var t = el && String(el.textContent || "").replace(/^v/, "").trim();
      if (t && /^\d+\.\d+\.\d+/.test(t)) return t;
    } catch (e) {}
    return "";
  }

  function currentVerText() {
    var st = null, b = bridge();
    try { if (b && typeof b.getState === "function") st = b.getState(); } catch (e) {}
    var v = (st && st.version) || (st && st.data && st.data.version) || serverRenderedVer() || "1.7.2";
    v = String(v);
    return v.charAt(0) === "v" ? v : ("v" + v);
  }

  /* 左下角版本号徽标：有新版本时变色 + 更新图标，点击直达「通用 → 检查更新」 */
  var manualUpdateResult = null;
  var badgeTimerStarted = false;

  function effectiveUpdateInfo() {
    if (manualUpdateResult && manualUpdateResult.ok) return manualUpdateResult;
    var ub = null;
    try { ub = (getData() || {}).update_badge || null; } catch (e) {}
    if (ub && typeof ub === "object") return ub;
    return {};
  }

  function renderVerBadge() {
    var el = document.getElementById("verLbl");
    if (!el) return;
    var info = effectiveUpdateInfo() || {};
    var curRaw = info.current_version || currentVerText().replace(/^v/, "");
    var cur = String(curRaw).charAt(0) === "v" ? String(curRaw) : ("v" + curRaw);
    var hasUp = !!info.update_available && !!info.latest_version;
    el.classList.toggle("has-update", hasUp);
    if (hasUp) el.setAttribute("data-update-available", "1");
    else el.removeAttribute("data-update-available");
    var iconSvg = '<svg class="ver-up-ic" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11"/><path d="M7.5 10.5L12 15l4.5-4.5"/><path d="M5 19h14"/></svg>';
    if (hasUp) {
      var lv = String(info.latest_version);
      el.innerHTML = iconSvg + '<span class="ver-num">' + esc(cur) + '</span><span class="ver-up-tag">更新</span>';
      el.title = "发现新版本 v" + lv + "（当前 " + cur + "），点击查看更新";
      el.setAttribute("aria-label", "发现新版本 v" + lv + "，点击查看更新");
    } else {
      el.innerHTML = '<span class="ver-num">' + esc(cur) + "</span>";
      el.title = "当前版本 " + cur + "（点击查看检查更新）";
      el.setAttribute("aria-label", "当前版本 " + cur + "，点击查看检查更新");
    }
  }

  function jumpToUpdateSettings() {
    openSettings("general");
    setTimeout(function () {
      var card = document.querySelector("#stMask .st-update-card");
      var btn = document.getElementById("stCheckUpdateBtn");
      var target = card || btn;
      if (target) {
        try { target.scrollIntoView({ behavior: "smooth", block: "center" }); } catch (e) { try { target.scrollIntoView(); } catch (e2) {} }
      }
      if (card) {
        card.classList.add("st-update-flash");
        setTimeout(function () { if (document.contains(card)) card.classList.remove("st-update-flash"); }, 2000);
      }
      if (!updateState.loading && !updateState.applying) runCheckUpdate();
    }, 120);
  }

  function bindVerBadgeEntry() {
    renderVerBadge();
    var el = document.getElementById("verLbl");
    if (el && !el.__verBound) {
      el.__verBound = true;
      el.setAttribute("role", "button");
      el.setAttribute("tabindex", "0");
      el.addEventListener("click", function () { jumpToUpdateSettings(); });
      el.addEventListener("keydown", function (ev) {
        if (ev && (ev.key === "Enter" || ev.key === " " || ev.keyCode === 13 || ev.keyCode === 32)) {
          if (ev.preventDefault) ev.preventDefault();
          jumpToUpdateSettings();
        }
      });
    }
    if (!badgeTimerStarted) {
      badgeTimerStarted = true;
      setInterval(function () { renderVerBadge(); }, 5000);
      // 后台首次检查约在启动后 2.5 秒完成；页面加载 4.5 秒后补拉一次状态让徽标 ~5 秒内亮起，无需等满 30 秒轮询
      setTimeout(function () {
        try {
          var b = bridge();
          if (b && typeof b.loadState === "function" && (!document || document.visibilityState !== "hidden")) {
            Promise.resolve(b.loadState({ force: true })).then(function () { renderVerBadge(); }, function () {});
          }
        } catch (e) {}
      }, 4500);
    }
  }

  function fmtCheckTime(iso) {
    var d = iso ? new Date(iso) : null;
    if (!d || isNaN(d.getTime())) d = new Date();
    function p(n) { return (n < 10 ? "0" : "") + n; }
    return p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
  }

  function renderUpdateResultHtml() {
    if (updateState.loading) {
      return '<div class="st-update-box st-update-loading"><span class="st-spin" aria-hidden="true"></span><span>正在连接 GitHub 检查最新版本，请稍候…</span></div>';
    }
    var applyBannerHtml = "";
    if (updateState.applying) {
      var timeoutBtn = updateState.phase === "timeout"
        ? '<div class="st-update-reload-row"><span id="stReloadAfterUpdate"><button type="button" class="btn small primary" id="stReloadNowBtn" data-stact="reload-now">立即刷新页面</button></span></div>'
        : "";
      applyBannerHtml = '<div class="st-update-box st-update-new st-update-applying" id="stUpdateProgressBox" data-state="' + esc(updateState.phase || "applying") + '" style="margin-bottom:10px">' +
        '<div class="st-update-loading-txt"><span class="st-spin" aria-hidden="true"></span><span>' + esc(updateState.progressText || "正在更新…") + "</span></div>" +
        timeoutBtn +
      "</div>";
    }
    var applyErrHtml = updateState.applyError
      ? '<div class="st-update-box st-update-err st-apply-err" id="stUpdateApplyError"><b>一键更新未完成</b><p>' + esc(updateState.applyError) + "</p></div>"
      : "";
    if (updateState.error) {
      return '<div class="st-update-box st-update-err"><b>本次检查没有完成</b><p>' + esc(updateState.error) + "</p></div>" + applyErrHtml;
    }
    var r = updateState.result;
    if (!r) {
      return '<div class="st-update-box st-update-idle">点右上角「检查更新」，查询 GitHub 仓库里是否有比你现在（' + esc(currentVerText()) + '）更新的版本。</div>';
    }
    var checkedLbl = "检查时间 " + fmtCheckTime(r.checked_at);
    var commitLine = "";
    if (r.commit_sha || r.commit_message) {
      commitLine = '<div class="st-update-meta">最新提交：' + (r.commit_sha ? "<span class=\"st-mono\">" + esc(r.commit_sha) + "</span>" : "") +
        (r.commit_message ? (r.commit_sha ? " · " : "") + esc(r.commit_message) : "") + "</div>";
    }
    if (r.update_available && r.latest_version) {
      var canAuto = r.can_auto_update !== false;
      var noAutoReason = r.auto_update_reason || r.update_reason ||
        "当前环境暂时无法直接拉取 GitHub 更新包；可点下方「复制给 AI 帮我更新」。";
      var confirmHtml = (updateState.confirmOpen && canAuto && !updateState.applying)
        ? '<div class="st-update-confirm" id="stUpdateConfirmBar">' +
            '<p class="st-update-confirm-txt">将从 GitHub 仓库下载新版本并先备份现有文件；更新完成后只重启本地工具箱服务，不会关闭或重启你的 WorkBuddy 客户端。</p>' +
            '<div class="st-update-confirm-ops">' +
              '<button type="button" class="btn primary small" id="stDoUpdateConfirm" data-stact="do-update-confirm">确认更新</button>' +
              '<button type="button" class="btn small" id="stDoUpdateCancel" data-stact="do-update-cancel">取消</button>' +
            "</div>" +
          "</div>"
        : "";
      var reasonHtml = !canAuto
        ? '<div class="st-update-noauto" id="stAutoUpdateReason">' + esc(noAutoReason) + "</div>"
        : "";
      return applyBannerHtml + '<div class="st-update-box st-update-new" id="stUpdateResultBox" data-state="update">' +
        '<div class="st-update-title">发现新版本 <span class="st-ver-pill">v' + esc(r.latest_version) + '</span><span class="st-ver-old">当前 v' + esc(r.current_version || r.latest_version) + "</span></div>" +
        commitLine +
        '<div class="st-update-ops st-update-primary-ops">' +
          '<button type="button" class="btn primary" id="stDoUpdateBtn" data-stact="do-update"' + ((canAuto && !updateState.applying) ? "" : " disabled") + '>立即更新到 v' + esc(r.latest_version) + "</button>" +
        "</div>" +
        reasonHtml +
        confirmHtml +
        '<div class="st-update-ops st-update-secondary-ops">' +
          '<button type="button" class="btn small" id="stCopyUpdBtn" data-stact="copy-update-prompt"' + (updateState.applying ? " disabled" : "") + '>复制给 AI 帮我更新</button>' +
          '<a class="link-btn" href="' + esc(safeHttpUrl(r.repo_url)) + '" target="_blank" rel="noopener noreferrer">去 GitHub 看看 →</a>' +
        "</div>" +
        '<div class="st-update-tip">一键更新会自动备份并只重启本地工具箱服务；也可以复制更新说明发给 AI 帮你更新（不会动你的账号与配置）。</div>' +
      "</div>" +
      '<div class="st-update-time">' + esc(checkedLbl) + "</div>" + applyErrHtml;
    }
    var okTitle = r.local_ahead
      ? ("本机已是最新（当前 v" + esc(r.current_version) + "，比 GitHub 上的 v" + esc(r.latest_version) + " 更新）")
      : ("已是最新版本（v" + esc(r.current_version) + "）");
    return '<div class="st-update-box st-update-ok" id="stUpdateResultBox" data-state="ok">' +
      '<div class="st-update-title">' + okTitle + "</div>" +
      commitLine +
    "</div>" +
    '<div class="st-update-time">' + esc(checkedLbl) + "</div>" + applyErrHtml;
  }

  function refreshUpdateBoxOnly() {
    var box = document.getElementById("stUpdateResult");
    if (box) box.innerHTML = renderUpdateResultHtml();
    var btn = document.getElementById("stCheckUpdateBtn");
    if (btn) {
      btn.disabled = !!(updateState.loading || updateState.applying);
      btn.textContent = updateState.loading ? "正在检查…" : (updateState.applying ? "更新中…" : (updateState.result || updateState.error ? "重新检查" : "检查更新"));
    }
    var cv = document.getElementById("stCurVer");
    if (cv && updateState.result && updateState.result.current_version) cv.textContent = "v" + updateState.result.current_version;
  }

  function runCheckUpdate() {
    if (updateState.loading || updateState.applying) return;
    var b = bridge();
    if (!b || typeof b.postAction !== "function") {
      toast("本地服务连接未就绪，请稍后重试", "err");
      return;
    }
    updateState.loading = true;
    updateState.error = "";
    updateState.applyError = "";
    updateState.confirmOpen = false;
    refreshUpdateBoxOnly();
    Promise.resolve(b.postAction({ action: "settings_check_update" })).then(function (d) {
      updateState.loading = false;
      if (d && d.ok) {
        updateState.result = d;
        manualUpdateResult = d;
        updateState.error = "";
        toast(d.report || "更新检查完成", d.update_available ? "warn" : "ok");
      } else {
        updateState.result = null;
        updateState.error = (d && d.error && d.error.message) || "检查更新失败，请稍后重试";
        toast(updateState.error, "err");
      }
      refreshUpdateBoxOnly();
      renderVerBadge();
    }, function (err) {
      updateState.loading = false;
      updateState.result = null;
      updateState.error = "连接本地服务失败：" + String(err && err.message || err || "");
      toast(updateState.error, "err");
      refreshUpdateBoxOnly();
    });
  }

  function clearUpdatePollTimer() {
    if (updatePollTimer) {
      clearInterval(updatePollTimer);
      clearTimeout(updatePollTimer);
      updatePollTimer = null;
    }
  }

  function startHealthPoll(targetVer) {
    clearUpdatePollTimer();
    var startedAt = Date.now();
    var polling = false;
    function tick() {
      if (!updateState.applying || updateState.phase !== "restarting") { clearUpdatePollTimer(); return; }
      if (Date.now() - startedAt >= 45000) { onUpdatePollTimeout(); return; }
      if (polling) return;
      polling = true;
      var ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
      var timer = ctrl ? setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, 3000) : null;
      var opts = { cache: "no-store" };
      if (ctrl) opts.signal = ctrl.signal;
      fetch("/api/health", opts).then(function (resp) {
        if (!resp || (typeof resp.ok === "boolean" && !resp.ok)) return null;
        return resp.json().catch(function () { return null; });
      }).then(function (j) {
        if (timer) clearTimeout(timer);
        polling = false;
        if (!updateState.applying || updateState.phase !== "restarting") return;
        if (j && j.ok && String(j.version) === String(targetVer)) {
          clearUpdatePollTimer();
          updateState.phase = "done";
          updateState.progressText = "更新完成，正在刷新页面…";
          refreshUpdateBoxOnly();
          setTimeout(function () { window.location.reload(); }, 500);
          return;
        }
        if (Date.now() - startedAt >= 45000) onUpdatePollTimeout();
      }, function () {
        if (timer) clearTimeout(timer);
        polling = false;
        if (Date.now() - startedAt >= 45000) onUpdatePollTimeout();
      });
    }
    tick();
    updatePollTimer = setInterval(tick, 1000);
  }

  function onUpdatePollTimeout() {
    clearUpdatePollTimer();
    if (updateState.phase !== "restarting") return;
    updateState.phase = "timeout";
    updateState.progressText = "服务还在重启中，若已完成更新可直接刷新页面";
    refreshUpdateBoxOnly();
  }

  var downloadStageTimer = null;
  function clearDownloadStageTimer() {
    if (downloadStageTimer) { clearInterval(downloadStageTimer); downloadStageTimer = null; }
  }
  function stageTextOf(stage) {
    var s = String(stage || "");
    if (!s) return "";
    if (s === "precheck") return "正在在线核对 GitHub 最新版本…";
    if (s === "download_zip") return "正在从 GitHub 下载更新压缩包（无需 GitHub 账号；视网络约需 20~120 秒）…";
    if (s === "fallback_gh" || s === "fetch_tree") return "正在切换 GitHub CLI 通道读取更新文件清单…";
    if (s === "download_blobs" || s.indexOf("download:") === 0) return "正在通过 GitHub CLI 下载更新文件…";
    if (s === "verify") return "正在校验更新包完整性、编译与版本号…";
    if (s.indexOf("backup") === 0) return "正在备份现有文件以便失败回滚…";
    if (s.indexOf("install") === 0) return "正在写入新版本文件…";
    if (s === "sync_cache") return "正在同步插件缓存与安装记录…";
    if (s === "done") return "文件更新完成，准备重启本地服务…";
    return "";
  }
  function startDownloadStagePoll() {
    clearDownloadStageTimer();
    var polling = false;
    downloadStageTimer = setInterval(function () {
      if (!updateState.applying || updateState.phase !== "downloading") { clearDownloadStageTimer(); return; }
      if (polling) return;
      polling = true;
      var ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
      var timer = ctrl ? setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, 3000) : null;
      var opts = { cache: "no-store" };
      if (ctrl) opts.signal = ctrl.signal;
      fetch("/api/health", opts).then(function (r) { return r.json(); }).then(function (j) {
        if (timer) clearTimeout(timer);
        polling = false;
        if (!updateState.applying || updateState.phase !== "downloading") return;
        var txt = stageTextOf(j && j.update_stage);
        if (txt) {
          updateState.progressText = txt;
          var box = document.getElementById("stUpdateProgressBox");
          var span = box && box.querySelector(".st-update-loading-txt span:last-child");
          if (span) span.textContent = txt;
        }
      }, function () {
        if (timer) clearTimeout(timer);
        polling = false;
      });
    }, 1500);
  }

  function startAppUpdate() {
    if (updateState.applying) return;
    var r0 = updateState.result || {};
    var targetVer = updateState.targetVersion || r0.latest_version || "";
    if (!targetVer) {
      updateState.applyError = "缺少目标版本号，请重新检查更新后再试";
      refreshUpdateBoxOnly();
      return;
    }
    var b = bridge();
    if (!b || typeof b.postAction !== "function") {
      updateState.applying = false;
      updateState.applyError = "本地服务连接未就绪，请稍后重试";
      refreshUpdateBoxOnly();
      toast(updateState.applyError, "err");
      return;
    }
    updateState.applying = true;
    updateState.confirmOpen = false;
    updateState.applyError = "";
    updateState.phase = "downloading";
    updateState.progressText = "正在从 GitHub 下载更新包（无需 GitHub 账号，视网络约 20~120 秒）…";
    updateState.targetVersion = targetVer;
    refreshUpdateBoxOnly();
    startDownloadStagePoll();
    Promise.resolve(b.postAction({ action: "app_update_now", target_version: targetVer })).then(function (r) {
      clearDownloadStageTimer();
      if (r && r.ok && r.restarting) {
        updateState.applying = true;
        updateState.phase = "restarting";
        updateState.progressText = "已更新到 v" + targetVer + "，正在重启本地服务（页面将自动刷新）…";
        refreshUpdateBoxOnly();
        startHealthPoll(targetVer);
        return;
      }
      updateState.applying = false;
      updateState.phase = "";
      updateState.progressText = "";
      updateState.confirmOpen = false;
      updateState.applyError = (r && r.error && r.error.message) || "更新失败，请稍后重试";
      refreshUpdateBoxOnly();
      toast(updateState.applyError, "err");
    }, function (err) {
      clearDownloadStageTimer();
      updateState.applying = false;
      updateState.phase = "";
      updateState.progressText = "";
      updateState.confirmOpen = false;
      updateState.applyError = "更新请求失败：" + String(err && err.message || err || "网络异常");
      refreshUpdateBoxOnly();
      toast(updateState.applyError, "err");
    });
  }

  /* ---------------- 通用页：开机自启 ---------------- */

  function applyAutostartToDom(a) {
    if (!a) return;
    var cb = document.getElementById("stAutostartToggle");
    var desc = document.getElementById("stAutostartDesc");
    if (!cb || !document.contains(cb) || currentTab !== "general") return;
    cb.checked = !!a.enabled;
    cb.disabled = autostartState.busy || a.available === false;
    if (desc) desc.textContent = a.summary || (a.enabled ? "已开启：登录 Windows 后自动启动工具箱" : "已关闭：下次开机不会自动启动");
  }

  function autostartInitHtml() {
    var a = autostartState.data;
    if (!a) {
      var d = getData();
      if (d && d.autostart && typeof d.autostart === "object") a = d.autostart;
    }
    return a
      ? { checked: !!a.enabled, disabled: a.available === false, text: a.summary || "" }
      : { checked: false, disabled: false, text: "正在读取开机自启状态…" };
  }

  function syncAutostartCard() {
    var b = bridge();
    var localA = getData().autostart;
    if (!autostartState.data && localA && typeof localA === "object") {
      autostartState.data = localA;
      applyAutostartToDom(localA);
    }
    if (!b || typeof b.postAction !== "function") {
      var d0 = document.getElementById("stAutostartDesc");
      if (d0 && !autostartState.data) d0.textContent = "暂时读取不到开机自启状态，可稍后重试";
      return;
    }
    var reqId = ++autostartState.seq;
    Promise.resolve(b.postAction({ action: "autostart_status" })).then(function (r) {
      if (r && r.ok && r.autostart) {
        autostartState.data = r.autostart;
        if (!autostartState.busy && reqId === autostartState.seq && isSettingsOpen()) applyAutostartToDom(r.autostart);
      } else if (!autostartState.busy && reqId === autostartState.seq) {
        var d1 = document.getElementById("stAutostartDesc");
        if (d1 && !autostartState.data && isSettingsOpen()) d1.textContent = "暂时读取不到开机自启状态，可稍后重试";
      }
    }, function () {
      if (!autostartState.busy && reqId === autostartState.seq && !autostartState.data) {
        var d2 = document.getElementById("stAutostartDesc");
        if (d2 && isSettingsOpen()) d2.textContent = "暂时读取不到开机自启状态，可稍后重试";
      }
    });
  }

  function restoreAutostartUi() {
    var cb = document.getElementById("stAutostartToggle");
    var desc = document.getElementById("stAutostartDesc");
    var a = autostartState.data;
    if (cb) {
      if (a) cb.checked = !!a.enabled;
      cb.disabled = !!(a && a.available === false);
    }
    if (desc && a) desc.textContent = a.summary || (a.enabled ? "已开启" : "已关闭");
  }

  function handleAutostartToggle(cb) {
    if (!cb) return;
    if (autostartState.busy) { cb.checked = autostartState.data ? !!autostartState.data.enabled : !cb.checked; return; }
    var want = !!cb.checked;
    var b = bridge();
    if (!b || typeof b.postAction !== "function") {
      cb.checked = autostartState.data ? !!autostartState.data.enabled : !want;
      toast("本地服务连接未就绪，请稍后重试", "err");
      return;
    }
    autostartState.busy = true;
    cb.disabled = true;
    var desc = document.getElementById("stAutostartDesc");
    if (desc) desc.textContent = "正在保存开机自启设置…";
    Promise.resolve(b.postAction({ action: "autostart_set", enable: want })).then(function (r) {
      autostartState.busy = false;
      if (r && r.ok) {
        var a = r.autostart || { enabled: want, available: true, summary: want ? "已开启开机自启" : "已关闭开机自启" };
        autostartState.data = a;
        var curCb = document.getElementById("stAutostartToggle");
        if (curCb && document.contains(curCb)) {
          curCb.checked = a.enabled !== undefined ? !!a.enabled : want;
          curCb.disabled = a.available === false;
        }
        var curDesc = document.getElementById("stAutostartDesc");
        if (curDesc && document.contains(curDesc)) curDesc.textContent = a.summary || (want ? "已开启开机自启" : "已关闭开机自启");
        // 同步全局 /api/state 缓存（总览页「开机自启」卡片等立即读取最新状态）
        if (b && typeof b.loadState === "function") {
          try { Promise.resolve(b.loadState({ force: true })).catch(function () {}); } catch (e0) {}
        }
        toast(r.report || "开机自启设置已保存", "ok");
      } else {
        restoreAutostartUi();
        toast((r && r.error && r.error.message) || "设置失败", "err");
      }
    }, function (err) {
      autostartState.busy = false;
      restoreAutostartUi();
      toast("设置失败：" + String(err && err.message || err || "网络异常"), "err");
    });
  }

  function buildUpdatePrompt() {
    var r = updateState.result || {};
    var ver = r.latest_version ? ("（版本 v" + r.latest_version + "）") : "";
    return "请帮我把本机 WorkBuddy 工具箱更新到 GitHub 最新版" + ver + "（公开仓库 " +
      (r.repo || "TAROLRO/workbuddy-toolbox") + " 的 " + (r.branch || "main") + " 分支，不需要 GitHub 账号或 gh 也能更新）。要求：" +
      "1）先访问 http://127.0.0.1:8765/api/health 确认面板服务在运行，并通过计划任务（PowerShell Get-ScheduledTask）或进程命令行确认当前 serve 实际运行的 wb_toolbox.py 路径；" +
      "判断安装布局：若路径形如 .../skills/workbuddy-toolbox/scripts/wb_toolbox.py 则是插件布局，若形如 <目录>/scripts/wb_toolbox.py 则是独立工具布局（例如 %LOCALAPPDATA%\\WorkBuddyToolbox）；" +
      "2）从 GitHub 下载最新源码包（无需登录，可用 https://codeload.github.com/TAROLRO/workbuddy-toolbox/zip/refs/heads/main 或 Release 的 workbuddy-toolbox-v*.zip），核对包内 .codebuddy-plugin/plugin.json 版本号与目标版本一致；先备份将被覆盖的旧文件；" +
      "3）按布局覆盖：独立工具布局把包内 skills/workbuddy-toolbox/ 下的内容覆盖到安装根目录（即 scripts/、web/、references/、SKILL.md），不要创建多余的 skills 子目录；插件布局覆盖到本地市场 workbuddy-toolbox 源目录并同步插件缓存与 installed_plugins.json；" +
      "4）若存在 WorkBuddyToolbox-Web / WorkBuddyToolbox-Daemon 计划任务，用 PowerShell 的 Stop-ScheduledTask / Start-ScheduledTask 平滑重启（不要在 Bash 里运行 schtasks.exe，不要重启 WorkBuddy 桌面客户端）；若没有计划任务（手动运行的 serve），重启该 serve 进程。最后确认 http://127.0.0.1:8765/api/health 返回新版本号。" +
      "注意：绝不修改我的 ~/.workbuddy/toolbox/config.json 设置、账号快照或会话数据，完成后告诉我当前版本号。";
  }

  function legacyExecCopy(text) {
    try {
      var ta = document.createElement("textarea");
      ta.value = text;
      ta.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0;pointer-events:none;";
      document.body.appendChild(ta);
      ta.select();
      var ok = !!document.execCommand("copy");
      document.body.removeChild(ta);
      return ok;
    } catch (e) { return false; }
  }

  function copyText(text) {
    var b = bridge();
    var p = (b && typeof b.copyText === "function") ? Promise.resolve(b.copyText(text)) : null;
    if (!p) {
      return new Promise(function (resolve) {
        if (legacyExecCopy(text)) { resolve(true); return; }
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(function () { resolve(true); }, function () { resolve(false); });
        } else resolve(false);
      });
    }
    var timeoutP = new Promise(function (resolve) {
      setTimeout(function () { resolve(legacyExecCopy(text)); }, 1500);
    });
    return Promise.race([p.catch(function () { return legacyExecCopy(text); }), timeoutP]);
  }

  function copyUpdatePrompt(btn) {
    copyText(buildUpdatePrompt()).then(function (ok) {
      if (ok) {
        toast("更新说明已复制，粘贴到对话里发给我就能帮你更新", "ok");
        if (btn && document.contains(btn)) {
          var old = btn.textContent;
          btn.textContent = "已复制 ✓";
          setTimeout(function () { if (document.contains(btn)) btn.textContent = old; }, 1800);
        }
      } else {
        toast("浏览器限制了自动复制，请点「去 GitHub 看看」手动更新", "err");
      }
    });
  }

  /* ---------------- 弹窗骨架 ---------------- */

  function buildSettingsDom() {
    if (settingsBuilt) return;
    settingsBuilt = true;
    var mask = document.createElement("div");
    mask.className = "st-mask";
    mask.id = "stMask";
    mask.hidden = true;
    var tabsHtml = TABS.map(function (t) {
      return '<button type="button" class="st-tab" role="tab" data-sttab="' + t.key + '" aria-selected="false">' + esc(t.label) + "</button>";
    }).join("");
    mask.innerHTML =
      '<div class="st-modal" role="dialog" aria-modal="true" aria-label="设置">' +
        '<aside class="st-side">' +
          '<div class="st-side-title">设置</div>' +
          '<nav class="st-tabs" role="tablist" aria-label="设置分类">' + tabsHtml + "</nav>" +
        "</aside>" +
        '<div class="st-main">' +
          '<div class="st-head">' +
            '<div class="st-head-txt"><h3 class="st-title" id="stHeadTitle"></h3><p class="st-subtitle" id="stHeadSub"></p></div>' +
            '<button type="button" class="icon-btn st-close-x" id="stCloseX" title="关闭" aria-label="关闭">' +
              '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6L6 18M6 6l12 12"/></svg>' +
            "</button>" +
          "</div>" +
          '<div class="st-content" id="stContent"></div>' +
          '<div class="st-foot">' +
            '<button type="button" class="btn st-close-bottom" id="stDoneBtn">关闭</button>' +
          "</div>" +
        "</div>" +
      "</div>";
    document.body.appendChild(mask);

    mask.addEventListener("click", function (e) { if (e.target === mask) closeSettings(); });
    document.getElementById("stCloseX").addEventListener("click", closeSettings);
    document.getElementById("stDoneBtn").addEventListener("click", closeSettings);
    mask.querySelector(".st-tabs").addEventListener("click", function (e) {
      var btn = e.target.closest ? e.target.closest("[data-sttab]") : null;
      if (btn) switchTab(btn.getAttribute("data-sttab"));
    });

    document.getElementById("stContent").addEventListener("click", function (e) {
      var t = e.target;
      if (!t || !t.closest) return;
      var tp = t.closest("[data-theme-pick]");
      if (tp) {
        setThemeMode(tp.getAttribute("data-theme-pick"));
        refreshThemeCards();
        return;
      }
      var card = t.closest(".st-mode-card");
      if (card) {
        var grp = card.parentNode;
        var mode = card.getAttribute("data-mode");
        if (draft && (grp.getAttribute("data-stkey") === "mg_default_mode")) draft.mg_default_mode = mode;
        var cards = grp.querySelectorAll(".st-mode-card");
        for (var i = 0; i < cards.length; i++) {
          var on = cards[i] === card;
          cards[i].classList.toggle("is-active", on);
          cards[i].setAttribute("aria-checked", on ? "true" : "false");
        }
        return;
      }
      var actBtn = t.closest("[data-stact]");
      if (!actBtn) return;
      var act = actBtn.getAttribute("data-stact");
      if (act === "save") handleSave(actBtn);
      else if (act === "check-update") runCheckUpdate();
      else if (act === "pick-dsd") {
        if (!draft) draft = clone(getConfig());
        readDomIntoDraft(draft, document.getElementById("stContent"));
        draft.default_stats_days = validDays(actBtn.getAttribute("data-dsd"));
        renderTabContent();
        saveSettings({ default_stats_days: draft.default_stats_days });
      }
      else if (act === "copy-update-prompt") copyUpdatePrompt(actBtn);
      else if (act === "do-update") {
        if (updateState.applying) return;
        updateState.targetVersion = (updateState.result && updateState.result.latest_version) || "";
        updateState.applyError = "";
        updateState.confirmOpen = true;
        refreshUpdateBoxOnly();
      }
      else if (act === "do-update-confirm") startAppUpdate();
      else if (act === "do-update-cancel") {
        if (updateState.applying) return;
        updateState.confirmOpen = false;
        refreshUpdateBoxOnly();
      }
      else if (act === "reload-now") window.location.reload();
      else if (act === "open-overview") { closeSettings(); goView("overview"); }
      else if (act === "open-accounts") { closeSettings(); goView("accounts"); }
      else if (act.indexOf("acct-") === 0) { handleAcctAction(act, actBtn); }
      else if (act === "open-insights") { closeSettings(); goView("insights"); }
      else if (act === "share-wizard") {
        closeSettings();
        openGuide(true);
      } else if (act === "reset-migration") {
        readDomIntoDraft(draft, document.getElementById("stContent"));
        var def = clone(DEFAULTS);
        ["mg_default_mode", "mg_filter_local", "mg_extras", "mg_follow_switch", "mg_follow_relay", "mg_show_tech", "ui_hide_client_card", "ui_show_nav_counts", "share_new_account_policy", "lane_protect_minutes"].forEach(function (k) {
          draft[k] = clone(def[k]);
        });
        renderTabContent();
        var hint = document.getElementById("stResetHint");
        if (hint) hint.textContent = "已填入默认值，点「保存设置」生效";
      }
    });

    document.getElementById("stContent").addEventListener("change", function (e) {
      var t = e.target;
      if (t && t.id === "stAutostartToggle") {
        handleAutostartToggle(t);
        return;
      }
    });
  }

  function goView(view) {
    var b = bridge();
    if (b && typeof b.setView === "function") b.setView(view);
  }

  function switchTab(tabKey) {
    if (tabKey !== "accounts") stopAcctLiveTimer();
    var found = null;
    for (var i = 0; i < TABS.length; i++) if (TABS[i].key === tabKey) found = TABS[i];
    if (!found) tabKey = "general";
    if (draft) readDomIntoDraft(draft, document.getElementById("stContent"));
    currentTab = tabKey;
    lastTab = tabKey;
    renderTabContent();
  }

  function shareCircleStatusLine() {
    var ss = getData().share_status || {};
    if (ss && ss.enabled) {
      var name = ss.circle_name ? "「" + ss.circle_name + "」" : "";
      var rows = Array.isArray(ss.rows) ? ss.rows.length : 0;
      return "已开启共享圈" + name + " · " + rows + " 个账号";
    }
    return "未开启自动共享";
  }

  function renderTabContent() {
    if (!draft) draft = clone(getConfig());
    var meta = null;
    for (var i = 0; i < TABS.length; i++) if (TABS[i].key === currentTab) meta = TABS[i];
    var tabs = document.querySelectorAll("#stMask [data-sttab]");
    for (var j = 0; j < tabs.length; j++) {
      var on = tabs[j].getAttribute("data-sttab") === currentTab;
      tabs[j].classList.toggle("is-active", on);
      tabs[j].setAttribute("aria-selected", on ? "true" : "false");
    }
    document.getElementById("stHeadTitle").textContent = meta.label;
    document.getElementById("stHeadSub").textContent = meta.sub;

    var box = document.getElementById("stContent");
    var html = "";
    if (currentTab === "general") {
      var asInit = autostartInitHtml();
      html =
        '<div class="st-sec"><h4 class="st-sec-title">主题</h4>' +
          '<p class="st-sec-desc">选一下马上换肤，并自动记在这台电脑上。选「跟随系统」时，电脑切换深浅色后这里也会自动跟着变。</p>' +
          themeGroupHtml() +
          '<div class="st-theme-hint" id="stThemeHint">' + esc(themeHintText()) + "</div></div>" +
        '<div class="st-sec"><h4 class="st-sec-title">启动与登录</h4>' +
          '<div class="st-card st-autostart-card">' +
            '<div class="st-row">' +
              '<div class="st-row-txt"><div class="st-row-title">开机自启（登录 Windows 后自动运行工具箱）</div>' +
                '<div class="st-row-desc" id="stAutostartDesc">' + esc(asInit.text) + "</div></div>" +
              '<label class="switch st-switch"><input type="checkbox" id="stAutostartToggle"' +
                (asInit.checked ? " checked" : "") + (asInit.disabled ? " disabled" : "") +
                ' aria-label="开机自启（登录 Windows 后自动运行工具箱）"><span></span></label>' +
            "</div>" +
          "</div></div>" +
        '<div class="st-sec"><h4 class="st-sec-title">默认统计时间</h4>' +
          '<div class="st-card st-dsd-card"><div class="st-row">' +
            '<div class="st-row-txt"><div class="st-row-title">总览「统计范围」默认天数</div>' +
              '<div class="st-row-desc">点选后立即保存并生效；总览顶部 7 / 14 / 30 天按钮仍可随时临时切换</div></div>' +
            '<div class="seg st-dsd-seg" id="stDefaultDaysSeg" role="group" aria-label="默认统计时间">' +
              [7, 14, 30].map(function (n) {
                var on = validDays(draft && draft.default_stats_days) === n;
                return '<button type="button" class="seg-btn' + (on ? " active" : "") + '" data-stact="pick-dsd" data-dsd="' + n + '" aria-pressed="' + (on ? "true" : "false") + '">' + n + " 天</button>";
              }).join("") +
            "</div>" +
          "</div></div></div>" +
        '<div class="st-sec"><h4 class="st-sec-title">检查更新</h4>' +
          '<div class="st-card st-update-card">' +
            '<div class="st-update-head">' +
              '<div class="st-update-ver">当前版本 <b id="stCurVer">' + esc(updateState.result && updateState.result.current_version ? ("v" + updateState.result.current_version) : currentVerText()) + '</b></div>' +
              '<div class="st-update-actions">' +
                '<a class="link-btn" href="https://github.com/TAROLRO/workbuddy-toolbox" target="_blank" rel="noopener noreferrer">GitHub 仓库 →</a>' +
                '<button type="button" class="btn primary" id="stCheckUpdateBtn" data-stact="check-update"' + ((updateState.loading || updateState.applying) ? " disabled" : "") + '>' +
                  (updateState.loading ? "正在检查…" : (updateState.applying ? "更新中…" : (updateState.result || updateState.error ? "重新检查" : "检查更新"))) + "</button>" +
              "</div>" +
            "</div>" +
            '<div id="stUpdateResult" class="st-update-wrap">' + renderUpdateResultHtml() + "</div>" +
          "</div></div>";
    } else if (currentTab === "overview") {
      html = '<div class="st-sec"><h4 class="st-sec-title">自动任务（后台自动帮你做）</h4>' +
        '<p class="st-sec-desc">这里的开关管后台自动执行；总览页面的手动按钮任何时候都能点。</p>' +
        '<div class="st-card">' +
          switchHtml("auto_checkin", "一键签到（自动每日签到）", "每天自动帮你完成签到领积分；关闭后仍可在总览手动签到", !!draft.auto_checkin) +
          switchHtml("travel_auto_enabled", "派猫猫旅行（自动派出）", "开启后每天自动派猫猫出门；关闭后不自动派出，已经在外的猫到期仍会帮你领回", !!draft.travel_auto_enabled) +
          '<div class="st-row"><div class="st-row-txt"><div class="st-row-title">派猫猫默认时间</div>' +
            '<div class="st-row-desc">每天在这个时间执行上面已开启的签到与派猫任务；修改后次日起按新时间运行</div></div>' +
            '<input type="time" class="input st-time-input" data-stkey="travel_time" value="' + esc(validTime(draft.travel_time)) + '" aria-label="派猫猫默认时间"></div>' +
        "</div></div>" +
        '<div class="st-page-foot"><div class="st-page-foot-left"></div><div class="st-page-foot-right">' +
          '<button type="button" class="btn ghost" data-stact="open-overview">打开总览手动操作</button>' +
          '<button type="button" class="btn primary" data-stact="save" id="stSaveOverviewBtn">保存设置</button>' +
        "</div></div>";
    } else if (currentTab === "accounts") {
      html = accountsTabHtml();
    } else if (currentTab === "insights") {
      html = '<div class="st-placeholder"><h4 class="st-sec-title">上下文洞察</h4>' +
        '<p class="st-sec-desc">对话全文搜索、工作区对话统计和 Token 用量分布都在「上下文洞察」页面查看，这里暂时没有更多要设置的开关。</p>' +
        '<div class="st-link-row"><button type="button" class="link-btn" data-stact="open-insights">前往上下文洞察 →</button></div></div>';
    } else {
      var policyVal = validPolicy(draft.share_new_account_policy);
      var laneVal = validLaneMin(draft.lane_protect_minutes);
      var laneOpts = [15, 30, 60].indexOf(laneVal) >= 0 ? [15, 30, 60] : [15, 30, 60, laneVal].sort(function (a, b) { return a - b; });
      var laneHtml = laneOpts.map(function (m) {
        return '<option value="' + m + '"' + (m === laneVal ? " selected" : "") + '>' + m + " 分钟" + (m === 30 ? "（默认）" : "") + "</option>";
      }).join("");
      html =
        '<div class="st-sec">' +
          '<div class="st-card st-share-card">' +
            '<div class="st-share-head"><h4 class="st-sec-title">会话共享与临时保护</h4>' +
              '<button type="button" class="btn small primary" data-stact="share-wizard" id="stBtnShareWizard">配置共享方案</button></div>' +
            '<p class="st-share-status">' + esc(shareCircleStatusLine()) + "</p>" +
            '<div class="st-share-grid">' +
              '<div class="st-field"><label class="st-field-label" for="stShareNewAcctPolicy" title="之后新绑定账号的默认共享方式">新绑定账号</label>' +
                '<div class="st-sel-wrap"><select class="select" data-st="share_new_account_policy" data-stkey="share_new_account_policy" id="stShareNewAcctPolicy">' +
                  '<option value="ask"' + (policyVal === "ask" ? " selected" : "") + '>每次提醒我（推荐）</option>' +
                  '<option value="auto"' + (policyVal === "auto" ? " selected" : "") + '>自动加入共享圈</option>' +
                  '<option value="none"' + (policyVal === "none" ? " selected" : "") + '>保持独立</option>' +
                "</select></div></div>" +
              '<div class="st-field"><label class="st-field-label" for="stLaneProtectMin" title="保护期内自动值守只提醒不切号、积分接力优先顺延">临时切号保护</label>' +
                '<div class="st-sel-wrap" title="保护期内自动值守只提醒不切号、积分接力优先顺延"><select class="select" data-st="lane_protect_minutes" data-stkey="lane_protect_minutes" id="stLaneProtectMin">' +
                  laneHtml +
                "</select></div></div>" +
            "</div>" +
          "</div>" +
        "</div>" +
        '<div class="st-sec"><h4 class="st-sec-title">默认怎么搬</h4>' +
          '<p class="st-sec-desc">默认交接方式</p>' +
          modeGroupHtml("mg_default_mode", draft.mg_default_mode, ["复制副本（推荐）", "原账号保留，目标多一份"], ["移动过去", "原账号不再显示这些对话"]) +
          '<div class="st-card">' +
            switchHtml("mg_filter_local", "默认只显示本地对话", "勾选后打开「复制与移动」默认隐藏云端会话（云端会话本身也不能复制或移动）", !!draft.mg_filter_local) +
          "</div></div>" +
        '<div class="st-sec"><h4 class="st-sec-title">默认一起带过去的其他数据</h4>' +
          '<div class="st-card">' + extrasHtml(draft.mg_extras) + "</div></div>" +
        '<div class="st-sec"><h4 class="st-sec-title">跟随账号切换</h4>' +
          '<div class="st-card">' +
            switchHtml("mg_follow_switch", "切号时默认带上跟随分组", "当你手动切换登录账号且没在弹窗里单独取消时，自动带上开启了「切号跟随」的分组", !!draft.mg_follow_switch) +
            switchHtml("mg_follow_relay", "积分接力时默认带上跟随分组", "手动或自动积分接力时，带上开启了「接力跟随」的分组", !!draft.mg_follow_relay) +
          "</div></div>" +
        '<div class="st-sec"><h4 class="st-sec-title">界面简洁与显示</h4>' +
          '<div class="st-card">' +
            switchHtml("mg_show_tech", "显示技术细节（编号、哈希值等）", "默认关闭即简洁模式：列表里不显示 L-编号和来源标签，只保留标题、内容和状态", !!draft.mg_show_tech) +
            switchHtml("ui_hide_client_card", "隐藏左下角客户端状态小卡片", "开启后左下角只保留「设置」入口，少一块信息", !!draft.ui_hide_client_card) +
            switchHtml("ui_show_nav_counts", "显示侧边栏数字气泡（账号数 / 对话数）", "默认关闭，避免把「4 个账号」「52 条对话」误看成未读提醒；鼠标悬停导航项仍可随时查看数量", !!draft.ui_show_nav_counts) +
          "</div></div>" +
        '<div class="st-page-foot">' +
          '<div class="st-page-foot-left"><button type="button" class="link-btn" data-stact="reset-migration">恢复本页默认值</button><span class="st-hint" id="stResetHint"></span></div>' +
          '<div class="st-page-foot-right"><button type="button" class="btn primary" data-stact="save" id="stSaveMigrationBtn">保存设置</button></div>' +
        "</div>";
    }
    box.innerHTML = html;
    box.scrollTop = 0;
    enhanceSelectsIn(box);
    if (currentTab === "general") syncAutostartCard();
    if (currentTab === "accounts") scheduleAcctLiveRefresh();
  }

  function setPath(obj, key, val) {
    var parts = key.split(".");
    if (parts.length === 1) { obj[key] = val; return; }
    if (!obj[parts[0]] || typeof obj[parts[0]] !== "object") obj[parts[0]] = {};
    obj[parts[0]][parts[1]] = val;
  }

  function readDomIntoDraft(target, root) {
    if (!target || !root) return target;
    var inputs = root.querySelectorAll("input[data-stkey]");
    for (var i = 0; i < inputs.length; i++) {
      var el = inputs[i];
      var key = el.getAttribute("data-stkey");
      if (el.type === "checkbox") setPath(target, key, !!el.checked);
      else if (el.type === "time") setPath(target, key, validTime(el.value));
    }
    var sels = root.querySelectorAll("select[data-st], select[data-stkey]");
    for (var j = 0; j < sels.length; j++) {
      var s = sels[j];
      var sk = s.getAttribute("data-stkey") || s.getAttribute("data-st");
      if (!sk) continue;
      if (sk === "lane_protect_minutes") target.lane_protect_minutes = validLaneMin(s.value);
      else if (sk === "share_new_account_policy") target.share_new_account_policy = validPolicy(s.value);
      else setPath(target, sk, s.value);
    }
    var modes = root.querySelectorAll('.st-mode-group[data-stkey="mg_default_mode"] .st-mode-card.is-active');
    if (modes.length) target.mg_default_mode = modes[0].getAttribute("data-mode") === "move" ? "move" : "copy";
    return target;
  }

  function handleSave(btn) {
    if (settingsSaving) return;
    if (draft) readDomIntoDraft(draft, document.getElementById("stContent"));
    settingsSaving = true;
    var oldTxt = btn ? btn.textContent : "";
    if (btn) { btn.disabled = true; btn.textContent = "正在保存…"; }
    saveSettings(draft || {}).then(function (res) {
      settingsSaving = false;
      if (btn && document.contains(btn)) {
        btn.disabled = false;
        if (res.ok) {
          btn.textContent = "已保存 ✓";
          setTimeout(function () {
            if (document.contains(btn)) btn.textContent = oldTxt || "保存设置";
          }, 1500);
        } else btn.textContent = oldTxt || "保存设置";
      }
    });
  }

  function saveSettings(partialSettings, opts) {
    var payload = { action: "settings_save", settings: pickSettings(partialSettings) };
    if (opts) {
      if (opts.mark_guide_done) payload.mark_guide_done = true;
      if (opts.snooze_guide) payload.snooze_guide = true;
    }
    var b = bridge();
    if (!b || typeof b.postAction !== "function") {
      toast("保存功能尚未就绪，请稍后重试", "err");
      return Promise.resolve({ ok: false });
    }
    return Promise.resolve(b.postAction(payload)).then(function (d) {
      if (d && d.ok) {
        localCfgCache = d.config || getConfig();
        if (d.config && typeof b.applyMigrationPrefs === "function") {
          try { b.applyMigrationPrefs(d.config, false); } catch (e) {}
        }
        try { window.dispatchEvent(new CustomEvent("wbt-settings-saved", { detail: { config: d.config || {} } })); } catch (e0) {}
        var p = (typeof b.loadState === "function") ? b.loadState({ force: true }) : Promise.resolve();
        return Promise.resolve(p).catch(function () {}).then(function () {
          toast("设置已保存", "ok");
          return { ok: true, config: d.config };
        });
      }
      var msg = (d && d.error && d.error.message) || "保存失败，请重试";
      toast(msg, "err");
      return { ok: false };
    }, function (err) {
      toast("网络异常，保存未完成：" + String(err && err.message || err || ""), "err");
      return { ok: false };
    });
  }

  function openSettings(tabKey) {
    buildSettingsDom();
    var mask = document.getElementById("stMask");
    var target = tabKey || lastTab || "general";
    draft = clone(getConfig());
    switchTab(target);
    mask.hidden = false;
    if (currentTab === "accounts") scheduleAcctLiveRefresh();
  }

  function closeSettings() {
    stopAcctLiveTimer();
    if (!settingsBuilt) return;
    var mask = document.getElementById("stMask");
    if (mask) mask.hidden = true;
    draft = null;
  }

  function isSettingsOpen() {
    if (!settingsBuilt) return false;
    var mask = document.getElementById("stMask");
    return !!(mask && !mask.hidden);
  }

  /* ---------------- 新手引导（3 步） ---------------- */

  function buildGuideDom() {
    if (guideBuilt) return;
    guideBuilt = true;
    var mask = document.createElement("div");
    mask.className = "st-mask st-guide-mask";
    mask.id = "stGuideMask";
    mask.hidden = true;
    mask.innerHTML =
      '<div class="st-guide-modal" role="dialog" aria-modal="true" aria-label="新手引导">' +
        '<div class="st-guide-top">' +
          '<div class="g-stepper" id="gStepper" aria-label="引导步骤"></div>' +
          '<span class="st-step-lbl" id="stGuideStepLbl"></span>' +
        "</div>" +
        '<div class="st-guide-body" id="stGuideBody"></div>' +
        '<div class="st-guide-foot">' +
          '<div class="g-foot-left" id="gFootLeft"></div>' +
          '<div class="st-guide-nav" id="stGuideNav"></div>' +
        "</div>" +
      "</div>";
    document.body.appendChild(mask);

    mask.addEventListener("click", onGuideClick);
    mask.addEventListener("input", onGuideInput);
    mask.addEventListener("change", onGuideChange);
  }

  function initGuideDraft() {
    var cfg = getRawConfig();
    var norm = normalizeCfg(cfg);
    var allUids = allAccountUids();
    var circle = (cfg && cfg.share_circle_config && typeof cfg.share_circle_config === "object") ? cfg.share_circle_config : null;
    var g;
    if (circle) {
      var uids = Array.isArray(circle.account_uids) ? circle.account_uids.map(String) : [];
      g = {
        scopeMode: circle.scope_mode === "all" ? "all" : (circle.scope_mode === "none" ? "none" : "custom"),
        acctUids: uids.length || circle.scope_mode !== "all" ? uids : allUids.slice(),
        contentMode: (circle.content_mode === "spaces" || circle.content_mode === "manual") ? circle.content_mode : "all",
        spaces: Array.isArray(circle.spaces) ? circle.spaces.map(String) : [],
        sessionIds: Array.isArray(circle.session_ids) ? circle.session_ids.map(String) : [],
        followSwitch: circle.follow_switch !== false,
        followRelay: circle.follow_relay !== false,
        keepBoth: circle.keep_both !== false,
        initialFill: circle.initial_fill !== false,
        newAccountPolicy: validPolicy(circle.new_account_policy || cfg.share_new_account_policy)
      };
    } else {
      g = {
        scopeMode: "all",
        acctUids: allUids.slice(),
        contentMode: "all",
        spaces: [],
        sessionIds: [],
        followSwitch: true,
        followRelay: true,
        keepBoth: true,
        initialFill: true,
        newAccountPolicy: validPolicy(cfg && cfg.share_new_account_policy)
      };
    }
    g.auto_checkin = norm.auto_checkin;
    g.travel_auto_enabled = norm.travel_auto_enabled;
    g.travel_time = norm.travel_time;
    g.mg_show_tech = norm.mg_show_tech;
    g.lane_protect_minutes = norm.lane_protect_minutes;
    return g;
  }

  /* -------- 会话拉取与缓存 -------- */

  function fetchSessionsOne(uid) {
    if (Object.prototype.hasOwnProperty.call(sessionCache, uid) && !sessionErrors[uid]) {
      return Promise.resolve(sessionCache[uid]);
    }
    if (sessionInflight[uid]) return sessionInflight[uid];
    var url = "/api/sessions?uid=" + encodeURIComponent(uid) + "&limit=500&include_cloud=0";
    var b = bridge();
    var rawP = (b && typeof b.req === "function")
      ? b.req(url)
      : fetch(url, { headers: { "X-WBT-Token": (window.WBT_TOKEN || "") } }).then(function (resp) {
          if (!resp || !resp.ok) throw new Error("HTTP " + (resp && resp.status));
          return resp.json();
        });
    var p = Promise.resolve(rawP)
      .then(function (j) {
        if (!j || j.ok !== true) throw new Error((j && j.error && j.error.message) || "读取会话失败");
        var arr = Array.isArray(j.sessions) ? j.sessions : [];
        var clean = [];
        arr.forEach(function (s) {
          if (!s || s.transport === "cloud" || !s.id) return;
          var item = {};
          for (var k in s) if (Object.prototype.hasOwnProperty.call(s, k)) item[k] = s[k];
          item._uid = uid;
          clean.push(item);
        });
        sessionCache[uid] = clean;
        delete sessionErrors[uid];
        return clean;
      })
      .catch(function () {
        sessionErrors[uid] = true;
        return null;
      })
      .then(function (res) {
        delete sessionInflight[uid];
        return res;
      });
    sessionInflight[uid] = p;
    return p;
  }

  function sessionsLoading() { return Object.keys(sessionInflight).length > 0; }

  function hasSessionErrors() {
    for (var k in sessionErrors) if (sessionErrors[k]) return true;
    return false;
  }

  function ensureSessionsLoaded(uids, force) {
    var seen = {}, targets = [];
    (uids || []).forEach(function (u) {
      u = String(u || "");
      if (u && !seen[u]) { seen[u] = true; targets.push(u); }
    });
    var jobs = [];
    targets.forEach(function (uid) {
      if (force || !Object.prototype.hasOwnProperty.call(sessionCache, uid) || sessionErrors[uid]) {
        jobs.push(fetchSessionsOne(uid));
      }
    });
    if (!jobs.length) return Promise.resolve(true);
    return Promise.all(jobs).then(function () {
      if (isGuideOpen()) onSessionsReady();
      return true;
    });
  }

  function onSessionsReady() {
    if (!isGuideOpen() || !gDraft) return;
    if (guideStep === 1) {
      if (gDraft.scopeMode === "custom" && gDraft.contentMode === "spaces") refreshSpaceArea();
      else if (gDraft.scopeMode === "custom" && gDraft.contentMode === "manual") refreshManualListArea();
      updateSummaryText();
    } else if (guideStep === 2) {
      renderPreviewOnly();
    }
  }

  function getMergedSessions(uids) {
    var list = uids || gDraft.acctUids || [];
    var allowed = {};
    list.forEach(function (u) { allowed[String(u)] = true; });
    var seenSid = {}, out = [];
    (uids || gDraft.acctUids || []).forEach(function (uid) {
      uid = String(uid);
      var arr = sessionCache[uid];
      if (!Array.isArray(arr)) return;
      arr.forEach(function (s) {
        if (!s || s.transport === "cloud") return;
        if (s._uid && !allowed[String(s._uid)]) return;
        var sid = String(s.id);
        if (seenSid[sid]) return;
        seenSid[sid] = true;
        out.push(s);
      });
    });
    return out;
  }

  function spaceStats() {
    var counts = {}, order = [];
    getMergedSessions().forEach(function (s) {
      var sp = (s.space && String(s.space).trim()) ? String(s.space) : "未归入空间";
      if (!counts[sp]) { counts[sp] = 0; order.push(sp); }
      counts[sp]++;
    });
    order.sort(function (a, b) { return counts[b] - counts[a]; });
    return order.map(function (name) { return { name: name, count: counts[name] }; });
  }

  /* -------- 引导渲染 -------- */

  function stepperHtml() {
    var labels = ["选共享范围", "看自动方案", "日常小开关"];
    var h = "";
    for (var i = 1; i <= 3; i++) {
      var cls = i === guideStep ? " is-now" : (i < guideStep ? " is-done" : "");
      h += '<div class="g-step-item' + cls + '"><span class="g-step-num">' + (i < guideStep ? "✓" : i) + '</span><span class="g-step-name">' + labels[i - 1] + "</span></div>";
      if (i < 3) h += '<span class="g-step-line' + (i < guideStep ? " is-done" : "") + '"></span>';
    }
    return h;
  }

  function renderGuideStep() {
    var dots = document.querySelectorAll("#stGuideMask .st-dot");
    for (var i = 0; i < dots.length; i++) dots[i].classList.toggle("is-on", (i + 1) === guideStep);
    var stepper = document.getElementById("gStepper");
    if (stepper) stepper.innerHTML = stepperHtml();
    document.getElementById("stGuideStepLbl").textContent = "第 " + guideStep + " 步 / 共 3 步";

    var body = document.getElementById("stGuideBody");
    var footLeft = document.getElementById("gFootLeft");
    var nav = document.getElementById("stGuideNav");

    if (guideStep === 1) {
      body.innerHTML = step1Html();
      footLeft.innerHTML = '<button type="button" class="link-btn st-snooze-btn" id="gBtnSnooze" data-gact="snooze">稍后再说</button>';
      nav.innerHTML = '<button type="button" class="btn primary" id="gBtnNext" data-gact="next">' +
        (gDraft.scopeMode === "none" ? "下一步" : "下一步：看自动配置方案 →") + "</button>";
      if (gDraft.scopeMode === "custom" && (gDraft.contentMode === "spaces" || gDraft.contentMode === "manual")) {
        ensureSessionsLoaded(gDraft.acctUids);
      }
    } else if (guideStep === 2) {
      body.innerHTML = step2Html();
      footLeft.innerHTML = '<button type="button" class="btn ghost" id="gBtnPrev" data-gact="prev">← 上一步</button>';
      nav.innerHTML = '<button type="button" class="btn primary" id="gBtnNext" data-gact="next">下一步：日常小开关 →</button>';
      renderPreviewOnly();
      ensureSessionsLoaded(gDraft.scopeMode === "none" ? [] : gDraft.acctUids);
    } else {
      body.innerHTML = step3Html();
      footLeft.innerHTML = '<button type="button" class="btn ghost" id="gBtnPrev" data-gact="prev">← 上一步</button>';
      nav.innerHTML = '<button type="button" class="btn primary" id="gBtnFinish" data-gact="finish">完成，帮我自动配好</button>';
    }
    enhanceSelectsIn(body);
    enhanceSelectsIn(footLeft);
    enhanceSelectsIn(nav);
  }

  function gSwitchRow(id, title, desc, checked, disabled) {
    return '<div class="st-row g-opt-row">' +
      '<div class="st-row-txt"><div class="st-row-title">' + esc(title) + '</div>' +
      (desc ? '<div class="st-row-desc">' + esc(desc) + "</div>" : "") + "</div>" +
      '<label class="switch st-switch"><input type="checkbox" id="' + id + '"' + (checked ? " checked" : "") +
      (disabled ? " disabled" : "") + ' aria-label="' + esc(title) + '"><span></span></label></div>';
  }

  function accountChipsHtml(uidList, clickable) {
    if (!uidList.length) return '<span class="g-muted">还没有已绑定账号，可先去「账号与接力」绑定</span>';
    return uidList.map(function (uid) {
      var nm = accountLabel(uid);
      if (clickable) {
        return '<button type="button" class="g-pill" data-gremoveacct="' + esc(uid) + '" title="点一下移出共享圈">' +
          '<span class="g-pill-dot"></span>' + esc(nm) + '<span class="g-pill-x">×</span></button>';
      }
      return '<span class="g-pill is-static"><span class="g-pill-dot"></span>' + esc(nm) + "</span>";
    }).join("");
  }

  function intentCardHtml(mode, title, desc) {
    var on = gDraft.scopeMode === mode;
    return '<button type="button" class="g-intent-card' + (on ? " on" : "") + '" data-gintent="' + mode + '" aria-pressed="' + (on ? "true" : "false") + '">' +
      '<span class="g-intent-title">' + esc(title) + '</span><span class="g-intent-desc">' + esc(desc) + "</span></button>";
  }

  function step1Html() {
    var h = '<div class="g-root" data-gstep="1">' +
      '<h3 class="st-g-title">你想让对话怎么共享？</h3>' +
      '<p class="st-g-sub">选一个最顺手的范围，后面的规则、补齐和切号跟随都由系统自动配好，随时可以改。</p>' +
      '<div class="g-intent-grid">' +
        intentCardHtml("all", "全部账号共享全部对话", "所有已绑定账号放进一个共享圈，最省心") +
        intentCardHtml("custom", "只共享一部分", "自己勾选账号，按空间或手动挑对话") +
        intentCardHtml("none", "先不自动共享", "各号对话保持独立，只设日常小开关") +
      "</div>";

    if (gDraft.scopeMode === "all") {
      h += '<div class="g-panel">' +
        '<div class="g-panel-head"><span class="g-panel-title">共享圈成员（' + gDraft.acctUids.length + ' 个账号）</span>' +
          '<span class="g-muted">全部本地对话一起共享</span></div>' +
        '<div class="g-pill-wrap">' + accountChipsHtml(gDraft.acctUids, true) + "</div>" +
        '<p class="g-panel-note">点某个账号胶囊可把它移出去（会自动切到「只共享一部分」）；想按空间或单篇挑选，切「只共享一部分」即可。</p>' +
      "</div>";
    } else if (gDraft.scopeMode === "custom") {
      h += '<div class="g-panel">' +
        '<div class="g-panel-head"><span class="g-panel-title">1. 选参与共享的账号</span>' +
          '<span class="g-muted" id="gAcctCount">已选 ' + gDraft.acctUids.length + ' 个（至少 2 个）</span></div>' +
        '<div class="g-acct-grid" id="gAcctGrid">' + customAcctCardsHtml() + "</div>" +
        '<div class="g-panel-head g-mt16"><span class="g-panel-title">2. 选共享哪些对话</span></div>' +
        '<div class="g-seg" id="gContentSeg">' + contentSegHtml() + "</div>" +
        '<div class="g-content-detail" id="gContentDetail">' + contentDetailHtml() + "</div>" +
      "</div>";
    } else {
      h += '<div class="g-panel g-none-box">' +
        '<div class="g-none-title">保持各账号独立，暂不自动共享对话</div>' +
        '<p class="g-panel-note">不会新建自动跟随规则，也不会改动现有分组；接下来仍可顺手设置签到、派猫和临时切号保护。</p>' +
      "</div>";
    }

    h += '<div class="g-summary-bar" id="gSummaryText">' + esc(summaryText()) + "</div></div>";
    return h;
  }

  function customAcctCardsHtml() {
    var list = getAccounts();
    if (!list.length) return '<div class="g-muted">还没有读到已绑定账号</div>';
    var sel = {};
    gDraft.acctUids.forEach(function (u) { sel[String(u)] = true; });
    return list.map(function (a) {
      var uid = String((a && (a.uid || a.name)) || "");
      if (!uid) return "";
      var on = !!sel[uid];
      return '<button type="button" class="g-acct-card' + (on ? " on" : "") + '" data-gacct="' + esc(uid) + '" aria-pressed="' + (on ? "true" : "false") + '">' +
        '<span class="g-acct-check">' + (on ? "✓" : "") + '</span><span class="g-acct-name">' + esc(a.name || uid) + "</span></button>";
    }).join("");
  }

  function contentSegHtml() {
    var opts = [
      ["all", "全部本地对话"],
      ["spaces", "按空间挑选"],
      ["manual", "手动挑选对话"]
    ];
    return opts.map(function (o) {
      var on = gDraft.contentMode === o[0];
      return '<button type="button" class="g-seg-btn' + (on ? " on" : "") + '" data-gcontent="' + o[0] + '" aria-pressed="' + (on ? "true" : "false") + '">' + o[1] + "</button>";
    }).join("");
  }

  function contentDetailHtml() {
    if (gDraft.contentMode === "all") {
      return '<p class="g-panel-note" style="margin-top:10px">所选账号名下的全部本地对话都会纳入共享（云端会话不参与自动复制）。</p>';
    }
    if (gDraft.contentMode === "spaces") {
      return '<div id="gSpaceArea">' + spaceAreaInnerHtml() + "</div>";
    }
    return '<div class="g-sess-toolbar">' +
        '<input type="search" class="input" id="gSessSearch" placeholder="搜索对话标题或空间名…" value="' + esc(gSessQuery) + '" autocomplete="off">' +
        '<span class="g-sess-count" id="gSessPickedCount">已选 ' + gDraft.sessionIds.length + ' 篇</span>' +
      "</div>" +
      '<div id="gSessStatus">' + sessStatusHtml() + "</div>" +
      '<div class="g-sess-list" id="gSessList">' + sessListInnerHtml() + "</div>";
  }

  function spaceAreaInnerHtml() {
    var needLoad = gDraft.acctUids.some(function (u) { return !Object.prototype.hasOwnProperty.call(sessionCache, String(u)); });
    if (!gDraft.acctUids.length) return '<p class="g-panel-note">先选账号后加载空间列表</p>';
    if (sessionsLoading() || needLoad) {
      if (hasSessionErrors() && !sessionsLoading()) {
        return '<div class="g-load-err">部分账号的对话列表没读出来 <button type="button" class="link-btn" data-gact="retry-sessions">重试</button></div>';
      }
      if (hasSessionErrors()) {
        return '<div class="g-load-err">部分账号读取失败 <button type="button" class="link-btn" data-gact="retry-sessions">重试</button></div>';
      }
      return '<div class="g-loading"><span class="st-spin"></span>正在读取对话列表…</div>';
    }
    if (hasSessionErrors()) {
      return '<div class="g-load-err">部分账号的对话列表读取失败 <button type="button" class="link-btn" data-gact="retry-sessions">重试</button></div>';
    }
    var stats = spaceStats();
    if (!stats.length) return '<p class="g-panel-note">这几个账号下暂时没有本地对话，可换「全部本地对话」。</p>';
    var sel = {};
    gDraft.spaces.forEach(function (s) { sel[s] = true; });
    return '<div class="g-space-wrap">' + stats.map(function (st) {
      var on = !!sel[st.name];
      return '<button type="button" class="g-space-chip' + (on ? " on" : "") + '" data-gspace="' + esc(st.name) + '" aria-pressed="' + (on ? "true" : "false") + '">' +
        esc(st.name) + '<span class="g-space-n">' + st.count + "</span></button>";
    }).join("") + "</div>" +
      '<p class="g-panel-note">已选 ' + gDraft.spaces.length + ' 个空间（之后空间里的新对话也会按规则自动带上）</p>';
  }

  var gSessQuery = "";

  function filteredSessions() {
    var q = gSessQuery.trim().toLowerCase();
    var all = getMergedSessions();
    if (!q) return all;
    return all.filter(function (s) {
      var t = String(s.title || "").toLowerCase();
      var sp = String(s.space || "").toLowerCase();
      return t.indexOf(q) >= 0 || sp.indexOf(q) >= 0;
    });
  }

  function sessStatusHtml() {
    if (sessionsLoading()) return '<div class="g-loading"><span class="st-spin"></span>正在读取对话列表…</div>';
    if (hasSessionErrors()) return '<div class="g-load-err">部分账号的对话列表读取失败 <button type="button" class="link-btn" data-gact="retry-sessions">重试</button></div>';
    return "";
  }

  function sessListInnerHtml() {
    var needLoad = gDraft.acctUids.some(function (u) { return !Object.prototype.hasOwnProperty.call(sessionCache, String(u)); });
    if (needLoad && sessionsLoading()) return "";
    var rows = filteredSessions();
    if (!rows.length) {
      return '<div class="g-empty">' + (gSessQuery.trim() ? "没有找到匹配的本地对话，换个关键词试试" : "所选账号下暂时没有本地对话") + "</div>";
    }
    var sel = {};
    gDraft.sessionIds.forEach(function (id) { sel[String(id)] = true; });
    var max = 200;
    return rows.slice(0, max).map(function (s) {
      var sid = String(s.id);
      var on = !!sel[sid];
      return '<button type="button" class="g-sess-row' + (on ? " on" : "") + '" data-gsess="' + esc(sid) + '" aria-pressed="' + (on ? "true" : "false") + '">' +
        '<span class="g-sess-check">' + (on ? "✓" : "") + "</span>" +
        '<span class="g-sess-main"><span class="g-sess-title">' + esc(s.title || "未命名对话") + "</span>" +
          '<span class="g-sess-meta">' + esc(s.space || "未归入空间") + " · 来自 " + esc(accountLabel(s._uid)) + "</span></span>" +
      "</button>";
    }).join("") + (rows.length > max ? '<div class="g-empty">匹配较多，仅显示前 ' + max + ' 条，输入关键词可精确查找</div>' : "");
  }

  function refreshSpaceArea() {
    var el = document.getElementById("gSpaceArea");
    if (el) el.innerHTML = spaceAreaInnerHtml();
    updateSummaryText();
  }

  function refreshManualListArea() {
    var st = document.getElementById("gSessStatus");
    if (st) st.innerHTML = sessStatusHtml();
    var list = document.getElementById("gSessList");
    if (list) list.innerHTML = sessListInnerHtml();
    var cnt = document.getElementById("gSessPickedCount");
    if (cnt) cnt.textContent = "已选 " + gDraft.sessionIds.length + " 篇";
    updateSummaryText();
  }

  function summaryText() {
    if (!gDraft) return "";
    var n = gDraft.acctUids.length;
    if (gDraft.scopeMode === "none") return "小结：暂不自动共享，各账号对话保持独立；只保存下面的日常小开关。";
    if (gDraft.scopeMode === "all") {
      return "小结：全部 " + n + " 个账号一起共享全部本地对话；内容一样的自动跳过，不会重复。";
    }
    var cm = gDraft.contentMode;
    var scopeTxt = "全部本地对话";
    if (cm === "spaces") scopeTxt = gDraft.spaces.length ? ("空间：" + gDraft.spaces.join("、")) : ("按空间挑选（还没勾选空间）");
    else if (cm === "manual") scopeTxt = "手动挑选了 " + gDraft.sessionIds.length + " 篇对话";
    return "小结：已选 " + n + " 个账号 · " + scopeTxt;
  }

  function updateSummaryText() {
    var el = document.getElementById("gSummaryText");
    if (el) el.textContent = summaryText();
    var ac = document.getElementById("gAcctCount");
    if (ac) ac.textContent = "已选 " + gDraft.acctUids.length + " 个（至少 2 个）";
    var navBtn = document.getElementById("gBtnNext");
    if (navBtn && guideStep === 1) navBtn.textContent = gDraft.scopeMode === "none" ? "下一步" : "下一步：看自动配置方案 →";
  }

  function step2Html() {
    var none = gDraft.scopeMode === "none";
    var g = gDraft;
    return '<div class="g-root" data-gstep="2">' +
      '<h3 class="st-g-title">系统帮你自动配好这些</h3>' +
      '<p class="st-g-sub">下面都会自动建规则并执行，不用你自己去分组页一项项填。复制副本方式：原对话保留，目标多一份。</p>' +
      (none ? '<div class="g-note-banner">保持各号独立，仅设默认复制副本与简洁模式（下方选项不会打扰你的现有账号）。</div>' : "") +
      '<div class="g-two-col">' +
        '<div class="g-col-left">' +
          '<div class="g-card-sec"><h4 class="g-card-title">自动跟随方式</h4><div class="st-card g-opt-card">' +
            gSwitchRow("gOptFollowSwitch", "切号时自动带上", "手动切换到圈里的账号时，自动把共享对话带过去", g.followSwitch) +
            gSwitchRow("gOptFollowRelay", "积分接力时带上", "积分不够自动接力换号时，也保持对话连续", g.followRelay) +
            gSwitchRow("gOptInitialFill", "现在先补齐一次差异", "把共享范围内各号缺少的对话先复制补齐", g.initialFill) +
          "</div></div>" +
          '<div class="g-card-sec"><h4 class="g-card-title">遇到细节怎么处理</h4><div class="g-sel-list">' +
            '<div class="g-field"><div class="g-field-label">两边对话内容不同时</div><div class="g-sel-wrap">' +
              '<select class="select" id="gConflictSel">' +
                '<option value="keep_both"' + (g.keepBoth ? " selected" : "") + '>内容一样自动跳过，不一样两边保留（省心推荐）</option>' +
                '<option value="pause"' + (!g.keepBoth ? " selected" : "") + '>先暂停问我，切号前提示</option>' +
              "</select></div></div>" +
            '<div class="g-field"><div class="g-field-label">以后新绑定的账号</div><div class="g-sel-wrap">' +
              '<select class="select" id="gNewAcctPolicySel">' +
                '<option value="ask"' + (g.newAccountPolicy === "ask" ? " selected" : "") + '>每次提醒我，一键同步策略（推荐）</option>' +
                '<option value="auto"' + (g.newAccountPolicy === "auto" ? " selected" : "") + '>新号自动加入共享圈并补齐</option>' +
                '<option value="none"' + (g.newAccountPolicy === "none" ? " selected" : "") + '>新号保持独立</option>' +
              "</select></div></div>" +
          "</div></div>" +
        "</div>" +
        '<div class="g-col-right">' +
          '<div class="g-card-sec"><h4 class="g-card-title">补齐后各号变化预览</h4>' +
          '<div class="g-preview-card">' +
            '<div class="g-preview-total" id="gPreviewTotal">正在估算补齐数量…</div>' +
            '<div class="g-preview-list" id="gPreviewList"></div>' +
            '<p class="g-preview-note">复制副本（原对话保留）、圈外账号不带也不抓。完成后顶部会显示实际补齐篇数。</p>' +
          "</div></div>" +
        "</div>" +
      "</div></div>";
  }

  function previewScopeItems() {
    var pool = getMergedSessions(gDraft.acctUids);
    if (gDraft.scopeMode === "custom") {
      if (gDraft.contentMode === "spaces") {
        var spSel = {};
        gDraft.spaces.forEach(function (s) { spSel[s] = true; });
        pool = pool.filter(function (s) { return spSel[String(s.space || "未归入空间")]; });
      } else if (gDraft.contentMode === "manual") {
        var sidSel = {};
        gDraft.sessionIds.forEach(function (id) { sidSel[String(id)] = true; });
        pool = pool.filter(function (s) { return sidSel[String(s.id)]; });
      }
    }
    return pool;
  }

  function renderPreviewOnly() {
    var totalEl = document.getElementById("gPreviewTotal");
    var listEl = document.getElementById("gPreviewList");
    if (!totalEl || !listEl || !gDraft) return;
    if (gDraft.scopeMode === "none") {
      guidePreviewSeq++;
      totalEl.textContent = "本次保持各号独立，不复制对话";
      listEl.innerHTML = '<div class="g-preview-row"><span>各账号原有对话保持原样</span></div>';
      return;
    }

    function setPreviewHtml(headTxt, html) {
      var tEl = document.getElementById("gPreviewTotal");
      var lEl = document.getElementById("gPreviewList");
      if (tEl) tEl.textContent = headTxt;
      if (lEl) lEl.innerHTML = html;
    }

    var payload = {
      action: "share_setup_preview",
      settings: {
        scope_mode: gDraft.scopeMode,
        account_uids: gDraft.acctUids.slice(),
        content_mode: gDraft.contentMode,
        spaces: gDraft.spaces.slice(),
        session_ids: gDraft.sessionIds.slice(),
        initial_fill: !!gDraft.initialFill
      }
    };
    var key = JSON.stringify(payload.settings);
    if (key === lastPreviewKey && lastPreviewData) {
      paintPreview(lastPreviewData);
      return;
    }
    setPreviewHtml("正在按去重后的对话估算各号缺口…", '<div class="g-preview-row"><span class="g-muted">读取中…</span></div>');
    var b = bridge();
    if (!b || typeof b.postAction !== "function") {
      setPreviewHtml("本地服务未连接，暂时无法估算", '<div class="g-preview-row"><span>不影响下一步配置</span></div>');
      return;
    }
    var seq = ++guidePreviewSeq;
    Promise.resolve(b.postAction(payload)).then(function (d) {
      if (seq !== guidePreviewSeq) return;
      if (!d || !d.ok) {
        var msg = (d && d.error && d.error.message) ? d.error.message : "请稍后重试";
        setPreviewHtml("预估数量暂时没读出来", '<div class="g-preview-row"><span class="g-muted">' + esc(msg) + '</span></div>');
        return;
      }
      lastPreviewKey = key;
      lastPreviewData = d;
      paintPreview(d);
    }, function () {
      if (seq !== guidePreviewSeq) return;
      setPreviewHtml("网络异常，暂时没估算出来", '<div class="g-preview-row"><span class="g-muted">不影响下一步配置</span></div>');
    });
  }

  function paintPreview(d) {
    var tEl = document.getElementById("gPreviewTotal");
    var lEl = document.getElementById("gPreviewList");
    if (!tEl || !lEl || !d || !d.ok || !gDraft) return;
    var poolTotal = Number(d.pool_total || 0);
    var rows = Array.isArray(d.rows) ? d.rows : [];
    var missTotal = Number(d.missing_total || 0);
    var plannedTotal = Number(d.planned_copies_total || 0);
    var fillOn = !!gDraft.initialFill;

    var headTxt;
    if (!gDraft.acctUids.length) {
      headTxt = "还没选参与共享的账号";
    } else if (poolTotal === 0) {
      headTxt = d.scope_desc ? ("当前范围：" + d.scope_desc + " · 可共享对话 0 篇") : "当前范围可共享对话 0 篇";
    } else if (fillOn) {
      headTxt = plannedTotal > 0
        ? ("共享范围 " + poolTotal + " 篇 · 本次预计新补 " + plannedTotal + " 篇副本")
        : ("共享范围 " + poolTotal + " 篇 · 各号已齐，无需新补");
    } else {
      headTxt = missTotal > 0
        ? ("共享范围 " + poolTotal + " 篇 · 还缺 " + missTotal + " 篇（本次不先补齐）")
        : ("共享范围 " + poolTotal + " 篇 · 各号已齐");
    }

    var html = rows.map(function (r) {
      var have = Number(r.have || 0), missing = Number(r.missing || 0), planned = Number(r.planned || missing);
      var stateHtml = "";
      if (poolTotal === 0) stateHtml = '<span class="g-muted">—</span>';
      else if (missing === 0) stateHtml = '<span class="g-preview-ok">已齐</span>';
      else if (fillOn) stateHtml = '<span>本次新补 <b>' + planned + '</b> 篇</span>';
      else stateHtml = '<span>缺 ' + missing + ' 篇 · 暂不先补</span>';
      return '<div class="g-preview-row is-compact">' +
        '<span class="g-preview-name">' + esc(r.label || accountLabel(r.uid)) + '</span>' +
        '<span class="g-preview-nums">已有 ' + have + '/' + poolTotal + ' 篇 · ' + stateHtml + '</span>' +
        '</div>';
    }).join("");
    tEl.textContent = headTxt;
    lEl.innerHTML = html || '<div class="g-preview-row"><span>还没有选中账号</span></div>';
  }

  function step3Html() {
    var g = gDraft;
    var presets = ["06:30", "08:00", "08:30", "09:00", "09:30", "12:00"];
    var t = validTime(g.travel_time);
    if (presets.indexOf(t) < 0) presets.push(t);
    var timeOpts = presets.map(function (p) {
      return '<option value="' + p + '"' + (p === t ? " selected" : "") + '>' + p + "</option>";
    }).join("");
    var laneVal = validLaneMin(g.lane_protect_minutes);
    var lanePresets = [15, 30, 60];
    if (lanePresets.indexOf(laneVal) < 0) { lanePresets.push(laneVal); lanePresets.sort(function (a, b) { return a - b; }); }
    var laneOpts = lanePresets.map(function (m) {
      return '<option value="' + m + '"' + (m === laneVal ? " selected" : "") + '>' + m + " 分钟" + (m === 30 ? "（默认）" : "") + "</option>";
    }).join("");
    return '<div class="g-root" data-gstep="3">' +
      '<h3 class="st-g-title">日常小开关（可保持默认）</h3>' +
      '<p class="st-g-sub">顺手把每天自动签到、派猫和切号保护一起设好，点「完成」后一次性生效。</p>' +
      '<div class="st-card">' +
        gSwitchRow("gHabitCheckin", "每天自动签到", "后台自动帮你签到领积分，仍可随时手动签到", g.auto_checkin) +
        gSwitchRow("gHabitTravel", "每天自动派猫猫旅行", "自动派猫出门并在到期后帮你领回奖励", g.travel_auto_enabled) +
        '<div class="st-row"><div class="st-row-txt"><div class="st-row-title">每天执行时间</div>' +
          '<div class="st-row-desc">签到与派猫的默认执行时间</div></div>' +
          '<div class="g-sel-fixed"><select class="select" id="gHabitTime">' + timeOpts + "</select></div></div>" +
        gSwitchRow("gHabitTech", "显示技术细节（L-编号 / 哈希值）", "不勾选就是简洁模式，只看标题、内容和状态", g.mg_show_tech) +
        '<div class="st-row"><div class="st-row-txt"><div class="st-row-title">临时切号保护时长</div>' +
          '<div class="st-row-desc">手动切到非默认顺位的账号后，这段时间内自动值守不抢切、积分接力顺延到别的号</div></div>' +
          '<div class="g-sel-fixed"><select class="select" id="gLaneMin">' + laneOpts + "</select></div></div>" +
      "</div>" +
      '<div class="g-finish-tip">点「完成」后会自动配好共享规则并跳到「对话迁移」页，你能直接看到共享结果。</div>' +
    "</div>";
  }

  function onGuideClick(e) {
    if (!e.target || !e.target.closest) return;
    var t = e.target;

    if (t.closest("#gBtnSnooze")) { snoozeGuide(); return; }
    if (guideBusy) return;

    var intent = t.closest("[data-gintent]");
    if (intent) {
      var mode = intent.getAttribute("data-gintent");
      gDraft.scopeMode = mode;
      if (mode === "all") {
        gDraft.acctUids = allAccountUids();
        if (!gDraft.acctUids.length) gDraft.acctUids = gDraft.acctUids.slice();
        gDraft.contentMode = "all";
      }
      renderGuideStep();
      return;
    }

    var rem = t.closest("[data-gremoveacct]");
    if (rem) {
      var ru = rem.getAttribute("data-gremoveacct");
      gDraft.acctUids = gDraft.acctUids.filter(function (u) { return String(u) !== String(ru); });
      gDraft.scopeMode = "custom";
      renderGuideStep();
      return;
    }

    var acct = t.closest("[data-gacct]");
    if (acct) {
      var uid = acct.getAttribute("data-gacct");
      var idx = gDraft.acctUids.indexOf(uid);
      if (idx >= 0) gDraft.acctUids.splice(idx, 1);
      else gDraft.acctUids.push(uid);
      acct.classList.toggle("on", idx < 0);
      acct.setAttribute("aria-pressed", idx < 0 ? "true" : "false");
      var ck = acct.querySelector(".g-acct-check");
      if (ck) ck.textContent = idx < 0 ? "✓" : "";
      updateSummaryText();
      if (gDraft.contentMode !== "all") {
        ensureSessionsLoaded(gDraft.acctUids);
        if (gDraft.contentMode === "spaces") refreshSpaceArea();
        else refreshManualListArea();
      }
      return;
    }

    var cm = t.closest("[data-gcontent]");
    if (cm) {
      gDraft.contentMode = cm.getAttribute("data-gcontent");
      var segBtns = document.querySelectorAll("#gContentSeg [data-gcontent]");
      for (var i = 0; i < segBtns.length; i++) {
        var on = segBtns[i] === cm;
        segBtns[i].classList.toggle("on", on);
        segBtns[i].setAttribute("aria-pressed", on ? "true" : "false");
      }
      var det = document.getElementById("gContentDetail");
      if (det) det.innerHTML = contentDetailHtml();
      updateSummaryText();
      if (gDraft.contentMode !== "all") ensureSessionsLoaded(gDraft.acctUids);
      return;
    }

    var sp = t.closest("[data-gspace]");
    if (sp) {
      var spName = sp.getAttribute("data-gspace");
      var si = gDraft.spaces.indexOf(spName);
      if (si >= 0) gDraft.spaces.splice(si, 1);
      else gDraft.spaces.push(spName);
      sp.classList.toggle("on", si < 0);
      sp.setAttribute("aria-pressed", si < 0 ? "true" : "false");
      updateSummaryText();
      return;
    }

    var row = t.closest("[data-gsess]");
    if (row) {
      var sid = row.getAttribute("data-gsess");
      var ri = gDraft.sessionIds.indexOf(sid);
      if (ri >= 0) gDraft.sessionIds.splice(ri, 1);
      else gDraft.sessionIds.push(sid);
      row.classList.toggle("on", ri < 0);
      row.setAttribute("aria-pressed", ri < 0 ? "true" : "false");
      var rck = row.querySelector(".g-sess-check");
      if (rck) rck.textContent = ri < 0 ? "✓" : "";
      var cnt = document.getElementById("gSessPickedCount");
      if (cnt) cnt.textContent = "已选 " + gDraft.sessionIds.length + " 篇";
      updateSummaryText();
      return;
    }

    var actEl = t.closest("[data-gact]");
    if (!actEl) return;
    var act = actEl.getAttribute("data-gact");
    if (act === "next") {
      if (guideStep === 1) {
        if (gDraft.scopeMode !== "none" && gDraft.acctUids.length < 2) {
          toast("至少选 2 个账号才能自动共享；也可以选「先不自动共享」", "warn");
          return;
        }
        readGuideStepDom();
        guideStep = 2;
        renderGuideStep();
      } else if (guideStep === 2) {
        readGuideStepDom();
        guideStep = 3;
        renderGuideStep();
      }
    } else if (act === "prev") {
      readGuideStepDom();
      guideStep = Math.max(1, guideStep - 1);
      renderGuideStep();
    } else if (act === "snooze") {
      snoozeGuide();
    } else if (act === "retry-sessions") {
      var failed = [];
      for (var k in sessionErrors) if (sessionErrors[k]) failed.push(k);
      sessionErrors = {};
      ensureSessionsLoaded(failed.length ? failed : gDraft.acctUids, true).then(function () {
        onSessionsReady();
      });
      if (guideStep === 1) {
        if (gDraft.contentMode === "spaces") refreshSpaceArea();
        else refreshManualListArea();
      }
    } else if (act === "finish") {
      finishGuide();
    }
  }

  function onGuideInput(e) {
    var t = e.target;
    if (t && t.id === "gSessSearch") {
      gSessQuery = t.value || "";
      refreshManualListArea();
    }
  }

  function readGuideStepDom() {
    if (!gDraft) return;
    function checked(id, cur) { var el = document.getElementById(id); return el ? !!el.checked : cur; }
    function val(id, cur) { var el = document.getElementById(id); return el ? el.value : cur; }
    if (guideStep === 2 || document.getElementById("gConflictSel")) {
      gDraft.followSwitch = checked("gOptFollowSwitch", gDraft.followSwitch);
      gDraft.followRelay = checked("gOptFollowRelay", gDraft.followRelay);
      gDraft.initialFill = checked("gOptInitialFill", gDraft.initialFill);
      gDraft.keepBoth = val("gConflictSel", gDraft.keepBoth ? "keep_both" : "pause") === "keep_both";
      gDraft.newAccountPolicy = validPolicy(val("gNewAcctPolicySel", gDraft.newAccountPolicy));
    }
    if (guideStep === 3 || document.getElementById("gHabitTime")) {
      gDraft.auto_checkin = checked("gHabitCheckin", gDraft.auto_checkin);
      gDraft.travel_auto_enabled = checked("gHabitTravel", gDraft.travel_auto_enabled);
      gDraft.travel_time = validTime(val("gHabitTime", gDraft.travel_time));
      gDraft.mg_show_tech = checked("gHabitTech", gDraft.mg_show_tech);
      gDraft.lane_protect_minutes = validLaneMin(val("gLaneMin", gDraft.lane_protect_minutes));
    }
  }

  function onGuideChange(e) {
    if (!gDraft || !e.target) return;
    var id = e.target.id;
    readGuideStepDom();
    if (id === "gOptInitialFill" || id === "gOptFollowSwitch" || id === "gOptFollowRelay" || id === "gConflictSel") {
      renderPreviewOnly();
    }
  }

  function openGuide(force, opts) {
    buildGuideDom();
    closeSettings();
    sessionCache = {};
    sessionInflight = {};
    sessionErrors = {};
    gSessQuery = "";
    guideClosedLocally = false;
    guideReturnTo = (opts && opts.returnTo === "titles") ? "titles" : "";
    gDraft = initGuideDraft();
    if (opts && (opts.preferIntent === "all" || opts.preferIntent === "custom" || opts.preferIntent === "none")) {
      gDraft.scopeMode = opts.preferIntent;
      if (opts.preferIntent === "all") {
        gDraft.acctUids = allAccountUids();
        gDraft.contentMode = "all";
      }
    }
    lastPreviewKey = "";
    lastPreviewData = null;
    guideStep = 1;
    guideBusy = false;
    renderGuideStep();
    document.getElementById("stGuideMask").hidden = false;
  }

  function closeGuide() {
    if (!guideBuilt) return;
    guideClosedLocally = true;
    document.getElementById("stGuideMask").hidden = true;
    guideBusy = false;
    guideReturnTo = "";
    try { window.dispatchEvent(new CustomEvent("wbt:share-guide-closed")); } catch (e) {}
  }

  function isGuideOpen() {
    if (!guideBuilt) return false;
    var m = document.getElementById("stGuideMask");
    return !!(m && !m.hidden);
  }

  function rememberCfgFlag(key, val) {
    var cur = getRawConfig() || {};
    var merged = {};
    for (var k in cur) if (Object.prototype.hasOwnProperty.call(cur, k)) merged[k] = cur[k];
    merged[key] = val;
    localCfgCache = merged;
    try {
      var b = bridge();
      if (b && typeof b.getState === "function") {
        var st = b.getState();
        if (st && st.data && st.data.config) st.data.config[key] = val;
      }
    } catch (e) {}
  }

  function snoozeGuide() {
    if (guideBusy || !isGuideOpen()) return;
    guideBusy = true;
    var btn = document.getElementById("gBtnSnooze");
    if (btn) btn.disabled = true;
    var b = bridge();
    function finishLocal(ok) {
      rememberCfgFlag("guide_snoozed_version", GUIDE_VERSION);
      closeGuide();
      if (ok) toast("好的，这次升级不再自动弹出；需要时可点左下角「设置」重新打开", "ok");
      else toast("已关闭引导（稍后提醒状态暂未同步成功）", "warn");
    }
    if (!b || typeof b.postAction !== "function") {
      finishLocal(false);
      return;
    }
    Promise.resolve(b.postAction({ action: "settings_save", snooze_guide: true })).then(function (r) {
      finishLocal(!!(r && r.ok));
    }, function () {
      finishLocal(false);
    });
  }

  function finishGuide() {
    if (guideBusy || !gDraft) return;
    var retToTitles = (guideReturnTo === "titles");
    readGuideStepDom();
    guideBusy = true;
    var btn = document.getElementById("gBtnFinish");
    if (btn) { btn.disabled = true; btn.textContent = "正在自动配置…"; }
    var payload = {
      action: "share_setup_apply",
      settings: {
        scope_mode: gDraft.scopeMode,
        account_uids: gDraft.acctUids.slice(),
        content_mode: gDraft.contentMode,
        spaces: gDraft.spaces.slice(),
        session_ids: gDraft.sessionIds.slice(),
        follow_switch: !!gDraft.followSwitch,
        follow_relay: !!gDraft.followRelay,
        keep_both: !!gDraft.keepBoth,
        initial_fill: !!gDraft.initialFill,
        new_account_policy: validPolicy(gDraft.newAccountPolicy)
      },
      habits: {
        auto_checkin: !!gDraft.auto_checkin,
        travel_auto_enabled: !!gDraft.travel_auto_enabled,
        travel_time: validTime(gDraft.travel_time),
        mg_show_tech: !!gDraft.mg_show_tech,
        lane_protect_minutes: validLaneMin(gDraft.lane_protect_minutes)
      },
      mark_guide_done: true
    };
    var b = bridge();
    function fail(msg) {
      guideBusy = false;
      if (btn && document.contains(btn)) { btn.disabled = false; btn.textContent = "完成，帮我自动配好"; }
      toast(msg || "配置未保存，请稍后再试", "err");
    }
    if (!b || typeof b.postAction !== "function") {
      fail("本地服务连接未就绪，请稍后再试");
      return;
    }
    Promise.resolve(b.postAction(payload)).then(function (d) {
      if (d && d.ok) {
        closeGuide();
        if (d.config && typeof b.applyMigrationPrefs === "function") {
          try { b.applyMigrationPrefs(d.config, true); } catch (e) {}
        }
        rememberCfgFlag("guide_done_version", GUIDE_VERSION);
        var p = (typeof b.loadState === "function") ? b.loadState({ force: true }) : Promise.resolve();
        var fillErrs = d.setup && d.setup.fill && d.setup.fill.errors && d.setup.fill.errors.length;
        return Promise.resolve(p).catch(function () {}).then(function () {
          if (retToTitles) {
            toast(d.report || "已开启全部账号共享全部对话", fillErrs ? "warn" : "ok");
            try { window.dispatchEvent(new CustomEvent("wbt:share-guide-done")); } catch (e4) {}
            return;
          }
          if (typeof b.setView === "function") { try { b.setView("migration"); } catch (e2) {} }
          toast(d.report || "已按你的共享偏好自动配置完成", fillErrs ? "warn" : "ok");
          if (window.WBTSharePanel && typeof window.WBTSharePanel.refresh === "function") {
            try { window.WBTSharePanel.refresh(); } catch (e3) {}
          }
        });
      }
      fail((d && d.error && d.error.message) || "配置未保存，请稍后再试");
    }, function (err) {
      fail("保存请求没发出去，请稍后再试" + (err && err.message ? "（" + err.message + "）" : ""));
    });
  }

  /* ---------------- 键盘与自动弹出 ---------------- */

  function cselPopOpen() {
    var pops = document.querySelectorAll(".csel-pop");
    for (var i = 0; i < pops.length; i++) {
      if (!pops[i].hidden) return true;
    }
    return false;
  }

  document.addEventListener("keydown", function (e) {
    if (e.key !== "Escape" && e.key !== "Esc") return;
    if (cselPopOpen()) return;
    if (isGuideOpen()) {
      e.preventDefault();
      e.stopImmediatePropagation();
      snoozeGuide();
    } else if (isSettingsOpen()) {
      e.preventDefault();
      e.stopImmediatePropagation();
      closeSettings();
    }
  }, true);

  function otherModalOpen() {
    function shown(id) {
      var el = document.getElementById(id);
      return !!(el && el.classList.contains("show"));
    }
    if (shown("mgModal") || shown("modalMask") || shown("loginMask") || shown("sessMask") || shown("mgModalMask")) return true;
    if (document.querySelector(".modal-mask.show")) return true;
    if (document.querySelector("#mgModalMask.show")) return true;
    var drawer = document.getElementById("mgDrawerMask");
    if (drawer && !drawer.hidden) return true;
    var sp = document.getElementById("spDrawer");
    if (sp && sp.classList.contains("open")) {
      var cs = window.getComputedStyle ? window.getComputedStyle(sp) : null;
      if (!cs || cs.display !== "none") return true;
    }
    var st = document.getElementById("stMask");
    if (st && !st.hidden) return true;
    if (isSettingsOpen() || isGuideOpen()) return true;
    return false;
  }

  function startAutoGuideCheck() {
    if (autoCheckStarted) return;
    autoCheckStarted = true;
    var params = new URLSearchParams(window.location.search);
    if (params.get("guide") === "0" || params.get("noguide") === "1") return;
    var forceParam = params.get("guide") === "1";
    var waited = 0;

    var timer = setInterval(function () {
      waited += 300;
      var cfg = getRawConfig();
      if (!cfg || !Object.keys(cfg).length) {
        if (waited >= 15000) clearInterval(timer);
        return;
      }
      clearInterval(timer);
      if (forceParam) {
        try {
          var u = new URL(window.location.href);
          u.searchParams.delete("guide");
          history.replaceState(null, "", u.pathname + u.search + u.hash);
        } catch (e) {}
        setTimeout(function () {
          if (!otherModalOpen()) openGuide(true);
        }, 500);
        return;
      }
      if (cfg.guide_done_version === GUIDE_VERSION || cfg.guide_snoozed_version === GUIDE_VERSION) return;

      var retries = 0;
      function tryOpen() {
        if (guideClosedLocally || isGuideOpen()) return;
        var nowCfg = getRawConfig();
        if (nowCfg && nowCfg.guide_done_version === GUIDE_VERSION) return;
        if (nowCfg && nowCfg.guide_snoozed_version === GUIDE_VERSION) return;
        if (!otherModalOpen()) {
          openGuide(false);
          return;
        }
        retries++;
        if (retries <= 10) setTimeout(tryOpen, 1000);
      }
      setTimeout(tryOpen, 700);
    }, 300);
  }

  function bindEntry() {
    buildSettingsDom();
    buildGuideDom();
    ensureThemeSubscribed();
    var btn = document.getElementById("openSettingsBtn");
    if (btn && !btn.__stBound) {
      btn.__stBound = true;
      btn.addEventListener("click", function () { openSettings(); });
    }
    bindVerBadgeEntry();
  }

  window.WBTSettings = {
    openSettings: openSettings,
    closeSettings: closeSettings,
    openGuide: openGuide,
    isGuideOpen: isGuideOpen,
    isSettingsOpen: isSettingsOpen,
    renderVerBadge: renderVerBadge,
    jumpToUpdate: jumpToUpdateSettings
  };

  bindEntry();
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () { bindEntry(); startAutoGuideCheck(); });
  } else {
    bindEntry();
    startAutoGuideCheck();
  }
})();
