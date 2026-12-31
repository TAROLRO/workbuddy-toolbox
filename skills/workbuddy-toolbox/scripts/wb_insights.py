#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""上下文洞察（Context Insights）：增量索引 + 聚合。

数据源
    ~/.workbuddy/projects/<工作区>/<会话 id>.jsonl
    ~/.workbuddy/projects/<工作区>/<会话 id>/subagents/agent-*.jsonl
索引库
    ~/.workbuddy/toolbox/insights.db（SQLite，按 路径 + mtime + size 增量）

口径说明（与面板上显示的文案一一对应）
    - 「计费 Token」= 每次模型请求服务商报告的 prompt + completion 逐次累加。
    - 「积分」= 每次请求 rawUsage.credit 累加（本机真实计费，不是估价）。
    - 「缓存命中率」= cached_tokens / prompt_tokens。
    - 「构成」= 每轮 context-usage 官方投影（systemPrompt / conversation / tools / mcp / skills）
      的占比，折算到该轮内每次请求的 prompt tokens；输出侧按 reasoning_tokens 拆成推理与回答。
      没有投影的请求不计入构成，并单独返回 comp_missing_tokens 以便界面如实标注。
    - 「活跃时长」= 相邻记录时间差累加，单次间隔超过 5 分钟视为空闲不计。
"""

import hashlib
import json
import os
import re
import sqlite3
import threading
import time
from datetime import date, datetime, timedelta

IDLE_GAP_MS = 5 * 60 * 1000

COMP_KEYS = ("systemPrompt", "conversation", "tools", "mcp", "skills")
COMP_LABEL = {
    "systemPrompt": "系统提示词",
    "conversation": "对话与结果",
    "tools": "工具定义",
    "mcp": "MCP 工具",
    "skills": "技能注入",
    "reasoning": "推理",
    "answer": "回答",
}
COMP_ORDER = ("systemPrompt", "tools", "mcp", "skills", "conversation", "reasoning", "answer")

_PREFILTER = ('"usage"', '"function_call"', '"message"', '"reasoning"', '"context-usage"',
              '"turnFileChanges"', '"skillSelections"', '"compaction"')

_UQ_RE = re.compile(r"<user_query\b[^>]*>(.*?)</user_query\s*>", re.IGNORECASE | re.DOTALL)
_INJ_RE = re.compile(
    r"<(system-reminder|user_info|identity_context|project_context|memory|additional-data|"
    r"available_deferred_tools|connector-status|compact-summary|user_query|skill)\b[^>]*>.*?</\1\s*>",
    re.IGNORECASE | re.DOTALL,
)
_TAG_RE = re.compile(r"<[^>]{1,200}>")
_SEG_SPLIT_RE = re.compile(r"\|\||&&|;|\||\n")
_ENV_ASSIGN_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")
_SHELL_NOISE = {"cd", "export", "set", "then", "do", "if", "for", "while", "else", "fi", "done",
                "return", "exit", "true", "false", "test", "{",
                # heredoc / 内联脚本里的语句首词，不是被执行的程序
                "import", "from", "def", "class", "const", "let", "var", "function", "print",
                "raise", "with", "try", "except", "elif", "lambda", "await", "async", "pass",
                "break", "continue", "yield", "assert", "global", "nonlocal", "del"}

_INDEX_LOCK = threading.Lock()
_INDEX_STATE = {"running": False, "done": 0, "total": 0, "error": None, "last": 0.0, "current": ""}
# 待索引扫描结果短缓存 + 查询结果缓存（索引数据变更时 _QUERY_EPOCH 递增自动失效）
_PENDING_CACHE = {"t": 0.0, "has_work": False}
_PENDING_CACHE_LOCK = threading.Lock()
_PENDING_TTL = 15.0
_INDEX_MIN_INTERVAL = 20.0
_QUERY_CACHE = {}
_QUERY_CACHE_LOCK = threading.Lock()
_QUERY_EPOCH = [0]
_SCANNED_CACHE = {"t": 0.0, "count": 0, "db": None}
_SCANNED_LOCK = threading.Lock()


# ---------------------------------------------------------------------------
# 路径
# ---------------------------------------------------------------------------
def workbuddy_root():
    return os.environ.get("WORKBUDDY_CONFIG_DIR") or os.path.join(os.path.expanduser("~"), ".workbuddy")


def data_dir():
    return os.environ.get("WORKBUDDY_TOOLBOX_DIR") or os.path.join(workbuddy_root(), "toolbox")


def projects_dir():
    return os.environ.get("WORKBUDDY_TOOLBOX_PROJECTS") or os.path.join(workbuddy_root(), "projects")


def db_file():
    return os.environ.get("WORKBUDDY_TOOLBOX_DB") or os.path.join(workbuddy_root(), "workbuddy.db")


def index_path():
    return os.path.join(data_dir(), "insights.db")


# ---------------------------------------------------------------------------
# 索引库
# ---------------------------------------------------------------------------
SCHEMA = """
CREATE TABLE IF NOT EXISTS files(
  path TEXT PRIMARY KEY, session_id TEXT, is_sub INTEGER, mtime REAL, size INTEGER, indexed_at REAL,
  first_ts INTEGER, last_ts INTEGER, active_ms INTEGER, user_msgs INTEGER, assistant_msgs INTEGER,
  compactions INTEGER, file_changes INTEGER, ctx_tokens INTEGER, ctx_window INTEGER,
  first_user TEXT, title_ai TEXT, errors INTEGER
);
CREATE TABLE IF NOT EXISTS requests(
  path TEXT, session_id TEXT, turn_id TEXT, ts INTEGER, day TEXT, model TEXT,
  input INTEGER, output INTEGER, cached INTEGER, reason INTEGER, credit REAL,
  c_sys REAL, c_tools REAL, c_mcp REAL, c_skills REAL, c_conv REAL, c_reason REAL, c_answer REAL,
  covered INTEGER
);
CREATE INDEX IF NOT EXISTS requests_day ON requests(day);
CREATE INDEX IF NOT EXISTS requests_sid ON requests(session_id);
CREATE INDEX IF NOT EXISTS requests_path ON requests(path);
CREATE TABLE IF NOT EXISTS events(
  path TEXT, session_id TEXT, ts INTEGER, day TEXT, kind TEXT, key TEXT
);
CREATE INDEX IF NOT EXISTS events_day ON events(day);
CREATE INDEX IF NOT EXISTS events_kind ON events(kind, key);
CREATE INDEX IF NOT EXISTS events_path ON events(path);
CREATE TABLE IF NOT EXISTS messages(
  id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT, session_id TEXT, msg_idx INTEGER,
  ts INTEGER, role TEXT, text TEXT
);
CREATE INDEX IF NOT EXISTS messages_sid ON messages(session_id);
CREATE INDEX IF NOT EXISTS messages_path ON messages(path);
CREATE INDEX IF NOT EXISTS messages_ts ON messages(ts);
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
"""

# v2：新增 messages 表（对话正文，供全文检索与查看会话）；旧库首次打开时清空 files 触发一次全量重建
SCHEMA_VERSION = "2"
_MIGRATE_LOCK = threading.Lock()
# 每进程每库只做一次 DDL/迁移：(abspath(index_path), SCHEMA_VERSION) 就绪集合
_SCHEMA_READY = set()


def open_db():
    os.makedirs(data_dir(), exist_ok=True)
    key = (os.path.abspath(index_path()), SCHEMA_VERSION)
    with _MIGRATE_LOCK:
        need_init = key not in _SCHEMA_READY
    con = sqlite3.connect(index_path(), timeout=30)
    con.execute("PRAGMA busy_timeout=30000")
    con.execute("PRAGMA synchronous=NORMAL")
    if not need_init:
        return con
    try:
        with _MIGRATE_LOCK:
            if key not in _SCHEMA_READY:
                con.execute("PRAGMA journal_mode=WAL")
                con.executescript(SCHEMA)
                row = con.execute("SELECT v FROM meta WHERE k = 'schema_version'").fetchone()
                if not row or str(row[0]) != SCHEMA_VERSION:
                    con.execute("DELETE FROM requests")
                    con.execute("DELETE FROM events")
                    con.execute("DELETE FROM files")
                    con.execute("DELETE FROM messages")
                    con.execute("INSERT OR REPLACE INTO meta(k, v) VALUES('schema_version', ?)", (SCHEMA_VERSION,))
                con.commit()
                _SCHEMA_READY.add(key)
        return con
    except Exception:
        con.close()
        raise


def _schema_ready_reset():
    """DB 文件被外部删除重建等场景：清除就绪标记，下次 open_db 重新执行初始化。"""
    key = (os.path.abspath(index_path()), SCHEMA_VERSION)
    with _MIGRATE_LOCK:
        _SCHEMA_READY.discard(key)


def _with_db_retry(fn):
    """执行 fn(con)（con 自动关闭）；遇 'no such table' 时重建 schema 并重试一次。"""
    for attempt in range(2):
        con = open_db()
        try:
            return fn(con)
        except sqlite3.OperationalError as e:
            if attempt == 0 and "no such table" in str(e).lower():
                _schema_ready_reset()
                continue
            raise
        finally:
            con.close()


# ---------------------------------------------------------------------------
# 解析
# ---------------------------------------------------------------------------
def _visible_text(content):
    if isinstance(content, str):
        raw = content
    elif isinstance(content, list):
        parts = []
        for item in content:
            if isinstance(item, dict):
                t = item.get("text")
                if isinstance(t, str) and t.strip():
                    parts.append(t)
            elif isinstance(item, str):
                parts.append(item)
        raw = "\n".join(parts)
    else:
        return ""
    raw = raw.strip()
    if not raw:
        return ""
    m = _UQ_RE.search(raw)
    if m:
        raw = m.group(1)
    raw = _INJ_RE.sub(" ", raw)
    raw = _TAG_RE.sub(" ", raw)
    lines = [ln.strip() for ln in raw.splitlines() if ln.strip()]
    return " ".join(lines).strip()


MSG_TEXT_LIMIT = 20000
_MSG_WRAP_RE = re.compile(r"<" + "user_query" + r"\b[^>]*>(.*?)</" + "user_query" + r"\s*>", re.IGNORECASE | re.DOTALL)


def _message_text(content):
    """提取对话正文用于检索与阅读：保留换行，去掉注入块（system-reminder 等），不做泛化去标签以免误伤代码。"""
    if isinstance(content, str):
        raw = content
    elif isinstance(content, list):
        parts = []
        for item in content:
            if isinstance(item, dict):
                if item.get("type") in ("image_blob_ref", "input_image", "image"):
                    continue
                t = item.get("text")
                if isinstance(t, str) and t.strip():
                    parts.append(t)
            elif isinstance(item, str):
                parts.append(item)
        raw = "\n".join(parts)
    else:
        return ""
    raw = raw.strip()
    if not raw:
        return ""
    m = _MSG_WRAP_RE.search(raw)
    if m:
        raw = m.group(1)
    raw = _INJ_RE.sub("", raw)
    raw = raw.replace("\r\n", "\n").replace("\r", "\n")
    lines = [ln.rstrip() for ln in raw.split("\n")]
    while lines and not lines[0].strip():
        lines.pop(0)
    while lines and not lines[-1].strip():
        lines.pop()
    out = re.sub(r"\n{4,}", "\n\n\n", "\n".join(lines)).strip()
    return out[:MSG_TEXT_LIMIT]


def _split_segments(command):
    """按 && / || / ; / | / 换行切分命令，忽略引号内的分隔符。"""
    segs = []
    buf = []
    quote = None
    i = 0
    n = len(command)
    while i < n:
        ch = command[i]
        if quote:
            buf.append(ch)
            if ch == quote:
                quote = None
            i += 1
            continue
        if ch in ("'", '"'):
            quote = ch
            buf.append(ch)
            i += 1
            continue
        two = command[i:i + 2]
        if two in ("&&", "||"):
            segs.append("".join(buf))
            buf = []
            i += 2
            continue
        if ch in (";", "|", "\n"):
            segs.append("".join(buf))
            buf = []
            i += 1
            continue
        buf.append(ch)
        i += 1
    segs.append("".join(buf))
    return segs


def _programs(command):
    """从 shell 命令里提取实际执行的程序名（按段各取段首）。"""
    out = []
    if not command:
        return out
    for seg in _split_segments(command):
        seg = seg.strip()
        if not seg:
            continue
        toks = seg.split()
        i = 0
        while i < len(toks) and _ENV_ASSIGN_RE.match(toks[i]):
            i += 1
        if i >= len(toks):
            continue
        tok = toks[i].strip("\"'")
        if not tok or tok.startswith("-") or tok.startswith(">") or tok.startswith("$"):
            continue
        raw_tok = tok
        tok = os.path.basename(tok.replace("\\", "/"))
        tok = re.sub(r"\.(exe|cmd|bat|ps1|sh)$", "", tok, flags=re.IGNORECASE)
        if tok.isupper() and len(tok) <= 8:
            continue  # heredoc 结束标记（EOF / PY / SH …）
        tok = tok.lower()
        if not tok or len(tok) > 24 or tok in _SHELL_NOISE or tok.isdigit():
            continue
        if not re.match(r"^[a-z0-9_.\-+\u4e00-\u9fff]+$", tok):
            continue
        out.append(tok)
        if len(out) >= 6:
            break
    return out


def _tool_args(raw):
    if isinstance(raw, dict):
        return raw
    if not isinstance(raw, str) or not raw:
        return {}
    try:
        obj = json.loads(raw)
        return obj if isinstance(obj, dict) else {}
    except ValueError:
        return {}


def _day_of(ts):
    try:
        return datetime.fromtimestamp(ts / 1000.0).strftime("%Y-%m-%d")
    except (OverflowError, OSError, ValueError):
        return ""


_ORIGIN_TYPE_BYTES_RE = re.compile(rb'"type"\s*:\s*"toolbox-origin"')


def _has_origin_marker(path):
    """分块扫描文件是否存在真正的 toolbox-origin 标记行（避免把正文提及误判成标记）。"""
    try:
        with open(path, "rb") as bf:
            tail = b""
            while True:
                chunk = bf.read(262144)
                if not chunk:
                    return False
                data = tail + chunk
                if _ORIGIN_TYPE_BYTES_RE.search(data):
                    return True
                tail = data[-64:]
    except OSError:
        return False


def parse_transcript(path, session_id, is_sub):
    """单文件解析：返回 (file_row, request_rows, event_rows, message_rows)。"""
    reqs = []
    events = []
    messages = []
    msg_idx = 0
    snaps = []          # (ts, {category: tokens})
    seen_req = set()
    turns = set()
    prev_ts = None
    first_ts = 0
    last_ts = 0
    active_ms = 0
    user_msgs = assistant_msgs = 0
    compactions = 0
    comp_ids = set()
    file_changes = 0
    ctx_tokens = 0
    ctx_window = 0
    first_user = ""
    title_ai = ""
    errors = 0

    try:
        fh = open(path, "r", encoding="utf-8", errors="replace")
    except OSError:
        return None, [], [], []

    # 克隆副本隔离（E4）：带 toolbox-origin 标记的文件，标记之前的继承历史不计入 Token/积分/工具调用与活跃时长，
    # 只保留消息正文供全文检索与查看；非克隆文件 before_origin 恒为 False，行为完全不变。
    # 标记位于继承历史末尾（可能远超前 8KB），故用分块字节正则扫描全文件判断是否为克隆文件。
    is_clone_file = _has_origin_marker(path)
    before_origin = is_clone_file

    with fh:
        for line in fh:
            if before_origin:
                mobj = None
                if '"toolbox-origin"' in line:
                    try:
                        cand = json.loads(line)
                        if isinstance(cand, dict) and cand.get("type") == "toolbox-origin":
                            mobj = cand
                    except ValueError:
                        mobj = None
                if mobj is not None:
                    before_origin = False
                    mts = mobj.get("timestamp")
                    mts = int(mts) if isinstance(mts, (int, float)) else None
                    if not mts:
                        try:
                            mts = int(os.path.getmtime(path) * 1000)
                        except OSError:
                            mts = None
                    if mts:
                        if not first_ts or mts < first_ts:
                            first_ts = mts
                        if mts > last_ts:
                            last_ts = mts
                        prev_ts = mts
                    continue
            if not any(marker in line for marker in _PREFILTER):
                continue
            try:
                obj = json.loads(line)
            except ValueError:
                continue
            if not isinstance(obj, dict):
                continue
            rtype = obj.get("type")
            if before_origin:
                # 继承历史只索引消息文本供检索（不重复计用户/助手条数、时长、Token 或工具事件）
                if rtype == "message":
                    role = obj.get("role")
                    if role in ("user", "assistant") and not is_sub:
                        bts = obj.get("timestamp")
                        text = _message_text(obj.get("content"))
                        if text and len(text) > 1:
                            messages.append((path, session_id, msg_idx, int(bts or 0) if isinstance(bts, (int, float)) else 0, role, text))
                            msg_idx += 1
                    if role == "user" and not first_user and not is_sub:
                        btext = _visible_text(obj.get("content"))
                        if btext and len(btext) > 2:
                            first_user = btext[:160]
                continue
            ts = obj.get("timestamp")
            if not isinstance(ts, (int, float)):
                ts = None
            if ts:
                ts = int(ts)
                if not first_ts or ts < first_ts:
                    first_ts = ts
                if ts > last_ts:
                    last_ts = ts
                if prev_ts is not None and 0 < ts - prev_ts <= IDLE_GAP_MS:
                    active_ms += ts - prev_ts
                prev_ts = ts

            pd = obj.get("providerData")
            if not isinstance(pd, dict):
                pd = {}

            if rtype == "message":
                role = obj.get("role")
                if role in ("user", "assistant") and not is_sub:
                    text = _message_text(obj.get("content"))
                    if text and len(text) > 1:
                        messages.append((path, session_id, msg_idx, int(ts or 0), role, text))
                        msg_idx += 1
                if role == "user":
                    user_msgs += 1
                    if not first_user and not is_sub:
                        text = _visible_text(obj.get("content"))
                        if text and len(text) > 2:
                            first_user = text[:160]
                elif role == "assistant":
                    assistant_msgs += 1
                cid = pd.get("compactionId")
                if cid and cid not in comp_ids:
                    comp_ids.add(cid)
                    compactions += 1

            elif rtype == "context-usage":
                cats = obj.get("usageByCategory")
                if isinstance(cats, dict) and ts:
                    total = sum(float(cats.get(k) or 0) for k in COMP_KEYS)
                    if total > 0:
                        snaps.append((ts, {k: float(cats.get(k) or 0) / total for k in COMP_KEYS}))
                ct = obj.get("contextTokens")
                if isinstance(ct, (int, float)) and ct > ctx_tokens:
                    ctx_tokens = int(ct)
                cw = obj.get("contextWindow")
                if isinstance(cw, (int, float)) and cw > ctx_window:
                    ctx_window = int(cw)

            elif rtype in ("function_call", "function_call_result", "reasoning"):
                usage = pd.get("usage")
                if isinstance(usage, dict) and ts:
                    key = (pd.get("conversationRequestId"), pd.get("stepSeq"), pd.get("messageId"), ts)
                    if key not in seen_req:
                        seen_req.add(key)
                        raw = pd.get("rawUsage") if isinstance(pd.get("rawUsage"), dict) else {}
                        inp = int(usage.get("inputTokens") or raw.get("prompt_tokens") or 0)
                        out = int(usage.get("outputTokens") or raw.get("completion_tokens") or 0)
                        cached = 0
                        details = usage.get("inputTokensDetails")
                        if isinstance(details, list) and details and isinstance(details[0], dict):
                            cached = int(details[0].get("cached_tokens") or 0)
                        if not cached:
                            cached = int(raw.get("prompt_cache_hit_tokens") or raw.get("cached_tokens") or 0)
                        reason = 0
                        odet = usage.get("outputTokensDetails")
                        if isinstance(odet, list) and odet and isinstance(odet[0], dict):
                            reason = int(odet[0].get("reasoning_tokens") or 0)
                        if not reason:
                            reason = int(raw.get("completion_thinking_tokens") or 0)
                        credit = raw.get("credit")
                        try:
                            credit = float(credit or 0)
                        except (TypeError, ValueError):
                            credit = 0.0
                        turn_id = str(pd.get("conversationRequestId") or "")
                        if turn_id:
                            turns.add(turn_id)
                        reqs.append({
                            "ts": ts, "day": _day_of(ts), "turn": turn_id,
                            "model": str(pd.get("requestModelId") or pd.get("model") or ""),
                            "input": inp, "output": out, "cached": min(cached, inp) if inp else 0,
                            "reason": min(reason, out) if out else 0, "credit": credit,
                        })

                if rtype == "function_call":
                    name = str(obj.get("name") or "")
                    if name and ts:
                        events.append((ts, _day_of(ts), "tool", name))
                        args = _tool_args(obj.get("arguments"))
                        if name in ("Bash", "PowerShell"):
                            cmd = args.get("command")
                            if isinstance(cmd, str):
                                for prog in _programs(cmd):
                                    events.append((ts, _day_of(ts), "cmd", prog))
                        elif name == "Skill":
                            sk = args.get("skill") or args.get("name")
                            if isinstance(sk, str) and sk.strip():
                                events.append((ts, _day_of(ts), "skill", sk.strip()))
                elif rtype == "function_call_result":
                    if obj.get("status") not in (None, "completed"):
                        errors += 1

            sel = pd.get("codebuddy.ai/skillSelections")
            if isinstance(sel, list) and ts:
                for item in sel:
                    if isinstance(item, dict):
                        nm = item.get("name") or item.get("id")
                        if isinstance(nm, str) and nm.strip():
                            events.append((ts, _day_of(ts), "skill", nm.strip()))

            tfc = pd.get("turnFileChanges")
            if isinstance(tfc, list):
                file_changes += len(tfc)

            if rtype == "ai-title" and not title_ai:
                t = obj.get("aiTitle")
                if isinstance(t, str):
                    title_ai = t[:120]

    # 构成折算：每次请求取「不晚于它的最近一次投影」，没有则退到最早一次
    snaps.sort(key=lambda x: x[0])
    snap_ts = [s[0] for s in snaps]
    req_rows = []
    for r in reqs:
        ratios = None
        if snaps:
            lo, hi = 0, len(snap_ts) - 1
            idx = -1
            while lo <= hi:
                mid = (lo + hi) // 2
                if snap_ts[mid] <= r["ts"]:
                    idx = mid
                    lo = mid + 1
                else:
                    hi = mid - 1
            ratios = snaps[idx if idx >= 0 else 0][1]
        covered = 1 if ratios else 0
        inp = float(r["input"])
        if ratios:
            c_sys = inp * ratios["systemPrompt"]
            c_tools = inp * ratios["tools"]
            c_mcp = inp * ratios["mcp"]
            c_skills = inp * ratios["skills"]
            c_conv = inp * ratios["conversation"]
        else:
            c_sys = c_tools = c_mcp = c_skills = c_conv = 0.0
        out = float(r["output"])
        c_reason = float(r["reason"])
        c_answer = max(0.0, out - c_reason)
        req_rows.append((
            path, session_id, r["turn"], r["ts"], r["day"], r["model"],
            r["input"], r["output"], r["cached"], r["reason"], r["credit"],
            c_sys, c_tools, c_mcp, c_skills, c_conv, c_reason, c_answer, covered,
        ))

    event_rows = [(path, session_id, ts, day, kind, key) for (ts, day, kind, key) in events]

    try:
        st = os.stat(path)
        mtime, size = st.st_mtime, st.st_size
    except OSError:
        mtime, size = 0.0, 0

    file_row = (
        path, session_id, 1 if is_sub else 0, mtime, size, time.time(),
        first_ts, last_ts, active_ms, user_msgs, assistant_msgs,
        compactions, file_changes, ctx_tokens, ctx_window,
        first_user, title_ai, errors,
    )
    return file_row, req_rows, event_rows, messages


# ---------------------------------------------------------------------------
# 增量索引
# ---------------------------------------------------------------------------
def list_transcripts():
    """返回 [(path, session_id, is_sub)]。"""
    root = projects_dir()
    out = []
    if not os.path.isdir(root):
        return out
    for dirpath, dirnames, filenames in os.walk(root):
        base = os.path.basename(dirpath)
        parent = os.path.basename(os.path.dirname(dirpath))
        is_sub_dir = base == "subagents"
        for name in filenames:
            if not name.endswith(".jsonl"):
                continue
            stem = name[:-6]
            if is_sub_dir:
                if not stem.startswith("agent-"):
                    continue
                sid = parent
                if not sid:
                    continue
                out.append((os.path.join(dirpath, name), sid, True))
            else:
                if stem.startswith("agent-"):
                    continue
                out.append((os.path.join(dirpath, name), stem, False))
    return out


def _pending_work(con):
    files = list_transcripts()
    known = {}
    for row in con.execute("SELECT path, mtime, size FROM files"):
        known[row[0]] = (row[1], row[2])
    todo = []
    for path, sid, is_sub in files:
        try:
            st = os.stat(path)
        except OSError:
            continue
        if known.get(path) != (st.st_mtime, st.st_size):
            todo.append((path, sid, is_sub))
    live = set(p for p, _s, _i in files)
    gone = [p for p in known if p not in live]
    return todo, gone


def sync_index(force=False):
    """增量重建索引；返回统计。线程安全（同一时间只有一个索引在跑）。"""
    if not _INDEX_LOCK.acquire(blocking=False):
        return {"ok": True, "skipped": True, "state": dict(_INDEX_STATE)}
    try:
        con = open_db()
        try:
            if not force:
                # 跨进程共用 20s 最小同步间隔（meta.last_sync_ts），避免 CLI/Web 高频触发全量重解析活跃文件
                last = float(_INDEX_STATE.get("last") or 0.0)
                try:
                    r = con.execute("SELECT v FROM meta WHERE k = 'last_sync_ts'").fetchone()
                    if r and r[0]:
                        last = max(last, float(r[0]))
                except sqlite3.Error:
                    pass
                if last and (time.time() - last) < _INDEX_MIN_INTERVAL:
                    return {"ok": True, "skipped": True, "throttled": True, "state": dict(_INDEX_STATE)}
            todo, gone = _pending_work(con)
            if force:
                con.execute("DELETE FROM requests")
                con.execute("DELETE FROM events")
                con.execute("DELETE FROM messages")
                con.execute("DELETE FROM files")
                con.commit()
                todo, gone = _pending_work(con)
            _INDEX_STATE.update({"running": True, "done": 0, "total": len(todo), "error": None, "current": ""})
            for path in gone:
                con.execute("DELETE FROM requests WHERE path = ?", (path,))
                con.execute("DELETE FROM events WHERE path = ?", (path,))
                con.execute("DELETE FROM messages WHERE path = ?", (path,))
                con.execute("DELETE FROM files WHERE path = ?", (path,))
            if gone:
                con.commit()
            for path, sid, is_sub in todo:
                _INDEX_STATE["current"] = os.path.basename(path)
                file_row, req_rows, event_rows, msg_rows = parse_transcript(path, sid, is_sub)
                if file_row is not None:
                    con.execute("DELETE FROM requests WHERE path = ?", (path,))
                    con.execute("DELETE FROM events WHERE path = ?", (path,))
                    con.execute("DELETE FROM messages WHERE path = ?", (path,))
                    con.execute("DELETE FROM files WHERE path = ?", (path,))
                    con.execute(
                        "INSERT INTO files VALUES (%s)" % ",".join("?" * 18), file_row
                    )
                    if req_rows:
                        con.executemany(
                            "INSERT INTO requests VALUES (%s)" % ",".join("?" * 19), req_rows
                        )
                    if event_rows:
                        con.executemany(
                            "INSERT INTO events VALUES (%s)" % ",".join("?" * 6), event_rows
                        )
                    if msg_rows:
                        con.executemany(
                            "INSERT INTO messages(path, session_id, msg_idx, ts, role, text) VALUES (?,?,?,?,?,?)",
                            msg_rows,
                        )
                    con.commit()
                _INDEX_STATE["done"] += 1
            _INDEX_STATE["last"] = time.time()
            try:
                con.execute("INSERT OR REPLACE INTO meta(k, v) VALUES('last_sync_ts', ?)", (repr(_INDEX_STATE["last"]),))
                con.commit()
            except sqlite3.Error:
                pass
            if todo or gone or force:
                with _PENDING_CACHE_LOCK:
                    _PENDING_CACHE["t"] = 0.0
                with _QUERY_CACHE_LOCK:
                    _QUERY_EPOCH[0] += 1
                    _QUERY_CACHE.clear()
            return {"ok": True, "indexed": len(todo), "removed": len(gone)}
        finally:
            con.close()
    except Exception as e:  # noqa: BLE001
        _INDEX_STATE["error"] = "%s: %s" % (type(e).__name__, e)
        return {"ok": False, "error": _INDEX_STATE["error"]}
    finally:
        _INDEX_STATE["running"] = False
        _INDEX_STATE["current"] = ""
        _INDEX_LOCK.release()


def _has_pending_cached():
    now = time.time()
    with _PENDING_CACHE_LOCK:
        if now - float(_PENDING_CACHE["t"] or 0.0) < _PENDING_TTL:
            return bool(_PENDING_CACHE["has_work"])
    try:
        con = open_db()
        try:
            todo, gone = _pending_work(con)
        finally:
            con.close()
        has_work = bool(todo or gone)
    except Exception:  # noqa: BLE001
        has_work = False
    with _PENDING_CACHE_LOCK:
        _PENDING_CACHE["t"] = time.time()
        _PENDING_CACHE["has_work"] = has_work
    return has_work


def ensure_index_async(force=False):
    """若索引过期且没有任务在跑，就起一个后台线程重建。

    活跃会话 JSONL 在对话中持续增长：非强制重建最小间隔 20 秒（待索引扫描结论缓存 15 秒），
    避免每 5 秒全量重解析活跃大文件并递增 epoch 导致查询结果缓存被频繁作废。
    """
    if _INDEX_STATE["running"]:
        return False
    if not force and (time.time() - float(_INDEX_STATE.get("last") or 0.0)) < _INDEX_MIN_INTERVAL:
        return False
    if not force and float(_INDEX_STATE.get("last") or 0.0) <= 0.0:
        # 进程刚启动时读一次持久化的上次同步时间，避免重启后立刻重复全量扫描增长中的会话
        try:
            con = open_db()
            try:
                r = con.execute("SELECT v FROM meta WHERE k = 'last_sync_ts'").fetchone()
                if r and r[0]:
                    _INDEX_STATE["last"] = max(float(_INDEX_STATE.get("last") or 0.0), float(r[0]))
            finally:
                con.close()
        except Exception:  # noqa: BLE001
            pass
        if (time.time() - float(_INDEX_STATE.get("last") or 0.0)) < _INDEX_MIN_INTERVAL:
            return False
    has_work = force or _has_pending_cached()
    if not has_work and not force:
        return False
    # 先标记 running，避免后台线程尚未真正启动时被状态接口误判为「没在索引」
    _INDEX_STATE["running"] = True
    th = threading.Thread(target=sync_index, kwargs={"force": force}, daemon=True)
    th.start()
    return True


def index_status():
    return {
        "running": bool(_INDEX_STATE["running"]),
        "done": int(_INDEX_STATE["done"]),
        "total": int(_INDEX_STATE["total"]),
        "current": _INDEX_STATE["current"],
        "error": _INDEX_STATE["error"],
        "last": _INDEX_STATE["last"],
    }


# ---------------------------------------------------------------------------
# 聚合
# ---------------------------------------------------------------------------
def _session_meta():
    """从 workbuddy.db 读会话元信息：{sid: {...}}。"""
    meta = {}
    path = db_file()
    if not os.path.isfile(path):
        return meta
    try:
        con = sqlite3.connect("file:%s?mode=ro" % path.replace("?", "%3F"), uri=True)
    except sqlite3.Error:
        return meta
    try:
        rows = con.execute(
            "SELECT s.id, s.title, s.custom_title, s.cwd, s.user_id, s.model, s.context_window, "
            "s.status, s.updated_at, s.created_at, s.deleted_at, sp.name "
            "FROM sessions s LEFT JOIN spaces sp ON s.space_id = sp.id"
        ).fetchall()
    except sqlite3.Error:
        rows = []
    finally:
        con.close()
    for r in rows:
        sid, title, custom, cwd, uid, model, cwin, status, upd, cre, deleted, space = r
        meta[str(sid)] = {
            "title": (custom or title or "").strip(),
            "cwd": cwd or "",
            "uid": str(uid or ""),
            "model": model or "",
            "context_window": int(cwin or 0),
            "status": status or "",
            "archived": str(status or "").strip().lower() == "archived",
            "updated_at": int(upd or 0),
            "created_at": int(cre or 0),
            "deleted": bool(deleted) and str(deleted) not in ("", "-1", "0"),
            "space": space or "",
        }
    return meta


def _composition(sums):
    total = sum(sums.values())
    items = []
    for key in COMP_ORDER:
        val = float(sums.get(key) or 0)
        items.append({
            "key": key,
            "label": COMP_LABEL[key],
            "value": round(val),
            "share": (val / total) if total > 0 else 0.0,
        })
    return items


def _new_session_agg():
    return {
        "requests": 0, "turns": set(), "input": 0, "output": 0, "cached": 0, "reason": 0,
        "credits": 0.0, "last_ts": 0, "models": {}, "comp": {k: 0.0 for k in COMP_ORDER},
        "covered_tokens": 0, "tokens": 0,
    }


def _fold_session_row(agg, r):
    """把一行 requests 记录累加进会话聚合（会话卡片与 sid 聚焦共用，保证字段口径一致）。"""
    sid, turn, ts, d, model, inp, out, cached, reason, credit, cs, ct, cm, ck, cv, cr, ca, covered = r
    agg["requests"] += 1
    if turn:
        agg["turns"].add(turn)
    agg["input"] += inp
    agg["output"] += out
    agg["cached"] += cached
    agg["reason"] += reason
    agg["credits"] += credit
    agg["tokens"] += inp + out
    if ts > agg["last_ts"]:
        agg["last_ts"] = ts
    if model:
        agg["models"][model] = agg["models"].get(model, 0) + 1
    if covered:
        agg["comp"]["systemPrompt"] += cs
        agg["comp"]["tools"] += ct
        agg["comp"]["mcp"] += cm
        agg["comp"]["skills"] += ck
        agg["comp"]["conversation"] += cv
        agg["comp"]["reasoning"] += cr
        agg["comp"]["answer"] += ca
        agg["covered_tokens"] += inp + out
    return covered


def _session_card(sid, agg, meta, fmeta, labels):
    m = meta.get(sid) or {}
    fm = fmeta.get(sid) or {}
    title = m.get("title") or fm.get("title_ai") or "(无标题)"
    cwd = m.get("cwd") or ""
    space = m.get("space") or ""
    models = sorted(agg["models"].items(), key=lambda x: -x[1])
    return {
        "id": sid,
        "title": title,
        "cwd": cwd,
        "workspace": os.path.basename(cwd.replace("\\", "/")) if cwd else "",
        "space": space,
        "uid": m.get("uid", ""),
        "account": labels.get(m.get("uid", ""), ""),
        "model": (models[0][0] if models else m.get("model") or ""),
        "models": [k for k, _v in models[:3]],
        "status": m.get("status", ""),
        "archived": bool(m.get("archived")) or str(m.get("status") or "").strip().lower() == "archived",
        "requests": agg["requests"],
        "turns": len(agg["turns"]),
        "input": agg["input"],
        "output": agg["output"],
        "tokens": agg["tokens"],
        "cached": agg["cached"],
        "cache_rate": (agg["cached"] / agg["input"]) if agg["input"] else 0.0,
        "credits": round(agg["credits"], 4),
        "last_ts": agg["last_ts"],
        "first_user": fm.get("first_user", ""),
        "active_ms": fm.get("active_ms", 0),
        "ctx_tokens": fm.get("ctx_tokens", 0),
        "ctx_window": fm.get("ctx_window") or m.get("context_window") or 0,
        "compactions": fm.get("compactions", 0),
        "file_changes": fm.get("file_changes", 0),
        "errors": fm.get("errors", 0),
        "sub_agents": fm.get("sub_agents", 0),
        "composition": _composition(agg["comp"]),
        "comp_covered": (agg["covered_tokens"] / agg["tokens"]) if agg["tokens"] else 0.0,
    }


def lineage_db_path():
    return os.environ.get("WORKBUDDY_LINEAGE_DB") or os.path.join(data_dir(), "lineage.db")


_FAM_REL_CACHE = {"key": None, "time": 0.0, "data": None}
_SEQ_PARSE_CACHE = {}


def _lineage_db_sig(lpath):
    """lineage.db 及其 WAL 文件的轻量版本签名，用于 5 秒短 TTL 缓存键。"""
    try:
        st = os.stat(lpath)
        main = (st.st_mtime_ns, st.st_size)
    except OSError:
        main = (0, 0)
    try:
        wst = os.stat(lpath + "-wal")
        wal = (wst.st_mtime_ns, wst.st_size)
    except OSError:
        wal = (0, 0)
    return (lpath, main, wal)


def _parse_seq_cached(sid, sj):
    """缓存解析 instance.seq_json（避免 15 秒轮询重复解析大 JSON）。"""
    if not sj or not isinstance(sj, str):
        return None
    key = (str(sid), sj)
    if key in _SEQ_PARSE_CACHE:
        return _SEQ_PARSE_CACHE[key]
    try:
        seq = json.loads(sj)
        if not isinstance(seq, list):
            seq = None
    except Exception:
        seq = None
    if len(_SEQ_PARSE_CACHE) > 128:
        _SEQ_PARSE_CACHE.clear()
    _SEQ_PARSE_CACHE[key] = seq
    return seq


def _rel_clone_to_ref(s_seq, o_seq, s_hash, o_hash):
    """复用 wb_lineage._pair_state 的前缀判重口径，返回副本 s 相对原主人 o 的关系。

    与 _pair_state(o_seq, s_seq) 对齐：
    - Identical: 两边序列完全相同（或 content_hash 相同）；
    - Behind: s 是 o 的严格前缀（副本是原主人的早期快照，没有超出原主人的新内容）；
    - Ahead: o 是 s 的严格前缀（副本在原主人当前末尾之后多出了新对话）；
    - Diverge: 两边在公共前缀之后各自不同（副本后来自己聊了新内容）；
    - Unknown: 缺少序列与哈希无法判定。
    返回 (state, extra_lines_beyond_common_prefix)。
    """
    if s_seq is not None and o_seq is not None:
        cp = 0
        for x, y in zip(s_seq, o_seq):
            if x != y:
                break
            cp += 1
        if cp == len(o_seq) and cp == len(s_seq):
            return "Identical", 0
        if cp == len(s_seq) and cp < len(o_seq):
            return "Behind", 0
        if cp == len(o_seq) and cp < len(s_seq):
            return "Ahead", (len(s_seq) - cp)
        return "Diverge", (len(s_seq) - cp)
    if s_hash and o_hash and s_hash == o_hash:
        return "Identical", 0
    return "Unknown", 0


def _compute_family_relations(lpath, by_sid, lids):
    """对给定 lid 集合计算家族内成员内容签名 csig、相对真原主人的关系 rel。

    仅做内存序列比较与指纹读取（不逐文件重读 JSONL），按 5 秒 TTL 缓存结果。
    """
    cache_key = (_lineage_db_sig(lpath), tuple(sorted(lids)))
    now = time.time()
    if _FAM_REL_CACHE["key"] == cache_key and now - _FAM_REL_CACHE["time"] < 5.0:
        return _FAM_REL_CACHE["data"]

    fam_all = {}
    for s, it in by_sid.items():
        lid = it.get("lid") or ""
        if lid and lid in lids and not it.get("recycled"):
            fam_all.setdefault(lid, []).append(s)

    result = {}
    for lid, members in fam_all.items():
        # 只解析家族未回收成员缓存的 seq/content_hash，供内存判重与分支分组使用。
        csig_map = {}
        seq_map = {}
        need_sids = set(members)
        for s in need_sids:
            it = by_sid[s]
            ch = it.get("ch") or ""
            if ch:
                csig = ch
            else:
                sq = _parse_seq_cached(s, it.get("sj"))
                csig = hashlib.sha256("".join(sq).encode("utf-8")).hexdigest() if sq is not None else ""
            csig_map[s] = csig
            seq_map[s] = _parse_seq_cached(s, it.get("sj"))
        result[lid] = {"csig": csig_map, "seq": seq_map}
    if len(result) > 5000:
        result = {}
    _FAM_REL_CACHE.update({"key": cache_key, "time": now, "data": result})
    return result


def _attach_family_info(sessions_out, meta):
    """为洞察会话卡附加血缘家族与智能合并信息（只读 lineage.db，毫秒级、异常静默兜底）：

    保留字段：lid / is_clone / origin_sid / is_owner；
    新增冻结字段：
    - merge_key: 前端合并分组唯一依据（"" 单独显示；原主人纯拷贝组直接用 lid；分支组 mk_branch_...）；
    - merge_rep_sid: 合并组代表卡 sid（不合并为 ""；原主人组固定 origin_sid）；
    - merge_owner_label: 组标签（源本组多成员折叠为 "源本"，分支组为 "相同分支"，否则 ""）；
    - copy_state: origin / pure_copy / diverged / normal。
    """
    for c in sessions_out or []:
        c.setdefault("lid", "")
        c.setdefault("is_clone", False)
        c.setdefault("origin_sid", "")
        c.setdefault("is_owner", False)
        c["merge_key"] = ""
        c["merge_rep_sid"] = ""
        c["merge_owner_label"] = ""
        c["copy_state"] = "normal"

    lpath = lineage_db_path()
    if not os.path.isfile(lpath):
        return sessions_out

    by_sid = {}
    try:
        con = sqlite3.connect("file:%s?mode=ro" % lpath.replace("?", "%3F"), uri=True)
        try:
            for sid, lid, is_clone, cloned_from, recycled in con.execute(
                "SELECT sid, logical_id, is_clone, cloned_from_sid, recycled_at FROM instance"
            ).fetchall():
                by_sid[str(sid)] = {
                    "lid": str(lid or ""),
                    "is_clone": bool(is_clone) or bool(cloned_from),
                    "cloned_from": str(cloned_from or ""),
                    "recycled": bool(recycled and str(recycled).strip()),
                    "ch": "",
                    "sj": None,
                }
            try:
                for sid, lid in con.execute("SELECT sid, logical_id FROM family_alias").fetchall():
                    s = str(sid)
                    lid_s = str(lid or "")
                    if s not in by_sid:
                        by_sid[s] = {"lid": lid_s, "is_clone": False, "cloned_from": "",
                                     "recycled": False, "ch": "", "sj": None}
                    elif lid_s and not by_sid[s]["lid"]:
                        by_sid[s]["lid"] = lid_s
            except sqlite3.Error:
                pass
        finally:
            con.close()
    except sqlite3.Error:
        return sessions_out

    fam_members = {}
    for sid in (meta or {}).keys():
        s = str(sid)
        it = by_sid.get(s) or {}
        lid = it.get("lid") or ""
        if lid and not it.get("recycled"):
            fam_members.setdefault(lid, []).append(s)

    lid_origin = {}
    for lid, sids in fam_members.items():
        non_clones = [s for s in sids if not (by_sid.get(s) or {}).get("is_clone")]
        pool = non_clones or sids
        ref_cnt = {}
        for s in sids:
            cf = (by_sid.get(s) or {}).get("cloned_from") or ""
            if cf:
                ref_cnt[cf] = ref_cnt.get(cf, 0) + 1

        def _rank(s):
            cre = int((meta.get(s) or {}).get("created_at") or 0)
            return (-ref_cnt.get(s, 0), cre or (10 ** 15), s)

        lid_origin[lid] = sorted(pool, key=_rank)[0]

    # 真正的「原主人」：未回收、非克隆的家族成员（若已删除/回收则为 ""，进入无原主人分支规则）
    true_origin = {}
    for lid, osid in lid_origin.items():
        oit = by_sid.get(osid) or {}
        if osid and not oit.get("recycled") and not oit.get("is_clone"):
            true_origin[lid] = osid
        else:
            true_origin[lid] = ""

    lids_vis = {
        (by_sid.get(str(c.get("id") or "")) or {}).get("lid") or ""
        for c in sessions_out or []
    }
    lids_vis.discard("")

    # 只拉取可见家族相关 sid 的 content_hash / seq_json（避免全表读取数 MB 的 seq_json 大文本）
    need_sids = {str(c.get("id") or "") for c in (sessions_out or [])}
    need_sids.discard("")
    for lid in lids_vis:
        osid = true_origin.get(lid) or ""
        if osid:
            need_sids.add(str(osid))
    for s, it in by_sid.items():
        if not it.get("recycled") and (it.get("lid") or "") in lids_vis:
            need_sids.add(s)
    if need_sids:
        try:
            con = sqlite3.connect("file:%s?mode=ro" % lpath.replace("?", "%3F"), uri=True)
            try:
                ordered_sids = sorted(need_sids)
                for i in range(0, len(ordered_sids), 500):
                    chunk = ordered_sids[i:i + 500]
                    sql = "SELECT sid, content_hash, seq_json FROM instance WHERE sid IN (%s)" % ",".join("?" * len(chunk))
                    for sid, ch, sj in con.execute(sql, chunk).fetchall():
                        s = str(sid)
                        if s in by_sid:
                            by_sid[s]["ch"] = str(ch or "")
                            by_sid[s]["sj"] = sj
            finally:
                con.close()
        except sqlite3.Error:
            pass
    try:
        rel_data = _compute_family_relations(lpath, by_sid, lids_vis) if lids_vis else {}
    except Exception:
        rel_data = {}

    groups = {}
    for c in sessions_out or []:
        sid = str(c.get("id") or "")
        it = by_sid.get(sid) or {}
        lid = it.get("lid") or ""
        origin_sid = lid_origin.get(lid) or ""
        if lid and not origin_sid:
            origin_sid = sid if not it.get("is_clone") else ""
        c["lid"] = lid
        c["is_clone"] = bool(it.get("is_clone"))
        c["origin_sid"] = origin_sid
        c["is_owner"] = bool(origin_sid and sid == origin_sid)

        if not lid or it.get("recycled"):
            continue

        osid = true_origin.get(lid) or ""
        d_lid = rel_data.get(lid) or {}
        csig = (d_lid.get("csig") or {}).get(sid) or ""
        s_seq = (d_lid.get("seq") or {}).get(sid)
        o_seq = (d_lid.get("seq") or {}).get(osid) if osid else None
        o_hash = (by_sid.get(osid) or {}).get("ch") if osid else ""
        if osid and sid == osid:
            rel = "Identical"
        elif osid:
            rel, _ex = _rel_clone_to_ref(s_seq, o_seq, it.get("ch"), o_hash)
        else:
            rel = "Unknown"

        is_cl = bool(it.get("is_clone"))
        pure = bool(osid and (sid == osid or (is_cl and rel in ("Identical", "Behind"))))
        if not is_cl:
            c["copy_state"] = "origin"
        elif pure:
            c["copy_state"] = "pure_copy"
        else:
            c["copy_state"] = "diverged"

        if pure:
            mkey = lid
            gkey = ("orig", lid)
        else:
            csig_eff = csig or ("sid_" + sid)
            mkey = "mk_branch_%s_%s" % (lid, csig_eff)
            gkey = ("branch", mkey)
        groups.setdefault(gkey, []).append((c, mkey))

    for gkey, items in groups.items():
        if len(items) < 2:
            continue
        mkey = items[0][1]
        if gkey[0] == "orig":
            origin_member = true_origin.get(gkey[1]) or ""
            member_ids = {str(pair[0].get("id") or "") for pair in items}
            if origin_member and origin_member in member_ids:
                rep_sid = origin_member
                label = "源本"
            else:
                # 源本被归档/软删过滤或截断在候选外时，代表必须落在当前可见成员内，且不能冒充「源本」
                def _vis_rep_key(pair):
                    c0 = pair[0]
                    m0 = (meta or {}).get(c0.get("id")) or {}
                    return (1 if c0.get("is_clone") else 0,
                            int(m0.get("created_at") or 0) or (10 ** 15),
                            str(c0.get("id") or ""))
                rep_sid = sorted(items, key=_vis_rep_key)[0][0]["id"]
                label = "合并代表"
        else:
            def _cre_key(pair):
                m = (meta or {}).get(pair[0]["id"]) or {}
                return (int(m.get("created_at") or 0) or (10 ** 15), str(pair[0]["id"]))
            rep_sid = sorted(items, key=_cre_key)[0][0]["id"]
            label = "相同分支"
        for card, _mk in items:
            card["merge_key"] = mkey
            card["merge_rep_sid"] = rep_sid
            card["merge_owner_label"] = label
    return sessions_out


def _parse_ymd(s):
    try:
        return datetime.strptime(str(s)[:10], "%Y-%m-%d").date()
    except Exception:
        return None


def _month_bounds(ym):
    """'YYYY-MM' -> (first_date, last_date, ym)；非法输入返回 None。"""
    try:
        y, m = int(str(ym)[:4]), int(str(ym)[5:7])
        first = date(y, m, 1)
    except Exception:
        return None
    nxt = date(y + (1 if m == 12 else 0), 1 if m == 12 else m + 1, 1)
    return first, nxt - timedelta(days=1), "%04d-%02d" % (y, m)


def _earliest_day():
    """「全部日期」范围用的最早记录日（requests 与 events 取更早者）；无数据返回 None。"""
    def _load(con):
        vals = []
        for sql in (
            "SELECT MIN(day) FROM requests WHERE day IS NOT NULL AND day != ''",
            "SELECT MIN(day) FROM events WHERE day IS NOT NULL AND day != ''",
        ):
            try:
                v = con.execute(sql).fetchone()[0]
            except sqlite3.Error:
                v = None
            if v:
                vals.append(str(v)[:10])
        days = [d for d in (_parse_ymd(v) for v in vals) if d]
        return min(days) if days else None

    return _with_db_retry(_load)


def calendar_data(month=None, uid=None):
    """月历热力图数据：整月逐日 Token 聚合 + 当月汇总 + 有数据的年份。

    只受账号范围影响，不受全局日期 / 技能 / 工具 / 命令筛选影响。
    """
    today = date.today()
    bounds = _month_bounds(month) if month else None
    if not bounds:
        bounds = _month_bounds("%04d-%02d" % (today.year, today.month))
    first, last, ym = bounds
    def _load(con):
        rows = con.execute(
            "SELECT session_id, day, input, output, cached FROM requests WHERE day >= ? AND day <= ?",
            (first.isoformat(), last.isoformat()),
        ).fetchall()
        year_rows = con.execute(
            "SELECT DISTINCT substr(day, 1, 4) FROM requests WHERE day IS NOT NULL AND day != ''"
        ).fetchall()
        return rows, year_rows

    rows, year_rows = _with_db_retry(_load)
    meta = _session_meta() if uid else {}

    def in_scope(sid):
        if not uid:
            return True
        return ((meta.get(sid) or {}).get("uid") or "") == uid

    agg = {}
    for sid, d, inp, out, cached in rows:
        if not in_scope(sid):
            continue
        slot = agg.get(d)
        if slot is None:
            slot = agg[d] = {"tokens": 0, "input": 0, "output": 0, "cached": 0, "requests": 0}
        slot["tokens"] += (inp or 0) + (out or 0)
        slot["input"] += inp or 0
        slot["output"] += out or 0
        slot["cached"] += cached or 0
        slot["requests"] += 1

    today_iso = today.isoformat()
    n_days = (last - first).days + 1
    days = []
    total = t_in = t_cache = t_req = 0
    active = 0
    peak = None
    for i in range(n_days):
        d = (first + timedelta(days=i)).isoformat()
        s = agg.get(d) or {"tokens": 0, "input": 0, "output": 0, "cached": 0, "requests": 0}
        days.append({
            "date": d, "tokens": s["tokens"], "input": s["input"], "output": s["output"],
            "cached": s["cached"], "requests": s["requests"], "future": d > today_iso,
        })
        total += s["tokens"]; t_in += s["input"]; t_cache += s["cached"]; t_req += s["requests"]
        if s["tokens"] > 0:
            active += 1
            if peak is None or s["tokens"] > peak["tokens"]:
                peak = {"date": d, "tokens": s["tokens"]}

    years = []
    for r in year_rows:
        v = str(r[0] or "").strip()
        if len(v) == 4 and v.isdigit():
            years.append(int(v))
    if today.year not in years:
        years.append(today.year)
    years = sorted(set(years))

    return {
        "ok": True,
        "month": ym,
        "year": first.year,
        "month_num": first.month,
        "days": days,
        "summary": {
            "month": ym, "days": n_days, "tokens": total,
            "input": t_in, "cached": t_cache, "requests": t_req,
            "active_days": active,
            "cache_rate": (t_cache / t_in) if t_in else 0.0,
            "peak": peak,
        },
        "years": years,
    }


def _query_impl(days=7, uid=None, day=None, skill=None, tool=None, cmd=None, search=None,
                sort="recent", limit=120, account_labels=None, sid=None,
                start=None, end=None, month=None, cal_month=None, all_dates=False,
                include_deleted=False, hide_archived=True, offset=0):
    """按范围与筛选条件聚合洞察数据。

    全局日期范围：all_dates（全部记录） > 显式 start/end > month(YYYY-MM) > day(YYYY-MM-DD) > days 预设。
    cal_month：月历热力图要展示的月份（默认取范围结束日所在月）。
    hide_archived=True 时排除 status='archived' 的会话（软删会话仍由 include_deleted 独立控制）。

    sid：定位某个会话。保证它出现在 sessions 中并带 "focus": true（超出 limit 截断、不在当前
    日期/筛选范围内或属于已隐藏归档会话时也会补入；软删会话仍需 include_deleted=True），
    但不强制排到第一位，而是落在当前 sort 排序方式对应的正常位置，由前端翻到它所在页并滚动高亮。
    """
    today = date.today()
    s = _parse_ymd(start) if start else None
    e = _parse_ymd(end) if end else None
    if all_dates:
        # 全部日期：从最早一条记录到今天，不受 366 天上限约束
        first = _earliest_day()
        e = today
        s = first if (first and first <= today) else today
    else:
        try:
            preset = max(1, min(int(days or 7), 90))
        except (TypeError, ValueError):
            preset = 7
        if s and e:
            if s > e:
                s, e = e, s
        elif s:
            # 单边 start：end 取今天（若 start 在未来则收敛到 start 当天）
            e = today if s <= today else s
        elif e:
            # 单边 end：按 days 预设宽度往前推 start
            s = e - timedelta(days=preset - 1)
        elif month:
            b = _month_bounds(month)
            if b:
                s, e = b[0], b[1]
            else:
                e = today
                s = today - timedelta(days=preset - 1)
        elif day:
            _d = _parse_ymd(day)
            if _d:
                s = e = _d
            else:
                e = today
                s = today - timedelta(days=preset - 1)
        else:
            e = today
            s = today - timedelta(days=preset - 1)
        if (e - s).days + 1 > 366:
            s = e - timedelta(days=365)
    days = (e - s).days + 1
    start_day, end_day = s.isoformat(), e.isoformat()
    start = s
    if day:
        day = str(day)[:10]
    focus_sid = str(sid).strip() if sid is not None else ""
    focus_sid = focus_sid or None

    def _load(con):
        reqs = con.execute(
            "SELECT session_id, turn_id, ts, day, model, input, output, cached, reason, credit, "
            "c_sys, c_tools, c_mcp, c_skills, c_conv, c_reason, c_answer, covered "
            "FROM requests WHERE day >= ? AND day <= ?",
            (start_day, end_day),
        ).fetchall()
        events = con.execute(
            "SELECT session_id, ts, day, kind, key FROM events WHERE day >= ? AND day <= ?",
            (start_day, end_day),
        ).fetchall()
        file_rows = con.execute(
            "SELECT path, session_id, is_sub, first_ts, last_ts, active_ms, user_msgs, assistant_msgs, "
            "compactions, file_changes, ctx_tokens, ctx_window, first_user, title_ai, errors FROM files"
        ).fetchall()
        # 聚焦会话：按 session_id 取全量行（不受日期范围限制）
        focus_rows = []
        if focus_sid:
            focus_rows = con.execute(
                "SELECT session_id, turn_id, ts, day, model, input, output, cached, reason, credit, "
                "c_sys, c_tools, c_mcp, c_skills, c_conv, c_reason, c_answer, covered "
                "FROM requests WHERE session_id = ?",
                (focus_sid,),
            ).fetchall()
        indexed_files = len(file_rows)
        try:
            last_indexed = con.execute("SELECT MAX(indexed_at) FROM files").fetchone()[0] or 0.0
        except sqlite3.Error:
            last_indexed = 0.0
        indexed_sessions = len(set(r[1] for r in file_rows))
        return reqs, events, file_rows, focus_rows, indexed_files, last_indexed, indexed_sessions

    reqs, events, file_rows, focus_rows, indexed_files, last_indexed, indexed_sessions = _with_db_retry(_load)

    meta = _session_meta()
    labels = account_labels or {}

    def uid_of(sid):
        m = meta.get(sid)
        return m["uid"] if m else ""

    # 账号范围
    if uid:
        scope = set(sid for sid in set(r[0] for r in reqs) | set(e[0] for e in events) if uid_of(sid) == uid)
    else:
        scope = None  # 不过滤

    def in_scope(sid):
        return scope is None or sid in scope

    # 日期收窄
    if day:
        reqs = [r for r in reqs if r[3] == day]
        events = [e for e in events if e[2] == day]
    reqs = [r for r in reqs if in_scope(r[0])]
    events = [e for e in events if in_scope(e[0])]

    # 会话级筛选（技能 / 工具 / 命令）只影响会话卡片
    session_filter = None
    for kind, key in (("skill", skill), ("tool", tool), ("cmd", cmd)):
        if key:
            hit = set(e[0] for e in events if e[3] == kind and e[4] == key)
            session_filter = hit if session_filter is None else (session_filter & hit)
    if session_filter is None:
        session_filter = None

    # KPI
    kpi = {
        "sessions": 0, "requests": len(reqs), "turns": 0, "input": 0, "output": 0, "total": 0,
        "cached": 0, "cache_rate": 0.0, "credits": 0.0, "tool_calls": 0, "active_ms": 0,
        "compactions": 0, "file_changes": 0, "errors": 0, "sub_agents": 0,
    }
    comp = {k: 0.0 for k in COMP_ORDER}
    comp_missing = 0
    by_day = {}
    per_session = {}
    turns_all = set()
    for r in reqs:
        sid, turn, ts, d, model, inp, out, cached, reason, credit, cs, ct, cm, ck, cv, cr, ca, covered = r
        agg = per_session.get(sid)
        if agg is None:
            agg = per_session[sid] = _new_session_agg()
        covered = _fold_session_row(agg, r)
        if turn:
            turns_all.add((sid, turn))
        if not covered:
            comp_missing += inp + out
        comp["systemPrompt"] += cs
        comp["tools"] += ct
        comp["mcp"] += cm
        comp["skills"] += ck
        comp["conversation"] += cv
        comp["reasoning"] += cr
        comp["answer"] += ca
        kpi["input"] += inp
        kpi["output"] += out
        kpi["cached"] += cached
        kpi["credits"] += credit
        slot = by_day.get(d)
        if slot is None:
            slot = by_day[d] = {
                "date": d, "tokens": 0, "credits": 0.0, "requests": 0,
                "input": 0, "output": 0, "cached": 0, "reason": 0,
            }
        slot["tokens"] += inp + out
        slot["credits"] += credit
        slot["requests"] += 1
        slot["input"] += inp
        slot["output"] += out
        slot["cached"] += cached
        slot["reason"] += reason

    kpi["total"] = kpi["input"] + kpi["output"]
    kpi["turns"] = len(turns_all)
    kpi["cache_rate"] = (kpi["cached"] / kpi["input"]) if kpi["input"] else 0.0

    # 文件级元信息聚合到会话
    fmeta = {}
    for row in file_rows:
        (_p, sid, is_sub, fts, lts, active, um, am, comps, fchg, ctok, cwin, fuser, tai, errs) = row
        m = fmeta.get(sid)
        if m is None:
            m = fmeta[sid] = {
                "first_ts": 0, "last_ts": 0, "active_ms": 0, "user_msgs": 0, "assistant_msgs": 0,
                "compactions": 0, "file_changes": 0, "ctx_tokens": 0, "ctx_window": 0,
                "first_user": "", "title_ai": "", "errors": 0, "sub_agents": 0, "files": 0,
            }
        m["files"] += 1
        if is_sub:
            m["sub_agents"] += 1
        else:
            if fuser:
                m["first_user"] = fuser
            if tai:
                m["title_ai"] = tai
            if ctok > m["ctx_tokens"]:
                m["ctx_tokens"] = ctok
            if cwin > m["ctx_window"]:
                m["ctx_window"] = cwin
        if fts and (not m["first_ts"] or fts < m["first_ts"]):
            m["first_ts"] = fts
        if lts > m["last_ts"]:
            m["last_ts"] = lts
        m["active_ms"] += active or 0
        m["user_msgs"] += um or 0
        m["assistant_msgs"] += am or 0
        m["compactions"] += comps or 0
        m["file_changes"] += fchg or 0
        m["errors"] += errs or 0

    active_sids = set(per_session.keys())
    for sid in active_sids:
        m = fmeta.get(sid) or {}
        kpi["active_ms"] += m.get("active_ms", 0)
        kpi["compactions"] += m.get("compactions", 0)
        kpi["file_changes"] += m.get("file_changes", 0)
        kpi["errors"] += m.get("errors", 0)
        kpi["sub_agents"] += m.get("sub_agents", 0)

    # KPI / 图表 / 统计卡只跟随范围（账号 + 日期）；技能 / 工具 / 命令筛选只影响会话卡片
    kpi["sessions"] = len(active_sids)
    kpi["tool_calls"] = len([e for e in events if e[3] == "tool"])

    # 每日用量（范围内补零）；原有字段与顺序不变，末尾追加 input / output / cached / reason
    daily = []
    for i in range(days):
        d = (start + timedelta(days=i)).isoformat()
        slot = by_day.get(d) or {
            "date": d, "tokens": 0, "credits": 0.0, "requests": 0,
            "input": 0, "output": 0, "cached": 0, "reason": 0,
        }
        daily.append({
            "date": d, "tokens": slot["tokens"], "credits": round(slot["credits"], 4),
            "requests": slot["requests"],
            "input": int(slot.get("input") or 0),
            "output": int(slot.get("output") or 0),
            "cached": int(slot.get("cached") or 0),
            "reason": int(slot.get("reason") or 0),
        })

    # 月历热力图：整月逐日聚合，只受账号范围影响（不受日期/技能/工具/命令筛选影响）
    cal = calendar_data(cal_month or (day[:7] if day else end_day[:7]), uid=uid)

    # 三类统计
    def tally(kind, top=60):
        agg = {}
        for sid, ts, d, k, key in events:
            if k != kind:
                continue
            item = agg.get(key)
            if item is None:
                item = agg[key] = {"key": key, "count": 0, "last": 0}
            item["count"] += 1
            if ts > item["last"]:
                item["last"] = ts
        items = sorted(agg.values(), key=lambda x: (-x["count"], x["key"]))
        return items[:top], len(items)

    tallies = {}
    tally_totals = {}
    for kind, name in (("skill", "skills"), ("tool", "tools"), ("cmd", "cmds")):
        items, total = tally(kind)
        tallies[name] = items
        tally_totals[name] = total

    # 会话卡片（默认排除软删与归档会话；积分/Token 历史总消耗仍保留在上方 KPI 以保证账目准确）
    q = (search or "").strip().lower()
    cards = []
    for sid, agg in per_session.items():
        if session_filter is not None and sid not in session_filter:
            continue
        m = meta.get(sid) or {}
        if not include_deleted and m.get("deleted"):
            continue
        # 明确按 sid 跳转（如从总览点某条归档对话）时允许显示这一张，并带 archived 标记供前端标注
        if hide_archived and m.get("archived") and sid != focus_sid:
            continue
        fm = fmeta.get(sid) or {}
        if q:
            hay = " ".join([
                m.get("title") or fm.get("title_ai") or "(无标题)",
                m.get("cwd") or "", m.get("space") or "", fm.get("first_user", ""),
            ]).lower()
            if q not in hay:
                continue
        cards.append(_session_card(sid, agg, meta, fmeta, labels))

    def _card_sort_key(c):
        if sort == "tokens":
            return -float(c.get("tokens") or 0)
        if sort == "context":
            return -float(c.get("ctx_tokens") or 0)
        if sort == "credits":
            return -float(c.get("credits") or 0)
        return -float(c.get("last_ts") or 0)

    cards.sort(key=_card_sort_key)

    # sid 定位：包含目标会话但不强制置顶，保持当前 sort 排序方式的自然位置（前端翻页+滚动+高亮）
    lim = max(1, min(int(limit or 120), 5000))
    try:
        off = max(0, int(offset or 0))
    except (TypeError, ValueError):
        off = 0
    sessions_out = cards[off:off + lim]
    if focus_sid and (include_deleted or not (meta.get(focus_sid) or {}).get("deleted")):
        found_card = next((c for c in cards if str(c.get("id")) == focus_sid), None)
        if found_card is not None:
            found_card["focus"] = True
            if not any(str(c.get("id")) == focus_sid for c in sessions_out):
                sessions_out.append(found_card)
                sessions_out.sort(key=_card_sort_key)
        elif focus_rows:
            fagg = _new_session_agg()
            for r in focus_rows:
                _fold_session_row(fagg, r)
            fcard = _session_card(focus_sid, fagg, meta, fmeta, labels)
            fcard["focus"] = True
            fcard["out_of_scope"] = True
            sessions_out.append(fcard)
            sessions_out.sort(key=_card_sort_key)

    _attach_family_info(sessions_out, meta)

    # 口径提示：KPI Token 含归档/软删会话的历史账务消耗，而会话卡片默认排除归档/软删及筛选条件
    archived_deleted_tokens = 0
    for sid, agg in per_session.items():
        m = meta.get(sid) or {}
        hidden = (not include_deleted and m.get("deleted")) or (
            hide_archived and m.get("archived") and sid != focus_sid
        )
        if hidden:
            archived_deleted_tokens += int(agg.get("tokens") or 0)

    accounts = {}
    for sid in set(list(meta.keys())):
        u = meta[sid].get("uid") or ""
        if not u:
            continue
        a = accounts.get(u)
        if a is None:
            a = accounts[u] = {"uid": u, "label": labels.get(u, "") or ("未绑定账号 %s" % u[:8]),
                               "sessions": 0, "tokens": 0, "visible_tokens": 0, "range_sessions": 0}
        if sid in fmeta:
            a["sessions"] += 1
    for sid in active_sids:
        u = (meta.get(sid) or {}).get("uid") or ""
        a = accounts.get(u)
        if a:
            a["range_sessions"] += 1
    for c in cards:
        a = accounts.get(c["uid"])
        if a:
            a["tokens"] += c["tokens"]
            a["visible_tokens"] += c["tokens"]

    return {
        "ok": True,
        "range": {"days": days, "start": start_day, "end": end_day, "day": day or "",
                  "all": bool(all_dates)},
        "filters": {"uid": uid or "", "day": day or "", "skill": skill or "", "tool": tool or "",
                    "cmd": cmd or "", "search": search or "", "sort": sort,
                    "hide_archived": bool(hide_archived), "include_deleted": bool(include_deleted)},
        "hide_archived": bool(hide_archived),
        "kpi": kpi,
        "kpi_scope_note": (
            "kpi.total/input/output/credits 与 kpi.sessions 统计日期与账号范围内的全部历史账务（含归档/软删会话）；"
            "sessions 卡片与 accounts[].tokens（即 visible_tokens）默认排除归档/软删并受技能/工具/命令/标题筛选影响。"
            "accounts[].sessions 为已索引文件的全历史会话数，accounts[].range_sessions 为日期范围内活跃会话数。"
        ),
        "archived_deleted_tokens": archived_deleted_tokens,
        "visible_sessions_total": len(cards),
        "daily": daily,
        "calendar": cal,
        "composition": _composition(comp),
        "comp_missing_tokens": comp_missing,
        "tallies": tallies,
        "tally_totals": tally_totals,
        "sessions": sessions_out,
        "sessions_total": len(cards),
        "offset": off,
        "limit": lim,
        "accounts": sorted(accounts.values(), key=lambda a: (-a["tokens"], a["label"])),
        "index": dict(index_status(), files=indexed_files, sessions=indexed_sessions,
                      last_indexed=last_indexed),
    }


def _session_state_sig():
    """workbuddy.db 会话状态轻量签名：归档/取消归档/软删后无需等 120s 查询缓存过期即可生效。"""
    path = db_file()
    if not os.path.isfile(path):
        return ()
    try:
        con = sqlite3.connect("file:%s?mode=ro" % path.replace("?", "%3F"), uri=True, timeout=2.0)
        try:
            row = con.execute(
                "SELECT COUNT(*), COALESCE(MAX(updated_at),0), "
                "COALESCE(SUM(CASE WHEN LOWER(COALESCE(status,''))='archived' THEN 1 ELSE 0 END),0), "
                "COALESCE(SUM(CASE WHEN deleted_at IS NOT NULL "
                "AND CAST(deleted_at AS TEXT) NOT IN ('','-1','0') THEN 1 ELSE 0 END),0) "
                "FROM sessions"
            ).fetchone()
        finally:
            con.close()
        return tuple(row or ())
    except sqlite3.Error:
        return ()


def query(days=7, uid=None, day=None, skill=None, tool=None, cmd=None, search=None,
          sort="recent", limit=120, account_labels=None, sid=None,
          start=None, end=None, month=None, cal_month=None, all_dates=False,
          include_deleted=False, hide_archived=True, offset=0):
    """带结果缓存的 query 包装：索引 epoch、会话归档/删除状态、今日日期与全部筛选参数共同决定键值。

    索引与会话状态无变化时重复请求（15 秒轮询、来回切筛选/分页）直接返回缓存，毫秒级完成；
    返回浅拷贝并实时刷新 index.running 等进度字段，不影响前端对索引进度的判断。
    offset 为会话卡片分页偏移，参与缓存键计算。
    """
    try:
        lim = int(limit or 120)
    except (TypeError, ValueError):
        lim = 120
    try:
        off = max(0, int(offset or 0))
    except (TypeError, ValueError):
        off = 0
    labels_key = tuple(sorted((str(k), str(v)) for k, v in (account_labels or {}).items()))
    with _QUERY_CACHE_LOCK:
        epoch = _QUERY_EPOCH[0]
    key = (epoch, date.today().isoformat(), _session_state_sig(), days, str(uid or ""), str(day or ""),
           str(skill or ""), str(tool or ""), str(cmd or ""), str(search or ""),
           str(sort or "recent"), lim, off, str(sid or ""), str(start or ""), str(end or ""),
           str(month or ""), str(cal_month or ""), bool(all_dates), bool(include_deleted),
           bool(hide_archived), labels_key)
    now = time.time()
    with _QUERY_CACHE_LOCK:
        ent = _QUERY_CACHE.get(key)
        if ent is not None and (now - ent[0]) < 120.0:
            cached = ent[1]
            out = dict(cached)
            idx = dict(cached.get("index") or {})
            idx.update(index_status())
            out["index"] = idx
            return out
    res = _query_impl(
        days=days, uid=uid, day=day, skill=skill, tool=tool, cmd=cmd, search=search,
        sort=sort, limit=limit, account_labels=account_labels, sid=sid,
        start=start, end=end, month=month, cal_month=cal_month, all_dates=all_dates,
        include_deleted=include_deleted, hide_archived=hide_archived, offset=off,
    )
    if isinstance(res, dict) and res.get("ok") is not False:
        with _QUERY_CACHE_LOCK:
            if len(_QUERY_CACHE) >= 32:
                for old_k, _v in sorted(_QUERY_CACHE.items(), key=lambda kv: kv[1][0])[:16]:
                    _QUERY_CACHE.pop(old_k, None)
            _QUERY_CACHE[key] = (now, res)
    return res


# ---------------------------------------------------------------------------
# 对话全文检索 & 查看会话
# ---------------------------------------------------------------------------
def _scanned_count(con):
    """messages 总规模估算（30s 进程内缓存，避免每次检索额外全表 COUNT(*)）。"""
    now = time.time()
    dbp = os.path.abspath(index_path())
    with _SCANNED_LOCK:
        if _SCANNED_CACHE["db"] == dbp and (now - _SCANNED_CACHE["t"]) < 30.0:
            return _SCANNED_CACHE["count"]
    cnt = int(con.execute("SELECT COUNT(*) FROM messages").fetchone()[0] or 0)
    with _SCANNED_LOCK:
        _SCANNED_CACHE.update({"t": now, "count": cnt, "db": dbp})
    return cnt


def _escape_like(s):
    return s.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _search_snippet(text, term, before=60, after=120):
    low = text.lower()
    i = low.find(term.lower())
    if i < 0:
        return ""
    start = max(0, i - before)
    end = min(len(text), i + len(term) + after)
    s = re.sub(r"\s+", " ", text[start:end]).strip()
    return ("…" if start > 0 else "") + s + ("…" if end < len(text) else "")


def _search_range_ms(days=0, start=None, end=None, all_dates=False):
    """把面板同款日期参数换算成消息 ts（毫秒）的上下界；返回 (lo, hi) 或 (None, None) 表示不限。"""
    if all_dates:
        return None, None
    s = _parse_ymd(start) if start else None
    e = _parse_ymd(end) if end else None
    try:
        d = int(days or 0)
    except (TypeError, ValueError):
        d = 0
    if not s and not e and d <= 0:
        return None, None
    today = date.today()
    if s and e:
        if s > e:
            s, e = e, s
    elif s:
        e = today
    elif e:
        s = e - timedelta(days=max(1, d or 1) - 1)
    else:
        e = today
        s = today - timedelta(days=max(1, d) - 1)
    try:
        lo = int(datetime.combine(s, datetime.min.time()).timestamp() * 1000)
        hi = int(datetime.combine(e + timedelta(days=1), datetime.min.time()).timestamp() * 1000)
    except (OverflowError, OSError, ValueError):
        return None, None
    return lo, hi


def _pick_search_group_rep(members):
    """从同一合并组的命中会话中挑出代表卡：源本优先（与洞察「合并相同对话」口径一致）。"""
    if not members:
        return None
    for m in members:
        rps = str(m.get("merge_rep_sid") or "")
        if rps and str(m.get("id")) == rps:
            return m
    for m in members:
        if m.get("is_owner") or (m.get("origin_sid") and str(m.get("id")) == str(m.get("origin_sid"))):
            return m
    for m in members:
        if not m.get("is_clone"):
            return m
    return members[0]


def _compact_copy_card(m):
    return {
        "id": m.get("id"),
        "title": m.get("title"),
        "workspace": m.get("workspace", ""),
        "uid": m.get("uid", ""),
        "account": m.get("account", ""),
        "archived": bool(m.get("archived")),
        "hits": m.get("hits", 0),
        "last_ts": m.get("last_ts", 0),
        "matches": m.get("matches") or [],
        "is_owner": bool(m.get("is_owner")),
        "is_clone": bool(m.get("is_clone")),
    }


def search_messages(query, uid=None, days=0, start=None, end=None, all_dates=False,
                    role=None, limit=60, per_session=3, any_term=False, sid=None,
                    account_labels=None, merge_dup=False, include_deleted=False,
                    hide_archived=True):
    """跨账号检索对话正文（用户 / 助手可见文本）。

    - 关键词按空白切分，默认全部命中（AND）；any_term=True 时任一命中（OR）。
    - 结果按会话聚合，每个会话返回最近 per_session 条命中片段；按最近命中时间倒序。
    - merge_dup=True 时把同源纯拷贝副本 / 相同分支（及高置信完全相同片段副本）合并成一张卡，
      代表卡源本优先，其余命中副本放在 copies 里供前端「展开副本」查看；limit 作用于合并后的卡片数。
    - hide_archived=True 时排除 status='archived' 会话（明确指定 sid 单会话检索时除外）；
      include_deleted=False 默认排除软删会话，两者互不影响。
    """
    raw_q = str(query or "").strip()
    terms = [t for t in re.split(r"\s+", raw_q) if t][:8]
    if not terms:
        return {"ok": False, "error": {"code": "EMPTY_QUERY", "message": "请输入要检索的关键词"}}
    meta = _session_meta()
    labels = account_labels or {}
    eff_role = role if role in ("user", "assistant") else ""
    eff_hide_archived = bool(hide_archived and not sid)
    lo, hi = _search_range_ms(days=days, start=start, end=end, all_dates=all_dates)
    allowed = None
    if uid:
        allowed = set(s for s, m in meta.items() if m.get("uid") == uid)
        if not allowed:
            return {
                "ok": True, "query": raw_q, "terms": terms, "any": bool(any_term),
                "role": eff_role, "range": {"start_ms": lo, "end_ms": hi},
                "total_hits": 0, "sessions": [], "sessions_total": 0, "scanned": 0,
                "merged_sessions_total": 0, "merge_dup": bool(merge_dup),
                "hide_archived": eff_hide_archived, "include_deleted": bool(include_deleted),
                "truncated": False, "index": dict(index_status()),
            }

    # 非强制增量同步（内部按 meta.last_sync_ts 与 _INDEX_MIN_INTERVAL=20s 跨进程节流，未变化文件按 size/mtime 跳过）
    try:
        sync_index()
    except Exception:  # noqa: BLE001
        pass

    where = []
    args = []
    like_parts = []
    for t in terms:
        like_parts.append("text LIKE ? ESCAPE '\\'")
        args.append("%" + _escape_like(t) + "%")
    where.append("(" + (" OR " if any_term else " AND ").join(like_parts) + ")")
    deleted_set = set(s for s, m in meta.items() if not include_deleted and m.get("deleted"))
    archived_set = set(s for s, m in meta.items() if eff_hide_archived and m.get("archived"))
    exclude_set = deleted_set | archived_set
    # 排除集与账号允许集统一用连接级 TEMP 表在 SQL WHERE 内、LIMIT 之前过滤，避免变量上限与 900/30000 截断
    if exclude_set:
        where.append("session_id NOT IN (SELECT sid FROM _wbt_excluded)")
    if role in ("user", "assistant"):
        where.append("role = ?")
        args.append(role)
    if sid:
        where.append("session_id = ?")
        args.append(str(sid))
    if allowed is not None:
        where.append("session_id IN (SELECT sid FROM _wbt_allowed)")
    if lo is not None:
        where.append("ts >= ? AND ts < ?")
        args.extend([lo, hi])
    wsql = " AND ".join(where)

    def _query(con):
        if exclude_set:
            con.execute("DROP TABLE IF EXISTS _wbt_excluded")
            con.execute("CREATE TEMP TABLE _wbt_excluded(sid TEXT PRIMARY KEY) WITHOUT ROWID")
            ex_list = sorted(exclude_set)
            for i in range(0, len(ex_list), 1000):
                con.executemany("INSERT OR IGNORE INTO _wbt_excluded(sid) VALUES (?)",
                                [(s,) for s in ex_list[i:i + 1000]])
        if allowed is not None:
            con.execute("DROP TABLE IF EXISTS _wbt_allowed")
            con.execute("CREATE TEMP TABLE _wbt_allowed(sid TEXT PRIMARY KEY) WITHOUT ROWID")
            al_list = sorted(allowed)
            for i in range(0, len(al_list), 1000):
                con.executemany("INSERT OR IGNORE INTO _wbt_allowed(sid) VALUES (?)",
                                [(s,) for s in al_list[i:i + 1000]])
        try:
            rows = con.execute(
                "SELECT session_id, msg_idx, ts, role, text FROM messages WHERE " + wsql +
                " ORDER BY ts DESC, id DESC LIMIT 4000",
                args,
            ).fetchall()
            if len(rows) < 4000:
                total_hits = len(rows)
            else:
                total_hits = con.execute("SELECT COUNT(*) FROM messages WHERE " + wsql, args).fetchone()[0]
            scanned = _scanned_count(con)
        finally:
            con.execute("DROP TABLE IF EXISTS _wbt_allowed")
            con.execute("DROP TABLE IF EXISTS _wbt_excluded")
        return rows, int(total_hits), int(scanned)

    rows, total_hits, scanned = _with_db_retry(_query)

    groups = {}
    order = []
    terms_low = [t.lower() for t in terms]
    per_sess_cap = max(1, int(per_session or 3))
    for msid, midx, ts, mrole, text in rows:
        if exclude_set and msid in exclude_set:
            continue
        g = groups.get(msid)
        if g is None:
            g = groups[msid] = {"hits": 0, "matches": []}
            order.append(msid)
        g["hits"] += 1
        if len(g["matches"]) < per_sess_cap:
            txt = text or ""
            low = txt.lower()
            term = next((terms[i] for i, tl in enumerate(terms_low) if tl in low), terms[0])
            g["matches"].append({
                "idx": midx, "ts": ts, "role": mrole,
                "snippet": _search_snippet(txt, term) or txt[:180],
            })

    lim = max(1, min(int(limit or 60), 300))
    cand_cap = lim if not merge_dup else min(len(order), max(lim * 5, 200))

    pool_cards = []
    for msid in order[:cand_cap]:
        g = groups[msid]
        m = meta.get(msid) or {}
        cwd = m.get("cwd") or ""
        pool_cards.append({
            "id": msid,
            "title": m.get("title") or "(无标题)",
            "workspace": os.path.basename(cwd.replace("\\", "/")) if cwd else "",
            "cwd": cwd,
            "uid": m.get("uid", ""),
            "account": labels.get(m.get("uid", ""), ""),
            "archived": bool(m.get("archived")),
            "hits": g["hits"],
            "last_ts": g["matches"][0]["ts"] if g["matches"] else 0,
            "matches": g["matches"],
        })

    sessions = pool_cards
    merged_total = len(pool_cards)
    if merge_dup:
        try:
            _attach_family_info(pool_cards, meta)
        except Exception:
            for c in pool_cards:
                c.setdefault("merge_key", "")
        by_key = {}
        key_order = []
        csig_buckets = {}
        for idx, c in enumerate(pool_cards):
            mk = str(c.get("merge_key") or "")
            if mk:
                gk = "mk:" + mk
            else:
                # 血缘未覆盖时的保守兜底：同标题 + 命中数一致 + 非空片段完全相同，才视为同一份拷贝
                snips = tuple((str(x.get("role") or ""), str(x.get("snippet") or "")) for x in (c.get("matches") or []))
                has_substantial = any(len(s[1]) >= 24 for s in snips)
                if has_substantial and c.get("title") and not sid:
                    raw_sig = "%s\x1f%s\x1f%s" % (c.get("title"), int(c.get("hits") or 0), repr(snips))
                    sig = hashlib.sha1(raw_sig.encode("utf-8")).hexdigest()[:20]
                    gk = "cs:" + sig
                    csig_buckets.setdefault(gk, []).append(c)
                else:
                    gk = "solo:%d" % idx
            if gk not in by_key:
                by_key[gk] = []
                key_order.append(gk)
            by_key[gk].append(c)

        groups_out = []
        for gk in key_order:
            members = by_key[gk]
            if gk.startswith("cs:") and len(members) < 2:
                members = [members[0]]
            if len(members) == 1:
                rep = members[0]
                rep_out = dict(rep)
                rep_out["copy_count"] = 0
                rep_out["copies"] = []
                groups_out.append((max(int(m.get("last_ts") or 0) for m in members), rep_out))
                continue
            rep = _pick_search_group_rep(members)
            copies = [_compact_copy_card(m) for m in members if str(m.get("id")) != str(rep.get("id"))]
            rep_out = dict(rep)
            rep_out["copies"] = copies
            rep_out["copy_count"] = len(copies)
            if rep.get("is_owner") or rep.get("copy_state") == "origin":
                glabel = "源本"
            elif rep.get("merge_owner_label") == "相同分支":
                glabel = "相同分支"
            else:
                glabel = "合并代表"
            rep_out["group_label"] = glabel
            # 合并组内各副本的命中可能互补：代表卡展示代表自身的片段，同时给出组内最大命中数参考
            groups_out.append((max(int(m.get("last_ts") or 0) for m in members), rep_out))

        groups_out.sort(key=lambda item: -item[0])
        sessions = [item[1] for item in groups_out[:lim]]
        merged_total = len(groups_out)
    else:
        sessions = pool_cards[:lim]

    return {
        "ok": True, "query": raw_q, "terms": terms, "any": bool(any_term),
        "role": eff_role,
        "range": {"start_ms": lo, "end_ms": hi},
        "total_hits": int(total_hits), "sessions": sessions,
        "sessions_total": len(order),
        "merged_sessions_total": int(merged_total) if merge_dup else len(sessions),
        "merge_dup": bool(merge_dup),
        "hide_archived": eff_hide_archived,
        "include_deleted": bool(include_deleted),
        "scanned": int(scanned),
        "truncated": len(rows) >= 4000,
        "index": dict(index_status()),
    }


def session_messages(sid, limit=6000, account_labels=None):
    """读取某个会话的全部用户 / 助手消息（供「查看会话」弹窗）。"""
    sid = str(sid or "").strip()
    if not sid:
        return {"ok": False, "error": {"code": "NO_SID", "message": "缺少会话 id"}}
    def _load(con):
        rows = con.execute(
            "SELECT msg_idx, ts, role, text FROM messages WHERE session_id = ? "
            "ORDER BY msg_idx ASC, id ASC LIMIT ?",
            (sid, max(1, min(int(limit or 6000), 20000))),
        ).fetchall()
        total = con.execute("SELECT COUNT(*) FROM messages WHERE session_id = ?", (sid,)).fetchone()[0]
        return rows, total

    rows, total = _with_db_retry(_load)
    meta = _session_meta().get(sid) or {}
    labels = account_labels or {}
    cwd = meta.get("cwd") or ""
    msgs = [{"idx": r[0], "ts": r[1], "role": r[2], "text": r[3]} for r in rows]
    return {
        "ok": True,
        "id": sid,
        "title": meta.get("title") or "(无标题)",
        "workspace": os.path.basename(cwd.replace("\\", "/")) if cwd else "",
        "cwd": cwd,
        "space": meta.get("space") or "",
        "uid": meta.get("uid", ""),
        "account": labels.get(meta.get("uid", ""), ""),
        "model": meta.get("model") or "",
        "total": int(total),
        "truncated": int(total) > len(msgs),
        "messages": msgs,
        "index": dict(index_status()),
    }


if __name__ == "__main__":
    import sys
    t0 = time.time()
    res = sync_index(force="--force" in sys.argv)
    print("index:", json.dumps(res, ensure_ascii=False), "%.1fs" % (time.time() - t0))
    data = query(days=int(os.environ.get("INSIGHTS_DAYS", "30")))
    print("sessions=%d requests=%d tokens=%s credits=%.2f cache=%.1f%%" % (
        data["kpi"]["sessions"], data["kpi"]["requests"], data["kpi"]["total"],
        data["kpi"]["credits"], data["kpi"]["cache_rate"] * 100))
    print("tallies:", {k: len(v) for k, v in data["tallies"].items()})
