/* WorkBuddy 工具箱 · 共享同步横幅 / 顶栏状态胶囊 / 同步与接力中心抽屉 / 策略继承弹窗 */
(function () {
  "use strict";

  var PILL_SIG = null, BANNER_SIG = null, DRAWER_SIG = null;
  var drawerTab = "sync";
  var drawerOpen = false;
  var inheritOpen = false;
  var inheritPreselect = null;
  var inhState = { selected: {}, contribute: false, fillNow: true };
  var pendingKeys = {};
  var mountObserver = null;
  var lastData = null;
  var lastOuterView = "";
  var dismissedFillReportSig = "";

  function bridge() { return window.WBTBridge || null; }

  function getData(stOverride) {
    var B = bridge();
    var st = stOverride || (B && typeof B.getState === "function" ? (B.getState() || {}) : {});
    var d = (st && st.data) ? st.data : (st || {});
    return d || {};
  }

  function getView() {
    var B = bridge();
    var st = (B && typeof B.getState === "function" ? B.getState() : null) || {};
    return st.view || lastOuterView || "";
  }

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function num(v, def) {
    var n = Number(v);
    return isFinite(n) ? n : (def || 0);
  }

  function fmtNum(v) {
    var n = num(v, 0);
    var hasFrac = Math.abs(n - Math.round(n)) > 0.001;
    try {
      return n.toLocaleString("zh-CN", { maximumFractionDigits: hasFrac ? 1 : 0, minimumFractionDigits: 0 });
    } catch (e) {
      return String(hasFrac ? Math.round(n * 10) / 10 : Math.round(n));
    }
  }

  function toast(msg, kind) {
    var B = bridge();
    if (B && typeof B.showToast === "function") {
      try { B.showToast(String(msg || "已完成"), kind || "ok"); return; } catch (e) {}
    }
    try {
      var el = document.createElement("div");
      el.className = "toast show";
      el.textContent = String(msg || "已完成");
      document.body.appendChild(el);
      setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, 3200);
    } catch (e2) {}
  }

  function enhance(root) {
    var B = bridge();
    if (B && typeof B.enhanceSelectsIn === "function" && root) {
      try { B.enhanceSelectsIn(root); } catch (e) {}
    }
  }

  // 仅把“正在展开”的自定义下拉视为打开状态（真实 app.js 收起后 pop.hidden=true 但节点仍在 body）
  function hasOpenCsel() {
    var pops = document.querySelectorAll(".csel-pop");
    for (var i = 0; i < pops.length; i++) {
      var p = pops[i];
      if (!p) continue;
      if (p.hidden === false) return true;
    }
    return false;
  }

  function bannerClosed() {
    try { return localStorage.getItem("wbt-share-banner-closed") === "1"; } catch (e) { return false; }
  }

  function getShareStatus(d) {
    var ss = d && d.share_status;
    if (!ss || typeof ss !== "object") {
      return { enabled: false, rows: [], new_accounts: [], unjoined: [] };
    }
    var out = {};
    for (var k in ss) if (Object.prototype.hasOwnProperty.call(ss, k)) out[k] = ss[k];
    out.rows = Array.isArray(ss.rows) ? ss.rows : [];
    out.new_accounts = Array.isArray(ss.new_accounts) ? ss.new_accounts : [];
    out.unjoined = Array.isArray(ss.unjoined) ? ss.unjoined : [];
    return out;
  }

  function getLane(d) {
    var l = d && d.share_lane;
    if (!l || typeof l !== "object") return { active: false };
    return l;
  }

  function memberLabel(a) {
    if (!a) return "";
    return String(a.label || a.name || (a.uid ? String(a.uid).slice(0, 8) : "") || "");
  }

  function avatarHtml(label) {
    var s = String(label || "?").replace(/^[「『\s]+/, "").charAt(0) || "?";
    return '<span class="sp-ava" aria-hidden="true">' + esc(s) + "</span>";
  }

  function autoStatusText(d) {
    var st = d && d.relay_auto_state;
    if (!st) return "最近暂无自动值守记录";
    if (typeof st === "string") {
      return /[\u4e00-\u9fa5]/.test(st) ? st : mapAutoStatus(st);
    }
    var msg = st.message || st.last_message || st.reason || "";
    if (msg && /[\u4e00-\u9fa5]/.test(String(msg))) return String(msg);
    var mapped = mapAutoStatus(st.status || st.state || "");
    if (mapped) return mapped;
    if (msg && !/[{}\[\]"]/.test(String(msg)) && /^[\x20-\x7E]+$/.test(String(msg))) {
      // 纯英文短码不直接外露
      return "自动值守状态已更新";
    }
    return "最近暂无自动值守记录";
  }

  function mapAutoStatus(code) {
    var map = {
      paused_by_lane: "保护期让位中",
      ok: "正常",
      triggered: "已接力",
      paused: "已安全暂停",
      skipped: "已跳过"
    };
    var s = String(code || "");
    if (map[s]) return map[s];
    return s && !/^[\x20-\x7E]+$/.test(s) ? s : "";
  }

  function autoStatusTag(d) {
    var st = d && d.relay_auto_state;
    var code = (st && typeof st === "object") ? String(st.status || "") : "";
    if (code === "paused_by_lane") return "保护期让位中";
    if (code === "ok") return "正常";
    if (code === "triggered") return "已接力";
    if (code === "paused") return "已安全暂停";
    if (code === "skipped") return "已跳过";
    return "";
  }

  function groupsArray(d) {
    var g = d && d.groups;
    if (Array.isArray(g)) return g;
    if (g && Array.isArray(g.groups)) return g.groups;
    return [];
  }

  function findCircleGroup(d, ss) {
    var list = groupsArray(d);
    var gid = ss.group_id || "";
    for (var i = 0; i < list.length; i++) {
      var g = list[i] || {};
      if (gid && (g.group_id === gid || g.id === gid)) return g;
    }
    return null;
  }

  function conflictText(d, ss) {
    var g = findCircleGroup(d, ss);
    var cp = (g && g.conflict_policy) || ss.conflict_policy || "";
    if (cp === "pause") return "遇到两边内容不同，先暂停问我";
    if (cp === "keep_both") return "内容一样自动跳过，不一样两边保留";
    if (ss.keep_both === false) return "遇到两边内容不同，先暂停问我";
    return "内容一样自动跳过，不一样两边保留";
  }

  /* ---------------- 数据签名（防轮询闪烁重建 DOM） ---------------- */
  function pillSig(d) {
    var ss = getShareStatus(d), lane = getLane(d);
    return JSON.stringify({
      a: !!lane.active,
      al: lane.anchor_label || "",
      e: !!ss.enabled,
      m: num(ss.missing_total, 0)
    });
  }

  function laneSig(l) {
    return [
      l.active ? 1 : 0, l.anchor_uid, l.anchor_label, (l.skipped_labels || []).join(","),
      l.protect_minutes, Math.ceil(num(l.remaining_sec, 0) / 60), l.next_hop_uid, l.next_hop_label,
      l.stay_mode ? 1 : 0, l.temp_count, l.last_auto_note
    ].join("|");
  }

  function bannerSig(d) {
    var ss = getShareStatus(d), lane = getLane(d), cfg = d.config || {};
    return JSON.stringify({
      e: !!ss.enabled, closed: bannerClosed(), cn: ss.circle_name, gid: ss.group_id,
      sd: ss.scope_desc, fs: ss.follow_switch, fr: ss.follow_relay,
      mt: ss.missing_total, pt: ss.pool_total, avg: ss.avg_pct, last: ss.last_sync_text,
      rows: ss.rows.map(function (r) {
        return [r.uid, r.label, r.have, r.target, r.missing, r.pct, r.is_current ? 1 : 0];
      }),
      na: ss.new_accounts, lane: laneSig(lane),
      ra: cfg.relay_auto, rt: cfg.relay_threshold, rem: cfg.relay_every_min,
      cr: d.credits && d.credits.total, ac: d.account && d.account.name,
      rad: d.relay_auto_daemon ? 1 : 0, ras: autoStatusText(d), tag: autoStatusTag(d)
    });
  }

  function drawerSig(d, tab) {
    var base = bannerSig(d);
    var ss = getShareStatus(d), extra = [];
    if (tab === "relay" || tab === "rules") {
      extra.push(groupsArray(d).map(function (g) {
        return [g.group_id || g.id, g.name, g.conflict_policy, g.trigger_manual, g.trigger_relay];
      }));
    }
    if (tab === "relay") {
      extra.push((d.pool && d.pool.accounts || []).map(function (a) {
        return [a.uid, a.name, a.total, a.earliest_expiry, a.rank, a.next ? 1 : 0, a.active ? 1 : 0];
      }));
      extra.push(num(d.share_lane && d.share_lane.remaining_sec, 0) > 0 ? 1 : 0);
    }
    if (tab === "sync") {
      extra.push(ss.rows.map(function (r) { return r.missing_titles; }));
      extra.push([ss.last_fill_at || "", ss.last_report || "", ss.last_fill_ok, ss.last_errors || [], dismissedFillReportSig]);
    }
    return base + "#" + tab + "#" + JSON.stringify(extra);
  }

  /* ---------------- 顶栏胶囊 ---------------- */
  function pillMount() { return document.getElementById("wbSyncPillMount"); }

  function renderPill(d) {
    var ss = getShareStatus(d), lane = getLane(d);
    var text = "", cls = "", title = "", dotStyle = "";
    if (lane.active) {
      cls = "lane"; text = "临时保护中";
      title = "临时落脚「" + (lane.anchor_label || "当前号") + "」· 点击查看详情";
    } else if (!ss.enabled) {
      cls = "muted"; text = "未开共享"; title = "点击查看同步与接力中心";
    } else if (num(ss.missing_total, 0) > 0) {
      cls = "warn"; text = "差 " + num(ss.missing_total, 0) + " 篇";
      title = "有 " + num(ss.missing_total, 0) + " 篇共享对话待补齐";
    } else {
      cls = "ok"; text = "同步正常"; title = "所有圈成员均已同步";
    }
    var html = '<button type="button" class="sp-pill ' + cls + '" id="wbSyncPill" title="' + esc(title) + '" aria-label="' + esc(text + "，打开同步与接力中心") + '">' +
      '<span class="sp-pill-dot"' + dotStyle + "></span>" +
      '<span class="sp-pill-txt">' + esc(text) + "</span>" +
      '<svg class="sp-pill-arrow" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>' +
      "</button>";
    var m = pillMount();
    if (m) {
      if (m.dataset.spPillHtml !== html) {
        m.innerHTML = html;
        m.dataset.spPillHtml = html;
      }
    } else {
      var ta = document.querySelector(".topbar-actions");
      if (ta) {
        var btn = ta.querySelector("#wbSyncPill");
        if (!btn) {
          btn = document.createElement("span");
          btn.id = "wbSyncPillFallbackWrap";
          ta.insertBefore(btn, ta.firstChild);
        }
        var wrap = document.getElementById("wbSyncPillFallbackWrap");
        if (wrap && wrap.dataset.spPillHtml !== html) {
          wrap.innerHTML = html;
          wrap.dataset.spPillHtml = html;
        }
      }
    }
  }

  /* ---------------- 横幅片段 ---------------- */
  function laneCardHtml(l, withReturnId) {
    var mins = Math.max(1, Math.ceil(num(l.remaining_sec, 0) / 60));
    var protectMin = num(l.protect_minutes, mins);
    var opts = [15, 30, 60];
    if (opts.indexOf(protectMin) < 0) opts.push(protectMin);
    opts.sort(function (a, b) { return a - b; });
    var selOpts = opts.map(function (m) {
      return '<option value="' + m + '"' + (m === protectMin ? " selected" : "") + ">" + m + " 分钟</option>";
    }).join("");
    var skipped = (l.skipped_labels && l.skipped_labels.length) ? l.skipped_labels.join("、") : "";
    var summary = "当前临时在「" + (l.anchor_label || "当前号") + "」" +
      (skipped ? "，本次跳过 " + skipped : "") +
      "，剩余约 " + mins + " 分钟保护";
    var hop = l.next_hop_uid
      ? "下一次接力顺延到「" + (l.next_hop_label || "下一顺位") + "」（不回弹）"
      : "驻守当前号（其余候选本次均已跳过）";
    return '<div class="sp-lane">' +
      '<div class="sp-lane-main">' +
        '<span class="sp-lane-tag">临时车道 · 不改全局</span>' +
        '<span class="sp-lane-sum">' + esc(summary) + "</span>" +
        '<div class="sp-lane-ops">' +
          '<div class="sp-field">' +
            '<select class="select slim" data-sp-act="lane-min" aria-label="临时保护时长">' + selOpts + "</select>" +
          "</div>" +
          '<button type="button" class="btn small primary"' + (withReturnId ? ' id="spBtnLaneReturn"' : "") + ' data-sp-act="lane-return">回到全局顺位</button>' +
        "</div>" +
      "</div>" +
      '<div class="sp-lane-sub">' + esc(hop) + (l.last_auto_note ? " · " + esc(l.last_auto_note) : "") + "</div>" +
      "</div>";
  }

  function newHintHtml(list, compact) {
    if (!list || !list.length) return "";
    var names = list.slice(0, 3).map(function (a) { return memberLabel(a); }).filter(Boolean).join("、");
    var more = list.length > 3 ? " 等 " + list.length + " 个新号" : "";
    return '<div class="sp-newhint">' +
      '<span class="sp-newhint-ico" aria-hidden="true">+</span>' +
      '<span class="sp-newhint-txt">发现新绑定账号「' + esc(names) + '」' + esc(more) + "还没套用共享策略</span>" +
      '<div class="sp-newhint-ops">' +
        '<button type="button" class="btn small primary" data-sp-act="inherit-new">同步给它</button>' +
        '<button type="button" class="link-btn" data-sp-act="dismiss-new">暂不处理</button>' +
      "</div>" +
    "</div>";
  }

  function fillBusyAttr() {
    return pendingKeys.share_fill_all_shared ? ' disabled data-busy="1"' : "";
  }

  function setFillBusyUi(busy) {
    var sels = [
      '#wbShareBannerMount [data-sp-act="fill-all"]', '#spDrawer [data-sp-act="fill-all"]',
      '#wbShareBannerMount [data-sp-fill-uid]', '#spDrawer [data-sp-fill-uid]'
    ];
    sels.forEach(function (sel) {
      try {
        Array.prototype.forEach.call(document.querySelectorAll(sel), function (b) {
          b.disabled = !!busy;
          if (busy) b.setAttribute("data-busy", "1"); else b.removeAttribute("data-busy");
        });
      } catch (e) {}
    });
  }

  function inheritFullyOk(r) {
    return !!(r && r.ok === true && !(r.errors && r.errors.length) && !(Number(r.incomplete_count || 0) > 0));
  }

  function memberRowHtml(r) {
    var pct = Math.max(0, Math.min(100, num(r.pct, r.target ? Math.round(num(r.have, 0) * 100 / num(r.target, 1)) : 100)));
    var miss = num(r.missing, 0);
    var tagHtml = r.is_current ? '<span class="sp-tag-cur">当前</span>' : "";
    var fillInner = miss > 0
      ? '<button type="button" class="sp-mfill-btn" data-sp-fill-uid="' + esc(r.uid) + '"' + fillBusyAttr() + ' title="为该账号补齐缺失的 ' + miss + ' 篇对话">补齐 ' + miss + "</button>"
      : '<span class="sp-mok">已齐</span>';
    return '<div class="sp-mrow">' +
      avatarHtml(memberLabel(r)) +
      '<span class="sp-mname" title="' + esc(memberLabel(r)) + '">' + esc(memberLabel(r)) + "</span>" +
      '<span class="sp-tag-slot">' + tagHtml + "</span>" +
      '<span class="sp-bar"><i style="width:' + pct + '%"></i></span>' +
      '<span class="sp-mnum">' + num(r.have, 0) + "/" + num(r.target, 0) + " 篇</span>" +
      '<span class="sp-mfill">' + fillInner + "</span>" +
      "</div>";
  }

  function relayBriefRows(d, full) {
    var cfg = d.config || {};
    var on = !!cfg.relay_auto;
    var bal = (d.credits && d.credits.total != null) ? d.credits.total : 0;
    var acctName = (d.account && d.account.name) || "";
    var lane = getLane(d);
    var tag = autoStatusTag(d);
    var note = autoStatusText(d);
    var html = '<div class="sp-kv"><span class="sp-k">自动值守</span><span class="sp-v"><span class="sp-pill-mini ' + (on ? "on" : "off") + '">' + (on ? "已开启" : "未开启") + "</span></span></div>" +
      '<div class="sp-kv"><span class="sp-k">接力规则</span><span class="sp-v">阈值 ' + esc(num(cfg.relay_threshold, 0)) + " 分 · 每 " + esc(num(cfg.relay_every_min, 0)) + " 分钟</span></div>" +
      '<div class="sp-kv"><span class="sp-k">当前号余额</span><span class="sp-v sp-num">' + fmtNum(bal) + (acctName && full ? " · " + esc(acctName) : "") + "</span></div>" +
      (full ? '<div class="sp-kv"><span class="sp-k">守护进程</span><span class="sp-v sp-daemon"><i class="sp-dot ' + (d.relay_auto_daemon ? "on" : "") + '"></i>' + (d.relay_auto_daemon ? "运行中" : "未运行") + "</span></div>" : "") +
      '<div class="sp-kv sp-kv-note"><span class="sp-k">最近记录</span><span class="sp-v sp-note" title="' + esc(note) + '">' + (tag ? '<span class="sp-notetag">' + esc(tag) + "</span>" : "") + esc(note) + "</span></div>";
    if (lane.active) {
      html += '<div class="sp-lane-note">临时保护期：自动值守让位中</div>';
    }
    return html;
  }

  function renderBanner(d) {
    var mount = document.getElementById("wbShareBannerMount");
    if (!mount) return;
    var ss = getShareStatus(d), lane = getLane(d), cfg = d.config || {};
    if (!ss.enabled) {
      if (bannerClosed()) {
        if (mount.innerHTML !== "") mount.innerHTML = "";
        mount.classList.remove("sp-has-banner");
        return;
      }
      var tipHtml = '<div class="sp-tipbar">' +
        '<span class="sp-tip-ico" aria-hidden="true"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12v7a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7"/><path d="M12 3v12"/><path d="M7 8l5-5 5 5"/></svg></span>' +
        '<div class="sp-tip-text"><b>想让多个账号共享对话？</b><span>选好范围后系统自动配规则、补齐和跟随</span></div>' +
        '<button type="button" class="btn small primary" data-sp-act="open-guide">一键配置共享</button>' +
        '<button type="button" class="sp-icon-x" data-sp-act="close-banner" title="收起提示" aria-label="收起提示"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg></button>' +
        "</div>";
      if (mount.dataset.spHtml !== tipHtml) mount.innerHTML = tipHtml;
      mount.dataset.spHtml = tipHtml;
      mount.classList.add("sp-has-banner");
      return;
    }

    var mt = num(ss.missing_total, 0);
    var chipCls = mt > 0 ? "warn" : "ok";
    var chipTxt = mt > 0 ? "有 " + mt + " 篇待同步" : "已全部同步";
    var na = ss.new_accounts || [];
    var syncBtn = '<button type="button" class="btn small soft sp-badge-wrap" data-sp-act="open-inherit">' +
      '<span class="sp-plus" aria-hidden="true">+</span>同步策略到新增账号' +
      (na.length ? '<span class="sp-badge">' + na.length + "</span>" : "") + "</button>";
    var lastTxt = ss.last_sync_text || "尚未执行";
    var rowsHtml = ss.rows.map(memberRowHtml).join("");
    if (!rowsHtml) rowsHtml = '<div class="sp-empty-line">暂无圈成员覆盖数据</div>';

    var html = '<div class="sp-card">' +
      '<div class="sp-head">' +
        '<div class="sp-head-l">' +
          '<h3 class="sp-title">共享与同步总览</h3>' +
          '<span class="sp-chip ' + chipCls + '"><i></i>' + chipTxt + "</span>" +
          '<span class="sp-cname" title="' + esc(ss.circle_name || "") + '">' + esc(ss.circle_name || "共享圈") + (ss.rows.length ? " · " + ss.rows.length + " 个成员" : "") + "</span>" +
        "</div>" +
        '<div class="sp-head-r">' + syncBtn +
          '<button type="button" class="btn small" data-sp-act="open-guide">调整共享范围</button>' +
        "</div>" +
      "</div>" +
      (lane.active ? laneCardHtml(lane, true) : "") +
      (na.length ? newHintHtml(na) : "") +
      '<div class="sp-grid">' +
        '<div class="sp-col-l">' +
          '<div class="sp-sec-h"><span>会话同步</span><span class="sp-sec-sub">平均覆盖 ' + num(ss.avg_pct, 0) + "%</span></div>" +
          '<div class="sp-mrows">' + rowsHtml + "</div>" +
          '<div class="sp-col-foot">' +
            '<span class="sp-scope-line" title="共享范围：' + esc(ss.scope_desc || "") + " · 最近补齐：" + esc(lastTxt) + '">共享范围：' + esc(ss.scope_desc || "全部本地对话") + " · 复制副本 · 最近补齐：" + esc(lastTxt) + "</span>" +
            '<span class="sp-foot-ops">' +
              (mt > 0 ? '<button type="button" class="btn small primary" id="spBtnFillAll" data-sp-act="fill-all"' + fillBusyAttr() + '>一键补齐差异</button>' : "") +
              '<button type="button" class="sp-pill-link" data-sp-act="go-groups">规则明细 →</button>' +
            "</span>" +
          "</div>" +
        "</div>" +
        '<div class="sp-col-r">' +
          '<div class="sp-sec-h"><span>积分接力</span><span class="sp-sec-sub">只读状态</span></div>' +
          relayBriefRows(d, false) +
          '<div class="sp-r-foot"><button type="button" class="sp-pill-link" data-sp-act="go-relay">去接力设置 →</button></div>' +
        "</div>" +
      "</div>" +
    "</div>";

    if (mount.dataset.spHtml !== html) {
      mount.innerHTML = html;
      enhance(mount);
    }
    mount.dataset.spHtml = html;
    mount.classList.add("sp-has-banner");
  }

  /* ---------------- 抽屉 ---------------- */
  function ensureDrawerDom() {
    var mask = document.getElementById("spDrawerMask");
    if (!mask) {
      mask = document.createElement("div");
      mask.id = "spDrawerMask";
      mask.className = "sp-drawer-mask";
      mask.hidden = true;
      document.body.appendChild(mask);
    }
    var dw = document.getElementById("spDrawer");
    if (!dw) {
      dw = document.createElement("aside");
      dw.id = "spDrawer";
      dw.className = "sp-drawer";
      dw.setAttribute("role", "dialog");
      dw.setAttribute("aria-modal", "false");
      dw.setAttribute("aria-label", "同步与接力中心");
      dw.hidden = true;
      document.body.appendChild(dw);
    }
    return dw;
  }

  function renderDrawer(d) {
    var dw = ensureDrawerDom();
    if (!drawerOpen) return;
    var ss = getShareStatus(d);
    var tabs = [["sync", "会话同步"], ["relay", "积分接力"], ["rules", "自动生成的规则"]];
    var tabsHtml = tabs.map(function (t) {
      var on = drawerTab === t[0];
      return '<button type="button" class="sp-tab' + (on ? " on" : "") + '" data-sptab="' + t[0] + '" aria-selected="' + (on ? "true" : "false") + '">' + t[1] + "</button>";
    }).join("");
    var bodyHtml = drawerTab === "relay" ? drawerRelayHtml(d) : (drawerTab === "rules" ? drawerRulesHtml(d) : drawerSyncHtml(d));
    dw.innerHTML =
      '<div class="sp-dw-hd">' +
        '<div class="sp-dw-hd-l"><h3>同步与接力中心</h3><p>' + (ss.enabled ? esc(ss.circle_name || "共享圈") + " · 状态实时更新" : "共享圈与积分接力状态一览") + "</p></div>" +
        '<button type="button" class="sp-dw-close" data-sp-act="close-drawer" aria-label="关闭面板" title="关闭（Esc）"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg></button>' +
      "</div>" +
      '<div class="sp-tabs" role="tablist">' + tabsHtml + "</div>" +
      '<div class="sp-drawer-bd">' + bodyHtml + "</div>";
    enhance(dw.querySelector(".sp-drawer-bd"));
  }

  function drawerSyncHtml(d) {
    var ss = getShareStatus(d), lane = getLane(d);
    var html = "";
    if (lane.active) html += laneCardHtml(lane);
    if (!ss.enabled) {
      html += '<div class="sp-dcard sp-guide-card">' +
        '<div class="sp-guide-ico"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="M7 10l5 5 5-5"/><rect x="4" y="17" width="16" height="4" rx="2"/></svg></div>' +
        '<h4>让多个账号自动共享对话</h4>' +
        '<p>选好共享范围和圈成员后，系统自动建好分组规则，补齐各号缺少的对话，并在切号或积分接力时跟随。</p>' +
        '<div class="sp-guide-btns"><button type="button" class="btn small primary" data-sp-act="open-guide">一键配置共享</button>' +
        '<button type="button" class="btn small" data-sp-act="go-groups">查看分组跟随</button></div>' +
        "</div>";
    } else {
      var mt = num(ss.missing_total, 0);
      var na = ss.new_accounts || [];
      html += (na.length ? newHintHtml(na) : "");
      html += '<div class="sp-dcard">' +
        '<div class="sp-dc-h"><h4>会话同步总览</h4><span class="sp-chip ' + (mt > 0 ? "warn" : "ok") + '"><i></i>' + (mt > 0 ? "差 " + mt + " 篇待同步" : "已全部同步") + "</span></div>" +
        '<div class="sp-stat-strip">' +
          '<div><b>' + num(ss.pool_total, 0) + '</b><span>共享对话</span></div>' +
          '<div><b>' + num(ss.avg_pct, 0) + '%</b><span>平均覆盖</span></div>' +
          '<div><b>' + ss.rows.length + '</b><span>圈成员</span></div>' +
        "</div>" +
        '<div class="sp-dbtn-row">' +
          (mt > 0 ? '<button type="button" class="btn small primary" data-sp-act="fill-all"' + fillBusyAttr() + '>一键补齐差异</button>' : "") +
          '<button type="button" class="btn small soft" data-sp-act="open-inherit">同步策略到新增账号</button>' +
        "</div>" +
        '<div class="sp-dmeta">共享范围：' + esc(ss.scope_desc || "全部本地对话") + " · 复制副本 · 最近补齐：" + esc(ss.last_sync_text || "尚未执行") + "</div>" +
      "</div>";
      html += fillReportHtml(d);

      ss.rows.forEach(function (r) {
        var pct = Math.max(0, Math.min(100, num(r.pct, 0)));
        var miss = num(r.missing, 0);
        var titles = Array.isArray(r.missing_titles) ? r.missing_titles.slice(0, 5) : [];
        var missHtml = "";
        if (miss > 0 && titles.length) {
          missHtml = '<div class="sp-miss"><div class="sp-miss-h">待同步的对话（前 ' + titles.length + " 条）：</div><ul>" +
            titles.map(function (t) { return "<li>" + esc(t || "未命名对话") + "</li>"; }).join("") +
            (miss > titles.length ? '<li class="sp-more">… 另有 ' + (miss - titles.length) + " 篇未列出</li>" : "") +
            "</ul></div>";
        }
        html += '<div class="sp-dcard sp-mcard">' +
          '<div class="sp-mc-h">' +
            avatarHtml(memberLabel(r)) +
            '<span class="sp-mc-name">' + esc(memberLabel(r)) + (r.is_current ? '<span class="sp-tag-cur">当前</span>' : "") + "</span>" +
            '<span class="sp-mc-num">' + num(r.have, 0) + "/" + num(r.target, 0) + " 篇</span>" +
            (miss > 0 ? '<button type="button" class="btn small" data-sp-fill-uid="' + esc(r.uid) + '"' + fillBusyAttr() + '>补齐 ' + miss + " 篇</button>" : '<span class="sp-ok-mini">已齐</span>') +
          "</div>" +
          '<div class="sp-bar sp-bar-wide"><i style="width:' + pct + '%"></i></div>' +
          '<div class="sp-mc-sub">覆盖 ' + pct + "%" + (num(r.non_shared, 0) > 0 ? " · 本号另有 " + num(r.non_shared, 0) + " 篇未纳入共享范围" : "") + "</div>" +
          missHtml +
        "</div>";
      });
      html += '<div class="sp-dlink-row">' +
        '<button type="button" class="sp-pill-link" data-sp-act="open-guide">调整共享范围 →</button>' +
        '<button type="button" class="sp-pill-link primary" data-sp-act="go-groups">查看自动生成的规则 →</button>' +
      "</div>";
    }

    html += '<div class="sp-dcard">' +
      '<div class="sp-dc-h"><h4>积分接力摘要</h4><span class="sp-sec-sub">只读</span></div>' +
      relayBriefRows(d, true) +
      '<div class="sp-dlink-row"><button type="button" class="sp-pill-link" data-sp-act="go-relay">去接力设置 →</button></div>' +
    "</div>";
    return html;
  }

  function fillReportHtml(d) {
    var st = getShareStatus(d);
    var fs = (st.last_errors !== undefined || !st.share_status) ? st : st.share_status;
    var lastReport = String(fs.last_report || "");
    var lastErrors = Array.isArray(fs.last_errors) ? fs.last_errors : [];
    if (!lastReport && !lastErrors.length) return "";
    var sig = String(fs.last_fill_at || "") + "|" + lastReport;
    if (dismissedFillReportSig && dismissedFillReportSig === sig) return "";

    var isBad = (fs.last_fill_ok === false) || lastErrors.length > 0;
    var at = String(fs.last_fill_at || "").slice(0, 16);
    var html = '<div class="sp-dcard sp-fillres ' + (isBad ? "is-warn" : "is-ok") + '">' +
      '<div class="sp-dc-h"><h4>最近一次补齐结果</h4><div class="sp-fr-ops">' +
        (at ? '<span class="sp-fr-time">' + esc(at) + "</span>" : "") +
        '<button type="button" class="sp-pill-link" data-sp-act="dismiss-fill-report">清除提示</button>' +
      "</div></div>" +
      '<div class="sp-fillres-sum"><i class="sp-fillres-dot"></i><span>' + esc(lastReport || "最近一次补齐存在未完成项") + "</span></div>";

    if (lastErrors.length) {
      var itemsHtml = lastErrors.map(function (e) {
        e = e || {};
        var who = String(e.account_label || (e.to_uid ? String(e.to_uid).slice(0, 8) : "") || "");
        var title = String(e.title || "").trim();
        var sid = String(e.src_sid || "");
        var targetTxt = title ? ("「" + title + "」") : (sid ? ("会话 " + sid.slice(0, 8)) : "未指明会话");
        var msg = String(e.message || "未知原因");
        return "<li>" +
          (who ? '<span class="sp-fr-acct">' + esc(who) + "</span> " : "") +
          '<span class="sp-fr-target">' + esc(targetTxt) + "</span>：" + esc(msg) +
          "</li>";
      }).join("");
      html += '<div class="sp-fillres-detail-h">未完成明细（' + lastErrors.length + " 项）</div>" +
        '<ul class="sp-fillres-list">' + itemsHtml + "</ul>";
    }
    return html + "</div>";
  }

  function drawerRelayHtml(d) {
    var cfg = d.config || {}, lane = getLane(d);
    var on = !!cfg.relay_auto;
    var bal = (d.credits && d.credits.total != null) ? d.credits.total : 0;
    var acctName = (d.account && d.account.name) || "当前账号";
    var list = (d.pool && Array.isArray(d.pool.accounts) ? d.pool.accounts.slice() : []);
    list.sort(function (a, b) { return num(a.rank, 999) - num(b.rank, 999); });
    var laneBar = "";
    if (lane.active) {
      var hopTxt = lane.next_hop_uid ? "顺延到「" + (lane.next_hop_label || "") + "」（不回弹）" : "驻守当前号（其余候选本次均已跳过）";
      laneBar = '<div class="sp-lane-banner">临时车道生效中：下一次手动/默认接力' + esc(hopTxt) + "，临时期间自动值守让位</div>";
    }
    var rowsHtml = list.map(function (a, idx) {
      var isLaneNext = lane.active && lane.next_hop_uid && a.uid === lane.next_hop_uid;
      var tag = "";
      if (isLaneNext) tag = '<span class="sp-chip-mini lane">临时顺延</span>';
      else if (a.next) tag = '<span class="sp-chip-mini ok">下一站</span>';
      else if (a.active) tag = '<span class="sp-chip-mini plain">当前</span>';
      return '<div class="sp-pool-row">' +
        '<span class="sp-rank">' + (num(a.rank, 0) || (idx + 1)) + "</span>" +
        '<div class="sp-pool-info"><div class="sp-pool-name">' + esc(a.name || memberLabel(a)) + tag + "</div>" +
        '<div class="sp-pool-sub">' + (a.earliest_expiry ? "额度到期：" + esc(String(a.earliest_expiry).replace("T", " ").slice(0, 16)) : "未提供到期时间") + "</div></div>" +
        '<div class="sp-pool-total"><b>' + fmtNum(a.total) + "</b><span>积分</span></div>" +
      "</div>";
    }).join("");
    if (!rowsHtml) rowsHtml = '<div class="sp-empty-line">暂无积分池顺序数据</div>';

    return laneBar +
      '<div class="sp-dcard">' +
        '<div class="sp-dc-h"><h4>当前登录与自动值守</h4><span class="sp-pill-mini ' + (on ? "on" : "off") + '">' + (on ? "自动值守已开" : "自动值守已关") + "</span></div>" +
        '<div class="sp-balance-hero"><span>当前号「' + esc(acctName) + "」余额</span><b>" + fmtNum(bal) + "</b></div>" +
        '<div class="sp-kv"><span class="sp-k">触发阈值 / 间隔</span><span class="sp-v">低于 ' + esc(num(cfg.relay_threshold, 0)) + " 分触发 · 每 " + esc(num(cfg.relay_every_min, 0)) + " 分钟检查</span></div>" +
        '<div class="sp-kv"><span class="sp-k">守护进程</span><span class="sp-v sp-daemon"><i class="sp-dot ' + (d.relay_auto_daemon ? "on" : "") + '"></i>' + (d.relay_auto_daemon ? "运行中" : "未运行") + "</span></div>" +
      "</div>" +
      '<div class="sp-dcard">' +
        '<div class="sp-dc-h"><h4>池内接力顺序</h4><span class="sp-sec-sub">按顺位排列</span></div>' +
        '<div class="sp-pool-list">' + rowsHtml + "</div>" +
      "</div>" +
      '<div class="sp-dcard">' +
        '<div class="sp-dc-h"><h4>最近自动记录</h4></div>' +
        '<p class="sp-auto-msg">' + esc(autoStatusText(d)) + "</p>" +
        ((d.relay_auto_state && d.relay_auto_state.updated_at) ? '<div class="sp-dmeta">更新时间：' + esc(d.relay_auto_state.updated_at) + "</div>" : "") +
      "</div>" +
      '<div class="sp-honest-tip">自动值守开关与阈值调整请前往「账号与接力」页修改并保存，这里只做只读展示。</div>' +
      '<div class="sp-dbtn-row"><button type="button" class="btn small primary" data-sp-act="go-relay">去「账号与接力」设置接力 →</button></div>';
  }

  function drawerRulesHtml(d) {
    var ss = getShareStatus(d);
    if (!ss.enabled) {
      return '<div class="sp-dcard sp-guide-card"><h4>还没有自动共享规则</h4><p>开启共享后，系统会自动创建一个真实分组规则，可随时在「分组跟随」页查看和修改。</p><button type="button" class="btn small primary" data-sp-act="open-guide">一键配置共享</button></div>';
    }
    var memberChips = (ss.rows || []).map(function (r) {
      return '<span class="sp-mchip">' + esc(memberLabel(r)) + "</span>";
    }).join("");
    var g = findCircleGroup(d, ss);
    var policyNote = (g && Array.isArray(g.allowed_target_uids) && g.allowed_target_uids.length)
      ? "圈内隔离：只允许同步到这 " + g.allowed_target_uids.length + " 个圈成员，切到圈外账号不会跟随这组对话。"
      : "圈外账号不带也不抓这组对话，保持各号独立。";

    return '<div class="sp-dcard sp-rcard">' +
      '<div class="sp-dc-h"><h4>' + esc(ss.circle_name || (g && g.name) || "共享圈规则") + '</h4><span class="sp-chip ok"><i></i>生效中</span></div>' +
      '<div class="sp-kv"><span class="sp-k">同步方式</span><span class="sp-v">复制副本（原账号保留）</span></div>' +
      '<div class="sp-kv"><span class="sp-k">手动切号时跟随</span><span class="sp-v"><span class="sp-pill-mini ' + (ss.follow_switch !== false ? "on" : "off") + '">' + (ss.follow_switch !== false ? "开" : "关") + "</span></span></div>" +
      '<div class="sp-kv"><span class="sp-k">积分接力时跟随</span><span class="sp-v"><span class="sp-pill-mini ' + (ss.follow_relay !== false ? "on" : "off") + '">' + (ss.follow_relay !== false ? "开" : "关") + "</span></span></div>" +
      '<div class="sp-kv"><span class="sp-k">共享范围</span><span class="sp-v">' + esc(ss.scope_desc || "全部本地对话") + "</span></div>" +
      '<div class="sp-kv sp-kv-top"><span class="sp-k">圈成员</span><div class="sp-mchips">' + (memberChips || '<span class="sp-sec-sub">暂无</span>') + "</div></div>" +
      '<div class="sp-kv sp-kv-top"><span class="sp-k">冲突处理</span><span class="sp-v">' + esc(conflictText(d, ss)) + "</span></div>" +
      '<div class="sp-rule-note">' + esc(policyNote) + "</div>" +
    "</div>" +
    '<div class="sp-rule-explain">这里展示的是系统自动创建的真实分组规则，所有参数都可以在分组页修改，不是锁死的黑盒。</div>' +
    '<div class="sp-dbtn-col">' +
      '<button type="button" class="btn small primary" data-sp-act="go-groups">去「分组跟随」编辑此规则 →</button>' +
      '<button type="button" class="btn small" data-sp-act="open-guide">重新按意图调整 →</button>' +
    "</div>";
  }

  function openDrawer(tab) {
    drawerTab = (tab === "relay" || tab === "rules" || tab === "sync") ? tab : "sync";
    drawerOpen = true;
    var mask = document.getElementById("spDrawerMask"), dw = document.getElementById("spDrawer");
    ensureDrawerDom();
    mask = document.getElementById("spDrawerMask");
    dw = document.getElementById("spDrawer");
    mask.hidden = false;
    dw.hidden = false;
    // 触发滑入动画
    dw.classList.remove("open");
    void dw.offsetWidth;
    dw.classList.add("open");
    var d = getData();
    lastData = d;
    renderDrawer(d);
    DRAWER_SIG = drawerSig(d, drawerTab);
  }

  function closeDrawer() {
    drawerOpen = false;
    var mask = document.getElementById("spDrawerMask"), dw = document.getElementById("spDrawer");
    if (mask) mask.hidden = true;
    if (dw) { dw.classList.remove("open"); dw.hidden = true; }
  }

  /* ---------------- 继承弹窗 ---------------- */
  function inheritCandidates(d) {
    var ss = getShareStatus(d);
    var cand = ss.unjoined && ss.unjoined.length ? ss.unjoined.slice() : null;
    if (!cand) {
      var inRows = {};
      (ss.rows || []).forEach(function (r) { inRows[r.uid] = true; });
      var poolAccts = d.pool && Array.isArray(d.pool.accounts) ? d.pool.accounts : [];
      var src = Array.isArray(d.accounts) ? d.accounts : poolAccts;
      cand = src.filter(function (a) { return a && a.uid && !inRows[a.uid]; })
        .map(function (a) { return { uid: a.uid, label: a.name || a.label || String(a.uid).slice(0, 8) }; });
    }
    return cand;
  }

  function ensureInheritDom() {
    var m = document.getElementById("spInheritMask");
    if (!m) {
      m = document.createElement("div");
      m.id = "spInheritMask";
      m.className = "sp-modal-mask";
      m.hidden = true;
      document.body.appendChild(m);
    }
    return m;
  }

  function syncInheritUi() {
    var m = document.getElementById("spInheritMask");
    if (!m || m.hidden) return;
    var rows = m.querySelectorAll("[data-inh-uid]");
    var count = 0;
    Array.prototype.forEach.call(rows, function (r) {
      var on = !!inhState.selected[r.getAttribute("data-inh-uid")];
      r.classList.toggle("on", on);
      r.setAttribute("aria-checked", on ? "true" : "false");
      var box = r.querySelector(".sp-cbox");
      if (box) box.innerHTML = on ? '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12l4 4 10-10"/></svg>' : "";
      if (on) count++;
    });
    var cbC = document.getElementById("inhContribute"), cbF = document.getElementById("inhFillNow");
    if (cbC) cbC.checked = !!inhState.contribute;
    if (cbF) cbF.checked = !!inhState.fillNow;
    var prev = document.getElementById("inhPreviewText");
    if (prev) {
      var modeTxt = inhState.contribute ? "双向共享（它已有的本地对话也分享进圈）" : "它只接收圈内对话，不外传私有对话";
      prev.textContent = count > 0
        ? "已选 " + count + " 个账号 · 加入后将沿用当前共享圈规则 · " + modeTxt
        : "尚未选择账号 · 请先勾选至少 1 个要加入共享圈的账号";
    }
    var apply = document.getElementById("inhApply");
    if (apply) apply.textContent = inhState.fillNow ? "应用并立即同步" : "只保存规则，稍后手动同步";
  }

  function renderInherit(d) {
    var m = ensureInheritDom();
    if (!inheritOpen) return;
    var cand = inheritCandidates(d);
    m.dataset.spCandSig = JSON.stringify(cand.map(function (a) { return String(a.uid); }));
    var bodyHtml = "";
    if (!cand.length) {
      bodyHtml = '<div class="sp-inh-empty">' +
        '<div class="sp-inh-empty-ico">✓</div>' +
        "<h4>当前所有已绑定账号都已在共享圈里</h4>" +
        "<p>如果之后新绑定了账号，再来这里一键同步共享策略给它。</p>" +
        '<button type="button" class="btn small primary" id="inhEmptyOk" data-sp-act="close-inherit">知道了</button>' +
      "</div>";
      m.innerHTML = '<div class="sp-inh-card">' +
        '<div class="sp-inh-hd"><div><h3>同步策略到新增账号</h3><p>把新绑定的账号加入当前共享圈</p></div>' +
        '<button type="button" class="sp-dw-close" data-sp-act="close-inherit" aria-label="关闭"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>' +
        '<div class="sp-inh-bd">' + bodyHtml + "</div></div>";
      return;
    }
    var listHtml = cand.map(function (a) {
      var uid = String(a.uid);
      return '<div class="sp-inh-row" role="checkbox" data-inh-uid="' + esc(uid) + '" tabindex="0">' +
        '<span class="sp-cbox"></span>' +
        '<div class="sp-inh-info"><b>' + esc(memberLabel(a)) + "</b><span>账号标识 " + esc(uid.slice(0, 10)) + "</span></div>" +
        '<span class="sp-chip-mini plain">未入圈</span>' +
      "</div>";
    }).join("");

    bodyHtml =
      '<p class="sp-inh-lead">选择要加入共享圈的账号。默认只让它<b>接收</b>圈内共享对话，不影响其它圈外账号。</p>' +
      '<div class="sp-inh-list">' + listHtml + "</div>" +
      '<label class="sp-opt-line"><input type="checkbox" id="inhContribute" class="chk"><span><b>双向共享</b>：把它已有的本地对话也分享进圈<span class="sp-opt-sub">（默认不勾 = 它只接收，不外传它自己的私有对话）</span></span></label>' +
      '<label class="sp-opt-line"><input type="checkbox" id="inhFillNow" class="chk" checked><span><b>立即把圈内已有的共享对话复制补齐给它</b><span class="sp-opt-sub">（内容一样的自动跳过，原号保留）</span></span></label>' +
      '<div id="inhPreviewText" class="sp-preview"></div>';

    m.innerHTML = '<div class="sp-inh-card" role="dialog" aria-modal="true" aria-label="同步策略到新增账号">' +
      '<div class="sp-inh-hd"><div><h3>同步策略到新增账号</h3><p>加入共享圈并沿用当前已配好的规则</p></div>' +
      '<button type="button" class="sp-dw-close" data-sp-act="close-inherit" aria-label="关闭"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>' +
      '<div class="sp-inh-bd">' + bodyHtml + "</div>" +
      '<div class="sp-inh-ft">' +
        '<span class="sp-inh-ft-note">原账号对话始终保留</span>' +
        '<div class="sp-inh-ft-btns"><button type="button" class="btn" id="inhCancel" data-sp-act="close-inherit">取消</button>' +
        '<button type="button" class="btn primary" id="inhApply">应用并立即同步</button></div>' +
      "</div></div>";
    syncInheritUi();
  }

  function openInherit(preselectUids) {
    inheritPreselect = Array.isArray(preselectUids) && preselectUids.length ? preselectUids.slice() : null;
    var d = getData();
    lastData = d;
    var cand = inheritCandidates(d);
    var sel = {};
    cand.forEach(function (a) {
      sel[String(a.uid)] = inheritPreselect ? (inheritPreselect.map(String).indexOf(String(a.uid)) >= 0) : true;
    });
    inhState = { selected: sel, contribute: false, fillNow: true };
    inheritOpen = true;
    var m = ensureInheritDom();
    m.hidden = false;
    renderInherit(d);
  }

  function closeInherit() {
    inheritOpen = false;
    var m = document.getElementById("spInheritMask");
    if (m) m.hidden = true;
  }

  /* ---------------- 动作与跳转 ---------------- */
  function loadAndRefresh() {
    var B = bridge();
    var p = (B && typeof B.loadState === "function") ? Promise.resolve(B.loadState({ force: true })).catch(function () {}) : Promise.resolve();
    return p.then(function () {
      renderAll(true);
    });
  }

  function doAction(payload, opts) {
    opts = opts || {};
    var B = bridge();
    if (!B || typeof B.postAction !== "function") {
      toast("服务连接未就绪，请稍后再试", "err");
      return Promise.resolve(null);
    }
    var key = opts.key || (payload.action + (payload.to_uids ? ":" + payload.to_uids.join(",") : "") + (payload.target_uids ? ":" + payload.target_uids.join(",") : ""));
    if (pendingKeys[key]) {
      if (key === "share_fill_all_shared") toast("同步补齐正在进行中，请稍候再试", "warn");
      return Promise.resolve(null);
    }
    pendingKeys[key] = true;
    if (key === "share_fill_all_shared") setFillBusyUi(true);
    var btn = opts.btn;
    if (btn) { btn.disabled = true; btn.setAttribute("data-busy", "1"); }
    var isInherit = payload.action === "share_inherit_apply";

    return Promise.resolve(B.postAction(payload)).then(function (r) {
      if (!r || r.ok !== true) {
        var msg = isInherit
          ? ((r && (r.report || (r.error && r.error.message) || r.message)) || "同步未完成")
          : ((r && r.error && r.error.message) || (r && r.report) || (r && r.message) || "操作未完成");
        toast(msg, "err");
        return loadAndRefresh().then(function () { return r; }, function () { return r; });
      }
      var hasErrs = !!(r.errors && r.errors.length);
      if (!opts.silentToast) {
        if (isInherit) {
          var incomplete = Number(r.incomplete_count || 0) > 0;
          if (hasErrs || incomplete) {
            var wtxt = r.report || ("部分同步未完成：已复制 " + num(r.copied, 0) + " 份，仍有 " + Math.max(1, Number(r.incomplete_count || 0)) + " 项未完成（可查看报告后重试）");
            if (wtxt.length > 120) wtxt = wtxt.slice(0, 120) + "…";
            toast(wtxt, "warn");
          } else {
            toast(r.report || opts.okText || "已完成", "ok");
          }
        } else {
          toast(r.report || opts.okText || "已完成", hasErrs ? "warn" : "ok");
        }
      }
      var crHint = r.client_restart_hint || (r.setup && r.setup.fill && r.setup.fill.client_restart_hint) || "";
      if (crHint) setTimeout(function () { toast(crHint, "warn"); }, 450);
      return loadAndRefresh().then(function () { return r; }, function () { return r; });
    }).catch(function (e) {
      toast((e && e.message) ? e.message : "操作请求失败，请重试", "err");
      return null;
    }).then(function (r) {
      delete pendingKeys[key];
      if (key === "share_fill_all_shared") setFillBusyUi(false);
      if (btn && btn.isConnected) { btn.disabled = false; btn.removeAttribute("data-busy"); }
      return r;
    });
  }

  function openGuideFromPanel() {
    closeDrawer();
    closeInherit();
    var S = window.WBTSettings;
    if (S && typeof S.openGuide === "function") {
      try { S.openGuide(); } catch (e) { toast("配置向导打开失败，请稍后再试", "err"); }
    } else {
      toast("配置向导尚未加载完成，请稍候再试", "err");
    }
  }

  function goGroups() {
    closeDrawer();
    closeInherit();
    var B = bridge();
    if (B && typeof B.setView === "function") B.setView("migration");
    if (B && typeof B.setMgTab === "function") B.setMgTab("groups");
  }

  function goRelay() {
    closeDrawer();
    closeInherit();
    var B = bridge();
    if (B && typeof B.setView === "function") B.setView("accounts");
    setTimeout(function () {
      var el = document.getElementById("relayCard");
      if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
    }, 120);
  }

  function onActionClick(act, el) {
    switch (act) {
      case "open-guide": openGuideFromPanel(); break;
      case "close-banner":
        try { localStorage.setItem("wbt-share-banner-closed", "1"); } catch (e) {}
        renderBanner(getData());
        break;
      case "fill-all":
        doAction({ action: "share_fill_now" }, { btn: el, key: "share_fill_all_shared" });
        break;
      case "open-inherit":
        openInherit(null);
        break;
      case "inherit-new": {
        var na = getShareStatus(getData()).new_accounts || [];
        openInherit(na.map(function (a) { return a.uid; }));
        break;
      }
      case "dismiss-new": {
        var uids = (getShareStatus(getData()).new_accounts || []).map(function (a) { return a.uid; });
        doAction({ action: "share_dismiss_hint", uids: uids }, { btn: el });
        break;
      }
      case "lane-return":
        doAction({ action: "lane_return_global" }, { btn: el });
        break;
      case "go-groups": goGroups(); break;
      case "go-relay": goRelay(); break;
      case "close-drawer": closeDrawer(); break;
      case "dismiss-fill-report": {
        var ssNow = getShareStatus(getData());
        dismissedFillReportSig = String(ssNow.last_fill_at || "") + "|" + String(ssNow.last_report || "");
        renderDrawer(getData());
        DRAWER_SIG = drawerSig(getData(), drawerTab);
        break;
      }
      case "close-inherit": closeInherit(); break;
      default: break;
    }
  }

  function handleChange(e) {
    var t = e.target;
    if (!t) return;
    if (t.getAttribute("data-sp-act") === "lane-min") {
      var v = Number(t.value);
      doAction({ action: "lane_set_protect", minutes: v }, { okText: "临时保护时长已更新" }).then(function (r) {
        // 失败时恢复原值（loadState 已刷新则无需处理）
        if (r && r.ok === false) renderAll(true);
      });
      return;
    }
    if (t.id === "inhContribute") { inhState.contribute = !!t.checked; syncInheritUi(); return; }
    if (t.id === "inhFillNow") { inhState.fillNow = !!t.checked; syncInheritUi(); return; }
  }

  function handleClick(e) {
    var t = e.target;
    if (!t || !t.closest) return;

    if (t.closest("#wbSyncPill")) { openDrawer("sync"); return; }

    if (t.closest("#spDrawerMask")) { closeDrawer(); return; }

    var tabBtn = t.closest("[data-sptab]");
    if (tabBtn && t.closest("#spDrawer")) {
      openDrawer(tabBtn.getAttribute("data-sptab"));
      return;
    }

    var fillBtn = t.closest("[data-sp-fill-uid]");
    if (fillBtn && (t.closest("#wbShareBannerMount") || t.closest("#spDrawer"))) {
      var uid = fillBtn.getAttribute("data-sp-fill-uid");
      if (uid) doAction({ action: "share_fill_now", to_uids: [uid] }, { btn: fillBtn, key: "share_fill_all_shared" });
      return;
    }

    var row = t.closest("[data-inh-uid]");
    if (row && t.closest("#spInheritMask")) {
      var uid2 = row.getAttribute("data-inh-uid");
      inhState.selected[uid2] = !inhState.selected[uid2];
      syncInheritUi();
      return;
    }

    if (t.id === "inhApply" && t.closest("#spInheritMask")) {
      var uids = [];
      var d0 = getData();
      inheritCandidates(d0).forEach(function (a) {
        if (inhState.selected[String(a.uid)]) uids.push(a.uid);
      });
      if (!uids.length) { toast("请先勾选至少 1 个要加入共享圈的账号", "err"); return; }
      doAction({
        action: "share_inherit_apply",
        target_uids: uids,
        contribute_own: !!inhState.contribute,
        fill_now: !!inhState.fillNow
      }, { btn: t }).then(function (r) {
        // 只有全部成功（无 errors 且无未完成项）才关弹窗；部分/全部失败保留弹窗供重试（toast 由 doAction 统一弹）
        if (inheritFullyOk(r)) closeInherit();
      });
      return;
    }

    var actBtn = t.closest("[data-sp-act]");
    if (actBtn && (t.closest("#wbShareBannerMount") || t.closest("#spDrawer") || t.closest("#spInheritMask"))) {
      onActionClick(actBtn.getAttribute("data-sp-act"), actBtn);
    }
  }

  function handleInheritMaskClick(e) {
    if (e.target && e.target.id === "spInheritMask") closeInherit();
  }

  function otherModalOpen() {
    var sels = [
      ".modal-mask.show", "#stMask:not([hidden])", "#stGuideMask:not([hidden])",
      "#mgModal.show", "#sessMask.show", "#mgDrawerMask:not([hidden])",
      "#modalMask.show", "#loginMask.show"
    ];
    for (var i = 0; i < sels.length; i++) {
      try { if (document.querySelector(sels[i])) return true; } catch (e) {}
    }
    return false;
  }

  function onKeydown(e) {
    if (!e || (e.key !== "Escape" && e.key !== "Esc")) return;
    if (hasOpenCsel()) return;
    var im = document.getElementById("spInheritMask");
    if (im && !im.hidden) {
      if (otherModalOpen()) return; // 让顶层查看器等浮层先响应 Esc（otherModalOpen 不含 spInheritMask）
      e.stopPropagation(); e.preventDefault();
      closeInherit();
      return;
    }
    if (drawerOpen) {
      if (otherModalOpen()) return;
      e.stopPropagation(); e.preventDefault();
      closeDrawer();
    }
  }

  /* ---------------- 状态同步与总刷新 ---------------- */
  function renderAll(force) {
    var d = getData();
    lastData = d;
    var ps = pillSig(d), bs = bannerSig(d);
    if (force || ps !== PILL_SIG) { renderPill(d); PILL_SIG = ps; }
    if (force || bs !== BANNER_SIG) { renderBanner(d); BANNER_SIG = bs; }
    if (drawerOpen) {
      var ds = drawerSig(d, drawerTab);
      if (force || ds !== DRAWER_SIG) {
        if (force || !hasOpenCsel()) {
          var bd = document.querySelector("#spDrawer .sp-drawer-bd");
          var top = bd ? bd.scrollTop : 0;
          renderDrawer(d);
          var bd2 = document.querySelector("#spDrawer .sp-drawer-bd");
          if (bd2) bd2.scrollTop = top;
          DRAWER_SIG = ds;
        }
      }
    }
    if (inheritOpen) {
      // 保持弹窗表单勾选，仅在候选列表结构变化时重绘
      var im = document.getElementById("spInheritMask");
      var sigCand = JSON.stringify(inheritCandidates(d).map(function (a) { return String(a.uid); }));
      if (im && im.dataset.spCandSig !== sigCand) renderInherit(d);
      im.dataset.spCandSig = sigCand;
    }
  }

  function onState(st) {
    try {
      var stObj = st || {};
      if (stObj.view) lastOuterView = stObj.view;
      var d = (stObj.data && typeof stObj.data === "object") ? stObj.data : stObj;
      lastData = d;
      renderAll(false);
    } catch (e) {}
  }

  function refresh() {
    try { renderAll(true); } catch (e) {}
  }

  function ensureMounts() {
    var okPill = !!pillMount() || !!document.querySelector(".topbar-actions");
    var okBanner = !!document.getElementById("wbShareBannerMount");
    if (okPill || okBanner) renderAll(true);
    return okPill && okBanner;
  }

  function watchMounts() {
    if (ensureMounts()) return;
    var done = false;
    function stop() {
      if (done) return;
      done = true;
      if (mountObserver) { try { mountObserver.disconnect(); } catch (e) {} mountObserver = null; }
    }
    try {
      mountObserver = new MutationObserver(function () {
        var okPill = !!pillMount() || !!document.querySelector(".topbar-actions");
        var okBanner = !!document.getElementById("wbShareBannerMount");
        if (okPill || okBanner) renderAll(true);
        if (okPill && okBanner) stop();
      });
      mountObserver.observe(document.body, { childList: true, subtree: true });
      setTimeout(stop, 5000);
    } catch (e) { stop(); }
  }

  function bindEvents() {
    document.addEventListener("click", handleClick);
    document.addEventListener("change", handleChange);
    window.addEventListener("keydown", onKeydown, true);
    var im = ensureInheritDom();
    im.addEventListener("click", handleInheritMaskClick);
    // 键盘可达性：继承多选行 Enter/Space 切换
    im.addEventListener("keydown", function (e) {
      if (e.target && e.target.hasAttribute("data-inh-uid") && (e.key === " " || e.key === "Enter")) {
        e.preventDefault();
        var k = e.target.getAttribute("data-inh-uid");
        inhState.selected[k] = !inhState.selected[k];
        syncInheritUi();
      }
    });
  }

  function init() {
    ensureDrawerDom();
    ensureInheritDom();
    bindEvents();
    watchMounts();
    onState(bridge() && typeof bridge().getState === "function" ? bridge().getState() : {});
  }

  window.WBTSharePanel = {
    openInherit: openInherit,
    openDrawer: openDrawer,
    closeDrawer: closeDrawer,
    refresh: refresh,
    onState: onState
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
