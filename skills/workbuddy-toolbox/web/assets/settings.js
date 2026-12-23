/* WorkBuddy 工具箱 v1.5.0 设置面板与新手引导 */
(function () {
  "use strict";

  var GUIDE_VERSION = "1.5.0";
  var TABS = [
    { key: "general", label: "通用", sub: "界面主题外观与版本更新检查" },
    { key: "overview", label: "总览", sub: "自动签到、派猫猫等后台任务的开关与时间" },
    { key: "accounts", label: "账号与接力", sub: "账号绑定、切换与积分接力入口" },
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
    ui_hide_client_card: false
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
  var settingsBuilt = false;
  var guideBuilt = false;
  var guideStep = 1;
  var gDraft = null;
  var guideBusy = false;
  var settingsSaving = false;
  var localCfgCache = null;
  var autoCheckStarted = false;
  var themeSubscribed = false;
  var updateState = { loading: false, result: null, error: "" };

  function bridge() { return window.WBTBridge || null; }

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function clone(o) { return JSON.parse(JSON.stringify(o)); }

  function validTime(t) {
    return typeof t === "string" && /^\d{2}:\d{2}$/.test(t) ? t : DEFAULTS.travel_time;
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
    ["mg_filter_local", "mg_follow_switch", "mg_follow_relay", "mg_show_tech", "ui_hide_client_card"].forEach(function (k) {
      out[k] = src[k] !== undefined ? !!src[k] : DEFAULTS[k];
    });
    var ex = (src.mg_extras && typeof src.mg_extras === "object") ? src.mg_extras : {};
    Object.keys(DEFAULTS.mg_extras).forEach(function (ek) {
      out.mg_extras[ek] = ex[ek] !== undefined ? !!ex[ek] : DEFAULTS.mg_extras[ek];
    });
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
    return out;
  }

  function getConfig() {
    var b = bridge();
    if (b && typeof b.getState === "function") {
      try {
        var st = b.getState();
        if (st && st.data && st.data.config) return normalizeCfg(st.data.config);
      } catch (e) {}
    }
    if (localCfgCache) return normalizeCfg(localCfgCache);
    return normalizeCfg(null);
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

  function currentVerText() {
    var st = null, b = bridge();
    try { if (b && typeof b.getState === "function") st = b.getState(); } catch (e) {}
    var v = (st && st.version) || (st && st.data && st.data.version) || "1.5.1";
    v = String(v);
    return v.charAt(0) === "v" ? v : ("v" + v);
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
    if (updateState.error) {
      return '<div class="st-update-box st-update-err"><b>本次检查没有完成</b><p>' + esc(updateState.error) + "</p></div>";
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
    if (r.update_available) {
      return '<div class="st-update-box st-update-new" id="stUpdateResultBox" data-state="update">' +
        '<div class="st-update-title">发现新版本 <span class="st-ver-pill">v' + esc(r.latest_version) + '</span><span class="st-ver-old">当前 v' + esc(r.current_version || r.latest_version) + "</span></div>" +
        commitLine +
        '<div class="st-update-ops">' +
          '<button type="button" class="btn small primary" id="stCopyUpdBtn" data-stact="copy-update-prompt">复制给 AI 帮我更新</button>' +
          '<a class="link-btn" href="' + esc(r.repo_url || "https://github.com/TAROLRO/workbuddy-toolbox") + '" target="_blank" rel="noopener noreferrer">去 GitHub 看看 →</a>' +
        "</div>" +
        '<div class="st-update-tip">点左边按钮复制一段更新说明，粘贴到 WorkBuddy 对话里发送，AI 会帮你下载并装好（不会动你的账号与配置）。</div>' +
      "</div>" +
      '<div class="st-update-time">' + esc(checkedLbl) + "</div>";
    }
    var okTitle = r.local_ahead
      ? ("本机已是最新（当前 v" + esc(r.current_version) + "，比 GitHub 上的 v" + esc(r.latest_version) + " 更新）")
      : ("已是最新版本（v" + esc(r.current_version) + "）");
    return '<div class="st-update-box st-update-ok" id="stUpdateResultBox" data-state="ok">' +
      '<div class="st-update-title">' + okTitle + "</div>" +
      commitLine +
    "</div>" +
    '<div class="st-update-time">' + esc(checkedLbl) + "</div>";
  }

  function refreshUpdateBoxOnly() {
    var box = document.getElementById("stUpdateResult");
    if (box) box.innerHTML = renderUpdateResultHtml();
    var btn = document.getElementById("stCheckUpdateBtn");
    if (btn) {
      btn.disabled = !!updateState.loading;
      btn.textContent = updateState.loading ? "正在检查…" : (updateState.result || updateState.error ? "重新检查" : "检查更新");
    }
    var cv = document.getElementById("stCurVer");
    if (cv && updateState.result && updateState.result.current_version) cv.textContent = "v" + updateState.result.current_version;
  }

  function runCheckUpdate() {
    if (updateState.loading) return;
    var b = bridge();
    if (!b || typeof b.postAction !== "function") {
      toast("本地服务连接未就绪，请稍后重试", "err");
      return;
    }
    updateState.loading = true;
    updateState.error = "";
    refreshUpdateBoxOnly();
    Promise.resolve(b.postAction({ action: "settings_check_update" })).then(function (d) {
      updateState.loading = false;
      if (d && d.ok) {
        updateState.result = d;
        updateState.error = "";
        toast(d.report || "更新检查完成", d.update_available ? "warn" : "ok");
      } else {
        updateState.result = null;
        updateState.error = (d && d.error && d.error.message) || "检查更新失败，请稍后重试";
        toast(updateState.error, "err");
      }
      refreshUpdateBoxOnly();
    }, function (err) {
      updateState.loading = false;
      updateState.result = null;
      updateState.error = "连接本地服务失败：" + String(err && err.message || err || "");
      toast(updateState.error, "err");
      refreshUpdateBoxOnly();
    });
  }

  function buildUpdatePrompt() {
    var r = updateState.result || {};
    var ver = r.latest_version ? ("（版本 v" + r.latest_version + "）") : "";
    return "请帮我把本机 WorkBuddy 工具箱插件更新到 GitHub 最新版" + ver + "（私有仓库 " +
      (r.repo || "TAROLRO/workbuddy-toolbox") + " 的 " + (r.branch || "main") +
      " 分支）。要求：1）先拉取最新提交（推送/拉取时绕过本机失效代理 127.0.0.1:56969 直连 GitHub，用 gh auth git-credential 凭据），核对仓库里的 plugin.json 版本号；" +
      "2）跑官方 validate_plugin.py 与 register_plugin.py 更新本地 marketplace 注册，并同步到插件缓存目录 cache/workbuddy-plugins-local/workbuddy-toolbox/<新版本号>、更新 installed_plugins.json 的 version 与 installPath（保留旧版本目录）；" +
      "3）用 PowerShell 的 Stop-ScheduledTask / Start-ScheduledTask 平滑重启 WorkBuddyToolbox-Web 和 WorkBuddyToolbox-Daemon（不要在 Bash 里运行 schtasks.exe，不要重启 WorkBuddy 桌面客户端），确认 http://127.0.0.1:8765/api/health 返回新版本号。" +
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
    // 防止个别嵌入 WebView 权限弹窗挂起导致按钮一直无反馈：1.5 秒未返回则尝试一次传统复制兜底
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
            '<button type="button" class="link-btn st-guide-link" id="stReGuideBtn">重新打开新手引导</button>' +
            '<button type="button" class="btn st-close-bottom" id="stDoneBtn">关闭</button>' +
          "</div>" +
        "</div>" +
      "</div>";
    document.body.appendChild(mask);

    mask.addEventListener("click", function (e) { if (e.target === mask) closeSettings(); });
    document.getElementById("stCloseX").addEventListener("click", closeSettings);
    document.getElementById("stDoneBtn").addEventListener("click", closeSettings);
    document.getElementById("stReGuideBtn").addEventListener("click", function () {
      closeSettings();
      openGuide(true);
    });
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
      else if (act === "copy-update-prompt") copyUpdatePrompt(actBtn);
      else if (act === "open-overview") { closeSettings(); goView("overview"); }
      else if (act === "open-accounts") { closeSettings(); goView("accounts"); }
      else if (act === "open-insights") { closeSettings(); goView("insights"); }
      else if (act === "reset-migration") {
        readDomIntoDraft(draft, document.getElementById("stContent"));
        var def = clone(DEFAULTS);
        ["mg_default_mode", "mg_filter_local", "mg_extras", "mg_follow_switch", "mg_follow_relay", "mg_show_tech", "ui_hide_client_card"].forEach(function (k) {
          draft[k] = clone(def[k]);
        });
        renderTabContent();
        var hint = document.getElementById("stResetHint");
        if (hint) hint.textContent = "已填入默认值，点「保存设置」生效";
      }
    });
  }

  function goView(view) {
    var b = bridge();
    if (b && typeof b.setView === "function") b.setView(view);
  }

  function switchTab(tabKey) {
    var found = null;
    for (var i = 0; i < TABS.length; i++) if (TABS[i].key === tabKey) found = TABS[i];
    if (!found) tabKey = "general";
    if (draft) readDomIntoDraft(draft, document.getElementById("stContent"));
    currentTab = tabKey;
    lastTab = tabKey;
    renderTabContent();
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
      html =
        '<div class="st-sec"><h4 class="st-sec-title">主题</h4>' +
          '<p class="st-sec-desc">选一下马上换肤，并自动记在这台电脑上。选「跟随系统」时，电脑切换深浅色后这里也会自动跟着变。</p>' +
          themeGroupHtml() +
          '<div class="st-theme-hint" id="stThemeHint">' + esc(themeHintText()) + "</div></div>" +
        '<div class="st-sec"><h4 class="st-sec-title">检查更新</h4>' +
          '<div class="st-card st-update-card">' +
            '<div class="st-update-head">' +
              '<div class="st-update-ver">当前版本 <b id="stCurVer">' + esc(updateState.result && updateState.result.current_version ? ("v" + updateState.result.current_version) : currentVerText()) + '</b></div>' +
              '<div class="st-update-actions">' +
                '<a class="link-btn" href="https://github.com/TAROLRO/workbuddy-toolbox" target="_blank" rel="noopener noreferrer">GitHub 仓库 →</a>' +
                '<button type="button" class="btn primary" id="stCheckUpdateBtn" data-stact="check-update"' + (updateState.loading ? " disabled" : "") + '>' +
                  (updateState.loading ? "正在检查…" : (updateState.result || updateState.error ? "重新检查" : "检查更新")) + "</button>" +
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
      html = '<div class="st-placeholder"><h4 class="st-sec-title">账号与接力</h4>' +
        '<p class="st-sec-desc">绑定账号、切换登录、重新登录授权等常用操作都在「账号与接力」页面完成，这里暂时没有更多要设置的开关。</p>' +
        '<div class="st-link-row"><button type="button" class="link-btn" data-stact="open-accounts">前往账号与接力 →</button></div></div>';
    } else if (currentTab === "insights") {
      html = '<div class="st-placeholder"><h4 class="st-sec-title">上下文洞察</h4>' +
        '<p class="st-sec-desc">对话全文搜索、工作区对话统计和 Token 用量分布都在「上下文洞察」页面查看，这里暂时没有更多要设置的开关。</p>' +
        '<div class="st-link-row"><button type="button" class="link-btn" data-stact="open-insights">前往上下文洞察 →</button></div></div>';
    } else {
      html =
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
            switchHtml("mg_show_tech", "显示技术细节（编号、哈希等）", "默认关闭即简洁模式：列表里不显示 L-编号、hash 值和来源标签，只保留标题、内容和状态", !!draft.mg_show_tech) +
            switchHtml("ui_hide_client_card", "隐藏左下角客户端状态小卡片", "开启后左下角只保留「设置」入口，少一块信息", !!draft.ui_hide_client_card) +
          "</div></div>" +
        '<div class="st-page-foot">' +
          '<div class="st-page-foot-left"><button type="button" class="link-btn" data-stact="reset-migration">恢复本页默认值</button><span class="st-hint" id="stResetHint"></span></div>' +
          '<div class="st-page-foot-right"><button type="button" class="btn primary" data-stact="save" id="stSaveMigrationBtn">保存设置</button></div>' +
        "</div>";
    }
    box.innerHTML = html;
    box.scrollTop = 0;
    var b = bridge();
    if (b && typeof b.enhanceSelectsIn === "function") {
      try { b.enhanceSelectsIn(box); } catch (e) {}
    }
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
          try { b.applyMigrationPrefs(d.config, true); } catch (e) {}
        }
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
  }

  function closeSettings() {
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

  /* ---------------- 新手引导 ---------------- */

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
          '<div class="st-dots"><span class="st-dot"></span><span class="st-dot"></span><span class="st-dot"></span></div>' +
          '<span class="st-step-lbl" id="stGuideStepLbl"></span>' +
        "</div>" +
        '<div class="st-guide-body" id="stGuideBody"></div>' +
        '<div class="st-guide-foot">' +
          '<button type="button" class="link-btn st-snooze-btn" data-gact="snooze">稍后再说</button>' +
          '<div class="st-guide-nav" id="stGuideNav"></div>' +
        "</div>" +
      "</div>";
    document.body.appendChild(mask);

    mask.addEventListener("click", function (e) {
      if (guideBusy || !e.target || !e.target.closest) return;
      var btn = e.target.closest("[data-gact]");
      if (btn) {
        var act = btn.getAttribute("data-gact");
        if (act === "next") {
          readDomIntoDraft(gDraft, document.getElementById("stGuideBody"));
          guideStep = Math.min(3, guideStep + 1);
          renderGuideStep();
        } else if (act === "prev") {
          readDomIntoDraft(gDraft, document.getElementById("stGuideBody"));
          guideStep = Math.max(1, guideStep - 1);
          renderGuideStep();
        } else if (act === "snooze") {
          snoozeGuide();
        } else if (act === "finish") {
          finishGuide();
        }
        return;
      }
      var card = e.target.closest(".st-mode-card");
      if (card) handleGuideModeCard(card);
    });
  }

  function handleGuideModeCard(card) {
    if (!gDraft) return;
    var grp = card.parentNode;
    var mode = card.getAttribute("data-mode");
    if (grp.getAttribute("data-stkey") === "mg_default_mode") gDraft.mg_default_mode = mode === "move" ? "move" : "copy";
    var cards = grp.querySelectorAll(".st-mode-card");
    for (var i = 0; i < cards.length; i++) {
      var on = cards[i] === card;
      cards[i].classList.toggle("is-active", on);
      cards[i].setAttribute("aria-checked", on ? "true" : "false");
    }
  }

  function renderGuideStep() {
    var dots = document.querySelectorAll("#stGuideMask .st-dot");
    for (var i = 0; i < dots.length; i++) dots[i].classList.toggle("is-on", (i + 1) === guideStep);
    document.getElementById("stGuideStepLbl").textContent = "第 " + guideStep + " 步 / 共 3 步";

    var body = document.getElementById("stGuideBody");
    var html = "";
    if (guideStep === 1) {
      html = '<h3 class="st-g-title">欢迎使用工具箱</h3>' +
        '<p class="st-g-sub">花 30 秒按你的习惯简单配置一下，之后界面会自动隐藏你用不到的信息。以后随时可以点左下角「设置」修改。</p>' +
        '<div class="st-guide-tags">' +
          '<span class="chip">自动签到攒积分</span><span class="chip">派猫猫领奖励</span><span class="chip">对话在账号间复制/移动</span>' +
        "</div>" +
        '<div class="st-sec"><h4 class="st-sec-title">你希望每天自动做什么？</h4>' +
          '<div class="st-card">' +
            switchHtml("auto_checkin", "每天自动签到（一键签到）", "每天自动帮你签到领积分，不影响手动签到", gDraft.auto_checkin !== false) +
            switchHtml("travel_auto_enabled", "每天自动派猫猫旅行", "自动派猫猫出门并在到期后领取奖励", gDraft.travel_auto_enabled !== false) +
            '<div class="st-row"><div class="st-row-txt"><div class="st-row-title">默认执行时间</div></div>' +
              '<div class="st-time-wrap"><input type="time" class="input st-time-input" data-stkey="travel_time" value="' + esc(validTime(gDraft.travel_time)) + '" aria-label="默认执行时间">' +
              '<span class="st-time-note">每天这个点自动做上面开启的任务</span></div></div>' +
          "</div></div>";
    } else if (guideStep === 2) {
      html = '<h3 class="st-g-title">对话怎么搬、怎么跟随</h3>' +
        '<div class="st-sec"><h4 class="st-sec-title">平时搬对话更常用哪种方式？</h4>' +
          modeGroupHtml("mg_default_mode", gDraft.mg_default_mode, ["复制副本（推荐）", "原账号保留，最不容易弄丢对话"], ["移动过去", "把对话挪到另一个账号，原账号不再显示"]) +
          '<div class="st-card">' +
            switchHtml("mg_filter_local", "列表里默认只看本地对话（隐藏云端会话）", "云端对话本来就不能复制或移动，隐藏后列表更清爽", !!gDraft.mg_filter_local) +
            switchHtml("mg_follow_switch", "手动切号时，默认带上分组", "切号时自动带上开启了「切号跟随」的分组，弹窗里仍可临时取消", gDraft.mg_follow_switch !== false) +
            switchHtml("mg_follow_relay", "积分接力时，默认带上跟随分组", "积分接力时自动带上开启了「接力跟随」的分组", gDraft.mg_follow_relay !== false) +
          "</div>" +
          '<p class="st-sec-desc" style="margin:10px 0 0">这只是默认值，每次操作前都还能临时改。</p></div>';
    } else {
      html = '<h3 class="st-g-title">最后一点细节，保存就完成了</h3>' +
        '<div class="st-sec"><div class="st-card">' +
          switchHtml("mg_show_tech", "显示技术细节（编号、哈希值等）", "关闭时自动隐藏列表里的 L-编号、hash 值和来源标签，只留好懂的信息", !!gDraft.mg_show_tech) +
          switchHtml("ui_hide_client_card", "隐藏左下角客户端状态小卡片", "开启后左下角只保留「设置」入口，界面更清爽", !!gDraft.ui_hide_client_card) +
        "</div></div>" +
        '<div class="st-sec"><h4 class="st-sec-title">搬对话时默认一起带过去的其他数据</h4>' +
          '<div class="st-card">' + extrasHtml(gDraft.mg_extras) + "</div></div>";
    }
    body.innerHTML = html;

    var nav = document.getElementById("stGuideNav");
    var navHtml = "";
    if (guideStep > 1) navHtml += '<button type="button" class="btn" data-gact="prev">上一步</button>';
    if (guideStep < 3) navHtml += '<button type="button" class="btn primary" data-gact="next">下一步</button>';
    else navHtml += '<button type="button" class="btn primary" data-gact="finish" id="stGuideFinishBtn">完成设置，开始使用</button>';
    nav.innerHTML = navHtml;
  }

  function openGuide(force) {
    buildGuideDom();
    closeSettings();
    gDraft = clone(getConfig());
    guideStep = 1;
    guideBusy = false;
    renderGuideStep();
    document.getElementById("stGuideMask").hidden = false;
  }

  function closeGuide() {
    if (!guideBuilt) return;
    document.getElementById("stGuideMask").hidden = true;
    guideBusy = false;
  }

  function isGuideOpen() {
    if (!guideBuilt) return false;
    var m = document.getElementById("stGuideMask");
    return !!(m && !m.hidden);
  }

  function snoozeGuide() {
    if (guideBusy) return;
    readDomIntoDraft(gDraft, document.getElementById("stGuideBody"));
    guideBusy = true;
    saveSettings(gDraft || {}, { snooze_guide: true }).then(function (res) {
      closeGuide();
      if (res && res.ok) toast("好的，需要时可点左下角「设置」随时配置", "ok");
    });
  }

  function finishGuide() {
    if (guideBusy) return;
    readDomIntoDraft(gDraft, document.getElementById("stGuideBody"));
    guideBusy = true;
    var btn = document.getElementById("stGuideFinishBtn");
    if (btn) { btn.disabled = true; btn.textContent = "正在保存…"; }
    saveSettings(gDraft || {}, { mark_guide_done: true }).then(function (res) {
      if (res && res.ok) {
        closeGuide();
        toast("已按你的偏好配置完成，左下角「设置」可随时修改", "ok");
      } else {
        guideBusy = false;
        if (btn) { btn.disabled = false; btn.textContent = "完成设置，开始使用"; }
      }
    });
  }

  /* ---------------- 键盘与自动弹出 ---------------- */

  document.addEventListener("keydown", function (e) {
    if (e.key !== "Escape" && e.key !== "Esc") return;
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
    if (shown("mgModal") || shown("modalMask") || shown("loginMask") || shown("sessMask")) return true;
    var drawer = document.getElementById("mgDrawerMask");
    if (drawer && !drawer.hidden) return true;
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
      var cfg = null;
      var b = bridge();
      if (b && typeof b.getState === "function") {
        try {
          var st = b.getState();
          if (st && st.data && st.data.config) cfg = st.data.config;
        } catch (e) {}
      }
      if (!cfg) {
        if (waited >= 15000) clearInterval(timer);
        return;
      }
      clearInterval(timer);
      if (forceParam) {
        setTimeout(function () { openGuide(true); }, 500);
        return;
      }
      if (cfg.guide_done_version === GUIDE_VERSION || cfg.guide_snoozed_version === GUIDE_VERSION) return;

      var retries = 0;
      function tryOpen() {
        if (cfg.guide_done_version === GUIDE_VERSION) return;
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
  }

  window.WBTSettings = {
    openSettings: openSettings,
    closeSettings: closeSettings,
    openGuide: openGuide,
    isGuideOpen: isGuideOpen,
    isSettingsOpen: isSettingsOpen
  };

  bindEntry();
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () { bindEntry(); startAutoGuideCheck(); });
  } else {
    bindEntry();
    startAutoGuideCheck();
  }
})();
