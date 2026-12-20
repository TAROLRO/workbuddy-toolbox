(function () {
  "use strict";

  var TOKEN = window.WBT_TOKEN || "";
  var state = {
    data: null, checked: new Set(), busy: false, view: "overview", days: 7, scope: "all",
    query: "", sort: "time", convTab: "top", pendingSelect: "", pendingUid: "", sessionsReq: 0,
    fromUid: "", toName: "", sessions: [], sessionsUid: "", sessionsLoading: false, sessionsError: "",
    reqSeq: 0, watch: null, login: null, loginBusy: false,
    cardMode: "checkin", travel: null, travelAt: 0, travelLoading: false, travelError: "", travelSeq: 0
  };
  var lastLoadedAt = 0;
  var lastInsAt = 0;

  var VIEW_META = {
    overview: { title: "总览", sub: "积分、签到与用量一览" },
    accounts: { title: "账号与接力", sub: "绑定、切换账号，管理积分池与接力顺序" },
    insights: { title: "上下文洞察", sub: "本机全部会话的用量、构成与活动分布" },
    migration: { title: "对话迁移", sub: "把对话连同数据迁移到另一个绑定账号" }
  };

  var EXTRA_LABEL = {
    spaces: "空间归属",
    memory: "长期记忆",
    connectors: "连接器",
    automations: "自动化",
    cloud_mapping: "云端映射"
  };

  function $(s, root) { return (root || document).querySelector(s); }
  function $$(s, root) { return Array.prototype.slice.call((root || document).querySelectorAll(s)); }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function fmtCredit(v) {
    if (v === null || v === undefined || v === "") return "—";
    var n = Number(v);
    if (!isFinite(n)) return "—";
    return Math.abs(n - Math.round(n)) < 1e-6 ? Math.round(n).toLocaleString("en-US") : n.toFixed(2);
  }
  function compact(v) {
    var n = Number(v) || 0, a = Math.abs(n);
    if (a >= 1e8) return (n / 1e8).toFixed(2) + "亿";
    if (a >= 1e4) return (n / 1e4).toFixed(1) + "万";
    if (Math.abs(n - Math.round(n)) < 1e-6) return Math.round(n).toLocaleString("en-US");
    return n.toFixed(2);
  }
  function pad2(x) { return (x < 10 ? "0" : "") + x; }
  function isoOfDate(d) { return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()); }
  function insTodayIso() { return isoOfDate(new Date()); }
  function parseIsoDate(s) {
    var p = String(s || "").split("-");
    if (p.length !== 3) return null;
    var d = new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
    if (isNaN(d.getTime())) return null;
    return d;
  }
  function addDaysIso(iso, n) {
    var d = parseIsoDate(iso);
    if (!d) return iso;
    d.setDate(d.getDate() + n);
    return isoOfDate(d);
  }
  function monthBounds(ym) {
    var p = String(ym || "").split("-");
    var y = Number(p[0]), m = Number(p[1]);
    if (!y || !m) return null;
    var first = y + "-" + pad2(m) + "-01";
    var lastDay = new Date(y, m, 0).getDate();
    return { start: first, end: y + "-" + pad2(m) + "-" + pad2(lastDay) };
  }
  function shortYm(ym) {
    var p = String(ym || "").split("-");
    return p.length === 2 ? p[0] + " 年 " + Number(p[1]) + " 月" : String(ym || "");
  }
  function shiftMonth(ym, delta) {
    var p = String(ym || "").split("-");
    var d = new Date(Number(p[0]), Number(p[1]) - 1 + delta, 1);
    return d.getFullYear() + "-" + pad2(d.getMonth() + 1);
  }
  function weekdayZh(iso) {
    var d = parseIsoDate(iso);
    return d ? "周" + "日一二三四五六".charAt(d.getDay()) : "";
  }
  function clockNow() {
    var d = new Date();
    return pad2(d.getHours()) + ":" + pad2(d.getMinutes()) + ":" + pad2(d.getSeconds());
  }
  // ISO 时间 → 「MM-DD HH:MM」；解析失败时原样截断，绝不显示 Invalid Date
  function fmtWhen(iso) {
    if (!iso) return "";
    var t = Date.parse(iso);
    if (!isFinite(t)) return String(iso).slice(0, 16);
    var d = new Date(t);
    return pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) + " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes());
  }
  function acctState(a) {
    if (!a) return "unchecked";
    if (a.state) return a.state;
    if (a.ok) return "ok";
    return a.error ? "failed" : "unchecked";
  }

  /* ---------- 请求 ---------- */
  function unauthorizedError() {
    var e = new Error("UNAUTHORIZED");
    e.unauthorized = true;
    return e;
  }

  // 服务重启会轮换页面令牌（现已持久化，但旧版本或手动改令牌时仍可能失效）：
  // 401 时重新拉一次首页取新令牌并重试一次，仍失败才交给上层处理。
  function recoverToken() {
    return fetch("/", { cache: "no-store", credentials: "same-origin" }).then(function (r) {
      return r.text();
    }).then(function (html) {
      var m = /WBT_TOKEN\s*=\s*"([^"]*)"/.exec(html);
      if (m && m[1]) {
        TOKEN = m[1];
        window.WBT_TOKEN = TOKEN;
        return true;
      }
      return false;
    }).catch(function () { return false; });
  }

  function rawReq(path, opts) {
    var headers = Object.assign({ "X-WBT-Token": TOKEN }, (opts && opts.headers) || {});
    return fetch(path, Object.assign({}, opts, { headers: headers, cache: "no-store" })).then(function (res) {
      if (res.status === 401) throw unauthorizedError();
      return res.json().catch(function () {
        return { ok: false, error: { code: "BAD_RESPONSE", message: "本地服务响应异常（HTTP " + res.status + "）" } };
      });
    });
  }

  function req(path, opts) {
    return rawReq(path, opts).catch(function (e) {
      if (!e || !e.unauthorized) throw e;
      return recoverToken().then(function (ok) {
        if (!ok) throw e;
        return rawReq(path, opts);
      });
    });
  }

  function msgOf(r) {
    if (!r) return "操作失败";
    if (r.report) return r.report;
    if (r.summary) return r.summary;
    if (r.error && r.error.message) return r.error.message;
    return r.ok === false ? "操作失败" : "操作完成";
  }

  /* ---------- 提示条 ---------- */
  function showToast(text, kind, sticky) {
    var box = $("#toasts");
    var el = document.createElement("div");
    el.className = "toast " + (kind || "ok");
    el.innerHTML = '<span class="t-dot"></span><div class="t-txt"></div><button class="t-x" aria-label="关闭">×</button>';
    $(".t-txt", el).textContent = text;
    $(".t-x", el).addEventListener("click", function () { removeToast(el); });
    box.appendChild(el);
    while (box.children.length > 3) box.removeChild(box.firstChild);
    if (!sticky) setTimeout(function () { removeToast(el); }, kind === "err" ? 12000 : 6500);
    return el;
  }
  function removeToast(el) { if (el && el.parentNode) el.parentNode.removeChild(el); }
  function updateToast(el, text, kind, sticky) {
    if (!el || !el.parentNode) return showToast(text, kind, sticky);
    el.className = "toast " + (kind || "ok");
    $(".t-txt", el).textContent = text;
    if (!sticky) setTimeout(function () { removeToast(el); }, kind === "err" ? 12000 : 6500);
    return el;
  }
  function setBusy(b) { state.busy = b; document.body.classList.toggle("busy", b); }

  /* ---------- 错误横幅（去重，不随轮询刷屏） ---------- */
  var errSig = null;
  function showErrBar(msgs, opts) {
    var bar = $("#errBar");
    if (!bar) return;
    var list = (msgs || []).filter(Boolean);
    if (!list.length) { hideErrBar(); return; }
    var sig = list.join("|");
    if (sig === errSig && !(opts && opts.force)) return;
    errSig = sig;
    $("#errText").textContent = list.join("\n");
    bar.hidden = false;
  }
  function hideErrBar() {
    var bar = $("#errBar");
    if (bar && !bar.hidden) { bar.hidden = true; errSig = null; }
  }

  /* ---------- 确认弹窗 ----------
     opts.danger：危险操作（迁移 / 回滚 / 接力 / 切换账号 / 重启服务 / 移除绑定）。
     危险弹窗的默认焦点落在「取消」上，直接按回车即取消，不会误触执行。 */
  function uiConfirm(text, okText, opts) {
    return new Promise(function (resolve) {
      var danger = !!(opts && opts.danger);
      var mask = $("#modalMask"), ok = $("#modalOk"), cancel = $("#modalCancel");
      $("#modalMsg").textContent = text;
      ok.textContent = okText || "确认";
      mask.setAttribute("data-danger", danger ? "1" : "0");
      mask.classList.add("show");
      function done(v) {
        mask.classList.remove("show");
        ok.removeEventListener("click", onOk);
        cancel.removeEventListener("click", onNo);
        mask.removeEventListener("click", onMask);
        document.removeEventListener("keydown", onKey);
        resolve(v);
      }
      function onOk() { done(true); }
      function onNo() { done(false); }
      function onMask(e) { if (e.target === mask) done(false); }
      function onKey(e) { if (e.key === "Escape") done(false); }
      ok.addEventListener("click", onOk);
      cancel.addEventListener("click", onNo);
      mask.addEventListener("click", onMask);
      document.addEventListener("keydown", onKey);
      (danger ? cancel : ok).focus();
    });
  }

  function doAction(payload, pendingText, afterOk) {
    if (state.busy) return;
    setBusy(true);
    var toast = showToast(pendingText || "处理中…", "info", true);
    req("/api/action", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) })
      .then(function (d) {
        setBusy(false);
        var ok = !!(d && d.ok);
        var partial = !!(d && d.result === "RELAY_PARTIAL");
        var kind = ok ? "ok" : (partial ? "info" : "err");
        if (ok && d.state && d.state !== "ok") kind = "err";
        updateToast(toast, msgOf(d), kind);
        if (d && ok && payload.action === "launch_client") {
          setTimeout(loadState, 2500);
          setTimeout(loadState, 9000);
          return;
        }
        // 接力部分成功（对话已迁移、但切换没排上）也要把迁移结果和切换失败分开交代
        if (d && (ok || partial) && typeof afterOk === "function") {
          afterOk(d);
          if (d.result !== "RESTART_SCHEDULED") loadState();
          return;
        }
        var liveSwitch = payload.action === "switch" && payload.launch !== false;
        if (d && ok && !liveSwitch && d.result !== "RELAY_SCHEDULED" && d.result !== "RESTART_SCHEDULED") return loadState();
      })
      .catch(function (e) {
        setBusy(false);
        if (e && e.unauthorized) return handleUnauthorized();
        updateToast(toast, "无法连接本地服务：" + e, "err");
      });
  }

  var SWITCH_STAGE_FALLBACK = {
    queued: "排队中", closing: "正在关闭客户端", writing: "正在写入登录态",
    launching: "正在启动客户端", verifying: "等待客户端确认登录", done: "已完成", failed: "失败"
  };
  function stageLabel(st) {
    return (st && (st.stage_label || SWITCH_STAGE_FALLBACK[st.stage])) || "排队中";
  }

  // 切换账号后轮询状态：客户端要关闭并重启，面板必须等真正生效后再同步。
  // 进度来自后端的状态机（d.switch_state，按 op_id 匹配）：阶段变化实时更新到前台，
  // 后台报错立刻显示；「取消」只停止前台等待，不代表后台已回滚。
  // 接力时「对话已迁移」与「账号已切换」分开显示，互不掩盖。
  function stopWatch() {
    if (state.watch && state.watch.timer) clearTimeout(state.watch.timer);
    state.watch = null;
  }

  function watchSwitch(name, uid, opId) {
    stopWatch();
    var label = name || "目标账号";
    var tries = 0, max = 150;              // 1.2s 一次，最多约 3 分钟
    var down = 0, lastStage = "", lastHint = "", migrationShown = false;
    var t0 = Date.now();
    var toast = showToast("已排队：正在切换到「" + label + "」…", "info", true);
    var W = { timer: 0, cancelled: false, opId: opId || "" };
    state.watch = W;
    // 提示条上加「停止等待」：只停止轮询，后台流程可能仍在进行
    var oldX = $(".t-x", toast);
    var cancelBtn = document.createElement("button");
    cancelBtn.className = "t-act";
    cancelBtn.type = "button";
    cancelBtn.textContent = "停止等待";
    toast.insertBefore(cancelBtn, oldX || null);
    cancelBtn.addEventListener("click", function () {
      if (W.cancelled) return;
      W.cancelled = true;
      if (W.timer) clearTimeout(W.timer);
      if (state.watch === W) state.watch = null;
      if (cancelBtn.parentNode) cancelBtn.parentNode.removeChild(cancelBtn);
      req("/api/action", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "switch_cancel", op_id: W.opId }) })
        .catch(function () {});
      updateToast(toast, "已停止等待（后台流程可能仍在进行，不会自动回滚）。可点刷新查看当前状态。", "info");
    });

    function nextDelay() { return tries <= 12 ? 1200 : 2000; }
    function finish() {
      if (W.timer) clearTimeout(W.timer);
      if (state.watch === W) state.watch = null;
      if (cancelBtn.parentNode) cancelBtn.parentNode.removeChild(cancelBtn);
    }

    function showMigration(m) {
      if (migrationShown || !m) return;
      migrationShown = true;
      var okM = !!m.ok;
      var text = okM
        ? ("对话已迁移：共 " + (m.count || 0) + " 个" + (m.report ? "（" + m.report + "）" : "") + "；账号切换结果见另一条提示。")
        : "对话迁移未完成，请查看提示与日志。";
      showToast(text, okM ? "ok" : "err", true);
    }

    function tick() {
      if (W.cancelled) return;
      tries++;
      if (tries > max) {
        finish();
        updateToast(toast, down > 0
          ? "切换到「" + label + "」后本地服务未恢复，页面无法确认结果。请手动刷新页面；若仍异常，请查看 switch.log。"
          : "已等待约 3 分钟，仍未收到「" + label + "」的切换完成信号。请手动刷新页面确认。", "err", true);
        return;
      }
      req("/api/state?days=" + encodeURIComponent(state.days)).then(function (d) {
        if (W.cancelled) return;
        if (!d || !d.ok) { W.timer = setTimeout(tick, nextDelay()); return; }
        down = 0;
        if (state.view === "overview" || state.view === "accounts") {
          state.data = d;
          render(d);
          var lbl = $("#syncLbl");
          if (lbl) lbl.textContent = "更新于 " + clockNow();
          lastLoadedAt = Date.now();
        }
        var st = d.switch_state || null;
        var mine = st && (!W.opId || String(st.id) === String(W.opId));
        if (mine) {
          W.opId = st.id || W.opId;
          if (st.kind === "relay") showMigration(st.migration);
          var stage = st.stage || "queued";
          if (stage === "failed") {
            finish();
            updateToast(toast, "切换到「" + label + "」失败：" + (st.message || st.code || "未知原因"), "err", true);
            return;
          }
          if (stage === "done") {
            finish();
            var secs = Math.max(1, Math.round((Date.now() - t0) / 1000));
            if (st.code === "RUNTIME_NOT_FOUND") {
              updateToast(toast, "登录态已写入，但未找到 WorkBuddy 启动器，请手动打开客户端（用时约 " + secs + " 秒）。", "warn", true);
            } else {
              updateToast(toast, "账号已切换到「" + label + "」（用时约 " + secs + " 秒）。", "ok");
            }
            loadState();
            return;
          }
          lastStage = stage;
          updateToast(toast, "正在切换到「" + label + "」→ " + stageLabel(st) + "…", "info", true);
          W.timer = setTimeout(tick, nextDelay());
          return;
        }
        // 没有匹配的操作状态（例如旧版服务或状态文件被清理）：退回按当前登录账号判断
        var cur = (d.account || {}).uid;
        if (uid && String(cur) === String(uid)) {
          finish();
          var secs2 = Math.max(1, Math.round((Date.now() - t0) / 1000));
          updateToast(toast, "账号已切换到「" + label + "」（用时约 " + secs2 + " 秒）。", "ok");
          return;
        }
        var hint = "正在切换到「" + label + "」…等待客户端完成";
        if (hint !== lastHint) { lastHint = hint; updateToast(toast, hint, "info", true); }
        W.timer = setTimeout(tick, nextDelay());
      }).catch(function () {
        if (W.cancelled) return;
        down++;
        if (down === 3) {
          updateToast(toast, "本地服务暂时失联（客户端正在重启）。正在等待恢复…若超过 3 分钟无响应，请手动刷新页面。", "err", true);
        }
        W.timer = setTimeout(tick, nextDelay());
      });
    }
    W.timer = setTimeout(tick, 900);
  }

  /* ---------- OAuth 重新登录（浏览器授权 + 本地轮询核对账号） ---------- */
  function setLoginStatus(text, kind) {
    var el = $("#loginStatus");
    if (!el) return;
    el.textContent = text || "";
    el.className = "login-status" + (kind ? " " + kind : "");
  }
  function stopLogin() {
    if (state.login && state.login.timer) clearTimeout(state.login.timer);
    state.login = null;
  }
  function closeLogin() {
    stopLogin();
    var mask = $("#loginMask");
    if (mask) mask.classList.remove("show");
    state.loginBusy = false;
    var btn = $("#loginCancel");
    if (btn) btn.disabled = false;
  }
  function startLogin(name) {
    if (state.busy || state.loginBusy) return;
    state.loginBusy = true;
    var toast = showToast("正在发起「" + name + "」的重新登录…", "info", true);
    req("/api/action", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "login_start", name: name }) })
      .then(function (d) {
        state.loginBusy = false;
        if (!d || d.ok === false) { updateToast(toast, msgOf(d), "err"); return; }
        removeToast(toast);
        openLoginDialog(d, name);
      })
      .catch(function (e) {
        state.loginBusy = false;
        if (e && e.unauthorized) return handleUnauthorized();
        updateToast(toast, "无法连接本地服务：" + e, "err");
      });
  }
  function openLoginDialog(d, name) {
    stopLogin();
    var mask = $("#loginMask"), link = $("#loginLink"), title = $("#loginTitle"), desc = $("#loginDesc"), cancel = $("#loginCancel");
    var L = { loginId: d.loginId, name: name, timer: 0, startedAt: Date.now() };
    state.login = L;
    var url = d.verificationUri || "";
    title.textContent = "重新登录此账号：" + name;
    desc.textContent = "已向 WorkBuddy 官方申请授权（" + (d.variant_label || "国内版") + "）。请在浏览器打开下方链接并完成登录，授权完成后这里会自动确认账号并更新登录态。";
    link.textContent = url;
    link.href = url;
    $("#loginCopy").onclick = function () {
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(url).then(function () { showToast("授权链接已复制到剪贴板。", "ok"); }, function () { showToast("复制失败，请手动选中链接复制。", "err"); });
        } else { showToast("当前环境不支持自动复制，请手动选中链接复制。", "err"); }
      } catch (e) { showToast("复制失败，请手动选中链接复制。", "err"); }
    };
    cancel.disabled = false;
    cancel.textContent = "取消登录";
    mask.classList.add("show");
    setLoginStatus("等待浏览器授权…（完成后自动确认，请勿关闭此窗口）", "info");
    try { if (url) window.open(url, "_blank", "noopener"); } catch (e) {}
    pollLogin();
    function pollLogin() {
      var cur = state.login;
      if (!cur || cur.loginId !== L.loginId) return;
      if (state.view === "insights" && document.visibilityState === "hidden") { cur.timer = setTimeout(pollLogin, 2500); return; }
      req("/api/action", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "login_poll", loginId: L.loginId }) })
        .then(function (r) {
          var still = state.login;
          if (!still || still.loginId !== L.loginId) return;
          if (!r || r.ok === false) {
            setLoginStatus(msgOf(r || {}), "err");
            var cb = $("#loginCancel"); if (cb) { cb.textContent = "关闭"; cb.disabled = false; }
            return;
          }
          var lr = r.login || {};
          if (lr.completed) {
            if (lr.ok) {
              var acc = lr.account || {};
              var msg = r.report || ("已重新登录「" + (acc.name || name) + "」");
              setLoginStatus(msg, "ok");
              showToast(msg, "ok");
              closeLogin();
              loadState({ force: true });
            } else {
              setLoginStatus(lr.error || "登录失败，请重新发起。", "err");
              var cb2 = $("#loginCancel"); if (cb2) { cb2.textContent = "关闭"; cb2.disabled = false; }
            }
            return;
          }
          var left = Math.max(0, 600 - Math.round((Date.now() - L.startedAt) / 1000));
          setLoginStatus((lr.error || "等待浏览器授权…") + "（剩余约 " + left + " 秒）", "info");
          cur.timer = setTimeout(pollLogin, 1800);
        })
        .catch(function () {
          var still = state.login;
          if (still && still.loginId === L.loginId) still.timer = setTimeout(pollLogin, 3000);
        });
    }
  }
  function cancelLogin() {
    var L = state.login;
    if (!L) { closeLogin(); return; }
    if (L.timer) clearTimeout(L.timer);
    var loginId = L.loginId;
    req("/api/action", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "login_cancel", loginId: loginId }) })
      .catch(function () {});
    closeLogin();
    showToast("已取消这次登录请求。", "info");
  }

  /* ---------- 工具 ---------- */
  function shortUid(uid) { return uid ? String(uid).slice(0, 8) + "…" : ""; }
  function initialOf(name) { return String(name || "W").trim().slice(0, 1).toUpperCase() || "W"; }
  function daysLeft(dateStr) {
    var t = Date.parse(String(dateStr || "").slice(0, 10) + "T23:59:59");
    if (!isFinite(t)) return null;
    return Math.ceil((t - Date.now()) / 86400000);
  }
  function expiryText(dateStr) {
    var d = daysLeft(dateStr);
    if (d === null) return "";
    if (d < 0) return "已过期";
    if (d === 0) return "今天到期";
    return d + " 天后到期";
  }

  /* ---------- 图表 ---------- */
  function lastDays(n) {
    var arr = [], now = new Date();
    for (var i = n - 1; i >= 0; i--) arr.push(new Date(now.getFullYear(), now.getMonth(), now.getDate() - i));
    return arr;
  }
  function dayKey(d) { return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()); }

  var chartSeq = 0;

  // 刻度按可用宽度抽稀，并从最后一天往回锚定，保证「今天」一定有标签且间距均匀
  function chartTicks(n, span, minGap) {
    var step = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(span / minGap))));
    var set = {};
    for (var i = n - 1; i >= 0; i -= step) set[i] = true;
    return set;
  }

  // box: 容器实测像素尺寸；缺省时退回旧版固定画布
  function chartSvg(days, byDay, kind, box) {
    var W = Math.max(180, Math.round((box && box.w) || 380));
    var H = Math.max(130, Math.round((box && box.h) || 168));
    var pl = 2, pr = 2, pt = 22, pb = 24, base = H - pb, plot = Math.max(40, base - pt);
    var dates = lastDays(days), key = kind === "credits" ? "credits_used" : "tokens_total";
    var vals = dates.map(function (d) { return Number((byDay[dayKey(d)] || {})[key] || 0); });
    var maxv = Math.max.apply(null, vals.concat([0])) || 1;
    var span = W - pl - pr;
    var slot = span / dates.length, bw = Math.max(2, Math.min(26, slot * 0.46));
    var showVals = slot >= 34;                       // 柱位够宽才标数值，否则靠悬停标题
    var thin = dates.length > 16 || bw < 7;
    var ticks = chartTicks(dates.length, span, 36);
    var gid = "wbtBarGrad" + (++chartSeq);
    var s = '<svg class="chart-svg" viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none" role="img" aria-label="' + (kind === "credits" ? "积分消耗" : "Token 用量") + '">';
    s += '<defs><linearGradient id="' + gid + '" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="var(--chart-from)"/><stop offset="1" stop-color="var(--chart-to)"/></linearGradient></defs>';
    s += '<line x1="' + pl + '" y1="' + base + '" x2="' + (W - pr) + '" y2="' + base + '" stroke="var(--line)" stroke-width="1"/>';
    vals.forEach(function (v, i) {
      var x = pl + slot * i + (slot - bw) / 2;
      var date = dates[i];
      var label = pad2(date.getMonth() + 1) + "-" + pad2(date.getDate());
      if (v > 0) {
        var h = Math.max(3, (v / maxv) * plot);
        var y = base - h;
        s += '<rect x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + (base - y).toFixed(1) + '" rx="' + (thin ? 2 : 5) + '" fill="url(#' + gid + ')"><title>' + label + "：" + compact(v) + "</title></rect>";
        if (showVals) s += '<text x="' + (x + bw / 2).toFixed(1) + '" y="' + (y - 7).toFixed(1) + '" text-anchor="middle" class="c-val">' + esc(compact(v)) + "</text>";
      } else {
        s += '<rect x="' + x.toFixed(1) + '" y="' + (base - 2) + '" width="' + bw.toFixed(1) + '" height="2" rx="1" fill="var(--bar-zero)"><title>' + label + "：0</title></rect>";
      }
      if (ticks[i]) s += '<text x="' + (pl + slot * i + slot / 2).toFixed(1) + '" y="' + (base + 17) + '" text-anchor="middle" class="c-x">' + label + "</text>";
    });
    return s + "</svg>";
  }

  // 图表画布的实测尺寸（CSS 保证画布不随内容变化，避免 ResizeObserver 回环）
  function chartBoxSize(el) {
    if (!el) return null;
    var w = el.clientWidth, h = el.clientHeight;
    if (!w) return null;
    return { w: w, h: h > 40 ? h : 168 };
  }

  /* ---------- 渲染：顶栏 / 客户端 ---------- */
  function renderTopbar(d) {
    var acc = d.account || {}, c = d.credits || {};
    var nick = acc.nickname || acc.name || "未登录";
    $("#accInit").textContent = initialOf(nick);
    $("#accName").textContent = nick;
    var bits = [];
    if (c.subscription) bits.push(c.subscription);
    if (acc.uid) bits.push("uid " + shortUid(acc.uid));
    $("#accMeta").textContent = bits.join(" · ") || "未获取到登录账号";
  }

  function renderClient(d) {
    var run = !!d.client_running, can = !!d.client_launchable;
    var dot = $("#clientDot");
    dot.className = "status-dot " + (run ? "on" : "off");
    $("#clientState").textContent = run ? "WorkBuddy 运行中" : "WorkBuddy 未运行";
    $("#clientHint").textContent = run ? "切换账号会自动重启客户端" : (can ? "查看与切换账号无需打开客户端" : "未找到 WorkBuddy 启动器");
    var btn = $("#clientLaunchBtn");
    btn.hidden = run || !can;
  }

  /* ---------- 渲染：总览 ---------- */
  function accountItems(d) {
    var items = d.accounts_full || [];
    if (!items.length && d.account) {
      // 兼容旧数据结构：退化为「当前登录账号」单项
      items = [{
        name: d.account.name, uid: d.account.uid, nickname: d.account.nickname,
        active: true, bound: false, ok: !!d.credits, error: (d.errors || [])[0] || null,
        credits: d.credits || null, checkin: d.checkin || null, usage: d.usage || null
      }];
    }
    return items;
  }
  function accountLabel(a) { return (a && (a.nickname || a.name)) || "未知账号"; }

  // 总览默认看「全部账号」的合计数据，也可切到单个账号看明细
  function viewModel(d) {
    var items = accountItems(d);
    var scope = state.scope;
    var cur = null;
    if (scope !== "all") {
      cur = items.filter(function (i) { return i.uid === scope; })[0] || null;
      if (!cur) scope = "all";
    }
    if (scope === "all") {
      var agg = d.aggregate || {};
      var okItems = items.filter(function (i) { return i.ok && i.credits; });
      return {
        scope: "all", label: "全部账号", count: items.length, item: null, items: items,
        credits: { total: agg.total, packages: agg.packages || [], subscription: "" },
        segments: okItems.map(function (i) {
          return { name: accountLabel(i), remain: Number((i.credits || {}).total || 0) };
        }),
        checkin: agg.checkin || null,
        usage: d.usage_all || null
      };
    }
    var c = cur.credits || {};
    // 积分构成：优先用接口的积分类型分组；分组全为 0 时退化为按批次来源，避免总览卡出现空白
    var segs = (c.groups || []).filter(function (g) { return Number(g.remain || 0) > 0; })
      .map(function (g) { return { name: g.name, remain: Number(g.remain || 0) }; });
    if (!segs.length) {
      segs = (c.packages || []).filter(function (p) { return Number(p.remain || 0) > 0; })
        .map(function (p) { return { name: p.name || "积分批次", remain: Number(p.remain || 0) }; });
    }
    return {
      scope: cur.uid, label: accountLabel(cur), count: 1, item: cur, items: items,
      credits: c,
      segments: segs,
      checkin: cur.checkin || null,
      usage: cur.usage || null
    };
  }

  function renderScope(d) {
    var sel = $("#scopeSel");
    var items = accountItems(d);
    if (state.scope !== "all" && !items.some(function (i) { return i.uid === state.scope; })) state.scope = "all";
    if (sel) {
      var html = '<option value="all">全部账号（' + items.length + " 个）</option>" + items.map(function (i) {
        return '<option value="' + esc(i.uid) + '">' + esc(accountLabel(i)) + (i.active ? "（当前登录）" : "") + "</option>";
      }).join("");
      if (sel.getAttribute("data-sig") !== html) { sel.innerHTML = html; sel.setAttribute("data-sig", html); }
      if (document.activeElement !== sel) sel.value = state.scope;
    }
    var v = viewModel(d);
    $$("#scopeLblA").forEach(function (el) { el.textContent = v.label; });
    return v;
  }

  function renderHero(d, v) {
    var c = v.credits || {};
    var hasTotal = c.total !== undefined && c.total !== null;
    $("#creditAmount").textContent = hasTotal ? fmtCredit(c.total) : "—";
    var chip = $("#planChip");
    if (v.scope === "all") chip.textContent = v.count + " 个账号合计";
    else chip.textContent = c.subscription || (hasTotal ? "已登录" : "未获取");

    if (!hasTotal) {
      var errs = d.errors || [];
      $("#creditMeta").textContent = errs.length ? errs[0] : "未获取到积分数据";
    } else if (v.scope === "all") {
      var okN = v.segments.length;
      $("#creditMeta").textContent = okN < v.count
        ? okN + " / " + v.count + " 个账号读取成功，其余读取失败"
        : "已合并 " + v.count + " 个账号的积分余额";
    } else {
      var bits = [];
      if (c.expiring_soon && c.expiring_soon.expire_at) {
        bits.push("最近批次 " + String(c.expiring_soon.expire_at).slice(0, 10) + " 到期（" + expiryText(c.expiring_soon.expire_at) + "）");
      } else {
        bits.push("暂无到期批次");
      }
      $("#creditMeta").textContent = bits.join(" · ");
    }

    // 积分构成：全部账号时按账号分段，单账号时按积分类型分段
    var segs = (v.segments || []).filter(function (s) { return Number(s.remain || 0) > 0; });
    var gbox = $("#heroGroups");
    if (!segs.length) {
      gbox.innerHTML = "";
    } else {
      var sum = segs.reduce(function (a, s) { return a + Number(s.remain || 0); }, 0) || 1;
      var bar = segs.map(function (s, i) {
        var pct = Math.max(0, Number(s.remain || 0) / sum * 100);
        return '<i class="g' + (i % 4 + 1) + '" style="width:' + pct.toFixed(1) + '%" title="' + esc(s.name) + "：" + esc(fmtCredit(s.remain)) + '"></i>';
      }).join("");
      // 全部账号时用「账号行」展示占比，单账号时保持紧凑图例
      if (v.scope === "all") {
        var rows = segs.map(function (s, i) {
          var pct = Math.max(0, Number(s.remain || 0) / sum * 100);
          return '<div class="acct-row"><span class="acct-ic g' + (i % 4 + 1) + '">' + esc(initialOf(s.name)) + "</span>" +
            '<span class="acct-name">' + esc(s.name) + "</span>" +
            '<span class="acct-share">' + pct.toFixed(1) + "%</span>" +
            '<b class="acct-val">' + fmtCredit(s.remain) + "</b></div>";
        }).join("");
        gbox.innerHTML = '<div class="group-bar">' + bar + "</div>" + '<div class="acct-rows">' + rows + "</div>";
      } else {
        var legend = segs.map(function (s) {
          return '<div class="group-item"><span>' + esc(s.name) + "</span><b>" + fmtCredit(s.remain) + "</b></div>";
        }).join("");
        gbox.innerHTML = '<div class="group-bar">' + bar + "</div>" + '<div class="group-legend">' + legend + "</div>";
      }
    }

    // 最近到期提醒：完整批次列表在右侧「积分批次」卡，这里只留最紧迫的一条，避免重复
    var pkgs = (c.packages || []).filter(function (p) { return Number(p.remain || 0) > 0; })
      .sort(function (a, b) { return String(a.expire_at || "9999").localeCompare(String(b.expire_at || "9999")); });
    var box = $("#heroExpiry");
    var next = pkgs[0];
    if (!next) {
      box.innerHTML = "";
      return;
    }
    var dl2 = daysLeft(next.expire_at);
    var urgent = dl2 !== null && dl2 <= 7;
    var expire2 = next.expire_at ? String(next.expire_at).slice(0, 10) : "";
    var who2 = next.account ? '<em class="acct-tag">' + esc(next.account) + "</em>" : "";
    box.innerHTML = '<div class="expiry-item' + (urgent ? " warn" : "") + '">' +
      '<b>' + who2 + esc(next.name || "积分批次") + "</b>" +
      '<span>' + (urgent ? "即将到期 · " : "最近到期 · ") + esc(expire2) + (expire2 ? "（" + esc(expiryText(expire2)) + "）" : "") + "</span></div>";
  }

  function renderCheckin(d, v) {
    var ck = v.checkin || {}, au = d.autostart || {};
    var chip = $("#checkinChip"), st = $("#checkinState"), meta = $("#checkinMeta");
    var btnText = $("#checkinBtnText");
    if (v.scope === "all") {
      var total = ck.total || 0, done = ck.checked || 0, pend = ck.pending || 0;
      if (!total) {
        chip.className = "chip plain"; chip.textContent = "未获取";
        st.textContent = "—";
        meta.textContent = (d.errors && d.errors.length) ? d.errors[0] : "未获取到签到状态";
      } else {
        st.textContent = "已签 " + done + " / " + total;
        chip.className = "chip" + (pend ? " warm" : "");
        chip.textContent = pend ? pend + " 个待签" : (done === total ? "全部完成" : "部分完成");
        var bits = [];
        if (ck.pending_names && ck.pending_names.length) bits.push("待签：" + ck.pending_names.join("、"));
        if (ck.unknown_names && ck.unknown_names.length) bits.push("状态未知：" + ck.unknown_names.join("、"));
        if (ck.streak_days_sum) bits.push("连续天数合计 " + ck.streak_days_sum + " 天");
        meta.textContent = bits.join(" · ") || "全部账号今日已签到";
      }
      if (btnText) btnText.textContent = "一键全部签到";
    } else {
      if (ck.today_checked_in === undefined || ck.today_checked_in === null) {
        chip.className = "chip plain"; chip.textContent = "未获取";
        st.textContent = "—";
        meta.textContent = (v.item && v.item.error) || "未获取到签到状态";
      } else {
        var doneOne = !!ck.today_checked_in;
        st.textContent = doneOne ? "已签到" : "未签到";
        chip.className = "chip" + (doneOne ? "" : " warm");
        chip.textContent = doneOne ? "已完成" : (ck.daily_credit ? "可领 +" + fmtCredit(ck.daily_credit) : "待领取");
        var b2 = [];
        if (ck.streak_days != null) b2.push("连续 " + ck.streak_days + " 天");
        if (ck.total_credits != null) b2.push("累计 " + fmtCredit(ck.total_credits) + " 积分");
        if (!doneOne && ck.daily_credit) b2.push("今日可领 " + fmtCredit(ck.daily_credit) + " 积分");
        meta.textContent = b2.join(" · ") || "—";
      }
      if (btnText) btnText.textContent = (v.item && v.item.bound) ? "签到此账号" : "一键全部签到";
    }

    // 逐账号签到状态（总览始终列出全部账号）
    var list = $("#checkinList");
    if (list) {
      list.innerHTML = (v.items || []).map(function (a) {
        var c2 = a.checkin || {};
        var state, cls;
        if (c2.today_checked_in === true) { state = "今日已签"; cls = ""; }
        else if (c2.today_checked_in === false) { state = "今日未签"; cls = " warm"; }
        else { state = a.error ? "读取失败" : "状态未知"; cls = " plain"; }
        var extra = c2.streak_days != null ? "连续 " + c2.streak_days + " 天" : "";
        var act = (c2.today_checked_in === false && a.bound && a.name)
          ? '<button class="btn small" data-act="checkin_one" data-name="' + esc(a.name) + '">签到</button>' : "";
        return '<div class="ck-row' + (a.active ? " is-active" : "") + '">' +
          '<span class="avatar sm">' + esc(initialOf(accountLabel(a))) + "</span>" +
          '<span class="ck-name">' + esc(accountLabel(a)) + (a.active ? " <em>当前</em>" : "") + "</span>" +
          '<span class="ck-extra">' + esc(extra) + "</span>" +
          '<span class="chip' + cls + '">' + state + "</span>" + act + "</div>";
      }).join("");
    }

    var foot = $("#checkinFoot");
    if (au.installed) {
      foot.textContent = au.backend === "task"
        ? "已开启开机自启：登录后自动签到，并在每日 00:05 再次检查。"
        : (au.daemon_running ? "已开启开机自启：守护进程运行中，每日自动签到。" : "已开启开机自启：下次登录 Windows 后自动签到。");
    } else {
      foot.textContent = "尚未开启开机自启；可在对话中说「安装开机自启签到」，或保持每天手动点一次签到。";
    }
  }

  /* ---------- 派猫猫旅行（手动版，与每日签到共用同一张卡片） ---------- */
  var TRAVEL_LABEL = {
    untraveled: "可派出", traveling: "旅行中", arrived: "可领取",
    finished: "今日已结束", unsupported: "不支持", error: "读取失败"
  };
  var TRAVEL_CLS = {
    untraveled: " warm", traveling: "", arrived: " ok",
    finished: " plain", unsupported: " plain", error: " danger"
  };
  var TRAVEL_FOOT_MANUAL = "手动模式：只在点「派出 / 领取」时操作；可在上方开启「自动派出 + 定时领取」。仅国内版账号支持成长中心。";

  function travelFootText() {
    var ta = state.data && state.data.travel_auto;
    if (ta && ta.enabled) {
      return "自动模式：登录后与每日 " + (ta.time || "08:00") + " 自动签到并派出，到达后约 10 分钟自动领取一次；仅国内版账号支持成长中心。";
    }
    return TRAVEL_FOOT_MANUAL;
  }

  function syncTravelAutoUi() {
    var box = $("#travelAutoBox"), chk = $("#travelAutoChk"), tm = $("#travelAutoTime"), st = $("#travelAutoStatus");
    if (!box || !chk || !tm || !st) return;
    var ta = (state.data && state.data.travel_auto) || null;
    var cfg = (state.data && state.data.config) || {};
    var enabled = ta ? !!ta.enabled : !!cfg.travel_auto;
    var time = (ta && ta.time) || cfg.travel_time || "08:00";
    if (document.activeElement !== chk) chk.checked = enabled;
    if (document.activeElement !== tm) tm.value = time;
    var bits = [];
    bits.push(enabled ? "自动模式已开启：登录后与每日 " + time + " 各触发一次（每日签到 + 派猫猫旅行）" : "自动模式未开启（当前为手动）");
    if (ta && ta.pending && ta.pending.length) {
      bits.push("待领取 " + ta.pending.length + " 个：" + ta.pending.map(function (p) {
        return (p.name || "账号") + " 约 " + (p.claim_time || "—");
      }).join("、"));
    }
    if (ta && ta.run_day) {
      var tr = { startup: "登录后", scheduled: "每日定时", manual: "手动开启", retry: "失败重试" }[ta.last_trigger] || ta.last_trigger || "";
      bits.push("最近一次触发：" + ta.run_day + (tr ? "（" + tr + "）" : "") + (ta.last_summary ? " · " + ta.last_summary : ""));
    }
    if (ta && ta.last_claim && ta.last_claim.at) {
      bits.push("最近领取：" + (ta.last_claim.name || "账号") + " " + (ta.last_claim.report || ""));
    }
    bits.push("到点（到达时间 + 10 分钟）自动领取，一次领完即止、不轮询接口；依赖开机自启守护进程，改动后约 20 秒内生效。");
    st.textContent = bits.join("；");
  }

  function fmtEpoch(sec) {
    var n = Number(sec) || 0;
    if (!n) return "";
    var d = new Date(n * 1000);
    if (isNaN(d.getTime())) return "";
    return pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) + " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes());
  }

  function setCardMode(mode) {
    if (mode !== "travel") mode = "checkin";
    state.cardMode = mode;
    try { localStorage.setItem("wbt-card-mode", mode); } catch (e) {}
    var sel = $("#cardModeSel");
    if (sel && sel.value !== mode) sel.value = mode;
    var eb = $("#dailyEyebrow");
    if (eb) eb.textContent = mode === "travel" ? "派猫猫旅行" : "今日签到";
    var btn = $("#checkinBtn");
    if (btn) btn.setAttribute("data-act", mode === "travel" ? "travel_refresh" : "checkin");
    var taBox = $("#travelAutoBox");
    if (taBox) taBox.hidden = mode !== "travel";
    if (mode === "travel") {
      if (!state.travel && !state.travelLoading) loadTravel();
      else renderTravel();
    } else if (state.data) {
      renderCheckin(state.data, viewModel(state.data));
    }
  }

  function loadTravel(opts) {
    if (state.travelLoading) return;
    if (document.visibilityState === "hidden" && !(opts && opts.force)) return;
    var seq = ++state.travelSeq;
    state.travelLoading = true;
    state.travelError = "";
    if (state.cardMode === "travel") renderTravel();
    return req("/api/travel").then(function (d) {
      if (seq !== state.travelSeq) return;
      state.travelLoading = false;
      if (d && d.ok) {
        state.travel = d;
        state.travelAt = Date.now();
        state.travelError = "";
      } else {
        state.travelError = msgOf(d || { ok: false });
      }
      if (state.cardMode === "travel") renderTravel();
    }).catch(function (e) {
      if (seq !== state.travelSeq) return;
      state.travelLoading = false;
      if (e && e.unauthorized) return handleUnauthorized();
      state.travelError = "无法连接本地服务：" + e;
      if (state.cardMode === "travel") renderTravel();
    });
  }

  function renderTravel() {
    var chip = $("#checkinChip"), st = $("#checkinState"), meta = $("#checkinMeta");
    var btnText = $("#checkinBtnText"), list = $("#checkinList"), foot = $("#checkinFoot");
    if (!chip || !st || !meta || !list) return;
    if (btnText) btnText.textContent = state.travelLoading ? "正在读取…" : "刷新旅行状态";
    syncTravelAutoUi();

    var t = state.travel;
    if (state.travelLoading && !t) {                       // 初始加载态
      chip.className = "chip plain"; chip.textContent = "加载中";
      st.textContent = "—";
      meta.textContent = "正在读取各账号的旅行状态…";
      list.innerHTML = '<div class="ck-row"><span class="ck-name">正在加载…</span></div>';
      if (foot) foot.textContent = "";
      return;
    }
    if (state.travelError) {                               // 失败态
      chip.className = "chip danger"; chip.textContent = "读取失败";
      st.textContent = "—";
      meta.textContent = state.travelError;
      list.innerHTML = '<div class="ck-row"><span class="ck-name">未能读取旅行状态</span>' +
        '<span class="ck-extra"></span><button class="btn small" data-act="travel_refresh">重试</button></div>';
      if (foot) foot.textContent = "";
      return;
    }
    var rows = (t && t.accounts) || [];
    if (!rows.length) {                                    // 空态
      chip.className = "chip plain"; chip.textContent = "暂无账号";
      st.textContent = "—";
      meta.textContent = "还没有可查询的账号";
      list.innerHTML = "";
      if (foot) foot.textContent = travelFootText();
      return;
    }

    var canDepart = 0, canClaim = 0, traveling = 0, finished = 0, bad = 0;
    rows.forEach(function (a) {
      if (a.can_depart) canDepart++;
      if (a.can_claim) canClaim++;
      if (a.label === "traveling") traveling++;
      if (a.label === "finished") finished++;
      if (a.label === "error" || a.label === "unsupported") bad++;
    });
    st.textContent = canClaim ? (canClaim + " 个可领取")
      : (canDepart ? (canDepart + " 个可派出") : (traveling ? "旅行中" : "今日已结束"));
    chip.className = "chip" + (canClaim ? " ok" : (canDepart ? " warm" : " plain"));
    chip.textContent = canClaim ? "有奖励待领" : (canDepart ? "可派出" : (traveling ? "旅行中" : (finished === rows.length ? "全部结束" : "无待办")));
    var bits = [];
    if (canDepart) bits.push("可派出 " + canDepart);
    if (traveling) bits.push("旅行中 " + traveling);
    if (finished) bits.push("今日已结束 " + finished);
    if (bad) bits.push("读取失败/不支持 " + bad);
    bits.push("更新于 " + (t && t.generated_at ? fmtWhen(t.generated_at) : clockNow()));
    meta.textContent = bits.join(" · ");

    list.innerHTML = rows.map(function (a) {
      var label = TRAVEL_LABEL[a.label] || "暂未检查";
      var cls = TRAVEL_CLS[a.label] != null ? TRAVEL_CLS[a.label] : " plain";
      var extra = "";
      if (a.label === "error" || a.label === "unsupported") {
        extra = a.error || "";
      } else {
        var parts = [];
        if (a.location_name) parts.push(a.location_name);
        if (a.label === "traveling" && a.arrive_at) parts.push("预计 " + fmtEpoch(a.arrive_at) + " 到达");
        if (a.label === "arrived" && a.reward_credit != null) parts.push("奖励 " + fmtCredit(a.reward_credit) + " 积分");
        extra = parts.join(" · ");
      }
      var target = a.target != null ? a.target : (a.name || "");
      var act = "";
      if (a.can_depart) act = '<button class="btn small" data-act="travel_depart" data-name="' + esc(target) + '">派出</button>';
      else if (a.can_claim) act = '<button class="btn small primary" data-act="travel_claim" data-name="' + esc(target) + '">领取</button>';
      else if (a.label === "error") act = '<button class="btn small" data-act="travel_refresh">重试</button>';
      return '<div class="ck-row' + (a.active ? " is-active" : "") + '">' +
        '<span class="avatar sm">' + esc(initialOf(a.nickname || a.name || "?")) + "</span>" +
        '<span class="ck-name">' + esc(a.name || a.nickname || "账号") + (a.active ? " <em>当前</em>" : "") + "</span>" +
        '<span class="ck-extra">' + esc(extra) + "</span>" +
        '<span class="chip' + cls + '">' + esc(label) + "</span>" + act + "</div>";
    }).join("");

    if (foot) foot.textContent = travelFootText();
  }

  function renderStats(d, v) {
    var u = v.usage || {}, days = d.days || 7;
    $$("#daysLblA, #daysLblB, #daysLblC, #daysLblD").forEach(function (el) { el.textContent = days; });
    var byDay = u.by_day || [];
    var cSum = 0, tSum = 0;
    byDay.forEach(function (x) { cSum += Number(x.credits_used || 0); tSum += Number(x.tokens_total || 0); });
    $("#sumCredits").textContent = byDay.length ? fmtCredit(cSum) : "—";
    $("#sumCreditsMeta").textContent = byDay.length
      ? (v.scope === "all" ? "全部账号本机对话合计" : "按本机对话记录统计")
      : "暂无本机用量数据";
    $("#sumTokens").textContent = byDay.length ? compact(tSum) : "—";
    $("#sumTokensMeta").textContent = byDay.length ? ((u.totals && u.totals.model_records) || 0) + " 次模型调用" : "暂无本机用量数据";

    var au = d.autostart || {};
    $("#autoVal").textContent = au.installed ? "已开启" : "未开启";
    $("#autoMeta").textContent = au.installed
      ? (au.backend === "task" ? "Windows 计划任务 · 每日 00:05" : (au.daemon_running ? "守护进程运行中 · 登录自启" : "登录 Windows 后自动启动"))
      : "未安装开机自启任务";
    return { cSum: cSum, tSum: tSum };
  }

  function renderCharts(d, v) {
    var u = v.usage || {}, days = d.days || 7;
    var byDayArr = u.by_day || [];
    var cBox = $("#chartCredits"), tBox = $("#chartTokens");
    if (!byDayArr.length) {
      $("#chartCreditsTotal").textContent = "—";
      $("#chartTokensTotal").textContent = "—";
      var empty = '<div class="empty">暂无用量数据。使用 WorkBuddy 对话后，这里会按天展示积分消耗与 Token 用量。</div>';
      cBox.innerHTML = empty;
      tBox.innerHTML = "";
      return;
    }
    var byDay = {};
    byDayArr.forEach(function (x) { byDay[x.date] = x; });
    var cSum = 0, tSum = 0;
    byDayArr.forEach(function (x) { cSum += Number(x.credits_used || 0); tSum += Number(x.tokens_total || 0); });
    $("#chartCreditsTotal").textContent = compact(cSum);
    $("#chartTokensTotal").textContent = compact(tSum);
    var fallback = chartBoxSize(cBox) || { w: 380, h: 168 };
    cBox.innerHTML = chartSvg(days, byDay, "credits", fallback);
    tBox.innerHTML = chartSvg(days, byDay, "tokens", chartBoxSize(tBox) || fallback);
  }

  // 容器尺寸变化时按新宽度重画（刻度密度、柱宽、字号都跟着走）
  var chartRO = null;
  function watchCharts() {
    if (chartRO || !window.ResizeObserver) return;
    var els = [$("#chartCredits"), $("#chartTokens")].filter(Boolean);
    if (!els.length) return;
    var raf = 0;
    chartRO = new ResizeObserver(function () {
      if (raf) cancelAnimationFrame(raf);
      raf = requestAnimationFrame(function () {
        raf = 0;
        if (!state.data || state.view !== "overview") return;
        renderCharts(state.data, viewModel(state.data));
      });
    });
    els.forEach(function (el) { chartRO.observe(el); });
  }

  function pctRing(ratio, size, stroke) {
    var s = size || 58, w = stroke || 6, h = s / 2;
    var r = (s - w) / 2, c = 2 * Math.PI * r;
    var k = Math.max(0, Math.min(1, Number(ratio) || 0));
    return '<svg class="pct-ring" viewBox="0 0 ' + s + " " + s + '" width="' + s + '" height="' + s + '" aria-hidden="true">' +
      '<circle cx="' + h + '" cy="' + h + '" r="' + r + '" style="fill:none;stroke:var(--surface-3);stroke-width:' + w + '"/>' +
      '<circle cx="' + h + '" cy="' + h + '" r="' + r + '" style="fill:none;stroke:var(--brand);stroke-width:' + w +
      ';stroke-linecap:round" stroke-dasharray="' + (k * c).toFixed(2) + " " + c.toFixed(2) +
      '" transform="rotate(-90 ' + h + " " + h + ')"/>' +
      '<text class="pct-ring-t" x="' + h + '" y="' + (h + 4.5) + '" text-anchor="middle">' + Math.round(k * 100) + "%</text></svg>";
  }

  function renderPackages(d, v) {
    var items = ((v.credits || {}).packages || []).slice();
    $("#pkgCount").textContent = items.length + " 个";
    var box = $("#pkgList"), sumBox = $("#pkgSum");
    if (sumBox) sumBox.innerHTML = "";
    if (!items.length) {
      box.className = "pkg-list";
      box.innerHTML = '<div class="empty">暂无有剩余额度的积分批次。<br>每日签到或活动领取后，会在这里显示剩余量与到期时间。</div>';
      return;
    }
    items.sort(function (a, b) { return String(a.expire_at || "9999").localeCompare(String(b.expire_at || "9999")); });
    var shown = items.slice(0, 8);
    // 来源少（≤2）时改用展开式条目 + 底部合计栏，避免卡片内出现大片留白
    var wide = shown.length <= 2;
    box.className = "pkg-list" + (wide ? " wide" : "");
    box.innerHTML = shown.map(function (p) {
      var remain = Number(p.remain || 0), size = Number(p.size || 0);
      var ratio = size > 0 ? Math.max(0, Math.min(1, remain / size)) : 0;
      var dl = daysLeft(p.expire_at);
      var warn = dl !== null && dl <= 7 ? " warn" : "";
      var src = p.source === "free" ? "免费" : (p.source === "paid" ? "付费" : "");
      var who = p.account ? '<em class="acct-tag">' + esc(p.account) + "</em>" : "";
      var body = '<div class="pkg-main">' +
        '<div class="p-top"><span class="pkg-name">' + who + esc(p.name || "积分批次") + '</span><span class="pkg-exp' + warn + '">' +
        (p.expire_at ? esc(String(p.expire_at).slice(0, 10)) + " 到期" : "") + "</span></div>" +
        '<div class="bar"><i style="width:' + (ratio * 100).toFixed(1) + '%"></i></div>' +
        '<div class="pkg-foot"><span>剩余 ' + fmtCredit(remain) + " / " + fmtCredit(size) + " 积分</span>" +
        (src ? '<span class="pkg-src">' + src + "</span>" : "") + "</div></div>";
      return '<div class="pkg-item' + (wide ? " wide" : "") + '">' +
        (wide ? '<div class="pkg-ring">' + pctRing(ratio) + "</div>" : "") + body + "</div>";
    }).join("");

    if (sumBox) {
      var sumRemain = 0, free = 0, paid = 0;
      items.forEach(function (p) {
        sumRemain += Number(p.remain || 0);
        if (p.source === "free") free++;
        else if (p.source === "paid") paid++;
      });
      var first = items[0];
      var d0 = daysLeft(first.expire_at);
      var e0 = first.expire_at ? String(first.expire_at).slice(0, 10) : "";
      var bits = ['<span>合计剩余 <b>' + fmtCredit(sumRemain) + "</b> 积分</span>"];
      if (e0) bits.push("<span>最早 " + esc(e0) + " 到期" + (d0 !== null ? "（剩 " + d0 + " 天）" : "") + "</span>");
      if (free || paid) {
        var srcTxt = free && !paid ? "全部为免费来源" : (paid && !free ? "全部为付费来源" : "免费 " + free + " · 付费 " + paid);
        bits.push("<span>" + srcTxt + "</span>");
      }
      sumBox.innerHTML = bits.join("");
    }
  }

  /* ---------- 渲染：对话（按消耗 / 按最近 合并成一张卡） ---------- */
  function uidByLabel(label) {
    if (!label) return "";
    var items = accountItems(state.data || {});
    var i;
    for (i = 0; i < items.length; i++) {
      var a = items[i];
      if (String(a.nickname || "") === String(label) || String(a.name || "") === String(label)) return a.uid || "";
    }
    var locals = localAccounts();
    for (i = 0; i < locals.length; i++) {
      if (String(locals[i].label || "") === String(label) || String(locals[i].name || "") === String(label)) return locals[i].uid || "";
    }
    return "";
  }

  function convRows(d, v) {
    if (state.convTab === "recent") {
      var curUid = (d.account || {}).uid || "";
      return (d.sessions || []).slice(0, 8).map(function (s) {
        return {
          kind: "recent", sid: s.id || "", uid: s.uid || curUid,
          title: s.title || "(无标题)", account: "",
          tags: s.space ? [s.space] : [],
          val: String(s.updated || "").slice(5, 16), unit: ""
        };
      });
    }
    var u = v.usage || {};
    return (u.top_sessions_by_credits || []).filter(function (x) { return Number(x.credits_used || 0) > 0; })
      .slice(0, 8).map(function (x) {
        return {
          kind: "top", sid: x.session_id || "", uid: uidByLabel(x.account),
          title: x.title || "(无标题)", account: v.scope === "all" ? (x.account || "") : "",
          tags: [], val: fmtCredit(x.credits_used), unit: "积分"
        };
      });
  }

  function renderConversations(d, v) {
    var box = $("#convList");
    if (!box) return;
    $$("#convSeg .seg-btn").forEach(function (b) {
      b.classList.toggle("active", b.getAttribute("data-conv-tab") === state.convTab);
    });
    var recent = state.convTab === "recent";
    var scopeLbl = $("#convScope");
    if (scopeLbl) {
      scopeLbl.textContent = recent
        ? "当前登录账号" + ((d.account || {}).nickname ? " · " + d.account.nickname : "")
        : v.label + " · 最近 " + (d.days || state.days) + " 天 · 本机统计";
    }
    var hint = $("#convHint");
    if (hint) hint.hidden = false;
    var rows = convRows(d, v);
    if (!rows.length) {
      box.innerHTML = '<div class="empty">' + (recent ? "当前账号暂无本地对话。" : "所选时间范围内没有产生积分消耗的本地对话。") + "</div>";
      return;
    }
    box.innerHTML = rows.map(function (r, i) {
      var who = r.account ? '<em class="acct-tag">' + esc(r.account) + "</em>" : "";
      var tags = r.tags.map(function (t) { return '<span class="space-tag">' + esc(t) + "</span>"; }).join("");
      var lead = r.kind === "top" ? '<span class="conv-rank">' + (i + 1) + "</span>" : '<span class="conv-dot"></span>';
      var val = r.unit
        ? '<span class="conv-val">' + esc(r.val) + "<small>" + r.unit + "</small></span>"
        : '<span class="conv-val plain">' + esc(r.val) + "</span>";
      return '<div class="conv-row" role="button" tabindex="0" data-conv-sid="' + esc(r.sid) + '" data-conv-uid="' + esc(r.uid) + '">' +
        lead + '<span class="conv-title">' + who + esc(r.title) + "</span>" + tags + val +
        '<button type="button" class="btn small ghost conv-act" data-conv-act="migrate" data-conv-sid="' + esc(r.sid) +
        '" data-conv-uid="' + esc(r.uid) + '" title="跳到迁移页并预选这条对话">迁移</button></div>';
    }).join("");
  }

  function openInInsights(sid) {
    if (!sid) { showToast("这条记录没有会话编号，无法定位到洞察页。", "err"); return; }
    INS.sid = sid;
    INS.focus = sid;
    try { history.replaceState(null, "", "?view=insights&sid=" + encodeURIComponent(sid)); } catch (e) {}
    setView("insights");
  }

  function openInMigration(sid, uid) {
    state.pendingSelect = sid || "";
    state.pendingUid = uid || "";
    if (uid) state.fromUid = uid;
    var fromSel = $("#migrateFrom");
    if (fromSel && state.fromUid) fromSel.value = state.fromUid;
    renderRouteMeta();
    try {
      history.replaceState(null, "", "?view=migration&from=" + encodeURIComponent(state.fromUid || "") +
        (sid ? "&sel=" + encodeURIComponent(sid) : ""));
    } catch (e) {}
    setView("migration");
    loadSessions(state.fromUid, true);
  }

  function applyPendingSelect() {
    var sid = state.pendingSelect;
    if (!sid) return;
    if (state.sessionsLoading) return;                       // 列表还在加载，等它稳定
    // 列表还没切到目标账号时不消费待预选状态，否则会被上一份（别的账号）列表误判为「找不到」
    if (state.pendingUid && state.sessionsUid && String(state.sessionsUid) !== String(state.pendingUid)) return;
    var all = state.sessions || [];
    if (!all.length) return;
    var hit = null;
    for (var i = 0; i < all.length; i++) if (String(all[i].id) === String(sid)) { hit = all[i]; break; }
    state.pendingSelect = "";
    state.pendingUid = "";
    if (!hit) { showToast("这条对话不在当前来源账号的列表里，已跳到迁移页。", "info"); return; }
    state.checked.add(hit.id);
    renderSessions();
    var boxes = $$(".sess-check");
    for (var j = 0; j < boxes.length; j++) {
      if (String(boxes[j].getAttribute("data-id")) !== String(hit.id)) continue;
      var row = boxes[j].closest(".sess-row");
      if (row) {
        row.classList.add("flash");
        if (row.scrollIntoView) row.scrollIntoView({ block: "center" });
      }
      break;
    }
  }

  /* ---------- 渲染：账号与接力 ---------- */
  function poolAccounts(d) {
    if (d.pool && d.pool.accounts) return d.pool.accounts;
    if (d.accounts_full) return d.accounts_full;
    return (d.accounts || []).map(function (a) {
      return { name: a.name, uid: a.uid, nickname: a.nickname, active: a.active, bound: true, total: null, ok: false, state: a.state };
    });
  }

  // 账号卡四种状态：成功 / 读取失败 / 已确认未授权 / 暂未检查。
  // 「上次读到过积分」（last_credits + last_ok_at）单独展示，不冒充本轮结果，也不掩盖本轮失败。
  var ACCT_STATE_UI = {
    ok: { label: "读取成功", cls: "ok" },
    failed: { label: "读取失败", cls: "warn" },
    unauthorized: { label: "已确认未授权", cls: "danger" },
    unchecked: { label: "暂未检查", cls: "plain" }
  };

  function renderPool(d) {
    var box = $("#poolGrid");
    if (!d || (!d.pool && !d.accounts_full && !d.accounts)) {
      box.innerHTML = '<div class="onboard pool-fail"><h3>账号数据读取失败</h3><p>本地服务暂时没有返回账号列表，请稍后重试。</p>' +
        '<div class="pool-actions"><button class="btn small" data-act="refresh">重试</button></div></div>';
      return;
    }
    var accts = poolAccounts(d);
    $("#poolCountChip").textContent = accts.length + " 个绑定";
    $("#navAccounts").textContent = accts.length;
    if (!accts.length) {
      var cur = d.account || {};
      box.innerHTML = '<div class="onboard"><h3>还没有绑定账号</h3>' +
        "<p>当前登录：" + esc(cur.nickname || cur.name || "—") + "。绑定常用账号后，就能在这里一键切换登录态、安排积分接力。</p>" +
        '<div class="onboard-steps">' +
        '<div class="onboard-step"><span class="step-no">1</span><span>登录要保存的账号，在下方填写名字并点「绑定」</span></div>' +
        '<div class="onboard-step"><span class="step-no">2</span><span>在 WorkBuddy 换登另一个账号，再次绑定</span></div>' +
        '<div class="onboard-step"><span class="step-no">3</span><span>回到这里即可切换账号、迁移对话与积分接力</span></div>' +
        "</div></div>";
      return;
    }
    box.innerHTML = accts.map(function (a) {
      var st = acctState(a);
      var ui = ACCT_STATE_UI[st] || ACCT_STATE_UI.unchecked;
      var badge = "";
      if (a.active) badge = '<span class="chip">当前登录</span>';
      else if (a.next) badge = '<span class="chip">接力下一站</span>';
      else if (a.rank) badge = '<span class="chip plain">第 ' + a.rank + " 顺位</span>";
      var hasNow = st === "ok" && a.total !== null && a.total !== undefined;
      var lc = a.last_credits || null;
      var hasLast = lc && lc.total !== null && lc.total !== undefined;
      var bal, balSub = "积分";
      if (hasNow) bal = fmtCredit(a.total);
      else if (hasLast) { bal = fmtCredit(lc.total); balSub = "积分 · 上次读到"; }
      else bal = "—";
      var meta;
      if (st === "ok" && a.total !== null && a.total !== undefined) {
        meta = a.earliest_expiry
          ? "最早 " + esc(String(a.earliest_expiry).slice(0, 10)) + " 到期（剩 " + fmtCredit(a.earliest_remain) + " 分）"
          : "无临期批次";
        if (a.subscription) meta += " · " + esc(a.subscription);
      } else if (st === "unauthorized") {
        meta = "登录已失效，需要重新登录此账号" + (a.last_ok_at ? " · 上次成功 " + esc(fmtWhen(a.last_ok_at)) : "");
      } else if (st === "failed") {
        meta = "读取失败：" + esc(a.error || a.auth_error || "网络或接口异常") + (a.last_ok_at ? " · 上次成功 " + esc(fmtWhen(a.last_ok_at)) : "");
      } else {
        meta = hasLast ? "上次读到 " + fmtCredit(lc.total) + " 分 · " + esc(fmtWhen(a.last_ok_at || a.checked_at || "")) : "尚未读取积分，点「重试此账号」检查";
      }
      var ck = "";
      if (a.today_checked_in === true) ck = '<span class="chip">今日已签</span>';
      else if (a.today_checked_in === false) ck = '<span class="chip warm">今日未签</span>';
      if (a.streak_days != null) ck += '<span class="chip plain">连续 ' + a.streak_days + " 天</span>";
      var stateChip = st === "ok" ? "" : '<span class="chip ' + ui.cls + '">' + ui.label + "</span>";
      var acts = [];
      if (!a.active && a.bound && st === "ok" && a.ok) {
        acts.push('<button class="btn small" data-act="switch" data-name="' + esc(a.name) + '">切换到此账号</button>');
      }
      if (a.bound && (st === "failed" || st === "unchecked")) {
        acts.push('<button class="btn small" data-act="probe_account" data-name="' + esc(a.name) + '">重试此账号</button>');
      }
      if (a.bound && (st === "unauthorized" || st === "failed")) {
        acts.push('<button class="btn small' + (st === "unauthorized" ? "" : " ghost") + '" data-act="login_account" data-name="' + esc(a.name) + '">重新登录此账号</button>');
      }
      if (a.bound && st === "unauthorized") {
        acts.push('<button class="btn small ghost" data-act="probe_account" data-name="' + esc(a.name) + '">重试此账号</button>');
      }
      if (a.bound) acts.push('<button class="btn small danger-ghost" data-act="remove" data-name="' + esc(a.name) + '">移除</button>');
      return '<article class="pool-card' + (a.active ? " is-active" : "") + (st === "unauthorized" ? " is-bad" : "") + '" data-state="' + esc(st) + '">' +
        '<div class="pool-top"><span class="avatar lg">' + esc(initialOf(a.nickname || a.name)) + "</span>" +
        '<div class="pool-id"><b>' + esc(a.name) + "</b><small>" + esc(a.nickname || "—") + " · uid " + esc(shortUid(a.uid)) + "</small></div>" +
        '<div class="pool-badges">' + badge + stateChip + "</div></div>" +
        '<div class="pool-balance"><b>' + bal + "</b><small>" + balSub + "</small></div>" +
        '<div class="pool-meta">' + meta + "</div>" +
        (ck ? '<div class="pool-checkin">' + ck + "</div>" : "") +
        '<div class="pool-actions">' + acts.join("") + "</div></article>";
    }).join("");
  }

  function localAccounts() {
    return ((state.data && state.data.local_accounts) || []).slice();
  }

  function accountByUid(uid) {
    var list = localAccounts();
    for (var i = 0; i < list.length; i++) if (String(list[i].uid) === String(uid)) return list[i];
    return null;
  }

  function boundTargets() {
    return ((state.data && state.data.accounts) || []).filter(function (a) { return !a.active; });
  }

  function renderSelects(d) {
    var pool = d.pool || {};
    var targets = boundTargets();

    // 来源：本机所有留有会话的账号（含未绑定）
    var fromSel = $("#migrateFrom");
    var locals = localAccounts().filter(function (a) { return a.session_count > 0; });
    if (fromSel) {
      var prevFrom = state.fromUid || fromSel.value;
      fromSel.innerHTML = locals.length ? locals.map(function (a) {
        var tag = a.bound ? "" : " · 未绑定";
        return '<option value="' + esc(a.uid) + '">' + esc(a.label || a.name || a.uid) + "（" + a.session_count + " 个对话" + tag + "）</option>";
      }).join("") : '<option value="">本机没有可迁移的对话</option>';
      var keep = locals.some(function (a) { return String(a.uid) === String(prevFrom); });
      if (!keep) {
        var cur = locals.filter(function (a) { return a.active; })[0] || locals[0];
        prevFrom = cur ? cur.uid : "";
      }
      fromSel.value = prevFrom;
      state.fromUid = prevFrom;
    }

    // 目标：已绑定且非当前登录的账号
    var toSel = $("#migrateTo");
    if (toSel) {
      var prevTo = state.toName || toSel.value;
      var opts = targets.map(function (a) {
        return '<option value="' + esc(a.name) + '">' + esc(a.name) + (a.nickname ? "（" + esc(a.nickname) + "）" : "") + "</option>";
      }).join("");
      toSel.innerHTML = (targets.length ? "" : '<option value="">先绑定另一个账号</option>') + opts;
      if (targets.some(function (a) { return a.name === prevTo; })) {
        toSel.value = prevTo;
      } else if (targets.length) {
        toSel.value = targets[0].name;
      }
      state.toName = toSel.value || "";
    }

    renderRouteMeta();

    var relaySel = $("#relayTo");
    var prevRelay = relaySel.value;
    var head = pool.recommended_next ? "自动：接力下一站（" + pool.recommended_next + "）" : "自动按临期优先选择";
    relaySel.innerHTML = '<option value="">' + esc(head) + "</option>" + targets.map(function (a) {
      return '<option value="' + esc(a.name) + '">' + esc(a.name) + (a.nickname ? "（" + esc(a.nickname) + "）" : "") + "</option>";
    }).join("");
    if (prevRelay && targets.some(function (a) { return a.name === prevRelay; })) relaySel.value = prevRelay;
  }

  function renderRouteMeta() {
    var from = accountByUid(state.fromUid);
    var toName = state.toName;
    var toAcc = boundTargets().filter(function (a) { return a.name === toName; })[0];
    var fm = $("#fromMeta"), tm = $("#toMeta"), hint = $("#routeHint"), note = $("#routeNote");
    if (fm) {
      fm.innerHTML = from
        ? (from.active ? '<span class="dot live"></span>当前登录' : (from.bound ? '<span class="dot"></span>已绑定' : '<span class="dot warn"></span>未绑定（仅本机记录）')) +
          " · " + from.session_count + " 个对话" + (from.last_updated_text ? " · 最近 " + esc(String(from.last_updated_text).slice(5, 16)) : "")
        : "—";
    }
    if (tm) {
      tm.innerHTML = toAcc
        ? '<span class="dot"></span>已绑定' + (toAcc.nickname ? " · " + esc(toAcc.nickname) : "")
        : "请先绑定另一个账号";
    }
    var same = from && toAcc && String(from.uid) === String(toAcc.uid);
    if (hint) {
      hint.textContent = same ? "来源与目标相同" : (from && toAcc ? "就绪：" + (from.label || from.name) + " → " + toAcc.name : "选择来源与目标账号");
      hint.className = "chip " + (same ? "warn" : (from && toAcc ? "ok" : "plain"));
    }
    if (note) {
      note.textContent = from && !from.bound
        ? "「" + (from.label || from.name) + "」没有绑定登录态，但对话记录在本机数据库里，可以直接迁移到已绑定账号。迁移后用目标账号登录即可看到这些对话。"
        : "来源可以是本机任意留有对话的账号（包括未绑定的历史账号）；目标必须是已绑定账号，迁移后用该账号登录即可看到。";
    }
  }

  function loadSessions(uid, force) {
    if (!uid) {
      state.sessionsReq = (state.sessionsReq || 0) + 1;   // 作废在途请求
      state.sessions = []; state.sessionsUid = ""; state.sessionsLoading = false;
      renderSessions();
      return Promise.resolve();
    }
    if (!force && state.sessionsUid === String(uid) && state.sessions.length) { applyPendingSelect(); return Promise.resolve(); }
    var reqId = state.sessionsReq = (state.sessionsReq || 0) + 1;
    state.sessionsLoading = true;
    state.sessionsError = "";
    renderSessions();
    return req("/api/sessions?uid=" + encodeURIComponent(uid) + "&limit=300")
      .then(function (d) {
        if (reqId !== state.sessionsReq) return;           // 已有更新的请求，丢弃过期响应
        state.sessionsLoading = false;
        if (d && d.ok) {
          state.sessions = d.sessions || [];
          state.sessionsUid = String(uid);
          state.sessionsError = "";
        } else {
          state.sessions = [];
          state.sessionsUid = String(uid);
          state.sessionsError = msgOf(d);
        }
        renderSessions();
        applyPendingSelect();
      })
      .catch(function (e) {
        if (reqId !== state.sessionsReq) return;
        state.sessionsLoading = false;
        state.sessions = [];
        state.sessionsUid = String(uid);
        state.sessionsError = "读取会话失败：" + (e && e.message ? e.message : e);
        if (e && e.unauthorized) return handleUnauthorized();
        renderSessions();
      });
  }

  /* ---------- 渲染：对话迁移 ---------- */
  function visibleSessions() {
    var list = (state.sessions || []).slice();
    var q = (state.query || "").trim().toLowerCase();
    if (q) {
      list = list.filter(function (s) {
        return String(s.title || "").toLowerCase().indexOf(q) >= 0 ||
          String(s.space || "").toLowerCase().indexOf(q) >= 0 ||
          String(s.preview || "").toLowerCase().indexOf(q) >= 0;
      });
    }
    if (state.sort === "title") {
      list.sort(function (a, b) { return String(a.title || "").localeCompare(String(b.title || ""), "zh-CN"); });
    } else if (state.sort === "messages") {
      list.sort(function (a, b) { return Number(b.messages || 0) - Number(a.messages || 0); });
    } else {
      list.sort(function (a, b) { return Number(b.updated_at || 0) - Number(a.updated_at || 0); });
    }
    return list;
  }

  function highlight(text, q) {
    var safe = esc(text);
    if (!q) return safe;
    var needle = esc(q).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (!needle) return safe;
    return safe.replace(new RegExp(needle, "gi"), function (m) { return '<mark class="hit">' + m + "</mark>"; });
  }

  function updatePicked() {
    var vis = visibleSessions();
    var total = vis.length;
    var picked = vis.filter(function (s) { return state.checked.has(s.id); }).length;
    var none = state.checked.size === 0;
    $("#pickChip").textContent = none ? "已选 0 个 · 未选择不会迁移任何内容" : "已选 " + state.checked.size + " 个";
    var ca = $("#checkAll");
    if (ca) ca.checked = total > 0 && picked === total;
    // 未勾选时禁用「预览」「迁移所选」：空选择不再等同于「全部」，全量迁移走独立的「迁移全部…」
    ["#migratePreviewBtn", "#migrateBtn"].forEach(function (id) {
      var b = $(id);
      if (!b) return;
      b.disabled = none;
      b.title = none ? "请先在上方勾选要迁移的对话；全量迁移请用「迁移全部…」" : "";
    });
  }

  function renderSessions() {
    var all = state.sessions || [];
    var list = visibleSessions();
    var box = $("#sessList");
    var empty = $("#sessEmpty");
    var navCount = $("#navSessions");
    if (navCount) navCount.textContent = all.length;
    if (state.sessionsLoading) {
      box.innerHTML = '<div class="sess-loading"><span class="spin"></span>正在读取该账号的对话记录…</div>';
      if (empty) empty.hidden = true;
    } else if (state.sessionsError) {
      box.innerHTML = '<div class="empty" style="padding:14px 2px">' + esc(state.sessionsError) + "</div>";
      if (empty) empty.hidden = true;
    } else if (!all.length) {
      box.innerHTML = '<div class="empty" style="padding:14px 2px">该账号没有本地对话。</div>';
      if (empty) empty.hidden = true;
    } else if (!list.length) {
      box.innerHTML = "";
      if (empty) empty.hidden = false;
    } else {
      var q = (state.query || "").trim();
      box.innerHTML = list.map(function (s) {
        var meta = [esc(String(s.updated || "").slice(5, 16))];
        if (s.messages) meta.push(esc(s.messages) + " 条消息");
        if (s.space) meta.push('<span class="space-tag">' + highlight(s.space, q) + "</span>");
        return '<label class="sess-row"><input type="checkbox" class="chk sess-check" data-id="' + esc(s.id) + '"' + (state.checked.has(s.id) ? " checked" : "") + ">" +
          '<div class="sess-main"><span class="sess-title">' + highlight(s.title || "(无标题)", q) + "</span>" +
          (s.preview ? '<span class="sess-preview">' + highlight(s.preview, q) + "</span>" : "") +
          '<span class="sess-meta">' + meta.join(" · ") + "</span></div></label>";
      }).join("");
      if (empty) empty.hidden = true;
    }
    var ids = new Set(all.map(function (s) { return s.id; }));
    state.checked.forEach(function (id) { if (!ids.has(id)) state.checked.delete(id); });
    $("#sessCount").textContent = (state.query ? "匹配 " + list.length + " / 共 " + all.length : "共 " + all.length) + " 个对话";
    updatePicked();
  }

  /* ---------- 迁移预览 ---------- */
  var pendingMigrate = null;
  function closePreview() {
    var mask = $("#previewMask");
    if (mask) mask.classList.remove("show");
    pendingMigrate = null;
  }
  function openPreview(d, payload) {
    pendingMigrate = payload;
    $("#previewSummary").textContent = "将把 " + d.count + " 个对话从「" + ((d.from || {}).name || "当前账号") + "」迁移到「" + ((d.to || {}).name || "") + "」。预览未做任何写入。";
    var extras = (d.extras || []).map(function (k) { return '<span class="chip plain">' + esc(EXTRA_LABEL[k] || k) + "</span>"; }).join("");
    $("#previewExtras").innerHTML = extras;
    $("#previewList").innerHTML = (d.sessions || []).map(function (s) {
      return '<div class="preview-row"><span>' + esc(s.title || "(无标题)") + "</span><small>" + esc(String(s.updated || "").slice(5, 16)) + "</small></div>";
    }).join("");
    $("#previewMask").classList.add("show");
    $("#previewClose").focus();   // 危险操作：默认焦点在「关闭」，回车不会直接执行迁移
  }

  /* ---------- 主渲染 ---------- */
  function render(d) {
    renderTopbar(d);
    renderClient(d);
    var v = renderScope(d);
    renderHero(d, v);
    // 同一张卡片两种内容：右上角下拉切换；旅行模式按需加载，过期 60 秒才补一次
    if (state.cardMode === "travel") {
      if (!state.travelLoading && Date.now() - state.travelAt > 60000) loadTravel();
      renderTravel();
    } else {
      renderCheckin(d, v);
    }
    renderStats(d, v);
    renderCharts(d, v);
    renderPackages(d, v);
    renderConversations(d, v);
    renderPool(d);
    renderSelects(d);
    if (state.fromUid) loadSessions(state.fromUid);
    else renderSessions();
    var cfg = d.config || {};
    var ar = $("#autoRelay"), at = $("#autoThreshold"), ae = $("#autoEvery");
    if (document.activeElement !== ar) ar.checked = !!cfg.relay_auto;
    if (document.activeElement !== at) at.value = cfg.relay_threshold != null ? cfg.relay_threshold : 30;
    if (document.activeElement !== ae) ae.value = cfg.relay_every_min != null ? cfg.relay_every_min : 5;
    $$("#daysSeg .seg-btn").forEach(function (b) {
      b.classList.toggle("active", Number(b.getAttribute("data-days")) === (d.days || state.days));
    });
    showErrBar(d.errors || []);
    // 汇总口径：说明数据来源与更新时间，避免把官方积分与本机 Token 用量混为一谈
    var note = $("#dataSrcNote");
    if (note) {
      note.textContent = "汇总口径：积分余额来自各账号的官方接口实时查询（数据时间 " + (d.generated_at ? fmtWhen(d.generated_at) : "—") +
        "）；本机 Token / 对话用量来自本地会话日志（近 " + (d.days || state.days) + " 天）。两者来源不同，不可直接相加。";
    }
  }

  var reloading = false;
  function handleUnauthorized() {
    if (reloading) return;
    reloading = true;
    var key = "wbt-reload-at", last = 0;
    try { last = Number(sessionStorage.getItem(key) || 0); } catch (e) {}
    if (Date.now() - last < 20000) {
      showErrBar(["本地服务的访问令牌已失效，请刷新页面。"], { force: true });
      reloading = false;
      return;
    }
    try { sessionStorage.setItem(key, String(Date.now())); } catch (e) {}
    location.reload();
  }

  function setSyncing(on) {
    var btn = $("#refreshBtn");
    if (btn) btn.classList.toggle("spinning", !!on);
  }

  function loadState(opts) {
    // 轮询跟着可见性和页面走：隐藏时不发请求；每次请求带序号与发起时所在页面，
    // 后台返回时如果已切页 / 有更新的请求，就丢弃渲染，避免旧响应覆盖新页面状态
    if (document.visibilityState === "hidden" && !(opts && opts.force)) return Promise.resolve();
    var seq = ++state.reqSeq;
    var viewAt = state.view;
    var daysAt = state.days;
    setSyncing(true);
    return req("/api/state?days=" + encodeURIComponent(daysAt)).then(function (d) {
      if (seq !== state.reqSeq) return;
      setSyncing(false);
      if (d && d.ok) {
        lastLoadedAt = Date.now();
        state.data = d;
        var lbl = $("#syncLbl");
        if (lbl) lbl.textContent = "更新于 " + clockNow();
        if (state.view !== viewAt || state.days !== daysAt) return; // 已切页/切范围：只更新数据，不重绘当前页面
        render(d);
        applySwitchState(d.switch_state);
      } else {
        showErrBar([msgOf(d || { ok: false })], { force: true });
      }
    }).catch(function (e) {
      if (seq !== state.reqSeq) return;
      setSyncing(false);
      if (e && e.unauthorized) return handleUnauthorized();
      showErrBar(["无法连接本地服务：" + e], { force: true });
    });
  }

  // 页面切到「账号与接力」或总览时，如果后台有正在进行的切换，恢复等待提示（刷新页面后也能接上）
  function applySwitchState(st) {
    if (!st || st.cancelled) return;
    if (state.watch) return;
    if (st.stage === "done" || st.stage === "failed") return;
    if ((st.stage === "queued") && st.launch === false) return;
    // 很久没更新的旧状态（例如进程被强杀遗留）不恢复等待提示，避免每次刷新都弹回「切换中」
    var t = Date.parse(st.updated_at || "");
    if (isFinite(t) && Date.now() - t > 10 * 60 * 1000) return;
    watchSwitch(st.name, st.uid, st.id);
  }

  /* ---------- 视图切换 ---------- */
  function setView(view) {
    if (!VIEW_META[view]) view = "overview";
    cselClose();                                   // 切视图前收起已展开的下拉，避免弹层残留
    var changed = state.view !== view;
    state.view = view;
    if (changed) state.reqSeq++;                   // 在途的旧页面请求作废，不覆盖新页面
    try { localStorage.setItem("wbt-view", view); } catch (e) {}   // 刷新后回到同一个页面
    $$(".nav-item").forEach(function (b) { b.classList.toggle("active", b.getAttribute("data-view") === view); });
    $$(".view").forEach(function (sec) {
      var active = sec.id === "view-" + view;
      sec.hidden = !active;
      sec.classList.toggle("active", active);
    });
    var meta = VIEW_META[view];
    $("#viewTitle").textContent = meta.title;
    $("#viewSub").textContent = meta.sub;
    if (changed && view === "insights" && !INS.loading) loadInsights();
  }

  function setDays(n) {
    n = Number(n);
    if ([7, 14, 30].indexOf(n) < 0) n = 7;
    if (n === state.days) return;
    state.days = n;
    try { localStorage.setItem("wbt-days", String(n)); } catch (e) {}
    $$("#daysSeg .seg-btn").forEach(function (b) {
      b.classList.toggle("active", Number(b.getAttribute("data-days")) === n);
    });
    loadState();
  }

  /* ---------- 上下文洞察 ---------- */
  var INS = {
    days: 7, start: "", end: "", all: false, uid: "", day: "", skill: "", tool: "", cmd: "", search: "",
    sort: "recent", group: false, data: null, loading: false, timer: null,
    sid: "", focus: "", more: { skill: false, tool: false, cmd: false },
    cal: null, calMonth: "", calPick: false, calPickYear: 0, calCache: {}, calLoading: "",
    beforeDay: null, pending: false,
    openSids: {}, restoreScroll: 0,
    msgQuery: "", msgAny: false, msgData: null, msgLoading: false, msgSeq: 0, msgRetry: null, msgRetryN: 0
  };
  var TALLY_DEFAULT = 5;
  var COMP_COLORS = ["var(--ins-c1)", "var(--ins-c2)", "var(--ins-c3)", "var(--ins-c4)",
    "var(--ins-c5)", "var(--ins-c6)", "var(--ins-c7)"];

  function fmtDur(ms) {
    var s = Math.round((Number(ms) || 0) / 1000);
    if (s < 60) return s + " 秒";
    var m = Math.round(s / 60);
    if (m < 60) return m + " 分钟";
    var h = m / 60;
    if (h < 24) return h.toFixed(1) + " 小时";
    return (h / 24).toFixed(1) + " 天";
  }
  function relTime(ts) {
    if (!ts) return "";
    var d = Date.now() - Number(ts);
    if (d < 0) return "刚刚";
    if (d < 60000) return "刚刚";
    if (d < 3600000) return Math.round(d / 60000) + " 分钟前";
    if (d < 86400000) return Math.round(d / 3600000) + " 小时前";
    if (d < 86400000 * 30) return Math.round(d / 86400000) + " 天前";
    var dt = new Date(Number(ts));
    return dt.getFullYear() + "-" + pad2(dt.getMonth() + 1) + "-" + pad2(dt.getDate());
  }
  function pct(v, digits) { return (Number(v || 0) * 100).toFixed(digits == null ? 1 : digits) + "%"; }

  function insQuery() {
    var p = new URLSearchParams();
    if (INS.all) p.set("all", "1");
    else if (INS.start && INS.end) {
      p.set("start", INS.start);
      p.set("end", INS.end);
    } else {
      p.set("days", String(INS.days || 7));
    }
    if (INS.calMonth) p.set("cal", INS.calMonth);
    if (INS.uid) p.set("uid", INS.uid);
    if (INS.day) p.set("day", INS.day);
    if (INS.skill) p.set("skill", INS.skill);
    if (INS.tool) p.set("tool", INS.tool);
    if (INS.cmd) p.set("cmd", INS.cmd);
    if (INS.search) p.set("search", INS.search);
    if (INS.sid) p.set("sid", INS.sid);
    p.set("sort", INS.sort);
    p.set("limit", "160");
    return "/api/insights?" + p.toString();
  }

  function loadInsights() {
    // 请求进行中又有新的筛选/范围变化时不能直接丢弃，否则用户刚选的范围会被在途响应覆盖
    if (INS.loading) { INS.pending = true; return Promise.resolve(); }
    INS.loading = true;
    function done() {
      INS.loading = false;
      if (INS.pending) { INS.pending = false; loadInsights(); }
    }
    return req(insQuery()).then(function (d) {
      if (d && d.ok) {
        lastInsAt = Date.now();
        INS.data = d;
        if (d.calendar && d.calendar.month) {
          INS.cal = d.calendar;
          INS.calMonth = d.calendar.month;
          INS.calCache[INS.calMonth] = d.calendar;
          INS.calLoading = "";
          prefetchCal(INS.calMonth);
        }
        renderInsights();
      } else {
        showErrBar([msgOf(d || { ok: false })], { force: true });
      }
    }).catch(function (e) {
      if (e && e.unauthorized) return handleUnauthorized();
      showErrBar(["读取洞察数据失败：" + e], { force: true });
    }).then(done, done);
  }

  /* 预取相邻月份到本地缓存，翻月时先渲染缓存再请求完整数据 */
  function prefetchCal(ym) {
    if (!ym) return;
    [shiftMonth(ym, -1), shiftMonth(ym, 1)].forEach(function (m) {
      if (!m || INS.calCache[m]) return;
      var q = "/api/insights/calendar?month=" + encodeURIComponent(m) + (INS.uid ? "&uid=" + encodeURIComponent(INS.uid) : "");
      req(q).then(function (c) {
        if (c && c.ok && c.month) INS.calCache[c.month] = c;
      }).catch(function () {});
    });
  }

  /* 翻月只换月历视图（不联动整页范围）：单独拉该月数据 */
  function insLoadCal(ym) {
    if (!ym) return;
    if (INS.calCache[ym]) {
      INS.cal = INS.calCache[ym];
      INS.calLoading = "";
      renderInsights();
      return;
    }
    INS.calLoading = ym;
    renderInsights();
    var q = "/api/insights/calendar?month=" + encodeURIComponent(ym) + (INS.uid ? "&uid=" + encodeURIComponent(INS.uid) : "");
    req(q).then(function (c) {
      if (c && c.ok && c.month) INS.calCache[c.month] = c;
      if (INS.calMonth !== ym) return;
      INS.calLoading = "";
      if (c && c.ok && c.month) { INS.cal = c; prefetchCal(ym); }
      renderInsights();
    }).catch(function (e) {
      if (e && e.unauthorized) return handleUnauthorized();
      INS.calLoading = "";
      showToast("读取该月活动数据失败：" + e, "err");
      renderInsights();
    });
  }

  function ringSvg(items, size, stroke, center) {
    var r = (size - stroke) / 2, c = 2 * Math.PI * r, cx = size / 2;
    var total = (items || []).reduce(function (a, i) { return a + Number(i.value || 0); }, 0);
    var s = '<svg viewBox="0 0 ' + size + " " + size + '" role="img" aria-label="上下文构成">';
    s += '<circle cx="' + cx + '" cy="' + cx + '" r="' + r + '" fill="none" stroke="var(--surface-3)" stroke-width="' + stroke + '"/>';
    if (total > 0) {
      var acc = 0, gap = items.length > 1 ? 1.4 : 0;
      items.forEach(function (it, i) {
        var v = Number(it.value || 0);
        if (v <= 0) return;
        var len = Math.max(0.6, (v / total) * c - gap);
        s += '<circle cx="' + cx + '" cy="' + cx + '" r="' + r + '" fill="none" stroke="' + COMP_COLORS[i % 7] +
          '" stroke-width="' + stroke + '" stroke-dasharray="' + len.toFixed(2) + " " + (c - len).toFixed(2) +
          '" stroke-dashoffset="' + (-acc).toFixed(2) + '" transform="rotate(-90 ' + cx + " " + cx + ')">' +
          "<title>" + esc(it.label) + "：" + compact(v) + "（" + pct(v / total) + "）</title></circle>";
        acc += (v / total) * c;
      });
    }
    if (center) {
      s += '<text class="ring-total" x="' + cx + '" y="' + (cx - 4) + '">' + esc(center.value) + "</text>";
      s += '<text class="ring-label" x="' + cx + '" y="' + (cx + 14) + '">' + esc(center.label) + "</text>";
    }
    return s + "</svg>";
  }

  function insChartSvgLegacy(daily) {
    var W = 640, H = 210, pl = 4, pr = 4, pt = 24, pb = 28, base = H - pb, plot = base - pt;
    var n = daily.length;
    if (!n) return '<div class="empty">所选范围内没有模型请求。</div>';
    var maxTok = Math.max.apply(null, daily.map(function (d) { return d.tokens; }).concat([1]));
    var maxCrd = Math.max.apply(null, daily.map(function (d) { return d.credits; }).concat([0.0001]));
    var slot = (W - pl - pr) / n, gap = Math.min(3, slot * 0.1);
    var bw = Math.max(2, Math.min(15, (slot - gap * 3) / 2));
    var thin = n > 12;
    var s = '<svg class="chart-svg" viewBox="0 0 ' + W + " " + H + '" preserveAspectRatio="xMidYMax meet" role="img" aria-label="每日计费 Token 与积分">';
    s += '<line x1="' + pl + '" y1="' + base + '" x2="' + (W - pr) + '" y2="' + base + '" stroke="var(--line)" stroke-width="1"/>';
    daily.forEach(function (d, i) {
      var x0 = pl + slot * i + (slot - (bw * 2 + gap)) / 2;
      var label = d.date.slice(5);
      var pairs = [
        { v: d.tokens, max: maxTok, x: x0, color: "var(--brand)", text: compact(d.tokens), name: "Token" },
        { v: d.credits, max: maxCrd, x: x0 + bw + gap, color: "var(--warm)", text: fmtCredit(d.credits), name: "积分" }
      ];
      pairs.forEach(function (p) {
        var h = p.v > 0 ? Math.max(3, (p.v / p.max) * plot) : 2;
        var y = base - h;
        s += '<rect x="' + p.x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + h.toFixed(1) +
          '" rx="' + (thin ? 1.5 : 4) + '" fill="' + (p.v > 0 ? p.color : "var(--bar-zero)") + '">' +
          "<title>" + label + " " + p.name + "：" + p.text + "</title></rect>";
        if (!thin && p.v > 0) {
          s += '<text x="' + (p.x + bw / 2).toFixed(1) + '" y="' + (y - 6).toFixed(1) + '" text-anchor="middle" class="c-val">' + esc(p.text) + "</text>";
        }
      });
      var showTick = !thin || i % 5 === 0 || i === n - 1;
      if (showTick) {
        s += '<text x="' + (pl + slot * i + slot / 2).toFixed(1) + '" y="' + (base + 18) + '" text-anchor="middle" class="c-x">' + label + "</text>";
      }
    });
    return s + "</svg>";
  }

  var STACK_SEGMENTS = [
    { key: "fresh", name: "新增输入", color: "var(--ins-c1)" },
    { key: "cached", name: "缓存命中", color: "var(--ins-c5)" },
    { key: "output", name: "输出", color: "var(--ins-c6)" }
  ];

  function hasStackFields(daily) {
    return !!(daily && daily.length && daily[0].input !== undefined && daily[0].output !== undefined);
  }

  function stackRows(daily) {
    return daily.map(function (d) {
      var inp = Number(d.input || 0), out = Number(d.output || 0);
      var cch = Math.max(0, Math.min(Number(d.cached || 0), inp));
      return {
        date: d.date, requests: Number(d.requests || 0), credits: Number(d.credits || 0),
        fresh: inp - cch, cached: cch, output: out, input: inp, total: inp + out
      };
    });
  }

  // 洞察页每日 Token 构成：与总览的「积分 + Token 双柱」刻意错开，改为输入 / 缓存 / 输出堆叠
  function insStackSvg(daily) {
    var W = 640, H = 210, pl = 4, pr = 4, pt = 26, pb = 28, base = H - pb, plot = base - pt;
    var rows = stackRows(daily);
    var n = rows.length;
    if (!n) return '<div class="empty">所选范围内没有模型请求。</div>';
    var max = Math.max.apply(null, rows.map(function (r) { return r.total; }).concat([1]));
    var slot = (W - pl - pr) / n, bw = Math.max(3, Math.min(24, slot * 0.62));
    var thin = n > 12;
    var s = '<svg class="chart-svg" viewBox="0 0 ' + W + " " + H + '" preserveAspectRatio="xMidYMax meet" role="img" aria-label="每日 Token 构成">';
    s += '<line x1="' + pl + '" y1="' + base + '" x2="' + (W - pr) + '" y2="' + base + '" stroke="var(--line)" stroke-width="1"/>';
    rows.forEach(function (r, i) {
      var x = pl + slot * i + (slot - bw) / 2;
      var label = r.date.slice(5);
      if (r.total > 0) {
        var y = base;
        STACK_SEGMENTS.forEach(function (sg) {
          var v = r[sg.key];
          if (v <= 0) return;
          var h = Math.max(1.5, (v / max) * plot);
          y -= h;
          s += '<rect x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + h.toFixed(1) +
            '" rx="' + (thin ? 1.5 : 3) + '" fill="' + sg.color + '"><title>' + label + " " + sg.name + "：" + compact(v) +
            "（占当日 " + pct(v / r.total, 0) + "）</title></rect>";
        });
        if (!thin) {
          s += '<text x="' + (x + bw / 2).toFixed(1) + '" y="' + (y - 6).toFixed(1) + '" text-anchor="middle" class="c-val">' +
            esc(compact(r.total)) + "</text>";
        }
      } else {
        s += '<rect x="' + x.toFixed(1) + '" y="' + (base - 2) + '" width="' + bw.toFixed(1) + '" height="2" rx="1" fill="var(--bar-zero)">' +
          "<title>" + label + "：0</title></rect>";
      }
      var showTick = !thin || i % 5 === 0 || i === n - 1;
      if (showTick) {
        s += '<text x="' + (pl + slot * i + slot / 2).toFixed(1) + '" y="' + (base + 18) + '" text-anchor="middle" class="c-x">' + label + "</text>";
      }
    });
    return s + "</svg>";
  }

  /* ---------- 活动热力图：月历视图 ---------- */
  var CAL_CHEV = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>';

  function calCellTips(d) {
    return d.date + " " + weekdayZh(d.date) + "｜计费 Token " + compact(d.tokens) +
      "｜输入 " + compact(d.input) + " / 缓存命中 " + compact(d.cached) + " / 输出 " + compact(d.output) +
      "｜命中率 " + pct(d.input ? d.cached / d.input : 0, 1);
  }

  function sumRowHtml(s, ym) {
    return '<div class="sum-row">' +
      '<div class="sum-cell"><span>' + esc(shortYm(ym)) + " 月计费 Token</span><b>" + compact(s.tokens || 0) + "</b></div>" +
      '<div class="sum-cell"><span>活跃天数</span><b>' + (s.active_days || 0) + " / " + (s.days || 0) + "</b></div>" +
      '<div class="sum-cell"><span>缓存命中率</span><b>' + pct(s.cache_rate || 0, 1) + "</b></div>" +
      '<div class="sum-cell"><span>单日最高</span><b>' +
      (s.peak && s.peak.tokens ? esc(s.peak.date.slice(5)) + " · " + compact(s.peak.tokens) : "—") + "</b></div></div>";
  }

  function dayCardHtml(sel) {
    if (!sel) {
      return '<div class="day-empty">点击左侧任意一天 → 整页联动为当日详情；再点一次取消。<br>' +
        "任意起止日期或「全部」请用工具条上的「日期范围」。</div>";
    }
    var cached = Math.max(0, Math.min(Number(sel.cached || 0), Number(sel.input || 0)));
    var rate = sel.input ? cached / sel.input : 0;
    return '<div class="day-card"><div class="day-card-hd"><b>' + esc(sel.date + " " + weekdayZh(sel.date)) + "</b>" +
      '<em>' + (sel.requests || 0) + " 次请求</em>" +
      '<button type="button" class="link-btn" data-cal-clear-day title="取消单日筛选，恢复之前的范围">取消选中</button></div>' +
      '<div class="sum-row six">' +
      '<div class="sum-cell"><span>计费 Token</span><b>' + compact(sel.tokens) + "</b></div>" +
      '<div class="sum-cell"><span>新增输入</span><b>' + compact((sel.input || 0) - cached) + "</b></div>" +
      '<div class="sum-cell"><span>缓存命中</span><b>' + compact(cached) + "</b></div>" +
      '<div class="sum-cell"><span>输出</span><b>' + compact(sel.output) + "</b></div>" +
      '<div class="sum-cell"><span>命中率</span><b>' + pct(rate, 1) + "</b></div>" +
      '<div class="sum-cell"><span>状态</span><b>' + (sel.tokens ? "活跃" : "无活动") + "</b></div>" +
      "</div></div>";
  }

  function renderCalendar(cal) {
    if (INS.calLoading && (!cal || cal.month !== INS.calLoading)) {
      return '<div class="day-empty">正在读取 ' + esc(shortYm(INS.calLoading)) + " 的活动数据…</div>";
    }
    if (!cal || !cal.days || !cal.days.length) return '<div class="empty">暂无活动数据。</div>';
    var y = cal.year, m = cal.month_num, days = cal.days;
    var max = Math.max.apply(null, days.map(function (d) { return d.tokens; }).concat([1]));
    function lvl(v) {
      if (!v) return 0;
      var r = v / max;
      return r <= 0.2 ? 1 : (r <= 0.4 ? 2 : (r <= 0.6 ? 3 : 4));
    }
    var today = insTodayIso();
    var selDay = INS.day || (INS.start && INS.start === INS.end ? INS.start : "");
    var firstDow = new Date(y, m - 1, 1).getDay(); // 0=周日
    var cells = [];
    for (var i = 0; i < firstDow; i++) cells.push({ void: true });
    // 只渲染到今天：未来日期不占格，尾部也不补位，整卡高度随之收敛
    days.forEach(function (it) {
      if (it.future) return;
      cells.push({ date: it.date, data: it, num: Number(it.date.slice(8, 10)) });
    });
    var grid = cells.map(function (c) {
      if (c.void) return '<div class="cal-cell void" aria-hidden="true"></div>';
      var cls = "cal-cell lv" + lvl(c.data.tokens);
      if (c.date === today) cls += " today";
      if (selDay && selDay === c.date) cls += " on";
      var tip = calCellTips(c.data);
      return '<button type="button" class="' + cls + '" data-cal-day="' + esc(c.date) + '" title="' +
        esc(tip) + '" aria-label="' + esc(tip) + '"><span class="cal-d">' + c.num + "</span></button>";
    }).join("");

    var week = ["日", "一", "二", "三", "四", "五", "六"].map(function (w) { return "<span>" + w + "</span>"; }).join("");

    var picker = "";
    if (INS.calPick) {
      var years = (cal.years && cal.years.length) ? cal.years.slice() : [y];
      if (years.indexOf(y) < 0) years.push(y);
      years = years.sort(function (a, b) { return a - b; });
      var py = INS.calPickYear || y;
      var opts = years.map(function (yr) {
        return '<option value="' + yr + '"' + (yr === py ? " selected" : "") + ">" + yr + " 年</option>";
      }).join("");
      var mbtns = "";
      for (var mm = 1; mm <= 12; mm++) {
        var ymp = py + "-" + pad2(mm);
        mbtns += '<button type="button" class="cal-mbtn' + (mm === m && py === y ? " on" : "") +
          '" data-cal-pick-month="' + ymp + '">' + mm + " 月</button>";
      }
      picker = '<div class="cal-mpanel" id="calMPanel">' +
        '<div class="mp-row"><span class="muted">年份</span><select id="calYearSel" aria-label="选择年份">' + opts + "</select></div>" +
        '<div class="cal-mgrid">' + mbtns + "</div></div>";
    }

    var head = '<div class="cal-head">' +
      '<button type="button" class="cal-nav" data-cal-nav="-1" aria-label="上个月" title="上个月（只换月历视图，不改整页范围）">‹</button>' +
      '<button type="button" class="cal-title" data-cal-toggle-picker aria-expanded="' + (INS.calPick ? "true" : "false") +
      '" title="点击选择年份与月份">' + esc(shortYm(cal.month)) + CAL_CHEV + "</button>" +
      '<button type="button" class="cal-nav" data-cal-nav="1" aria-label="下个月" title="下个月（只换月历视图，不改整页范围）">›</button>' +
      '<button type="button" class="cal-mini" data-cal-today title="回到今天所在月份并选中今天">今天</button>' +
      picker + "</div>";

    var s = cal.summary || {};
    var sel = null;
    for (i = 0; i < days.length; i++) { if (selDay && days[i].date === selDay) { sel = days[i]; break; } }

    return '<div class="heat-row"><div class="cal">' + head +
      '<div class="cal-week">' + week + "</div>" +
      '<div class="cal-grid">' + grid + "</div></div>" +
      '<div class="heat-info">' + sumRowHtml(s, cal.month) + dayCardHtml(sel) + "</div></div>";
  }

  function tallyHtml(items, kind, activeKey, expanded) {
    if (!items || !items.length) return '<div class="empty">所选范围内没有记录。</div>';
    var max = Math.max.apply(null, items.map(function (i) { return i.count; }).concat([1]));
    var list = items;
    if (!expanded && items.length > TALLY_DEFAULT) {
      list = items.slice(0, TALLY_DEFAULT);
      // 折叠时若当前筛选命中项排在后面，仍要保证它可见
      if (activeKey && !list.some(function (i) { return i.key === activeKey; })) {
        var hit = items.filter(function (i) { return i.key === activeKey; })[0];
        if (hit) list = items.slice(0, TALLY_DEFAULT - 1).concat([hit]);
      }
    }
    return list.map(function (it) {
      var on = activeKey === it.key ? " on" : "";
      return '<div class="tally-row' + on + '" data-ins-kind="' + kind + '" data-ins-key="' + esc(it.key) + '" title="点击筛选加载过「' + esc(it.key) + '」的会话">' +
        '<span class="tally-name">' + esc(it.key) + "</span>" +
        '<span class="tally-right"><span class="tally-when">' + esc(relTime(it.last)) + '</span><span class="tally-val">' + it.count + "</span></span>" +
        '<span class="tally-bar"><i style="width:' + (it.count / max * 100).toFixed(1) + '%"></i></span></div>';
    }).join("");
  }

  var PILL_CHEV = '<svg class="pill-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>';
  function syncMoreBtn(kind, shown, total) {
    var btn = document.querySelector('[data-ins-more="' + kind + '"]');
    if (!btn) return;
    var more = shown > TALLY_DEFAULT;
    btn.hidden = !more;
    if (!more) return;
    var truncated = total != null && total > shown;
    var open = !!INS.more[kind];
    btn.setAttribute("aria-expanded", open ? "true" : "false");
    btn.innerHTML = "<span>" + (open ? "收起" : (truncated ? "展开全部" : "展开全部 " + shown + " 项")) + "</span>" + PILL_CHEV;
    btn.title = truncated ? "后端只返回前 " + shown + " 项（共 " + total + " 项）" : "";
  }

  function insCardHtml(c) {
    var win = c.ctx_window || 0;
    var ratio = win ? Math.min(1, c.ctx_tokens / win) : 0;
    var foot = [];
    foot.push('<span class="tag">缓存命中 ' + pct(c.cache_rate, 0) + "</span>");
    if (c.compactions) foot.push('<span class="tag warn">压缩 ' + c.compactions + " 次</span>");
    if (c.sub_agents) foot.push('<span class="tag">子代理 ' + c.sub_agents + "</span>");
    if (c.file_changes) foot.push('<span class="tag">文件改动 ' + c.file_changes + "</span>");
    if (c.errors) foot.push('<span class="tag warn">异常 ' + c.errors + "</span>");
    var detail = c.composition.map(function (it, i) {
      return '<div class="lg-row"><span class="lg-dot" style="background:' + COMP_COLORS[i % 7] + '"></span>' +
        '<span class="lg-name">' + esc(it.label) + '</span><span class="lg-share">' + pct(it.share) + '</span>' +
        '<span class="lg-val">' + compact(it.value) + "</span></div>";
    }).join("");
    return '<article class="ins-card" data-ins-sid="' + esc(c.id) + '">' +
      '<div class="ins-card-top"><div class="ins-card-title">' + esc(c.title) + "</div>" +
      (c.account ? '<em class="acct-tag">' + esc(c.account) + "</em>" : "") + "</div>" +
      '<div class="ins-card-meta">' +
      (c.workspace ? '<span class="tag">' + esc(c.workspace) + "</span>" : "") +
      (c.model ? "<span>" + esc(c.model) + "</span>" : "") +
      "<span>" + esc(relTime(c.last_ts)) + "</span>" +
      (c.status === "working" ? '<span class="chip">进行中</span>' : "") + "</div>" +
      '<div class="ins-card-body"><div class="ins-mini-ring">' + ringSvg(c.composition, 44, 8) + "</div>" +
      '<div class="ins-card-stats">' +
      '<div class="st"><b>' + compact(c.tokens) + "</b><span>计费 Token</span></div>" +
      '<div class="st"><b>' + fmtCredit(c.credits) + "</b><span>积分</span></div>" +
      '<div class="st"><b>' + c.turns + "</b><span>轮次</span></div></div></div>" +
      '<div class="ins-ctx"><div class="ins-ctx-head"><span>上下文占用</span><b>' +
      (win ? compact(c.ctx_tokens) + " / " + compact(win) + " · " + pct(ratio, 0) : "—") + "</b></div>" +
      '<div class="bar"><i style="width:' + (ratio * 100).toFixed(1) + '%"></i></div></div>' +
      '<div class="ins-card-foot">' + foot.join("") + "</div>" +
      '<div class="ins-detail">' +
      (c.first_user ? '<div class="ins-prompt">' + esc(c.first_user) + "</div>" : "") +
      '<div class="ins-detail-rows">' + detail + "</div>" +
      '<p class="hint" style="margin:0">' + c.requests + " 次模型请求 · 活跃 " + fmtDur(c.active_ms) +
      (c.comp_covered < 0.999 ? " · 构成覆盖 " + pct(c.comp_covered, 0) : "") + "</p></div>" +
      '<div class="ins-card-actions"><button type="button" class="ins-view-btn" data-ins-view="' + esc(c.id) + '" title="打开这个会话，可滚动阅读、目录跳转与关键词查找">查看会话</button></div>' +
      "</article>";
  }

  function weekStartIso(iso) {
    var d = parseIsoDate(iso);
    if (!d) return iso;
    d.setDate(d.getDate() - d.getDay()); // 周日开头，与月历一致
    return isoOfDate(d);
  }

  /* 范围很长（尤其「全部日期」）时按周 / 按月聚合，避免柱子挤成一条线 */
  function bucketDaily(daily) {
    var list = daily || [];
    if (list.length <= 180) return { rows: list, unit: "" };
    var byMonth = list.length > 800;
    var map = {}, order = [];
    list.forEach(function (d) {
      var key = byMonth ? String(d.date).slice(0, 7) : weekStartIso(d.date);
      var slot = map[key];
      if (!slot) {
        slot = map[key] = { date: key, tokens: 0, credits: 0, requests: 0, input: 0, output: 0, cached: 0, reason: 0 };
        order.push(key);
      }
      slot.tokens += Number(d.tokens || 0);
      slot.credits += Number(d.credits || 0);
      slot.requests += Number(d.requests || 0);
      slot.input += Number(d.input || 0);
      slot.output += Number(d.output || 0);
      slot.cached += Number(d.cached || 0);
      slot.reason += Number(d.reason || 0);
    });
    return { rows: order.map(function (k) { return map[k]; }), unit: byMonth ? "month" : "week" };
  }

  function insRangeText(r) {
    if (!r || !r.start || !r.end) return "—";
    var days = r.days || 0;
    if (r.all) return "全部日期 · " + r.start + " → " + r.end + " · " + days + " 天";
    if (r.start === r.end) return r.start;
    return r.start + " → " + r.end + " · " + days + " 天";
  }

  function insBtnText(r) {
    if (!r || !r.start || !r.end) return "—";
    if (r.all) return "全部日期 · " + (r.days || 0) + " 天";
    if (r.start === r.end) return r.start;
    return r.start + " → " + r.end.slice(5) + " · " + (r.days || 0) + " 天";
  }

  /* 弹层快捷项高亮：当前范围与某个预设完全一致时点亮 */
  function syncRangePresets(r) {
    var btns = document.querySelectorAll("#insDatePop .dp-q");
    if (!btns || !btns.length) return;
    var today = insTodayIso();
    Array.prototype.forEach.call(btns, function (b) {
      var p = b.getAttribute("data-rp-preset");
      var hit = false;
      if (r && r.all) hit = p === "all";
      else if (r && r.start && r.end) {
        var want = null;
        if (p === "1") want = { start: today, end: today };
        else if (p === "7") want = { start: addDaysIso(today, -6), end: today };
        else if (p === "30") want = { start: addDaysIso(today, -29), end: today };
        else if (p === "90") want = { start: addDaysIso(today, -89), end: today };
        else if (p === "month") want = insMonthRange(today.slice(0, 7));
        else if (p === "prev") want = insMonthRange(shiftMonth(today.slice(0, 7), -1));
        hit = !!want && want.start === r.start && want.end === r.end;
      }
      b.classList.toggle("on", hit);
    });
  }

  /* 所看月份不在当前筛选范围内时给出提示（翻月只换视图） */
  function renderHeatNotice(r) {
    var box = $("#insHeatNotice");
    if (!box) return;
    var ym = INS.calMonth || "";
    var inView = !!(r && r.start && r.end && ym >= r.start.slice(0, 7) && ym <= r.end.slice(0, 7));
    if (!ym || inView) { box.innerHTML = ""; return; }
    box.innerHTML = '<div class="heat-notice"><span>正在看 <b>' + esc(shortYm(ym)) + "</b>，当前筛选范围是 " +
      esc(insRangeText(r)) + "（翻月只换视图，不改整页范围）。</span>" +
      '<button type="button" class="link-btn" data-cal-set-month="' + esc(ym) + '">把范围切到该月</button></div>';
  }

  function renderInsights() {
    var d = INS.data;
    if (!d) return;
    var k = d.kpi || {};

    // 账号范围
    var sel = $("#insScope");
    if (sel) {
      var accts = d.accounts || [];
      var html = '<option value="">全部账号（' + accts.length + " 个）</option>" + accts.map(function (a) {
        return '<option value="' + esc(a.uid) + '">' + esc(a.label) + "（" + a.sessions + " 个会话）</option>";
      }).join("");
      if (sel.getAttribute("data-sig") !== html) { sel.innerHTML = html; sel.setAttribute("data-sig", html); }
      if (document.activeElement !== sel) sel.value = INS.uid;
    }
    // 时间范围标签（点击弹出日期选择器）
    // 选中的日历日期（当日）会同时收窄上方图表 / 统计 / 会话
    // 账号范围切换会影响整页；技能/工具/命令子卡片点击只影响会话列表

    // 索引状态
    var idx = d.index || {}, st = $("#insStatus");
    if (st) {
      if (idx.running) {
        st.hidden = false;
        st.className = "ins-status";
        $("#insStatusText").textContent = "正在建立索引… " + (idx.done || 0) + " / " + (idx.total || 0) + (idx.current ? " · " + idx.current : "");
        $("#insStatusBar").style.width = (idx.total ? (idx.done / idx.total * 100) : 0).toFixed(1) + "%";
      } else {
        st.hidden = false;
        st.className = "ins-status idle";
        var when = idx.last_indexed ? new Date(idx.last_indexed * 1000) : null;
        $("#insStatusText").textContent = "已索引 " + (idx.files || 0) + " 个转录文件 · " + (idx.sessions || 0) + " 个会话" +
          (when ? " · 索引于 " + pad2(when.getHours()) + ":" + pad2(when.getMinutes()) : "");
      }
    }

    // 筛选芯片
    var chips = [];
    if (INS.day) chips.push({ k: "day", label: "日期", val: INS.day });
    if (INS.skill) chips.push({ k: "skill", label: "技能", val: INS.skill });
    if (INS.tool) chips.push({ k: "tool", label: "工具", val: INS.tool });
    if (INS.cmd) chips.push({ k: "cmd", label: "命令", val: INS.cmd });
    if (INS.search) chips.push({ k: "search", label: "搜索", val: INS.search });
    var chipBox = $("#insChips");
    if (chipBox) {
      chipBox.hidden = !chips.length;
      chipBox.innerHTML = chips.map(function (c) {
        return '<span class="ins-chip"><em>' + c.label + "</em><b>" + esc(c.val) + '</b><button type="button" data-ins-clear="' + c.k + '" aria-label="移除筛选">×</button></span>';
      }).join("") + (chips.length > 1 ? '<button class="link-btn" data-ins-clear="all">清除全部</button>' : "") +
        '<span class="ins-filter-note">筛选同时作用于上方 KPI 与图表</span>';
    }

    // KPI
    var cmdTotal = ((d.tallies || {}).cmds || []).reduce(function (a, i) { return a + i.count; }, 0);
    var cells = [
      { label: "会话", val: compact(k.sessions), sub: (k.requests || 0) + " 次模型请求" },
      { label: "计费 Token", val: compact(k.total), sub: "输入 " + compact(k.input) + " · 输出 " + compact(k.output) },
      { label: "积分", val: fmtCredit(k.credits), sub: "本机真实计费" },
      { label: "缓存命中", val: pct(k.cache_rate, 1), sub: compact(k.cached) + " / " + compact(k.input) },
      { label: "轮次", val: compact(k.turns), sub: "用户发起的请求数" },
      { label: "工具调用", val: compact(k.tool_calls), sub: "命令执行 " + compact(cmdTotal) + " 次" },
      { label: "活跃时长", val: fmtDur(k.active_ms), sub: "压缩 " + (k.compactions || 0) + " 次 · 改动 " + (k.file_changes || 0) + " 处" }
    ];
    $("#insKpi").innerHTML = cells.map(function (c) {
      return '<div class="kpi-cell"><span class="eyebrow">' + c.label + '</span><div class="kpi-val">' + esc(c.val) +
        '</div><div class="kpi-sub">' + esc(c.sub) + "</div></div>";
    }).join("");

    // 用量图：优先用后端给的输入 / 缓存 / 输出拆解画堆叠柱；老数据回退到双柱
    var r = d.range || {};
    var bucketed = bucketDaily(d.daily || []);
    var daily = bucketed.rows;
    var rangeText = insRangeText(r);
    var btnText = $("#insDateBtnText");
    if (btnText) btnText.textContent = insBtnText(r);
    var noteEl = $("#insRangeNote");
    if (noteEl) noteEl.textContent = rangeText;
    var rpStart = $("#insRangeStart"), rpEnd = $("#insRangeEnd");
    if (rpStart && rpStart !== document.activeElement) rpStart.value = r.start || "";
    if (rpEnd && rpEnd !== document.activeElement) rpEnd.value = r.end || "";
    syncRangePresets(r);
    var bucketNote = bucketed.unit === "month" ? "范围较长，已按月聚合。" : (bucketed.unit === "week" ? "范围较长，已按周聚合（每根柱为该周合计）。" : "");
    if (hasStackFields(daily)) {
      $("#insChart").innerHTML = insStackSvg(daily);
      var sr = stackRows(daily);
      var sIn = 0, sOut = 0, sCache = 0;
      sr.forEach(function (x) { sIn += x.input; sOut += x.output; sCache += x.cached; });
      $("#insChartHint").textContent = "柱内自下而上为新增输入 / 缓存命中 / 输出，柱高为当日计费 Token 合计。" + bucketNote +
        (sIn > 0 ? "范围内缓存命中 " + pct(sCache / sIn, 1) + "（" + compact(sCache) + " / " + compact(sIn) + " 输入），输出 " + compact(sOut) + "。" : "");
    } else {
      $("#insChart").innerHTML = insChartSvgLegacy(daily);
      $("#insChartHint").textContent = "按每次模型请求的发起日期归集；两根柱各自按自身最大值归一化，便于看趋势而非绝对比例。" + bucketNote;
    }
    var lgStack = $("#insLegendStack"), lgLegacy = $("#insLegendLegacy");
    if (lgStack) lgStack.hidden = !hasStackFields(daily);
    if (lgLegacy) lgLegacy.hidden = hasStackFields(daily);
    var cTitle = $("#insChartTitle");
    if (cTitle) cTitle.textContent = hasStackFields(daily) ? "Token 构成" : "用量分布";

    // 构成
    var comp = d.composition || [];
    $("#insRing").innerHTML = ringSvg(comp, 152, 20, { value: compact(k.total), label: "计费 Token" });
    $("#insCompLegend").innerHTML = comp.map(function (it, i) {
      return '<div class="lg-row"><span class="lg-dot" style="background:' + COMP_COLORS[i % 7] + '"></span>' +
        '<span class="lg-name">' + esc(it.label) + '</span><span class="lg-share">' + pct(it.share) + "</span>" +
        '<span class="lg-val">' + compact(it.value) + "</span></div>";
    }).join("");
    var miss = Number(d.comp_missing_tokens || 0);
    $("#insCompNote").textContent = miss > 0 && k.total
      ? "覆盖 " + pct(1 - miss / k.total, 0)
      : "全量覆盖";

    // 热力图（压缩月历）：只展示 INS.calMonth 这一个月，翻月与整页范围解耦
    var cal = (INS.cal && INS.cal.month === INS.calMonth) ? INS.cal : null;
    if (!cal && d.calendar && d.calendar.month === INS.calMonth) cal = d.calendar;
    $("#insHeat").innerHTML = renderCalendar(cal);
    var heatHint = $("#insHeatHint");
    if (heatHint) {
      var calLabel = (cal && cal.month) ? shortYm(cal.month) : (INS.calMonth ? shortYm(INS.calMonth) : "—");
      var hintDay = INS.day || (r.start && r.start === r.end ? r.start : "");
      heatHint.textContent = hintDay
        ? "已选 " + hintDay + " · 再点一次取消"
        : calLabel + " · 点击某天查看当日详情";
    }
    renderHeatNotice(r);
    var t = d.tallies || {}, tt = d.tally_totals || {};
    $("#insSkills").innerHTML = tallyHtml(t.skills, "skill", INS.skill, INS.more.skill);
    $("#insTools").innerHTML = tallyHtml(t.tools, "tool", INS.tool, INS.more.tool);
    $("#insCmds").innerHTML = tallyHtml(t.cmds, "cmd", INS.cmd, INS.more.cmd);
    $("#insSkillCount").textContent = (tt.skills != null ? tt.skills : (t.skills || []).length) + " 个技能";
    $("#insToolCount").textContent = (tt.tools != null ? tt.tools : (t.tools || []).length) + " 个工具";
    $("#insCmdCount").textContent = (tt.cmds != null ? tt.cmds : (t.cmds || []).length) + " 个程序";
    syncMoreBtn("skill", (t.skills || []).length, tt.skills);
    syncMoreBtn("tool", (t.tools || []).length, tt.tools);
    syncMoreBtn("cmd", (t.cmds || []).length, tt.cmds);

    // 会话卡片
    var cards = d.sessions || [];
    $("#insSessCount").textContent = (d.sessions_total || cards.length) + " 个";
    var box = $("#insCards");
    if (!cards.length) {
      box.innerHTML = "";
      $("#insEmpty").hidden = false;
    } else {
      $("#insEmpty").hidden = true;
      if (INS.group) {
        var groups = {}, order = [];
        cards.forEach(function (c) {
          var g = c.workspace || "未记录工作区";
          if (!groups[g]) { groups[g] = []; order.push(g); }
          groups[g].push(c);
        });
        box.innerHTML = order.map(function (g) {
          return '<div class="ins-group-title">' + esc(g) + " · " + groups[g].length + " 个会话</div>" +
            groups[g].map(insCardHtml).join("");
        }).join("");
      } else {
        box.innerHTML = cards.map(insCardHtml).join("");
      }
      // 恢复上次展开的会话：刷新 / 定时重拉都不再把展开状态冲掉
      if (INS.openSids) {
        var openCards = box.querySelectorAll(".ins-card");
        for (var oi = 0; oi < openCards.length; oi++) {
          var osid = String(openCards[oi].getAttribute("data-ins-sid") || "");
          if (osid && INS.openSids[osid]) openCards[oi].classList.add("open");
        }
      }
      if (INS.focus) {
        var want = String(INS.focus), target = null, allCards = box.querySelectorAll(".ins-card");
        for (var fi = 0; fi < allCards.length; fi++) {
          if (String(allCards[fi].getAttribute("data-ins-sid")) === want) { target = allCards[fi]; break; }
        }
        if (target) {
          target.classList.add("open", "focus");
          INS.openSids[want] = true;
          if (target.scrollIntoView) target.scrollIntoView({ block: "center" });
        } else {
          showToast("没能在这个范围内找到该会话，可放宽时间范围后再试。", "info");
        }
        INS.focus = "";
      } else if (INS.openFirst) {
        var fc = box.querySelector(".ins-card");
        if (fc) fc.classList.add("open");
      }
    }
    // 回到离开前的滚动位置（只在恢复后的第一次渲染执行一次）
    if (INS.restoreScroll && state.view === "insights") {
      var ry = INS.restoreScroll;
      INS.restoreScroll = 0;
      try { window.scrollTo(0, ry); } catch (e) {}
    }
    insSaveView();
  }

  function insSaveRange() {
    try {
      if (INS.all) localStorage.setItem("wbt-ins-range", "all");
      else if (INS.start && INS.end) localStorage.setItem("wbt-ins-range", INS.start + "|" + INS.end);
      else localStorage.removeItem("wbt-ins-range");
    } catch (e) {}
  }

  /* ---------- 洞察页视图状态 ----------
     日期范围由 wbt-ins-range 单独记住；这里补齐「离开前在看什么」：
     排序 / 分组 / 搜索 / 技能工具命令筛选 / 账号范围 / 所看月份 / 展开的会话 / 滚动位置。
     刷新或重新打开后能回到原来的查看位置，而不是退回默认视图。 */
  var INS_VIEW_KEY = "wbt-ins-view";
  function insSaveView() {
    try {
      var open = [];
      Object.keys(INS.openSids || {}).forEach(function (k) { if (INS.openSids[k]) open.push(k); });
      if (open.length > 60) open = open.slice(-60);
      localStorage.setItem(INS_VIEW_KEY, JSON.stringify({
        sort: INS.sort || "recent", group: !!INS.group, search: INS.search || "",
        skill: INS.skill || "", tool: INS.tool || "", cmd: INS.cmd || "", uid: INS.uid || "",
        day: INS.day || "", calMonth: INS.calMonth || "", more: INS.more || {},
        open: open, scrollY: Math.round(window.scrollY || 0), ts: Date.now()
      }));
    } catch (e) {}
  }
  function insLoadView() {
    try {
      var raw = localStorage.getItem(INS_VIEW_KEY);
      if (!raw) return null;
      var v = JSON.parse(raw);
      return (v && typeof v === "object") ? v : null;
    } catch (e) { return null; }
  }
  function insApplySavedView(v) {
    if (!v) return;
    if (v.sort) INS.sort = String(v.sort);
    if (v.group) INS.group = true;
    ["search", "skill", "tool", "cmd", "uid"].forEach(function (k) {
      if (v[k]) INS[k] = String(v[k]);
    });
    // 单日筛选只在与已恢复的范围一致时才恢复，避免出现「范围是 7 天、芯片却写着某一天」
    if (v.day && !INS.all && INS.start && INS.start === INS.end && INS.start === v.day) INS.day = String(v.day);
    if (v.calMonth && /^\d{4}-\d{2}$/.test(v.calMonth)) INS.calMonth = v.calMonth;
    if (v.more) ["skill", "tool", "cmd"].forEach(function (k) { if (v.more[k]) INS.more[k] = true; });
    if (Array.isArray(v.open)) {
      INS.openSids = {};
      v.open.forEach(function (s) { INS.openSids[String(s)] = true; });
    }
    var y = Number(v.scrollY) || 0;
    if (y > 0) INS.restoreScroll = y;
  }

  /* ---------- 对话检索（全文关键词） ---------- */
  function hlEscapeReg(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

  function hlTerms(text, terms, markClass) {
    var src = String(text == null ? "" : text);
    var list = (terms || []).filter(function (t) { return t; }).map(String);
    if (!list.length) return esc(src);
    list.sort(function (a, b) { return b.length - a.length; });
    var re = new RegExp(list.map(hlEscapeReg).join("|"), "ig");
    var out = "", last = 0, m, guard = 0;
    while ((m = re.exec(src)) !== null && guard < 500) {
      guard++;
      if (!m[0]) { re.lastIndex++; continue; }
      out += esc(src.slice(last, m.index)) +
        "<mark" + (markClass ? ' class="' + markClass + '"' : "") + ">" + esc(m[0]) + "</mark>";
      last = m.index + m[0].length;
    }
    return out + esc(src.slice(last));
  }

  function fmtMsgTs(ms) {
    var n = Number(ms) || 0;
    if (!n) return "";
    var d = new Date(n < 1e12 ? n * 1000 : n);
    if (isNaN(d.getTime())) return "";
    return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) + " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes());
  }

  function copyPlainText(txt) {
    function fallback() {
      try {
        var ta = document.createElement("textarea");
        ta.value = txt; ta.style.position = "fixed"; ta.style.opacity = "0";
        document.body.appendChild(ta); ta.select();
        var ok = document.execCommand("copy");
        document.body.removeChild(ta);
        return ok;
      } catch (e) { return false; }
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(txt).then(function () { return true; }).catch(function () { return fallback(); });
    }
    return Promise.resolve(fallback());
  }

  function msgSearchParams(q) {
    var p = new URLSearchParams();
    p.set("q", q);
    if (INS.all) p.set("all", "1");
    else if (INS.start && INS.end) { p.set("start", INS.start); p.set("end", INS.end); }
    else p.set("days", String(INS.days || 7));
    if (INS.uid) p.set("uid", INS.uid);
    if (INS.msgAny) p.set("any", "1");
    p.set("limit", "40");
    p.set("per_session", "3");
    return "/api/insights/search?" + p.toString();
  }

  function runMsgSearch() {
    var inp = $("#insMsgSearch"), box = $("#insMsgResults"), clr = $("#insMsgClear");
    var q = (inp ? inp.value : "").trim();
    INS.msgQuery = q;
    if (INS.msgRetry) { clearTimeout(INS.msgRetry); INS.msgRetry = null; }
    if (!q) {
      INS.msgData = null;
      if (box) { box.hidden = true; box.innerHTML = ""; }
      if (clr) clr.hidden = true;
      return;
    }
    if (clr) clr.hidden = false;
    var seq = ++INS.msgSeq;
    INS.msgLoading = true;
    if (box) { box.hidden = false; box.innerHTML = '<div class="msg-res-empty">正在检索全部账号的对话正文…</div>'; }
    req(msgSearchParams(q)).then(function (d) {
      if (seq !== INS.msgSeq) return;
      INS.msgLoading = false;
      if (d && d.ok) {
        INS.msgData = d;
        renderMsgResults(d);
        var idx = d.index || {};
        var needWait = idx.running && INS.msgRetryN < 12;
        if (needWait) {
          INS.msgRetryN++;
          INS.msgRetry = setTimeout(function () { if (INS.msgQuery === q) runMsgSearch(); }, 2500);
        }
      } else {
        INS.msgData = null;
        if (box) box.innerHTML = '<div class="msg-res-empty">' + esc(msgOf(d || { ok: false })) + "</div>";
      }
    }).catch(function (e) {
      if (seq !== INS.msgSeq) return;
      INS.msgLoading = false;
      if (e && e.unauthorized) return handleUnauthorized();
      if (box) box.innerHTML = '<div class="msg-res-empty">检索失败：' + esc(String(e)) + "</div>";
    });
  }

  function renderMsgResults(d) {
    var box = $("#insMsgResults");
    if (!box) return;
    box.hidden = false;
    var terms = d.terms || [];
    var idx = d.index || {};
    var head = '<div class="msg-res-head-line"><span>「' + esc(d.query) + "」命中 " + (d.total_hits || 0) +
      " 条，涉及 " + (d.sessions_total || 0) + " 个会话" +
      (d.truncated ? "（命中较多，仅按最近 4000 条聚合）" : "") + "</span>" +
      "<span>" + (idx.running ? "索引后台更新中，结果稍后可能补齐…" : "") + "</span></div>";
    var list = d.sessions || [];
    if (!list.length) {
      var empty = "没有找到包含这些关键词的对话。";
      if (idx.running) empty = "全文索引正在后台建立（" + (idx.done || 0) + "/" + (idx.total || 0) + "），完成后会自动刷新…";
      box.innerHTML = head + '<div class="msg-res-empty">' + esc(empty) + "</div>";
      return;
    }
    box.innerHTML = head + list.map(function (s) {
      var hits = (s.matches || []).map(function (m) {
        return '<button type="button" class="msg-res-hit" data-msg-open="' + esc(s.id) + '" data-msg-idx="' + m.idx + '" title="在「查看会话」中定位到这条消息">' +
          '<div class="msg-res-hit-meta"><span>' + (m.role === "user" ? "我" : "助手") + "</span><span>" + esc(fmtMsgTs(m.ts)) + "</span></div>" +
          '<div class="msg-res-snip">' + hlTerms(m.snippet || "", terms) + "</div></button>";
      }).join("");
      var shown = (s.matches || []).length;
      var more = s.hits > shown ? '<div class="msg-res-more">共命中 ' + s.hits + " 条，仅展示最近 " + shown + " 条；点「查看会话」可在会话内查找全部。</div>" : "";
      return '<div class="msg-res">' +
        '<div class="msg-res-title"><span>' + hlTerms(s.title || "(无标题)", terms) + "</span>" +
        (s.account ? "<em>" + esc(s.account) + "</em>" : "") +
        (s.workspace ? '<span class="tag">' + esc(s.workspace) + "</span>" : "") +
        '<span class="tag">命中 ' + s.hits + "</span>" +
        '<button type="button" class="ins-view-btn" data-msg-view="' + esc(s.id) + '">查看会话</button></div>' +
        hits + more + "</div>";
    }).join("");
  }

  function insRangeDesc() {
    if (INS.all) return "全部日期";
    if (INS.start && INS.end) return INS.start === INS.end ? INS.start : INS.start + " 至 " + INS.end;
    return "近 " + (INS.days || 7) + " 天";
  }

  function insAccountDesc() {
    if (!INS.uid) return "全部账号";
    var d = INS.data || {};
    var hit = (d.accounts || []).filter(function (a) { return a.uid === INS.uid; })[0];
    return hit ? hit.label : INS.uid;
  }

  function buildAiSearchPrompt() {
    var q = (($("#insMsgSearch") || {}).value || "").trim();
    return "请用 workbuddy-toolbox 的对话检索命令（wb_toolbox.py search）帮我按语义筛选并汇总本机对话。\n\n" +
      "我想查的内容：" + (q || "（在这里写你想找的内容）") + "\n" +
      "范围：" + insRangeDesc() + "；账号：" + insAccountDesc() + "\n\n" +
      "请这样做：\n" +
      "1. 先运行 search 子命令检索（可换几组同义关键词；想放宽时加 --any 表示任一命中；限定日期用 --days 或 --start/--end，限定账号用 --account）。\n" +
      "2. 命中疑似相关后，用 --sid 读取该会话完整内容再确认，不要只凭片段下结论。\n" +
      "3. 最后按会话汇总：标题、账号、时间、相关要点（附原话短引），并列出你实际用过的关键词。";
  }

  /* ---------- 查看会话弹窗 ---------- */
  var SESS = { id: "", data: null, seq: 0, term: "", marks: [], markIdx: -1, flashTimer: null, findTimer: null };

  function sessMsgHtml(m, terms) {
    return '<div class="sess-msg role-' + (m.role === "user" ? "user" : "assistant") + '" id="sess-m-' + m.idx + '">' +
      '<div class="sess-msg-head"><b>' + (m.role === "user" ? "我" : "助手") + "</b><span>" + esc(fmtMsgTs(m.ts)) + "</span></div>" +
      '<div class="sess-msg-text">' + hlTerms(m.text || "", terms, "sess-mark") + "</div></div>";
  }

  function tocLabel(text) {
    var s = String(text || "").replace(/\s+/g, " ").trim();
    return s.length > 26 ? s.slice(0, 26) + "…" : (s || "(空)");
  }

  function closeSessionViewer() {
    var mask = $("#sessMask");
    if (mask) mask.classList.remove("show");
    SESS.seq++;
    SESS.id = "";
    SESS.data = null;
    SESS.marks = [];
    SESS.markIdx = -1;
    SESS.term = "";
    if (SESS.flashTimer) { clearTimeout(SESS.flashTimer); SESS.flashTimer = null; }
    if (SESS.findTimer) { clearTimeout(SESS.findTimer); SESS.findTimer = null; }
  }

  function openSessionViewer(sid, opts) {
    if (!sid) return;
    opts = opts || {};
    var mask = $("#sessMask");
    if (!mask) return;
    SESS.id = sid;
    SESS.data = null;
    SESS.term = "";
    SESS.marks = [];
    SESS.markIdx = -1;
    $("#sessTitle").textContent = "正在读取会话…";
    $("#sessSub").innerHTML = "";
    $("#sessFind").hidden = true;
    var fi = $("#sessFindInput");
    if (fi) fi.value = "";
    $("#sessFindCount").textContent = "0 / 0";
    $("#sessToc").innerHTML = "";
    $("#sessMsgs").innerHTML = '<div class="sess-empty">正在加载消息…</div>';
    mask.classList.add("show");
    loadSessionViewer(sid, opts, 0);
  }

  function loadSessionViewer(sid, opts, attempt) {
    var seq = ++SESS.seq;
    req("/api/insights/session?id=" + encodeURIComponent(sid)).then(function (d) {
      if (seq !== SESS.seq || SESS.id !== sid) return;
      if (!d || !d.ok) {
        $("#sessTitle").textContent = "查看会话";
        $("#sessMsgs").innerHTML = '<div class="sess-empty">' + esc(msgOf(d || { ok: false })) + "</div>";
        return;
      }
      SESS.data = d;
      renderSessionViewer(d, opts);
      var idx = d.index || {};
      if ((!d.messages || !d.messages.length) && idx.running && attempt < 12) {
        setTimeout(function () {
          if (SESS.id === sid && $("#sessMask").classList.contains("show")) loadSessionViewer(sid, opts, attempt + 1);
        }, 2500);
      }
    }).catch(function (e) {
      if (seq !== SESS.seq || SESS.id !== sid) return;
      if (e && e.unauthorized) return handleUnauthorized();
      $("#sessMsgs").innerHTML = '<div class="sess-empty">读取会话失败：' + esc(String(e)) + "</div>";
    });
  }

  function renderSessionViewer(d, opts) {
    opts = opts || {};
    $("#sessTitle").textContent = d.title || "(无标题)";
    var sub = [];
    if (d.account) sub.push('<span class="tag">' + esc(d.account) + "</span>");
    if (d.workspace) sub.push('<span class="tag">' + esc(d.workspace) + "</span>");
    sub.push("<span>" + (d.total || (d.messages || []).length) + " 条消息</span>");
    if (d.model) sub.push("<span>" + esc(d.model) + "</span>");
    if (d.truncated) sub.push('<span class="chip plain">仅展示前 ' + (d.messages || []).length + " 条</span>");
    $("#sessSub").innerHTML = sub.join("");
    var msgs = d.messages || [];
    var box = $("#sessMsgs");
    if (!msgs.length) {
      var run = d.index && d.index.running;
      box.innerHTML = '<div class="sess-empty">这个会话还没有可显示的消息' + (run ? "；全文索引正在后台建立，稍后会自动重试…" : "。") + "</div>";
      $("#sessToc").innerHTML = '<div class="sess-toc-empty">暂无目录</div>';
      return;
    }
    var anchors = msgs.filter(function (m) { return m.role === "user"; });
    if (!anchors.length) anchors = msgs;
    $("#sessToc").innerHTML = '<div class="sess-toc-title">目录 · 点击跳转</div>' + anchors.map(function (m, i) {
      return '<button type="button" class="sess-toc-item" data-sess-jump="' + m.idx + '" title="' + esc(String(m.text || "").slice(0, 160)) + '">' +
        "<em>" + (i + 1) + ".</em>" + esc(tocLabel(m.text)) + "</button>";
    }).join("");
    box.innerHTML = msgs.map(function (m) { return sessMsgHtml(m, null); }).join("");
    SESS.marks = [];
    SESS.markIdx = -1;
    if (opts.term) {
      var fi = $("#sessFindInput");
      if (fi) fi.value = opts.term;
      $("#sessFind").hidden = false;
      applySessFind(opts.term);
    }
    if (opts.idx != null && opts.idx !== "") {
      setTimeout(function () { jumpToSessMsg(opts.idx, true); }, 40);
    } else {
      box.scrollTop = 0;
    }
  }

  function jumpToSessMsg(idx, flash) {
    var box = $("#sessMsgs");
    if (!box) return;
    var el = document.getElementById("sess-m-" + idx);
    if (!el) return;
    try { box.scrollTo({ top: Math.max(0, el.offsetTop - 10), behavior: "smooth" }); }
    catch (e) { box.scrollTop = Math.max(0, el.offsetTop - 10); }
    if (flash) {
      el.classList.add("flash");
      if (SESS.flashTimer) clearTimeout(SESS.flashTimer);
      SESS.flashTimer = setTimeout(function () { el.classList.remove("flash"); }, 1800);
    }
  }

  function applySessFind(term) {
    var d = SESS.data;
    if (!d) return;
    var box = $("#sessMsgs");
    var t = String(term || "").trim();
    SESS.term = t;
    SESS.marks = [];
    SESS.markIdx = -1;
    var msgs = d.messages || [];
    if (!t) {
      box.innerHTML = msgs.map(function (m) { return sessMsgHtml(m, null); }).join("");
      $("#sessFindCount").textContent = "0 / 0";
      return;
    }
    var terms = t.split(/\s+/).filter(function (x) { return x; });
    box.innerHTML = msgs.map(function (m) { return sessMsgHtml(m, terms); }).join("");
    SESS.marks = $$("mark.sess-mark", box);
    if (!SESS.marks.length) {
      $("#sessFindCount").textContent = "0 / 0";
      return;
    }
    gotoSessMark(0);
  }

  function gotoSessMark(i) {
    if (!SESS.marks.length) {
      $("#sessFindCount").textContent = "0 / 0";
      return;
    }
    if (SESS.markIdx >= 0 && SESS.marks[SESS.markIdx]) SESS.marks[SESS.markIdx].classList.remove("cur");
    var n = SESS.marks.length;
    SESS.markIdx = ((i % n) + n) % n;
    var el = SESS.marks[SESS.markIdx];
    el.classList.add("cur");
    var box = $("#sessMsgs");
    if (box) {
      var top = Math.max(0, el.offsetTop - Math.round(box.clientHeight / 2));
      try { box.scrollTo({ top: top, behavior: "smooth" }); } catch (e) { box.scrollTop = top; }
    }
    $("#sessFindCount").textContent = (SESS.markIdx + 1) + " / " + n;
  }

  function insMonthRange(ym) {
    var b = monthBounds(ym);
    if (!b) return null;
    var today = insTodayIso();
    if (b.start <= today && b.end > today) b.end = today;
    return b;
  }

  /* 设置全局日期范围（整页：图表 / KPI / 技能工具命令统计 / 会话 同步变化） */
  function insSetRange(start, end, opts) {
    opts = opts || {};
    if (opts.all) { insSetAll(opts); return; }
    if (!start || !end) return;
    if (start > end) { var tmp = start; start = end; end = tmp; }
    INS.all = false;
    INS.start = start;
    INS.end = end;
    INS.day = opts.day || "";
    if (!opts.keepBefore) INS.beforeDay = null;
    INS.calMonth = opts.calMonth || end.slice(0, 7);
    INS.calPick = false;
    if (!opts.keepSid) INS.sid = "";
    insSaveRange();
    loadInsights();
  }

  /* 「全部日期」：不限制起止，后端从最早一条记录算到今天 */
  function insSetAll(opts) {
    opts = opts || {};
    INS.all = true;
    INS.start = "";
    INS.end = "";
    INS.day = "";
    INS.beforeDay = null;
    if (opts.calMonth) INS.calMonth = opts.calMonth;
    INS.calPick = false;
    if (!opts.keepSid) INS.sid = "";
    insSaveRange();
    loadInsights();
  }

  /* 翻月：只换月历视图，不改整页范围（范围要改用提示条上的「把范围切到该月」） */
  function insGotoMonth(ym) {
    if (!ym) return;
    INS.calMonth = ym;
    INS.calPick = false;
    if (INS.cal && INS.cal.month === ym) { renderInsights(); return; }
    insLoadCal(ym);
  }

  function insPickMonth(ym) { insGotoMonth(ym); }

  function insSetMonthRange(ym) {
    var r = insMonthRange(ym);
    if (!r) return;
    insSetRange(r.start, r.end, { calMonth: ym });
  }

  function toggleRangePop() {
    var pop = $("#insDatePop"), btn = $("#insDateBtn");
    if (!pop || !btn) return;
    var willShow = pop.hidden;
    pop.hidden = !willShow;
    btn.setAttribute("aria-expanded", willShow ? "true" : "false");
    if (willShow) {
      var r = (INS.data && INS.data.range) || {};
      var rs = $("#insRangeStart"), re = $("#insRangeEnd");
      if (rs) rs.value = INS.all ? "" : (r.start || INS.start || "");
      if (re) re.value = INS.all ? "" : (r.end || INS.end || "");
    }
  }
  function hideRangePop() {
    var pop = $("#insDatePop"), btn = $("#insDateBtn");
    if (pop) pop.hidden = true;
    if (btn) btn.setAttribute("aria-expanded", "false");
  }

  function insCurDay() {
    if (INS.day) return INS.day;
    return (!INS.all && INS.start && INS.start === INS.end) ? INS.start : "";
  }

  function insSelectDay(iso) {
    if (!iso) return;
    if (insCurDay() === iso) { insClearDay(); return; }
    // 记下选日之前的范围，取消选中时原样恢复（翻月解耦后尤其重要）
    INS.beforeDay = { all: INS.all, start: INS.start, end: INS.end };
    insSetRange(iso, iso, { day: iso, calMonth: iso.slice(0, 7), keepBefore: true });
  }

  /* 取消单日筛选：优先恢复选日之前的范围，没有快照时退回所看月份的整月 */
  function insClearDay() {
    var snap = INS.beforeDay;
    INS.beforeDay = null;
    INS.day = "";
    INS.sid = "";
    if (snap && (snap.all || (snap.start && snap.end))) {
      if (snap.all) { INS.all = true; INS.start = ""; INS.end = ""; }
      else { INS.all = false; INS.start = snap.start; INS.end = snap.end; }
      insSaveRange();
      loadInsights();
      return;
    }
    var mr = insMonthRange(INS.calMonth || insTodayIso().slice(0, 7));
    if (mr) insSetRange(mr.start, mr.end, { calMonth: INS.calMonth });
  }

  function insClear(key) {
    if (key === "all") {
      INS.skill = INS.tool = INS.cmd = INS.search = "";
      var si = $("#insSearch");
      if (si) si.value = "";
      insClearDay();
      return;
    }
    if (key === "search") {
      INS.search = "";
      var s2 = $("#insSearch");
      if (s2) s2.value = "";
    } else if (key === "day") {
      insClearDay();
      return;
    } else {
      INS[key] = "";
    }
    INS.sid = "";
    loadInsights();
  }

  var _showErrBar = showErrBar;
  showErrBar = function (msgs, opts) {
    // 洞察页与账号凭据无关：屏蔽总览的账号读取错误，但保留服务级错误（force）
    if (state.view === "insights" && !(opts && opts.force)) return;
    _showErrBar(msgs, opts);
  };

  var _setViewBase = setView;
  setView = function (view) {
    _setViewBase(view);
    if (view === "insights") {
      hideErrBar();
      loadInsights();
    } else if (state.data) {
      showErrBar(state.data.errors || []);
    }
  };

  document.addEventListener("click", function (ev) {
    var t = ev.target;
    if (!t || !t.closest) return;

    var moreBtn = t.closest("[data-ins-more]");
    if (moreBtn) {
      var mk = moreBtn.getAttribute("data-ins-more");
      if (mk) { INS.more[mk] = !INS.more[mk]; renderInsights(); }
      return;
    }

    var clearBtn = t.closest("[data-ins-clear]");
    if (clearBtn) { insClear(clearBtn.getAttribute("data-ins-clear")); return; }

    // ---- 对话检索 & 查看会话 ----
    var insView = t.closest("[data-ins-view]");
    if (insView) { ev.stopPropagation(); openSessionViewer(insView.getAttribute("data-ins-view")); return; }
    var msgOpen = t.closest("[data-msg-open]");
    if (msgOpen) {
      var midx = msgOpen.getAttribute("data-msg-idx");
      openSessionViewer(msgOpen.getAttribute("data-msg-open"), { idx: midx === null ? null : Number(midx), term: INS.msgQuery || "" });
      return;
    }
    var msgView = t.closest("[data-msg-view]");
    if (msgView) { openSessionViewer(msgView.getAttribute("data-msg-view"), { term: "" }); return; }
    if (t.closest("#insMsgGo")) { INS.msgRetryN = 0; runMsgSearch(); return; }
    if (t.closest("#insMsgClear")) {
      var mi = $("#insMsgSearch");
      if (mi) mi.value = "";
      INS.msgQuery = ""; INS.msgRetryN = 0;
      if (INS.msgRetry) { clearTimeout(INS.msgRetry); INS.msgRetry = null; }
      $("#insMsgResults").hidden = true;
      $("#insMsgResults").innerHTML = "";
      $("#insMsgClear").hidden = true;
      return;
    }
    if (t.closest("#insMsgCopy")) {
      copyPlainText(buildAiSearchPrompt()).then(function (ok) {
        showToast(ok ? "已复制给 AI 的检索指令，粘贴到 WorkBuddy 对话里即可让 AI 语义筛选并汇总。" : "复制失败，请手动复制检索框里的关键词。", ok ? "ok" : "err");
      });
      return;
    }
    if (t.closest("#sessCloseBtn")) { closeSessionViewer(); return; }
    if (t.closest("#sessSearchBtn")) {
      var sf = $("#sessFind");
      if (sf) {
        sf.hidden = !sf.hidden;
        if (!sf.hidden) { var sfi = $("#sessFindInput"); if (sfi) { sfi.focus(); sfi.select(); } }
      }
      return;
    }
    if (t.closest("#sessFindPrev")) { gotoSessMark(SESS.markIdx - 1); return; }
    if (t.closest("#sessFindNext")) { gotoSessMark(SESS.markIdx + 1); return; }
    var tocJump = t.closest("[data-sess-jump]");
    if (tocJump) {
      $$(".sess-toc-item").forEach(function (b) { b.classList.remove("on"); });
      tocJump.classList.add("on");
      jumpToSessMsg(tocJump.getAttribute("data-sess-jump"), true);
      return;
    }
    if (t.id === "sessMask") { closeSessionViewer(); return; }

    // ---- 月历热力图交互（翻月只换视图，不改整页范围） ----
    var calNav = t.closest("[data-cal-nav]");
    if (calNav) {
      var delta = Number(calNav.getAttribute("data-cal-nav")) || 0;
      if (delta) insGotoMonth(shiftMonth(INS.calMonth || insTodayIso().slice(0, 7), delta));
      return;
    }
    var calTitle = t.closest("[data-cal-toggle-picker]");
    if (calTitle) { INS.calPick = !INS.calPick; INS.calPickYear = 0; INS._calClickTs = Date.now(); renderInsights(); return; }
    var calPickM = t.closest("[data-cal-pick-month]");
    if (calPickM) { insPickMonth(calPickM.getAttribute("data-cal-pick-month")); return; }
    var calSetM = t.closest("[data-cal-set-month]");
    if (calSetM) { insSetMonthRange(calSetM.getAttribute("data-cal-set-month")); return; }
    var calToday = t.closest("[data-cal-today]");
    if (calToday) {
      var td = insTodayIso();
      insSetRange(td, td, { day: td, calMonth: td.slice(0, 7) });
      return;
    }
    var calClear = t.closest("[data-cal-clear-day]");
    if (calClear) { insClearDay(); return; }
    var calCell = t.closest("[data-cal-day]");
    if (calCell) { insSelectDay(calCell.getAttribute("data-cal-day")); return; }

    // ---- 工具条上的全局日期控件 ----
    var dateBtn = t.closest("#insDateBtn");
    if (dateBtn) { toggleRangePop(); return; }
    var rpPreset = t.closest("[data-rp-preset]");
    if (rpPreset) {
      var pv = rpPreset.getAttribute("data-rp-preset");
      var pEnd = insTodayIso();
      if (pv === "all") insSetAll({ calMonth: pEnd.slice(0, 7) });
      else if (pv === "month") insSetMonthRange(pEnd.slice(0, 7));
      else if (pv === "prev") insSetMonthRange(shiftMonth(pEnd.slice(0, 7), -1));
      else {
        var pn = Number(pv) || 7;
        insSetRange(addDaysIso(pEnd, -(pn - 1)), pEnd, { calMonth: pEnd.slice(0, 7) });
      }
      hideRangePop();
      return;
    }
    var rpBtn = t.closest("[data-rp]");
    if (rpBtn) {
      var act = rpBtn.getAttribute("data-rp");
      if (act === "apply") {
        var s1 = ($("#insRangeStart") || {}).value, e1 = ($("#insRangeEnd") || {}).value;
        if (!s1 || !e1) { showToast("请选择开始和结束日期；想看所有记录请点「全部」", "info"); return; }
        if (parseIsoDate(s1) && parseIsoDate(e1)) { insSetRange(s1, e1, { calMonth: e1.slice(0, 7) }); hideRangePop(); }
        else showToast("日期格式无效", "err");
      } else if (act === "clear") {
        insClearDay();
        hideRangePop();
      } else if (act === "cancel") {
        hideRangePop();
      }
      return;
    }
    var row = t.closest("[data-ins-kind]");
    if (row) {
      var kind = row.getAttribute("data-ins-kind"), key = row.getAttribute("data-ins-key");
      INS[kind] = INS[kind] === key ? "" : key;
      INS.sid = "";
      loadInsights();
      return;
    }
    var card = t.closest(".ins-card");
    if (card) {
      if (t.closest(".ins-prompt") || t.closest(".ins-card-actions")) return;
      card.classList.toggle("open");
      var csid = String(card.getAttribute("data-ins-sid") || "");
      if (csid) {
        if (card.classList.contains("open")) INS.openSids[csid] = true;
        else delete INS.openSids[csid];
        insSaveView();
      }
      return;
    }

    var re = t.closest('[data-act="insights_reindex"]');
    if (re) {
      req("/api/action", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "insights_reindex" }) })
        .then(function (d) {
          showToast(msgOf(d), d && d.ok ? "ok" : "err");
          setTimeout(loadInsights, 800);
          setTimeout(loadInsights, 2500);
          setTimeout(loadInsights, 6000);
        })
        .catch(function (e) {
          if (e && e.unauthorized) return handleUnauthorized();
          showToast("无法连接本地服务：" + e, "err");
        });
    }
  });

  document.addEventListener("change", function (ev) {
    var t = ev.target;
    if (!t) return;
    if (t.id === "insScope") { INS.uid = t.value || ""; INS.sid = ""; INS.calCache = {}; loadInsights(); }
    else if (t.id === "insSort") { INS.sort = t.value || "recent"; loadInsights(); }
    else if (t.id === "insGroup") { INS.group = !!t.checked; renderInsights(); }
    else if (t.id === "calYearSel") {
      INS.calPickYear = Number(t.value) || 0;
      // 切年只更新面板里的月份按钮，不改动当前月份数据
      var cal = INS.cal;
      if (cal && INS.calPickYear) {
        $$(".cal-mbtn").forEach(function (b) {
          var ym = b.getAttribute("data-cal-pick-month") || "";
          var mm = Number(ym.slice(5, 7));
          b.setAttribute("data-cal-pick-month", INS.calPickYear + "-" + pad2(mm));
          b.classList.toggle("on", INS.calPickYear === cal.year && mm === cal.month_num);
        });
      }
    } else if (t.id === "insRangeStart" || t.id === "insRangeEnd") {
      // 起止日期只改弹层里的值，点「应用」才生效；这里只在两者都填好时自动应用
      var ds = ($("#insRangeStart") || {}).value, de = ($("#insRangeEnd") || {}).value;
      if (ds && de && parseIsoDate(ds) && parseIsoDate(de)) {
        insSetRange(ds, de, { calMonth: de.slice(0, 7) });
        hideRangePop();
      }
    }
  });

  // 点击弹层外部时收起日期范围弹层与月份选择面板
  document.addEventListener("click", function (ev) {
    var t = ev.target;
    var pop = $("#insDatePop");
    if (pop && !pop.hidden) {
      if (!(t && t.closest && (t.closest("#insDatePop") || t.closest("#insDateBtn")))) hideRangePop();
    }
    if (INS.calPick && t && t.closest && !t.closest(".cal-head") && (Date.now() - (INS._calClickTs || 0) > 300)) {
      INS.calPick = false;
      INS.calPickYear = 0;
      if (INS.cal) renderInsights();
    }
  });

  // Esc 收起日期弹层 / 月份面板，并把焦点交还触发器
  document.addEventListener("keydown", function (ev) {
    if (ev.key !== "Escape" && ev.key !== "Esc") return;
    var pop = $("#insDatePop");
    if (pop && !pop.hidden) {
      hideRangePop();
      var btn = $("#insDateBtn");
      if (btn && btn.focus) btn.focus();
      return;
    }
    if (INS.calPick) {
      INS.calPick = false;
      INS.calPickYear = 0;
      if (INS.cal) renderInsights();
    }
  });

  /* ---------- 对话卡：Tab 切换 / 行点击定位 / 行尾迁移 ---------- */
  document.addEventListener("click", function (ev) {
    var t = ev.target;
    if (!t || !t.closest) return;

    var tabBtn = t.closest("#convSeg .seg-btn");
    if (tabBtn) {
      var tab = tabBtn.getAttribute("data-conv-tab");
      if (tab && tab !== state.convTab) {
        state.convTab = tab;
        try { localStorage.setItem("wbt-conv-tab", tab); } catch (e) {}
        if (state.data) renderConversations(state.data, viewModel(state.data));
      }
      return;
    }

    var actBtn = t.closest("[data-conv-act]");
    if (actBtn) {
      if (actBtn.getAttribute("data-conv-act") === "migrate") {
        openInMigration(actBtn.getAttribute("data-conv-sid") || "", actBtn.getAttribute("data-conv-uid") || "");
      }
      return;
    }

    var convRow = t.closest(".conv-row");
    if (convRow) {
      openInInsights(convRow.getAttribute("data-conv-sid") || "");
      return;
    }
  });

  document.addEventListener("keydown", function (ev) {
    if (ev.key !== "Enter" && ev.key !== " ") return;
    var t = ev.target;
    if (!t || !t.closest) return;
    if (t.closest("[data-conv-act]")) return;
    var convRow = t.closest(".conv-row");
    if (!convRow) return;
    ev.preventDefault();
    openInInsights(convRow.getAttribute("data-conv-sid") || "");
  });

  (function () {
    var si = $("#insSearch");
    if (!si) return;
    si.addEventListener("input", function () {
      clearTimeout(INS.timer);
      INS.timer = setTimeout(function () {
        INS.search = si.value || "";
        INS.sid = "";
        loadInsights();
      }, 260);
    });
  })();

  (function () {
    var mm = $("#insMsgSearch");
    if (mm) {
      mm.addEventListener("keydown", function (ev) {
        if (ev.key === "Enter") { ev.preventDefault(); INS.msgRetryN = 0; runMsgSearch(); }
        if (ev.key === "Escape") {
          ev.stopPropagation();
          mm.value = ""; INS.msgQuery = ""; INS.msgRetryN = 0;
          $("#insMsgResults").hidden = true;
          $("#insMsgResults").innerHTML = "";
          $("#insMsgClear").hidden = true;
        }
      });
    }
    var ma = $("#insMsgAny");
    if (ma) ma.addEventListener("change", function () {
      INS.msgAny = !!ma.checked;
      if ((INS.msgQuery || "").trim()) { INS.msgRetryN = 0; runMsgSearch(); }
    });
    var sf = $("#sessFindInput");
    if (sf) sf.addEventListener("input", function () {
      if (SESS.findTimer) clearTimeout(SESS.findTimer);
      var v = sf.value || "";
      SESS.findTimer = setTimeout(function () { applySessFind(v); }, 180);
    });
  })();

  document.addEventListener("keydown", function (ev) {
    var mask = $("#sessMask");
    if (!mask || !mask.classList.contains("show")) return;
    if (ev.key === "Escape" || ev.key === "Esc") {
      ev.preventDefault();
      closeSessionViewer();
      return;
    }
    if (document.activeElement && document.activeElement.id === "sessFindInput" && ev.key === "Enter") {
      ev.preventDefault();
      gotoSessMark(SESS.markIdx + (ev.shiftKey ? -1 : 1));
    }
  });

  (function () {
    var today = insTodayIso();
    try {
      var saved = localStorage.getItem("wbt-ins-range");
      if (saved === "all") {
        INS.all = true;                       // 记住上次选了「全部日期」
      } else if (saved && saved.indexOf("|") > 0) {
        var sp = saved.split("|");
        if (parseIsoDate(sp[0]) && parseIsoDate(sp[1])) {
          INS.start = sp[0] <= sp[1] ? sp[0] : sp[1];
          INS.end = sp[0] <= sp[1] ? sp[1] : sp[0];
        }
      }
    } catch (e) {}
    if (!INS.all && (!INS.start || !INS.end)) {
      try {
        var sd = Number(localStorage.getItem("wbt-ins-days"));
        if ([1, 7, 30].indexOf(sd) >= 0) INS.days = sd;
      } catch (e) {}
      try {
        var qd = new URLSearchParams(window.location.search);
        if (qd.get("ins_days")) INS.days = Number(qd.get("ins_days")) || INS.days;
      } catch (e) {}
      INS.end = today;
      INS.start = addDaysIso(today, -(INS.days - 1));
    }
    INS.calMonth = INS.all ? today.slice(0, 7) : INS.end.slice(0, 7);
    // 恢复上次的查看位置：排序 / 分组 / 搜索 / 筛选 / 账号范围 / 所看月份 / 展开的会话 / 滚动位置
    insApplySavedView(insLoadView());
    try {
      var q = new URLSearchParams(window.location.search);
      if (q.get("ins_days")) INS.days = Number(q.get("ins_days")) || INS.days;
      ["uid", "day", "skill", "tool", "cmd", "search", "sort"].forEach(function (k) {
        var v = q.get("ins_" + k);
        if (v) INS[k] = v;
      });
      if (q.get("ins_group") === "1") INS.group = true;
      if (q.get("ins_open") === "1") INS.openFirst = true;
      if (q.get("sid")) { INS.sid = q.get("sid"); INS.focus = q.get("sid"); }
      if (q.get("ins_more")) {
        q.get("ins_more").split(",").forEach(function (k) { if (INS.more[k] !== undefined) INS.more[k] = true; });
      }
      var si2 = $("#insSearch");
      if (si2 && INS.search) si2.value = INS.search;
      var so = $("#insSort");
      if (so && INS.sort) so.value = INS.sort;
      var gp = $("#insGroup");
      if (gp) gp.checked = !!INS.group;
    } catch (e) {}
  })();

  // 洞察页的定时刷新统一放在初始化末尾：只在「可见 + 停留在洞察页」时运行

  // 洞察页滚动位置节流保存，刷新后回到离开前的位置
  var insScrollTimer = null;
  window.addEventListener("scroll", function () {
    if (state.view !== "insights") return;
    clearTimeout(insScrollTimer);
    insScrollTimer = setTimeout(insSaveView, 400);
  }, { passive: true });
  window.addEventListener("pagehide", function () {
    if (state.view === "insights") insSaveView();
  });

  /* ---------- 事件 ---------- */
  document.addEventListener("click", function (ev) {
    var target = ev.target;
    if (!target || !target.closest) return;

    var dayBtn = target.closest("#daysSeg .seg-btn");
    if (dayBtn) { setDays(dayBtn.getAttribute("data-days")); return; }

    var viewBtn = target.closest("[data-view]");
    if (viewBtn && !viewBtn.hasAttribute("data-act")) {
      setView(viewBtn.getAttribute("data-view"));
      return;
    }
    var btn = target.closest("[data-act]");
    if (!btn) return;
    var act = btn.getAttribute("data-act"), name = btn.getAttribute("data-name") || "";

    if (act === "refresh") { loadState(); return; }
    if (act === "sess_invert") {
      visibleSessions().forEach(function (s) {
        if (state.checked.has(s.id)) state.checked.delete(s.id); else state.checked.add(s.id);
      });
      renderSessions();
      return;
    }
    if (act === "sess_clear") {
      state.checked.clear();
      renderSessions();
      return;
    }
    if (state.busy) return;

    if (act === "restart_service") {
      uiConfirm("重启本地服务？\n用于恢复凭据读取异常等状态；页面会自动重新连接，约 2 秒。", "重启", { danger: true }).then(function (ok) {
        if (!ok) return;
        doAction({ action: "restart_service" }, "正在重启本地服务…", function () {
          setTimeout(function () { location.reload(); }, 3200);
        });
      });
      return;
    }
    if (act === "launch_client") {
      if (state.data && state.data.client_running) { loadState(); return; }
      doAction({ action: "launch_client" }, "正在启动 WorkBuddy…");
      return;
    }
    if (act === "checkin" || act === "checkin_one") {
      var ckName = name;
      if (act === "checkin" && state.scope !== "all") {
        var cur = accountItems(state.data || {}).filter(function (i) { return i.uid === state.scope; })[0];
        if (cur && cur.bound && cur.name) ckName = cur.name;
      }
      var ckPayload = { action: "checkin" };
      if (ckName) ckPayload.name = ckName;
      doAction(ckPayload, ckName ? "正在为「" + ckName + "」签到…" : "正在为全部账号签到…");
      return;
    }
    if (act === "travel_refresh") { loadTravel({ force: true }); return; }
    if (act === "travel_depart" || act === "travel_claim") {
      // 手动版：只在你点按钮时操作，成功/失败都如实回显，然后重新读取一次状态
      var tvName = btn.getAttribute("data-name") || "";
      var tvLabel = tvName || "当前登录账号";
      var tvToast = showToast((act === "travel_depart" ? "正在为「" : "正在为「") + tvLabel + (act === "travel_depart" ? "」派出猫猫…" : "」领取奖励…"), "info", true);
      setBusy(true);
      req("/api/action", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: act, name: tvName }) })
        .then(function (d) {
          setBusy(false);
          var res = d && d.result;
          var kind = (d && d.ok) ? ((res === "TRAVEL_DEPARTED" || res === "TRAVEL_CLAIMED") ? "ok" : "info") : "err";
          updateToast(tvToast, msgOf(d), kind);
          loadTravel({ force: true });
        })
        .catch(function (e) {
          setBusy(false);
          if (e && e.unauthorized) return handleUnauthorized();
          updateToast(tvToast, "无法连接本地服务：" + e, "err");
        });
      return;
    }
    if (act === "bind") {
      var inp = $("#bindName"), nm = (inp && inp.value || "").trim();
      if (!nm) { showToast("请先填写账号名称（如 主号 / 小号）。", "err"); if (inp) inp.focus(); return; }
      req("/api/action", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "bind", name: nm }) })
        .then(function (d) {
          showToast(msgOf(d), d && d.ok ? "ok" : "err");
          if (d && d.ok) { if (inp) inp.value = ""; loadState(); }
        })
        .catch(function (e) {
          if (e && e.unauthorized) return handleUnauthorized();
          showToast("无法连接本地服务：" + e, "err");
        });
      return;
    }
    if (act === "switch") {
      var running = !!(state.data && state.data.client_running);
      var qs = running
        ? "确认切换到「" + name + "」？\n\nWorkBuddy 将关闭并自动重启，当前对话会中断。\n\n切换期间本面板的本地服务可能短暂失联，页面会自动等待并在恢复后同步；若超过 2 分钟仍无响应，请手动刷新页面。"
        : "确认切换到「" + name + "」？\n\nWorkBuddy 当前未运行：会直接改用该账号的登录态，下次打开 WorkBuddy 即以此账号登录。";
      uiConfirm(qs, "切换", { danger: true }).then(function (ok) {
        if (!ok) return;
        doAction({ action: "switch", name: name, launch: running }, running ? "正在安排切换到「" + name + "」…" : "正在切换登录态…", function (d) {
          if (d && (d.result === "ALREADY_ACTIVE" || d.result === "SWITCHED")) return;
          var target = poolAccounts(state.data || {}).filter(function (a) { return a.name === name; })[0] ||
            accountItems(state.data || {}).filter(function (a) { return a.name === name; })[0];
          watchSwitch(name, target && target.uid, d && d.op_id);
        });
      });
      return;
    }
    if (act === "probe_account") {
      // 单账号重试：只重新检查这一个账号，不切换、不影响其他账号
      var pToast = showToast("正在重新检查「" + name + "」…", "info", true);
      setBusy(true);
      req("/api/action", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "probe_account", name: name }) })
        .then(function (d) {
          setBusy(false);
          var stt = d && d.state;
          var kind = (d && d.ok && stt === "ok") ? "ok" : ((stt === "unauthorized" || stt === "failed") ? "err" : ((d && d.ok) ? "ok" : "err"));
          updateToast(pToast, msgOf(d), kind);
          if (state.data) loadState({ force: true });
        })
        .catch(function (e) {
          setBusy(false);
          if (e && e.unauthorized) return handleUnauthorized();
          updateToast(pToast, "无法连接本地服务：" + e, "err");
        });
      return;
    }
    if (act === "login_account") {
      startLogin(name);
      return;
    }
    if (act === "remove") {
      uiConfirm("移除账号绑定「" + name + "」？\n只删除本机保存的登录态快照，不影响账号本身。", "移除", { danger: true }).then(function (ok) {
        if (ok) doAction({ action: "remove_account", name: name }, "正在移除绑定…");
      });
      return;
    }
    if (act === "migrate" || act === "migrate_preview" || act === "migrate_all") {
      var to = ($("#migrateTo") || {}).value || "";
      var fromUid = ($("#migrateFrom") || {}).value || "";
      if (!fromUid) { showToast("请先选择来源账号。", "err"); return; }
      if (!to) { showToast("还没有目标账号：请先在「账号与接力」里绑定另一个账号。", "err"); return; }
      var fromAcc = accountByUid(fromUid);
      var toAcc = boundTargets().filter(function (a) { return a.name === to; })[0];
      if (fromAcc && toAcc && String(fromAcc.uid) === String(toAcc.uid)) {
        showToast("来源与目标是同一个账号，请更换其中一个。", "err");
        return;
      }
      var fromLabel = fromAcc ? (fromAcc.label || fromAcc.name || fromAcc.uid) : "所选账号";
      var ids = Array.from(state.checked), full = !!($("#fullOpt") || {}).checked;
      var wantAll = act === "migrate_all";

      // 未勾选不再被解释为「全部」：必须显式选择；全量迁移只能走「迁移全部…」这个独立入口
      if (!wantAll && !ids.length) {
        showToast("请先勾选要迁移的对话。若要迁移该账号的全部对话，请点「迁移全部…」。", "err");
        var firstChk = $("#sessList .sess-check");
        if (firstChk && firstChk.focus) firstChk.focus();
        return;
      }
      var pickedN = ids.length;
      var payload = { to: to, from_uid: fromUid, ids: wantAll ? [] : ids, all: wantAll, full: full };
      if (act === "migrate_preview") {
        if (state.busy) return;
        setBusy(true);
        var t = showToast("正在生成预览…", "info", true);
        req("/api/action", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(Object.assign({ action: "migrate_preview" }, payload)) })
          .then(function (d) {
            setBusy(false);
            if (d && d.ok) { removeToast(t); openPreview(d, payload); }
            else updateToast(t, msgOf(d), "err");
          })
          .catch(function (e) {
            setBusy(false);
            if (e && e.unauthorized) return handleUnauthorized();
            updateToast(t, "无法连接本地服务：" + e, "err");
          });
        return;
      }
      var totalN = (state.sessions || []).length;
      var q = wantAll
        ? "全量迁移：将把「" + fromLabel + "」的" + (totalN > 0 ? "全部 " + totalN + " 个本地对话" : "全部本地对话") +
          (pickedN ? "（含当前勾选的 " + pickedN + " 个）" : "") + "迁移到「" + to + "」"
        : "将把「" + fromLabel + "」勾选的 " + ids.length + " 个对话迁移到「" + to + "」";
      q += (full ? "（完整迁移：对话 / 空间 / 记忆 / 连接器 / 自动化 / 云端映射）" : "（仅迁移对话）") +
        "。\n\n迁移是移动，原账号不再显示；会先自动备份，可回滚。继续？";
      uiConfirm(q, wantAll ? "迁移全部" : "迁移", { danger: true }).then(function (ok) {
        if (ok) doAction(Object.assign({ action: "migrate" }, payload), "正在迁移，请稍候…");
      });
      return;
    }
    if (act === "rollback") {
      uiConfirm("回滚最近一次迁移？\n将还原对话归属、空间合并、记忆 / 连接器文件、自动化归属与云端映射。", "回滚", { danger: true }).then(function (ok) {
        if (ok) doAction({ action: "rollback" }, "正在回滚…");
      });
      return;
    }
    if (act === "relay") {
      var rt = ($("#relayTo") || {}).value || "";
      var ids2 = Array.from(state.checked), all2 = ids2.length === 0;
      var th = Number(($("#autoThreshold") || {}).value);
      var tgt = rt || ((state.data && state.data.pool) || {}).recommended_next || "接力下一站";
      var q2 = "立即接力到「" + tgt + "」？\n将把" + (all2 ? "全部本地对话" : "勾选的 " + ids2.length + " 个对话") + "连同记忆、连接器迁移过去，然后自动切换账号并重启 WorkBuddy。";
      uiConfirm(q2, all2 ? "迁移全部并接力" : "立即接力", { danger: true }).then(function (ok) {
        if (ok) {
          var targetAcc = poolAccounts(state.data || {}).filter(function (a) { return a.name === tgt; })[0];
          doAction({ action: "relay", to: rt, ids: ids2, all: all2, threshold: isFinite(th) && th >= 0 ? th : null }, "正在接力，请稍候…", function (d) {
            // 接力结果分开显示：对话迁移结果单独一条，账号切换结果由 watchSwitch 跟进
            var mig = d && d.migration;
            if (d && d.result === "RELAY_PARTIAL") {
              if (mig && mig.done) {
                showToast("对话已迁移：共 " + (mig.count || 0) + " 个" + (mig.report ? "（" + mig.report + "）" : ""), "ok", true);
              }
              showToast("账号切换未能启动：" + ((d.error && d.error.message) || "未知原因"), "err", true);
              return;
            }
            var tinfo = (d && d.target) || {};
            var nm = tinfo.name || targetAcc && targetAcc.name || tgt;
            var tuid = tinfo.uid || (targetAcc && targetAcc.uid);
            if (d && d.op_id) watchSwitch(nm, tuid, d.op_id);
            else if (mig && mig.done) {
              showToast("对话已迁移：共 " + (mig.count || 0) + " 个" + (mig.report ? "（" + mig.report + "）" : ""), "ok", true);
            }
          });
        }
      });
      return;
    }
    if (act === "relay_auto") {
      var on = !!($("#autoRelay") || {}).checked;
      var th2 = Number(($("#autoThreshold") || {}).value), ev2 = Number(($("#autoEvery") || {}).value);
      var p2 = { action: "relay_auto", enable: on, threshold: isFinite(th2) ? th2 : null, every: isFinite(ev2) ? ev2 : null };
      if (on) {
        uiConfirm("开启自动接力：当前账号余额 ≤ " + (isFinite(th2) ? th2 : 30) + " 分时，自动迁移全部对话并切换到下一个可用账号（WorkBuddy 会重启）。继续？", "开启", { danger: true }).then(function (ok) {
          if (ok) doAction(p2, "正在保存自动接力设置…");
        });
      } else {
        doAction(p2, "正在保存自动接力设置…");
      }
      return;
    }
  });

  document.addEventListener("change", function (ev) {
    var t = ev.target;
    if (!t) return;
    if (t.classList && t.classList.contains("sess-check")) {
      if (t.checked) state.checked.add(t.getAttribute("data-id")); else state.checked.delete(t.getAttribute("data-id"));
      updatePicked();
    } else if (t.id === "checkAll") {
      var all = t.checked;
      visibleSessions().forEach(function (s) { if (all) state.checked.add(s.id); else state.checked.delete(s.id); });
      renderSessions();
    } else if (t.id === "sessSort") {
      state.sort = t.value === "title" ? "title" : "time";
      try { localStorage.setItem("wbt-sess-sort", state.sort); } catch (e) {}
      renderSessions();
    } else if (t.id === "scopeSel") {
      state.scope = t.value || "all";
      try { localStorage.setItem("wbt-scope", state.scope); } catch (e) {}
      if (state.data) render(state.data);
    } else if (t.id === "migrateFrom") {
      state.fromUid = t.value || "";
      state.checked.clear();
      renderRouteMeta();
      loadSessions(state.fromUid);
    } else if (t.id === "migrateTo") {
      state.toName = t.value || "";
      renderRouteMeta();
    }
  });

  $("#bindName") && $("#bindName").addEventListener("keydown", function (e) {
    if (e.key === "Enter") {
      var b = document.querySelector('[data-act="bind"]');
      if (b) b.click();
    }
  });

  (function () {
    var si = $("#sessSearch");
    if (!si) return;
    var timer = null;
    si.addEventListener("input", function () {
      clearTimeout(timer);
      timer = setTimeout(function () {
        state.query = si.value || "";
        renderSessions();
      }, 120);
    });
  })();

  (function () {
    var mask = $("#previewMask"), close = $("#previewClose"), go = $("#previewGo");
    if (!mask) return;
    close.addEventListener("click", closePreview);
    mask.addEventListener("click", function (e) { if (e.target === mask) closePreview(); });
    document.addEventListener("keydown", function (e) { if (e.key === "Escape" && mask.classList.contains("show")) closePreview(); });
    go.addEventListener("click", function () {
      var p = pendingMigrate;
      closePreview();
      if (!p) return;
      var fa = accountByUid(p.from_uid);
      var fromLabel = fa ? (fa.label || fa.name || fa.uid) : "所选账号";
      var q = "将把「" + fromLabel + "」的" + (p.all ? "全部本地对话" : "勾选的 " + p.ids.length + " 个对话") + "迁移到「" + p.to + "」" +
        (p.full ? "（完整迁移）" : "（仅迁移对话）") + "。\n\n迁移是移动，原账号不再显示；会先自动备份，可回滚。继续？";
      uiConfirm(q, p.all ? "迁移全部" : "迁移", { danger: true }).then(function (ok) {
        if (ok) doAction(Object.assign({ action: "migrate" }, p), "正在迁移，请稍候…", function () {
          state.checked.clear();
          loadSessions(state.fromUid, true);
        });
      });
    });
  })();

  /* ---------- 主题 ---------- */
  (function () {
    var root = document.documentElement, key = "wbt-theme";
    var saved = null;
    try { saved = localStorage.getItem(key); } catch (e) {}
    var mq = window.matchMedia("(prefers-color-scheme: dark)");
    var forced = null;
    try { forced = new URLSearchParams(window.location.search).get("theme"); } catch (e) {}
    function apply(t) { root.setAttribute("data-theme", t); }
    apply(forced === "dark" || forced === "light" ? forced : (saved || (mq.matches ? "dark" : "light")));
    var btn = $("#themeToggle");
    if (btn) btn.addEventListener("click", function () {
      var cur = root.getAttribute("data-theme") === "dark" ? "light" : "dark";
      apply(cur);
      try { localStorage.setItem(key, cur); } catch (e) {}
    });
  })();

  /* ---------- 自定义下拉：替换原生 <select> 弹层 ----------
     原生 select 保留在 DOM 里（视觉隐藏），现有代码读 .value / 监听 change 的逻辑全部照旧生效；
     这里只接管「展开列表」这一段交互与外观。 */
  var CSEL = { open: null, seq: 0 };

  function cselOnDocDown(ev) {
    var o = CSEL.open;
    if (!o) return;
    var t = ev.target;
    if (t && (o.pop.contains(t) || o.btn.contains(t))) return;
    cselClose();
  }
  function cselOnReflow(ev) {
    var o = CSEL.open;
    if (!o) return;
    if (ev && ev.type === "scroll" && ev.target && ev.target !== document && o.pop.contains(ev.target)) return;
    var r = o.btn.getBoundingClientRect();
    if (!r.width || !r.height || r.bottom < 0 || r.top > window.innerHeight || r.right < 0 || r.left > window.innerWidth) { cselClose(); return; }
    cselPlace(o);
  }
  // 触发器被隐藏（切视图、折叠卡片）时弹层必须跟着收起，否则会残留在原地挡住新内容
  function cselOnTick() {
    var o = CSEL.open;
    if (!o) return;
    var r = o.btn.getBoundingClientRect();
    if (!r.width || !r.height || !document.contains(o.btn)) cselClose();
  }
  function cselClose() {
    var o = CSEL && CSEL.open;
    if (!o) return;
    CSEL.open = null;
    o.pop.hidden = true;
    o.btn.setAttribute("aria-expanded", "false");
    o.wrap.classList.remove("is-open");
    document.removeEventListener("mousedown", cselOnDocDown, true);
    window.removeEventListener("scroll", cselOnReflow, true);
    window.removeEventListener("resize", cselOnReflow, true);
    if (o.timer) { clearInterval(o.timer); o.timer = 0; }
  }
  function cselPlace(o) {
    var r = o.btn.getBoundingClientRect();
    var pop = o.pop, gap = 6, pad = 8;
    var vw = window.innerWidth, vh = window.innerHeight;
    pop.style.minWidth = Math.round(r.width) + "px";
    pop.style.maxWidth = Math.max(Math.round(r.width), Math.min(360, vw - pad * 2)) + "px";
    var below = vh - r.bottom - gap - pad, above = r.top - gap - pad;
    var maxH = Math.max(150, Math.min(340, Math.max(below, above)));
    pop.style.maxHeight = maxH + "px";
    var h = Math.min(pop.scrollHeight, maxH);
    var top = (below >= h || below >= above) ? r.bottom + gap : r.top - gap - h;
    var left = Math.max(pad, Math.min(r.left, vw - pop.offsetWidth - pad));
    pop.style.top = Math.round(top) + "px";
    pop.style.left = Math.round(left) + "px";
  }
  function cselRender(o) {
    var sel = o.sel, html = "";
    Array.prototype.forEach.call(sel.options, function (op, i) {
      var on = i === sel.selectedIndex;
      html += '<div class="csel-opt' + (on ? " is-on" : "") + (op.disabled ? " is-disabled" : "") +
        '" role="option" aria-selected="' + (on ? "true" : "false") + '" data-i="' + i + '">' +
        '<span class="csel-txt">' + esc(op.text) + "</span>" +
        '<svg class="csel-ck" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>' +
        "</div>";
    });
    o.pop.innerHTML = html || '<div class="csel-none">没有可选项</div>';
    o.hi = -1;
  }
  function cselSync(o) {
    var sel = o.sel;
    var opts = Array.prototype.slice.call(sel.options);
    var sig = opts.map(function (op) { return op.value + "\u0001" + op.text + "\u0001" + (op.disabled ? 1 : 0); }).join("\u0002") +
      "\u0003" + sel.selectedIndex + "\u0003" + (sel.disabled ? 1 : 0);
    if (sig === o.sig) return;
    o.sig = sig;
    var cur = sel.selectedIndex >= 0 ? sel.options[sel.selectedIndex] : null;
    o.val.textContent = cur ? cur.text : "请选择";
    o.btn.title = cur ? cur.text : "";
    o.btn.disabled = !!sel.disabled;
    o.btn.classList.toggle("is-empty", !cur);
    if (!o.pop.hidden) cselRender(o);
  }
  function cselOpen(o) {
    if (CSEL.open && CSEL.open !== o) cselClose();
    CSEL.open = o;
    o.sig = null; cselSync(o);
    cselRender(o);
    o.pop.hidden = false;
    o.wrap.classList.add("is-open");
    o.btn.setAttribute("aria-expanded", "true");
    cselPlace(o);
    var on = o.pop.querySelector(".is-on");
    if (on && on.scrollIntoView) on.scrollIntoView({ block: "nearest" });
    document.addEventListener("mousedown", cselOnDocDown, true);
    window.addEventListener("scroll", cselOnReflow, true);
    window.addEventListener("resize", cselOnReflow, true);
    if (o.timer) clearInterval(o.timer);
    o.timer = setInterval(cselOnTick, 200);
  }
  function cselPick(o, i) {
    var sel = o.sel, op = sel.options[i];
    if (!op || op.disabled) return;
    var changed = sel.selectedIndex !== i;
    sel.value = op.value;                       // 走被接管的 setter，同步触发按钮文案
    cselClose();
    o.btn.focus();
    if (changed) sel.dispatchEvent(new Event("change", { bubbles: true }));
  }
  function cselMove(o, dir) {
    var items = Array.prototype.slice.call(o.pop.querySelectorAll(".csel-opt"));
    if (!items.length) return;
    var cur = o.hi >= 0 ? o.hi : items.indexOf(o.pop.querySelector(".is-on"));
    var next = Math.max(0, Math.min(items.length - 1, cur + dir));
    o.hi = next;
    items.forEach(function (el, i) { el.classList.toggle("is-hi", i === next); });
    items[next].scrollIntoView({ block: "nearest" });
  }

  function enhanceSelect(sel) {
    if (!sel || sel.__csel) return;
    var wrap = document.createElement("div");
    wrap.className = "csel" + (sel.className ? " " + sel.className.replace(/\bselect\b/g, "").trim() : "");
    sel.parentNode.insertBefore(wrap, sel);
    wrap.appendChild(sel);
    sel.classList.add("csel-native");
    sel.setAttribute("tabindex", "-1");
    sel.setAttribute("aria-hidden", "true");

    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "csel-btn";
    btn.id = "csel-btn-" + (++CSEL.seq);
    btn.setAttribute("aria-haspopup", "listbox");
    btn.setAttribute("aria-expanded", "false");
    if (sel.getAttribute("aria-label")) btn.setAttribute("aria-label", sel.getAttribute("aria-label"));
    btn.innerHTML = '<span class="csel-val"></span>' +
      '<svg class="csel-caret" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>';
    wrap.appendChild(btn);

    var pop = document.createElement("div");
    pop.className = "csel-pop";
    pop.setAttribute("role", "listbox");
    pop.hidden = true;
    document.body.appendChild(pop);

    var o = { sel: sel, wrap: wrap, btn: btn, pop: pop, val: btn.querySelector(".csel-val"), sig: null, hi: -1 };
    sel.__csel = o;
    pop.setAttribute("aria-labelledby", btn.id);

    // 接管实例的 value 写入：外部代码 sel.value = x 时按钮文案同步刷新
    var desc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value");
    if (desc && desc.set) {
      Object.defineProperty(sel, "value", {
        configurable: true,
        get: function () { return desc.get.call(sel); },
        set: function (v) { desc.set.call(sel, v); cselSync(o); }
      });
    }
    if (window.MutationObserver) {
      new MutationObserver(function () { cselSync(o); })
        .observe(sel, { childList: true, subtree: true, attributes: true, attributeFilter: ["disabled", "label"] });
    }

    btn.addEventListener("click", function (ev) {
      ev.preventDefault();
      if (CSEL.open === o) cselClose(); else cselOpen(o);
    });
    btn.addEventListener("keydown", function (ev) {
      var k = ev.key;
      if (k === "ArrowDown" || k === "ArrowUp" || k === "Enter" || k === " ") {
        ev.preventDefault();
        if (CSEL.open !== o) { cselOpen(o); if (k === "ArrowUp") cselMove(o, -1); else if (k === "ArrowDown") cselMove(o, 1); }
        else if (k === "ArrowDown") cselMove(o, 1);
        else if (k === "ArrowUp") cselMove(o, -1);
        else {
          var items = o.pop.querySelectorAll(".csel-opt");
          if (o.hi >= 0 && items[o.hi]) cselPick(o, Number(items[o.hi].getAttribute("data-i")));
          else cselClose();
        }
      } else if (k === "Escape") {
        if (CSEL.open === o) { ev.preventDefault(); cselClose(); }
      } else if (k === "Tab") {
        cselClose();
      }
    });
    pop.addEventListener("click", function (ev) {
      var it = ev.target.closest ? ev.target.closest(".csel-opt") : null;
      if (!it) return;
      cselPick(o, Number(it.getAttribute("data-i")));
    });
    pop.addEventListener("mousemove", function (ev) {
      var it = ev.target.closest ? ev.target.closest(".csel-opt") : null;
      if (!it) return;
      var items = Array.prototype.slice.call(o.pop.querySelectorAll(".csel-opt"));
      var i = items.indexOf(it);
      if (i < 0 || i === o.hi) return;
      o.hi = i;
      items.forEach(function (el, j) { el.classList.toggle("is-hi", j === i); });
    });

    cselSync(o);
  }

  function enhanceAllSelects() {
    $$("select.select").forEach(enhanceSelect);
  }

  /* ---------- 初始化 ---------- */
  enhanceAllSelects();
  watchCharts();
  try {
    var savedDays = Number(localStorage.getItem("wbt-days"));
    if ([7, 14, 30].indexOf(savedDays) >= 0) state.days = savedDays;
    var savedSort = localStorage.getItem("wbt-sess-sort");
    if (savedSort === "title" || savedSort === "time") state.sort = savedSort;
    var savedScope = localStorage.getItem("wbt-scope");
    if (savedScope) state.scope = savedScope;
    var savedTab = localStorage.getItem("wbt-conv-tab");
    if (savedTab === "top" || savedTab === "recent") state.convTab = savedTab;
    var sortSel = $("#sessSort");
    if (sortSel) sortSel.value = state.sort;
  } catch (e) {}
  $$("#daysSeg .seg-btn").forEach(function (b) {
    b.classList.toggle("active", Number(b.getAttribute("data-days")) === state.days);
  });

  var initView = "overview";
  try {
    var qs = new URLSearchParams(window.location.search);
    initView = qs.get("view") || localStorage.getItem("wbt-view") || "overview";
    if (qs.get("scope")) state.scope = qs.get("scope");
    if (qs.get("from")) state.fromUid = qs.get("from");
    if (qs.get("to")) state.toName = qs.get("to");
    if (qs.get("sel")) { state.pendingSelect = qs.get("sel"); state.pendingUid = qs.get("from") || ""; }
    if (qs.get("tab") === "recent" || qs.get("tab") === "top") state.convTab = qs.get("tab");
  } catch (e) {}
  setView(initView);
  // 首屏：账号池先显示初始加载态（四态：初始加载 / 空 / 失败 / 成功）
  var poolGrid0 = $("#poolGrid");
  if (poolGrid0) poolGrid0.innerHTML = '<div class="pool-card pool-skel"><span class="skel-dot"></span>正在加载账号与积分…</div>';

  // 卡片右上角下拉：［每日签到 / 派猫猫旅行］，刷新后回到上次的选择
  var modeSel = $("#cardModeSel");
  if (modeSel) {
    modeSel.addEventListener("change", function () { setCardMode(modeSel.value); });
    var savedMode = "";
    try { savedMode = localStorage.getItem("wbt-card-mode") || ""; } catch (e) {}
    setCardMode(savedMode === "travel" ? "travel" : "checkin");

  // 派猫猫旅行：自动模式开关与每日固定触发时间
  var travelAutoSaving = false;
  function saveTravelAutoSetting() {
    var chk = $("#travelAutoChk"), tm = $("#travelAutoTime");
    if (!chk || !tm || travelAutoSaving) return;
    travelAutoSaving = true;
    var payload = { action: "travel_auto", enabled: !!chk.checked, time: tm.value || "08:00" };
    req("/api/action", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) })
      .then(function (d) {
        travelAutoSaving = false;
        var ok = d && d.ok;
        showToast(msgOf(d), ok ? "ok" : "err");
        if (ok) {
          if (state.data && state.data.config) {
            state.data.config.travel_auto = !!chk.checked;
            state.data.config.travel_time = tm.value || "08:00";
          }
          if (state.data) {
            state.data.travel_auto = state.data.travel_auto || {};
            state.data.travel_auto.enabled = !!chk.checked;
            state.data.travel_auto.time = tm.value || "08:00";
          }
          syncTravelAutoUi();
          loadState({ force: true });
          setTimeout(function () { if (state.cardMode === "travel") loadTravel({ force: true }); }, 1500);
        } else {
          loadState({ force: true });
        }
      })
      .catch(function (e) {
        travelAutoSaving = false;
        if (e && e.unauthorized) return handleUnauthorized();
        showToast("无法连接本地服务：" + e, "err");
        syncTravelAutoUi();
      });
  }
  var taChk = $("#travelAutoChk"), taTm = $("#travelAutoTime");
  if (taChk) taChk.addEventListener("change", saveTravelAutoSetting);
  if (taTm) taTm.addEventListener("change", saveTravelAutoSetting);
  }

  // 登录弹窗按钮
  var loginCancelBtn = $("#loginCancel");
  if (loginCancelBtn) loginCancelBtn.addEventListener("click", function () {
    if (state.login && state.login.timer) cancelLogin(); else closeLogin();
  });
  var loginCloseBtn = $("#loginClose");
  if (loginCloseBtn) loginCloseBtn.addEventListener("click", closeLogin);
  var loginMaskEl = $("#loginMask");
  if (loginMaskEl) loginMaskEl.addEventListener("click", function (e) { if (e.target === loginMaskEl) closeLogin(); });

  // 前台刷新跟着可见性与焦点走：隐藏时暂停，回到前台立即补一次
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "hidden") return;
    if (state.busy) return;
    if (state.view === "insights") { if (!INS.loading) loadInsights(); return; }
    if (!$("#modalMask").classList.contains("show") && !(loginMaskEl && loginMaskEl.classList.contains("show"))) loadState({ force: true });
  });
  window.addEventListener("focus", function () {
    if (document.visibilityState === "hidden" || state.busy) return;
    if (state.view === "insights") {
      if (!INS.loading && Date.now() - lastInsAt > 20000) loadInsights();
    } else if (Date.now() - lastLoadedAt > 20000) {
      loadState();
    }
  });

  loadState({ force: true });

  setInterval(function () {
    if (state.view === "insights") return; // 洞察页有自己的刷新节奏
    if (state.busy || document.visibilityState === "hidden") return;
    if ($("#modalMask").classList.contains("show") || (loginMaskEl && loginMaskEl.classList.contains("show"))) return;
    loadState();
  }, 30000);
  // 洞察页节奏同样只在可见且停留在洞察页时运行（切换页面/隐藏即跳过）
  setInterval(function () {
    if (state.view !== "insights" || document.visibilityState === "hidden") return;
    if (state.busy || INS.loading) return;
    if (INS.data && INS.data.index && INS.data.index.running) { loadInsights(); return; }
    if (Date.now() - lastInsAt < 12000) return;
    loadInsights();
  }, 15000);
})();
