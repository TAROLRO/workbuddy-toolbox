/* 生成 README 用的演示快照（全部为虚构数据，不含任何真实账号信息）。
 *
 * 做法：用真实的 index.html + app.js + app.css，在 jsdom 里喂入虚构的 /api/state 与 /api/travel，
 * 等界面渲染完成后把 DOM 导出成自包含的静态 HTML，再用无头浏览器截图。
 *
 * 用法（需要 Node 18+ 与 jsdom）：
 *   npm i jsdom            # 或设置 NODE_PATH 指向已安装 jsdom 的 node_modules
 *   node docs/mock/build_snapshots.js
 * 然后用任意无头浏览器打开 docs/mock/*.html 截图，例如：
 *   chrome --headless=new --hide-scrollbars --window-size=1440,1000 \
 *          --screenshot=docs/screenshots/overview.png file://.../docs/mock/overview.html
 */
const fs = require("fs");
const path = require("path");
const { JSDOM, VirtualConsole } = require("jsdom");

const ROOT = path.resolve(__dirname, "..", "..");
const WEB = path.join(ROOT, "skills", "workbuddy-toolbox", "web");
const OUT = __dirname;

const appjs = fs.readFileSync(path.join(WEB, "assets", "app.js"), "utf8");
const appcss = fs.readFileSync(path.join(WEB, "assets", "app.css"), "utf8");
const pageHtml = fs.readFileSync(path.join(WEB, "index.html"), "utf8")
  .replace("%%TOKEN%%", () => "demo-token")
  .replace("%%VERSION%%", () => "1.3.3")
  .replace('<script src="/assets/app.js"></script>',
    () => "<script>" + appjs.split("</script>").join("<\\/script>") + "</script>");

/* ---------- 虚构数据 ---------- */
const iso = (minAgo) => new Date(Date.now() - minAgo * 60000).toISOString();
const dayStr = (i) => new Date(Date.now() - (6 - i) * 86400000).toISOString().slice(0, 10);

function pkg(name, code, remain, size, expire) {
  return { name: name, package_code: code, source: "free", remain: remain, size: size, expire_at: expire, expired_at: "" };
}

function creditsOf(total, groups, packages) {
  return { total: total, subscription: "体验版", is_paid_user: false, groups: groups, packages: packages, expiring_soon: packages[0] || null };
}

function usageOf(scale, account) {
  const by_day = [];
  for (let i = 0; i < 7; i++) {
    const credits_used = Math.round((96 + ((i * 37) % 78)) * scale * 100) / 100;
    const tokens_prompt = Math.round((1800000 + ((i * 911) % 820000)) * scale);
    const tokens_completion = Math.round((96000 + ((i * 173) % 52000)) * scale);
    by_day.push({
      date: dayStr(i), credits_used: credits_used, tokens_prompt: tokens_prompt,
      tokens_completion: tokens_completion, tokens_total: tokens_prompt + tokens_completion,
      model_records: Math.round((34 + ((i * 13) % 26)) * scale),
    });
  }
  const totals = by_day.reduce(function (a, x) {
    return {
      credits_used: a.credits_used + x.credits_used, tokens_prompt: a.tokens_prompt + x.tokens_prompt,
      tokens_completion: a.tokens_completion + x.tokens_completion, tokens_total: a.tokens_total + x.tokens_total,
      model_records: a.model_records + x.model_records,
    };
  }, { credits_used: 0, tokens_prompt: 0, tokens_completion: 0, tokens_total: 0, model_records: 0 });
  totals.credits_used = Math.round(totals.credits_used * 100) / 100;
  return {
    days: 7, by_day: by_day, totals: totals,
    top_sessions_by_credits: [
      { session_id: "demo-session-1", title: "整理项目结构与依赖", account: account, credits_used: 212.4 },
      { session_id: "demo-session-2", title: "写一个命令行小工具", account: account, credits_used: 148.9 },
      { session_id: "demo-session-3", title: "修复登录接口超时", account: account, credits_used: 96.2 },
      { session_id: "demo-session-4", title: "对比两种缓存策略", account: account, credits_used: 54.7 },
    ],
    transcripts_found: 6,
    note: "本机统计口径：仅统计本机对话日志中的模型调用记录。",
  };
}

const ACCTS = [
  { name: "主号", uid: "demo-uid-1", nickname: "演示主号", active: true, bound: true, ok: true, state: "ok",
    total: 1280, remain: 120, expiry: "2026-12-31 23:59:59", checked: true, streak: 12 },
  { name: "小号 A", uid: "demo-uid-2", nickname: "小号 A", active: false, bound: true, ok: true, state: "ok",
    total: 256, remain: 40, expiry: "2027-01-19 13:08:53", checked: true, streak: 5 },
  { name: "小号 B", uid: "demo-uid-3", nickname: "小号 B", active: false, bound: true, ok: false, state: "failed",
    error: "连接超时（TIMEOUT）", error_code: "TIMEOUT", lastTotal: 88, lastRemain: 12, expiry: "2027-01-19 00:00:10" },
  { name: "小号 C", uid: "demo-uid-4", nickname: "小号 C", active: false, bound: true, ok: false, state: "unauthorized",
    error: "登录已失效（HTTP 401）", error_code: "AUTH_REJECTED", needs_relogin: true, lastTotal: 42, lastRemain: 6,
    expiry: "2027-01-19 11:12:03" },
];

function checkinOf(a) {
  return {
    active: true, today_checked_in: !!a.checked, daily_credit: 100, today_credit: a.checked ? 100 : 0,
    streak_days: a.streak || 0, total_credits: (a.streak || 0) * 100, season: 10, end_time: "2026-12-31 23:59:59",
  };
}

function demoState() {
  const full = ACCTS.map(function (a) {
    return {
      name: a.name, uid: a.uid, nickname: a.nickname, active: a.active, bound: a.bound,
      ok: a.ok, error: a.error || null, error_code: a.error_code || null, state: a.state,
      checked_at: iso(3), last_ok_at: a.ok ? iso(3) : iso(240),
      last_credits: a.ok ? null : { total: a.lastTotal, subscription: "体验版", earliest_expiry: a.expiry, earliest_remain: a.lastRemain },
      needs_relogin: !!a.needs_relogin,
      credits: a.ok ? creditsOf(a.total,
        [{ name: "套餐基础积分", remain: Math.round(a.total * 0.35), total: 500 }, { name: "平台奖励积分", remain: a.total - Math.round(a.total * 0.35), total: 1500 }],
        [pkg("体验版套餐", "PKG-DEMO-1", a.remain, 500, a.expiry), pkg("运营活动包", "PKG-DEMO-2", a.total - a.remain, 1500, "2027-01-19 13:08:53")]) : null,
      checkin: a.ok ? checkinOf(a) : null,
      last_checkin_at: null, last_checkin_result: null, last_checkin_report: null,
      usage: a.ok ? usageOf(a.active ? 1 : 0.55, a.nickname) : null,
    };
  });

  const poolAccounts = full.map(function (f, i) {
    const a = ACCTS[i];
    return {
      name: f.name, uid: f.uid, nickname: f.nickname, active: f.active, bound: f.bound,
      total: a.ok ? a.total : null, subscription: "体验版",
      earliest_expiry: a.expiry, earliest_remain: a.ok ? a.remain : null,
      today_checked_in: a.ok ? !!a.checked : null, streak_days: a.ok ? a.streak : null,
      ok: f.ok, error: f.error, error_code: f.error_code, state: f.state, needs_relogin: f.needs_relogin,
      checked_at: f.checked_at, last_ok_at: f.last_ok_at, last_credits: f.last_credits,
      rank: i + 1, next: i === 1,
    };
  });

  const okAccts = ACCTS.filter(function (a) { return a.ok; });
  const aggregate = {
    total: okAccts.reduce(function (s, a) { return s + a.total; }, 0),
    groups: [
      { name: "套餐基础积分", remain: 536, total: 1000 },
      { name: "平台奖励积分", remain: 1000, total: 3000 },
    ],
    packages: okAccts.map(function (a) {
      return Object.assign(pkg("体验版套餐", "PKG-DEMO-1", a.remain, 500, a.expiry), { account: a.nickname, account_uid: a.uid });
    }),
    account_count: ACCTS.length,
    ok_count: okAccts.length,
    subscriptions: ["体验版", "体验版"],
    checkin: {
      total: ACCTS.length, checked: 2, pending: 0, unknown: 2,
      checked_names: ["演示主号", "小号 A"], pending_names: [], unknown_names: ["小号 B", "小号 C"],
      streak_days_sum: 17, daily_credit_sum: 200,
    },
  };

  const sessions = [
    ["demo-session-1", "整理项目结构与依赖", "14:40"],
    ["demo-session-2", "写一个命令行小工具", "11:05"],
    ["demo-session-3", "修复登录接口超时", "昨天 19:22"],
    ["demo-session-4", "对比两种缓存策略", "昨天 10:31"],
    ["demo-session-5", "生成周报草稿", "12-17 16:08"],
  ].map(function (s, i) {
    return {
      index: i + 1, id: s[0], title: s[1], updated_at: Date.now() - i * 3600000, updated: "2026-12-19 " + s[2],
      created: "2026-12-18 09:00", cwd: "C:/Users/demo/Projects/demo-project", space: "demo-project",
      has_transcript: true, uid: "demo-uid-1",
    };
  });

  return {
    ok: true, version: "1.3.3", generated_at: iso(1), days: 7, errors: [],
    account: { name: "主号", uid: "demo-uid-1", nickname: "演示主号" },
    credits: full[0].credits,
    checkin: full[0].checkin,
    usage: full[0].usage,
    usage_all: usageOf(1.55, "演示主号"),
    accounts: ACCTS.map(function (a) { return { name: a.name, uid: a.uid, nickname: a.nickname, active: a.active, state: a.state }; }),
    accounts_full: full,
    aggregate: aggregate,
    pool: { accounts: poolAccounts, recommended_next: "小号 A", threshold: 30 },
    sessions: sessions,
    local_accounts: [{
      uid: "demo-uid-1", name: "主号", nickname: "演示主号", bound: true, active: true, session_count: 5,
      last_updated: Date.now(), last_updated_text: "2026-12-19 14:40", label: "主号（演示主号）",
    }],
    autostart: {
      installed: true, backend: "task", task: "WorkBuddyToolbox-Daemon",
      tasks: ["WorkBuddyToolbox-Daemon", "WorkBuddyToolbox-Web"], travel_time: "08:00",
      task_detail: { "要运行的任务": "pythonw.exe wb_toolbox.py daemon --silent --delay 45" },
      startup_script: null, daemon_running: true, daemon_pid: 10000,
    },
    travel_auto: {
      enabled: true, builtin: true, time: "08:00", claim_delay_sec: 15000,
      pending: [], run_day: dayStr(6), last_trigger: "startup", last_at: Math.round(Date.now() / 1000) - 600,
      last_summary: "演示主号：今日已派过；小号 A：今日已派过", last_claim: { at: Math.round(Date.now() / 1000) - 3600, name: "演示主号", report: "已领取旅行奖励 7 积分" },
    },
    config: { relay_auto: false, relay_threshold: 30, relay_every_min: 5 },
    client_running: true, client_launchable: true,
    login_requests: [], switch_state: null,
  };
}

function demoTravel() {
  const arrive = Math.round(Date.now() / 1000) + 3600;
  return {
    ok: true, generated_at: iso(1),
    accounts: [
      { name: "主号", target: "主号", uid: "demo-uid-1", nickname: "演示主号", active: true, bound: true, ok: true,
        label: "arrived", state: "arrived", location_name: "咖啡馆", depart_at: arrive - 10800, arrive_at: arrive - 1800,
        record_id: 100001, reward_credit: 7, daily_limit_reached: true, can_depart: false, can_claim: true, error: null },
      { name: "小号 A", target: "小号 A", uid: "demo-uid-2", nickname: "小号 A", active: false, bound: true, ok: true,
        label: "untraveled", state: "idle", location_name: "", depart_at: 0, arrive_at: 0,
        record_id: 0, reward_credit: null, daily_limit_reached: false, can_depart: true, can_claim: false, error: null },
      { name: "小号 B", target: "小号 B", uid: "demo-uid-3", nickname: "小号 B", active: false, bound: true, ok: true,
        label: "traveling", state: "traveling", location_name: "海边", depart_at: arrive - 3600, arrive_at: arrive,
        record_id: 100002, reward_credit: null, daily_limit_reached: false, can_depart: false, can_claim: false, error: null },
      { name: "小号 C", target: "小号 C", uid: "demo-uid-4", nickname: "小号 C", active: false, bound: true, ok: true,
        label: "finished", state: "idle", location_name: "", depart_at: 0, arrive_at: 0,
        record_id: 0, reward_credit: 0, daily_limit_reached: true, can_depart: false, can_claim: false, error: null },
    ],
  };
}

/* ---------- 渲染并导出 ---------- */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function snapshot(opts) {
  const state = demoState();
  const travel = demoTravel();
  const vc = new VirtualConsole();
  vc.on("jsdomError", (e) => console.error("JSDOM ERROR:", e.message, (e.detail && e.detail.stack) || ""));
  vc.on("error", (...a) => console.error("console.error:", ...a));
  const dom = new JSDOM(pageHtml, {
    url: "http://127.0.0.1:8765/?view=" + (opts.view || "overview"),
    runScripts: "dangerously",
    pretendToBeVisual: true,
    virtualConsole: vc,
    beforeParse(window) {
      window.WBT_TOKEN = "demo-token";
      const rawSetTimeout = window.setTimeout.bind(window);
      window.setTimeout = function (fn, ms) { return rawSetTimeout(fn, Math.min(Number(ms) || 0, 25)); };
      window.matchMedia = function () { return { matches: false, addEventListener() {}, removeEventListener() {} }; };
      window.open = function () { return null; };
      Object.defineProperty(window.navigator, "clipboard", { value: { writeText: async () => {} }, configurable: true });
      window.fetch = async function (url, init) {
        const u = String(url);
        const body = init && init.body ? JSON.parse(init.body) : null;
        const json = (obj) => ({ status: 200, json: async () => obj });
        if (u.indexOf("/api/state") === 0) return json(state);
        if (u === "/api/travel") return json(travel);
        if (u === "/api/action") return json({ ok: true, report: "演示环境不执行任何操作", result: (body && body.action) || "OK" });
        if (u.indexOf("/api/insights") === 0) return json({ ok: true, empty: true });
        if (u.indexOf("/api/sessions") === 0) return json({ ok: true, sessions: state.sessions });
        return json({ ok: true });
      };
    },
  });

  const win = dom.window, doc = win.document;
  const waitFor = async (fn, ms) => {
    const t0 = Date.now();
    while (Date.now() - t0 < (ms || 4000)) { try { if (fn()) return true; } catch (e) {} await sleep(25); }
    return false;
  };

  if (opts.view === "accounts") {
    const ok = await waitFor(() => doc.querySelectorAll("#poolGrid .pool-card").length >= 4, 6000);
    if (!ok) console.error("TIMEOUT: pool cards not rendered");
  } else {
    const ok = await waitFor(() => doc.querySelector("#creditAmount") && doc.querySelector("#creditAmount").textContent !== "—", 6000);
    if (!ok) {
      console.error("TIMEOUT: overview not rendered; creditAmount=" +
        (doc.querySelector("#creditAmount") || {}).textContent + " err=" +
        ((doc.querySelector("#errText") || {}).textContent || ""));
    }
  }
  if (opts.mode === "travel") {
    const sel = doc.querySelector("#cardModeSel");
    sel.value = "travel";
    sel.dispatchEvent(new win.Event("change", { bubbles: true }));
    await waitFor(() => doc.querySelectorAll("#checkinList .ck-row").length >= 4, 6000);
  }
  await sleep(120);

  doc.querySelectorAll("script").forEach((s) => s.remove());
  doc.querySelectorAll('link[rel="stylesheet"]').forEach((l) => l.remove());
  const style = doc.createElement("style");
  style.textContent = appcss;
  doc.head.appendChild(style);
  doc.documentElement.setAttribute("data-theme", opts.theme || "light");
  // 图表在 jsdom 里没有布局尺寸，导出前移除，避免截图出现空白图表卡
  ["#chartCredits", "#chartTokens"].forEach((sel) => {
    const el = doc.querySelector(sel);
    if (el) { const card = el.closest(".card"); if (card) card.remove(); }
  });
  const toasts = doc.querySelector("#toasts");
  if (toasts) toasts.innerHTML = "";
  // <select> 的当前值不会写进 outerHTML，导出前补上 selected，否则截图里下拉显示会与实际模式不符
  doc.querySelectorAll("select").forEach((sel) => {
    Array.from(sel.options).forEach((o) => {
      if (o.value === sel.value) o.setAttribute("selected", "selected");
      else o.removeAttribute("selected");
    });
  });
  // 同理：输入框的值与开关状态也要落到属性上
  doc.querySelectorAll("input").forEach((inp) => {
    if (inp.type === "checkbox" || inp.type === "radio") {
      if (inp.checked) inp.setAttribute("checked", "checked");
      else inp.removeAttribute("checked");
    } else {
      inp.setAttribute("value", inp.value || "");
    }
  });

  const out = path.join(OUT, opts.file);
  fs.writeFileSync(out, "<!DOCTYPE html>\n" + doc.documentElement.outerHTML, "utf8");
  console.log("written", path.relative(ROOT, out));
  dom.window.close();
}

(async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  await snapshot({ view: "overview", mode: "checkin", theme: "light", file: "overview.html" });
  await snapshot({ view: "overview", mode: "travel", theme: "light", file: "overview-travel.html" });
  await snapshot({ view: "accounts", mode: "checkin", theme: "light", file: "accounts.html" });
  await snapshot({ view: "overview", mode: "travel", theme: "dark", file: "overview-travel-dark.html" });
})().catch((e) => { console.error("FAILED:", e); process.exit(1); });
