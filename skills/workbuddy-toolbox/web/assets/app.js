(function () {
  "use strict";

  var TOKEN = window.WBT_TOKEN || "";
  var state = {
    data: null, checked: new Set(), busy: false, view: "overview", days: 7, scope: "all",
    query: "", sort: "time", convTab: "top", pendingSelect: "", pendingUid: "", sessionsReq: 0,
    fromUid: "", toName: "", sessions: [], sessionsUid: "", sessionsLoading: false, sessionsError: "",
    reqSeq: 0, watch: null, login: null, loginBusy: false,
    cardMode: "checkin", travel: null, travelAt: 0, travelLoading: false, travelError: "", travelSeq: 0,
    relayChecked: new Set(), relayScope: "picked", relayMode: "move", relayUid: "", relaySessions: []
  };
  var lastLoadedAt = 0;
  var lastInsAt = 0;

  var VIEW_META = {
    overview: { title: "总览", sub: "积分、签到与用量一览" },
    accounts: { title: "账号与接力", sub: "绑定、切换账号，管理积分池与接力顺序" },
    insights: { title: "上下文洞察", sub: "搜正文读全文、查看副本来源，也能看用量与统计图表" },
    migration: { title: "对话迁移", sub: "把对话复制或移到另一个账号；也能设分组跟着切号一起走" }
  };

  var EXTRA_LABEL = {
    spaces: "所在空间",
    memory: "长期记忆",
    connectors: "连接器配置",
    automations: "定时自动化任务",
    cloud_mapping: "云端同步"
  };

  function $(s, root) { return (root || document).querySelector(s); }
  function $$(s, root) { return Array.prototype.slice.call((root || document).querySelectorAll(s)); }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function safeHexColor(c) {
    var s = String(c == null ? "" : c);
    return /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(s) ? s : "#00BE97";
  }
  function setHtmlIfChanged(el, html) {
    if (!el) return;
    if (el._wbtLastHtml === html && el.childNodes.length) return;
    el.innerHTML = html;
    el._wbtLastHtml = html;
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
      var extraEl = null;
      $("#modalMsg").textContent = text;
      if (opts && opts.extraHtml) {
        extraEl = document.createElement("div");
        extraEl.innerHTML = opts.extraHtml;
        $("#modalMsg").parentNode.insertBefore(extraEl, $("#modalMsg").nextSibling);
      }
      ok.textContent = okText || "确认";
      mask.setAttribute("data-danger", danger ? "1" : "0");
      mask.style.zIndex = "135";
      mask.classList.add("show");
      function done(v) {
        if (opts && typeof opts.beforeClose === "function") opts.beforeClose();
        mask.classList.remove("show");
        if (extraEl && extraEl.parentNode) extraEl.parentNode.removeChild(extraEl);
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

  // 带可勾选项的确认框：返回 Promise<{ok:boolean, checked:boolean}>
  function uiConfirmCheck(text, okText, checkboxLabel, defaultChecked, danger, extraOpts) {
    return new Promise(function (resolve) {
      var mask = $("#modalMask"), ok = $("#modalOk"), cancel = $("#modalCancel");
      var old = $("#modalExtraCheck"); if (old) old.remove();
      var oldWrap = $("#switchLaneWrap"); if (oldWrap && oldWrap.parentNode) oldWrap.parentNode.removeChild(oldWrap.parentNode);
      var extraEl = null;
      $("#modalMsg").textContent = text;
      if (extraOpts && extraOpts.extraHtml) {
        extraEl = document.createElement("div");
        extraEl.innerHTML = extraOpts.extraHtml;
        $("#modalMsg").parentNode.insertBefore(extraEl, $("#modalMsg").nextSibling);
      }
      ok.textContent = okText || "确认";
      var wrap = document.createElement("label");
      wrap.className = "check-label mg-modal-check";
      wrap.id = "modalExtraCheck";
      wrap.style.marginTop = "12px";
      wrap.style.display = "flex";
      var cb = document.createElement("input");
      cb.type = "checkbox"; cb.className = "chk"; cb.checked = !!defaultChecked;
      wrap.appendChild(cb);
      var sp = document.createElement("span");
      sp.textContent = checkboxLabel || "本次同时按规则随迁分组会话";
      wrap.appendChild(sp);
      if (extraEl) $("#modalMsg").parentNode.insertBefore(wrap, extraEl.nextSibling);
      else $("#modalMsg").parentNode.insertBefore(wrap, $("#modalMsg").nextSibling);
      mask.setAttribute("data-danger", danger ? "1" : "0");
      mask.style.zIndex = "135";
      mask.classList.add("show");
      function done(v) {
        if (extraOpts && typeof extraOpts.beforeClose === "function") extraOpts.beforeClose();
        mask.classList.remove("show");
        if (extraEl && extraEl.parentNode) extraEl.parentNode.removeChild(extraEl);
        if (wrap.parentNode) wrap.parentNode.removeChild(wrap);
        ok.removeEventListener("click", onOk);
        cancel.removeEventListener("click", onNo);
        mask.removeEventListener("click", onMask);
        document.removeEventListener("keydown", onKey);
        resolve({ ok: v, checked: !!cb.checked });
      }
      function onOk() { done(true); }
      function onNo() { done(false); }
      function onMask(e) { if (e.target === mask) done(false); }
      function onKey(e) { if (e.key === "Escape") done(false); }
      ok.addEventListener("click", onOk);
      cancel.addEventListener("click", onNo);
      mask.addEventListener("click", onMask);
      document.addEventListener("keydown", onKey);
      (danger === false ? ok : cancel).focus();
    });
  }

  function doAction(payload, pendingText, afterOk, opts) {
    opts = opts || {};
    if (state.busy) { if (typeof opts.onBusy === "function") opts.onBusy(); return null; }
    setBusy(true);
    var toast = opts.toast || showToast(pendingText || "处理中…", "info", true);
    if (opts.toast) toast = updateToast(toast, pendingText || "处理中…", "info", true);
    return req("/api/action", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) })
      .then(function (d) {
        setBusy(false);
        var ok = !!(d && d.ok);
        var partial = !!(d && d.result === "RELAY_PARTIAL");
        var kind = ok ? "ok" : (partial ? "info" : "err");
        if (ok && d.state && d.state !== "ok") kind = "err";
        if (!ok && !partial && typeof opts.onFail === "function") {
          try { opts.onFail(d); } catch (e0) {}
        }
        // 切号预检/启动失败时常伴随解释与处理建议，保持提示条不自动消失，避免用户漏看
        var keepVisible = (kind === "err" && (payload.action === "switch" || payload.action === "relay"));
        toast = updateToast(toast, msgOf(d), kind, keepVisible);
        if (d && ok && payload.action === "launch_client") {
          setTimeout(loadState, 2500);
          setTimeout(loadState, 9000);
          return d;
        }
        // 接力部分成功（对话已迁移、但切换没排上）也要把迁移结果和切换失败分开交代
        if (d && (ok || partial) && typeof afterOk === "function") {
          afterOk(d);
          if (d.result !== "RESTART_SCHEDULED") loadState();
          return d;
        }
        var liveSwitch = payload.action === "switch" && payload.launch !== false;
        if (d && ok && !liveSwitch && d.result !== "RELAY_SCHEDULED" && d.result !== "RESTART_SCHEDULED") { loadState(); return d; }
        return d;
      })
      .catch(function (e) {
        setBusy(false);
        if (typeof opts.onNetErr === "function") { try { opts.onNetErr(e); } catch (e1) {} }
        if (e && e.unauthorized) { handleUnauthorized(); return null; }
        toast = updateToast(toast, "无法连接本地服务：" + e, "err");
        return null;
      });
  }

  var SWITCH_STAGE_FALLBACK = {
    queued: "排队中", closing: "正在关闭客户端", transferring: "正在随迁分组会话", writing: "正在写入登录态",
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

  function watchSwitch(name, uid, opId, opts) {
    opts = opts || {};
    stopWatch();
    var label = name || "目标账号";
    var tries = 0, max = 180;              // 轻量轮询（前 15 次 1s、之后 1.5s），最多约 4.5 分钟
    var down = 0, lastStage = "", lastHint = "", migrationShown = false;
    var t0 = Date.now();
    var pendingText = opts.pendingText || ("已排队：正在切换到「" + label + "」…");
    var toast = showToast(pendingText, "info", true);
    var W = {
      timer: 0, cancelled: false, opId: opId || "", toast: toast,
      early: !!opts.early, baseId: "", baseChecked: false
    };
    state.watch = W;
    // 提示条上加「停止等待」：只停止轮询，后台流程可能仍在进行
    var oldX = $(".t-x", toast);
    var cancelBtn = document.createElement("button");
    cancelBtn.className = "t-act";
    cancelBtn.type = "button";
    cancelBtn.textContent = "停止等待";
    toast.insertBefore(cancelBtn, oldX || null);
    function cleanupTimers() {
      W.cancelled = true;
      if (W.timer) clearTimeout(W.timer);
      if (state.watch === W) state.watch = null;
      if (cancelBtn.parentNode) cancelBtn.parentNode.removeChild(cancelBtn);
    }
    W.cancelLocal = cleanupTimers;
    W.setPending = function (t) { pendingText = t || pendingText; lastHint = ""; };
    cancelBtn.addEventListener("click", function () {
      if (W.cancelled) return;
      cleanupTimers();
      req("/api/action", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "switch_cancel", op_id: W.opId }) })
        .catch(function () {});
      toast = updateToast(toast, "已停止等待（后台流程可能仍在进行，不会自动撤销）。可点刷新查看当前状态。", "info");
      W.toast = toast;
    });

    function nextDelay() { return tries <= 15 ? 1000 : 1500; }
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
        toast = updateToast(toast, down > 0
          ? "切换到「" + label + "」后本地服务未恢复，页面无法确认结果。请手动刷新页面；若仍异常，请查看 switch.log。"
          : "已等待约 4.5 分钟，仍未收到「" + label + "」的切换完成信号。请手动刷新页面确认。", "err", true);
        W.toast = toast;
        return;
      }
      req("/api/switch-state").then(function (d) {
        if (W.cancelled) return;
        if (!d || !d.ok) { W.timer = setTimeout(tick, nextDelay()); return; }
        down = 0;
        var st = d.switch_state || null;
        var mine;
        if (W.early && !W.opId) {
          // 预检+计划阶段 worker 尚未写出新状态文件：记录点击时旧状态 id 并排除，避免误读上一次切号结果
          if (!W.baseChecked) { W.baseId = st ? String(st.id || "") : ""; W.baseChecked = true; }
          if (st && String(st.id || "") && String(st.id || "") !== W.baseId) {
            mine = true;  // 新 worker 已写入新 op_id 的状态，直接接管并锁定
          } else {
            mine = false;
            if (pendingText && pendingText !== lastHint) {
              lastHint = pendingText;
              toast = updateToast(toast, pendingText, "info", true);
              W.toast = toast;
            }
            W.timer = setTimeout(tick, nextDelay());
            return;
          }
        } else {
          mine = st && (!W.opId || String(st.id) === String(W.opId));
        }
        if (mine) {
          W.opId = st.id || W.opId;
          if (st.kind === "relay") showMigration(st.migration);
          var stage = st.stage || "queued";
          if (stage === "failed" || (stage === "done" && st.ok === false)) {
            finish();
            toast = updateToast(toast, "切换到「" + label + "」失败：" + (st.message || st.code || "未知原因"), "err", true);
            W.toast = toast;
            loadState();
            return;
          }
          if (stage === "done") {
            finish();
            var secs = Math.max(1, Math.round((Date.now() - t0) / 1000));
            if (st.code === "RUNTIME_NOT_FOUND") {
              toast = updateToast(toast, "登录态已写入，但未找到 WorkBuddy 启动器，请手动打开客户端（用时约 " + secs + " 秒）。", "warn", true);
            } else {
              toast = updateToast(toast, "账号已切换到「" + label + "」（用时约 " + secs + " 秒）。", "ok");
            }
            W.toast = toast;
            loadState();
            return;
          }
          lastStage = stage;
          toast = updateToast(toast, "正在切换到「" + label + "」→ " + stageLabel(st) + "…", "info", true);
          W.toast = toast;
          W.timer = setTimeout(tick, nextDelay());
          return;
        }
        // 仅在服务端完全没有 switch-state 记录（旧版服务或状态文件被清理）且已完成 early 确认时，
        // 才退回按当前登录账号判断；只要有正在进行的切换状态或已知其它 id 的状态，绝不因「当前已是目标 uid」提前判成功。
        var cur = (d.account || {}).uid;
        if (!st && (!W.early || !!W.opId) && uid && String(cur) === String(uid)) {
          finish();
          var secs2 = Math.max(1, Math.round((Date.now() - t0) / 1000));
          toast = updateToast(toast, "账号已切换到「" + label + "」（用时约 " + secs2 + " 秒）。", "ok");
          W.toast = toast;
          loadState();
          return;
        }
        var hint = pendingText || ("正在切换到「" + label + "」…等待客户端完成");
        if (W.opId) hint = "正在切换到「" + label + "」…等待客户端完成";
        if (hint !== lastHint) {
          lastHint = hint;
          toast = updateToast(toast, hint, "info", true);
          W.toast = toast;
        }
        W.timer = setTimeout(tick, nextDelay());
      }).catch(function () {
        if (W.cancelled) return;
        down++;
        if (down === 3) {
          toast = updateToast(toast, "本地服务暂时失联（客户端正在重启）。正在等待恢复…若超过 3 分钟无响应，请手动刷新页面。", "err", true);
          W.toast = toast;
        }
        W.timer = setTimeout(tick, nextDelay());
      });
    }
    W.timer = setTimeout(tick, opts.immediate === false ? 900 : 120);
    return W;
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
    if (state.login) { state.login.timer = 0; state.login.active = false; }
    state.login = null;
  }
  function loginInProgress() {
    var L = state.login;
    return !!(L && L.active !== false && !L.completed);
  }
  function closeLogin() {
    stopLogin();
    var mask = $("#loginMask");
    if (mask) mask.classList.remove("show");
    state.loginBusy = false;
    var btn = $("#loginCancel");
    if (btn) btn.disabled = false;
  }
  function closeLoginFromChrome() {
    if (loginInProgress()) cancelLogin();
    else closeLogin();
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
  function startAddAccount(opts) {
    opts = opts || {};
    if (state.busy) { showToast("有操作正在进行，请稍候。", "err"); return; }
    setBusy(true);
    var bind = String(opts.bind || "").trim();
    var variant = opts.variant === "ai" ? "ai" : "cn";
    var payload = { action: "login_start", variant: variant };
    if (bind) payload.bind = bind;
    req("/api/action", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) })
      .then(function (d) {
        setBusy(false);
        if (!d || !d.ok) { showToast(msgOf(d), "err"); return; }
        showToast(d.report || "已发起添加账号授权", "ok");
        openLoginDialog(d, bind, { addNew: true, onDone: opts.onDone });
      })
      .catch(function (e) {
        setBusy(false);
        if (e && e.unauthorized) return handleUnauthorized();
        showToast("发起失败：" + e, "err");
      });
  }

  function probeAccount(name, afterDone) {
    if (!name || state.busy) return;
    var toast = showToast("正在查询「" + name + "」的积分与签到…", "info", true);
    req("/api/action", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "probe_account", name: name }) })
      .then(function (d) {
        updateToast(toast, msgOf(d), d && d.ok ? "ok" : "err");
        loadState({ force: true }).then(function () {
          if (typeof afterDone === "function") { try { afterDone(d); } catch (e0) {} }
        });
      })
      .catch(function (e) {
        if (e && e.unauthorized) return handleUnauthorized();
        updateToast(toast, "查询失败：" + e, "err");
      });
  }

  function openLoginDialog(d, name, opts) {
    opts = opts || {};
    stopLogin();
    var isAdd = !!opts.addNew;
    var mask = $("#loginMask"), link = $("#loginLink"), title = $("#loginTitle"), desc = $("#loginDesc"), cancel = $("#loginCancel");
    var L = { loginId: d.loginId, name: name, timer: 0, startedAt: Date.now(), addNew: isAdd, onDone: opts.onDone || null, active: true, completed: false };
    state.login = L;
    var url = d.verificationUri || "";
    title.textContent = isAdd ? "添加账号（浏览器授权登录）" : "重新登录此账号：" + name;
    desc.textContent = isAdd
      ? "已向 WorkBuddy 官方申请授权（" + (d.variant_label || "国内版") + "）。点击下方按钮在浏览器完成登录，成功后自动加密保存凭据并加入账号池，不替换当前桌面登录。"
      : "已向 WorkBuddy 官方申请授权（" + (d.variant_label || "国内版") + "）。请在浏览器打开下方链接并完成登录，授权完成后这里会自动确认账号并更新登录态。";
    link.textContent = url;
    link.href = url;
    $("#loginCopy").onclick = function () {
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(url).then(function () { showToast("授权链接已复制到剪贴板。", "ok"); }, function () { showToast("复制失败，请手动选中链接复制。", "err"); });
        } else { showToast("当前环境不支持自动复制，请手动选中链接复制。", "err"); }
      } catch (e) { showToast("复制失败，请手动选中链接复制。", "err"); }
    };
    var incBtn = $("#loginOpenIncognito"), normBtn = $("#loginOpenNormal");
    function fallbackOpen(u) { try { window.open(u, "_blank", "noopener"); } catch (e) {} }
    function openBrowser(mode) {
      if (!url) { setLoginStatus("授权链接缺失，无法打开浏览器。", "err"); return; }
      var targetBtn = mode === "incognito" ? incBtn : normBtn;
      if (targetBtn) targetBtn.disabled = true;
      req("/api/action", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "login_open_browser", loginId: L.loginId, url: url, mode: mode }) })
        .then(function (r) {
          if (targetBtn) targetBtn.disabled = false;
          if (!r || r.ok === false) {
            fallbackOpen(url);
            var failMsg = msgOf(r || {});
            setLoginStatus(failMsg + "（已直接打开授权链接）", "err");
            return;
          }
          if (r.fallback || r.mode_used === "normal") {
            var note = r.report || "已用普通窗口打开。";
            setLoginStatus(note, "info");
            showToast(note, "info");
          }
        })
        .catch(function (e) {
          if (targetBtn) targetBtn.disabled = false;
          fallbackOpen(url);
          showToast("无法调用本地浏览器打开，已直接打开授权链接。", "err");
        });
    }
    if (incBtn) { incBtn.disabled = false; incBtn.onclick = function () { openBrowser("incognito"); }; }
    if (normBtn) { normBtn.disabled = false; normBtn.onclick = function () { openBrowser("normal"); }; }
    cancel.disabled = false;
    cancel.textContent = "取消登录";
    mask.classList.add("show");
    setLoginStatus("等待浏览器授权…（完成后自动确认，请勿关闭此窗口）", "info");
    // 默认自动调起无痕窗口一次；本地能力不可用或失败时回退普通 window.open
    openBrowser("incognito");
    pollLogin();
    function pollLogin() {
      var cur = state.login;
      if (!cur || cur.loginId !== L.loginId) return;
      cur.timer = 0;
      if (cur.completed || cur.active === false) return;
      if (state.view === "insights" && document.visibilityState === "hidden") { cur.timer = setTimeout(pollLogin, 2500); return; }
      req("/api/action", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "login_poll", loginId: L.loginId }) })
        .then(function (r) {
          var still = state.login;
          if (!still || still.loginId !== L.loginId) return;
          if (!r || r.ok === false) {
            still.active = false; still.completed = true; still.timer = 0;
            setLoginStatus(msgOf(r || {}), "err");
            var cb = $("#loginCancel"); if (cb) { cb.textContent = "关闭"; cb.disabled = false; }
            return;
          }
          var lr = r.login || {};
          if (lr.completed) {
            still.active = false; still.completed = true; still.timer = 0;
            if (lr.ok) {
              var acc = lr.account || {};
              var msg = r.report || (L.addNew
                ? ("已添加账号「" + (acc.name || acc.nickname || "新账号") + "」，登录凭据已保存到账号池")
                : ("已重新登录「" + (acc.name || name) + "」"));
              var onDone = L.onDone;
              setLoginStatus(msg, "ok");
              showToast(msg, "ok");
              closeLogin();
              loadState({ force: true }).then(function () {
                if (typeof onDone === "function") { try { onDone(acc, r); } catch (e2) {} }
              });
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
          if (still && still.loginId === L.loginId && still.active !== false && !still.completed) still.timer = setTimeout(pollLogin, 3000);
        });
    }
  }
  function cancelLogin() {
    var L = state.login;
    if (!L) { closeLogin(); return; }
    if (L.timer) clearTimeout(L.timer);
    L.timer = 0; L.active = false; L.completed = true;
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

  // 纵轴 4 等分步长：取 1 / 2 / 2.5 / 5 / 10 倍数量级，保证 4 条网格线刻度干净且覆盖峰值
  function axisStep(maxv) {
    var raw = (Number(maxv) || 0) / 4;
    if (raw <= 0) return 1;
    var pow = Math.pow(10, Math.floor(Math.log(raw) / Math.LN10));
    var f = raw / pow;
    var mult = f <= 1 ? 1 : (f <= 2 ? 2 : (f <= 2.5 ? 2.5 : (f <= 5 ? 5 : 10)));
    return mult * pow;
  }
  function fmtAxisVal(v) {
    var n = Number(v) || 0;
    function trim1(x, dec) { return String(Number(x.toFixed(dec))); }
    if (n >= 1e8) return trim1(n / 1e8, 2) + "亿";
    if (n >= 1e4) return trim1(n / 1e4, 1) + "万";
    var r = Math.round(n * 10) / 10;
    return Math.abs(r - Math.round(r)) < 1e-6 ? Math.round(r).toLocaleString("en-US") : String(r);
  }
  function exactValText(v, kind) {
    return kind === "credits" ? fmtCredit(v) : Math.round(Number(v) || 0).toLocaleString("en-US");
  }
  // 首尾锚定的均匀抽稀索引集合：保证日期标签均匀分布且不重叠，最后一天的「今天」一定有标签
  function pickTickIndices(n, maxCount) {
    var out = {}, m = Math.max(1, maxCount - 1), k, idx;
    if (n <= 0) return out;
    if (n <= maxCount) { for (k = 0; k < n; k++) out[k] = true; return out; }
    for (k = 0; k <= m; k++) { idx = Math.round(k * (n - 1) / m); out[idx] = true; }
    return out;
  }
  // 值标签索引：≤16 根全标；更多时只标最高峰（及间距足够远的第二峰）
  function pickValueIndices(vals) {
    var out = {}, maxv = 0, i, peak1 = -1, peak2 = -1;
    if (vals.length <= 16) {
      for (i = 0; i < vals.length; i++) if (vals[i] > 0) out[i] = true;
      return out;
    }
    for (i = 0; i < vals.length; i++) {
      if (vals[i] > maxv) { maxv = vals[i]; peak1 = i; }
    }
    if (peak1 >= 0) out[peak1] = true;
    for (i = 0; i < vals.length; i++) {
      if (Math.abs(i - peak1) >= 4 && vals[i] > 0 && (peak2 < 0 || vals[i] > vals[peak2])) peak2 = i;
    }
    if (peak2 >= 0 && vals[peak2] >= vals[peak1] * 0.8) out[peak2] = true;
    return out;
  }

  // box: 容器实测像素尺寸；用真实宽高 viewBox + meet 绘制，文字绝不拉伸变形
  function chartSvg(days, byDay, kind, box) {
    var W = Math.max(300, Math.round((box && box.w) || 560));
    var H = Math.max(196, Math.min(380, Math.round((box && box.h) || 224)));
    var pl = 52, pr = 12, pt = 22, pb = 28, base = H - pb, plot = Math.max(60, base - pt);
    var dates = lastDays(days), key = kind === "credits" ? "credits_used" : "tokens_total";
    var vals = dates.map(function (d) { return Number((byDay[dayKey(d)] || {})[key] || 0); });
    var maxv = Math.max.apply(null, vals.concat([0]));
    var step = axisStep(maxv), ymax = step * 4;
    var span = W - pl - pr;
    var slot = span / dates.length, bw = Math.max(3, Math.min(38, slot * 0.62));
    var ticks = pickTickIndices(dates.length, span >= 470 ? 6 : 5);
    var valMarks = pickValueIndices(vals);
    var gid = "wbtBarGrad" + (++chartSeq);
    var s = '<svg class="chart-svg usage-bar-svg" viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="xMidYMid meet" role="img" aria-label="' + (kind === "credits" ? "积分消耗" : "Token 用量") + '">';
    s += '<defs><linearGradient id="' + gid + '" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="var(--chart-from)"/><stop offset="1" stop-color="var(--chart-to)"/></linearGradient></defs>';
    for (var g = 1; g <= 4; g++) {
      var gy = base - (step * g / ymax) * plot, gv = step * g;
      s += '<line x1="' + pl + '" y1="' + gy.toFixed(1) + '" x2="' + (W - pr) + '" y2="' + gy.toFixed(1) + '" stroke="var(--line-strong)" stroke-dasharray="4 4" stroke-width="1"/>';
      s += '<text x="' + (pl - 8) + '" y="' + (gy + 3.5).toFixed(1) + '" text-anchor="end" class="c-y">' + esc(fmtAxisVal(gv)) + "</text>";
    }
    s += '<line x1="' + pl + '" y1="' + base + '" x2="' + (W - pr) + '" y2="' + base + '" stroke="var(--line-strong)" stroke-width="1"/>';
    vals.forEach(function (v, i) {
      var x = pl + slot * i + (slot - bw) / 2;
      var date = dates[i];
      var label = pad2(date.getMonth() + 1) + "-" + pad2(date.getDate());
      if (v > 0) {
        var h = Math.max(3, (v / ymax) * plot);
        var y = base - h;
        s += '<rect class="c-bar" x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + (base - y).toFixed(1) + '" rx="3" fill="url(#' + gid + ')"><title>' +
          label + "\n" + (kind === "credits" ? "积分消耗：" : "Token 用量：") + esc(exactValText(v, kind)) + "</title></rect>";
        if (valMarks[i]) {
          var tx = Math.max(pl + 16, Math.min(W - pr - 16, x + bw / 2));
          s += '<text x="' + tx.toFixed(1) + '" y="' + (y - 7).toFixed(1) + '" text-anchor="middle" class="c-val">' + esc(compact(v)) + "</text>";
        }
      } else {
        s += '<rect class="c-bar-zero" x="' + x.toFixed(1) + '" y="' + (base - 2) + '" width="' + bw.toFixed(1) + '" height="2" rx="1" fill="var(--bar-zero)"><title>' + label + "：0</title></rect>";
      }
      if (ticks[i]) s += '<text x="' + (pl + slot * i + slot / 2).toFixed(1) + '" y="' + (base + 18) + '" text-anchor="middle" class="c-x">' + label + "</text>";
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
    var logged = d.desktop_logged_in !== false && !!acc.uid;
    var nick = logged ? (acc.nickname || acc.name || "未登录") : "桌面未登录";
    $("#accInit").textContent = initialOf(nick);
    $("#accName").textContent = nick;
    var bits = [];
    if (logged && c.subscription) bits.push(c.subscription);
    if (logged && acc.uid) bits.push("uid " + shortUid(acc.uid));
    $("#accMeta").textContent = logged ? (bits.join(" · ") || "未获取到登录账号") : "已保存的账号仍可查积分与切换";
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
      if (okItems.length) {
        return {
          scope: "all", label: "全部账号", count: items.length, item: null, items: items,
          credits: { total: agg.total, packages: agg.packages || [], subscription: "" },
          segments: okItems.map(function (i) {
            return { name: accountLabel(i), remain: Number((i.credits || {}).total || 0) };
          }),
          checkin: agg.checkin || null,
          usage: d.usage_all || null,
          isLastKnown: false
        };
      }
      // 本轮没有任何账号读取成功：回退展示上次读到的合计，不显示误导性的 0
      var lcItems = items.filter(function (i) {
        return i.last_credits && i.last_credits.total !== undefined && i.last_credits.total !== null;
      });
      if (lcItems.length) {
        var lSum = lcItems.reduce(function (s, i) { return s + Number(i.last_credits.total || 0); }, 0);
        var lAt = lcItems.map(function (i) { return String(i.last_ok_at || ""); }).filter(Boolean).sort().pop() || "";
        return {
          scope: "all", label: "全部账号", count: items.length, item: null, items: items,
          credits: { total: Math.round(lSum * 100) / 100, packages: [], subscription: "" },
          segments: lcItems.map(function (i) {
            return { name: accountLabel(i), remain: Number(i.last_credits.total || 0) };
          }),
          checkin: agg.checkin || null,
          usage: d.usage_all || null,
          isLastKnown: true, lastOkAt: lAt
        };
      }
      return {
        scope: "all", label: "全部账号", count: items.length, item: null, items: items,
        credits: { total: null, packages: [], subscription: "" }, segments: [],
        checkin: agg.checkin || null, usage: d.usage_all || null, isLastKnown: false
      };
    }
    var liveC = cur.credits && cur.credits.total !== undefined && cur.credits.total !== null;
    var c = Object.assign({}, liveC ? cur.credits : (cur.last_credits || {}));
    var isLast = !liveC && c.total !== undefined && c.total !== null;
    var segs = (c.groups || []).filter(function (g) { return Number(g.remain || 0) > 0; })
      .map(function (g) { return { name: g.name, remain: Number(g.remain || 0) }; });
    if (!segs.length) {
      segs = (c.packages || []).filter(function (p) { return Number(p.remain || 0) > 0; })
        .map(function (p) { return { name: p.name || "积分批次", remain: Number(p.remain || 0) }; });
    }
    if (!segs.length && isLast && Number(c.total || 0) > 0) {
      segs = [{ name: "积分余额", remain: Number(c.total) }];
    }
    return {
      scope: cur.uid, label: accountLabel(cur), count: 1, item: cur, items: items,
      credits: c,
      segments: segs,
      checkin: cur.checkin || null,
      usage: cur.usage || null,
      isLastKnown: isLast, lastOkAt: cur.last_ok_at || cur.checked_at || ""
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
    chip.className = v.isLastKnown && hasTotal ? "chip plain" : "chip";
    if (v.isLastKnown && hasTotal) chip.textContent = "上次读到";
    else if (v.scope === "all") chip.textContent = v.count + " 个账号合计";
    else chip.textContent = c.subscription || (hasTotal ? "已登录" : "未获取");

    if (v.isLastKnown && hasTotal) {
      $("#creditMeta").textContent = "当前未查到最新积分，显示上次读到的余额" + (v.lastOkAt ? "（最后获取 " + fmtWhen(v.lastOkAt) + "）" : "");
    } else if (!hasTotal) {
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
    var cfgNow = d.config || {};
    if (au.available === false) {
      foot.textContent = (au.summary || "暂时无法读取开机自启状态") + "（可在左下角「设置」中重试）";
    } else if (au.enabled !== undefined && au.enabled !== null ? au.enabled : au.installed) {
      var tTime = cfgNow.travel_time || au.travel_time || "08:00";
      foot.textContent = (au.backend && au.backend !== "task")
        ? "已开启开机自启：登录后自动签到并派出猫猫，每日 " + tTime + " 再检查一次，约 4 小时 10 分后统一领取。"
        : (au.daemon_running ? "已开启开机自启：守护进程运行中，自动完成签到、派猫猫与定时领取。" : "已开启开机自启：下次登录 Windows 后自动签到并派猫猫。");
    } else {
      foot.textContent = "尚未开启开机自启；可在对话中说「安装开机自启签到」，或保持每天手动点一次签到。";
    }
    fitOverviewLists();
  }

  /* ---------- 派猫猫旅行（内置自动，与每日签到共用同一张卡片） ---------- */
  var TRAVEL_LABEL = {
    untraveled: "可派出", traveling: "旅行中", arrived: "可领取",
    finished: "今日已结束", unsupported: "不支持", error: "读取失败"
  };
  var TRAVEL_CLS = {
    untraveled: " warm", traveling: "", arrived: " ok",
    finished: " plain", unsupported: " plain", error: " danger"
  };

  function travelFootText() {
    var cfg = (state.data && state.data.config) || {};
    var ta = (state.data && state.data.travel_auto) || null;
    var time = cfg.travel_time || (ta && ta.time) || "08:00";
    var ck = cfg.auto_checkin != null ? cfg.auto_checkin !== false : (!ta || ta.auto_checkin !== false);
    var tv = cfg.travel_auto_enabled != null ? cfg.travel_auto_enabled !== false : (!ta || ta.enabled !== false);
    var pendN = (ta && ta.pending && ta.pending.length) || 0;
    var pendBit = pendN ? "有 " + pendN + " 只猫在外旅行，到期仍会帮你领回" : "";
    var main = "";
    if (!ck && !tv) {
      main = "自动签到和自动派猫都已关闭（总览手动按钮仍可正常使用）" + (pendBit ? "；" + pendBit : "");
    } else if (ck && tv) {
      main = "每天登录后和每天 " + time + " 自动签到、派猫猫出门，旅行结束（约 4 小时 10 分）后自动领取奖励";
      if (pendBit) main += "；" + pendBit;
    } else if (ck && !tv) {
      main = "每天自动签到（已开启）；自动派猫已关闭（不会自动派出，已在外的猫到点仍会自动领回）";
    } else {
      main = "每天 " + time + " 自动派猫出门并在旅行结束后领取奖励；自动签到已关闭（可手动签到）";
    }
    return main + "。在左下角「设置」可修改。";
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
    var modeChanged = state.cardMode !== mode;
    state.cardMode = mode;
    if (modeChanged) { var ckListEl = $("#checkinList"); if (ckListEl) ckListEl.scrollTop = 0; }
    try { localStorage.setItem("wbt-card-mode", mode); } catch (e) {}
    var sel = $("#cardModeSel");
    if (sel && sel.value !== mode) sel.value = mode;
    var eb = $("#dailyEyebrow");
    if (eb) eb.textContent = mode === "travel" ? "派猫猫旅行" : "今日签到";
    var btn = $("#checkinBtn");
    if (btn) btn.setAttribute("data-act", mode === "travel" ? "travel_refresh" : "checkin");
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
    fitOverviewLists();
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
    var auAvail = au.available !== false;
    var auOn = au.enabled !== undefined && au.enabled !== null ? !!au.enabled : !!au.installed;
    $("#autoVal").textContent = auAvail ? (auOn ? "已开启" : "未开启") : "状态未知";
    $("#autoMeta").textContent = !auAvail
      ? (au.summary || "状态暂不可用")
      : (auOn ? "Windows 计划任务 · 登录 Windows 后自动启动" : "已关闭 · 下次开机不会自动启动");
    return { cSum: cSum, tSum: tSum };
  }

  /* 用量趋势单图模式：胶囊分段切换积分 / Token，底部摘要胶囊 */
  var USAGE_MODE_KEY = "wbt-usage-mode";
  var usageMode = "credits";
  try { if (localStorage.getItem(USAGE_MODE_KEY) === "tokens") usageMode = "tokens"; } catch (e) {}

  function applyUsageModeDom() {
    var cWrap = $("#chartCredits"), tWrap = $("#chartTokens");
    var cItem = cWrap && cWrap.closest(".chart-box"), tItem = tWrap && tWrap.closest(".chart-box");
    if (cItem) cItem.style.display = usageMode === "credits" ? "" : "none";
    if (tItem) tItem.style.display = usageMode === "tokens" ? "" : "none";
    $$("#usageModeSeg .seg-btn").forEach(function (b) {
      var on = b.getAttribute("data-umode") === usageMode;
      b.classList.toggle("active", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    });
  }

  function ensureUsageUi() {
    var cWrap = $("#chartCredits"), tWrap = $("#chartTokens");
    if (!cWrap || !tWrap) return;
    var wrapItem = cWrap.closest(".chart-box");
    var chartsEl = wrapItem && wrapItem.parentNode;
    if (chartsEl && chartsEl.classList && chartsEl.classList.contains("charts")) {
      chartsEl.classList.add("usage-single-mode");
      if (!$("#usageChartSummary")) {
        var sum = document.createElement("div");
        sum.className = "usage-chart-summary";
        sum.id = "usageChartSummary";
        chartsEl.appendChild(sum);
      }
    }
    if (!$("#usageModeSeg")) {
      var card = cWrap.closest(".chart-card"), head = card && card.querySelector(".card-head");
      if (head) {
        var seg = document.createElement("div");
        seg.className = "seg usage-mode-seg";
        seg.id = "usageModeSeg";
        seg.setAttribute("role", "group");
        seg.setAttribute("aria-label", "用量趋势指标切换");
        seg.innerHTML = '<button type="button" class="seg-btn" data-umode="credits">积分消耗</button>' +
          '<button type="button" class="seg-btn" data-umode="tokens">Token 用量</button>';
        var chip = head.querySelector(".chip");
        if (chip) head.insertBefore(seg, chip); else head.appendChild(seg);
        seg.addEventListener("click", function (ev) {
          var b = ev.target && ev.target.closest ? ev.target.closest("[data-umode]") : null;
          if (!b || !seg.contains(b)) return;
          applyUsageMode(b.getAttribute("data-umode"), true);
        });
      }
    }
    applyUsageModeDom();
  }

  function applyUsageMode(mode, redraw) {
    usageMode = mode === "tokens" ? "tokens" : "credits";
    try { localStorage.setItem(USAGE_MODE_KEY, usageMode); } catch (e) {}
    applyUsageModeDom();
    if (redraw && state.data) renderCharts(state.data, viewModel(state.data));
  }

  function usageSummaryHtml(vals, dates, kind) {
    var n = vals.length, sum = 0, peak = 0, peakIdx = 0;
    vals.forEach(function (v, i) { sum += v; if (v > peak) { peak = v; peakIdx = i; } });
    var avg = n ? sum / n : 0;
    var pd = dates[peakIdx] || new Date();
    var pLabel = pad2(pd.getMonth() + 1) + "-" + pad2(pd.getDate());
    return '<span class="usage-sum-pill">合计 <b>' + esc(kind === "credits" ? fmtCredit(sum) : compact(sum)) + "</b></span>" +
      '<span class="usage-sum-pill">日均 <b>' + esc(kind === "credits" ? fmtCredit(avg) : compact(Math.round(avg))) + "</b></span>" +
      '<span class="usage-sum-pill">峰值 <b>' + esc(kind === "credits" ? fmtCredit(peak) : compact(peak)) + "</b><em>（" + pLabel + "）</em></span>";
  }

  function renderCharts(d, v) {
    ensureUsageUi();
    var u = v.usage || {}, days = d.days || 7;
    var byDayArr = u.by_day || [];
    var cBox = $("#chartCredits"), tBox = $("#chartTokens");
    var sumBox = $("#usageChartSummary");
    if (!byDayArr.length) {
      $("#chartCreditsTotal").textContent = "—";
      $("#chartTokensTotal").textContent = "—";
      var empty = '<div class="empty">暂无用量数据。使用 WorkBuddy 对话后，这里会按天展示积分消耗与 Token 用量。</div>';
      cBox.innerHTML = empty;
      tBox.innerHTML = "";
      if (sumBox) sumBox.innerHTML = '<span class="usage-sum-pill">合计 <b>—</b></span><span class="usage-sum-pill">日均 <b>—</b></span><span class="usage-sum-pill">峰值 <b>—</b></span>';
      return;
    }
    var byDay = {};
    byDayArr.forEach(function (x) { byDay[x.date] = x; });
    var cSum = 0, tSum = 0;
    byDayArr.forEach(function (x) { cSum += Number(x.credits_used || 0); tSum += Number(x.tokens_total || 0); });
    $("#chartCreditsTotal").textContent = compact(cSum);
    $("#chartTokensTotal").textContent = compact(tSum);
    var fallback = chartBoxSize(cBox) || chartBoxSize(tBox) || { w: 640, h: 224 };
    cBox.innerHTML = chartSvg(days, byDay, "credits", chartBoxSize(cBox) || fallback);
    tBox.innerHTML = chartSvg(days, byDay, "tokens", chartBoxSize(tBox) || fallback);
    if (sumBox) {
      var key = usageMode === "credits" ? "credits_used" : "tokens_total";
      var dates = lastDays(days);
      var vals = dates.map(function (dt) { return Number((byDay[dayKey(dt)] || {})[key] || 0); });
      sumBox.innerHTML = usageSummaryHtml(vals, dates, usageMode);
    }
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

  /* ---------- 总览长列表：前 4 行刚好完整展示，更多时滚动；滚动条仅滚动时短暂浮现 ---------- */
  function fitOverviewListRows(box, maxRows) {
    if (!box) return;
    if (box.offsetParent === null && box !== document.body) {
      // 不在当前可见视图时跳过测量，避免强制重排
      return;
    }
    var rows = Array.prototype.filter.call(box.children, function (el) { return el.nodeType === 1; });
    if (!rows.length || rows.length <= maxRows || box.querySelector(".empty")) {
      box.style.maxHeight = "none";
      return;
    }
    var cs = window.getComputedStyle(box);
    var bt = parseFloat(cs.borderTopWidth) || 0;
    var bb = parseFloat(cs.borderBottomWidth) || 0;
    var top = rows[0].getBoundingClientRect().top;
    var bottom = rows[maxRows - 1].getBoundingClientRect().bottom;
    // border-box 的 maxHeight 含上下边框；精确等于前 N 行内容高度 + 边框，第 N+1 行不会露头
    box.style.maxHeight = Math.ceil(bottom - top + bt + bb) + "px";
  }

  function fitOverviewLists() {
    fitOverviewListRows(document.querySelector("#heroGroups .acct-rows"), 4);
    fitOverviewListRows($("#checkinList"), 4);
  }

  (function initOverviewScrollbarReveal() {
    var SEL = "#heroGroups .acct-rows, #checkinList, .pkg-card #pkgList";
    var timers = typeof WeakMap === "function" ? new WeakMap() : null;
    document.addEventListener("scroll", function (ev) {
      var el = ev.target;
      if (!el || typeof el.matches !== "function" || !el.matches(SEL)) return;
      el.classList.add("wbt-scrolling");
      if (!timers) {
        setTimeout(function () { el.classList.remove("wbt-scrolling"); }, 750);
        return;
      }
      var prev = timers.get(el);
      if (prev) clearTimeout(prev);
      timers.set(el, setTimeout(function () {
        el.classList.remove("wbt-scrolling");
        timers.delete(el);
      }, 750));
    }, true);
    window.addEventListener("resize", function () { fitOverviewLists(); });
  })();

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
    var shown = items;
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

  function convAccountLabelFor(s, d) {
    if (s.account) return String(s.account);
    var uid = String(s.uid || "");
    if (!uid) return "";
    var items = accountItems(d || {});
    for (var i = 0; i < items.length; i++) {
      if (String(items[i].uid || "") === uid) return items[i].nickname || items[i].name || "";
    }
    return "";
  }

  function convFamGroups(list) {
    var groups = {}, order = [];
    (list || []).forEach(function (c) {
      var mk = String(c.merge_key || "");
      var k = mk ? ("mk:" + mk) : ("sid:" + String(c.id || c.session_id || ""));
      if (!groups[k]) { groups[k] = []; order.push(k); }
      groups[k].push(c);
    });
    return order.map(function (k) { return groups[k]; });
  }

  function convPickRep(members, mode) {
    var i, m;
    function okRep(x) { return mode !== "top" || Number(x.credits_used || 0) > 0; }
    for (i = 0; i < members.length; i++) {
      m = members[i];
      if (m.merge_rep_sid && String(m.id || m.session_id) === String(m.merge_rep_sid) && okRep(m)) return m;
    }
    for (i = 0; i < members.length; i++) {
      m = members[i];
      if ((m.is_owner || (m.origin_sid && String(m.id || m.session_id) === String(m.origin_sid))) && okRep(m)) return m;
    }
    for (i = 0; i < members.length; i++) {
      m = members[i];
      if (!m.is_clone && okRep(m)) return m;
    }
    var best = members[0];
    for (i = 1; i < members.length; i++) {
      m = members[i];
      if (mode === "top" && Number(m.credits_used || 0) > Number(best.credits_used || 0)) best = m;
    }
    return best;
  }

  function convRows(d, v) {
    var pool = d.conv_pool || null;
    var inScope = function (s) {
      if (!v.scope || v.scope === "all") return true;
      return String(s.uid || "") === String(v.scope);
    };
    if (state.convTab === "recent") {
      var base = (pool && pool.recent ? pool.recent : (d.sessions || [])).filter(inScope);
      var famsR = convFamGroups(base).map(function (members) {
        var rep = convPickRep(members, "recent") || members[0];
        var famSize = Math.max(members.length, Number(rep.fam_size || 1));
        var copyCount = rep.merge_key ? Math.max(0, famSize - 1) : 0;
        var ownerTag = "";
        if (copyCount > 0 || rep.merge_key) {
          ownerTag = rep.merge_owner_label || (rep.is_owner ? "源本" : (copyCount > 0 ? "合并代表" : ""));
        }
        return { rep: rep, count: copyCount, ownerTag: ownerTag, sortTs: Number(rep.sort_ts || rep.updated_at || 0) };
      });
      famsR.sort(function (a, b) {
        if (b.sortTs !== a.sortTs) return b.sortTs - a.sortTs;
        return (b.rep.is_owner ? 1 : 0) - (a.rep.is_owner ? 1 : 0);
      });
      return famsR.slice(0, 8).map(function (g) {
        var rep = g.rep;
        return {
          kind: "recent", sid: rep.id || "", uid: rep.uid || "",
          title: rep.title || "(无标题)",
          account: convAccountLabelFor(rep, d),
          ownerTag: g.ownerTag,
          copyCount: g.count,
          tags: rep.space ? [rep.space] : [],
          val: String(rep.updated || "").slice(5, 16), unit: ""
        };
      });
    }
    var u = v.usage || {};
    var rawTop = (pool && pool.top) ? pool.top : (u.top_sessions_by_credits || []).map(function (x) {
      return {
        id: x.session_id || "", session_id: x.session_id || "",
        title: x.title || "(无标题)", uid: uidByLabel(x.account),
        account: x.account || "", credits_used: x.credits_used || 0,
        space: "", merge_key: ""
      };
    });
    var baseT = rawTop.filter(inScope).filter(function (x) { return Number(x.credits_used || 0) > 0; });
    var famsT = convFamGroups(baseT).map(function (members) {
      var rep = convPickRep(members, "top") || members[0];
      var famSize = Math.max(members.length, Number(rep.fam_size || 1));
      var copyCount = rep.merge_key ? Math.max(0, famSize - 1) : 0;
      var ownerTag = (rep.merge_owner_label || (rep.is_owner ? "源本" : "")) || (copyCount > 0 ? "合并代表" : "");
      return { rep: rep, count: copyCount, ownerTag: ownerTag };
    });
    famsT.sort(function (a, b) {
      var ca = Number(a.rep.credits_used || 0), cb = Number(b.rep.credits_used || 0);
      if (cb !== ca) return cb - ca;
      return (b.rep.is_owner ? 1 : 0) - (a.rep.is_owner ? 1 : 0);
    });
    return famsT.slice(0, 8).map(function (g) {
      var rep = g.rep;
      return {
        kind: "top", sid: rep.id || rep.session_id || "", uid: rep.uid || uidByLabel(rep.account),
        title: rep.title || "(无标题)",
        account: convAccountLabelFor(rep, d),
        ownerTag: g.ownerTag,
        copyCount: g.count,
        tags: rep.space ? [rep.space] : [],
        val: fmtCredit(rep.credits_used), unit: "积分"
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
        ? v.label + " · 最近活动 · 源本优先"
        : v.label + " · 最近 " + (d.days || state.days) + " 天 · 源本优先";
    }
    var hint = $("#convHint");
    if (hint) hint.hidden = false;
    var rows = convRows(d, v);
    if (!rows.length) {
      box.innerHTML = '<div class="empty">' + (recent ? "所选范围内暂无本地对话。" : "所选范围内没有产生积分消耗的本地对话。") + "</div>";
      return;
    }
    box.innerHTML = rows.map(function (r, i) {
      var who = r.account ? '<em class="acct-tag">' + esc(r.account) + "</em>" : "";
      var owner = r.ownerTag ? '<span class="conv-owner-tag">' + esc(r.ownerTag) + "</span>" : "";
      var copyTag = r.copyCount > 0 ? '<span class="space-tag conv-copy-tag" title="已折叠 ' + r.copyCount + ' 个同源副本，优先展示代表会话">含 ' + r.copyCount + " 副本</span>" : "";
      var tags = r.tags.map(function (t) { return '<span class="space-tag">' + esc(t) + "</span>"; }).join("");
      var lead = r.kind === "top" ? '<span class="conv-rank">' + (i + 1) + "</span>" : '<span class="conv-dot"></span>';
      var val = r.unit
        ? '<span class="conv-val">' + esc(r.val) + "<small>" + r.unit + "</small></span>"
        : '<span class="conv-val plain">' + esc(r.val) + "</span>";
      return '<div class="conv-row" role="button" tabindex="0" data-conv-sid="' + esc(r.sid) + '" data-conv-uid="' + esc(r.uid) + '">' +
        lead + '<span class="conv-title">' + who + owner + esc(r.title) + "</span>" + copyTag + tags + val +
        '<button type="button" class="btn small ghost conv-act" data-conv-act="migrate" data-conv-sid="' + esc(r.sid) +
        '" data-conv-uid="' + esc(r.uid) + '" title="跳到迁移页并预选这条对话">迁移</button></div>';
    }).join("");
  }

  /* URL 上的一次性定位参数 ?sid= 在定位消费后立即清除，避免刷新或切页时复活定位 */
  function clearInsUrlSid() {
    try {
      var u = new URL(window.location.href);
      if (u.searchParams.has("sid")) {
        u.searchParams.delete("sid");
        history.replaceState(null, "", u.pathname + u.search + (u.hash || ""));
      }
    } catch (e) {}
  }

  function openInInsights(sid) {
    if (!sid) { showToast("这条记录没有会话编号，无法定位到洞察页。", "err"); return; }
    INS.sid = sid;                  // 仅本次定位请求传给后端（保证归档/超 limit 目标能被带回），定位完成后立即清空
    INS.focus = sid;
    INS.hlSid = sid;                // 视觉紫环标记（纯前端状态，不传给后端），保留到手动收起
    INS._autoPageSid = "";          // 清空已自动定位记录：重复点击同一条会话也重新定位过去
    var sortSel = $("#insSort");
    if (sortSel && INS.sort) sortSel.value = INS.sort;
    setInsTab("sessions", true);    // 显式切到「会话」子页签并立即 applyInsTab，先不改 URL
    var wasLoading = INS.loading;
    setView("insights");
    try {
      var u = new URL(window.location.href);
      u.searchParams.set("view", "insights");
      u.searchParams.set("itab", "sessions");
      u.searchParams.set("sid", sid);
      history.replaceState(null, "", u.pathname + u.search);
    } catch (e) {}
    applyInsTab();
    // setView 在 changed=false（已在洞察页）或 INS.loading 时不会发起新请求；这里补齐。
    // loadInsights 自带 INS.loading -> INS.pending 排队机制，并发点击安全。
    if (wasLoading || !INS.loading) loadInsights();
  }

  function openInMigration(sid, uid) {
    state.pendingSelect = sid || "";
    state.pendingUid = uid || "";
    if (uid) state.fromUid = uid;
    MG.tab = "workbench";
    try {
      history.replaceState(null, "", "?view=migration&mtab=workbench&from=" + encodeURIComponent(state.fromUid || "") +
        (sid ? "&sel=" + encodeURIComponent(sid) : ""));
    } catch (e) {}
    setView("migration");
    syncWbFromToInputs();
    if (state.fromUid) loadSessions(state.fromUid, true);
  }

  function applyPendingSelect() {
    var sid = state.pendingSelect;
    if (!sid) return;
    if (state.sessionsLoading) return;
    if (state.pendingUid && state.sessionsUid && String(state.sessionsUid) !== String(state.pendingUid)) return;
    var all = state.sessions || [];
    if (!all.length) return;
    var hit = null;
    for (var i = 0; i < all.length; i++) if (String(all[i].id) === String(sid)) { hit = all[i]; break; }
    state.pendingSelect = "";
    state.pendingUid = "";
    if (!hit) { showToast("这条对话不在当前来源账号的列表里，已跳到迁移页。", "info"); return; }
    state.checked.add(hit.id);
    MG.idempotencyKey = newIdemKey();
    renderSessions();
    renderPrecheck();
    schedulePrecheck(30);
    var row = document.querySelector('.mg-cand-row[data-row-sid="' + cssEsc(hit.id) + '"]');
    if (row) {
      row.classList.add("flash");
      if (row.scrollIntoView) row.scrollIntoView({ block: "center" });
    }
    showToast("已帮你勾选：" + (hit.title || hit.id), "ok");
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
      box.classList.remove("pool-grid-4");
      box.innerHTML = '<div class="onboard pool-fail"><h3>账号数据读取失败</h3><p>本地服务暂时没有返回账号列表，请稍后重试。</p>' +
        '<div class="pool-actions"><button class="btn small" data-act="refresh">重试</button></div></div>';
      return;
    }
    var accts = poolAccounts(d);
    box.classList.toggle("pool-grid-4", accts.length === 4);
    $("#poolCountChip").textContent = accts.length > 6 ? (accts.length + " 个绑定 · 可滚动") : (accts.length + " 个绑定");
    $("#navAccounts").textContent = accts.length;
    applyNavCounts();
    if (!accts.length) {
      box.classList.remove("pool-grid-4");
      var cur = d.account || {};
      box.innerHTML = '<div class="onboard"><h3>还没有绑定账号</h3>' +
        "<p>当前登录：" + esc(cur.nickname || cur.name || "—") + "。绑定常用账号后，就能在这里一键切换登录态、安排积分接力。</p>" +
        '<div class="onboard-steps">' +
        '<div class="onboard-step"><span class="step-no">1</span><span>登录要保存的账号，在下方填写名字并点「绑定」</span></div>' +
        '<div class="onboard-step"><span class="step-no">2</span><span>在 WorkBuddy 换登另一个账号，再次绑定</span></div>' +
        '<div class="onboard-step"><span class="step-no">3</span><span>或直接点下方按钮在浏览器登录，一次即可把凭据保存到本机账号池</span></div>' +
        "</div>" +
        '<div class="pool-actions" style="margin-top:14px"><button type="button" class="btn primary" data-act="add_account">浏览器登录添加账号</button></div></div>';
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
      var meta, metaFull = "";
      if (st === "ok" && a.total !== null && a.total !== undefined) {
        var expDate = a.earliest_expiry ? String(a.earliest_expiry).slice(0, 10) : "";
        var subTxt = a.subscription ? esc(a.subscription) : "";
        metaFull = expDate
          ? ("最早 " + esc(expDate) + " 到期（剩 " + fmtCredit(a.earliest_remain) + " 分）" + (subTxt ? " · " + subTxt : ""))
          : "无临期批次";
        meta = expDate ? ("最早 " + esc(expDate) + " 到期" + (subTxt ? " · " + subTxt : "")) : "无临期批次";
      } else if (st === "unauthorized") {
        meta = "登录已失效，需要重新登录此账号" + (a.last_ok_at ? " · 上次成功 " + esc(fmtWhen(a.last_ok_at)) : "");
      } else if (st === "failed") {
        meta = "读取失败：" + esc(a.error || a.auth_error || "网络或接口异常") + (a.last_ok_at ? " · 上次成功 " + esc(fmtWhen(a.last_ok_at)) : "");
      } else {
        meta = hasLast ? "上次读到 " + fmtCredit(lc.total) + " 分 · " + esc(fmtWhen(a.last_ok_at || a.checked_at || "")) : "尚未读取积分，点「重试此账号」检查";
      }
      metaFull = metaFull || meta;
      var ck = "";
      if (a.today_checked_in === true || a.today_checked_in === false || a.streak_days != null) {
        var ckParts = [];
        if (a.today_checked_in === true) ckParts.push("今日已签");
        else if (a.today_checked_in === false) ckParts.push("今日未签");
        if (a.streak_days != null) ckParts.push("连续 " + a.streak_days + " 天");
        ck = '<div class="pool-checkin ' + (a.today_checked_in === false ? "is-miss" : "is-ok") + '"><span class="ck-dot"></span><span class="ck-text">' + ckParts.join(" · ") + "</span></div>";
      }
      var stateChip = st === "ok" ? "" : '<span class="chip ' + ui.cls + '">' + ui.label + "</span>";
      var acts = [];
      if (a.active && a.bound) {
        acts.push('<button type="button" class="btn small pool-current-btn" disabled>当前登录中</button>');
      } else if (a.bound) {
        // 快照存在即可发起切号：在线预检会在写 .info 前拦截真失效快照；AT 过期的 401 快照也可经预检刷新恢复
        acts.push('<button type="button" class="btn small pool-switch-btn" data-act="switch" data-name="' + esc(a.name) + '">切换到此账号</button>');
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
      var sh = (d && d.share_status) || (state.data && state.data.share_status) || {};
      if (sh && sh.enabled && a.uid != null) {
        var inCircle;
        if (Array.isArray(sh.unjoined)) {
          inCircle = !sh.unjoined.some(function (u) { return u && String(u.uid) === String(a.uid); });
        } else {
          inCircle = (sh.rows || []).some(function (r) { return r && String(r.uid) === String(a.uid); });
        }
        if (!inCircle) acts.push('<button type="button" class="btn small" data-act="share_inherit_for" data-uid="' + esc(a.uid) + '">同步策略到它</button>');
      }
      if (a.bound) acts.push('<button type="button" class="btn small danger-ghost pool-remove-btn" data-act="remove" data-name="' + esc(a.name) + '">移除</button>');
      return '<article class="pool-card' + (a.active ? " is-active" : "") + (st === "unauthorized" ? " is-bad" : "") + '" data-state="' + esc(st) + '">' +
        '<div class="pool-top"><span class="avatar lg">' + esc(initialOf(a.nickname || a.name)) + "</span>" +
        '<div class="pool-id"><b>' + esc(a.name) + "</b><small>" + (a.nickname ? esc(a.nickname) + " · " : "") + "uid " + esc(shortUid(a.uid)) + "</small></div>" +
        '<div class="pool-badges">' + badge + stateChip + "</div></div>" +
        '<div class="pool-balance"><b>' + bal + "</b><small>" + balSub + "</small></div>" +
        '<div class="pool-meta" title="' + metaFull + '">' + meta + "</div>" +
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

  /* ================= 对话迁移 v1.4 模块 ================= */
  var MG = {
    tab: "workbench", mode: "copy", filter: "all", sort: "time",
    decisions: {}, extras: { spaces: true, memory: false, connectors: true, automations: false, cloud_mapping: false },
    confirmMap: false, precheck: null, preMap: {}, precheckLoading: false, precheckSeq: 0, precheckTimer: null, wbExecPrechecking: false,
    idempotencyKey: "", wbGroups: null, wbGroupsLoading: false, wbInflightUid: "", wbInflight: null, wbLoadedAt: 0,
    overview: null, overviewLoading: false, confFilter: "all", sameTitleOnly: false, ledgerQuery: "", scanTimer: null,
    passport: { key: "", loadedKey: "", data: null, a: "", b: "" },
    groups: [], groupsLoaded: false, gSelectedId: "", gDraft: null, gDirty: false,
    gPreview: null, gPreviewLoading: false, gPreviewSeq: 0, gPreviewSpecJson: "", gPreviewStale: false, gOverrides: {},
    addPick: null, addSessions: [], addUid: "", addQuery: "", addCandSeq: 0,
    batches: null, batchSummary: {}, histFilter: "all", histQuery: "", highlightOp: "", rollbackRef: null,
    relayGroups: null, relayGroupsAt: 0, pendingPassport: "",
    showTech: false, _prefsModeTouched: false, _prefsFilterTouched: false, _prefsInitDone: false
  };
  MG.idempotencyKey = newIdemKey();
  window.__WBT_MG = MG;

  function cssEsc(s) {
    if (window.CSS && window.CSS.escape) return window.CSS.escape(String(s));
    return String(s == null ? "" : s).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  }
  function newIdemKey() { return "draft_" + Date.now() + "_" + Math.random().toString(36).slice(2, 11); }
  function deepCopy(o) { return JSON.parse(JSON.stringify(o == null ? {} : o)); }
  function shortId(s) { s = String(s || ""); return s.length > 10 ? s.slice(0, 8) + "…" : s; }
  function postAction(payload) {
    return req("/api/action", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload)
    });
  }
  function confClass(c) {
    return c === "observed" ? "observed" : (c === "manifest" ? "manifest" : (c === "inferred" ? "inferred" : "unknown"));
  }
  function plainify(text) {
    var s = String(text == null ? "" : text);
    if (!s) return s;
    var pairs = [
      ["数据库写锁检查失败", "数据库正忙，暂时无法写入"],
      ["数据库写锁可用", "数据库状态正常"],
      ["无法取得写锁", "暂时无法写入（数据库被占用）"],
      ["写锁", "写入保护"],
      ["规范化哈希一致的同族副本，幂等跳过", "内容完全相同的副本，直接跳过"],
      ["规范化内容完全相同的副本，幂等跳过", "内容完全相同的副本，直接跳过"],
      ["目标已有相同副本（手动跳过）", "两边内容一样（已手动跳过）"],
      ["目标已有相同副本·移动后并存", "两边内容一样·移动后并存"],
      ["目标有同族不同版本副本", "两边版本不同"],
      ["目标存在同族副本", "目标已有同来源副本"],
      ["干净落地（目标无同族副本）", "可以直接处理（目标无同来源副本）"],
      ["干净落地", "可以处理"],
      ["同族", "同源"],
      ["血缘账本", "来源与版本"],
      ["血缘护照", "来源详情"],
      ["血缘事件", "来源记录"],
      ["血缘", "来源"],
      ["幂等跳过", "内容相同跳过"],
      ["幂等/跳过", "内容相同跳过"],
      ["幂等", "去重"],
      ["双向分叉", "两边各不一样"],
      ["源与目标副本已双向分叉", "两边各不一样"],
      ["同族分叉", "两边各不一样"],
      ["分叉", "版本不同"],
      ["hash ", "版本号 "],
      ["无hash", "未检查版本"],
      ["规范化", "整理后"],
      ["草稿共勾选", "共勾选"],
      ["未选入草稿", "未勾选"],
      ["并入草稿", "加入已选"],
      ["加入草稿", "加入已选"],
      ["草稿为空", "尚未勾选"],
      ["草稿", "已选"],
      ["预检", "检查"],
      ["预演", "预览"],
      ["会话护照", "对话详情"],
      ["护照", "详情"],
      ["安全回滚", "安全撤销"],
      ["已回滚", "已撤销"],
      ["回滚", "撤销"],
      ["随附包", "一起带过去的数据"],
      ["随附项", "一起带过去的数据"],
      ["随附提醒", "其他数据提醒"],
      ["指纹推测", "内容比对推测"],
      ["内容指纹", "内容特征"],
      ["指纹", "版本信息"],
      ["克隆副本", "工具副本"],
      ["克隆", "副本"],
      ["登录态", "登录状态"],
      ["E3 守卫", "云端同步确认"],
      ["映射守卫", "云端同步确认"],
      ["edge_sync_mapping", "云端同步"],
      ["msg_channel", "同步通道"],
      ["云端映射", "云端同步"],
      ["线性先后版本", "先后更新的版本"],
      ["由历史迁移清单回填", "根据历史迁移记录整理"],
      ["由历史迁移清单回溯", "根据历史迁移记录整理"],
      ["可快进（右侧领先）", "另一份内容更新"],
      ["当前领先（左侧领先）", "这一份内容更新"],
      ["快进更新", "补入新内容"],
      ["快进", "补入"],
      ["：ok", "：正常"],
      [": ok", ": 正常"],
      ["登录状态缓存状态", "登录状态"],
      ["登录状态缓存", "登录状态"],
      ["降级 keep_both", "改为两边都保留"],
      ["keep_both", "两边都保留"]
    ];
    for (var i = 0; i < pairs.length; i++) {
      s = s.split(pairs[i][0]).join(pairs[i][1]);
    }
    return s;
  }
  function pairStateLabel(st, fallback) {
    var map = {
      Identical: "完全相同",
      FastForward: "一多一少",
      Ahead: "一多一少",
      Behind: "一多一少",
      Diverge: "各有新内容",
      Unknown: "暂不确定"
    };
    return map[st] || plainify(fallback || st);
  }
  function confChipHtml(f) {
    var c = (f && f.origin_confidence) || "unknown";
    var lbl = (f && f.origin_confidence_label) || { observed: "实时观测", manifest: "清单回溯", inferred: "内容比对推测", unknown: "来源未知" }[c] || "来源未知";
    return '<span class="chip conf-chip ' + confClass(c) + '">' + esc(plainify(lbl)) + "</span>";
  }
  function applyMigrationPrefs(cfg, force) {
    cfg = cfg || {};
    MG.showTech = !!cfg.mg_show_tech;
    if (force === true || !MG._prefsModeTouched) {
      MG.mode = cfg.mg_default_mode === "move" ? "move" : "copy";
    }
    if (force === true || !MG._prefsFilterTouched) {
      MG.filter = cfg.mg_filter_local ? "local" : "all";
    }
    if (cfg.mg_extras && typeof cfg.mg_extras === "object") {
      ["spaces", "memory", "connectors", "automations", "cloud_mapping"].forEach(function (k) {
        if (cfg.mg_extras[k] != null) MG.extras[k] = !!cfg.mg_extras[k];
      });
    }
    syncWbStaticControls();
    if (state.sessions) renderSessions();
    renderPrecheck();
    if (state.checked && state.checked.size) schedulePrecheck(60);
  }
  function originKindText(r) {
    if (r && r.transport === "cloud") return "云端";
    var k = (r && r.origin_kind) || "";
    if (k === "copy" || (r && r.is_clone)) return "复制而来";
    if (k === "move") return "移动过去";
    if (k === "fast_forward") return "补入新内容";
    return "原始会话";
  }
  function pairSid(x) { return typeof x === "string" ? x : (x && (x.sid || x.id)) || ""; }
  function kindLabel(k) {
    k = String(k || "");
    if (k === "fast_forward") return "补入新内容";
    if (k === "group_follow" || k === "group_manual" || k === "group_switch" || k.indexOf("group") === 0) return "分组随迁";
    if (k === "relay" || k.indexOf("relay") === 0) return "积分接力";
    if (k === "legacy_manifest") return "历史清单";
    if (k === "copy" || k === "manual") return "手动迁移";
    return "手动迁移";
  }
  function extraFlags() {
    return {
      spaces: !!MG.extras.spaces, memory: !!MG.extras.memory, connectors: !!MG.extras.connectors,
      automations: !!MG.extras.automations, cloud_mapping: !!MG.extras.cloud_mapping
    };
  }

  function allBoundAccounts() {
    var d = state.data || {}, out = [], seen = {};
    (d.accounts || []).forEach(function (a) {
      var k = String(a.uid || a.name || "");
      if (!k || seen[k]) return;
      seen[k] = true;
      out.push({ name: a.name || "", uid: a.uid || "", nickname: a.nickname || "", active: !!a.active, state: a.state || "" });
    });
    poolAccounts(d).forEach(function (a) {
      if (a.bound === false) return;
      var k = String(a.uid || a.name || "");
      if (!k || seen[k]) return;
      seen[k] = true;
      out.push({ name: a.name || "", uid: a.uid || "", nickname: a.nickname || "", active: !!a.active, state: acctState(a) });
    });
    return out;
  }
  function boundAccountByName(name) {
    var list = allBoundAccounts();
    for (var i = 0; i < list.length; i++) if (list[i].name === name) return list[i];
    return null;
  }
  function activeLocalUid() {
    var d = state.data || {};
    if (d.account && d.account.uid) return d.account.uid;
    var locs = localAccounts();
    for (var i = 0; i < locs.length; i++) if (locs[i].active) return locs[i].uid;
    return locs.length ? locs[0].uid : "";
  }

  function renderSelects(d) {
    d = d || state.data || {};
    var pool = d.pool || {};
    // 工作台来源：本机全部 local 账号（含未绑定）
    var fromSel = $("#wbFrom"), toSel = $("#wbTo");
    var locals = localAccounts().slice();
    locals.sort(function (a, b) { return (b.active ? 1 : 0) - (a.active ? 1 : 0) || Number(b.session_count || 0) - Number(a.session_count || 0); });
    if (fromSel) {
      var optsFrom = locals.length ? locals.map(function (a) {
        var tag = a.bound ? "" : " · 未绑定";
        return '<option value="' + esc(a.uid) + '">' + esc(a.label || a.name || a.uid) + "（" + (a.session_count || 0) + " 个" + tag + "）</option>";
      }).join("") : '<option value="">本机没有 local 账号记录</option>';
      if (fromSel.innerHTML !== optsFrom) fromSel.innerHTML = optsFrom;
      var curFrom = state.fromUid;
      if (locals.length && (!curFrom || !locals.some(function (a) { return String(a.uid) === String(curFrom); }))) {
        var def = locals.filter(function (a) { return a.active; })[0] || locals.filter(function (a) { return Number(a.session_count) > 0; })[0] || locals[0];
        curFrom = def ? def.uid : "";
        state.fromUid = curFrom;
      }
      if (fromSel.value !== curFrom) fromSel.value = curFrom;
    }
    // 目标：所有已绑定账号（含当前登录号，便于从未绑定历史号复制回当前号）
    var targets = allBoundAccounts();
    if (toSel) {
      var optsTo = targets.length ? targets.map(function (a) {
        return '<option value="' + esc(a.name) + '">' + esc(a.name) + (a.nickname ? "（" + esc(a.nickname) + "）" : "") + (a.active ? " · 当前登录" : "") + "</option>";
      }).join("") : '<option value="">请先在「账号与接力」绑定目标账号</option>';
      if (toSel.innerHTML !== optsTo) toSel.innerHTML = optsTo;
      var curTo = state.toName;
      var found = targets.filter(function (a) { return a.name === curTo; })[0];
      if (!found && targets.length) {
        var defT = targets.filter(function (a) { return String(a.uid) !== String(state.fromUid); })[0] || targets[0];
        curTo = defT ? defT.name : "";
        state.toName = curTo;
      }
      if (toSel.value !== curTo) toSel.value = curTo;
    }

    renderRouteMeta();
    syncWbStaticControls();

    var relaySel = $("#relayTo");
    if (relaySel) {
      var nonActive = targets.filter(function (a) { return !a.active; });
      var rHead = pool.recommended_next ? "自动：接力下一站（" + pool.recommended_next + "）" : "自动按临期优先选择";
      var optsR = '<option value="">' + esc(rHead) + "</option>" + (nonActive.length ? nonActive : targets).map(function (a) {
        return '<option value="' + esc(a.name) + '">' + esc(a.name) + (a.nickname ? "（" + esc(a.nickname) + "）" : "") + "</option>";
      }).join("");
      if (relaySel.innerHTML !== optsR) relaySel.innerHTML = optsR;
    }
    syncGroupPreviewSelects();
  }

  function renderRouteMeta() {
    var from = accountByUid(state.fromUid), toAcc = boundAccountByName(state.toName);
    var pill = $("#wbRoutePill"), meta = $("#wbRouteMeta");
    var fromLabel = from ? (from.label || from.name || from.uid) : (state.fromUid ? shortId(state.fromUid) : "未选来源");
    var toLabel = toAcc ? (toAcc.name + (toAcc.nickname ? "（" + toAcc.nickname + "）" : "")) : (state.toName || "未选目标");
    if (pill) pill.textContent = fromLabel + " → " + toLabel;
    if (meta) {
      meta.textContent = from
        ? (from.active ? "当前登录" : (from.bound ? "已绑定" : "未绑定（仅本机记录）")) + " · " + (from.session_count || 0) + " 个本地对话"
        : "来源为本地账号，目标为已绑定账号";
    }
    if (pill) pill.className = "mg-route-pill" + (from && toAcc && String(from.uid) === String(toAcc.uid) ? " mg-same" : "");
  }

  function syncWbFromToInputs() {
    var f = $("#wbFrom"), t = $("#wbTo");
    if (f && state.fromUid && f.value !== state.fromUid) f.value = state.fromUid;
    if (t && state.toName && t.value !== state.toName) t.value = state.toName;
    renderRouteMeta();
  }

  function syncWbStaticControls() {
    $$("[data-wbmode]").forEach(function (b) { b.classList.toggle("active", b.getAttribute("data-wbmode") === MG.mode); });
    $$("[data-wbfilter]").forEach(function (b) { b.classList.toggle("active", b.getAttribute("data-wbfilter") === MG.filter); });
    var sort = $("#wbSort");
    if (sort && sort.value !== MG.sort) sort.value = MG.sort;
    var si = $("#wbSearch");
    if (si && document.activeElement !== si && si.value !== MG.query) si.value = MG.query || "";
    $$("[data-wbextra]").forEach(function (cb) {
      var k = cb.getAttribute("data-wbextra");
      cb.checked = !!MG.extras[k];
    });
    var cm = $("#wbConfirmMap");
    if (cm) cm.checked = !!MG.confirmMap;
  }

  /* ---------- 二级页签与视图进入 ---------- */
  function setMgTab(tab, skipUrl) {
    if (["workbench", "ledger", "groups", "history"].indexOf(tab) < 0) tab = "workbench";
    MG.tab = tab;
    activateMgTab(tab);
    if (!skipUrl) {
      try {
        var u = new URL(window.location.href);
        u.searchParams.set("view", "migration");
        u.searchParams.set("mtab", tab);
        history.replaceState(null, "", u.pathname + u.search);
      } catch (e) {}
    }
  }

  function activateMgTab(tab) {
    $$(".mg-subnav [data-mgtab]").forEach(function (b) {
      b.classList.toggle("active", b.getAttribute("data-mgtab") === tab);
      b.setAttribute("aria-selected", b.getAttribute("data-mgtab") === tab ? "true" : "false");
    });
    ["workbench", "ledger", "groups", "history"].forEach(function (k) {
      var el = $("#mgPane-" + k);
      if (el) el.hidden = k !== tab;
    });
    if (tab !== "ledger" && MG.scanTimer) { clearTimeout(MG.scanTimer); MG.scanTimer = null; }
    if (tab === "workbench") {
      renderSelects(state.data || {});
      syncWbFromToInputs();
      loadWbGroups(false);
      if (state.fromUid) loadSessions(state.fromUid, false);
      renderPrecheck();
      schedulePrecheck(80);
    } else if (tab === "ledger") {
      if (MG.overview) renderLedger();
      loadOverview(true);
    } else if (tab === "groups") {
      syncGroupPreviewSelects();
      loadGroups(!MG.groupsLoaded).then(function () {
        if (MG.groups.length || (MG.gDraft && MG.gDraft.group_id)) runGroupPreview({ skipSave: true, silent: true });
        else renderGroupPreviewPlaceholder();
      });
    } else if (tab === "history") {
      if (MG.batches) renderHistory();
      loadBatches(true);
    }
  }

  /* ---------- 左栏分组并入草稿 ---------- */
  function loadWbGroups(force) {
    if (MG.wbGroupsLoading) return Promise.resolve();
    if (!force && MG.wbGroups) { renderWbGroupList(); return Promise.resolve(); }
    MG.wbGroupsLoading = true;
    return req("/api/groups").then(function (d) {
      MG.wbGroupsLoading = false;
      if (d && d.ok) MG.wbGroups = d.groups || [];
      renderWbGroupList();
    }).catch(function () {
      MG.wbGroupsLoading = false;
      renderWbGroupList();
    });
  }

  function renderWbGroupList() {
    var box = $("#wbGroupList");
    if (!box) return;
    var list = MG.wbGroups || [];
    if (!list.length) {
      box.innerHTML = '<div class="mg-mini-empty">' + (MG.wbGroups ? "暂无分组，可到「分组跟随」新建。" : "暂无分组数据。") + "</div>";
      return;
    }
    box.innerHTML = list.map(function (g) {
      var n = Number(g.local_resolved_count != null ? g.local_resolved_count : (g.resolved_members || []).length || (g.resolved_count || 0));
      return '<div class="mg-wb-grp-item">' +
        '<div class="mg-wb-grp-name" title="' + esc(g.name) + '">' + esc(g.name) + "<small>" + n + " 个本地成员 · " + (g.mode === "move" ? "移动" : "复制") + "</small></div>" +
        '<button type="button" class="btn small ghost" data-act="mg_draft_group" data-gid="' + esc(g.group_id) + '">加入已选</button></div>';
    }).join("");
  }

  function addGroupToDraft(gid) {
    var g = (MG.wbGroups || []).filter(function (x) { return String(x.group_id) === String(gid); })[0];
    if (!g) return;
    var mems = (g.resolved_members || []).filter(function (m) { return m && m.sid && m.transport !== "cloud"; });
    if (!mems.length) { showToast("分组「" + g.name + "」当前没有可加入的本地成员。", "info"); return; }
    var added = 0;
    mems.forEach(function (m) { if (!state.checked.has(m.sid)) { state.checked.add(m.sid); added++; } });
    touchDraft();
    renderSessions();
    renderPrecheck();
    schedulePrecheck(20);
    showToast("已将分组「" + g.name + "」的 " + mems.length + " 个成员加入已选" + (added < mems.length ? "（" + (mems.length - added) + " 个之前已勾选）" : "") + "。", "ok");
  }

  /* ---------- 候选列表与预检 ---------- */
  function loadSessions(uid, force, opts) {
    opts = opts || {};
    var silent = !!opts.silent;
    if (!uid) {
      MG.wbInflight = null;
      MG.wbInflightUid = "";
      state.sessionsReq = (state.sessionsReq || 0) + 1;
      state.sessions = []; state.sessionsUid = ""; state.sessionsLoading = false;
      if (state.view === "migration" && MG.tab === "workbench") renderSessions();
      return Promise.resolve();
    }
    var uidStr = String(uid);
    var uidChanged = String(state.sessionsUid) !== uidStr;
    if (uidChanged) { state.sessions = []; state.sessionsError = ""; }
    var inflight = (MG.wbInflight && MG.wbInflight.uid === uidStr) ? MG.wbInflight : null;
    if (inflight) {
      if (!force) return inflight.promise;
      return inflight.promise.then(function () { return loadSessions(uid, force, opts); }, function () { return loadSessions(uid, force, opts); });
    }
    var cachedFresh = state.sessionsUid === uidStr && state.sessions.length && (Date.now() - (MG.wbLoadedAt || 0) < 15000);
    if (!force && !silent && cachedFresh) {
      if (state.view === "migration" && MG.tab === "workbench") { renderSessions(); applyPendingSelect(); }
      return Promise.resolve();
    }
    var reqId = state.sessionsReq = (state.sessionsReq || 0) + 1;
    state.sessionsLoading = !silent;
    if (!silent) state.sessionsError = "";
    if (state.view === "migration" && MG.tab === "workbench" && !silent) renderSessions();
    var p = req("/api/sessions?uid=" + encodeURIComponent(uidStr) + "&limit=500&include_cloud=1&lineage=1")
      .then(function (d) {
        if (reqId !== state.sessionsReq) return;
        state.sessionsLoading = false;
        MG.wbLoadedAt = Date.now();
        if (d && d.ok) {
          state.sessions = d.sessions || [];
          state.sessionsUid = uidStr;
          state.sessionsError = "";
        } else {
          state.sessions = [];
          state.sessionsUid = uidStr;
          state.sessionsError = msgOf(d);
        }
        var navC = $("#navSessions");
        if (navC) { navC.textContent = state.sessions.length; applyNavCounts(); }
        // 搜索输入或行内下拉持有焦点时，静默轮询只刷新数据，不重绘行 DOM
        var busyFocus = silent && (document.activeElement === $("#wbSearch") || isCselActiveIn($("#wbList")) || ($("#wbList") && $("#wbList").contains(document.activeElement)));
        if (state.view === "migration" && MG.tab === "workbench" && !busyFocus) renderSessions();
        applyPendingSelect();
      })
      .catch(function (e) {
        if (reqId !== state.sessionsReq) return;
        state.sessionsLoading = false;
        state.sessions = [];
        state.sessionsUid = uidStr;
        state.sessionsError = "读取会话失败：" + (e && e.message ? e.message : e);
        if (e && e.unauthorized) return handleUnauthorized();
        if (state.view === "migration" && MG.tab === "workbench") renderSessions();
      });
    var tracked = p.then(function (r) { cleanupInflight(tracked); return r; }, function (e) { cleanupInflight(tracked); throw e; });
    function cleanupInflight(tp) {
      if (MG.wbInflight && MG.wbInflight.promise === tp) {
        MG.wbInflight = null;
        MG.wbInflightUid = "";
      }
    }
    MG.wbInflight = { uid: uidStr, promise: tracked };
    MG.wbInflightUid = uidStr;
    return tracked;
  }

  function visibleSessions() {
    var list = (state.sessions || []).slice();
    var f = MG.filter;
    if (f === "local") list = list.filter(function (s) { return s.transport !== "cloud"; });
    else if (f === "cloud") list = list.filter(function (s) { return s.transport === "cloud"; });
    else if (f === "issue") list = list.filter(function (s) {
      var fm = s.family || {};
      return !!(fm.has_duplicates || fm.has_divergence || fm.replica_count > 1 || s.is_clone);
    });
    else if (f === "same_title") list = list.filter(function (s) { return Number((s.family || {}).same_title_count || 0) > 1; });
    var q = String(MG.query || state.query || "").trim().toLowerCase();
    if (q) {
      list = list.filter(function (s) {
        return [s.title, s.custom_title, s.space, s.preview, s.code, s.hash_short].some(function (v) {
          return String(v || "").toLowerCase().indexOf(q) >= 0;
        });
      });
    }
    if (MG.sort === "title") list.sort(function (a, b) { return String(a.title || "").localeCompare(String(b.title || ""), "zh-CN"); });
    else if (MG.sort === "messages") list.sort(function (a, b) { return Number(b.messages || 0) - Number(a.messages || 0); });
    else list.sort(function (a, b) { return Number(b.updated_at || 0) - Number(a.updated_at || 0); });
    return list;
  }

  function highlight(text, q) {
    var src = String(text == null ? "" : text);
    var needle = String(q == null ? "" : q);
    if (!needle) return esc(src);
    var re = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
    var out = "", last = 0, m, guard = 0;
    while ((m = re.exec(src)) !== null && guard < 2000) {
      guard++;
      if (!m[0]) { re.lastIndex++; continue; }
      out += esc(src.slice(last, m.index)) + '<mark class="hit">' + esc(m[0]) + "</mark>";
      last = m.index + m[0].length;
    }
    return out + esc(src.slice(last));
  }

  function wbPillHtml(s, it) {
    if (it) {
      var st = it.status || "";
      var map = {
        ready: ["ok", MG.mode === "move" ? "可以移动" : "可以复制"],
        conflict: ["warm", "两边版本不同"],
        skip_identical: ["plain", "两边内容一样"],
        same_content_move: ["ok", "移动后两边并存"],
        already_in_target: ["plain", "已在目标账号"],
        cloud_skipped: ["cloud", "云端会话，跳过"],
        same_title: ["warm", "同名不同内容"],
        edge_blocked: ["bad", "已开云端同步，需确认"]
      };
      if (it.planned_action === "blocked" || it.blocked || st === "blocked") {
        return '<span class="mg-pill bad" title="' + esc(plainify(it.reason || it.status_label || "暂不能处理")) + '">' + esc(it.edge_mapped && MG.mode === "move" ? "已开云端同步，需确认" : plainify(it.status_label || "暂不能处理")) + "</span>";
      }
      var m = map[st] || ["ok", plainify(it.status_label || "可处理")];
      return '<span class="mg-pill ' + m[0] + '" title="' + esc(plainify(it.reason || it.status_label || m[1])) + '">' + esc(m[1]) + "</span>";
    }
    if (s.transport === "cloud") return '<span class="mg-pill cloud">云端会话，跳过</span>';
    if (MG.confirmMap && s.edge_mapped && MG.mode === "move") return '<span class="mg-pill ok">已确认</span>';
    return '<span class="mg-pill plain">' + (state.checked.has(s.id) ? "正在检查…" : "未勾选") + "</span>";
  }

  function rowDecHtml(sid, it) {
    if (!it || it.status !== "conflict" || !(it.allowed_decisions || []).length) return "";
    var cur = MG.decisions[sid] != null ? MG.decisions[sid] : (it.decision || it.allowed_decisions[0].value);
    var opts = it.allowed_decisions.map(function (o) {
      return '<option value="' + esc(o.value) + '"' + (o.value === cur ? " selected" : "") + ">" + esc(plainify(o.label || o.value)) + "</option>";
    }).join("");
    return '<select class="select slim" data-dec-sid="' + esc(sid) + '" aria-label="处理方式">' + opts + "</select>";
  }

  function renderSessions() {
    var box = $("#wbList");
    if (!box) return;
    var all = state.sessions || [];
    var list = visibleSessions();
    var navC = $("#navSessions");
    if (navC) { navC.textContent = all.length; applyNavCounts(); }
    if (state.sessionsLoading && !all.length) {
      box.innerHTML = '<div class="sess-loading"><span class="spin"></span>正在读取该账号的对话记录…</div>';
      $("#wbEmpty").hidden = true;
    } else if (state.sessionsError) {
      box.innerHTML = '<div class="empty" style="padding:14px 2px">' + esc(state.sessionsError) + "</div>";
      $("#wbEmpty").hidden = true;
    } else if (!all.length) {
      box.innerHTML = '<div class="empty" style="padding:14px 2px">' + (state.fromUid ? "该账号暂无本地或云端对话。" : "请先在左侧选择来源账号。") + "</div>";
      $("#wbEmpty").hidden = true;
    } else if (!list.length) {
      box.innerHTML = "";
      $("#wbEmpty").hidden = false;
    } else {
      var q = String(MG.query || "").trim();
      box.innerHTML = list.map(function (s) {
        var it = MG.preMap[s.id];
        var fm = s.family || {};
        var tags = "";
        if (MG.showTech && s.code) tags += '<span class="mg-mono mg-small">' + esc(s.code) + "</span>";
        if (s.transport === "cloud") tags += '<span class="chip plain">云端</span>';
        else if (s.is_clone) tags += '<span class="chip plain">副本</span>';
        if (Number(fm.same_title_count || 0) > 1) tags += '<span class="chip warm">同名不同内容</span>';
        if (MG.showTech && s.origin_confidence_label) tags += '<span class="chip plain">' + esc(plainify(s.origin_confidence_label)) + "</span>";
        var meta = [];
        if (s.space) meta.push(highlight(s.space, q));
        if (s.transport !== "cloud" && s.messages != null) meta.push(esc(s.messages) + " 条消息");
        if (MG.showTech && s.hash_short) meta.push('<span class="mg-mono">hash ' + esc(s.hash_short) + "</span>");
        if (s.updated) meta.push(esc(String(s.updated).slice(5, 16)));
        if (s.origin_history_label) meta.push(esc(s.origin_history_label));
        var key = s.logical_id || s.id;
        return '<div class="mg-cand-row' + (state.checked.has(s.id) ? " is-checked" : "") + '" data-row-sid="' + esc(s.id) + '">' +
          '<input type="checkbox" class="chk sess-check" data-id="' + esc(s.id) + '"' + (state.checked.has(s.id) ? " checked" : "") + ' aria-label="选择该对话">' +
          '<div class="mg-cand-body" data-act="mg_row_toggle" data-sid="' + esc(s.id) + '">' +
            '<div class="mg-cand-title-line"><span class="mg-cand-title">' + highlight(s.title || "(无标题)", q) + "</span>" + tags + "</div>" +
            (s.preview ? '<div class="mg-cand-preview">' + highlight(s.preview, q) + "</div>" : "") +
            '<div class="mg-cand-meta">' + meta.join("<span>·</span>") + "</div>" +
          "</div>" +
          '<div class="mg-cand-ops"><span data-wb-pill="' + esc(s.id) + '">' + wbPillHtml(s, it) + "</span>" +
            '<div style="display:flex;gap:4px;justify-content:flex-end;flex-wrap:wrap">' +
              '<button type="button" class="btn small ghost" data-act="mg_passport" data-key="' + esc(key) + '">详情</button>' +
            "</div>" +
            '<span data-wb-decsel="' + esc(s.id) + '">' + rowDecHtml(s.id, it) + "</span>" +
          "</div></div>";
      }).join("");
      $("#wbEmpty").hidden = true;
    }
    updatePicked();
    renderPrecheckPills();
  }

  function renderPrecheckPills() {
    var all = state.sessions || [];
    var byId = {};
    all.forEach(function (s) { byId[s.id] = s; });
    $$("[data-wb-pill]").forEach(function (el) {
      var sid = el.getAttribute("data-wb-pill");
      if (byId[sid]) el.innerHTML = wbPillHtml(byId[sid], MG.preMap[sid]);
    });
    $$("[data-wb-decsel]").forEach(function (el) {
      if (el.contains(document.activeElement) || isCselActiveIn(el)) {
        $$("[data-dec-sid]", el).forEach(function (sel) {
          var sid = sel.getAttribute("data-dec-sid"), v = MG.decisions[sid];
          if (v != null) sel.value = v;
        });
        return;
      }
      var sid = el.getAttribute("data-wb-decsel");
      el.innerHTML = rowDecHtml(sid, MG.preMap[sid]);
    });
    enhanceSelectsIn($("#wbList"));
  }

  function updatePicked() {
    var vis = visibleSessions();
    var pickedVis = vis.filter(function (s) { return state.checked.has(s.id); }).length;
    var n = state.checked.size;
    var pc = $("#wbPickedChip"), dc = $("#wbDraftChip"), ca = $("#wbCheckAll"), lbl = $("#wbSelAllLbl"), cc = $("#wbCandCount");
    if (pc) { pc.textContent = "已选 " + n + " 项"; pc.className = "chip" + (n ? " ok" : " plain"); }
    if (dc) { dc.textContent = "已选 " + n + " 项"; dc.className = "chip" + (n ? " ok" : " plain"); }
    if (ca) { ca.checked = vis.length > 0 && pickedVis === vis.length; ca.indeterminate = pickedVis > 0 && pickedVis < vis.length; }
    if (lbl) lbl.textContent = "全选当前筛选 " + vis.length + " 个";
    if (cc) cc.textContent = MG.query ? ("匹配 " + vis.length + " / 共 " + (state.sessions || []).length + " 条") : ("共 " + (state.sessions || []).length + " 条对话");
  }

  function buildPrecheckSpec() {
    var toAcc = boundAccountByName(state.toName);
    return {
      to: state.toName || "",
      to_uid: toAcc ? toAcc.uid : "",
      from_uid: state.fromUid || "",
      ids: Array.from(state.checked),
      all: false,
      group_ids: [],
      mode: MG.mode,
      decisions: Object.assign({}, MG.decisions),
      extras: extraFlags(),
      confirm_mapping_move: !!MG.confirmMap
    };
  }

  function touchDraft() {
    MG.idempotencyKey = newIdemKey();
    updateExecBtn();
  }

  function schedulePrecheck(delay) {
    clearTimeout(MG.precheckTimer);
    MG.precheckTimer = setTimeout(function () { runPrecheck(false); }, delay == null ? 250 : delay);
  }

  function runPrecheck(force, specArg) {
    clearTimeout(MG.precheckTimer);
    var spec = specArg || buildPrecheckSpec();
    var selectedN = spec.ids ? spec.ids.length : state.checked.size;
    if (!state.checked.size) {
      MG.precheckSeq++;
      MG.precheck = { ok: true, summary: { selected: 0, execute: 0, skip: 0, conflict: 0, cloud_skipped: 0, blocked_items: 0, identical_skip: 0, keep_both: 0 }, items: [], gates: [], blocked: true, block_reasons: ["先在左边勾选要处理的对话，没勾选不会改动任何内容"] };
      MG.preMap = {};
      MG.precheckLoading = false;
      renderPrecheck();
      renderPrecheckPills();
      updateExecBtn();
      return Promise.resolve(MG.precheck);
    }
    if (!state.toName && !allBoundAccounts().length) {
      MG.precheckSeq++;
      MG.precheck = { ok: true, summary: { selected: state.checked.size, execute: 0, skip: 0, conflict: 0, cloud_skipped: 0 }, items: [], gates: [], blocked: true, block_reasons: ["还没有已绑定的目标账号：请先到「账号与接力」绑定目标"] };
      MG.preMap = {};
      MG.precheckLoading = false;
      renderPrecheck();
      renderPrecheckPills();
      updateExecBtn();
      return Promise.resolve(MG.precheck);
    }
    var seq = ++MG.precheckSeq;
    MG.precheckLoading = true;
    var stEl = $("#wbPreState");
    if (stEl) stEl.textContent = "正在检查…";
    updateExecBtn();
    return postAction(Object.assign({ action: "sessions_precheck" }, spec)).then(function (d) {
      if (seq !== MG.precheckSeq) return null;
      MG.precheckLoading = false;
      if (d && d.ok) {
        MG.precheck = d;
      } else {
        MG.precheck = { ok: false, summary: { selected: selectedN, execute: 0, skip: 0, conflict: 0, cloud_skipped: 0 }, items: [], gates: [], blocked: true, block_reasons: [msgOf(d)] };
      }
      var map = {};
      (MG.precheck.items || []).forEach(function (it) { if (it && it.src_sid) map[it.src_sid] = it; });
      MG.preMap = map;
      renderPrecheck();
      renderPrecheckPills();
      return MG.precheck;
    }).catch(function (e) {
      if (seq !== MG.precheckSeq) return null;
      MG.precheckLoading = false;
      if (e && e.unauthorized) { handleUnauthorized(); updateExecBtn(); return null; }
      MG.precheck = { ok: false, summary: { selected: selectedN, execute: 0, skip: 0, conflict: 0, cloud_skipped: 0 }, items: [], gates: [], blocked: true, block_reasons: ["检查请求失败：" + (e && e.message ? e.message : e)] };
      MG.preMap = {};
      renderPrecheck();
      renderPrecheckPills();
      return MG.precheck;
    });
  }

  function precheckGateLabel(g, s) {
    var k = String((g && g.key) || "");
    if (k === "db_lock") return g && g.ok === false ? "数据库当前正忙" : "数据库状态正常";
    if (k === "snapshot") return g && g.warn ? "目标账号登录已过期（不影响复制）" : "目标账号登录状态正常";
    if (k === "switch_auth") return "切号前会自动检查登录状态";
    if (k === "selection") return "已勾选 " + ((s && s.selected) || 0) + " 个对话，本次会处理 " + ((s && s.execute) || 0) + " 个";
    return plainify((g && (g.label || g.key)) || "检查项");
  }

  function renderPrecheck() {
    var p = MG.precheck;
    var stEl = $("#wbPreState");
    if (stEl) stEl.textContent = MG.precheckLoading ? "正在检查…" : (p ? "已检查" : "");
    var s = (p && p.summary) || {};
    var sumBox = $("#wbPreSummary");
    if (sumBox) {
      var cells = [
        [s.execute || 0, "可以直接处理"],
        [s.identical_skip != null && s.skip === s.identical_skip ? s.identical_skip : (s.skip != null ? s.skip : (s.identical_skip || 0)), "内容相同跳过"],
        [s.keep_both != null ? s.keep_both : (s.conflict || 0), "需要你选择"],
        [(s.cloud_skipped || 0), "其他跳过"]
      ];
      sumBox.innerHTML = cells.map(function (c) { return '<div class="c"><b>' + c[0] + "</b><span>" + c[1] + "</span></div>"; }).join("");
    }
    var gate = $("#wbGates");
    if (gate) {
      var gates = (p && p.gates) || [];
      var warnGate = gates.some(function (g) { return g && g.warn; });
      var failGate = gates.some(function (g) { return g && g.ok === false && !g.warn; });
      var isBad = !p || p.blocked || p.ok === false || failGate;
      var isWarn = !isBad && (warnGate || (p.warnings || []).length > 0);
      gate.className = "mg-gate-box " + (isBad ? "is-bad" : (isWarn ? "is-warn" : "is-ok"));
      var reasons = (p && p.block_reasons) || [];
      var title = !p ? "先在左边勾选要处理的对话，会自动帮你检查" : (isBad ? "现在还不能执行" : (isWarn ? "可以执行（有提示请看一下）" : "检查通过，可以执行"));
      var html = '<div class="mg-gate-title">' + esc(title) + "</div>";
      if (reasons.length) html += "<ul>" + reasons.slice(0, 4).map(function (r) { return "<li>" + esc(plainify(r)) + "</li>"; }).join("") + "</ul>";
      if (gates.length) {
        html += '<div class="mg-gate-chips">' + gates.map(function (g) {
          var cls = g.warn ? "warm" : (g.ok === false ? "danger" : "ok");
          return '<span class="chip ' + cls + '" title="' + esc(plainify(g.label || "")) + '">' + esc(precheckGateLabel(g, s)) + "</span>";
        }).join("") + "</div>";
      }
      if (p && (p.warnings || []).length) html += "<ul>" + p.warnings.slice(0, 3).map(function (w) { return "<li>" + esc(plainify(w)) + "</li>"; }).join("") + "</ul>";
      gate.innerHTML = html;
      var sw = $("#wbSnapWarn");
      if (sw) {
        var snapWarn = gates.some(function (g) { return g && g.warn && (String(g.key || "").indexOf("snap") >= 0 || /登录态|快照|未授权|401|授权/.test(g.label || "")); });
        sw.hidden = !snapWarn;
      }
    }
    var cn = $("#wbClientNote");
    if (cn) cn.hidden = !((p && p.client_running) || (state.data && state.data.client_running));

    // E3 守卫
    var edgeItems = (p && p.items || []).filter(function (it) { return it.edge_mapped && it.planned_action !== "skip"; });
    var showEdge = MG.mode === "move" && edgeItems.length > 0;
    var ew = $("#wbEdgeWrap");
    if (ew) ew.hidden = !showEdge;
    var cm = $("#wbConfirmMap");
    if (cm) cm.checked = !!MG.confirmMap;

    // 待处理决策
    var confs = (p && p.items || []).filter(function (it) { return it.status === "conflict" && (it.allowed_decisions || []).length; });
    var dw = $("#wbDecisionsWrap"), dl = $("#wbDecisions");
    if (dw) dw.hidden = !confs.length;
    if (dl && confs.length) {
      var curVals = {};
      $$("[data-dec-sid]", dl).forEach(function (sel) { curVals[sel.getAttribute("data-dec-sid")] = sel.value; });
      if (!dl.contains(document.activeElement) && !isCselActiveIn(dl)) {
        dl.innerHTML = confs.map(function (it) {
          var cur = MG.decisions[it.src_sid] != null ? MG.decisions[it.src_sid] : (it.decision || (it.allowed_decisions[0] && it.allowed_decisions[0].value));
          var opts = it.allowed_decisions.map(function (o) {
            return '<option value="' + esc(o.value) + '"' + (o.value === cur ? " selected" : "") + ">" + esc(plainify(o.label || o.value)) + "</option>";
          }).join("");
          return '<div class="mg-dec-item"><b title="' + esc(it.title) + '">' + esc(it.title || shortId(it.src_sid)) + '</b>' +
            '<select class="select slim" data-dec-sid="' + esc(it.src_sid) + '">' + opts + "</select></div>";
        }).join("");
      }
    } else if (dl) {
      dl.innerHTML = "";
      pruneDetachedCsel();
    }
    enhanceSelectsIn(dl);
    updateExecBtn();
  }

  function updateExecBtn() {
    var btn = $("#wbExecBtn");
    if (!btn) return;
    var p = MG.precheck, s = (p && p.summary) || {};
    var m = Number(s.execute || 0);
    btn.disabled = !!(state.busy || MG.precheckLoading || MG.wbExecPrechecking || !state.checked.size || !p || p.blocked || p.ok === false || m <= 0);
    btn.textContent = (MG.mode === "copy" ? "复制所选（" : "移动所选（") + m + " 项）";
  }

  /* ---------- 通用宽弹窗与确认 ---------- */
  var mgModalCloser = null;
  var mgModalGen = 0;
  function openMgModal(opts) {
    opts = opts || {};
    var mask = $("#mgModal"), box = $("#mgModalBox"), foot = $("#mgModalFoot");
    if (!mask) { mgModalGen++; return mgModalGen; }
    var gen = ++mgModalGen;
    if (mgModalCloser) { var f = mgModalCloser; mgModalCloser = null; f(false); }
    box.className = "modal" + (opts.wide ? " mg-modal-xl" : "");
    if (opts.width) box.style.maxWidth = opts.width; else box.style.maxWidth = "";
    $("#mgModalTitle").textContent = opts.title || "详情";
    $("#mgModalBody").innerHTML = opts.html || "";
    foot.innerHTML = "";
    (opts.buttons || [{ label: "关闭", cls: "btn ghost" }]).forEach(function (b, i) {
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = b.cls || "btn";
      if (b.id) btn.id = b.id;
      btn.textContent = b.label;
      if (b.disabled) btn.disabled = true;
      btn.addEventListener("click", function () {
        if (b.onClick) {
          var r = b.onClick(btn);
          if (r === false) return;
        }
        if (b.close !== false) closeMgModal(true);
      });
      foot.appendChild(btn);
    });
    mask.classList.add("show");
    enhanceSelectsIn(box);
    mgModalCloser = function (byUser) { mask.classList.remove("show"); if (opts.onClose) opts.onClose(byUser); };
    (function () {
      var target = null;
      if (opts.focusId) target = document.getElementById(opts.focusId);
      if (!target) {
        var btns = foot.querySelectorAll("button");
        target = btns[btns.length - 1] || $("#mgModalX");
        if (opts.defaultCancel !== false) {
          for (var i = 0; i < btns.length; i++) if (btns[i].className.indexOf("ghost") >= 0) { target = btns[i]; break; }
        }
      }
      if (target && target.focus) target.focus();
    })();
    return gen;
  }

  function closeMgModal(fromButton) {
    mgModalGen++;
    var mask = $("#mgModal");
    if (!mask) return;
    if (CSEL.open && mask.contains(CSEL.open.sel)) cselClose();
    mask.classList.remove("show");
    var cb = mgModalCloser;
    mgModalCloser = null;
    if (cb) cb(false);
  }

  function mgRichConfirm(opts) {
    return new Promise(function (resolve) {
      var settled = false, okRunning = false;
      function fin(v) { if (settled) return; settled = true; resolve(v); }
      var myGen = openMgModal({
        title: opts.title || "请确认", html: opts.html || "", wide: !!opts.wide,
        buttons: [
          { label: opts.cancelText || "取消", cls: "btn ghost", onClick: function () { fin(false); } },
          { label: opts.okText || "确认执行", cls: opts.okCls || "btn primary", close: false, onClick: function (btn) {
            if (okRunning) return false;
            okRunning = true;
            btn.disabled = true;
            Promise.resolve().then(function () { return opts.onOk ? opts.onOk() : true; }).then(function (ok) {
              if (ok !== false) {
                fin(true);
                if (mgModalGen === myGen) closeMgModal(true);
              } else {
                okRunning = false;
                if (mgModalGen === myGen) btn.disabled = false;
              }
            }).catch(function (e) {
              okRunning = false;
              if (mgModalGen === myGen) btn.disabled = false;
              showToast("操作异常：" + (e && e.message ? e.message : e), "err");
            });
            return false;
          } }
        ],
        onClose: function () { if (!okRunning) fin(false); }
      });
    });
  }

  /* ---------- 工作台执行流程 ---------- */
  function startWorkbenchExecute() {
    if (state.busy || MG.wbExecPrechecking) return;
    MG.wbExecPrechecking = true;
    updateExecBtn();
    function attempt(n) {
      var specSnap = JSON.parse(JSON.stringify(buildPrecheckSpec()));
      return runPrecheck(true, specSnap).then(function (p) {
        var sameSpec = JSON.stringify(specSnap) === JSON.stringify(buildPrecheckSpec());
        if (p && sameSpec) return { ok: true, p: p, spec: specSnap };
        if (n < 3) return attempt(n + 1);
        return { ok: false, reason: "勾选或参数在预检期间发生变化，请确认当前勾选后再执行。" };
      });
    }
    attempt(1).then(function (res) {
      MG.wbExecPrechecking = false;
      updateExecBtn();
      if (!res.ok) { showToast(res.reason || "预检未完成，请稍后再试。", "warn"); return; }
      var p = res.p, spec = res.spec;
      if (p.ok === false || p.blocked || !p.summary || !(p.summary.execute > 0)) {
        showToast(plainify((p && p.block_reasons && p.block_reasons[0]) || "当前检查未通过，没有改动任何内容。"), "err");
        renderPrecheck();
        return;
      }
      var s = p.summary || {};
      var extrasObj = spec.extras || {};
      var modeTxt = spec.mode === "copy"
        ? '<div class="mg-banner copy"><b>复制后原账号仍保留这些对话；内容一样的会自动跳过</b></div>'
        : '<div class="mg-banner warn"><b>移动后原账号列表里不再显示这些对话</b>（执行前会自动备份数据）</div>';
      var items = (p.items || []).slice().sort(function (a, b) { return (b.executable ? 1 : 0) - (a.executable ? 1 : 0); });
      var rows = items.slice(0, 8).map(function (it) {
        var act = it.planned_action === "copy" ? "复制" : (it.planned_action === "move" ? "移动" : (it.planned_action === "skip" ? "跳过" : "暂不处理"));
        return '<tr><td><b>' + esc(it.title || shortId(it.src_sid)) + '</b><span class="sub">' + esc(plainify(it.reason || it.status_label || "")) + "</span></td>" +
          "<td>" + esc(it.from_label || shortId(it.from_uid)) + " → " + esc(it.to_label || spec.to) + "</td>" +
          '<td><span class="chip ' + (it.planned_action === "copy" || it.planned_action === "move" ? "ok" : "plain") + '">' + act + "</span></td></tr>";
      }).join("");
      var extrasTxt = Object.keys(extrasObj).filter(function (k) { return extrasObj[k]; }).map(function (k) { return EXTRA_LABEL[k] || k; }).join("、") || "无";
      var html = modeTxt +
        '<p>方向：<b>' + esc(p.from_label || "所选来源") + " → " + esc(p.to_label || spec.to) + "</b>　共勾选 " + spec.ids.length + " 项</p>" +
        '<div class="mg-kpi4 mg-mb10"><div class="c"><b>' + (s.execute || 0) + '</b><span>直接处理</span></div><div class="c"><b>' + (s.skip || 0) + '</b><span>内容相同跳过</span></div><div class="c"><b>' + (s.conflict || 0) + '</b><span>需选择处理</span></div><div class="c"><b>' + (s.cloud_skipped || 0) + '</b><span>其他跳过</span></div></div>' +
        '<div class="mg-table-wrap"><table class="mg-table"><thead><tr><th>对话与原因（前 8 条）</th><th>方向</th><th>本次动作</th></tr></thead><tbody>' + (rows || '<tr><td colspan="3">无明细</td></tr>') + "</tbody></table></div>" +
        '<p class="mg-card-sub">一起带过去的其他数据：' + esc(extrasTxt) + "。执行前会自动备份数据；之后如需撤回，可在「历史与恢复」里按批撤销（移入回收文件夹，绝不直接删除）。" + "</p>";
      mgRichConfirm({
        title: (spec.mode === "copy" ? "确认复制所选对话" : "确认移动所选对话"), wide: true, html: html,
        okText: (spec.mode === "copy" ? "确认复制（" : "确认移动（") + (s.execute || 0) + " 项）", defaultCancel: true,
        onOk: function () { return performWorkbenchExecute(spec); }
      });
    }, function (e) {
      MG.wbExecPrechecking = false;
      updateExecBtn();
      showToast("预检异常：" + (e && e.message ? e.message : e), "err");
    });
  }

  function performWorkbenchExecute(spec) {
    setBusy(true);
    var payload = Object.assign({ action: "sessions_execute", idempotency_key: MG.idempotencyKey }, spec);
    var toast = showToast("正在备份并处理，请稍候…", "info", true);
    return postAction(payload).then(function (d) {
      setBusy(false);
      if (!d || !d.ok) {
        updateToast(toast, plainify(msgOf(d)), "err");
        runPrecheck(false);
        return false;
      }
      removeToast(toast);
      var warns = d.warnings || [];
      var copied = d.copied != null ? d.copied : 0, moved = d.moved != null ? d.moved : 0, skipped = d.skipped != null ? d.skipped : 0;
      var doneText = "已复制 " + copied + " 个对话（原账号保留），已移动 " + moved + " 个对话，跳过 " + skipped + " 个";
      showToast(doneText, warns.length ? "warn" : "ok", true);
      if (warns.length) showToast("其他数据提醒：" + plainify(warns.slice(0, 2).join("；")), "warn", true);
      spec.ids.forEach(function (id) { state.checked.delete(id); });
      MG.decisions = {};
      MG.idempotencyKey = newIdemKey();
      MG.batches = null;
      MG.overview = null;
      MG.wbLoadedAt = 0;
      loadSessions(state.fromUid, true, { silent: true });
      renderSessions();
      schedulePrecheck(80);
      openMgModal({
        title: "处理完成", wide: false,
        html: '<div class="mg-banner info"><b>' + esc(doneText) + "</b></div>" +
          '<div class="mg-kpi4"><div class="c"><b>' + copied + '</b><span>复制保留原件</span></div><div class="c"><b>' + moved + '</b><span>移动过去</span></div><div class="c"><b>' + skipped + '</b><span>跳过</span></div><div class="c"><b>' + (d.op_id ? "✓" : "—") + '</b><span>已记录历史</span></div></div>' +
          (d.client_restart_hint ? '<div class="mg-banner warn mg-mt10" style="font-size:12px;line-height:1.6">' + esc(d.client_restart_hint) + "</div>" : "") +
          (d.manifest ? '<div class="mg-path-row"><code>' + esc(d.manifest) + "</code></div>" : "") +
          '<p class="mg-card-sub mg-mt10">批次号 <span class="mg-mono">' + esc(d.op_id || "") + '</span> 已记录，之后可在「历史与恢复」里查看或撤销。</p>',
        buttons: [
          { label: "关闭", cls: "btn ghost" },
          { label: "查看历史记录", cls: "btn primary", onClick: function () {
            setView("migration");
            setMgTab("history");
          } }
        ]
      });
      return true;
    }).catch(function (e) {
      setBusy(false);
      if (e && e.unauthorized) { handleUnauthorized(); return false; }
      updateToast(toast, "无法连接本地服务：" + e, "err");
      return false;
    });
  }

  /* ---------- 血缘账本 ---------- */
  function loadOverview(force) {
    if (MG.overviewLoading) return Promise.resolve();
    if (state.view !== "migration" || MG.tab !== "ledger") return Promise.resolve();
    MG.overviewLoading = true;
    return req("/api/lineage/overview").then(function (d) {
      MG.overviewLoading = false;
      if (d && d.ok) {
        MG.overview = d;
        renderLedger();
        if (d.summary && d.summary.scanning) scheduleScanPoll();
      } else {
        showToast(plainify(msgOf(d)), "err");
      }
    }).catch(function (e) {
      MG.overviewLoading = false;
      if (!(e && e.unauthorized)) showToast("读取来源与版本列表失败：" + e, "err");
    });
  }

  function scheduleScanPoll() {
    if (MG.scanTimer) clearTimeout(MG.scanTimer);
    MG.scanTimer = setTimeout(function () {
      MG.scanTimer = null;
      if (state.view === "migration" && MG.tab === "ledger" && MG.overview && MG.overview.summary && MG.overview.summary.scanning) {
        MG.overviewLoading = false;
        loadOverview(true);
      }
    }, 1800);
  }

  function scanLineage() {
    var btn = $("#mgScanBtn");
    if (btn) btn.disabled = true;
    var line = $("#mgScanLine");
    if (line) { line.hidden = false; line.innerHTML = '<span class="spin"></span>正在检查本地各副本的版本…'; }
    postAction({ action: "lineage_scan" }).then(function (d) {
      if (btn) btn.disabled = false;
      if (d && d.ok) {
        showToast(plainify(d.report || "版本检查完成"), "ok");
        MG.overviewLoading = false;
        loadOverview(true);
      } else {
        if (line) line.hidden = true;
        showToast(msgOf(d), "err");
      }
    }).catch(function (e) {
      if (btn) btn.disabled = false;
      if (line) line.hidden = true;
      showToast("扫描请求失败：" + e, "err");
    });
  }

  function renderLedger() {
    var o = MG.overview;
    if (!o) return;
    var s = o.summary || {}, kpis = $("#mgLedgerKpis");
    if (kpis) {
      kpis.innerHTML = [
        ["同来源对话组数", s.logical_count || 0, "按同一来源的对话归为一组"],
        ["本地副本总数", s.replica_count || 0, "本机现有的对话份数（不含云端 " + (s.cloud_count || 0) + " 份）"],
        ["不同内容版本数", s.version_sum || 0, "内容不一样的版本各算一个"],
        ["最多相同份数", s.max_identical || 0, "同一版本最多的副本份数"]
      ].map(function (c) { return '<div class="mg-kpi-cell"><span>' + c[0] + "</span><b>" + c[1] + "</b><small>" + c[2] + "</small></div>"; }).join("");
    }
    $$("#mgConfChips [data-mgconf]").forEach(function (b) {
      var k = b.getAttribute("data-mgconf");
      var on = k === "sametitle" ? MG.sameTitleOnly : (!MG.sameTitleOnly && MG.confFilter === k);
      b.classList.toggle("active", !!on);
    });
    var hb = $("#mgHashBar");
    if (hb) {
      hb.hidden = !(s.unhashed_replicas > 0);
      if (!hb.hidden) hb.innerHTML = '<span>还有 <b>' + s.unhashed_replicas + '</b> 份副本尚未检查版本，暂时无法判断是否完全相同。</span><button type="button" class="btn small" data-act="mg_scan">立即检查版本</button>';
    }
    var sl = $("#mgScanLine");
    if (sl && s.scanning) { sl.hidden = false; sl.innerHTML = '<span class="spin"></span>正在后台检查本地副本版本，完成后自动刷新…'; }
    else if (sl) sl.hidden = true;
    renderLedgerList();
  }

  function renderLedgerList() {
    var box = $("#mgLedgerList");
    if (!box || !MG.overview) return;
    var fams = (MG.overview.families || []).slice();
    if (MG.sameTitleOnly) fams = fams.filter(function (f) { return Number(f.same_title_count || 0) > 1; });
    if (MG.confFilter && MG.confFilter !== "all") fams = fams.filter(function (f) { return (f.origin_confidence || "unknown") === MG.confFilter; });
    var q = String(MG.ledgerQuery || "").trim().toLowerCase();
    if (q) {
      fams = fams.filter(function (f) {
        var ac = (f.accounts || []).map(function (a) { return a.label; }).join(" ");
        return [f.title, f.code, f.origin_label, f.space_names && f.space_names.join(" "), ac].join(" ").toLowerCase().indexOf(q) >= 0;
      });
    }
    if (!fams.length) { box.innerHTML = '<div class="empty">这里用来看同一篇对话在哪些账号有副本、内容是否一样。当前筛选下暂无记录。</div>'; return; }
    box.innerHTML = '<div class="mg-fam-list">' + fams.map(function (f) {
      var tags = "";
      if (f.has_divergence) tags += '<span class="chip warm">版本不同</span>';
      if (f.has_duplicates) tags += '<span class="chip mg-tag-copy">有重复</span>';
      if (f.is_move_chain) tags += '<span class="chip plain">只移动过</span>';
      if (Number(f.same_title_count || 0) > 1) tags += '<span class="chip warm">同名不同内容 ×' + f.same_title_count + "</span>";
      if (f.cloud_count) tags += '<span class="chip plain">云端 ' + f.cloud_count + "</span>";
      var accts = (f.accounts || []).map(function (a) {
        return '<span class="mg-acct-pill">' + esc(a.label || shortId(a.uid)) + (a.active ? " · 当前" : "") + " ×" + (a.count || 1) + "</span>";
      }).join("");
      var firstLocal = (f.replicas || []).filter(function (r) { return r.transport !== "cloud"; })[0] || (f.replicas || [])[0] || {};
      return '<article class="mg-fam-card" data-fam-code="' + esc(f.code || "") + '">' +
        '<div class="mg-fam-top"><div class="mg-fam-main"><div class="mg-fam-title-row"><span class="mg-fam-title">' + esc(f.title || "(无标题)") + '</span><span class="chip plain mg-mono">' + esc(f.code || "") + "</span>" + confChipHtml(f) + "</div>" +
        '<div class="mg-fam-tags">' + tags + (f.origin_label ? '<span class="mg-small">' + esc(plainify(f.origin_label)) + "</span>" : "") + "</div></div>" +
        '<div class="mg-fam-acts"><button type="button" class="btn small" data-act="mg_passport" data-key="' + esc(f.logical_id || f.code || firstLocal.sid || "") + '">详情</button>' +
        '<button type="button" class="btn small ghost" data-act="mg_family_to_wb" data-key="' + esc(f.logical_id || "") + '" data-sid="' + esc(firstLocal.sid || "") + '" data-uid="' + esc(firstLocal.uid || "") + '">去复制/移动</button></div></div>' +
        '<div class="mg-fam-bottom"><span><b>' + (f.replica_count || 0) + "</b> 副本 · <b>" + (f.version_count || 0) + "</b> 内容版本 · 最多 <b>" + (f.max_identical || 0) + "</b> 份相同</span>" +
        '<div class="mg-fam-accts">' + accts + "</div><span>" + esc(f.latest_updated_text || "") + "</span></div></article>";
    }).join("") + "</div>";
  }

  function familyToWorkbench(famKey, sid, uid) {
    setView("migration");
    setMgTab("workbench", true);
    var targetUid = uid || state.fromUid;
    var switchSrc = targetUid && String(targetUid) !== String(state.fromUid);
    if (targetUid) {
      state.fromUid = targetUid;
      syncWbFromToInputs();
    }
    if (sid) state.checked.add(sid);
    touchDraft();
    loadSessions(state.fromUid, switchSrc, { silent: !switchSrc && !!state.sessions.length }).then(function () {
      renderSessions();
      var row = sid && document.querySelector('.mg-cand-row[data-row-sid="' + cssEsc(sid) + '"]');
      if (row) { row.classList.add("flash"); row.scrollIntoView({ block: "center" }); }
      applyPendingSelect();
    });
    schedulePrecheck(80);
    showToast("已帮你勾选：这篇对话的一个副本（可在「复制与移动」继续处理）。", "ok");
  }

  /* ---------- 会话护照抽屉与差异对比 ---------- */
  function openPassportDrawer(key) {
    if (!key) return;
    MG.passport.key = String(key);
    var mask = $("#mgDrawerMask");
    if (!mask) return;
    mask.hidden = false;
    document.body.classList.add("mg-lock-scroll");
    $("#mgDrawerTitle").textContent = "对话详情";
    $("#mgDrawerBody").innerHTML = '<div class="sess-loading"><span class="spin"></span>正在读取对话详情与来源记录…</div>';
    req("/api/lineage/passport?key=" + encodeURIComponent(key)).then(function (d) {
      if (MG.passport.key !== String(key)) return;
      if (!d || !d.ok) {
        $("#mgDrawerBody").innerHTML = '<div class="empty">' + esc(msgOf(d)) + "</div>";
        return;
      }
      MG.passport.data = d;
      MG.passport.loadedKey = String(key);
      var pick = pickDefaultComparePair(d);
      MG.passport.a = pick[0];
      MG.passport.b = pick[1];
      renderPassport();
    }).catch(function (e) {
      if (MG.passport.key !== String(key)) return;
      $("#mgDrawerBody").innerHTML = '<div class="empty">读取详情失败：' + esc(String(e)) + "</div>";
    });
  }

  function closePassportDrawer() {
    var mask = $("#mgDrawerMask");
    if (!mask || mask.hidden) return;
    var drawer = $("#mgDrawer");
    if (CSEL.open && drawer && drawer.contains(CSEL.open.sel)) cselClose();
    mask.hidden = true;
    document.body.classList.remove("mg-lock-scroll");
    MG.passport.key = "";
    try {
      var u = new URL(window.location.href);
      if (u.searchParams.get("passport")) {
        u.searchParams.delete("passport");
        history.replaceState(null, "", u.pathname + u.search);
      }
    } catch (e) {}
  }

  function pickDefaultComparePair(d) {
    var f = d.family || {};
    var locs = (f.replicas || []).filter(function (r) { return r.transport !== "cloud"; });
    if (locs.length < 2) return [locs[0] ? locs[0].sid : "", ""];
    var ps = (d.pair_states || []).filter(function (p) {
      return pairSid(p.a) && pairSid(p.b) && p.state !== "Identical";
    })[0];
    if (ps) return [pairSid(ps.a), pairSid(ps.b)];
    for (var i = 1; i < locs.length; i++) {
      if ((locs[i].hash || locs[i].hash_short || i) !== (locs[0].hash || locs[0].hash_short || "x")) return [locs[0].sid, locs[i].sid];
    }
    return [locs[0].sid, locs[1].sid];
  }

  function passportRelSummary(locs, ps, f) {
    if (locs.length < 2) return "本地只有 1 份";
    var locSids = {};
    locs.forEach(function (r) { locSids[String(r.sid)] = true; });
    var localPs = ps.filter(function (p) { return locSids[String(pairSid(p.a))] && locSids[String(pairSid(p.b))]; });
    if (!localPs.length) {
      return (f.version_count || 0) <= 1 ? "内容完全相同" : "内容存在多个版本";
    }
    var states = {};
    localPs.forEach(function (p) { states[p.state] = (states[p.state] || 0) + 1; });
    if (states.Identical === localPs.length) return "内容完全相同";
    if (states.Diverge || states.Unknown) return "内容已分叉（各有新对话）";
    // 只有先后领先/落后关系：按内容相同连通分量区分「几份更全 + 几份早期拷贝」
    var parent = {};
    locs.forEach(function (r) { parent[String(r.sid)] = String(r.sid); });
    function find(x) { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; }
    localPs.forEach(function (p) {
      if (p.state === "Identical") {
        var ra = find(String(pairSid(p.a))), rb = find(String(pairSid(p.b)));
        if (ra !== rb) parent[rb] = ra;
      }
    });
    var comps = {};
    locs.forEach(function (r) {
      var rt = find(String(r.sid));
      if (!comps[rt]) comps[rt] = [];
      comps[rt].push(r);
    });
    var compKeys = Object.keys(comps);
    if (compKeys.length === 1) return "内容完全相同";
    if (compKeys.length === 2) {
      var singleKey = null;
      for (var ci = 0; ci < compKeys.length; ci++) {
        if (comps[compKeys[ci]].length === 1) singleKey = compKeys[ci];
      }
      if (singleKey) {
        var otherKey = compKeys[0] === singleKey ? compKeys[1] : compKeys[0];
        return "1 份更全，另 " + comps[otherKey].length + " 份是它的早期拷贝";
      }
    }
    var hashes = {};
    locs.forEach(function (r) { hashes[r.hash || r.hash_short || String(r.sid)] = true; });
    var nVer = Object.keys(hashes).length || compKeys.length;
    return "多份先后更新（有 " + nVer + " 个不同内容）";
  }

  function passportSideLabel(sid) {
    var d = MG.passport.data || {};
    var locs = ((d.family || {}).replicas || []).filter(function (r) { return r.transport !== "cloud"; });
    for (var i = 0; i < locs.length; i++) {
      if (String(locs[i].sid) === String(sid)) return locs[i].account_label || shortId(locs[i].uid || sid);
    }
    return shortId(sid);
  }

  function renderPassport() {
    var d = MG.passport.data;
    if (!d) return;
    var f = d.family || {};
    $("#mgDrawerTitle").textContent = "对话详情 · " + (f.title || (MG.showTech ? f.code : "") || "对话");
    var locs = (f.replicas || []).filter(function (r) { return r.transport !== "cloud"; });
    var ps = d.pair_states || [];
    var rel = passportRelSummary(locs, ps, f);
    var orderedGroups = (d.replica_groups || []).slice();
    function groupRank(g) {
      var reps = g.replicas || [];
      var hasOrig = reps.some(function (r) { return !r.is_clone && !r.cloned_from_sid && !r.from_label; });
      if (hasOrig) return 0;
      if (g.kind === "identical" || String(g.label || "").indexOf("内容完全一致") !== -1) return 1;
      return 2;
    }
    orderedGroups.sort(function (a, b) { return groupRank(a) - groupRank(b); });
    var groupsHtml = orderedGroups.map(function (g) {
      var greps = g.replicas || [];
      var gCount = g.count || greps.length;
      var gLabel = plainify(g.label || "") || (g.kind === "identical" ? "内容完全一致" : "不同版本");
      if (gLabel.indexOf("独立版本") !== -1 || gCount <= 1) {
        var only = greps[0] || {};
        var isOrigMember = !only.is_clone && !only.cloned_from_sid && !only.from_label;
        if (groupRank(g) === 0 && isOrigMember) gLabel = "原始版本";
        else if (gCount <= 1) gLabel = "单独分支（内容与其它份不同）";
        else gLabel = gLabel.replace("独立版本 / 分支", "版本分组");
      }
      var rows = greps.map(function (r) {
        var subBits = [];
        if (MG.showTech && r.hash_short) subBits.push("hash " + r.hash_short);
        subBits.push(r.transport === "cloud" ? "云端记录" : (r.messages || 0) + " 条消息");
        if (r.updated_text) subBits.push(r.updated_text);
        var originText = originKindText(r), originTitle = originText;
        if (r.transport !== "cloud" && r.from_label) {
          originText = "复制自 " + r.from_label;
          originTitle = r.copy_note || originText;
        } else if (r.transport !== "cloud" && r.copy_note && (r.is_clone || r.origin_kind === "copy")) {
          originText = r.copy_note;
          originTitle = r.copy_note;
        }
        return '<div class="mg-pp-rep"><span class="chip plain">' + esc(r.account_label || shortId(r.uid)) + "</span>" +
          '<div class="mg-pp-rep-main">' + esc(r.title || "") + "<small>" + esc(subBits.join(" · ")) + "</small></div>" +
          '<span class="chip plain mg-pp-origin" title="' + esc(originTitle) + '">' + esc(originText) + "</span>" +
          (r.transport !== "cloud" ? '<button type="button" class="btn small ghost" data-act="mg_read_sid" data-sid="' + esc(r.sid) + '">阅读全文</button>' : "") + "</div>";
      }).join("");
      return '<div class="mg-pp-group"><div class="mg-pp-group-h"><span>' + esc(gLabel) + '</span><span class="chip plain">' + gCount + " 份</span></div>" + rows + "</div>";
    }).join("");

    var copyRecs = Array.isArray(d.copy_records) ? d.copy_records : [];
    var copiesHtml = "";
    if (copyRecs.length) {
      var recRows = copyRecs.slice(0, 8).map(function (cr) {
        var fromL = cr.from_label || shortId(cr.from_sid || "") || "未知账号";
        var toL = cr.to_label || shortId(cr.to_sid || "") || "未知账号";
        var timeTxt = cr.ts_text || (cr.ts ? fmtWhen(cr.ts) : "") || "";
        var noteTxt = cr.note ? String(cr.note) : "";
        return '<div class="mg-pp-copy-row"' + (noteTxt ? ' title="' + esc(noteTxt) + '"' : "") + ">" +
          '<span class="mg-pp-copy-route"><span class="mg-pp-copy-from">' + esc(fromL) + '</span><span class="mg-pp-copy-arrow">→</span><span class="mg-pp-copy-to">' + esc(toL) + "</span></span>" +
          '<span class="mg-pp-copy-time">' + esc(timeTxt) + "</span></div>";
      }).join("");
      if (copyRecs.length > 8) recRows += '<div class="mg-pp-copy-more">另有 ' + (copyRecs.length - 8) + ' 条更早的复制记录</div>';
      copiesHtml = '<div class="mg-pp-sec mg-pp-copies-sec"><h4>复制记录</h4><div class="mg-pp-copies">' + recRows + "</div></div>";
    }

    var aVal = MG.passport.a, bVal = MG.passport.b;
    var repOpts = function (selSid) {
      return locs.map(function (r) {
        var label = (r.account_label || "") + " · " + (MG.showTech && r.hash_short ? r.hash_short + " · " : "") + (r.messages || 0) + " 条";
        return '<option value="' + esc(r.sid) + '"' + (r.sid === selSid ? " selected" : "") + '>' + esc(label) + "</option>";
      }).join("");
    };
    var cmpHtml = '<div class="mg-pp-cmp-box"><div class="mg-sec-title" style="margin-top:0">对比两份内容</div>';
    if (locs.length >= 2) {
      cmpHtml += '<div class="mg-pp-cmp-grid"><label class="mini-field"><span>副本 A</span><select id="ppCmpA" class="select" data-pp-side="a">' + repOpts(aVal) + '</select></label>' +
        '<label class="mini-field"><span>副本 B</span><select id="ppCmpB" class="select" data-pp-side="b">' + repOpts(bVal) + "</select></label></div>" +
        '<div style="margin-top:10px;display:flex;gap:8px;align-items:center;flex-wrap:wrap"><button type="button" class="btn small primary" data-act="mg_diff">对比差异</button><span class="mg-small">对比只读取内容，不会修改任何数据</span></div>' +
        '<p class="mg-pp-cmp-tip">想快速看其它组合，直接在上方切换副本 A / 副本 B 即可</p>' +
        '<div class="mg-pp-cmp-result" id="ppCmpResult" hidden></div>';
    } else {
      cmpHtml += '<p class="mg-card-sub">这篇对话本地只有 ' + locs.length + " 份，暂无对比对象（至少需要 2 份本地副本）。</p>";
    }
    cmpHtml += "</div>";

    var confLblMap = { observed: "实时核对确认", manifest: "根据历史迁移记录整理", inferred: "根据内容比对推测", unknown: "来源待确认" };
    var confC = f.origin_confidence || "unknown";
    var confLblTxt = confLblMap[confC] || "来源待确认";
    var drawerConfChip = '<span class="chip conf-chip ' + confClass(confC) + '">' + esc(confLblTxt) + "</span>";
    var originLineTxt = f.origin_label ? plainify(f.origin_label) : "";

    var evs = (d.events || []).map(function (ev) {
      return '<li class="mg-tl-item"><div class="mg-tl-meta"><span class="chip plain">' + esc(plainify(ev.type_label || ev.type || "记录")) + "</span>" +
        (ev.confidence_label ? '<span class="chip conf-chip ' + confClass(ev.confidence) + '">' + esc(plainify(ev.confidence_label)) + "</span>" : "") +
        (ev.from_label || ev.to_label ? '<span class="mg-small">' + esc(ev.from_label || "—") + " → " + esc(ev.to_label || "—") + "</span>" : "") + "</div>" +
        '<div class="mg-tl-desc">' + esc(plainify(ev.description || "")) + '</div><div class="mg-tl-time">' + esc(fmtWhen(ev.at) || ev.at || "") + "</div></li>";
    }).join("");

    var bch = (d.batches || []).map(function (b) {
      var bid = b.op_id || b.manifest_path || "";
      return '<button type="button" class="link-btn" data-act="mg_passport_batch" data-opid="' + esc(bid) + '" title="在「历史与恢复」中查看此批次">' + esc(plainify(b.status_label || b.op_id || "批次")) + " · " + esc(b.created_at ? fmtWhen(b.created_at) : "") + " →</button>";
    }).join("");

    var html = '<div class="mg-fam-title-row"><h3 style="font-size:16px;font-weight:650">' + esc(f.title || "(无标题)") + '</h3>' + (MG.showTech && f.code ? '<span class="chip plain mg-mono">' + esc(f.code) + "</span>" : "") + drawerConfChip + "</div>" +
      (originLineTxt && originLineTxt !== confLblTxt ? '<p class="mg-card-sub mg-mt10">' + esc(originLineTxt) + "</p>" : "") +
      '<div class="mg-pp-metrics"><div class="mg-pp-metric"><span>本地副本</span><b>' + (f.replica_count != null ? f.replica_count : locs.length) + ' 份</b></div>' +
      '<div class="mg-pp-metric"><span>不同内容版本</span><b>' + (f.version_count || 0) + ' 个</b></div><div class="mg-pp-metric mg-pp-rel"><span>关系结论</span><b>' + esc(rel) + "</b></div></div>" +
      '<div class="mg-pp-sec"><h4>有哪些相同的版本（' + (d.replica_groups || []).length + ' 组）</h4>' + (groupsHtml || '<div class="mg-mini-empty">暂无副本记录</div>') + "</div>" +
      copiesHtml + cmpHtml +
      (d.notes && d.notes.length ? '<div class="mg-banner warn mg-mt10">' + d.notes.map(function (n) { return "<div>" + esc(plainify(n)) + "</div>"; }).join("") + "</div>" : "") +
      '<div class="mg-pp-sec"><h4>来源与操作记录（新 → 旧）</h4><ul class="mg-tl">' + (evs || '<li class="mg-mini-empty">暂无操作记录</li>') + "</ul></div>" +
      (bch ? '<div class="mg-pp-sec"><h4>相关记录</h4><div class="mg-link-list">' + bch + "</div></div>" : "");
    $("#mgDrawerBody").innerHTML = html;
    enhanceSelectsIn($("#mgDrawerBody"));
  }

  function runLineageDiff() {
    var a = MG.passport.a, b = MG.passport.b;
    if (!a || !b) { showToast("请选择两份本地副本进行对比。", "err"); return; }
    if (a === b) { showToast("请分别选择两份不同的副本。", "err"); return; }
    var la = passportSideLabel(a), lb = passportSideLabel(b);
    var gen = openMgModal({
      title: "对比差异 · " + la + " ↔ " + lb, wide: true,
      html: '<div class="sess-loading"><span class="spin"></span>正在逐条比对消息内容…</div>',
      buttons: [{ label: "关闭", cls: "btn ghost" }]
    });
    postAction({ action: "lineage_diff", a: a, b: b }).then(function (d) {
      if (gen !== mgModalGen || !$("#mgModal") || !$("#mgModal").classList.contains("show")) return;
      if (!d || !d.ok) {
        $("#mgModalBody").innerHTML = '<div class="mg-banner danger">' + esc(plainify(msgOf(d))) + "</div>";
        return;
      }
      var st = d.state || "Unknown";
      var stLabel = pairStateLabel(st, d.state_label);
      var aInfo = d.a || {}, bInfo = d.b || {};
      var mA = aInfo.messages || aInfo.entries || 0, mB = bInfo.messages || bInfo.entries || 0;
      var plainSummary;
      if (st === "Identical") plainSummary = "两份内容完全相同（共 " + (d.common_prefix != null ? d.common_prefix : mA) + " 条记录）";
      else if (st === "Unknown") plainSummary = "暂时无法确认这两份的内容关系";
      else if (st === "Diverge") plainSummary = "内容已分叉：" + la + " 与 " + lb + " 各有不同的新对话";
      else {
        var aheadIsAL = d.ahead_side !== "b";
        var leadL = aheadIsAL ? la : lb, lagL = aheadIsAL ? lb : la;
        var diffN = Math.abs(mA - mB) || (aheadIsAL ? (d.a_unique || []).length : (d.b_unique || []).length);
        plainSummary = diffN ? ("内容相差：" + leadL + " 比 " + lagL + " 多 " + diffN + " 条记录") : (leadL + " 比 " + lagL + " 更新");
      }
      var rc = $("#ppCmpResult");
      if (rc) {
        rc.innerHTML = '<div class="mg-pp-cmp-result-h"><b>' + esc(la) + " ↔ " + esc(lb) + '</b><span class="mg-state-badge ' + esc(st) + '">' + esc(stLabel) + "</span></div>" +
          '<div class="mg-pp-cmp-result-s">' + esc(plainSummary) + "</div>";
        rc.setAttribute("data-a", a); rc.setAttribute("data-b", b); rc.setAttribute("data-state", st);
        rc.hidden = false;
      }
      var html = '<div class="mg-pp-diff-head"><b>' + esc(la) + " ↔ " + esc(lb) + '</b><span class="mg-state-badge ' + esc(st) + '">' + esc(stLabel) + "</span></div>" +
        '<p class="mg-pp-diff-summary">' + esc(plainSummary) + "</p>" +
        (d.summary_text && plainify(d.summary_text) !== plainSummary ? '<p class="mg-card-sub" style="margin:4px 0 10px">' + esc(plainify(d.summary_text)) + "</p>" : "");
      var sideCell = function (info) {
        return (MG.showTech && info.hash_short ? '<span class="mg-mono">' + esc(info.hash_short) + "</span> · " : "") + (info.messages || info.entries || 0) + " 条消息";
      };
      html += '<div class="mg-table-wrap"><table class="mg-table"><thead><tr><th>对比方</th><th>账号 / 对话</th><th>条数</th></tr></thead><tbody>' +
        "<tr><td><b>A</b></td><td>" + esc(aInfo.account_label || "") + " · " + esc(aInfo.title || shortId(aInfo.sid)) + "</td><td>" + sideCell(aInfo) + "</td></tr>" +
        "<tr><td><b>B</b></td><td>" + esc(bInfo.account_label || "") + " · " + esc(bInfo.title || shortId(bInfo.sid)) + "</td><td>" + sideCell(bInfo) + "</td></tr></tbody></table></div>";

      if (st === "Identical") {
        html += '<div class="mg-banner info" style="font-size:14px;text-align:center;padding:18px">两份内容完全一致（共 ' + (d.common_prefix != null ? d.common_prefix : (aInfo.entries || aInfo.messages || 0)) + " 条记录）· 无需任何处理</div>";
      } else if (st === "Unknown") {
        html += '<div class="mg-banner danger"><b>暂时无法确认两份内容的关系：不会自动覆盖或合并。</b><br>只能人工查看下方摘录，或到「来源与版本」确认来源后再处理。</div>';
      } else {
        var samples = (d.common_samples || []).slice(0, 3).map(function (m) {
          return '<div class="mg-diff-msg"><div class="mg-diff-msg-head">' + roleChip(m.role) + "<span>" + esc(m.at || "") + "</span></div><div class=\"mg-diff-msg-txt\">" + esc(m.text || "") + "</div></div>";
        }).join("");
        html += '<details class="mg-fold"><summary>共同部分记录 ' + (d.common_prefix || 0) + " 条（点击展开抽样示例）</summary>" + (samples || '<div class="mg-mini-empty">无抽样内容</div>') + "</details>";
      }
      if (st !== "Identical") {
        var uniq = function (arr) {
          if (!arr || !arr.length) return '<div class="mg-mini-empty">无额外消息</div>';
          return arr.map(function (m) {
            return '<div class="mg-diff-msg"><div class="mg-diff-msg-head">' + roleChip(m.role) + "<span>" + esc(m.at || "") + '</span></div><div class="mg-diff-msg-txt">' + esc(m.text || "") + "</div></div>";
          }).join("");
        };
        html += '<div class="mg-diff-cols"><div class="mg-diff-col"><h5>左栏 · A 独有（' + ((d.a_unique || []).length) + ' 条摘录）</h5>' + uniq(d.a_unique) + '</div><div class="mg-diff-col"><h5>右栏 · B 独有（' + ((d.b_unique || []).length) + ' 条摘录）</h5>' + uniq(d.b_unique) + "</div></div>";
      }
      $("#mgModalBody").innerHTML = html;
      var foot = $("#mgModalFoot");
      foot.innerHTML = "";
      var closeBtn = document.createElement("button");
      closeBtn.type = "button"; closeBtn.className = "btn ghost"; closeBtn.textContent = "关闭";
      closeBtn.addEventListener("click", function () { closeMgModal(true); });
      foot.appendChild(closeBtn);
      if (d.can_fast_forward) {
        var aheadIsA = d.ahead_side !== "b"; // 'a' 表示 A 领先
        var fromR = aheadIsA ? aInfo : bInfo, toR = aheadIsA ? bInfo : aInfo;
        var fromSid = aheadIsA ? a : b, toSid = aheadIsA ? b : a;
        var dirText = (aheadIsA ? "把 A 的新内容补到 B" : "把 B 的新内容补到 A") + "（" + (fromR.account_label || "") + " → " + (toR.account_label || "") + "）";
        var ffBtn = document.createElement("button");
        ffBtn.type = "button"; ffBtn.className = "btn primary"; ffBtn.id = "mgFfBtn";
        ffBtn.textContent = "把多出的新内容补到另一份";
        ffBtn.addEventListener("click", function () { runFastForward(fromSid, toSid, dirText); });
        foot.appendChild(ffBtn);
        var noteP = document.createElement("p");
        noteP.className = "mg-card-sub mg-mt10";
        noteP.textContent = "方向：" + dirText + "。只会把多出来的新消息补到另一份末尾，写入前会先备份原文件。";
        $("#mgModalBody").appendChild(noteP);
      }
    }).catch(function (e) {
      if (gen !== mgModalGen || !$("#mgModal") || !$("#mgModal").classList.contains("show")) return;
      $("#mgModalBody").innerHTML = '<div class="mg-banner danger">对比失败：' + esc(String(e)) + "</div>";
    });
  }

  function roleChip(role) {
    var r = String(role || "");
    return '<span class="chip plain">' + (r === "user" ? "用户" : (r === "assistant" ? "助手" : esc(r || "消息"))) + "</span>";
  }

  function runFastForward(fromSid, toSid, dirText) {
    uiConfirm("确认把较新的内容补到另一份吗？\n\n方向：" + dirText + "\n\n操作会先备份另一份的原始文件，再把多出的新消息补到末尾。完成后可在「历史与恢复」中撤销本次操作。", "确认同步新内容", { danger: true }).then(function (ok) {
      if (!ok) return;
      var t = showToast("正在备份并同步新内容…", "info", true);
      postAction({ action: "lineage_fast_forward", from_sid: fromSid, to_sid: toSid }).then(function (d) {
        if (d && d.ok) {
          updateToast(t, plainify(msgOf(d)), "ok");
          closeMgModal(true);
          var key = MG.passport.loadedKey || MG.passport.key;
          if (key) openPassportDrawer(key);
          if (MG.overview) { MG.overviewLoading = false; loadOverview(true); }
          MG.batches = null;
        } else {
          updateToast(t, plainify(msgOf(d)), "err");
        }
      }).catch(function (e) {
        if (e && e.unauthorized) return handleUnauthorized();
        updateToast(t, "同步新内容失败：" + e, "err");
      });
    });
  }

  /* ---------- 分组与随迁 ---------- */
  function defaultGroupExtras(ex) {
    var d = { spaces: true, memory: false, connectors: true, automations: false };
    if (ex) Object.keys(d).forEach(function (k) { if (ex[k] != null) d[k] = !!ex[k]; });
    return d;
  }

  function loadGroups(force) {
    if (MG.groupsLoading) return MG.groupsLoadingPromise || Promise.resolve();
    if (MG.groupsLoaded && !force) { renderGroupList(); renderGroupEditor(); return Promise.resolve(); }
    MG.groupsLoading = true;
    var p = req("/api/groups").then(function (d) {
      MG.groupsLoading = false;
      if (!d || !d.ok) { showToast(msgOf(d), "err"); return; }
      MG.groupsLoaded = true;
      MG.groups = d.groups || [];
      if (!MG.gDraft) {
        var first = MG.groups[0];
        if (first) selectGroup(first.group_id);
        else renderGroupEditor();
      } else if (MG.gDraft.group_id) {
        var fresh = MG.groups.filter(function (g) { return g.group_id === MG.gDraft.group_id; })[0];
        if (fresh && !MG.gDirty) { MG.gDraft = deepCopy(fresh); renderGroupEditor(); }
      }
      renderGroupList();
      // 编辑中有未保存修改时绝不重绘编辑器 DOM，避免抢走输入框焦点
      syncGroupPreviewSelects();
    }).catch(function (e) {
      MG.groupsLoading = false;
      if (!(e && e.unauthorized)) showToast("加载分组失败：" + e, "err");
    });
    MG.groupsLoadingPromise = p;
    return p;
  }

  function renderGroupList() {
    var box = $("#grpList");
    if (!box) return;
    if (!MG.groups.length) {
      box.innerHTML = '<div class="mg-mini-empty">' + (MG.groupsLoaded ? "还没有分组。点上方「新建分组」创建第一个跟随规则。" : "正在加载分组…") + "</div>";
      return;
    }
    box.innerHTML = MG.groups.map(function (g) {
      var on = (MG.gSelectedId && MG.gSelectedId === g.group_id) || (MG.gDraft && MG.gDraft.group_id === g.group_id);
      var memN = g.local_resolved_count != null ? g.local_resolved_count : (g.resolved_count || (g.resolved_members || []).length);
      var trg = (g.trigger_manual ? '<span class="chip plain">切号</span>' : "") + (g.trigger_relay ? '<span class="chip plain">接力</span>' : "");
      return '<button type="button" class="mg-grp-item' + (on ? " active" : "") + '" data-act="mg_grp_select" data-gid="' + esc(g.group_id) + '">' +
        '<div class="mg-grp-item-top"><span class="mg-grp-dot" style="background:' + safeHexColor(g.color) + '"></span><b>' + esc(g.name) + "</b>" +
        '<span class="chip ' + (g.enabled !== false ? "ok" : "plain") + '">' + (g.enabled !== false ? "启用" : "停用") + "</span></div>" +
        '<div class="mg-grp-item-meta"><span>' + memN + ' 个成员</span><span>· ' + (g.mode === "move" ? "移动" : "复制") + '</span>' + trg + "</div></button>";
    }).join("");
  }

  function selectGroup(gid) {
    var g = MG.groups.filter(function (x) { return String(x.group_id) === String(gid); })[0];
    if (!g) return;
    MG.gSelectedId = g.group_id;
    MG.gDraft = deepCopy(g);
    MG.gDraft.filter = Object.assign({ space: "", keyword: "" }, g.filter || {});
    MG.gDraft.extras = defaultGroupExtras(g.extras);
    MG.gDirty = false;
    MG.gOverrides = {};
    invalidateGroupPreview();
    renderGroupList();
    renderGroupEditor();
  }

  function newGroupDraft() {
    var g = {
      group_id: "", name: "新分组", color: "#00BE97", mode: "copy", target_policy: "to_target", fixed_target_uid: "",
      trigger_manual: true, trigger_relay: false, conflict_policy: "pause", cloud_policy: "skip",
      extras: defaultGroupExtras(), enabled: true, member_sids: [], excluded_sids: [], filter: { space: "", keyword: "" },
      resolved_members: []
    };
    MG.gSelectedId = "__new__";
    MG.gDraft = g;
    MG.gDirty = true;
    MG.gPreview = null;
    MG.gOverrides = {};
    renderGroupList();
    renderGroupEditor();
    renderGroupPreviewPlaceholder();
  }

  function renderGroupEditor() {
    var box = $("#grpEditor");
    if (!box) return;
    var g = MG.gDraft;
    if (!g) {
      box.innerHTML = '<div class="empty">在左侧选择一个分组进行编辑，或点击「新建分组」。</div>';
      pruneDetachedCsel();
      return;
    }
    g.extras = defaultGroupExtras(g.extras);
    g.filter = Object.assign({ space: "", keyword: "" }, g.filter || {});
    var bound = allBoundAccounts();
    var fixedOpts = bound.map(function (a) {
      return '<option value="' + esc(a.uid) + '"' + (String(a.uid) === String(g.fixed_target_uid || "") ? " selected" : "") + ">" + esc(a.name + (a.nickname ? "（" + a.nickname + "）" : "")) + "</option>";
    }).join("");
    var mems = g.resolved_members || [];
    var memHtml = mems.length ? mems.map(function (m) {
      return '<div class="mg-ge-mem"><div class="mg-ge-mem-main"><b>' + esc(m.title || shortId(m.sid)) + '</b><small>' + esc(m.account_label || shortId(m.uid)) + (m.space ? " · " + esc(m.space) : "") + "</small></div>" +
        '<button type="button" class="btn small ghost" data-act="mg_passport" data-key="' + esc(m.sid) + '">详情</button>' +
        '<button type="button" class="btn small danger-ghost" data-act="mg_grp_remove_member" data-sid="' + esc(m.sid) + '">移出</button></div>';
    }).join("") : '<div class="mg-mini-empty">还没有手动指定的成员。可点「添加对话到组」，或填写下方筛选条件自动匹配。</div>';

    box.innerHTML =
      '<div class="mg-ge-head"><div style="flex:1;min-width:180px"><label class="mini-field"><span>分组名称（1–40 字）</span><input class="input" id="geName" data-ge-name="1" value="' + esc(g.name) + '" maxlength="40"></label></div>' +
      '<div style="display:flex;flex-direction:column;align-items:flex-end;gap:6px"><span class="mg-dirty-pill' + (MG.gDirty ? " is-dirty" : "") + '" id="geDirtyHint">' + (MG.gDirty ? "有未保存修改" : "已保存") + '</span>' +
      '<label class="switch" title="启用此分组"><input type="checkbox" data-ge="enabled"' + (g.enabled !== false ? " checked" : "") + '><span></span></label></div></div>' +
      '<div class="mg-ge-row2 mg-mb10">' +
        '<label class="mini-field"><span>跟随方式</span><select class="select" data-ge="mode"><option value="copy"' + (g.mode !== "move" ? " selected" : "") + '>复制副本（原账号保留）</option><option value="move"' + (g.mode === "move" ? " selected" : "") + '>移动过去（原账号不再显示）</option></select></label>' +
        '<label class="mini-field"><span>跟到哪个账号</span><select class="select" data-ge="target_policy"><option value="to_target"' + (g.target_policy !== "fixed" && g.target_policy !== "next_pool" ? " selected" : "") + '>跟随本次切号目标</option><option value="fixed"' + (g.target_policy === "fixed" ? " selected" : "") + '>固定绑定账号</option><option value="next_pool"' + (g.target_policy === "next_pool" ? " selected" : "") + '>跟随积分池下一站</option></select></label>' +
      "</div>" +
      '<div class="mg-mb10" id="geFixedWrap"' + (g.target_policy === "fixed" ? "" : " hidden") + '><label class="mini-field"><span>固定目标账号（已绑定）</span><select class="select" data-ge="fixed_target_uid">' + (fixedOpts || '<option value="">无可用绑定账号</option>') + "</select></label></div>" +
      '<div class="mg-sec-title">组里包含哪些对话（手动排除优先）</div>' +
      '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:7px;flex-wrap:wrap"><span class="mg-card-sub">已选 ' + (g.member_sids || []).length + " 个 · 手动排除 " + (g.excluded_sids || []).length + " 个（按条件共匹配 " + (g.local_resolved_count != null ? g.local_resolved_count : mems.length) + ' 个）</span><button type="button" class="btn small" data-act="mg_grp_add_member">添加对话到组</button></div>' +
      '<div class="mg-ge-mem-list" id="geMembers">' + memHtml + "</div>" +
      '<div class="mg-ge-row2 mg-mt10">' +
        '<label class="mini-field"><span>空间名称包含</span><input class="input" data-ge-filter="space" value="' + esc(g.filter.space) + '" placeholder="如：工作空间（可留空）"></label>' +
        '<label class="mini-field"><span>标题 / 关键词包含</span><input class="input" data-ge-filter="keyword" value="' + esc(g.filter.keyword) + '" placeholder="如：周报（可留空）"></label>' +
      "</div>" +
      '<div class="mg-sec-title">什么时候跟随、不一样时怎么办</div>' +
      '<div class="mg-ge-switches">' +
        '<div class="mg-ge-sw-item"><div>手动切号时带上<small>切换账号前会先给你看会带哪些</small></div><label class="switch"><input type="checkbox" data-ge="trigger_manual"' + (g.trigger_manual ? " checked" : "") + '><span></span></label></div>' +
        '<div class="mg-ge-sw-item"><div>积分接力时带上<small>积分接力交接时自动一起带过去</small></div><label class="switch"><input type="checkbox" data-ge="trigger_relay"' + (g.trigger_relay ? " checked" : "") + '><span></span></label></div>' +
      "</div>" +
      '<label class="mini-field mg-mt10"><span>两边内容不一样时默认怎么处理</span><select class="select" data-ge="conflict_policy">' +
        '<option value="pause"' + (g.conflict_policy === "pause" ? " selected" : "") + ">先暂停问我（推荐，切号前提示）</option>" +
        '<option value="skip_identical"' + (g.conflict_policy === "skip_identical" ? " selected" : "") + ">内容一样就跳过，不一样再问</option>" +
        '<option value="keep_both"' + (g.conflict_policy === "keep_both" ? " selected" : "") + ">两边都保留</option>" +
        '<option value="overwrite_clone"' + (g.conflict_policy === "overwrite_clone" ? " selected" : "") + ">只覆盖本工具复制的副本</option></select></label>" +
      (g.allowed_target_uids && g.allowed_target_uids.length
        ? '<div class="mg-card-sub mg-mt10" style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap"><span>圈内隔离：只允许跟随到指定 ' + g.allowed_target_uids.length + ' 个账号，切到圈外账号不会带这组对话</span><button type="button" class="link-btn" data-act="mg_grp_clear_at">解除圈内限制</button></div>'
        : "") +
      '<div class="mg-sec-title">一起带过去的其他数据</div>' +
      '<div class="mg-ge-switches">' +
        geExtraSw("spaces", "所在空间", "目标没有同名空间时自动新建", g.extras.spaces) +
        geExtraSw("connectors", "连接器配置", "合并目标已有的连接器", g.extras.connectors) +
        geExtraSw("memory", "长期记忆", "合并长期记忆文件", g.extras.memory) +
        geExtraSw("automations", "定时自动化任务", "默认关闭，谨慎开启", g.extras.automations) +
      "</div>" +
      '<div class="mg-ge-actions">' + (g.group_id ? '<button type="button" class="btn danger-ghost small" data-act="mg_grp_del" data-gid="' + esc(g.group_id) + '">删除分组</button>' : "<span></span>") +
      '<div class="mg-ge-actions-r"><button type="button" class="btn small ghost" data-act="mg_grp_reload">放弃未保存修改</button>' +
      '<button type="button" class="' + (MG.gDirty ? "btn small primary" : "btn small") + '" id="geSaveBtn" data-act="mg_grp_save">保存分组</button></div></div>';
    enhanceSelectsIn(box);
  }

  function geExtraSw(key, label, sub, on) {
    return '<div class="mg-ge-sw-item"><div>' + label + "<small>" + sub + '</small></div><label class="switch"><input type="checkbox" data-ge-extra="' + key + '"' + (on ? " checked" : "") + "><span></span></label></div>";
  }

  function renderGroupMemberList() {
    var g = MG.gDraft, el = $("#geMembers");
    if (!g || !el) return;
    var mems = g.resolved_members || [];
    el.innerHTML = mems.length ? mems.map(function (m) {
      return '<div class="mg-ge-mem"><div class="mg-ge-mem-main"><b>' + esc(m.title || shortId(m.sid)) + '</b><small>' + esc(m.account_label || shortId(m.uid)) + "</small></div>" +
        '<button type="button" class="btn small ghost" data-act="mg_passport" data-key="' + esc(m.sid) + '">详情</button>' +
        '<button type="button" class="btn small danger-ghost" data-act="mg_grp_remove_member" data-sid="' + esc(m.sid) + '">移出</button></div>';
    }).join("") : '<div class="mg-mini-empty">暂无成员，点击「添加对话到组」选择对话。</div>';
  }

  function invalidateGroupPreview() {
    MG.gPreviewStale = true;
    var rb = $("#grpRunBtn");
    if (rb) rb.disabled = true;
  }

  function markGroupDirty() {
    MG.gDirty = true;
    invalidateGroupPreview();
    var el = $("#geDirtyHint");
    if (el) { el.className = "mg-dirty-pill is-dirty"; el.textContent = "有未保存修改"; }
    var btn = $("#geSaveBtn");
    if (btn) btn.className = "btn small primary";
  }

  function collectGroupDraft() {
    var g = deepCopy(MG.gDraft || {});
    var nm = $("#geName");
    if (nm) g.name = nm.value.trim();
    $$("[data-ge]", $("#grpEditor")).forEach(function (el) {
      var k = el.getAttribute("data-ge");
      g[k] = el.type === "checkbox" ? el.checked : el.value;
    });
    $$("[data-ge-filter]", $("#grpEditor")).forEach(function (el) {
      g.filter = g.filter || {};
      g.filter[el.getAttribute("data-ge-filter")] = el.value.trim();
    });
    $$("[data-ge-extra]", $("#grpEditor")).forEach(function (el) {
      g.extras = g.extras || {};
      g.extras[el.getAttribute("data-ge-extra")] = el.checked;
    });
    g.extras = defaultGroupExtras(g.extras);
    g.member_sids = (g.member_sids || []).slice();
    g.excluded_sids = (g.excluded_sids || []).slice();
    g.allowed_target_uids = Array.isArray(g.allowed_target_uids) ? g.allowed_target_uids.slice() : [];
    return g;
  }

  function saveGroupDraft(fromPreview) {
    var g = collectGroupDraft();
    if (!g.name || g.name.length < 1 || g.name.length > 40) { showToast("分组名称需为 1–40 个字符。", "err"); return Promise.resolve(false); }
    if (g.target_policy === "fixed" && !g.fixed_target_uid) { showToast("选择「固定绑定账号」策略时需指定固定目标账号。", "err"); return Promise.resolve(false); }
    MG.gDraft = g;
    if (fromPreview) var t = showToast("检测到未保存的分组修改，正在先保存…", "info", true);
    return postAction({ action: "groups_save", group: g }).then(function (d) {
      if (t) removeToast(t);
      if (!d || !d.ok || !d.group) {
        showToast("保存分组失败：" + msgOf(d), "err");
        return false;
      }
      var saved = d.group;
      MG.gSelectedId = saved.group_id;
      MG.gDraft = deepCopy(saved);
      MG.gDirty = false;
      var idx = -1;
      MG.groups.forEach(function (x, i) { if (x.group_id === saved.group_id) idx = i; });
      if (idx >= 0) MG.groups[idx] = saved; else MG.groups.unshift(saved);
      renderGroupList();
      renderGroupEditor();
      if (!fromPreview) showToast("分组「" + saved.name + "」已保存。", "ok");
      return true;
    }).catch(function (e) {
      if (t) removeToast(t);
      showToast("保存分组请求失败：" + e, "err");
      return false;
    });
  }

  function removeGroupMember(sid) {
    var g = MG.gDraft;
    if (!g) return;
    var mem = (g.resolved_members || []).filter(function (m) { return m.sid === sid; })[0] || {};
    // 同族成员一并从钉选移除并加入排除，保证手动排除优先语义稳定
    var lids = {};
    if (mem.logical_id) lids[mem.logical_id] = true;
    (g.resolved_members || []).forEach(function (m) { if (m.sid === sid && m.logical_id) lids[m.logical_id] = true; });
    var rem = [];
    (g.member_sids || []).forEach(function (id) {
      var mm = (g.resolved_members || []).filter(function (m) { return m.sid === id; })[0];
      if (id === sid || (mm && mm.logical_id && lids[mm.logical_id])) {
        if (g.excluded_sids.indexOf(id) < 0) g.excluded_sids.push(id);
      } else rem.push(id);
    });
    if (rem.indexOf(sid) >= 0) rem = rem.filter(function (x) { return x !== sid; });
    if (g.excluded_sids.indexOf(sid) < 0) g.excluded_sids.push(sid);
    g.member_sids = rem;
    g.resolved_members = (g.resolved_members || []).filter(function (m) { return m.sid !== sid && !(m.logical_id && lids[m.logical_id]); });
    markGroupDirty();
    renderGroupMemberList();
  }

  function openAddMemberModal() {
    if (!MG.gDraft) { showToast("请先选择或新建一个分组。", "info"); return; }
    MG.addPick = new Set(MG.gDraft.member_sids || []);
    (MG.gDraft.resolved_members || []).forEach(function (m) { MG.addPick.add(m.sid); });
    MG.addQuery = "";
    MG.addUid = state.fromUid || activeLocalUid();
    openMgModal({
      title: "添加会话到分组", wide: true,
      html: '<div class="mg-cand-toolbar mg-mb10"><label class="mini-field" style="flex:1"><span>来源账号</span><select id="gaUid" class="select">' +
        localAccounts().map(function (a) { return '<option value="' + esc(a.uid) + '"' + (String(a.uid) === String(MG.addUid) ? " selected" : "") + ">" + esc(a.label || a.name) + "</option>"; }).join("") +
        '</select></label><label class="mini-field" style="flex:1"><span>筛选</span><input class="input" id="gaSearch" placeholder="搜索标题或空间" value=""></label></div>' +
        '<div class="mg-card-sub" id="gaCount">正在读取会话…</div><div class="mg-ge-mem-list" id="gaList" style="max-height:380px;margin-top:8px"><div class="sess-loading">正在加载…</div></div>',
      buttons: [
        { label: "取消", cls: "btn ghost" },
        { label: "添加所选到组", cls: "btn primary", onClick: confirmAddMembers }
      ]
    });
    loadAddCandidates(MG.addUid);
  }

  function loadAddCandidates(uid) {
    MG.addCandSeq = (MG.addCandSeq || 0) + 1;
    var seq = MG.addCandSeq;
    MG.addUid = uid || MG.addUid;
    var reqUid = MG.addUid, gen = mgModalGen;
    function stillCurrent() {
      var mm = $("#mgModal");
      return seq === MG.addCandSeq && MG.addUid === reqUid && gen === mgModalGen &&
        !!$("#gaList") && !!(mm && mm.classList.contains("show"));
    }
    req("/api/sessions?uid=" + encodeURIComponent(reqUid) + "&limit=500").then(function (d) {
      if (!stillCurrent()) return;
      if (!d || !d.ok) { $("#gaList").innerHTML = '<div class="empty">' + esc(msgOf(d)) + "</div>"; return; }
      MG.addSessions = (d.sessions || []).map(function (s) { s._uidLabel = acctLabelOfUid(s.uid || reqUid); return s; });
      renderAddMemberList();
    }).catch(function (e) {
      if (!stillCurrent()) return;
      if (e && e.unauthorized) { handleUnauthorized(); return; }
      $("#gaList").innerHTML = '<div class="empty">读取会话失败</div>';
    });
  }

  function acctLabelOfUid(uid) {
    var a = accountByUid(uid);
    return a ? (a.label || a.name) : shortId(uid);
  }

  function renderAddMemberList() {
    var listEl = $("#gaList");
    if (!listEl) return;
    var q = String(MG.addQuery || "").trim().toLowerCase();
    var memSids = new Set(((MG.gDraft || {}).member_sids || []));
    var rows = MG.addSessions.filter(function (s) {
      if (!q) return true;
      return String(s.title || "").toLowerCase().indexOf(q) >= 0 || String(s.space || "").toLowerCase().indexOf(q) >= 0;
    });
    listEl.innerHTML = rows.length ? rows.map(function (s) {
      var inGrp = memSids.has(s.id);
      var ck = MG.addPick.has(s.id) || inGrp;
      return '<label class="mg-relay-item" style="padding:8px 0"><input type="checkbox" class="chk" data-ga-sid="' + esc(s.id) + '"' + (ck ? " checked" : "") + (inGrp ? " disabled" : "") + ">" +
        '<span title="' + esc(s.title) + '">' + esc(s.title || "(无标题)") + (inGrp ? "（已在组里）" : "") + '</span><small>' + esc(s.space || "") + "</small></label>";
    }).join("") : '<div class="empty">没有匹配的本地会话</div>';
    var c = $("#gaCount");
    if (c) c.textContent = "共 " + MG.addSessions.length + " 个本地会话，当前列表 " + rows.length + " 个 · 已选 " + MG.addPick.size + " 个";
  }

  function confirmAddMembers() {
    if (!MG.gDraft) return;
    MG.gDraft = collectGroupDraft();
    MG.gDraft.member_sids = MG.gDraft.member_sids || [];
    MG.gDraft.excluded_sids = MG.gDraft.excluded_sids || [];
    MG.gDraft.resolved_members = MG.gDraft.resolved_members || [];
    var added = 0;
    MG.addPick.forEach(function (sid) {
      if (MG.gDraft.member_sids.indexOf(sid) < 0) { MG.gDraft.member_sids.push(sid); added++; }
      MG.gDraft.excluded_sids = MG.gDraft.excluded_sids.filter(function (x) { return x !== sid; });
      if (!MG.gDraft.resolved_members.some(function (m) { return m.sid === sid; })) {
        var s = MG.addSessions.filter(function (x) { return x.id === sid; })[0];
        if (s) MG.gDraft.resolved_members.push({ sid: s.id, title: s.title || "(无标题)", uid: s.uid || MG.addUid, account_label: s._uidLabel || acctLabelOfUid(s.uid || MG.addUid), space: s.space || "", logical_id: s.logical_id || "" });
      }
    });
    markGroupDirty();
    renderGroupEditor();
    return true;
  }

  function syncGroupPreviewSelects() {
    var f = $("#gpFrom"), t = $("#gpTarget");
    if (!f || !t) return;
    var prevF = f.value, prevT = t.value;
    var locs = localAccounts();
    var fHtml = locs.map(function (a) { return '<option value="' + esc(a.uid) + '">' + esc(a.label || a.name) + "</option>"; }).join("");
    var fChanged = f.innerHTML !== fHtml;
    if (fChanged) f.innerHTML = fHtml;
    // innerHTML 重建 options 后浏览器会自动选中第一项，不能把那个自动值当成用户已选值。
    var curF = MG.gpFrom || (!fChanged ? f.value : "") || activeLocalUid();
    if (locs.some(function (a) { return String(a.uid) === String(curF); })) f.value = curF;
    else if (locs.length) f.value = locs[0].uid;

    var bound = allBoundAccounts();
    var tHtml = bound.map(function (a) { return '<option value="' + esc(a.uid) + '">' + esc(a.name + (a.nickname ? "（" + a.nickname + "）" : "")) + "</option>"; }).join("");
    var tChanged = t.innerHTML !== tHtml;
    if (tChanged) t.innerHTML = tHtml;
    var curT = MG.gpTarget || (!tChanged ? t.value : "") || "";
    if (!curT || !bound.some(function (a) { return String(a.uid) === String(curT); })) {
      var next = (state.data && state.data.pool && state.data.pool.recommended_next) || "";
      var rec = bound.filter(function (a) { return a.name === next; })[0];
      var other = bound.filter(function (a) { return String(a.uid) !== String(f.value); })[0];
      if (rec && String(rec.uid) === String(f.value)) rec = null;
      curT = (rec || other || bound[0] || {}).uid || "";
      if (String(curT) === String(f.value) && other) curT = other.uid;
    }
    if (curT && t.value !== curT) t.value = curT;
    if (f.value !== prevF || t.value !== prevT) invalidateGroupPreview();
  }

  function renderGroupPreviewPlaceholder() {
    var out = $("#grpPreviewOut"), rb = $("#grpRunBtn");
    if (out) out.innerHTML = '<div class="mg-mini-empty">选好条件后点「看看会带哪些」预览结果（不会改动任何数据）</div>';
    if (out) enhanceSelectsIn(out);
    if (rb) rb.disabled = true;
  }

  function groupPreviewSpec() {
    var tUid = ($("#gpTarget") || {}).value || "";
    var tAcc = allBoundAccounts().filter(function (a) { return String(a.uid) === String(tUid); })[0];
    var onlySel = $("#gpOnlySel") && $("#gpOnlySel").checked && MG.gDraft && MG.gDraft.group_id;
    return {
      trigger: ($("#gpTrigger") || {}).value || "manual",
      target_uid: tUid,
      target_name: tAcc ? tAcc.name : "",
      from_uid: ($("#gpFrom") || {}).value || "",
      group_ids: onlySel ? [MG.gDraft.group_id] : [],
      item_overrides: Object.assign({}, MG.gOverrides)
    };
  }

  function runGroupPreview(opts) {
    opts = opts || {};
    var seq = ++MG.gPreviewSeq;
    MG.gPreviewLoading = true;
    MG.gPreviewStale = true;
    var rb = $("#grpRunBtn");
    if (rb) rb.disabled = true;
    var spec = groupPreviewSpec();
    var specJson = JSON.stringify(spec);
    var doReq = function () {
      if (!spec.target_uid && !spec.target_name) {
        if (seq === MG.gPreviewSeq) {
          MG.gPreviewLoading = false;
          MG.gPreviewSpecJson = "";
          MG.gPreviewStale = true;
          if (rb) rb.disabled = true;
          if (!opts.silent) showToast("请先选择预览的目标账号。", "err");
        }
        return Promise.resolve();
      }
      var out0 = $("#grpPreviewOut");
      if (!opts.silent && out0) out0.innerHTML = '<div class="sess-loading"><span class="spin"></span>正在计算会带哪些对话…</div>';
      return postAction(Object.assign({ action: "groups_preview" }, spec)).then(function (d) {
        if (seq !== MG.gPreviewSeq) return;
        MG.gPreviewLoading = false;
        MG.gPreview = (d && d.ok) ? d : { ok: false, summary: {}, items: [], blocked_reason: plainify(msgOf(d)), can_execute: false };
        var unchanged = specJson === JSON.stringify(groupPreviewSpec());
        MG.gPreviewSpecJson = (unchanged && MG.gPreview.ok && MG.gPreview.can_execute) ? specJson : "";
        MG.gPreviewStale = !unchanged || !MG.gPreviewSpecJson;
        renderGroupPreview();
      }).catch(function (e) {
        if (seq !== MG.gPreviewSeq) return;
        MG.gPreviewLoading = false;
        MG.gPreviewSpecJson = "";
        MG.gPreviewStale = true;
        if (rb) rb.disabled = true;
        if (e && e.unauthorized) { handleUnauthorized(); return; }
        MG.gPreview = { ok: false, summary: {}, items: [], blocked_reason: "预览请求失败：" + e, can_execute: false };
        renderGroupPreview();
      });
    };
    if (!opts.skipSave && MG.gDraft && MG.gDirty) {
      return saveGroupDraft(true).then(function (ok) {
        if (ok) return doReq();
        if (seq === MG.gPreviewSeq) {
          MG.gPreviewLoading = false;
          MG.gPreviewSpecJson = "";
          MG.gPreviewStale = true;
          if (rb) rb.disabled = true;
        }
      });
    }
    return doReq();
  }

  function renderGroupPreview() {
    var out = $("#grpPreviewOut"), rb = $("#grpRunBtn"), p = MG.gPreview;
    if (!out) return;
    if (!p) { renderGroupPreviewPlaceholder(); return; }
    var s = p.summary || {};
    var matched = (p.matched_groups || []).map(function (g) {
      return '<span class="chip ok">' + esc(g.name) + "（" + (g.mode === "move" ? "移动" : "复制") + "）</span>";
    }).join("");
    var other = (p.other_target_groups || []).map(function (g) {
      return '<div class="mg-gp-item-meta">固定目标组「' + esc(g.name) + "」目标为 " + esc(g.fixed_target_label || shortId(g.fixed_target_uid)) + "，本次不混入执行计划</div>";
    }).join("");
    var rows = (p.items || []).map(function (it) {
      var stCls = it.planned_action === "blocked" ? "bad" : (it.planned_action === "skip" ? "plain" : "ok");
      var stMap = {
        "冲突待确认（暂停）": "请选择处理方式",
        "目标有同族不同版本副本": "两边版本不同",
        "并存复制（已确认）": "并存复制（已选好）",
        "并存移动（已确认）": "并存移动（已选好）",
        "覆盖克隆副本（已确认）": "覆盖副本（已选好）",
        "干净落地": "可以直接处理"
      };
      var rawSt = it.status_label || "";
      var stTxt = stMap[rawSt] || plainify(rawSt || (it.planned_action === "skip" ? "跳过" : (it.item_mode === "move" ? "移动" : "复制")));
      var ctrl = "";
      var showOvSel = (it.status === "conflict" || it.decision === "ask" || MG.gOverrides[it.src_sid] != null) && it.status !== "skip_identical";
      if (showOvSel) {
        var cur = MG.gOverrides[it.src_sid] != null ? MG.gOverrides[it.src_sid] : (it.decision || "");
        ctrl = '<select class="select slim" data-gov-sid="' + esc(it.src_sid) + '">' +
          '<option value=""' + (cur === "" ? " selected" : "") + '>请选择处理方式</option>' +
          '<option value="keep_both"' + (cur === "keep_both" ? " selected" : "") + '>两边都保留</option>' +
          '<option value="skip"' + (cur === "skip" ? " selected" : "") + '>本次跳过</option>' +
          (cur === "overwrite_clone" ? '<option value="overwrite_clone" selected>覆盖工具副本</option>' : "") + "</select>";
      }
      return '<div class="mg-gp-item"><div class="mg-gp-item-top"><span class="chip ' + stCls + '">' + esc(stTxt) + '</span><span class="chip ' + (it.item_mode === "move" ? "warm" : "plain") + '">' + (it.item_mode === "move" ? "移动" : "复制") + "</span>" +
        (it.group_names || []).map(function (n) { return '<span class="chip plain">' + esc(n) + "</span>"; }).join("") + "</div>" +
        '<div class="mg-gp-item-t">' + esc(it.title || shortId(it.src_sid)) + "</div>" +
        '<div class="mg-gp-item-meta">' + esc(it.actual_from_label || it.from_label || shortId(it.actual_from_uid || it.from_uid)) + " → " + esc(it.to_label || "") + "</div>" +
        (it.reason ? '<div class="mg-gp-item-reason">' + esc(plainify(it.reason)) + "</div>" : "") + ctrl + "</div>";
    }).join("");

    var blockedNote = "";
    if ((s.pause_blocked || 0) > 0 || p.ok === false) {
      blockedNote = '<div class="mg-banner warn mg-mt10">' + esc(plainify(p.blocked_reason || ("有 " + (s.pause_blocked || 0) + " 项还没选处理方式"))) +
        ((s.pause_blocked || 0) > 0 ? '<br><b>正式切号会在开始前先提示你，不会直接关掉客户端。</b>' : "") + "</div>";
    } else if (p.blocked_reason) {
      blockedNote = '<div class="mg-banner info mg-mt10">' + esc(plainify(p.blocked_reason)) + "</div>";
    }
    out.innerHTML =
      '<div class="mg-sec-title" style="margin-top:4px">会跟随的分组（' + (s.groups_matched != null ? s.groups_matched : (p.matched_groups || []).length) + '）</div>' +
      '<div class="mg-chips">' + (matched || '<span class="mg-mini-empty">当前场景下没有会跟随的分组</span>') + "</div>" + other +
      '<div class="mg-gp-sum">' +
        '<div class="c"><b>' + (s.candidate_families != null ? s.candidate_families : (p.items || []).length) + '</b><span>候选对话</span></div>' +
        '<div class="c"><b>' + (s.copy || 0) + '</b><span>复制</span></div>' +
        '<div class="c"><b>' + (s.move || 0) + '</b><span>移动</span></div>' +
        '<div class="c"><b>' + (s.skip != null ? s.skip : (s.skip_identical || 0)) + '</b><span>跳过</span></div>' +
        '<div class="c"><b>' + (s.pause_blocked || 0) + '</b><span>待你选择</span></div>' +
        '<div class="c"><b>' + (s.cloud_skipped || 0) + '</b><span>云端跳过</span></div>' +
      "</div>" + blockedNote +
      '<div class="mg-gp-items">' + (rows || '<div class="mg-mini-empty">暂无可列出的对话明细</div>') + "</div>";
    enhanceSelectsIn(out);
    if (rb) rb.disabled = !(p.ok && p.can_execute && !MG.gPreviewLoading && !MG.gPreviewStale && MG.gPreviewSpecJson && MG.gPreviewSpecJson === JSON.stringify(groupPreviewSpec()));
  }

  function runGroupPlan() {
    var spec = groupPreviewSpec();
    var p = MG.gPreview;
    if (!p || !p.can_execute || MG.gPreviewLoading || MG.gPreviewStale || MG.gPreviewSpecJson !== JSON.stringify(spec)) {
      showToast("分组参数已修改，正在重新生成预览，请确认最新预览后再执行", "warn");
      runGroupPreview({ skipSave: true });
      return;
    }
    var s = p.summary || {};
    var pairs = {};
    (p.items || []).forEach(function (it) {
      if (it.planned_action === "skip" || it.planned_action === "blocked") return;
      var k = (it.actual_from_label || shortId(it.actual_from_uid)) + " → " + (it.to_label || spec.target_name);
      pairs[k] = (pairs[k] || 0) + 1;
    });
    var pairList = Object.keys(pairs).map(function (k) { return "<li>" + esc(k) + "：" + pairs[k] + " 项</li>"; }).join("");
    var html = '<div class="mg-banner info"><b>同步过去到目标（不切账号）</b>：本次只写入对话与归属数据，<b>不切换登录账号、不重启 WorkBuddy 客户端</b>。</div>' +
      '<p>什么情况下跟随：' + (spec.trigger === "relay" ? "积分接力时" : "手动切号时") + '　目标：' + esc(p.target_label || p.target_name || spec.target_name) + "</p>" +
      '<div class="mg-kpi4 mg-mb10"><div class="c"><b>' + (s.copy || 0) + '</b><span>复制</span></div><div class="c"><b>' + (s.move || 0) + '</b><span>移动</span></div><div class="c"><b>' + (s.skip || s.skip_identical || 0) + '</b><span>跳过</span></div><div class="c"><b>' + (p.items || []).length + '</b><span>明细总数</span></div></div>' +
      (pairList ? "<p>各来源方向：</p><ul>" + pairList + "</ul>" : "");
    mgRichConfirm({
      title: "确认把分组对话同步到目标", wide: true, html: html, okText: "同步过去（不切账号）",
      onOk: function () {
        var t = showToast("正在执行分组同步…", "info", true);
        return postAction(Object.assign({ action: "groups_run", idempotency_key: newIdemKey() }, spec)).then(function (d) {
          if (d && d.ok) {
            updateToast(t, msgOf(d), (d.warnings || []).length ? "warn" : "ok");
            if (d.warnings && d.warnings.length) showToast(d.warnings.slice(0, 2).join("；"), "warn");
            MG.gOverrides = {};
            MG.batches = null;
            MG.overview = null;
            MG.groupsLoaded = false;
            loadGroups(true).then(function () { return runGroupPreview({ skipSave: true, silent: true }); });
            return true;
          }
          updateToast(t, msgOf(d), "err");
          return false;
        }).catch(function (e) {
          updateToast(t, "分组同步失败：" + e, "err");
          return false;
        });
      }
    });
  }

  /* ---------- 任务与回滚 ---------- */
  function loadBatches(force) {
    if (MG.batchesLoading) return MG.batchesLoading;
    if (MG.batches && !force) { renderHistory(); return Promise.resolve(); }
    MG.batchesLoading = req("/api/batches").then(function (d) {
      MG.batchesLoading = null;
      if (d && d.ok) {
        MG.batches = d.batches || [];
        MG.batchSummary = d.summary || {};
        renderHistory();
      } else {
        showToast(msgOf(d), "err");
      }
    }).catch(function (e) {
      MG.batchesLoading = null;
      if (!(e && e.unauthorized)) showToast("读取批次失败：" + e, "err");
    });
    return MG.batchesLoading;
  }

  function renderHistory() {
    var s = MG.batchSummary || {}, kpis = $("#histKpis");
    if (kpis) {
      kpis.innerHTML = [
        ["总批次", s.total != null ? s.total : (MG.batches || []).length],
        ["可撤销", s.rollbackable || 0],
        ["切号没完成", s.partial_switch || 0],
        ["已撤销", s.rolled_back || 0]
      ].map(function (c) { return '<div class="mg-kpi-cell"><span>' + c[0] + "</span><b>" + c[1] + "</b></div>"; }).join("");
    }
    $$("#histFilterChips [data-mghfilter]").forEach(function (b) {
      b.classList.toggle("active", b.getAttribute("data-mghfilter") === MG.histFilter);
    });
    renderHistoryList();
  }

  function renderHistoryList() {
    var box = $("#histList");
    if (!box) return;
    var list = (MG.batches || []).filter(function (b) {
      if (MG.histFilter === "rollbackable" && !b.can_rollback) return false;
      if (MG.histFilter === "switch_pending" && !(b.switch_status === "failed" || b.switch_status === "pending" || b.migration_status === "partial")) return false;
      if (MG.histFilter === "rolled_back" && !(b.status === "rolled_back" || b.rolled_back_at)) return false;
      var q = String(MG.histQuery || "").trim().toLowerCase();
      if (!q) return true;
      var txt = [b.op_id, b.from_label, b.to_label, b.to_name, b.kind, b.status_label, (b.items || []).map(function (it) { return it.title; }).join(" ")].join(" ").toLowerCase();
      return txt.indexOf(q) >= 0;
    });
    if (!MG.batches) { box.innerHTML = '<div class="sess-loading"><span class="spin"></span>正在读取批次…</div>'; return; }
    if (!list.length) { box.innerHTML = '<div class="empty">没有符合筛选条件的批次记录。</div>'; return; }
    box.innerHTML = '<div class="mg-batch-list">' + list.map(function (b) {
      var rb = !!b.can_rollback && b.status !== "rolled_back";
      var modeChip = b.mode === "copy" || b.kind === "fast_forward" ? '<span class="chip mg-tag-copy">复制</span>' : '<span class="chip plain">移动</span>';
      var stCls = b.status === "rolled_back" || b.rolled_back_at ? "plain" : (b.status === "committed" || b.status === "ok" ? "ok" : "warm");
      var migTxt = b.migration_status === "done" ? "已完成" : (b.migration_status === "partial" ? "部分完成" : (b.migration_status === "unknown" ? "未追踪" : "已记录"));
      var swLine = b.switch_status && b.switch_status !== "not_requested"
        ? '<div class="mg-bs-line"><span>账号切换</span><b style="color:' + (b.switch_status === "failed" ? "var(--danger)" : (b.switch_status === "done" ? "var(--brand-ink)" : "var(--warm)")) + '">' +
          esc(b.switch_status === "done" ? "已完成" : (b.switch_status === "failed" ? "切换失败" : (b.switch_status === "pending" ? "进行中" : "未知"))) + "</b></div>"
        : "";
      var warns = (b.warnings || []).length ? '<details class="mg-warn-fold"><summary>' + b.warnings.length + ' 条提醒</summary><ul style="margin:4px 0 0;padding-left:18px">' + b.warnings.slice(0, 5).map(function (w) { return "<li>" + esc(plainify(w)) + "</li>"; }).join("") + "</ul></details>" : "";
      var retryBtn = (b.switch_status === "failed" || b.kind === "RELAY_PARTIAL" || b.status === "RELAY_PARTIAL" || b.status_label === "RELAY_PARTIAL" || (b.migration_status === "partial" && b.switch_status !== "done"))
        ? '<button type="button" class="btn small danger-ghost" data-act="mg_batch_retry_switch" data-opid="' + esc(b.op_id || "") + '">仅重试切换</button>' : "";
      var ident = b.op_id || b.manifest_path || "";
      var stLabelTxt = plainify(b.status_label || b.status || "");
      return '<article class="mg-batch-card' + (MG.highlightOp && MG.highlightOp === ident ? " mg-hl" : "") + '" data-op-card="' + esc(ident) + '">' +
        '<div class="mg-batch-top"><div><div class="mg-batch-route">' + modeChip + '<span class="chip plain">' + esc(kindLabel(b.kind)) + '</span><span>' + esc(b.from_label || shortId(b.from_uid)) + " → " + esc(b.to_label || b.to_name || shortId(b.to_uid)) + '</span><span class="chip ' + stCls + '">' + esc(stLabelTxt) + "</span></div>" +
        '<div class="mg-batch-meta"><span class="mg-mono" title="' + esc(ident) + '">批次 ' + esc(shortId(ident)) + "</span><span>" + esc(fmtWhen(b.created_at) || b.created_at || "") + "</span><span>共 " + (b.count || (b.items || []).length) + " 条（处理 " + (b.executed != null ? b.executed : "—") + " · 跳过 " + (b.skipped || 0) + "）</span>" + (b.kind === "legacy_manifest" || b.real_sample ? '<span class="chip plain">历史清单</span>' : "") + "</div></div>" +
        '<div class="mg-batch-acts"><button type="button" class="btn small ghost" data-act="mg_batch_manifest" data-opid="' + esc(ident) + '">查看清单</button>' +
        '<button type="button" class="btn small" data-act="mg_batch_rollback" data-opid="' + esc(b.op_id || "") + '" data-manifest="' + esc(b.manifest_path || "") + '" data-legacy="' + (b.kind === "legacy_manifest" ? "1" : "0") + '"' + (rb ? "" : " disabled") + '>' + (b.status === "rolled_back" || b.rolled_back_at ? "已撤销" : "撤销此批") + "</button>" +
        retryBtn + "</div></div>" +
        '<div class="mg-batch-status"><div class="mg-bs-line"><span>数据处理</span><b>' + esc(migTxt) + "</b></div>" + (swLine || '<div class="mg-bs-line"><span>账号切换</span><b>本批不涉及切号</b></div>') + "</div>" + warns + "</article>";
    }).join("") + "</div>";
    if (MG.highlightOp) {
      var hl = document.querySelector('.mg-batch-card[data-op-card="' + cssEsc(MG.highlightOp) + '"]');
      if (hl) { hl.scrollIntoView({ block: "center" }); setTimeout(function () { MG.highlightOp = ""; }, 4000); }
    }
  }

  function findBatch(id) {
    return (MG.batches || []).filter(function (b) { return (b.op_id || b.manifest_path) === id || b.op_id === id; })[0] || null;
  }

  function openBatchManifest(id) {
    var b = findBatch(id);
    if (!b) { showToast("未找到该批次，请刷新列表。", "err"); return; }
    var rows = (b.items || []).map(function (it) {
      return '<tr><td class="mg-mono">' + esc(shortId(it.src_sid)) + "</td><td class=\"mg-mono\">" + esc(it.dst_sid ? shortId(it.dst_sid) : "—") + "</td><td>" + esc(plainify(it.action || "")) + '</td><td><span class="chip plain">' + esc(plainify(it.status || "")) + '</span><span class="sub">' + esc(it.title || "") + "</span></td></tr>";
    }).join("");
    var html = '<p>批次 <span class="mg-mono">' + esc(b.op_id || "历史清单") + "</span> · " + esc(plainify(b.status_label || "")) + "</p>" +
      '<div class="mg-table-wrap"><table class="mg-table"><thead><tr><th>来源编号</th><th>目标编号</th><th>动作</th><th>状态 / 标题</th></tr></thead><tbody>' + (rows || '<tr><td colspan="4">无逐条记录</td></tr>') + "</tbody></table></div>";
    if (b.manifest_path) html += '<div class="mg-sec-title">记录清单文件</div><div class="mg-path-row"><code>' + esc(b.manifest_path) + '</code><button type="button" class="btn small ghost" data-act="mg_copy_path" data-path="' + esc(b.manifest_path) + '">复制路径</button></div>';
    if (b.db_backup) html += '<div class="mg-sec-title">数据库备份</div><div class="mg-path-row"><code>' + esc(b.db_backup) + '</code><button type="button" class="btn small ghost" data-act="mg_copy_path" data-path="' + esc(b.db_backup) + '">复制路径</button></div>';
    openMgModal({ title: "批次清单与备份路径", wide: true, html: html, buttons: [{ label: "关闭", cls: "btn ghost" }] });
  }

  function copyTextToClipboard(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { showToast("已复制路径到剪贴板", "ok"); }).catch(function () { fallbackCopy(text); });
    } else fallbackCopy(text);
  }
  function fallbackCopy(text) {
    var ta = document.createElement("textarea");
    ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
    document.body.appendChild(ta); ta.select();
    try { document.execCommand("copy"); showToast("已复制路径", "ok"); } catch (e) { showToast("复制失败，请手动选中复制", "err"); }
    document.body.removeChild(ta);
  }

  function startBatchRollback(opId, manifestPath, isLegacy) {
    var ref = isLegacy || (!opId && manifestPath) ? { manifest: manifestPath } : { op_id: opId };
    if (isLegacy && manifestPath) ref.manifest = manifestPath;
    MG.rollbackRef = ref;
    var t = showToast("正在计算撤销计划（只读预览，不改数据）…", "info", true);
    postAction(Object.assign({ action: "batch_rollback", dry_run: true }, ref)).then(function (d) {
      removeToast(t);
      if (!d || !d.ok) { showToast(plainify(msgOf(d)), "err"); return; }
      var rows = (d.items || []).map(function (it) {
        return '<tr><td><b>' + esc(plainify(it.item_action_label || it.item_action || "")) + '</b></td><td>' + esc(it.title || shortId(it.dst_sid || it.sid)) + '<span class="sub mg-mono">' + esc(shortId(it.dst_sid || it.sid)) + '</span></td><td>' + esc(plainify(it.reason || "")) + "</td></tr>";
      }).join("");
      var warns = (d.warnings || []).length ? '<div class="mg-banner warn">' + d.warnings.slice(0, 4).map(function (w) { return "<div>" + esc(plainify(w)) + "</div>"; }).join("") + "</div>" : "";
      var html = '<div class="mg-banner warn"><b>撤销原则：只撤回还能安全撤回的项，绝不覆盖目标账号之后的新对话。</b><br>复制项移到回收文件夹（可找回，不直接删除）；移动后又有新对话的副本保留不动或另存恢复副本。</div>' +
        '<div class="mg-kpi4 mg-mb10"><div class="c"><b>' + (d.reverted || 0) + '</b><span>撤回归属</span></div><div class="c"><b>' + (d.recycled || 0) + '</b><span>移到回收文件夹</span></div><div class="c"><b>' + (d.conflict_copied || 0) + '</b><span>另存恢复副本</span></div><div class="c"><b>' + (d.skipped || 0) + '</b><span>跳过</span></div></div>' +
        (d.kept_changed ? '<p class="mg-card-sub">另有 ' + d.kept_changed + " 项复制后已继续对话，将保留不动。</p>" : "") +
        '<div class="mg-table-wrap"><table class="mg-table"><thead><tr><th>撤销动作</th><th>对话</th><th>原因</th></tr></thead><tbody>' + (rows || '<tr><td colspan="3">没有可撤销的写入项</td></tr>') + "</tbody></table></div>" + warns;
      mgRichConfirm({
        title: "确认撤销这次处理？", wide: true, html: html, okText: "确认撤销",
        onOk: function () { return confirmBatchRollback(ref); }
      });
    }).catch(function (e) {
      removeToast(t);
      showToast("撤销预览失败：" + e, "err");
    });
  }

  function confirmBatchRollback(ref) {
    var t = showToast("正在撤销…", "info", true);
    return postAction(Object.assign({ action: "batch_rollback", dry_run: false }, ref)).then(function (d) {
      if (d && d.ok) {
        updateToast(t, plainify(d.report || msgOf(d)), "ok", true);
        if (d.warnings && d.warnings.length) showToast(plainify(d.warnings.slice(0, 2).join("；")), "warn", true);
        MG.overview = null;
        loadBatches(true);
        return true;
      }
      updateToast(t, plainify(msgOf(d)), "err", true);
      return false;
    }).catch(function (e) {
      updateToast(t, "撤销失败：" + e, "err", true);
      return false;
    });
  }

  function retryBatchSwitch(opId, name) {
    uiConfirm("不会重复迁移对话，只重新验证目标登录态并切换重启 WorkBuddy？\n\n确认后会先在线校验目标账号令牌，通过后重新执行账号切换流程。", "重试切换账号", { danger: true }).then(function (ok) {
      if (!ok) return;
      doAction({ action: "batch_retry_switch", op_id: opId }, "正在在线验证目标登录态…", function (d) {
        var acc = (d && d.account) || {};
        watchSwitch(acc.name || name || "目标账号", acc.uid || "", (d && d.op_id) || opId);
        MG.batches = null;
        loadBatches(true);
      });
    });
  }

  /* ---------- 账号页「立即接力」独立选择器 ---------- */
  function loadRelayData(force) {
    var uid = activeLocalUid();
    if (!uid) return;
    if (!force && state.relayUid === uid && state.relaySessions.length) { renderRelayBox(); }
    else {
      state.relayUid = uid;
      req("/api/sessions?uid=" + encodeURIComponent(uid) + "&limit=100").then(function (d) {
        if (!d || !d.ok) return;
        if (state.relayUid !== uid) return;
        state.relaySessions = d.sessions || [];
        var ids = new Set(state.relaySessions.map(function (s) { return s.id; }));
        state.relayChecked.forEach(function (id) { if (!ids.has(id)) state.relayChecked.delete(id); });
        renderRelayBox();
      }).catch(function () {});
    }
    if (force || !MG.relayGroups || Date.now() - (MG.relayGroupsAt || 0) > 20000) {
      req("/api/groups").then(function (d) {
        if (d && d.ok) { MG.relayGroups = d.groups || []; MG.relayGroupsAt = Date.now(); renderRelayBox(); }
      }).catch(function () {});
    } else {
      renderRelayBox();
    }
  }

  function relayFollowCount() {
    if (!MG.relayGroups) return null;
    return MG.relayGroups.filter(function (g) { return g.enabled !== false && g.trigger_relay; }).length;
  }

  function renderRelayBox() {
    var listEl = $("#relayPickList");
    if (!listEl) return;
    var sig = (state.relaySessions || []).map(function (s) { return s.id; }).join(",");
    if (!state.relaySessions || !state.relaySessions.length) {
      if (listEl.dataset.sig !== "empty") listEl.innerHTML = '<div class="mg-mini-empty">当前登录账号暂无本地对话，或正在加载…</div>';
      listEl.dataset.sig = "empty";
    } else if (listEl.dataset.sig !== sig) {
      listEl.innerHTML = state.relaySessions.map(function (s) {
        return '<label class="mg-relay-item"><input type="checkbox" class="chk relay-check" data-id="' + esc(s.id) + '"' + (state.relayChecked.has(s.id) ? " checked" : "") + '><span title="' + esc(s.title || "") + '">' + esc(s.title || "(无标题)") + "</span><small>" + esc(String(s.updated || "").slice(5, 10)) + "</small></label>";
      }).join("");
      listEl.dataset.sig = sig;
    } else {
      $$(".relay-check", listEl).forEach(function (cb) {
        var want = state.relayChecked.has(cb.getAttribute("data-id"));
        if (cb.checked !== want) cb.checked = want;
      });
    }
    var scopeSel = $("#relayScope"), modeSel = $("#relayMode");
    if (scopeSel && scopeSel.value !== state.relayScope) scopeSel.value = state.relayScope;
    if (modeSel && modeSel.value !== state.relayMode) modeSel.value = state.relayMode;
    renderRelayCounts();
  }

  function renderRelayCounts() {
    var n = state.relayChecked.size;
    var m = relayFollowCount();
    var c = $("#relayPickCount"), g = $("#relayFollowGrpN"), hint = $("#relayScopeHint");
    var allN = (state.relaySessions || []).length;
    if (c) c.textContent = "当前账号本地会话：已勾选 " + n + " 个（共 " + allN + " 个）";
    if (g) g.textContent = m == null ? "…" : m;
    var scope = ($("#relayScope") || {}).value || state.relayScope || "picked";
    var mode = ($("#relayMode") || {}).value || state.relayMode || "move";
    if (hint) {
      hint.textContent = scope === "all"
        ? ("将把当前登录账号的全部本地对话" + (mode === "copy" ? "复制（源保留）" : "移动（源不再显示）") + "到目标账号，仍叠加开启接力跟随的分组（" + (m == null ? "…" : m) + " 个）。")
        : ("当前已勾选 " + n + " 个会话、开启接力跟随的分组 " + (m == null ? "…" : m) + " 个。" + (mode === "copy" ? "本次源保留副本。" : "本次源不再显示。"));
    }
  }

  function runRelayFlow() {
    var rt = ($("#relayTo") || {}).value || "";
    var scope = ($("#relayScope") || {}).value || "picked";
    state.relayScope = scope;
    var mode = ($("#relayMode") || {}).value || "move";
    state.relayMode = mode;
    // 点击时实时拉取分组，确保 trigger_relay 数量准确（手动交接不受下方自动阈值限制）

    req("/api/groups").catch(function () { return { ok: false }; }).then(function (gd) {
      if (gd && gd.ok) { MG.relayGroups = gd.groups || []; MG.relayGroupsAt = Date.now(); }
      var followGroups = (MG.relayGroups || []).filter(function (g) { return g.enabled !== false && g.trigger_relay; });
      var followN = followGroups.length;
      renderRelayCounts();
      var ids2 = scope === "all" ? [] : Array.from(state.relayChecked);
      if (scope === "picked" && ids2.length === 0 && followN === 0) {
        showToast("请先在上方勾选要交接的对话，或到分组页开启「积分接力跟随」；未执行任何迁移", "err");
        return;
      }
      var tgt = rt || ((state.data && state.data.pool) || {}).recommended_next || "接力下一站";
      var scopeTxt = scope === "all"
        ? "全部本地对话（完整交接）"
        : "勾选的 " + ids2.length + " 个会话（另开启接力跟随的分组 " + followN + " 个" + (followN ? "：" + followGroups.slice(0, 4).map(function (g) { return g.name; }).join("、") : "") + "）";
      var modeTxt = mode === "move" ? "原账号将不再显示这些对话" : "原账号保留这些对话，目标生成新副本";
      var q2 = "立即接力到「" + tgt + "」？\n\n交接范围：" + scopeTxt + "\n交接模式：" + (mode === "move" ? "移动交接" : "复制副本") + "（" + modeTxt + "）\n分组跟随：" + followN + " 个已开启「积分接力跟随」的分组。\n\n执行前会先检查目标账号能否正常登录（登录失效就不动数据、不切号）；随后交接对话、切换登录并自动重启 WorkBuddy。";
      uiConfirm(q2, scope === "all" ? "迁移全部并接力" : "立即接力", { danger: true }).then(function (ok) {
        if (!ok) return;
        var targetAcc = poolAccounts(state.data || {}).filter(function (a) { return a.name === tgt; })[0];
        doAction({
          action: "relay", to: rt, ids: scope === "all" ? [] : ids2, all: scope === "all",
          follow_groups: followN > 0, mode: mode
        }, "正在接力，请稍候…", function (d) {
          var mig = d && d.migration;
          if (d && d.result === "RELAY_PARTIAL") {
            if (mig && mig.done) showToast("对话已迁移：共 " + (mig.count || 0) + " 个" + (mig.report ? "（" + mig.report + "）" : ""), "ok", true);
            showToast("账号切换未能启动：" + ((d.error && d.error.message) || "未知原因"), "err", true);
            return;
          }
          var tinfo = (d && d.target) || {};
          var nm = tinfo.name || targetAcc && targetAcc.name || tgt;
          var tuid = tinfo.uid || (targetAcc && targetAcc.uid);
          if (d && d.ok) state.relayChecked.clear();
          if (d && d.op_id) watchSwitch(nm, tuid, d.op_id);
          else if (mig && mig.done) showToast("对话已迁移：共 " + (mig.count || 0) + " 个" + (mig.report ? "（" + mig.report + "）" : ""), "ok", true);
        });
      });
    });
  }

  function switchAccountFlow(name) {
    var running = !!(state.data && state.data.client_running);
    var d0 = state.data || {};
    var poolAccountsList = (d0.pool && d0.pool.accounts) || poolAccounts(d0) || [];
    var poolNext = poolAccountsList.filter(function (a) { return a && a.next; })[0] ||
      poolAccountsList.filter(function (a) { return a && !a.active; })[0] || null;
    var poolNextUid = poolNext ? String(poolNext.uid) : "";
    var curAcc = poolAccountsList.filter(function (a) { return a && a.active; })[0];
    var curUid = d0.desktop_logged_in === false ? "" : String((d0.account && d0.account.uid) || (curAcc && curAcc.uid) || activeLocalUid() || "");
    var targetAcc0 = poolAccounts(d0).filter(function (a) { return a.name === name; })[0] ||
      accountItems(d0).filter(function (a) { return a.name === name; })[0] || null;
    var targetUid = targetAcc0 && targetAcc0.uid != null ? String(targetAcc0.uid) : "";
    function resolveAuthSource() {
      var lists = [poolAccounts(d0), accountItems(d0), (d0.accounts || [])];
      for (var i = 0; i < lists.length; i++) {
        var arr = lists[i] || [];
        for (var j = 0; j < arr.length; j++) {
          var a = arr[j];
          if (!a) continue;
          var nameMatch = a.name === name;
          var uidMatch = targetUid && a.uid != null && String(a.uid) === targetUid;
          if (nameMatch || uidMatch) return a.auth_source || null;
        }
      }
      return null;
    }
    var targetAuthSource = targetAcc0 && targetAcc0.auth_source ? targetAcc0.auth_source : resolveAuthSource();
    var targetIsOauth = targetAuthSource === "external_oauth";
    var needLaneProtect = !!(targetUid && targetUid !== poolNextUid && targetUid !== curUid);
    var laneMin = (d0.config && d0.config.lane_protect_minutes) || 30;
    var laneExtraHtml = needLaneProtect
      ? '<label class="check-label mg-mt10" id="switchLaneWrap" style="display:flex;align-items:flex-start;gap:8px;line-height:1.55;margin-top:10px"><input type="checkbox" id="switchLaneProtect" checked style="margin-top:3px"><span>开启临时接管保护（推荐）：切到非默认顺位账号后约 ' + laneMin + ' 分钟内自动值守只提醒不切号、接力不回弹，可随时在同步面板一键回到全局顺位。</span></label>'
      : "";
    var laneProtectVal;
    var oauthAckChecked = false;
    var beforeCloseSwitch = (needLaneProtect || targetIsOauth) ? function () {
      if (needLaneProtect) {
        var laneProtectEl = document.getElementById("switchLaneProtect");
        laneProtectVal = laneProtectEl ? !!laneProtectEl.checked : undefined;
      }
      if (targetIsOauth) {
        var ackNow = document.getElementById("switchOauthRiskAck");
        oauthAckChecked = !!(ackNow && ackNow.checked);
      }
    } : null;
    var oauthExtraHtml = targetIsOauth
      ? '<div class="switch-oauth-warn">注意：该账号的登录快照来自「工具箱网页授权登录（OAuth）」，不是桌面客户端原生登录。切入 WorkBuddy 后首次刷新令牌可能被服务端拒绝（401 / 12153），导致刚切过去又掉线，甚至需要重新登录。</div>' +
        '<label class="check-label mg-mt10" id="switchOauthAckWrap" style="display:flex;align-items:flex-start;gap:8px;line-height:1.55;margin-top:10px"><input type="checkbox" id="switchOauthRiskAck" style="margin-top:3px"><span>我已了解 OAuth 快照切入客户端的首刷拒登风险，确认继续切换</span></label>'
      : "";
    var combinedExtraHtml = [laneExtraHtml, oauthExtraHtml].filter(Boolean).join("");
    // v1.6.4：先让用户确认同意切换，再执行预检；预检通过后自动进入切换，不再先预检分组才弹确认。
    var qs = running
      ? "确认切换到「" + name + "」？\n\n点击确认后，会先自动预检目标账号登录态，预检通过后自动关闭并重启 WorkBuddy，当前对话会中断。\n若登录态或分组冲突预检未通过，会在关闭客户端前自动中止，不改动登录态与对话数据。"
      : "确认切换到「" + name + "」？\n\n点击确认后，会先自动预检目标账号登录态，通过后直接改用该账号登录态（WorkBuddy 当前未运行，无需重启）。";
    var defaultFollow = !d0.config || d0.config.mg_follow_switch !== false;
    var launchSwitch = function (follow, allowUnverified) {
      if (state.busy) return;
      var payload = { action: "switch", name: name, launch: running, follow_groups: !!follow };
      if (laneProtectVal !== undefined) payload.lane_protect = laneProtectVal;
      if (targetIsOauth) payload.confirm_oauth_switch = true;
      if (allowUnverified) payload.allow_unverified = true;
      var pending = allowUnverified
        ? "已确认跳过在线预检：直接按本地已保存快照写入「" + name + "」的登录态…"
        : (running
          ? "已确认切换：正在预检目标登录态" + (follow ? "与随切分组" : "") + "…"
          : "已确认切换：正在预检并写入登录态…");
      var targetUid0 = (targetAcc0 && targetAcc0.uid) || "";
      // O8：POST 发出后立即启动轻量轮询（不等预检响应），消除预检阶段的进度盲区；复用同一提示条
      var earlyW = watchSwitch(name, targetUid0, "", { early: true, pendingText: pending });
      doAction(payload, pending, function (d) {
        if (!earlyW || earlyW.cancelled) return;
        if (d && (d.result === "ALREADY_ACTIVE" || d.result === "SWITCHED")) {
          // 未进入后台 worker（已是当前账号或同步直切完成）：停止本地轮询，保留 doAction 结果提示
          earlyW.cancelLocal();
          loadState({ force: true });
          return;
        }
        if (d && d.op_id) {
          earlyW.opId = String(d.op_id);
        } else {
          // 有 ok 但未返回 op_id 的旧路径：退回常规匹配，避免卡在 early 等待
          earlyW.early = false;
        }
      }, {
        toast: earlyW.toast,
        onFail: function (fd) {
          // 预检失败（未启动后台 worker）：停止提前启动的轮询，doAction 随后会把同一 toast 更新为具体失败原因
          if (earlyW && !earlyW.cancelled) earlyW.cancelLocal();
          var code = String((fd && fd.error && fd.error.code) || (fd && fd.code) || "");
          if (code === "PRECHECK_UNVERIFIED" && !allowUnverified) {
            var why = String((fd && fd.error && fd.error.message) || (fd && fd.message) || "");
            setTimeout(function () {
              uiConfirm("在线预检暂时无法连上官方完成验证" + (why ? "：" + why : "") + "。本机已保存「" + name + "」的登录快照，可跳过在线验证直接写入本地凭据；若快照已被官方作废，下次打开 WorkBuddy 可能需要重新登录。是否继续？", "跳过验证并切换", { danger: true })
                .then(function (ok) { if (ok) launchSwitch(follow, true); });
            }, 120);
          }
        },
        onNetErr: function () {
          // 网络异常时后台 worker 可能已在运行：保持 early 忽略旧状态 id，worker 写入新 op_id 后自动接管
          if (earlyW && !earlyW.cancelled) earlyW.setPending("正在切换到「" + name + "」…正在重新连接本地服务确认进度");
        },
        onBusy: function () {
          if (earlyW && !earlyW.cancelled) {
            earlyW.cancelLocal();
            if (earlyW.toast && earlyW.toast.parentNode) earlyW.toast.parentNode.removeChild(earlyW.toast);
          }
        }
      });
    };
    function askSwitchConfirm() {
      oauthAckChecked = false;
      uiConfirmCheck(qs, "确认切换", "按分组规则随迁会话（有暂停冲突时会安全拦截）", defaultFollow, true, { extraHtml: combinedExtraHtml, beforeClose: beforeCloseSwitch }).then(function (r) {
        if (!r || !r.ok) return;
        if (targetIsOauth && !oauthAckChecked) {
          showToast("请先勾选「我已了解 OAuth 快照切入客户端的首刷拒登风险」，再确认切换。", "err", true);
          askSwitchConfirm();
          return;
        }
        launchSwitch(r.checked);
      });
    }
    askSwitchConfirm();
  }

  /* ---------- 事件分派（click / change / input） ---------- */
  function handleMgClick(act, btn, ev) {
    if (act === "mg_draft_clear" || act === "sess_clear") {
      state.checked.clear();
      MG.decisions = {};
      touchDraft();
      renderSessions();
      schedulePrecheck(0);
      return true;
    }
    if (state.busy) return true;
    switch (act) {
      case "sess_invert":
        visibleSessions().forEach(function (s) { if (state.checked.has(s.id)) state.checked.delete(s.id); else state.checked.add(s.id); });
        touchDraft(); renderSessions(); schedulePrecheck(50); return true;
      case "mg_row_toggle": {
        var sid = btn.getAttribute("data-sid");
        if (!sid) return true;
        if (state.checked.has(sid)) state.checked.delete(sid); else state.checked.add(sid);
        touchDraft(); renderSessions(); schedulePrecheck(220); return true;
      }
      case "mg_draft_recent": {
        var list = (state.sessions || []).filter(function (s) { return s.transport !== "cloud"; });
        var pick = state.pendingSelect ? null : list[0];
        if (!list.length) { showToast("当前来源账号没有可预选的本地会话。", "info"); return true; }
        var target = list[0];
        state.checked.clear();
        state.checked.add(target.id);
        touchDraft(); renderSessions(); schedulePrecheck(30);
        showToast("已勾选最近更新的会话：" + (target.title || target.id), "ok");
        return true;
      }
      case "mg_draft_issues": {
        var issues = (state.sessions || []).filter(function (s) {
          var fm = s.family || {};
          return s.transport !== "cloud" && (fm.has_duplicates || fm.has_divergence || fm.replica_count > 1);
        });
        issues.forEach(function (s) { state.checked.add(s.id); });
        touchDraft(); renderSessions(); schedulePrecheck(30);
        showToast("已勾选 " + issues.length + " 个有重复或版本不同的对话。", issues.length ? "ok" : "info");
        return true;
      }
      case "mg_draft_group":
        addGroupToDraft(btn.getAttribute("data-gid")); return true;
      case "mg_wb_groups_refresh":
        loadWbGroups(true); showToast("已刷新分组列表。", "ok"); return true;
      case "mg_passport":
        openPassportDrawer(btn.getAttribute("data-key")); return true;
      case "mg_pair_pick": {
        var a = btn.getAttribute("data-a"), b = btn.getAttribute("data-b");
        MG.passport.a = a; MG.passport.b = b;
        var sa = $("#ppCmpA"), sb = $("#ppCmpB");
        if (sa) sa.value = a; if (sb) sb.value = b;
        return true;
      }
      case "mg_diff": runLineageDiff(); return true;
      case "mg_passport_batch": {
        var opid = btn.getAttribute("data-opid") || "";
        closePassportDrawer();
        MG.highlightOp = opid;
        setView("migration");
        setMgTab("history");
        if (MG.batches) renderHistory();
        return true;
      }
      case "mg_go_history":
        setView("migration"); setMgTab("history"); return true;
      case "mg_go_body_search": {
        var kw = (($("#ledgerSearch") || {}).value || "").trim();
        setView("insights");
        setInsTab("sessions");
        toggleMsgSearch(true);
        var mi = $("#insMsgSearch");
        if (mi) mi.value = kw;
        if (kw) { INS.msgRetryN = 0; runMsgSearch(); }
        return true;
      }
      case "mg_read_sid": {
        var rsid = btn.getAttribute("data-sid");
        if (rsid) openSessionViewer(rsid);
        return true;
      }
      case "mg_exec": startWorkbenchExecute(); return true;
      case "mg_scan": scanLineage(); return true;
      case "mg_ledger_refresh": MG.overviewLoading = false; loadOverview(true); return true;
      case "mg_family_to_wb":
        familyToWorkbench(btn.getAttribute("data-key"), btn.getAttribute("data-sid"), btn.getAttribute("data-uid")); return true;
      case "mg_grp_new": newGroupDraft(); return true;
      case "mg_grp_select": selectGroup(btn.getAttribute("data-gid")); return true;
      case "mg_grp_save": saveGroupDraft(false); return true;
      case "mg_grp_clear_at":
        if (MG.gDraft) { MG.gDraft.allowed_target_uids = []; saveGroupDraft(false); }
        return true;
      case "mg_grp_reload":
        if (MG.gDraft && MG.gDraft.group_id) selectGroup(MG.gDraft.group_id); else newGroupDraft();
        return true;
      case "mg_grp_del": {
        var gid = btn.getAttribute("data-gid");
        uiConfirm("删除此分组？\n只删除分组规则本身，不会删除或移动任何会话。", "删除分组", { danger: true }).then(function (ok) {
          if (!ok) return;
          postAction({ action: "groups_delete", group_id: gid }).then(function (d) {
            showToast(msgOf(d), d && d.ok ? "ok" : "err");
            if (d && d.ok) {
              MG.gDraft = null; MG.gDirty = false; MG.gSelectedId = "";
              MG.groupsLoaded = false;
              loadGroups(true).then(function () {
                if (!MG.gDraft && MG.groups.length) selectGroup(MG.groups[0].group_id);
              });
            }
          });
        });
        return true;
      }
      case "mg_grp_remove_member": removeGroupMember(btn.getAttribute("data-sid")); return true;
      case "mg_grp_add_member": openAddMemberModal(); return true;
      case "mg_grp_preview": runGroupPreview({}); return true;
      case "mg_grp_run": runGroupPlan(); return true;
      case "mg_batch_manifest": openBatchManifest(btn.getAttribute("data-opid")); return true;
      case "mg_batch_rollback":
        startBatchRollback(btn.getAttribute("data-opid"), btn.getAttribute("data-manifest"), btn.getAttribute("data-legacy") === "1"); return true;
      case "mg_batch_retry_switch":
        var bObj = findBatch(btn.getAttribute("data-opid")) || {};
        retryBatchSwitch(btn.getAttribute("data-opid"), bObj.to_name || bObj.to_label); return true;
      case "mg_copy_path": copyTextToClipboard(btn.getAttribute("data-path") || ""); return true;
      case "mg_hist_refresh": MG.batches = null; loadBatches(true); return true;
      case "relay_pick_recent":
        var first = (state.relaySessions || [])[0];
        if (first) state.relayChecked.add(first.id);
        renderRelayBox(); return true;
      case "relay_pick_clear":
        state.relayChecked.clear(); renderRelayBox(); return true;
      case "relay_go_groups":
        setView("migration"); setMgTab("groups"); return true;
      default: return false;
    }
  }

  function handleMgChange(t) {
    if (!t) return false;
    if (t.classList && t.classList.contains("sess-check")) {
      var id = t.getAttribute("data-id");
      if (t.checked) state.checked.add(id); else state.checked.delete(id);
      touchDraft();
      var row = t.closest ? t.closest(".mg-cand-row") : null;
      if (row) row.classList.toggle("is-checked", t.checked);
      updatePicked();
      schedulePrecheck(250);
      return true;
    }
    if (t.classList && t.classList.contains("relay-check")) {
      var rid = t.getAttribute("data-id");
      if (t.checked) state.relayChecked.add(rid); else state.relayChecked.delete(rid);
      renderRelayCounts();
      return true;
    }
    if (t.hasAttribute("data-dec-sid")) {
      var dsid = t.getAttribute("data-dec-sid"), dval = t.value;
      MG.decisions[dsid] = dval;
      $$('[data-dec-sid]').forEach(function (sel) { if (sel !== t && sel.getAttribute("data-dec-sid") === dsid) sel.value = dval; });
      touchDraft();
      schedulePrecheck(80);
      return true;
    }
    if (t.hasAttribute("data-gov-sid")) {
      var gsid = t.getAttribute("data-gov-sid");
      if (t.value) MG.gOverrides[gsid] = t.value; else delete MG.gOverrides[gsid];
      runGroupPreview({ skipSave: true, silent: true });
      return true;
    }
    if (t.hasAttribute("data-ga-sid")) {
      var asid = t.getAttribute("data-ga-sid");
      if (!MG.addPick) MG.addPick = new Set();
      if (t.checked) MG.addPick.add(asid); else MG.addPick.delete(asid);
      renderAddMemberList();
      return true;
    }
    if (t.hasAttribute("data-pp-side")) {
      MG.passport[t.getAttribute("data-pp-side")] = t.value;
      var rc = $("#ppCmpResult");
      if (rc) rc.hidden = true;
      return true;
    }
    if (t.hasAttribute("data-wbextra")) { MG.extras[t.getAttribute("data-wbextra")] = t.checked; touchDraft(); schedulePrecheck(200); return true; }
    if (t.id === "wbConfirmMap") { MG.confirmMap = t.checked; touchDraft(); schedulePrecheck(100); renderPrecheckPills(); return true; }
    if (t.id === "wbFrom") {
      state.fromUid = t.value || "";
      state.checked.clear();
      MG.decisions = {};
      touchDraft();
      syncWbFromToInputs();
      loadSessions(state.fromUid, true);
      schedulePrecheck(50);
      return true;
    }
    if (t.id === "wbTo") { state.toName = t.value || ""; touchDraft(); renderRouteMeta(); schedulePrecheck(80); return true; }
    if (t.id === "wbSort") { MG.sort = t.value; renderSessions(); return true; }
    if (t.id === "wbCheckAll") {
      visibleSessions().forEach(function (s) { if (t.checked) state.checked.add(s.id); else state.checked.delete(s.id); });
      touchDraft(); renderSessions(); schedulePrecheck(50); return true;
    }
    if (t.id === "gaUid") { loadAddCandidates(t.value); return true; }
    if (t.id === "relayScope") { state.relayScope = t.value; renderRelayCounts(); return true; }
    if (t.id === "relayMode") { state.relayMode = t.value; renderRelayCounts(); return true; }
    if (t.id === "gpTrigger" || t.id === "gpFrom" || t.id === "gpTarget") {
      MG.gpFrom = ($("#gpFrom") || {}).value; MG.gpTarget = ($("#gpTarget") || {}).value;
      MG.gOverrides = {};
      runGroupPreview({ skipSave: true, silent: true });
      return true;
    }
    if (t.id === "gpOnlySel") { runGroupPreview({ skipSave: true, silent: true }); return true; }
    if (t.id === "geName") { if (MG.gDraft) { MG.gDraft.name = t.value; markGroupDirty(); } return true; }
    if (t.hasAttribute("data-ge")) {
      if (!MG.gDraft) return true;
      var k = t.getAttribute("data-ge");
      MG.gDraft[k] = t.type === "checkbox" ? t.checked : t.value;
      if (k === "target_policy") { var fw = $("#geFixedWrap"); if (fw) fw.hidden = MG.gDraft.target_policy !== "fixed"; }
      markGroupDirty();
      return true;
    }
    if (t.hasAttribute("data-ge-filter")) {
      if (!MG.gDraft) return true;
      MG.gDraft.filter = MG.gDraft.filter || {};
      MG.gDraft.filter[t.getAttribute("data-ge-filter")] = t.value;
      markGroupDirty();
      return true;
    }
    if (t.hasAttribute("data-ge-extra")) {
      if (!MG.gDraft) return true;
      MG.gDraft.extras = defaultGroupExtras(MG.gDraft.extras);
      MG.gDraft.extras[t.getAttribute("data-ge-extra")] = t.checked;
      markGroupDirty();
      return true;
    }
    return false;
  }

  /* 兼容旧调用（不再由界面按钮触发） */
  function closePreview() { closeMgModal(true); }
  function openPreview(d) { openMgModal({ title: "迁移预览", html: "<p>" + esc(msgOf(d)) + "</p>", buttons: [{ label: "关闭", cls: "btn ghost" }] }); }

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
      var tFoot = $("#checkinFoot");
      if (tFoot) tFoot.textContent = travelFootText();
    } else {
      renderCheckin(d, v);
    }
    renderStats(d, v);
    renderCharts(d, v);
    renderPackages(d, v);
    fitOverviewLists();
    renderConversations(d, v);
    renderPool(d);
    renderSelects(d);
    if (state.view === "migration") {
      if (MG.tab === "workbench") {
        if (state.fromUid) loadSessions(state.fromUid, false, { silent: !!(state.sessions.length && state.sessionsUid === String(state.fromUid)) });
        else renderSessions();
      }
    } else if (state.view === "accounts") {
      renderRelayBox();
    }
    var cfg = d.config || {};
    var cc = $("#clientCard");
    if (cc) cc.style.display = (d.config && d.config.ui_hide_client_card) ? "none" : "";
    applyNavCounts();
    if (d.config && !MG._prefsInitDone) {
      MG._prefsInitDone = true;
      applyMigrationPrefs(d.config, false);
    }
    var ar = $("#autoRelay"), at = $("#autoThreshold"), ae = $("#autoEvery");
    if (document.activeElement !== ar) ar.checked = !!cfg.relay_auto;
    if (document.activeElement !== at) at.value = cfg.relay_threshold != null ? cfg.relay_threshold : 30;
    if (document.activeElement !== ae) ae.value = cfg.relay_every_min != null ? cfg.relay_every_min : 5;
    var rChip = $("#relayAutoChip");
    if (rChip) {
      rChip.textContent = cfg.relay_auto ? "自动值守已开启" : "自动值守未开启";
      rChip.className = cfg.relay_auto ? "chip ok" : "chip plain";
    }
    var rLast = $("#relayAutoLast");
    if (rLast) {
      var rst = d.relay_auto_state || {};
      var ds = d.daemon_status || {};
      var daemonOk = d.relay_auto_daemon !== false;
      var baseTxt = ds.stuck ? "后台守护进程疑似卡住（超过 4 分钟未更新心跳）"
        : (daemonOk ? "后台守护进程运行中" : "后台守护进程未运行（自动值守不会触发）");
      rLast.textContent = baseTxt + (rst.at ? (" · 最近检查（" + fmtWhen(rst.at) + "）：" + plainify(rst.message || "—")) : " · 开启后首次检查约在 1 分钟后进行");
    }
    showErrBar(d.errors || []);
    renderDaysUi(d);
    try { if (window.WBTSharePanel && typeof window.WBTSharePanel.onState === "function") window.WBTSharePanel.onState(state); } catch (e0) {}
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

  function renderDaysUi(d) {
    $$("#daysSeg .seg-btn").forEach(function (b) {
      b.classList.toggle("active", Number(b.getAttribute("data-days")) === state.days);
    });
    var note = $("#dataSrcNote");
    if (note) {
      var gen = (d && d.generated_at) || (state.data && state.data.generated_at) || "";
      var vmNow = viewModel(d || state.data || {});
      if (vmNow && vmNow.isLastKnown) {
        note.textContent = "汇总口径：当前未查到最新积分，上方显示上次读到的缓存（非实时数值）；本机 Token / 对话用量来自本地会话日志（近 " +
          state.days + " 天）。两者来源不同，不可直接相加。";
      } else {
        note.textContent = "汇总口径：积分余额来自各账号的官方接口实时查询（数据时间 " + (gen ? fmtWhen(gen) : "—") +
          "）；本机 Token / 对话用量来自本地会话日志（近 " + state.days + " 天）。两者来源不同，不可直接相加。";
      }
    }
  }

  function _stateRenderSig(d) {
    // 排除每秒都变的 generated_at 后做轻量序列化比对：数据没变就不整页 innerHTML 重绘
    try {
      var obj = {};
      for (var k in d) {
        if (Object.prototype.hasOwnProperty.call(d, k) && k !== "generated_at") obj[k] = d[k];
      }
      return JSON.stringify(obj);
    } catch (e) { return ""; }
  }

  function loadState(opts) {
    // 轮询跟着可见性和页面走：隐藏时不发请求；每次请求带序号与发起时所在页面，
    // 后台返回时如果已切页 / 有更新的请求，就丢弃渲染，避免旧响应覆盖新页面状态
    if (document.visibilityState === "hidden" && !(opts && opts.force)) return Promise.resolve({ ok: false, skipped: true });
    var seq = ++state.reqSeq;
    var viewAt = state.view;
    var daysAt = state.days;
    state.activeStateReqs = (state.activeStateReqs || 0) + 1;
    setSyncing(true);
    var settledOnce = false;
    function settleReq() {
      if (settledOnce) return;
      settledOnce = true;
      state.activeStateReqs = Math.max(0, (state.activeStateReqs || 1) - 1);
      if (state.activeStateReqs === 0) setSyncing(false);
    }
    var url = "/api/state?days=" + encodeURIComponent(daysAt) + ((opts && opts.refresh) ? "&refresh=1" : ((opts && opts.force) ? "&local=1" : ""));
    var reqOpts = {};
    if (opts && opts.signal) reqOpts.signal = opts.signal;
    return req(url, reqOpts).then(function (d) {
      settleReq();
      if (seq !== state.reqSeq) return { ok: false, stale: true };
      if (d && d.ok) {
        lastLoadedAt = Date.now();
        state.data = d;
        // 未手动切换过统计范围时，应用设置里的「默认统计时间」（若与首屏默认 30 不同则按新天数补拉一次本地用量，远程积分走缓存很快）
        var dsdCfg = d.config ? Number(d.config.default_stats_days) : 0;
        if (!state._daysTouched && !state._daysFromUrl && [7, 14, 30].indexOf(dsdCfg) >= 0 && dsdCfg !== state.days) {
          state.days = dsdCfg;
          renderDaysUi(d);
          applySwitchState(d.switch_state);
          return loadState();
        }
        if (d.config && !MG._prefsInitDone) {
          MG._prefsInitDone = true;
          applyMigrationPrefs(d.config, false);
        }
        var cc = $("#clientCard");
        if (cc) cc.style.display = (d.config && d.config.ui_hide_client_card) ? "none" : "";
        applyNavCounts();
        var lbl = $("#syncLbl");
        if (lbl) lbl.textContent = "更新于 " + clockNow();
        if (state.view !== viewAt || state.days !== daysAt) return { ok: true, data: d, staleView: true }; // 已切页/切范围：只更新数据，不重绘当前页面
        var rsig = _stateRenderSig(d);
        if (!rsig || rsig !== state._lastRenderSig) {
          render(d);
          if (rsig) state._lastRenderSig = rsig;
        }
        applySwitchState(d.switch_state);
        return { ok: true, data: d };
      } else {
        showErrBar([msgOf(d || { ok: false })], { force: true });
        return { ok: false, data: d };
      }
    }).catch(function (e) {
      settleReq();
      if (e && e.name === "AbortError") return { ok: false, aborted: true };
      if (seq !== state.reqSeq) return { ok: false, stale: true };
      if (e && e.unauthorized) { handleUnauthorized(); return { ok: false }; }
      showErrBar(["无法连接本地服务：" + e], { force: true });
      return { ok: false };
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

  /* 侧边栏数量气泡默认隐藏（只是账号数/当前来源会话数，不是未读或待办）；可在设置开启，悬停始终可见数量说明 */
  function applyNavCounts() {
    var show = !!(state.data && state.data.config && state.data.config.ui_show_nav_counts);
    var na = $("#navAccounts"), ns = $("#navSessions");
    if (na) {
      na.style.display = show ? "" : "none";
      var nA = parseInt(na.textContent, 10) || 0;
      na.title = "本地账号总数：" + nA + " 个（数量统计，非待办提醒）";
      var navA = na.closest ? na.closest(".nav-item") : null;
      if (navA) navA.title = "账号与接力（当前共 " + nA + " 个账号）";
    }
    if (ns) {
      ns.style.display = show ? "" : "none";
      var nS = parseInt(ns.textContent, 10) || 0;
      ns.title = "当前来源账号的对话总数：" + nS + " 条（数量统计，非未读或待迁移提醒）";
      var navS = ns.closest ? ns.closest(".nav-item") : null;
      if (navS) navS.title = "对话迁移（当前来源账号共 " + nS + " 条对话）";
    }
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
    if (view === "insights") loadInsights(); // 洞察拉取唯一入口（wrapper 不再重复调用，loadInsights 内按查询串去重）
    if (view === "migration") {
      if (state.data) renderSelects(state.data);
      activateMgTab(MG.tab);
    } else if (view === "accounts" && changed) {
      loadRelayData(false);
    }
    if (view === "insights") {
      try {
        var _itU = new URL(window.location.href);
        var _itParam = _itU.searchParams.get("itab");
        if (_itParam === "titles" && INS.tab !== "titles") setInsTab("titles", true);
      } catch (e) {}
    }
    if (window.WBTTitles && typeof window.WBTTitles.onViewChange === "function") {
      try { window.WBTTitles.onViewChange(view); } catch (e) {}
    }
  }

  function setDays(n, opts) {
    n = Number(n);
    if ([7, 14, 30].indexOf(n) < 0) n = 7;
    if (!(opts && opts.fromCfg)) {
      state._daysTouched = true;
      state._daysFromUrl = false;
    }
    if (n === state.days && state.data && Number(state.data.days) === n) {
      renderDaysUi(state.data);
      return;
    }
    state.days = n;
    try { localStorage.removeItem("wbt-days"); } catch (e) {}
    // 立即反馈选中态与口径文案，不等网络返回；同时取消上一次未完成的天数请求，避免旧响应抢占
    renderDaysUi(state.data);
    if (state._daysAbort) { try { state._daysAbort.abort(); } catch (e0) {} }
    var ctrl = (typeof AbortController !== "undefined") ? new AbortController() : null;
    state._daysAbort = ctrl;
    loadState({ signal: ctrl ? ctrl.signal : undefined });
  }

  /* ---------- 上下文洞察 ---------- */
  var INS = {
    tab: "sessions", days: 7, start: "", end: "", all: false, uid: "", day: "", skill: "", tool: "", cmd: "", search: "",
    sort: "recent", group: false, mergeDup: true, hideArchived: true, expandedLids: {}, _famByRep: {}, data: null, loading: false, timer: null,
    page: 1, pageSize: 12, _autoPageSid: "",
    sid: "", focus: "", hlSid: "", more: { skill: false, tool: false, cmd: false },
    cal: null, calMonth: "", calPick: false, calPickYear: 0, calCache: {}, calLoading: "", calSeq: 0,
    beforeDay: null, pending: false, pendingQuery: "", reqSeq: 0, inflightQuery: "",
    openSids: {}, restoreScroll: 0,
    msgQuery: "", msgAny: false, msgMerge: true, msgHideArchived: true, msgExpanded: {}, msgData: null, msgLoading: false, msgSeq: 0, msgRetry: null, msgRetryN: 0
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

  function insQuery(offset) {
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
    p.set("limit", "1000");
    if (offset) p.set("offset", String(offset));
    p.set("hide_archived", INS.hideArchived !== false ? "1" : "0");
    return "/api/insights?" + p.toString();
  }

  function loadInsights() {
    // 请求进行中：相同查询串直接复用在途请求；查询串变化才排队一次新请求
    var baseUrl = insQuery(0);
    if (INS.loading) {
      if (baseUrl !== INS.inflightQuery) { INS.pending = true; INS.pendingQuery = baseUrl; }
      return Promise.resolve();
    }
    INS.loading = true;
    INS.inflightQuery = baseUrl;
    INS.pending = false;
    INS.pendingQuery = "";
    var mySeq = ++INS.reqSeq;
    var uidAt = INS.uid || "";
    function isStale() { return mySeq !== INS.reqSeq || INS.pending; }
    function done() {
      INS.loading = false;
      INS.inflightQuery = "";
      if (INS.pending) { INS.pending = false; INS.pendingQuery = ""; loadInsights(); }
    }
    // 单页最多 1000 条，超过 1000 时继续拉剩余候选（最多 5 次请求 / 5000 个会话），合并后按会话 id 去重
    function collectAll() {
      return req(baseUrl).then(function (d) {
        if (!d || !d.ok) return d;
        if (isStale()) return { __stale: true };
        var total = Number(d.sessions_total);
        if (!isFinite(total) || total < 0) total = (d.sessions || []).length;
        var target = Math.min(total, 5000);
        var merged = [], seen = {};
        function addAll(arr) {
          (arr || []).forEach(function (c) {
            if (!c) return;
            var k = String(c.id);
            if (!Object.prototype.hasOwnProperty.call(seen, k)) { seen[k] = c; merged.push(c); }
            else if (c.focus) { seen[k].focus = true; }
          });
        }
        addAll(d.sessions);
        function loop(offset, reqCount) {
          var loaded = Object.keys(seen).length;
          if (loaded >= target || reqCount >= 5) return Promise.resolve(null);
          return req(insQuery(offset)).then(function (more) {
            if (isStale()) return { __stale: true };
            var arr = (more && more.sessions) || [];
            if (!arr.length) return null;
            addAll(arr);
            return loop(offset + 1000, reqCount + 1);
          });
        }
        return loop(1000, 1).then(function (stop) {
          if (isStale() || (stop && stop.__stale)) return { __stale: true };
          d.sessions = merged;
          d._sessionsPartial = total > Object.keys(seen).length;
          return d;
        });
      });
    }
    return collectAll().then(function (d) {
      if (d && d.__stale) return;
      if (d && d.ok) {
        lastInsAt = Date.now();
        INS.data = d;
        if (d.calendar && d.calendar.month) {
          INS.calCache[uidAt + ":" + d.calendar.month] = d.calendar;
          if (!INS.calMonth || INS.calMonth === d.calendar.month) {
            INS.cal = d.calendar;
            INS.calMonth = d.calendar.month;
            INS.calLoading = "";
          }
          prefetchCal(INS.calMonth || d.calendar.month);
        }
        renderInsights();
      } else if (d) {
        showErrBar([msgOf(d || { ok: false })], { force: true });
      }
    }).catch(function (e) {
      if (isStale()) return;
      if (e && e.unauthorized) { handleUnauthorized(); return; }
      showErrBar(["读取洞察数据失败：" + e], { force: true });
    }).then(done, done);
  }

  function applyInsTab() {
    $$(".ins-subnav [data-instab]").forEach(function (b) {
      var on = b.getAttribute("data-instab") === INS.tab;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
    });
    var ps = $("#insPane-sessions"), pc = $("#insPane-charts"), pt = $("#insPane-titles");
    if (ps) ps.hidden = INS.tab !== "sessions";
    if (pc) pc.hidden = INS.tab !== "charts";
    if (pt) pt.hidden = INS.tab !== "titles";
  }

  function setInsTab(tab, skipUrl) {
    if (tab !== "sessions" && tab !== "charts" && tab !== "titles") tab = "sessions";
    INS.tab = tab;
    try { localStorage.setItem("wbt-ins-tab", tab); } catch (e) {}
    if (!skipUrl) {
      try {
        var u = new URL(window.location.href);
        u.searchParams.set("view", "insights");
        u.searchParams.set("itab", tab);
        history.replaceState(null, "", u.pathname + u.search);
      } catch (e) {}
    }
    applyInsTab();
    if (tab === "titles" && window.WBTTitles && typeof window.WBTTitles.onShow === "function") {
      try { window.WBTTitles.onShow(); } catch (e) {}
    }
  }

  // ---- 会话卡渐进式披露：左下角 ⋯ 菜单（副本与来源 / 迁移 / 重命名） ----
  var INS_MORE = { el: null, sid: "", uid: "", anchor: null, bound: false };

  function ensureInsMoreMenu() {
    var m = document.getElementById("wbtInsMoreMenu");
    if (!m) {
      m = document.createElement("div");
      m.className = "ins-more-menu";
      m.id = "wbtInsMoreMenu";
      m.setAttribute("role", "menu");
      m.setAttribute("data-ins-menu-pop", "1");
      m.hidden = true;
      m.innerHTML =
        '<button type="button" role="menuitem" class="ins-more-item" data-im-action="lineage">' +
          '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="2.6"/><circle cx="18" cy="6" r="2.6"/><circle cx="12" cy="18" r="2.6"/><path d="M7.6 7.8l3.2 8M16.4 7.8l-3.2 8M8.8 6h6.4"/></svg>' +
          '<span>副本与来源</span></button>' +
        '<button type="button" role="menuitem" class="ins-more-item" data-im-action="migrate">' +
          '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12h15"/><path d="M13 6l6 6-6 6"/><path d="M4 5v14"/></svg>' +
          '<span>迁移</span></button>' +
        '<button type="button" role="menuitem" class="ins-more-item" data-im-action="rename">' +
          '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>' +
          '<span>重命名</span></button>';
      document.body.appendChild(m);
    }
    INS_MORE.el = m;
    if (!INS_MORE.bound) {
      INS_MORE.bound = true;
      document.addEventListener("click", function (ev) {
        var t = ev.target;
        if (!t || typeof t.closest !== "function") return;
        var mb = t.closest("[data-ins-menu]");
        if (mb) {
          ev.preventDefault();
          ev.stopPropagation();
          if (INS_MORE.el && !INS_MORE.el.hidden && INS_MORE.anchor === mb) closeInsMoreMenu();
          else openInsMoreMenu(mb);
          return;
        }
        if (t.closest("[data-ins-menu-pop]")) {
          ev.preventDefault();
          ev.stopPropagation();
          var item = t.closest("[data-im-action]");
          if (!item) return;
          var act = item.getAttribute("data-im-action");
          var sid = INS_MORE.sid;
          var uid = INS_MORE.uid;
          closeInsMoreMenu();
          if (!sid) return;
          if (act === "lineage") openLineageDetailForSid(sid);
          else if (act === "migrate") openInMigration(sid, uid);
          else if (act === "rename") goRenameSessionFromCard(sid);
          return;
        }
        closeInsMoreMenu();
      }, true);
      document.addEventListener("keydown", function (ev) {
        if ((ev.key === "Escape" || ev.key === "Esc") && INS_MORE.el && !INS_MORE.el.hidden) {
          closeInsMoreMenu();
          ev.preventDefault();
          ev.stopPropagation();
        }
      }, true);
      window.addEventListener("resize", closeInsMoreMenu);
      window.addEventListener("scroll", function (ev) {
        if (INS_MORE.el && !INS_MORE.el.hidden && !(ev.target && ev.target.closest && ev.target.closest("[data-ins-menu-pop]"))) closeInsMoreMenu();
      }, true);
    }
    return m;
  }

  function openInsMoreMenu(btn) {
    var m = ensureInsMoreMenu();
    var sid = btn.getAttribute("data-ins-menu") || "";
    var uid = btn.getAttribute("data-ins-uid") || "";
    if (INS_MORE.anchor && INS_MORE.anchor !== btn && INS_MORE.anchor.setAttribute) INS_MORE.anchor.setAttribute("aria-expanded", "false");
    INS_MORE.sid = sid;
    INS_MORE.uid = uid;
    INS_MORE.anchor = btn;
    btn.setAttribute("aria-expanded", "true");
    m.hidden = false;
    m.classList.add("open");
    var r = btn.getBoundingClientRect();
    var mw = m.offsetWidth || 148;
    var mh = m.offsetHeight || 120;
    var left = Math.max(8, Math.min(r.left, (window.innerWidth || 1200) - mw - 8));
    var top = r.bottom + 6;
    if (top + mh > (window.innerHeight || 800) - 8) top = Math.max(8, r.top - mh - 6);
    m.style.left = Math.round(left) + "px";
    m.style.top = Math.round(top) + "px";
  }

  function closeInsMoreMenu() {
    if (INS_MORE.anchor && INS_MORE.anchor.setAttribute) INS_MORE.anchor.setAttribute("aria-expanded", "false");
    if (INS_MORE.el) {
      INS_MORE.el.hidden = true;
      INS_MORE.el.classList.remove("open");
    }
  }
  try { ensureInsMoreMenu(); } catch (e) {}

  function goRenameSessionFromCard(sid) {
    if (!sid) return;
    try { sessionStorage.setItem("wbt-rename-target-sid", sid); } catch (e) {}
    try {
      var u = new URL(window.location.href);
      u.searchParams.set("view", "insights");
      u.searchParams.set("itab", "titles");
      history.replaceState(null, "", u.pathname + u.search);
    } catch (e) {}
    setView("insights");
    setInsTab("titles", true);
    var tries = 0;
    function callFocus() {
      tries++;
      if (window.WBTTitles && typeof window.WBTTitles.focusSessionForRename === "function") {
        try { window.WBTTitles.focusSessionForRename(sid); } catch (e) {}
      } else if (tries < 20) {
        setTimeout(callFocus, 100);
      }
    }
    setTimeout(callFocus, 40);
  }

  function openLineageDetailForSid(sid) {
    if (!sid) return;
    closeSessionViewer();
    setView("migration");
    setMgTab("ledger");
    try {
      var u = new URL(window.location.href);
      u.searchParams.set("view", "migration");
      u.searchParams.set("mtab", "ledger");
      u.searchParams.set("passport", sid);
      history.replaceState(null, "", u.pathname + u.search);
    } catch (e) {}
    openPassportDrawer(sid);
  }

  /* 预取相邻月份到本地缓存，翻月时先渲染缓存再请求完整数据（缓存键带账号隔离） */
  function prefetchCal(ym) {
    if (!ym) return;
    var uidAt = INS.uid || "";
    [shiftMonth(ym, -1), shiftMonth(ym, 1)].forEach(function (m) {
      var ckey = uidAt + ":" + m;
      if (!m || INS.calCache[ckey]) return;
      var q = "/api/insights/calendar?month=" + encodeURIComponent(m) + (uidAt ? "&uid=" + encodeURIComponent(uidAt) : "");
      req(q).then(function (c) {
        if (c && c.ok && c.month) INS.calCache[uidAt + ":" + c.month] = c;
      }).catch(function () {});
    });
  }

  /* 翻月只换月历视图（不联动整页范围）：单独拉该月数据 */
  function insLoadCal(ym) {
    if (!ym) return;
    var uidAt = INS.uid || "";
    var ckey = uidAt + ":" + ym;
    var seq = ++INS.calSeq;
    if (INS.calCache[ckey]) {
      INS.cal = INS.calCache[ckey];
      INS.calLoading = "";
      renderInsights();
      return;
    }
    INS.calLoading = ym;
    renderInsights();
    var q = "/api/insights/calendar?month=" + encodeURIComponent(ym) + (uidAt ? "&uid=" + encodeURIComponent(uidAt) : "");
    req(q).then(function (c) {
      if (c && c.ok && c.month) INS.calCache[uidAt + ":" + c.month] = c;
      if (uidAt !== (INS.uid || "") || INS.calMonth !== ym || seq !== INS.calSeq) return;
      INS.calLoading = "";
      if (c && c.ok && c.month) { INS.cal = c; prefetchCal(ym); }
      renderInsights();
    }).catch(function (e) {
      if (uidAt !== (INS.uid || "") || INS.calMonth !== ym || seq !== INS.calSeq) return;
      if (e && e.unauthorized) { handleUnauthorized(); return; }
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
    { key: "cached", name: "缓存命中", color: "var(--ins-c2)" },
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

  // 洞察页每日 Token 构成：输入 / 缓存 / 输出三段堆叠，带 Y 轴刻度网格与不重叠日期刻度
  function insStackSvg(daily, boxW) {
    var measured = (chartBoxSize($("#insChart")) || {}).w;
    var W = Math.max(320, Math.round(boxW || measured || 640)), H = 238;
    var pl = 52, pr = 12, pt = 22, pb = 28, base = H - pb, plot = base - pt;
    var rows = stackRows(daily);
    var n = rows.length;
    if (!n) return '<div class="empty">所选范围内没有模型请求。</div>';
    var max = Math.max.apply(null, rows.map(function (r) { return r.total; }).concat([1]));
    var step = axisStep(max), ymax = step * 4;
    var span = W - pl - pr, slot = span / n, bw = Math.max(4, Math.min(36, slot * 0.64));
    var ticks = pickTickIndices(n, span >= 450 ? 6 : 5);
    var valMarks = pickValueIndices(rows.map(function (r) { return r.total; }));
    var s = '<svg class="chart-svg ins-stack-svg" viewBox="0 0 ' + W + " " + H + '" preserveAspectRatio="xMidYMid meet" role="img" aria-label="每日 Token 构成">';
    for (var g = 1; g <= 4; g++) {
      var gy = base - (step * g / ymax) * plot;
      s += '<line x1="' + pl + '" y1="' + gy.toFixed(1) + '" x2="' + (W - pr) + '" y2="' + gy.toFixed(1) + '" stroke="var(--line-strong)" stroke-dasharray="4 4" stroke-width="1"/>';
      s += '<text x="' + (pl - 8) + '" y="' + (gy + 3.5).toFixed(1) + '" text-anchor="end" class="c-y">' + esc(fmtAxisVal(step * g)) + "</text>";
    }
    s += '<line x1="' + pl + '" y1="' + base + '" x2="' + (W - pr) + '" y2="' + base + '" stroke="var(--line-strong)" stroke-width="1"/>';
    rows.forEach(function (r, i) {
      var x = pl + slot * i + (slot - bw) / 2;
      var label = r.date.slice(5);
      var detail = label + " 当日明细\n新增输入：" + Math.round(r.fresh).toLocaleString("en-US") +
        "\n缓存命中：" + Math.round(r.cached).toLocaleString("en-US") +
        "\n输出：" + Math.round(r.output).toLocaleString("en-US") +
        "\n计费 Token 合计：" + Math.round(r.total).toLocaleString("en-US");
      if (r.total > 0) {
        var topSi = -1, si;
        for (si = 0; si < STACK_SEGMENTS.length; si++) { if (r[STACK_SEGMENTS[si].key] > 0) topSi = si; }
        var acc = 0;
        STACK_SEGMENTS.forEach(function (sg, sgi) {
          var v = r[sg.key];
          if (v <= 0) return;
          var y0 = base - (acc / ymax) * plot;
          acc += v;
          var y1 = base - (acc / ymax) * plot;
          var h = Math.max(0.8, y0 - y1);
          s += '<rect class="c-seg" x="' + x.toFixed(1) + '" y="' + (y0 - h).toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + h.toFixed(1) +
            '" rx="' + (sgi === topSi ? 3 : 0.8) + '" fill="' + sg.color + '"><title>' + esc(detail) + "</title></rect>";
        });
        if (valMarks[i]) {
          var ty = base - (r.total / ymax) * plot - 7;
          var tx = Math.max(pl + 16, Math.min(W - pr - 16, x + bw / 2));
          s += '<text x="' + tx.toFixed(1) + '" y="' + ty.toFixed(1) + '" text-anchor="middle" class="c-val">' + esc(compact(r.total)) + "</text>";
        }
      } else {
        s += '<rect x="' + x.toFixed(1) + '" y="' + (base - 2) + '" width="' + bw.toFixed(1) + '" height="2" rx="1" fill="var(--bar-zero)"><title>' + label + "：0</title></rect>";
      }
      if (ticks[i]) s += '<text x="' + (pl + slot * i + slot / 2).toFixed(1) + '" y="' + (base + 18) + '" text-anchor="middle" class="c-x">' + label + "</text>";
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

  function insCardHtml(c, opts) {
    opts = opts || {};
    var pickMode = !!opts.pickMode;
    var comp = Array.isArray(c.composition) ? c.composition : [];
    var fam = (pickMode || !INS.mergeDup || !INS._famByRep) ? null : INS._famByRep[String(c.id)];
    var famOpen = !!(fam && fam.dups.length && INS.expandedLids[fam.lid]);
    var win = c.ctx_window || 0;
    var ratio = win ? Math.min(1, c.ctx_tokens / win) : 0;
    var foot = [];
    foot.push('<span class="tag">缓存命中 ' + pct(c.cache_rate, 0) + "</span>");
    if (c.compactions) foot.push('<span class="tag warn">压缩 ' + c.compactions + " 次</span>");
    if (c.sub_agents) foot.push('<span class="tag">子代理 ' + c.sub_agents + "</span>");
    if (c.file_changes) foot.push('<span class="tag">文件改动 ' + c.file_changes + "</span>");
    if (c.errors) foot.push('<span class="tag warn">异常 ' + c.errors + "</span>");
    var detail = comp.map(function (it, i) {
      return '<div class="lg-row"><span class="lg-dot" style="background:' + COMP_COLORS[i % 7] + '"></span>' +
        '<span class="lg-name">' + esc(it.label) + '</span><span class="lg-share">' + pct(it.share) + '</span>' +
        '<span class="lg-val">' + compact(it.value) + "</span></div>";
    }).join("");
    var famCls = (pickMode ? "" : (c.__dupChild ? " ins-dup-child ins-fam-copy" : (famOpen ? " ins-fam-rep" : ""))) + (pickMode && opts.picked ? " is-picked" : "");
    return '<article class="ins-card' + famCls + '" data-ins-sid="' + esc(c.id) + '"' + (pickMode ? ' data-pick-uid="' + esc(c.uid || "") + '"' : "") + '>' +
      '<div class="ins-card-top"><div class="ins-card-title">' + esc(c.title) + "</div>" +
      (c.account ? '<em class="acct-tag">' + esc(c.account) + "</em>" : "") + "</div>" +
      '<div class="ins-card-meta">' + (fam && fam.dups.length && fam.ownerTag ? '<span class="tag ins-owner-tag">' + esc(fam.ownerTag) + "</span>" : (c.__dupChild ? '<span class="tag ins-copy-tag">副本 ' + (Number(c.__dupIdx) || 1) + "</span>" : "")) +
      (c.archived || c.status === "archived" ? '<span class="tag ins-archived-tag">已归档</span>' : "") +
      (c.workspace ? '<span class="tag">' + esc(c.workspace) + "</span>" : "") +
      (c.model ? "<span>" + esc(c.model) + "</span>" : "") +
      "<span>" + esc(relTime(c.last_ts)) + "</span>" +
      (c.status === "working" ? '<span class="chip">进行中</span>' : "") + "</div>" +
      '<div class="ins-card-body"><div class="ins-mini-ring">' + ringSvg(comp, 44, 8) + "</div>" +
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
      '<div class="ins-card-actions">' +
        '<div class="ins-actions-left">' +
          (pickMode
            ? '<button type="button" class="ins-pick-btn' + (opts.picked ? " is-on" : "") + '" data-wt-pick-sid="' + esc(c.id) + '" aria-pressed="' + (opts.picked ? "true" : "false") + '" title="' + (opts.picked ? "已勾选 · 再点一下取消" : "点一下勾选这条会话") + '" aria-label="' + (opts.picked ? "取消勾选" : "勾选这条会话") + '">' +
              '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.2 4.2L19 7"/></svg></button>'
            : '<button type="button" class="ins-more-btn" data-ins-menu="' + esc(c.id) + '" data-ins-uid="' + esc(c.uid || "") + '" aria-haspopup="menu" aria-expanded="false" title="更多操作：副本与来源、迁移、重命名" aria-label="更多操作">' +
              '<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.85"/><circle cx="12" cy="12" r="1.85"/><circle cx="19" cy="12" r="1.85"/></svg>' +
            '</button>') +
        '</div>' +
        '<div class="ins-actions-right">' +
          (!pickMode && fam && fam.dups.length ? '<button type="button" class="ins-view-btn ins-fam-toggle' + (famOpen ? " is-on" : "") + '" data-ins-toggle-family="' + esc(fam.lid) + '" aria-expanded="' + (famOpen ? "true" : "false") + '" title="' + (famOpen ? "收起已合并的同源副本" : ("展开另外 " + fam.dups.length + " 个同源副本查看")) + '">' + (famOpen ? "收起副本" : "展开副本") + "</button>" : "") +
          '<button type="button" class="ins-view-btn" data-ins-view="' + esc(c.id) + '" title="打开这个会话，可滚动阅读、目录跳转与关键词查找">查看会话</button>' +
        '</div>' +
      '</div>' +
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

  /* ---------- 会话分页栏（挂在 #insCards 滚动框外，只前端切片重绘） ---------- */
  function ensureInsPager() {
    var box = $("#insCards");
    if (!box || !box.parentNode) return null;
    var pager = $("#insPager");
    if (!pager) {
      pager = document.createElement("div");
      pager.id = "insPager";
      pager.className = "ins-pager";
      pager.hidden = true;
      box.parentNode.insertBefore(pager, box.nextSibling);
    } else if (pager.previousElementSibling !== box) {
      box.parentNode.insertBefore(pager, box.nextSibling);
    }
    if (!pager.__insBound) {
      pager.__insBound = true;
      pager.addEventListener("click", function (ev) {
        var t = ev.target;
        var b = t && t.closest ? t.closest("[data-ins-page]") : null;
        if (!b || !pager.contains(b) || b.disabled) return;
        var v = b.getAttribute("data-ins-page");
        var total = insPagedSource().length;
        var ps = Number(INS.pageSize) || 12;
        var tp = Math.max(1, Math.ceil(total / ps));
        var cur = Number(INS.page) || 1;
        var next = cur;
        if (v === "prev") next = Math.max(1, cur - 1);
        else if (v === "next") next = Math.min(tp, cur + 1);
        else {
          var n = parseInt(v, 10);
          if (n >= 1 && n <= tp) next = n;
        }
        // 手动翻页时记住当前聚焦 sid，避免后续重绘又被拉回聚焦页
        if (INS.sid) INS._autoPageSid = INS.sid;
        INS.page = next;
        renderInsights();
        var ib = $("#insCards");
        if (ib) ib.scrollTop = 0;
      });
    }
    return pager;
  }

  // 统一分页源：渲染、分页栏与翻页点击都从这里取同一个 paginateList（副本折叠后）
  function insPagedSource() {
    var cards = (INS.data && INS.data.sessions) || [];
    var famByRep = {}, paginateList = cards;
    if (INS.mergeDup) {
      var groupsByKey = {}, famOrder = [];
      cards.forEach(function (c) {
        var hasMk = c.merge_key !== undefined;
        var mk = hasMk ? String(c.merge_key || "") : "";
        if (hasMk && mk) {
          var mkKey = "mk:" + mk;
          if (!groupsByKey[mkKey]) { groupsByKey[mkKey] = []; famOrder.push({ key: mkKey, lid: mk }); }
          groupsByKey[mkKey].push(c);
          return;
        }
        if (!hasMk) {
          var lid = String(c.lid || "");
          if (lid) {
            var lgKey = "legacy:" + lid;
            if (!groupsByKey[lgKey]) { groupsByKey[lgKey] = []; famOrder.push({ key: lgKey, lid: lid }); }
            groupsByKey[lgKey].push(c);
            return;
          }
        }
        famOrder.push({ single: c });
      });
      paginateList = [];
      famOrder.forEach(function (item) {
        if (item.single) { paginateList.push(item.single); return; }
        var members = groupsByKey[item.key];
        var rep = null, mi;
        for (mi = 0; mi < members.length; mi++) { if (members[mi].merge_rep_sid && String(members[mi].id) === String(members[mi].merge_rep_sid)) { rep = members[mi]; break; } }
        if (!rep) for (mi = 0; mi < members.length; mi++) { if (members[mi].origin_sid && String(members[mi].id) === String(members[mi].origin_sid)) { rep = members[mi]; break; } }
        if (!rep) for (mi = 0; mi < members.length; mi++) { if (members[mi].is_owner) { rep = members[mi]; break; } }
        if (!rep) for (mi = 0; mi < members.length; mi++) { if (!members[mi].is_clone) { rep = members[mi]; break; } }
        if (!rep) rep = members[0];
        var dups = [];
        for (mi = 0; mi < members.length; mi++) if (String(members[mi].id) !== String(rep.id)) dups.push(members[mi]);
        var isOrigin = !!(rep && ((rep.origin_sid && String(rep.id) === String(rep.origin_sid)) || !rep.is_clone));
        var ownerTag = rep.merge_owner_label !== undefined ? String(rep.merge_owner_label || "") : (isOrigin ? "源本" : "代表会话");
        famByRep[String(rep.id)] = { lid: item.lid, dups: dups, isOrigin: isOrigin, ownerTag: ownerTag };
        paginateList.push(rep);
      });
    }
    INS._famByRep = famByRep;
    return paginateList;
  }

  function renderInsPager(total) {
    var pager = ensureInsPager();
    if (!pager) return;
    var ps = Number(INS.pageSize) || 12;
    if ([12, 24, 48].indexOf(ps) < 0) { ps = 12; INS.pageSize = 12; }
    if (!total || total < 0) {
      INS.page = 1;
      pager.hidden = true;
      if (pager.innerHTML) { pager.innerHTML = ""; pager.__lastHtml = ""; }
      enhanceSelectsIn(pager);
      return;
    }
    var totalPages = Math.max(1, Math.ceil(total / ps));
    var cur = Number(INS.page) || 1;
    cur = Math.max(1, Math.min(totalPages, cur));
    INS.page = cur;
    pager.hidden = false;

    var nums = [];
    if (totalPages <= 7) {
      for (var i = 1; i <= totalPages; i++) nums.push(i);
    } else {
      var seen = {};
      [1, totalPages].forEach(function (n) { seen[n] = true; });
      for (var p = cur - 2; p <= cur + 2; p++) if (p >= 1 && p <= totalPages) seen[p] = true;
      nums = Object.keys(seen).map(Number).sort(function (a, b) { return a - b; });
    }
    var pageBtns = "";
    for (var k = 0; k < nums.length; k++) {
      if (k > 0 && nums[k] - nums[k - 1] > 1) {
        if (nums[k] - nums[k - 1] === 2) {
          var mid = nums[k] - 1;
          pageBtns += '<button type="button" class="ins-pager-btn" data-ins-page="' + mid + '">' + mid + "</button>";
        } else {
          pageBtns += '<span class="ins-pager-ellipsis" aria-hidden="true">…</span>';
        }
      }
      var on = nums[k] === cur;
      pageBtns += '<button type="button" class="ins-pager-btn' + (on ? " is-on" : "") + '" data-ins-page="' + nums[k] + '"' +
        (on ? ' aria-current="page"' : "") + ">" + nums[k] + "</button>";
    }

    var selHtml = '<select class="select slim" id="insPageSize" aria-label="每页显示条数">' +
      [12, 24, 48].map(function (n) {
        return '<option value="' + n + '"' + (n === ps ? " selected" : "") + ">" + n + " 条/页</option>";
      }).join("") + "</select>";
    var partialTip = (INS.data && INS.data._sessionsPartial)
      ? '<small style="display:block;font-size:11px;font-weight:400">结果较多，仅加载前 5000 个会话，可缩小日期范围或加筛选</small>' : "";
    var html = '<span class="ins-pager-info">共 ' + total + " 个 · 第 " + cur + " / " + totalPages + " 页" + partialTip + "</span>" +
      '<div class="ins-pager-btns">' +
      '<button type="button" class="ins-pager-btn ins-pager-nav" data-ins-page="prev"' + (cur <= 1 ? " disabled" : "") + ">上一页</button>" +
      pageBtns +
      '<button type="button" class="ins-pager-btn ins-pager-nav" data-ins-page="next"' + (cur >= totalPages ? " disabled" : "") + ">下一页</button>" +
      '<span class="ins-pager-size">' + selHtml + "</span>" +
      "</div>";

    if (pager.__lastHtml !== html) {
      // 下拉弹层展开时先不重建 DOM，避免后台轮询把用户正在选的每页条数弹层关掉
      if (typeof CSEL !== "undefined" && CSEL.open && pager.contains(CSEL.open.sel)) return;
      var hadFocus = !!(pager.contains && pager.contains(document.activeElement));
      pager.innerHTML = html;
      pager.__lastHtml = html;
      enhanceSelectsIn(pager);
      if (hadFocus) {
        var nb = pager.querySelector(".csel-btn");
        if (nb && nb.focus) nb.focus();
      }
    } else {
      enhanceSelectsIn(pager);
    }
  }

  function renderInsights() {
    var d = INS.data;
    if (!d) return;
    applyInsTab();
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
    var stackOk = hasStackFields(daily);
    if (stackOk) {
      setHtmlIfChanged($("#insChart"), insStackSvg(daily));
      var sr = stackRows(daily);
      var sFresh = 0, sIn = 0, sOut = 0, sCache = 0, sTotal = 0;
      sr.forEach(function (x) { sFresh += x.fresh; sIn += x.input; sOut += x.output; sCache += x.cached; sTotal += x.total; });
      var cacheShare = sTotal > 0 ? sCache / sTotal : 0, outShare = sTotal > 0 ? sOut / sTotal : 0;
      var descText = "柱内自下而上为新增输入 / 缓存命中 / 输出，柱高为当日计费 Token 合计。" + bucketNote;
      var fullHint = descText + (sIn > 0 ? "范围内缓存命中占输入 " + pct(sCache / sIn, 1) + "（" + compact(sCache) + " / " + compact(sIn) + " 输入）。" : "");
      var hintEl = $("#insChartHint");
      hintEl.className = "hint hint-caps";
      hintEl.title = fullHint;
      hintEl.innerHTML = '<div class="hint-pill-row">' +
        '<span class="hint-pill">总计 <b>' + esc(compact(sTotal)) + "</b></span>" +
        '<span class="hint-pill">缓存命中 <b>' + esc(pct(cacheShare, 1)) + "</b></span>" +
        '<span class="hint-pill">输出 <b>' + esc(compact(sOut)) + "</b></span></div>" +
        '<div class="hint-desc" title="' + esc(fullHint) + '">' + esc(descText) + "</div>";
      var lgStackEl = $("#insLegendStack");
      if (lgStackEl) {
        var segSums = { fresh: sFresh, cached: sCache, output: sOut };
        lgStackEl.innerHTML = STACK_SEGMENTS.map(function (sg, idx) {
          return '<span class="legend lg-pill"><i class="lg seg-' + (idx === 0 ? "fresh" : (idx === 1 ? "cache" : "out")) +
            '" style="background:' + sg.color + '"></i><span>' + sg.name + '</span> <b class="lg-pill-pct">' +
            esc(pct(sTotal > 0 ? segSums[sg.key] / sTotal : 0, 1)) + "</b></span>";
        }).join("");
      }
    } else {
      setHtmlIfChanged($("#insChart"), insChartSvgLegacy(daily));
      var hintLegacy = $("#insChartHint");
      hintLegacy.className = "hint";
      hintLegacy.removeAttribute("title");
      hintLegacy.textContent = "按每次模型请求的发起日期归集；两根柱各自按自身最大值归一化，便于看趋势而非绝对比例。" + bucketNote;
    }
    var lgStack = $("#insLegendStack"), lgLegacy = $("#insLegendLegacy");
    if (lgStack) lgStack.hidden = !stackOk;
    if (lgLegacy) lgLegacy.hidden = stackOk;
    var cTitle = $("#insChartTitle");
    if (cTitle) cTitle.textContent = stackOk ? "Token 构成" : "用量分布";
    if (cTitle && cTitle.parentNode) cTitle.parentNode.classList.add("ins-chart-head");

    // 构成
    var comp = d.composition || [];
    setHtmlIfChanged($("#insRing"), ringSvg(comp, 158, 21, { value: compact(k.total), label: "计费 Token" }));
    setHtmlIfChanged($("#insCompLegend"), comp.map(function (it, i) {
      return '<div class="lg-row"><span class="lg-dot" style="background:' + COMP_COLORS[i % 7] + '"></span>' +
        '<span class="lg-name" title="' + esc(it.label) + '">' + esc(it.label) + '</span><span class="lg-share">' + pct(it.share) + "</span>" +
        '<span class="lg-val">' + compact(it.value) + "</span></div>";
    }).join(""));
    var ringWrap = $("#insRing"), compCard = ringWrap && ringWrap.closest ? ringWrap.closest(".card") : null;
    var compHintEl = compCard && compCard.querySelector(".ins-comp + .hint");
    if (compHintEl) { compHintEl.classList.add("comp-bottom-hint"); compHintEl.title = compHintEl.textContent; }
    var miss = Number(d.comp_missing_tokens || 0);
    $("#insCompNote").textContent = miss > 0 && k.total
      ? "覆盖 " + pct(1 - miss / k.total, 0)
      : "全量覆盖";

    // 热力图（压缩月历）：只展示 INS.calMonth 这一个月，翻月与整页范围解耦
    var cal = (INS.cal && INS.cal.month === INS.calMonth) ? INS.cal : null;
    if (!cal && d.calendar && d.calendar.month === INS.calMonth) cal = d.calendar;
    var heatEl = $("#insHeat"), heatAe = document.activeElement;
    // 年份下拉聚焦时不重建月历 DOM，避免后台刷新销毁展开的下拉
    if (!(heatEl && heatAe && heatEl.contains(heatAe) && heatAe.tagName === "SELECT")) {
      setHtmlIfChanged(heatEl, renderCalendar(cal));
    }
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
    setHtmlIfChanged($("#insSkills"), tallyHtml(t.skills, "skill", INS.skill, INS.more.skill));
    setHtmlIfChanged($("#insTools"), tallyHtml(t.tools, "tool", INS.tool, INS.more.tool));
    setHtmlIfChanged($("#insCmds"), tallyHtml(t.cmds, "cmd", INS.cmd, INS.more.cmd));
    $("#insSkillCount").textContent = (tt.skills != null ? tt.skills : (t.skills || []).length) + " 个技能";
    $("#insToolCount").textContent = (tt.tools != null ? tt.tools : (t.tools || []).length) + " 个工具";
    $("#insCmdCount").textContent = (tt.cmds != null ? tt.cmds : (t.cmds || []).length) + " 个程序";
    syncMoreBtn("skill", (t.skills || []).length, tt.skills);
    syncMoreBtn("tool", (t.tools || []).length, tt.tools);
    syncMoreBtn("cmd", (t.cmds || []).length, tt.cmds);

    // 会话卡片（按页切片后再渲染；聚焦会话自动落到所在页；分页源与分页栏/翻页点击共用 insPagedSource）
    var cards = d.sessions || [];
    var paginateList = insPagedSource();
    var famByRep = INS._famByRep || {};
    var scEl = $("#insSessCount");
    if (scEl) {
      scEl.textContent = paginateList.length + " 个";
      scEl.title = (d.sessions_total && d.sessions_total > paginateList.length) ? ("含副本合并，原始匹配 " + d.sessions_total + " 个会话") : "";
    }
    var box = $("#insCards");
    var pageSize = Number(INS.pageSize) || 12;
    if ([12, 24, 48].indexOf(pageSize) < 0) pageSize = 12;

    if (cards.length) {
      var focusKey = INS.focus || (INS.sid && INS._autoPageSid !== INS.sid ? INS.sid : "");
      if (focusKey) {
        var fIdx = -1, fj;
        for (fj = 0; fj < paginateList.length; fj++) {
          var pc = paginateList[fj];
          if (String(pc.id) === String(focusKey)) { fIdx = fj; break; }
          var fmeta = famByRep[String(pc.id)];
          if (fmeta && fmeta.dups.some(function (dc) { return String(dc.id) === String(focusKey); })) {
            // 聚焦目标是副本：自动展开该组，保证聚焦卡在本页可见
            INS.expandedLids[fmeta.lid] = true;
            fIdx = fj; break;
          }
        }
        if (fIdx < 0) { for (var fj2 = 0; fj2 < paginateList.length; fj2++) { if (paginateList[fj2].focus) { fIdx = fj2; break; } } }
        if (fIdx >= 0) {
          INS.page = Math.floor(fIdx / pageSize) + 1;
          INS._autoPageSid = focusKey;
        }
      }
    }
    renderInsPager(paginateList.length);
    var slice = paginateList.slice((INS.page - 1) * pageSize, INS.page * pageSize);
    var renderSlice = [];
    slice.forEach(function (c) {
      renderSlice.push(c);
      var fm = INS.mergeDup ? famByRep[String(c.id)] : null;
      if (fm && INS.expandedLids[fm.lid]) {
        fm.dups.forEach(function (dc, di) { renderSlice.push(Object.assign({}, dc, { __dupChild: true, __dupIdx: di + 1 })); });
      }
    });
    if (!cards.length) {
      setHtmlIfChanged(box, "");
      var empEl = $("#insEmpty");
      if (empEl) {
        empEl.textContent = INS.hideArchived !== false ? "所选范围内没有匹配的未归档会话（归档会话已隐藏）。" : "所选范围内没有匹配的会话。";
        empEl.hidden = false;
      }
    } else {
      $("#insEmpty").hidden = true;
      if (INS.group) {
        var fullGroups = {}, groups = {}, order = [];
        cards.forEach(function (c) {
          var g0 = c.workspace || "未记录工作区";
          (fullGroups[g0] = fullGroups[g0] || []).push(c);
        });
        renderSlice.forEach(function (c) {
          var g = c.workspace || "未记录工作区";
          if (!groups[g]) { groups[g] = []; order.push(g); }
          groups[g].push(c);
        });
        setHtmlIfChanged(box, order.map(function (g) {
          var cnt = fullGroups[g] ? fullGroups[g].length : groups[g].length;
          var label = esc(g) + " · " + cnt + " 个会话" + (groups[g].length !== cnt ? "（本页 " + groups[g].length + " 个）" : "");
          return '<div class="ins-group-title">' + label + "</div>" +
            groups[g].map(insCardHtml).join("");
        }).join(""));
      } else {
        setHtmlIfChanged(box, renderSlice.map(insCardHtml).join(""));
      }
      // 恢复上次展开的会话与紫环：重绘不把用户手动展开/聚焦的视觉状态冲掉（hlSid 仅前端展示，不触发后端定位）
      if (INS.openSids || INS.hlSid) {
        var openCards = box.querySelectorAll(".ins-card");
        for (var oi = 0; oi < openCards.length; oi++) {
          var osid = String(openCards[oi].getAttribute("data-ins-sid") || "");
          if (!osid) continue;
          if (INS.openSids && INS.openSids[osid]) openCards[oi].classList.add("open");
          if (INS.hlSid && osid === String(INS.hlSid)) openCards[oi].classList.add("focus");
        }
      }
      if (INS.focus) {
        var want = String(INS.focus), target = null, allCards = box.querySelectorAll(".ins-card");
        for (var fi = 0; fi < allCards.length; fi++) {
          if (String(allCards[fi].getAttribute("data-ins-sid")) === want) { target = allCards[fi]; break; }
        }
        if (target) {
          // 清掉旧卡的紫环，保证同一时刻只有定位目标一颗紫环
          for (var fo = 0; fo < allCards.length; fo++) allCards[fo].classList.remove("focus");
          target.classList.add("open", "focus");
          INS.openSids[want] = true;
          INS.hlSid = want;
          // 后端定位参数用完即清：后续翻页 / 切回页面 / 20 秒轮询不再带 sid 请求，也不再豁免归档隐藏
          INS.sid = "";
          clearInsUrlSid();
          // 先在 #insCards 内滚动框里把聚焦卡露出来，再视情况滚动外层窗口
          var br = box.getBoundingClientRect(), tr = target.getBoundingClientRect();
          if (tr.top < br.top + 6 || tr.bottom > br.bottom - 6) {
            box.scrollTop = Math.max(0, box.scrollTop + (tr.top - br.top) - Math.max(0, (br.height - tr.height) / 2));
          }
          var vr = target.getBoundingClientRect();
          if ((vr.top < 64 || vr.bottom > window.innerHeight) && target.scrollIntoView) {
            target.scrollIntoView({ block: "center", behavior: "auto" });
          }
          INS.focus = "";
        } else if (!INS.pending) {
          showToast("没能在这个范围内找到该会话，可放宽时间范围后再试。", "info");
          INS.focus = "";
          INS.sid = "";
          INS.hlSid = "";
          clearInsUrlSid();
        }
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
    clearTimeout(insSaveView._t);
    insSaveView._t = setTimeout(function () {
      try {
        var open = [];
        Object.keys(INS.openSids || {}).forEach(function (k) { if (INS.openSids[k]) open.push(k); });
        if (open.length > 60) open = open.slice(-60);
        localStorage.setItem(INS_VIEW_KEY, JSON.stringify({
          sort: INS.sort || "recent", group: !!INS.group, mergeDup: INS.mergeDup !== false,
          hideArchived: INS.hideArchived !== false, search: INS.search || "",
          skill: INS.skill || "", tool: INS.tool || "", cmd: INS.cmd || "", uid: INS.uid || "",
          day: INS.day || "", calMonth: INS.calMonth || "", more: INS.more || {},
          open: open, scrollY: Math.round(window.scrollY || 0), ts: Date.now()
        }));
      } catch (e) {}
    }, 500);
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
    if (v.mergeDup === false) INS.mergeDup = false;
    if (v.hideArchived === false) INS.hideArchived = false;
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
    p.set("merge", INS.msgMerge !== false ? "1" : "0");
    p.set("hide_archived", INS.msgHideArchived !== false ? "1" : "0");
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

  function msgMatchesHtml(sid, matches, terms) {
    return (matches || []).map(function (m) {
      return '<button type="button" class="msg-res-hit" data-msg-open="' + esc(sid) + '" data-msg-idx="' + m.idx + '" title="在「查看会话」中定位到这条消息">' +
        '<div class="msg-res-hit-meta"><span>' + (m.role === "user" ? "我" : "助手") + "</span><span>" + esc(fmtMsgTs(m.ts)) + "</span></div>" +
        '<div class="msg-res-snip">' + hlTerms(m.snippet || "", terms) + "</div></button>";
    }).join("");
  }

  function renderMsgResults(d) {
    var box = $("#insMsgResults");
    if (!box) return;
    box.hidden = false;
    var terms = d.terms || [];
    var idx = d.index || {};
    var mergedOn = !!d.merge_dup;
    var countTxt = mergedOn
      ? " 条 · 原始命中 " + (d.sessions_total || 0) + " 个会话，合并为 " + (d.merged_sessions_total || 0) + " 组"
      : " 条，涉及 " + (d.sessions_total || 0) + " 个会话";
    var stateBits = [];
    if (idx.running) stateBits.push("索引后台更新中，结果稍后可能补齐…");
    else {
      if (mergedOn) stateBits.push("已开启合并相同对话（源本优先）");
      if (d.hide_archived) stateBits.push("已隐藏归档会话");
    }
    var head = '<div class="msg-res-head-line"><span>「' + esc(d.query) + "」命中 " + (d.total_hits || 0) + countTxt +
      (d.truncated ? "（命中较多，仅按最近 4000 条聚合）" : "") + "</span>" +
      "<span>" + esc(stateBits.join(" · ")) + "</span></div>";
    var list = d.sessions || [];
    if (!list.length) {
      var empty = d.hide_archived ? "没有找到未归档会话包含这些关键词（已隐藏归档会话，取消勾选可重试）。" : "没有找到包含这些关键词的对话。";
      if (idx.running) empty = "全文索引正在后台建立（" + (idx.done || 0) + "/" + (idx.total || 0) + "），完成后会自动刷新…";
      box.innerHTML = head + '<div class="msg-res-empty">' + esc(empty) + "</div>";
      return;
    }
    box.innerHTML = head + list.map(function (s) {
      var key = String(s.id || "");
      var copies = s.copies || [];
      var copyCount = Number(s.copy_count || copies.length || 0);
      var expanded = !!INS.msgExpanded[key];
      var hits = msgMatchesHtml(s.id, s.matches, terms);
      var shown = (s.matches || []).length;
      var more = s.hits > shown ? '<div class="msg-res-more">共命中 ' + s.hits + " 条，仅展示最近 " + shown + " 条；点「查看会话」可在会话内查找全部。</div>" : "";
      var toggleBtn = copyCount > 0
        ? '<button type="button" class="btn small ghost ins-fam-toggle msg-copies-btn' + (expanded ? " is-on" : "") + '" data-msg-copies="' + esc(key) + '" aria-expanded="' + (expanded ? "true" : "false") + '">' +
          (expanded ? "收起副本" : ("展开 " + copyCount + " 个副本")) + "</button>"
        : "";
      var ownerBadge = copyCount > 0
        ? '<span class="msg-owner-badge" title="合并组代表：优先显示源本（原始来源）">' + esc(s.group_label || (s.is_owner ? "源本" : "合并代表")) + "</span>"
        : "";
      var copiesHtml = "";
      if (copyCount > 0 && expanded) {
        var itemsHtml = copies.map(function (c, ci) {
          var cm = msgMatchesHtml(c.id, c.matches, terms);
          return '<div class="msg-copy-item is-fam-copy">' +
            '<div class="msg-copy-head">' +
            '<span class="msg-copy-label">副本 ' + (ci + 1) + "</span>" +
            (c.account ? "<em>" + esc(c.account) + "</em>" : "") +
            (c.archived ? '<span class="tag ins-archived-tag">已归档</span>' : "") +
            (c.workspace ? '<span class="tag">' + esc(c.workspace) + "</span>" : "") +
            '<span class="tag">命中 ' + (c.hits || 0) + "</span>" +
            '<button type="button" class="ins-view-btn" data-msg-view="' + esc(c.id) + '">查看此副本</button></div>' +
            (cm || '<div class="msg-res-more">该副本在这些片段中没有独立差异；点「查看此副本」可查看完整内容。</div>') +
            "</div>";
        }).join("");
        copiesHtml = '<div class="msg-copies">' + itemsHtml + "</div>";
      }
      return '<div class="msg-res' + (expanded && copyCount > 0 ? " is-fam-rep" : "") + '">' +
        '<div class="msg-res-title"><span>' + hlTerms(s.title || "(无标题)", terms) + "</span>" + ownerBadge +
        (s.archived ? '<span class="tag ins-archived-tag">已归档</span>' : "") +
        (s.account ? "<em>" + esc(s.account) + "</em>" : "") +
        (s.workspace ? '<span class="tag">' + esc(s.workspace) + "</span>" : "") +
        '<span class="tag">命中 ' + s.hits + "</span>" + toggleBtn +
        '<button type="button" class="ins-view-btn" data-msg-view="' + esc(s.id) + '">查看会话</button></div>' +
        hits + more + copiesHtml + "</div>";
    }).join("");
  }

  /* 对话检索面板：胶囊按钮展开 / 收起 */
  function toggleMsgSearch(force) {
    var panel = $("#msgSearchPanel"), btn = $("#insMsgToggle");
    if (!panel) return;
    var show = typeof force === "boolean" ? force : panel.hidden;
    panel.hidden = !show;
    if (btn) {
      btn.classList.toggle("is-on", show);
      btn.setAttribute("aria-expanded", show ? "true" : "false");
    }
    if (show) {
      var inp = $("#insMsgSearch");
      if (inp) setTimeout(function () { try { inp.focus(); } catch (e) {} }, 0);
    }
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
      "范围：" + insRangeDesc() + "；账号：" + insAccountDesc() + "\n" +
      "状态筛选：" + (INS.msgHideArchived !== false ? "隐藏归档会话（默认行为）" : "包含归档会话（请加 --include-archived）") + "；已删除会话默认排除（如确需查找可加 --include-deleted）\n\n" +
      "请这样做：\n" +
      "1. 先运行 search 子命令检索（可换几组同义关键词；想放宽时加 --any 表示任一命中；限定日期用 --days 或 --start/--end，限定账号用 --account；--include-archived/--include-deleted 按上面的状态筛选决定是否加）。\n" +
      "2. 命中疑似相关后，用 --sid 读取该会话完整内容再确认，不要只凭片段下结论。\n" +
      "3. 最后按会话汇总：标题、账号、时间、相关要点（附原话短引），并列出你实际用过的关键词。";
  }

  /* ---------- 查看会话弹窗 ---------- */
  var SESS = { id: "", data: null, seq: 0, term: "", marks: [], textEls: [], markIdx: -1, flashTimer: null, findTimer: null };

  function sessMsgHtml(m) {
    return '<div class="sess-msg role-' + (m.role === "user" ? "user" : "assistant") + '" id="sess-m-' + m.idx + '">' +
      '<div class="sess-msg-head"><b>' + (m.role === "user" ? "我" : "助手") + "</b><span>" + esc(fmtMsgTs(m.ts)) + "</span></div>" +
      '<div class="sess-msg-text">' + esc(m.text || "") + "</div></div>";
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
    SESS.textEls = [];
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
      SESS.textEls = [];
      SESS.marks = [];
      SESS.markIdx = -1;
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
    box.innerHTML = msgs.map(function (m) { return sessMsgHtml(m); }).join("");
    SESS.textEls = $$(".sess-msg-text", box);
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

  // 会话内查找：消息 DOM 只构建一次，这里仅对已渲染的 .sess-msg-text 做纯文本区间切分替换（不解析 HTML）
  function applySessFind(term) {
    var d = SESS.data;
    if (!d) return;
    var box = $("#sessMsgs");
    if (!box) return;
    var t = String(term || "").trim();
    var msgs = d.messages || [];
    var els = (SESS.textEls && SESS.textEls.length === msgs.length) ? SESS.textEls : $$(".sess-msg-text", box);
    var terms = t ? t.split(/\s+/).filter(function (x) { return x; }) : [];
    var re = terms.length ? new RegExp(terms.map(hlEscapeReg).join("|"), "ig") : null;
    var allMarks = [];
    for (var i = 0; i < msgs.length; i++) {
      var tx = els[i];
      if (!tx) continue;
      if (tx.__sessTerm !== t) {
        var raw = String(msgs[i].text || "");
        var mks = [];
        if (!re) {
          tx.textContent = raw;
        } else {
          re.lastIndex = 0;
          var frag = document.createDocumentFragment();
          var last = 0, m, guard = 0;
          while ((m = re.exec(raw)) !== null && guard < 5000) {
            guard++;
            if (!m[0]) { re.lastIndex++; continue; }
            if (m.index > last) frag.appendChild(document.createTextNode(raw.slice(last, m.index)));
            var mk = document.createElement("mark");
            mk.className = "sess-mark";
            mk.textContent = m[0];
            frag.appendChild(mk);
            mks.push(mk);
            last = m.index + m[0].length;
          }
          if (last < raw.length) frag.appendChild(document.createTextNode(raw.slice(last)));
          tx.textContent = "";
          tx.appendChild(frag);
        }
        tx.__sessTerm = t;
        tx.__sessMarks = mks;
      }
      var curMks = tx.__sessMarks || [];
      for (var k = 0; k < curMks.length; k++) allMarks.push(curMks[k]);
    }
    SESS.term = t;
    SESS.marks = allMarks;
    SESS.markIdx = -1;
    if (!allMarks.length) {
      $("#sessFindCount").textContent = "0 / 0";
      return;
    }
    // 输入匹配只标记首个命中不自动长滚；点上一个/下一个或按 Enter 才平滑跳转
    gotoSessMark(0, true);
  }

  function gotoSessMark(i, noScroll) {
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
    if (box && !noScroll) {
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
    INS.page = 1;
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
    INS.page = 1;
    insSaveRange();
    loadInsights();
  }

  /* 翻月：只换月历视图，不改整页范围（范围要改用提示条上的「把范围切到该月」） */
  function insGotoMonth(ym) {
    if (!ym) return;
    INS.calMonth = ym;
    INS.calPick = false;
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
    INS.page = 1;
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
    INS.page = 1;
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
      hideErrBar(); // loadInsights 统一由底层 setView 触发，避免双层重复请求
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
    var insMig = t.closest("[data-ins-migrate]");
    if (insMig) {
      ev.stopPropagation();
      openInMigration(insMig.getAttribute("data-ins-migrate"), insMig.getAttribute("data-ins-uid") || "");
      return;
    }
    var insLin = t.closest("[data-ins-lineage]");
    if (insLin) {
      ev.stopPropagation();
      openLineageDetailForSid(insLin.getAttribute("data-ins-lineage"));
      return;
    }
    var insView = t.closest("[data-ins-view]");
    if (insView) { ev.stopPropagation(); openSessionViewer(insView.getAttribute("data-ins-view")); return; }
    var msgCopiesBtn = t.closest("[data-msg-copies]");
    if (msgCopiesBtn) {
      var mkKey = msgCopiesBtn.getAttribute("data-msg-copies") || "";
      if (mkKey) {
        if (INS.msgExpanded[mkKey]) delete INS.msgExpanded[mkKey];
        else INS.msgExpanded[mkKey] = true;
      }
      if (INS.msgData) renderMsgResults(INS.msgData);
      return;
    }
    var msgOpen = t.closest("[data-msg-open]");
    if (msgOpen) {
      var midx = msgOpen.getAttribute("data-msg-idx");
      openSessionViewer(msgOpen.getAttribute("data-msg-open"), { idx: midx === null ? null : Number(midx), term: INS.msgQuery || "" });
      return;
    }
    var msgView = t.closest("[data-msg-view]");
    if (msgView) { openSessionViewer(msgView.getAttribute("data-msg-view"), { term: "" }); return; }
    if (t.closest("#insMsgToggle")) { toggleMsgSearch(); return; }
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
      INS.page = 1;
      if (INS.tab !== "sessions") setInsTab("sessions");
      loadInsights();
      return;
    }
    var famToggle = t.closest("[data-ins-toggle-family]");
    if (famToggle) {
      var flid = famToggle.getAttribute("data-ins-toggle-family") || "";
      if (flid) {
        if (INS.expandedLids[flid]) delete INS.expandedLids[flid];
        else INS.expandedLids[flid] = true;
        renderInsights();
      }
      return;
    }

    if (t.closest("[data-wt-pick-modal]")) return;
    var card = t.closest(".ins-card");
    if (card) {
      if (t.closest(".ins-prompt") || t.closest(".ins-card-actions")) return;
      card.classList.toggle("open");
      var csid = String(card.getAttribute("data-ins-sid") || "");
      if (csid) {
        // 手动展开/收起只维护视觉态（openSids / hlSid），绝不写后端定位参数 INS.sid
        if (card.classList.contains("open")) {
          INS.openSids[csid] = true;
          INS.hlSid = csid;
        } else {
          delete INS.openSids[csid];
          if (INS.hlSid === csid) INS.hlSid = "";
        }
        var boxC = $("#insCards");
        if (boxC) {
          var olds = boxC.querySelectorAll(".ins-card.focus");
          for (var oi = 0; oi < olds.length; oi++) if (olds[oi] !== card) olds[oi].classList.remove("focus");
        }
        if (card.classList.contains("open")) card.classList.add("focus");
        else card.classList.remove("focus");
        INS.focus = "";
        INS._autoPageSid = csid;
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
    if (t.id === "insScope") {
      INS.uid = t.value || ""; INS.sid = "";
      INS.calCache = {}; INS.calSeq = (INS.calSeq || 0) + 1; INS.calLoading = ""; INS.cal = null;
      if (INS.data) INS.data.calendar = null;
      INS.page = 1; loadInsights();
    }
    else if (t.id === "insSort") { INS.sort = t.value || "recent"; INS.page = 1; loadInsights(); }
    else if (t.id === "insGroup") { INS.group = !!t.checked; INS.page = 1; renderInsights(); }
    else if (t.id === "insMergeDup") { INS.mergeDup = !!t.checked; INS.page = 1; insSaveView(); renderInsights(); }
    else if (t.id === "insHideArchived") {
      INS.hideArchived = !!t.checked;
      INS.sid = ""; INS.focus = ""; INS._autoPageSid = "";
      INS.page = 1; insSaveView(); loadInsights();
    }
    else if (t.id === "insPageSize") {
      var psv = Number(t.value) || 12;
      INS.pageSize = [12, 24, 48].indexOf(psv) >= 0 ? psv : 12;
      INS.page = 1;
      if (INS.sid) INS._autoPageSid = INS.sid;
      renderInsights();
    }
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
        INS.page = 1;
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
    var im = $("#insMsgMerge");
    if (im) {
      try {
        if (localStorage.getItem("wbt-ins-msg-merge") === "0") INS.msgMerge = false;
      } catch (e) {}
      im.checked = INS.msgMerge !== false;
      im.addEventListener("change", function () {
        INS.msgMerge = !!im.checked;
        INS.msgExpanded = {};
        try { localStorage.setItem("wbt-ins-msg-merge", INS.msgMerge ? "1" : "0"); } catch (e) {}
        var qv = (INS.msgQuery || ($("#insMsgSearch") && $("#insMsgSearch").value) || "").trim();
        if (qv) { INS.msgRetryN = 0; runMsgSearch(); }
      });
    }
    var iha = $("#insMsgHideArchived");
    if (iha) {
      try {
        if (localStorage.getItem("wbt-ins-msg-hide-archived") === "0") INS.msgHideArchived = false;
      } catch (e) {}
      iha.checked = INS.msgHideArchived !== false;
      iha.addEventListener("change", function () {
        INS.msgHideArchived = !!iha.checked;
        INS.msgExpanded = {};
        try { localStorage.setItem("wbt-ins-msg-hide-archived", INS.msgHideArchived ? "1" : "0"); } catch (e) {}
        var qv2 = (INS.msgQuery || ($("#insMsgSearch") && $("#insMsgSearch").value) || "").trim();
        if (qv2) { INS.msgRetryN = 0; runMsgSearch(); }
      });
    }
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
      if (q.get("ins_merge") === "0") INS.mergeDup = false;
      if (q.get("ins_hide_archived") === "0") INS.hideArchived = false;
      else if (q.get("ins_hide_archived") === "1") INS.hideArchived = true;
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
      var md = $("#insMergeDup");
      if (md) md.checked = INS.mergeDup !== false;
      var ha = $("#insHideArchived");
      if (ha) ha.checked = INS.hideArchived !== false;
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

    var mgTabBtn = target.closest("[data-mgtab]");
    if (mgTabBtn) { setView("migration"); setMgTab(mgTabBtn.getAttribute("data-mgtab")); return; }
    var insTabBtn = target.closest("[data-instab]");
    if (insTabBtn) { setView("insights"); setInsTab(insTabBtn.getAttribute("data-instab")); return; }
    var wbModeBtn = target.closest("[data-wbmode]");
    if (wbModeBtn) {
      MG.mode = wbModeBtn.getAttribute("data-wbmode") === "move" ? "move" : "copy";
      MG._prefsModeTouched = true;
      touchDraft(); syncWbStaticControls(); schedulePrecheck(40); renderPrecheck(); return;
    }
    var wbFilterBtn = target.closest("[data-wbfilter]");
    if (wbFilterBtn) { MG.filter = wbFilterBtn.getAttribute("data-wbfilter") || "all"; MG._prefsFilterTouched = true; renderSessions(); return; }
    var confBtn = target.closest("[data-mgconf]");
    if (confBtn) {
      var cf = confBtn.getAttribute("data-mgconf");
      if (cf === "sametitle") { MG.sameTitleOnly = !MG.sameTitleOnly; if (MG.sameTitleOnly) MG.confFilter = "all"; }
      else { MG.sameTitleOnly = false; MG.confFilter = cf || "all"; }
      renderLedger(); return;
    }
    var hfBtn = target.closest("[data-mghfilter]");
    if (hfBtn) { MG.histFilter = hfBtn.getAttribute("data-mghfilter") || "all"; renderHistory(); return; }

    var viewBtn = target.closest("[data-view]");
    if (viewBtn && !viewBtn.hasAttribute("data-act")) {
      var mgt = viewBtn.getAttribute("data-mg-tab");
      if (mgt) MG.tab = mgt;
      setView(viewBtn.getAttribute("data-view"));
      return;
    }
    var btn = target.closest("[data-act]");
    if (!btn) return;
    var act = btn.getAttribute("data-act"), name = btn.getAttribute("data-name") || "";

    if (act === "refresh") {
      if (state.view === "migration") {
        if (MG.tab === "ledger") { MG.overviewLoading = false; loadOverview(true); }
        else if (MG.tab === "groups") { MG.groupsLoaded = false; loadGroups(true); }
        else if (MG.tab === "history") { MG.batches = null; loadBatches(true); }
        else if (state.fromUid) loadSessions(state.fromUid, true);
      }
      loadState({ force: true, refresh: true });
      return;
    }
    if (act.indexOf("mg_") === 0 || act === "sess_invert" || act === "sess_clear" || act.indexOf("relay_pick_") === 0 || act === "relay_go_groups") {
      handleMgClick(act, btn, ev);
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
    if (act === "add_account") { startAddAccount(); return; }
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
    if (act === "share_inherit_for") {
      var inhUid = btn.getAttribute("data-uid") || "";
      if (window.WBTSharePanel && typeof window.WBTSharePanel.openInherit === "function") window.WBTSharePanel.openInherit([inhUid]);
      return;
    }
    if (act === "switch") {
      switchAccountFlow(name);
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
    if (act === "rollback") {
      uiConfirm("撤销最近一次可撤销的迁移？建议先在「历史与恢复」查看逐条计划。\n确定直接撤销最近一批？", "撤销", { danger: true }).then(function (ok) {
        if (ok) doAction({ action: "rollback" }, "正在撤销…", function () { MG.batches = null; loadBatches(false); });
      });
      return;
    }
    if (act === "relay") {
      runRelayFlow();
      return;
    }
    if (act === "relay_auto") {
      var on = !!($("#autoRelay") || {}).checked;
      var th2 = Number(($("#autoThreshold") || {}).value), ev2 = Number(($("#autoEvery") || {}).value);
      var p2 = { action: "relay_auto", enable: on, threshold: isFinite(th2) ? th2 : null, every: isFinite(ev2) ? ev2 : null };
      var refreshRelay = function () { loadState({ force: true }); };
      if (on) {
        uiConfirm(
          "开启自动值守：\n\n" +
          "• 开启后不会立刻切换：约 1 分钟后才开始第一次检查，后悔可直接关掉。\n" +
          "• 当前登录账号余额 ≤ " + (isFinite(th2) ? th2 : 30) + " 分时，自动把全部本地对话移交给余额高于阈值的下一个绑定账号，然后切换重启 WorkBuddy。\n" +
          "• 叠加开启「积分接力时带上」的分组；遇到分组「先暂停问我」冲突会安全跳过本次，不硬搬。\n\n" +
          "确认开启并保存？",
          "开启自动值守", { danger: true }
        ).then(function (ok) {
          if (ok) doAction(p2, "正在保存自动接力设置…", refreshRelay);
        });
      } else {
        doAction(p2, "正在保存自动接力设置…", refreshRelay);
      }
      return;
    }
  });

  document.addEventListener("change", function (ev) {
    var t = ev.target;
    if (!t) return;
    if (handleMgChange(t)) return;
    if (t.id === "scopeSel") {
      state.scope = t.value || "all";
      try { localStorage.setItem("wbt-scope", state.scope); } catch (e) {}
      if (state.data) render(state.data);
    }
  });

  document.addEventListener("input", function (ev) {
    var t = ev.target;
    if (!t) return;
    if (t.id === "wbSearch") {
      MG.query = t.value || ""; state.query = MG.query;
      clearTimeout(MG.searchTimer);
      MG.searchTimer = setTimeout(function () { renderSessions(); }, 100);
    } else if (t.id === "ledgerSearch") {
      MG.ledgerQuery = t.value || ""; renderLedgerList();
    } else if (t.id === "histSearch") {
      MG.histQuery = t.value || ""; renderHistoryList();
    } else if (t.id === "gaSearch") {
      MG.addQuery = t.value || ""; renderAddMemberList();
    } else if (t.id === "geName") {
      if (MG.gDraft) { MG.gDraft.name = t.value; markGroupDirty(); }
    } else if (t.hasAttribute("data-ge-filter")) {
      if (MG.gDraft) { MG.gDraft.filter = MG.gDraft.filter || {}; MG.gDraft.filter[t.getAttribute("data-ge-filter")] = t.value; markGroupDirty(); }
    }
  });

  (function () {
    var mx = $("#mgModalX"), mm = $("#mgModal"), dc = $("#mgDrawerClose"), dm = $("#mgDrawerMask");
    if (mx) mx.addEventListener("click", function () { closeMgModal(true); });
    if (mm) mm.addEventListener("click", function (e) { if (e.target === mm) closeMgModal(true); });
    if (dc) dc.addEventListener("click", closePassportDrawer);
    if (dm) dm.addEventListener("click", function (e) { if (e.target === dm) closePassportDrawer(); });
    document.addEventListener("keydown", function (e) {
      if (e.key !== "Escape" && e.key !== "Esc") return;
      if (CSEL.open) { e.preventDefault(); e.stopImmediatePropagation(); cselClose(); return; }
      if (mm && mm.classList.contains("show")) {
        e.preventDefault(); e.stopImmediatePropagation(); closeMgModal(true); return;
      }
      var mc = $("#modalMask"), lg = $("#loginMask"), ss = $("#sessMask");
      if ((mc && mc.classList.contains("show")) || (lg && lg.classList.contains("show")) || (ss && ss.classList.contains("show"))) return;
      if (dm && !dm.hidden) { e.preventDefault(); e.stopImmediatePropagation(); closePassportDrawer(); }
    }, true);
  })();

  /* ---------- 主题（白天 light / 黑夜 dark / 跟随系统 system，全页唯一控制器） ---------- */
  var THEME_CTRL = (function () {
    var root = document.documentElement, key = "wbt-theme";
    var mq = window.matchMedia("(prefers-color-scheme: dark)");
    var saved = null, forced = null;
    try { saved = localStorage.getItem(key); } catch (e) {}
    try { forced = new URLSearchParams(window.location.search).get("theme"); } catch (e) {}
    if (forced !== "dark" && forced !== "light") forced = null;
    function normMode(m) { return m === "light" || m === "dark" || m === "system" ? m : "system"; }
    var mode = normMode(saved);
    var listeners = [];
    function resolve(m) { var v = m || mode; return v === "system" ? (mq.matches ? "dark" : "light") : v; }
    function applyResolved() {
      var t = forced || resolve(mode);
      root.setAttribute("data-theme", t);
      var btn = $("#themeToggle");
      if (btn) {
        var lbl = mode === "system" ? ("跟随系统（当前" + (t === "dark" ? "黑夜" : "白天") + "）") : (mode === "dark" ? "黑夜" : "白天");
        btn.setAttribute("title", "当前主题：" + lbl + "，点击切换深浅色");
        btn.setAttribute("aria-label", "当前主题：" + lbl + "，点击切换深浅色");
      }
    }
    function notify() {
      var snap = api.getState();
      listeners.slice().forEach(function (fn) { try { fn(snap); } catch (e) {} });
    }
    function setMode(m, opts) {
      mode = normMode(m);
      if (!opts || !opts.fromStorage) { try { localStorage.setItem(key, mode); } catch (e) {} }
      forced = null; /* 用户主动选主题后立即生效，不被初始 URL ?theme= 预览参数卡住 */
      applyResolved();
      notify();
      return api.getState();
    }
    var api = {
      getMode: function () { return mode; },
      getResolved: function () { return root.getAttribute("data-theme") === "dark" ? "dark" : "light"; },
      getState: function () { return { mode: mode, resolved: api.getResolved(), forced: !!forced }; },
      setMode: setMode,
      toggle: function () {
        var cur = root.getAttribute("data-theme") === "dark" ? "dark" : "light";
        return setMode(cur === "dark" ? "light" : "dark");
      },
      subscribe: function (fn) { if (typeof fn === "function") listeners.push(fn); }
    };
    applyResolved();
    var btn = $("#themeToggle");
    if (btn) btn.addEventListener("click", function () { api.toggle(); });
    var onMq = function () { if (mode === "system" && !forced) { applyResolved(); notify(); } };
    if (mq.addEventListener) mq.addEventListener("change", onMq);
    else if (mq.addListener) mq.addListener(onMq);
    window.addEventListener("storage", function (e) {
      if (e && e.key === key) {
        mode = normMode(e.newValue);
        applyResolved();
        notify();
      }
    });
    return api;
  })();
  window.WBTTheme = THEME_CTRL;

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
        '<span class="csel-txt" title="' + esc(op.text) + '">' + esc(op.text) + "</span>" +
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
      o.mo = new MutationObserver(function () { cselSync(o); });
      o.mo.observe(sel, { childList: true, subtree: true, attributes: true, attributeFilter: ["disabled", "label"] });
    }
    pop.__cselOwner = o;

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
    $$("select.select, select.mode-sel").forEach(enhanceSelect);
  }

  // 动态列表 innerHTML 重绘后，回收已脱离文档的原生 select 对应的浮动弹层（pop 挂在 body 下）
  function pruneDetachedCsel() {
    $$("body > .csel-pop").forEach(function (pop) {
      var o = pop.__cselOwner;
      if (!o) return;
      if (document.contains(o.sel) && document.contains(o.wrap)) return;
      if (CSEL.open === o) cselClose();
      if (o.mo) { try { o.mo.disconnect(); } catch (e) {} }
      if (pop.parentNode) pop.parentNode.removeChild(pop);
    });
  }
  // 某容器内的 csel 弹层正在展开，或其触发按钮持有焦点时，后台轮询不得重建其 innerHTML
  function isCselActiveIn(root) {
    if (!root) return false;
    if (CSEL.open && root.contains(CSEL.open.sel)) return true;
    var ae = document.activeElement;
    return !!(ae && root.contains(ae) && ae.classList && ae.classList.contains("csel-btn"));
  }
  function enhanceSelectsIn(root) {
    pruneDetachedCsel();
    if (!root || !root.querySelectorAll) return;
    var list = [];
    if (root.matches && root.matches("select.select, select.mode-sel")) list.push(root);
    Array.prototype.forEach.call(root.querySelectorAll("select.select, select.mode-sel"), function (s) { list.push(s); });
    list.forEach(enhanceSelect);
  }

  /* ---------- 对设置与引导模块暴露的稳定桥接接口（settings.js 依赖） ---------- */
  window.WBTBridge = {
    postAction: function (payload) { return postAction(payload); },
    req: function (path, opts) { return req(path, opts); },
    showToast: function (text, kind) { showToast(text, kind); },
    loadState: function (opts) { return loadState(opts); },
    getState: function () { return state; },
    getMG: function () { return MG; },
    setView: function (view) { setView(view); },
    setMgTab: function (tab) { setMgTab(tab); },
    setInsTab: function (tab) { setInsTab(tab); },
    enhanceSelectsIn: function (el) { enhanceSelectsIn(el); },
    applyMigrationPrefs: function (cfg, force) { applyMigrationPrefs(cfg, force); },
    startAddAccount: function (opts) { startAddAccount(opts); },
    requestSwitch: function (name) { switchAccountFlow(name); },
    reloginAccount: function (name) { startLogin(name); },
    probeAccount: function (name, cb) { probeAccount(name, cb); },
    confirmAction: function (text, okText, opts) { return uiConfirm(text, okText, opts); },
    getThemeState: function () { return THEME_CTRL.getState(); },
    setThemeMode: function (m) { return THEME_CTRL.setMode(m); },
    copyText: function (t) { return copyPlainText(t); },
    getCurrentUid: function () { return activeLocalUid(); },
    getCurrentAccountLabel: function () {
      var uid = activeLocalUid();
      var locs = localAccounts() || [];
      for (var i = 0; i < locs.length; i++) {
        if (String(locs[i].uid || "") === String(uid || "")) {
          if (locs[i].label) return locs[i].label;
          if (locs[i].name) return locs[i].nickname ? (locs[i].name + "（" + locs[i].nickname + "）") : locs[i].name;
          return locs[i].nickname || "";
        }
      }
      var d = state.data || {};
      if (d.account && uid && String(d.account.uid || "") === String(uid) && d.account.name) {
        return d.account.nickname ? (d.account.name + "（" + d.account.nickname + "）") : d.account.name;
      }
      return "";
    },
    ensureCurrentAccount: function () {
      var self = window.WBTBridge;
      function readInfo() {
        var uid = activeLocalUid() || "";
        var lbl = self.getCurrentAccountLabel() || "";
        var locs = localAccounts() || [];
        for (var i = 0; i < locs.length; i++) {
          if (String(locs[i].uid || "") === String(uid || "")) { lbl = locs[i].label || lbl; break; }
        }
        return { uid: uid, label: lbl };
      }
      var cur = readInfo();
      if (cur.uid && cur.label && localAccounts().length) return Promise.resolve(cur);
      if (self._ensuringCurAcct) return self._ensuringCurAcct;
      self._ensuringCurAcct = loadState({ force: true }).then(function () {
        self._ensuringCurAcct = null;
        return readInfo();
      }, function () {
        self._ensuringCurAcct = null;
        return readInfo();
      });
      return self._ensuringCurAcct;
    },
    openSessionViewer: function (sid, opts) { openSessionViewer(sid, opts); },
      insCardHtmlForPick: function (c, picked) { return insCardHtml(c, { pickMode: true, picked: !!picked }); },
    fetchSessionsForPick: function (opts) {
      opts = opts || {};
      var p = new URLSearchParams();
      if (opts.all !== false) p.set("all", "1");
      else p.set("days", String(opts.days || 7));
      if (opts.uid) p.set("uid", String(opts.uid));
      if (opts.sort) p.set("sort", String(opts.sort));
      if (opts.search) p.set("search", String(opts.search));
      p.set("limit", String(opts.limit || 500));
      if (opts.offset) p.set("offset", String(opts.offset));
      p.set("hide_archived", opts.hideArchived === false ? "0" : "1");
      return req("/api/insights?" + p.toString());
    },
    searchMessagesForPick: function (opts) {
      opts = opts || {};
      var p = new URLSearchParams();
      p.set("q", String(opts.q || ""));
      if (opts.all !== false) p.set("all", "1");
      else p.set("days", String(opts.days || 7));
      if (opts.uid) p.set("uid", String(opts.uid));
      if (opts.any) p.set("any", "1");
      p.set("merge", "0");
      p.set("hide_archived", opts.hideArchived === false ? "0" : "1");
      p.set("limit", String(opts.limit || 60));
      p.set("per_session", "3");
      return req("/api/insights/search?" + p.toString());
    }
  };

  /* ---------- 初始化 ---------- */
  enhanceAllSelects();
  watchCharts();
  ensureUsageUi();
  try {
    // 统计范围默认天数由「设置 → 通用 → 默认统计时间」决定；清理旧版永久 localStorage 记忆避免覆盖默认配置
    localStorage.removeItem("wbt-days");
    state.days = 30;
    var savedSort = localStorage.getItem("wbt-sess-sort");
    if (savedSort === "title" || savedSort === "time") state.sort = savedSort;
    var savedScope = localStorage.getItem("wbt-scope");
    if (savedScope) state.scope = savedScope;
    var savedTab = localStorage.getItem("wbt-conv-tab");
    if (savedTab === "top" || savedTab === "recent") state.convTab = savedTab;
    MG.sort = state.sort;
  } catch (e) {}
  $$("#daysSeg .seg-btn").forEach(function (b) {
    b.classList.toggle("active", Number(b.getAttribute("data-days")) === state.days);
  });

  var initView = "overview";
  try {
    var qs = new URLSearchParams(window.location.search);
    initView = qs.get("view") || localStorage.getItem("wbt-view") || "overview";
    if (qs.get("scope")) state.scope = qs.get("scope");
    var qDays = Number(qs.get("days"));
    if ([7, 14, 30].indexOf(qDays) >= 0) { state.days = qDays; state._daysFromUrl = true; state._daysTouched = true; }
    if (qs.get("from")) state.fromUid = qs.get("from");
    if (qs.get("to")) state.toName = qs.get("to");
    if (qs.get("sel")) { state.pendingSelect = qs.get("sel"); state.pendingUid = qs.get("from") || ""; }
    if (qs.get("mtab") && ["workbench", "ledger", "groups", "history"].indexOf(qs.get("mtab")) >= 0) MG.tab = qs.get("mtab");
    var itab0 = qs.get("itab") || (qs.get("sid") ? "sessions" : localStorage.getItem("wbt-ins-tab")) || "sessions";
    INS.tab = (itab0 === "charts" || itab0 === "titles") ? itab0 : "sessions";
    if (qs.get("passport")) MG.pendingPassport = qs.get("passport");
    if (qs.get("tab") === "recent" || qs.get("tab") === "top") state.convTab = qs.get("tab");
  } catch (e) {}
  $$("#daysSeg .seg-btn").forEach(function (b) {
    b.classList.toggle("active", Number(b.getAttribute("data-days")) === state.days);
  });
  window.addEventListener("wbt-settings-saved", function (ev) {
    var cfg = ev && ev.detail && ev.detail.config;
    if (state.data) state.data.config = Object.assign({}, state.data.config || {}, cfg || {});
    applyNavCounts();
    var dsd = cfg ? Number(cfg.default_stats_days) : 0;
    if ([7, 14, 30].indexOf(dsd) >= 0) {
      state._daysFromUrl = false;
      if (state.view === "overview" && state.days !== dsd) setDays(dsd, { fromCfg: true });
      else state._daysTouched = false;
    }
  });
  applyNavCounts();
  setView(initView);
  applyInsTab();
  if (MG.pendingPassport) {
    var ppKey0 = MG.pendingPassport; MG.pendingPassport = "";
    setTimeout(function () { openPassportDrawer(ppKey0); }, 150);
  }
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
  }

  // 登录弹窗按钮
  var loginCancelBtn = $("#loginCancel");
  if (loginCancelBtn) loginCancelBtn.addEventListener("click", function () {
    if (loginInProgress()) cancelLogin(); else closeLogin();
  });
  var loginCloseBtn = $("#loginClose");
  if (loginCloseBtn) loginCloseBtn.addEventListener("click", closeLoginFromChrome);
  var loginMaskEl = $("#loginMask");
  if (loginMaskEl) loginMaskEl.addEventListener("click", function (e) { if (e.target === loginMaskEl) closeLoginFromChrome(); });

  // 前台刷新跟着可见性与焦点走：隐藏时暂停，回到前台立即补一次
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "hidden") return;
    if (state.busy) return;
    if (state.view === "insights") { if (!INS.loading) loadInsights(); return; }
    if (!$("#modalMask").classList.contains("show") && !(loginMaskEl && loginMaskEl.classList.contains("show")) && Date.now() - lastLoadedAt > 8000) loadState();
  });
  window.addEventListener("focus", function () {
    if (document.visibilityState === "hidden" || state.busy) return;
    if (state.view === "insights") {
      if (!INS.loading && Date.now() - lastInsAt > 20000) loadInsights();
    } else if (Date.now() - lastLoadedAt > 20000) {
      loadState();
    }
  });

  loadState();

  setInterval(function () {
    if (state.view === "insights") return; // 洞察页有自己的刷新节奏
    if (state.busy || document.visibilityState === "hidden") return;
    if ($("#modalMask").classList.contains("show") || (loginMaskEl && loginMaskEl.classList.contains("show")) || $("#mgModal").classList.contains("show")) return;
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
